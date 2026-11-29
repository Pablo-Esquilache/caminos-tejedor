-- =============================================================================
-- Migración 025: Reclamos con Tramo (polilínea opcional de 2+ puntos)
-- =============================================================================
-- 100% aditiva y retrocompatible con reclamos puntuales existentes:
--   - Todo reclamo mantiene location (Point, 4326) obligatorio.
--   - Nueva columna opcional segment_geom geometry(LineString, 4326) NULL.
--   - submit_claim_with_photo (10 -> 11 args, p_segment_points jsonb DEFAULT NULL):
--       * DROP firma 10 args + CREATE 11 args + REVOKE PUBLIC/anon + GRANT authenticated.
--       * Preserva intactas TODAS las invariantes de 022, 023 y 024 (prefijo por reclamo,
--         pg_advisory_xact_lock, rama idempotente sin mutar ni publicar, degradación a privado).
--       * Valida p_segment_points: array de 2..200 vértices con lat/lon finitos en rango y
--         longitud geográfica <= 10.000 m (10 km).
--       * Deriva location del primer vértice cuando viene tramo (coherencia garantizada).
--   - get_public_claim_alerts: incluye segment_geojson con ST_AsGeoJSON(..., 6) y filtro bbox
--     sobre location OR segment_geom (sin exponer user_id ni email).
--   - get_recent_public_alerts: incluye has_segment (boolean liviano, sin geometría completa).
--   - get_claim_detail: incluye segment_geojson (6 decimales).
--   - get_admin_map_claims: DROP + CREATE añadiendo segment_geojson + REVOKE/GRANT explícitos
--     y filtro bbox sobre location OR segment_geom.
-- =============================================================================

-- -----------------------------------------------------------------------------
-- 1. Columna opcional segment_geom + índice GIST parcial
-- -----------------------------------------------------------------------------
ALTER TABLE public.claims
  ADD COLUMN IF NOT EXISTS segment_geom geometry(LineString, 4326);

CREATE INDEX IF NOT EXISTS idx_claims_segment_geom
  ON public.claims USING GIST (segment_geom)
  WHERE segment_geom IS NOT NULL;

-- -----------------------------------------------------------------------------
-- 2. submit_claim_with_photo(): DROP 10 args -> CREATE 11 args + GRANT explícito
-- -----------------------------------------------------------------------------
DROP FUNCTION IF EXISTS public.submit_claim_with_photo(
  uuid, text, text, uuid, double precision, double precision, text, text, timestamptz, boolean
);

CREATE OR REPLACE FUNCTION public.submit_claim_with_photo(
  p_claim_id uuid,
  p_title text,
  p_description text,
  p_category_id uuid,
  p_lat double precision,
  p_lon double precision,
  p_storage_path text DEFAULT NULL,
  p_thumb_path text DEFAULT NULL,
  p_created_at timestamptz DEFAULT now(),
  p_is_public_alert boolean DEFAULT false,
  p_segment_points jsonb DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_user_id uuid;
  v_is_adm boolean;
  v_owner_id uuid;
  v_exists boolean;
  v_cat_active boolean;
  v_clean_title text;
  v_clean_desc text;
  v_clean_storage text;
  v_clean_thumb text;
  v_expected_prefix text;
  v_status text;
  v_active_alerts integer;
  v_publish boolean := false;
  v_published_at timestamptz := NULL;
  v_alert_reason text := NULL;
  v_point_lat double precision;
  v_point_lon double precision;
  v_segment_geom geometry(LineString, 4326) := NULL;
  v_seg_count integer;
  v_invalid_seg_pts integer;
  v_seg_len_m double precision;
BEGIN
  v_user_id := auth.uid();
  IF v_user_id IS NULL THEN
    RAISE EXCEPTION 'Debés iniciar sesión para enviar un reclamo.' USING ERRCODE = '42501';
  END IF;

  v_is_adm := public.is_admin();

  IF p_lat IS NULL OR p_lon IS NULL OR p_lat < -90 OR p_lat > 90 OR p_lon < -180 OR p_lon > 180 THEN
    RAISE EXCEPTION 'Coordenadas GPS fuera de rango válido.';
  END IF;

  v_point_lat := p_lat;
  v_point_lon := p_lon;

  v_clean_storage := NULLIF(btrim(COALESCE(p_storage_path, '')), '');
  v_clean_thumb   := NULLIF(btrim(COALESCE(p_thumb_path, '')), '');
  v_expected_prefix := v_user_id::text || '/' || p_claim_id::text || '/';

  IF NOT v_is_adm THEN
    IF v_clean_storage IS NOT NULL AND (
      left(v_clean_storage, length(v_expected_prefix)) <> v_expected_prefix
      OR position('..' in v_clean_storage) > 0
    ) THEN
      RAISE EXCEPTION 'Permiso denegado: la ruta de fotografía no corresponde a este reclamo del usuario autenticado.' USING ERRCODE = '42501';
    END IF;

    IF v_clean_thumb IS NOT NULL AND (
      left(v_clean_thumb, length(v_expected_prefix)) <> v_expected_prefix
      OR position('..' in v_clean_thumb) > 0
    ) THEN
      RAISE EXCEPTION 'Permiso denegado: la ruta de miniatura no corresponde a este reclamo del usuario autenticado.' USING ERRCODE = '42501';
    END IF;
  END IF;

  SELECT user_id, is_public_alert
  INTO v_owner_id, v_publish
  FROM public.claims
  WHERE id = p_claim_id;
  v_exists := FOUND;

  IF v_exists THEN
    IF v_owner_id <> v_user_id AND NOT v_is_adm THEN
      RAISE EXCEPTION 'Permiso denegado: el reclamo pertenece a otro usuario.' USING ERRCODE = '42501';
    END IF;

    -- Rama idempotente: NUNCA muta geometría ni publica un reclamo ya existente;
    -- informa motivo coherente si el cliente pidió publicar pero quedó privado.
    IF COALESCE(p_is_public_alert, false) = true AND COALESCE(v_publish, false) = false THEN
      v_alert_reason := 'Tu reclamo ya estaba guardado para la municipalidad en modo privado (no publicado como alerta en el mapa).';
    END IF;
  ELSE
    -- Validar tramo opcional solo al crear reclamo nuevo
    IF p_segment_points IS NOT NULL THEN
      IF jsonb_typeof(p_segment_points) <> 'array' THEN
        RAISE EXCEPTION 'El tramo del reclamo debe ser un arreglo de puntos válido.';
      END IF;

      v_seg_count := jsonb_array_length(p_segment_points);
      IF v_seg_count < 2 OR v_seg_count > 200 THEN
        RAISE EXCEPTION 'El tramo del reclamo debe tener entre 2 y 200 puntos.';
      END IF;

      SELECT count(*) INTO v_invalid_seg_pts
      FROM jsonb_array_elements(p_segment_points) AS pt
      WHERE jsonb_typeof(pt) <> 'object'
         OR jsonb_typeof(pt->'lat') <> 'number'
         OR jsonb_typeof(pt->'lon') <> 'number'
         OR (pt->>'lat')::double precision < -90
         OR (pt->>'lat')::double precision > 90
         OR (pt->>'lon')::double precision < -180
         OR (pt->>'lon')::double precision > 180;

      IF v_invalid_seg_pts > 0 THEN
        RAISE EXCEPTION 'El tramo del reclamo contiene coordenadas fuera de rango válido.';
      END IF;

      SELECT ST_SetSRID(
        ST_MakeLine(
          ARRAY(
            SELECT ST_MakePoint((pt->>'lon')::double precision, (pt->>'lat')::double precision)
            FROM jsonb_array_elements(p_segment_points) WITH ORDINALITY AS t(pt, ord)
            ORDER BY ord
          )
        ),
        4326
      ) INTO v_segment_geom;

      v_seg_len_m := ST_Length(v_segment_geom::geography);
      IF v_seg_len_m > 10000 THEN
        RAISE EXCEPTION 'El tramo del reclamo no puede superar los 10 km de longitud.';
      END IF;

      -- Coherencia punto/tramo: derivar location directamente del primer vértice
      v_point_lat := (p_segment_points->0->>'lat')::double precision;
      v_point_lon := (p_segment_points->0->>'lon')::double precision;
    END IF;

    SELECT is_active INTO v_cat_active
    FROM public.claim_categories
    WHERE id = p_category_id;

    IF v_cat_active IS DISTINCT FROM true AND NOT v_is_adm THEN
      RAISE EXCEPTION 'La categoría seleccionada ya no se encuentra activa.';
    END IF;

    v_clean_title := COALESCE(NULLIF(btrim(p_title), ''), 'Reclamo en camino rural');
    v_clean_desc  := NULLIF(btrim(COALESCE(p_description, '')), '');

    -- Reglas de publicación de alerta comunitaria: NUNCA hacen fallar el reclamo.
    -- Si no cumple tope o largos máximos, se guarda como privado y se informa motivo.
    v_publish := false;
    v_published_at := NULL;
    v_alert_reason := NULL;

    IF COALESCE(p_is_public_alert, false) = true THEN
      IF char_length(v_clean_title) > 120 OR char_length(COALESCE(v_clean_desc, '')) > 600 THEN
        v_alert_reason := 'El título (máx. 120 caracteres) o la descripción (máx. 600 caracteres) exceden el límite para alertas públicas; tu reclamo igual se envió al municipio de forma privada.';
      ELSE
        -- Serializar publicaciones concurrentes del mismo vecino dentro de la transacción
        PERFORM pg_advisory_xact_lock(hashtextextended('claim_alert:' || v_user_id::text, 0));

        SELECT count(*) INTO v_active_alerts
        FROM public.claims
        WHERE user_id = v_user_id
          AND is_public_alert = true
          AND status IN ('received', 'evaluating', 'in_progress');

        IF v_active_alerts >= 5 THEN
          v_alert_reason := 'Alcanzaste el máximo de 5 alertas públicas activas; tu reclamo igual se envió al municipio de forma privada.';
        ELSE
          v_publish := true;
          v_published_at := now();
        END IF;
      END IF;
    END IF;

    INSERT INTO public.claims (
      id,
      user_id,
      title,
      description,
      category_id,
      location,
      segment_geom,
      created_at,
      is_public_alert,
      alert_published_at
    ) VALUES (
      p_claim_id,
      v_user_id,
      v_clean_title,
      v_clean_desc,
      p_category_id,
      ST_SetSRID(ST_MakePoint(v_point_lon, v_point_lat), 4326),
      v_segment_geom,
      COALESCE(p_created_at, now()),
      v_publish,
      v_published_at
    );
  END IF;

  IF v_clean_storage IS NOT NULL THEN
    INSERT INTO public.claim_photos (
      claim_id,
      storage_path,
      thumb_path
    ) VALUES (
      p_claim_id,
      v_clean_storage,
      v_clean_thumb
    )
    ON CONFLICT (claim_id, storage_path) DO UPDATE
      SET thumb_path = COALESCE(EXCLUDED.thumb_path, public.claim_photos.thumb_path);
  END IF;

  SELECT status INTO v_status FROM public.claims WHERE id = p_claim_id;

  RETURN jsonb_build_object(
    'id', p_claim_id,
    'status', v_status,
    'already_existed', v_exists,
    'alert_published', COALESCE(v_publish, false),
    'alert_reason', v_alert_reason
  );
END;
$$;

REVOKE ALL ON FUNCTION public.submit_claim_with_photo(
  uuid, text, text, uuid, double precision, double precision, text, text, timestamptz, boolean, jsonb
) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.submit_claim_with_photo(
  uuid, text, text, uuid, double precision, double precision, text, text, timestamptz, boolean, jsonb
) FROM anon;
GRANT EXECUTE ON FUNCTION public.submit_claim_with_photo(
  uuid, text, text, uuid, double precision, double precision, text, text, timestamptz, boolean, jsonb
) TO authenticated;

-- -----------------------------------------------------------------------------
-- 3. get_public_claim_alerts(): añade segment_geojson (6 dec) + bbox sobre tramo
--    (misma firma -> conserva GRANTs vigentes; nunca expone user_id ni email)
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.get_public_claim_alerts(
  p_min_lon double precision,
  p_min_lat double precision,
  p_max_lon double precision,
  p_max_lat double precision
)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_uid uuid := auth.uid();
  v_env geometry(Polygon, 4326);
  v_items jsonb;
  v_count integer;
  v_truncated boolean := false;
BEGIN
  IF v_uid IS NULL THEN
    RAISE EXCEPTION 'Debés iniciar sesión para ver el mapa de alertas.' USING ERRCODE = '42501';
  END IF;

  IF p_min_lon IS NULL OR p_min_lat IS NULL OR p_max_lon IS NULL OR p_max_lat IS NULL
     OR p_min_lon < -180 OR p_max_lon > 180 OR p_min_lon >= p_max_lon
     OR p_min_lat < -90  OR p_max_lat > 90  OR p_min_lat >= p_max_lat
  THEN
    RAISE EXCEPTION 'Rango de viewport inválido.';
  END IF;

  v_env := ST_MakeEnvelope(p_min_lon, p_min_lat, p_max_lon, p_max_lat, 4326);

  WITH matched AS (
    SELECT
      c.id,
      c.title,
      c.description,
      c.category_id,
      COALESCE(cat.name, 'Reclamo vial') AS category_name,
      COALESCE(cat.color, '#dc2626') AS category_color,
      ST_Y(c.location::geometry) AS lat,
      ST_X(c.location::geometry) AS lon,
      CASE WHEN c.segment_geom IS NOT NULL
        THEN ST_AsGeoJSON(c.segment_geom, 6)::jsonb
        ELSE NULL
      END AS segment_geojson,
      c.alert_published_at,
      c.created_at,
      (c.user_id = v_uid) AS is_mine,
      ph.storage_path,
      ph.thumb_path
    FROM public.claims c
    LEFT JOIN public.claim_categories cat ON cat.id = c.category_id
    LEFT JOIN LATERAL (
      SELECT cp.storage_path, cp.thumb_path
      FROM public.claim_photos cp
      WHERE cp.claim_id = c.id
      ORDER BY cp.created_at ASC
      LIMIT 1
    ) ph ON true
    WHERE c.is_public_alert = true
      AND c.status IN ('received', 'evaluating', 'in_progress')
      AND (
        c.location && v_env
        OR (c.segment_geom IS NOT NULL AND c.segment_geom && v_env)
      )
    ORDER BY c.alert_published_at DESC NULLS LAST, c.created_at DESC
    LIMIT 301
  ),
  limited AS (
    SELECT * FROM matched LIMIT 300
  )
  SELECT
    COALESCE(
      jsonb_agg(
        jsonb_build_object(
          'id', l.id,
          'title', l.title,
          'description', l.description,
          'category_id', l.category_id,
          'category_name', l.category_name,
          'category_color', l.category_color,
          'lat', l.lat,
          'lon', l.lon,
          'segment_geojson', l.segment_geojson,
          'alert_published_at', l.alert_published_at,
          'created_at', l.created_at,
          'is_mine', l.is_mine,
          'storage_path', l.storage_path,
          'thumb_path', l.thumb_path
        )
      ),
      '[]'::jsonb
    ),
    (SELECT count(*) FROM matched)
  INTO v_items, v_count
  FROM limited l;

  IF v_count > 300 THEN
    v_truncated := true;
  END IF;

  RETURN jsonb_build_object(
    'items', v_items,
    'truncated', v_truncated
  );
END;
$$;

-- -----------------------------------------------------------------------------
-- 4. get_recent_public_alerts(): añade has_segment (boolean liviano)
--    (misma firma -> conserva GRANTs vigentes; nunca expone user_id ni email)
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.get_recent_public_alerts(p_limit integer DEFAULT 30)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_uid uuid := auth.uid();
  v_lim integer := LEAST(GREATEST(COALESCE(p_limit, 30), 1), 100);
  v_items jsonb;
BEGIN
  IF v_uid IS NULL THEN
    RAISE EXCEPTION 'Debés iniciar sesión para ver alertas comunitarias.' USING ERRCODE = '42501';
  END IF;

  SELECT COALESCE(
    jsonb_agg(
      jsonb_build_object(
        'id', t.id,
        'title', t.title,
        'description', t.description,
        'category_id', t.category_id,
        'category_name', t.category_name,
        'category_color', t.category_color,
        'lat', t.lat,
        'lon', t.lon,
        'has_segment', t.has_segment,
        'alert_published_at', t.alert_published_at,
        'created_at', t.created_at,
        'is_mine', t.is_mine,
        'storage_path', t.storage_path,
        'thumb_path', t.thumb_path
      )
    ),
    '[]'::jsonb
  )
  INTO v_items
  FROM (
    SELECT
      c.id,
      c.title,
      c.description,
      c.category_id,
      COALESCE(cat.name, 'Reclamo vial') AS category_name,
      COALESCE(cat.color, '#dc2626') AS category_color,
      ST_Y(c.location::geometry) AS lat,
      ST_X(c.location::geometry) AS lon,
      (c.segment_geom IS NOT NULL) AS has_segment,
      c.alert_published_at,
      c.created_at,
      (c.user_id = v_uid) AS is_mine,
      ph.storage_path,
      ph.thumb_path
    FROM public.claims c
    LEFT JOIN public.claim_categories cat ON cat.id = c.category_id
    LEFT JOIN LATERAL (
      SELECT cp.storage_path, cp.thumb_path
      FROM public.claim_photos cp
      WHERE cp.claim_id = c.id
      ORDER BY cp.created_at ASC
      LIMIT 1
    ) ph ON true
    WHERE c.is_public_alert = true
      AND c.status IN ('received', 'evaluating', 'in_progress')
    ORDER BY c.alert_published_at DESC NULLS LAST, c.created_at DESC
    LIMIT v_lim
  ) t;

  RETURN jsonb_build_object('items', v_items);
END;
$$;

-- -----------------------------------------------------------------------------
-- 5. get_claim_detail(): añade segment_geojson (misma firma -> conserva GRANTs)
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.get_claim_detail(
  p_claim_id uuid
)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_claim record;
  v_is_admin boolean;
  v_photos jsonb;
  v_history jsonb;
BEGIN
  v_is_admin := public.is_admin();

  SELECT
    c.id,
    c.user_id,
    c.title,
    c.description,
    c.category_id,
    cat.name AS category_name,
    cat.icon AS category_icon,
    c.status,
    c.priority,
    ST_Y(c.location)::double precision AS lat,
    ST_X(c.location)::double precision AS lon,
    CASE WHEN c.segment_geom IS NOT NULL
      THEN ST_AsGeoJSON(c.segment_geom, 6)::jsonb
      ELSE NULL
    END AS segment_geojson,
    c.created_at,
    c.updated_at,
    p.full_name AS user_name,
    p.email AS user_email
  INTO v_claim
  FROM public.claims c
  JOIN public.claim_categories cat ON cat.id = c.category_id
  LEFT JOIN public.profiles p ON p.id = c.user_id
  WHERE c.id = p_claim_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Reclamo no encontrado.';
  END IF;

  IF v_claim.user_id <> auth.uid() AND NOT v_is_admin THEN
    RAISE EXCEPTION 'No tenés permiso para ver este reclamo.';
  END IF;

  SELECT COALESCE(
    jsonb_agg(
      jsonb_build_object(
        'id', cp.id,
        'storage_path', cp.storage_path,
        'thumb_path', cp.thumb_path,
        'created_at', cp.created_at
      )
      ORDER BY cp.created_at ASC
    ),
    '[]'::jsonb
  )
  INTO v_photos
  FROM public.claim_photos cp
  WHERE cp.claim_id = p_claim_id;

  SELECT COALESCE(
    jsonb_agg(
      jsonb_build_object(
        'id', ch.id,
        'action', ch.action,
        'old_status', ch.old_status,
        'new_status', ch.new_status,
        'old_priority', ch.old_priority,
        'new_priority', ch.new_priority,
        'message', ch.message,
        'created_at', ch.created_at
      )
      ORDER BY ch.created_at DESC
    ),
    '[]'::jsonb
  )
  INTO v_history
  FROM public.claim_history ch
  WHERE ch.claim_id = p_claim_id;

  RETURN jsonb_build_object(
    'id', v_claim.id,
    'title', v_claim.title,
    'description', v_claim.description,
    'category_id', v_claim.category_id,
    'category_name', v_claim.category_name,
    'category_icon', v_claim.category_icon,
    'status', v_claim.status,
    'priority', v_claim.priority,
    'lat', v_claim.lat,
    'lon', v_claim.lon,
    'segment_geojson', v_claim.segment_geojson,
    'created_at', v_claim.created_at,
    'updated_at', v_claim.updated_at,
    'user_name', CASE WHEN v_is_admin THEN v_claim.user_name ELSE NULL END,
    'user_email', CASE WHEN v_is_admin THEN v_claim.user_email ELSE NULL END,
    'photos', v_photos,
    'history', v_history
  );
END;
$$;

-- -----------------------------------------------------------------------------
-- 6. get_admin_map_claims(): DROP + CREATE añadiendo segment_geojson + GRANTs
--    (alimenta AdminMap y AdminInterventionPlannerModal sin decodificar WKB)
-- -----------------------------------------------------------------------------
DROP FUNCTION IF EXISTS public.get_admin_map_claims(
  double precision, double precision, double precision, double precision, text, uuid
);

CREATE OR REPLACE FUNCTION public.get_admin_map_claims(
  p_min_lon double precision,
  p_min_lat double precision,
  p_max_lon double precision,
  p_max_lat double precision,
  p_status text DEFAULT NULL,
  p_category_id uuid DEFAULT NULL
)
RETURNS TABLE (
  id uuid,
  title text,
  status text,
  priority text,
  category_id uuid,
  category_name text,
  category_icon text,
  lat double precision,
  lon double precision,
  segment_geojson jsonb,
  created_at timestamptz
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_bbox geometry(Polygon, 4326);
BEGIN
  IF NOT public.is_admin() THEN
    RAISE EXCEPTION 'Permiso denegado: solo administradores.';
  END IF;

  v_bbox := ST_MakeEnvelope(p_min_lon, p_min_lat, p_max_lon, p_max_lat, 4326);

  RETURN QUERY
  SELECT
    c.id,
    c.title,
    c.status,
    c.priority,
    c.category_id,
    cat.name AS category_name,
    cat.icon AS category_icon,
    ST_Y(c.location)::double precision AS lat,
    ST_X(c.location)::double precision AS lon,
    CASE WHEN c.segment_geom IS NOT NULL
      THEN ST_AsGeoJSON(c.segment_geom, 6)::jsonb
      ELSE NULL
    END AS segment_geojson,
    c.created_at
  FROM public.claims c
  JOIN public.claim_categories cat ON cat.id = c.category_id
  WHERE (
      c.location && v_bbox
      OR (c.segment_geom IS NOT NULL AND c.segment_geom && v_bbox)
    )
    AND (p_status IS NULL OR p_status = 'all' OR c.status = p_status)
    AND (p_category_id IS NULL OR c.category_id = p_category_id)
  ORDER BY c.created_at DESC
  LIMIT 500;
END;
$$;

REVOKE ALL ON FUNCTION public.get_admin_map_claims(
  double precision, double precision, double precision, double precision, text, uuid
) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.get_admin_map_claims(
  double precision, double precision, double precision, double precision, text, uuid
) FROM anon;
GRANT EXECUTE ON FUNCTION public.get_admin_map_claims(
  double precision, double precision, double precision, double precision, text, uuid
) TO authenticated;
