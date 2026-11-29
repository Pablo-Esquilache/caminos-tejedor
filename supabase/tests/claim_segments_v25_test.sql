-- =============================================================================
-- Suite de pruebas SQL: Migración 025 (Reclamos con Tramo)
-- Verifica:
--   1. Reclamo puntual (p_segment_points = NULL) retrocompatible.
--   2. Reclamo con tramo de 3 puntos (curva) guarda segment_geom, deriva location
--      del primer vértice y sale en get_public_claim_alerts, get_recent_public_alerts
--      (has_segment), get_claim_detail y get_admin_map_claims sin filtrar PII.
--   3. Rechazo de p_segment_points inválido (<2 pts, >200 pts, >10 km, coords fuera de rango).
--   4. Rama idempotente ignora p_segment_points (no muta reclamo ya existente).
--   5. Permisos GRANT/REVOKE de las funciones recreadas (submit_claim_with_photo 11 args
--      y get_admin_map_claims) bloquean a anon.
-- =============================================================================

BEGIN;

DO $$
DECLARE
  v_uid_user uuid := '00000000-0000-0000-0000-000000000951';
  v_uid_admin uuid := '00000000-0000-0000-0000-000000000952';
  v_cat_id uuid;
  v_claim_pt uuid := gen_random_uuid();
  v_claim_seg uuid := gen_random_uuid();
  v_claim_bad uuid := gen_random_uuid();
  v_res jsonb;
  v_pub jsonb;
  v_recent jsonb;
  v_detail jsonb;
  v_item jsonb;
  v_admin_seg jsonb;
  v_lat double precision;
  v_lon double precision;
  v_seg_is_null boolean;
  v_201_pts jsonb;
  v_caught boolean;
BEGIN
  -- 0. Preparar usuarios de prueba
  INSERT INTO auth.users (id, email)
  VALUES
    (v_uid_user, 'vecino_v25@test.local'),
    (v_uid_admin, 'admin_v25@test.local')
  ON CONFLICT (id) DO NOTHING;

  INSERT INTO public.profiles (id, email, full_name)
  VALUES
    (v_uid_user, 'vecino_v25@test.local', 'Vecino V25'),
    (v_uid_admin, 'admin_v25@test.local', 'Admin V25')
  ON CONFLICT (id) DO NOTHING;

  INSERT INTO public.admins (user_id)
  VALUES (v_uid_admin)
  ON CONFLICT (user_id) DO NOTHING;

  SELECT id INTO v_cat_id FROM public.claim_categories WHERE is_active = true LIMIT 1;
  IF v_cat_id IS NULL THEN
    INSERT INTO public.claim_categories (name, icon, is_active, sort_order)
    VALUES ('Cat V25 Test', 'alert-triangle', true, 99)
    RETURNING id INTO v_cat_id;
  END IF;

  -- Simular sesión del vecino
  PERFORM set_config('request.jwt.claim.sub', v_uid_user::text, true);
  PERFORM set_config('request.jwt.claim.role', 'authenticated', true);

  -- ---------------------------------------------------------------------------
  -- TEST 1: Reclamo puntual (p_segment_points = NULL)
  -- ---------------------------------------------------------------------------
  v_res := public.submit_claim_with_photo(
    p_claim_id := v_claim_pt,
    p_title := 'Pozo puntual v25',
    p_description := 'Prueba puntual',
    p_category_id := v_cat_id,
    p_lat := -35.3900,
    p_lon := -62.4200,
    p_storage_path := NULL,
    p_thumb_path := NULL,
    p_created_at := now(),
    p_is_public_alert := false
  );

  SELECT (segment_geom IS NULL) INTO v_seg_is_null FROM public.claims WHERE id = v_claim_pt;
  IF NOT v_seg_is_null THEN
    RAISE EXCEPTION 'FAIL Test 1: reclamo puntual no debería tener segment_geom.';
  END IF;

  -- ---------------------------------------------------------------------------
  -- TEST 2: Reclamo con tramo de 3 puntos (curva) + coherencia location = pt[0]
  -- ---------------------------------------------------------------------------
  v_res := public.submit_claim_with_photo(
    p_claim_id := v_claim_seg,
    p_title := 'Barro en curva v25',
    p_description := 'Tramo de 3 puntos',
    p_category_id := v_cat_id,
    p_lat := -35.0000, -- deliberadamente distinto al primer vértice del tramo
    p_lon := -62.0000,
    p_storage_path := NULL,
    p_thumb_path := NULL,
    p_created_at := now(),
    p_is_public_alert := true,
    p_segment_points := '[
      {"lat": -35.3910, "lon": -62.4210},
      {"lat": -35.3950, "lon": -62.4210},
      {"lat": -35.3950, "lon": -62.4260}
    ]'::jsonb
  );

  IF COALESCE((v_res->>'alert_published')::boolean, false) IS NOT TRUE THEN
    RAISE EXCEPTION 'FAIL Test 2: el reclamo con tramo debió publicarse como alerta.';
  END IF;

  SELECT ST_Y(location::geometry), ST_X(location::geometry)
  INTO v_lat, v_lon
  FROM public.claims WHERE id = v_claim_seg;

  IF abs(v_lat - (-35.3910)) > 0.00001 OR abs(v_lon - (-62.4210)) > 0.00001 THEN
    RAISE EXCEPTION 'FAIL Test 2: location (%, %) no coincide con primer vértice del tramo.', v_lat, v_lon;
  END IF;

  -- Verificar get_public_claim_alerts devuelve segment_geojson y sin PII
  v_pub := public.get_public_claim_alerts(-62.50, -35.45, -62.35, -35.35);
  SELECT el INTO v_item
  FROM jsonb_array_elements(v_pub->'items') AS el
  WHERE (el->>'id')::uuid = v_claim_seg;

  IF v_item IS NULL OR (v_item->'segment_geojson'->>'type') <> 'LineString' THEN
    RAISE EXCEPTION 'FAIL Test 2: get_public_claim_alerts no devolvió segment_geojson LineString.';
  END IF;
  IF (v_item ? 'user_id') OR (v_item ? 'email') THEN
    RAISE EXCEPTION 'FAIL Test 2: get_public_claim_alerts expuso PII.';
  END IF;

  -- Verificar get_recent_public_alerts devuelve has_segment = true y sin segment_geojson
  v_recent := public.get_recent_public_alerts(30);
  SELECT el INTO v_item
  FROM jsonb_array_elements(v_recent->'items') AS el
  WHERE (el->>'id')::uuid = v_claim_seg;

  IF v_item IS NULL OR COALESCE((v_item->>'has_segment')::boolean, false) IS NOT TRUE THEN
    RAISE EXCEPTION 'FAIL Test 2: get_recent_public_alerts no devolvió has_segment=true.';
  END IF;
  IF (v_item ? 'segment_geojson') THEN
    RAISE EXCEPTION 'FAIL Test 2: get_recent_public_alerts no debería enviar geometría completa.';
  END IF;

  -- Verificar get_claim_detail devuelve segment_geojson
  v_detail := public.get_claim_detail(v_claim_seg);
  IF (v_detail->'segment_geojson'->>'type') <> 'LineString' THEN
    RAISE EXCEPTION 'FAIL Test 2: get_claim_detail no devolvió segment_geojson.';
  END IF;

  -- ---------------------------------------------------------------------------
  -- TEST 3: Rama idempotente ignora p_segment_points en reclamo puntual existente
  -- ---------------------------------------------------------------------------
  v_res := public.submit_claim_with_photo(
    p_claim_id := v_claim_pt,
    p_title := 'Pozo puntual v25',
    p_description := 'Reintento con tramo',
    p_category_id := v_cat_id,
    p_lat := -35.3900,
    p_lon := -62.4200,
    p_storage_path := NULL,
    p_thumb_path := NULL,
    p_created_at := now(),
    p_is_public_alert := false,
    p_segment_points := '[
      {"lat": -35.3900, "lon": -62.4200},
      {"lat": -35.3920, "lon": -62.4220}
    ]'::jsonb
  );

  SELECT (segment_geom IS NULL) INTO v_seg_is_null FROM public.claims WHERE id = v_claim_pt;
  IF NOT v_seg_is_null THEN
    RAISE EXCEPTION 'FAIL Test 3: reintento idempotente mutó segment_geom de reclamo existente.';
  END IF;

  -- ---------------------------------------------------------------------------
  -- TEST 4: Validaciones negativas (<2 pts, >200 pts, >10 km, coords fuera de rango)
  -- ---------------------------------------------------------------------------
  -- 4a) Solo 1 punto
  v_caught := false;
  BEGIN
    PERFORM public.submit_claim_with_photo(
      v_claim_bad, 'Bad 1pt', NULL, v_cat_id, -35.39, -62.42, NULL, NULL, now(), false,
      '[{"lat": -35.39, "lon": -62.42}]'::jsonb
    );
  EXCEPTION WHEN OTHERS THEN
    v_caught := true;
  END;
  IF NOT v_caught THEN
    RAISE EXCEPTION 'FAIL Test 4a: debió rechazar tramo con 1 solo punto.';
  END IF;

  -- 4b) Más de 200 puntos (201)
  SELECT jsonb_agg(jsonb_build_object('lat', -35.39 + (g * 0.00001), 'lon', -62.42))
  INTO v_201_pts
  FROM generate_series(1, 201) AS g;

  v_caught := false;
  BEGIN
    PERFORM public.submit_claim_with_photo(
      v_claim_bad, 'Bad 201pts', NULL, v_cat_id, -35.39, -62.42, NULL, NULL, now(), false,
      v_201_pts
    );
  EXCEPTION WHEN OTHERS THEN
    v_caught := true;
  END;
  IF NOT v_caught THEN
    RAISE EXCEPTION 'FAIL Test 4b: debió rechazar tramo con >200 puntos.';
  END IF;

  -- 4c) Tramo > 10 km (~22 km)
  v_caught := false;
  BEGIN
    PERFORM public.submit_claim_with_photo(
      v_claim_bad, 'Bad >10km', NULL, v_cat_id, -35.39, -62.42, NULL, NULL, now(), false,
      '[{"lat": -35.39, "lon": -62.42}, {"lat": -35.59, "lon": -62.42}]'::jsonb
    );
  EXCEPTION WHEN OTHERS THEN
    v_caught := true;
  END;
  IF NOT v_caught THEN
    RAISE EXCEPTION 'FAIL Test 4c: debió rechazar tramo mayor a 10 km.';
  END IF;

  -- 4d) Coordenadas fuera de rango
  v_caught := false;
  BEGIN
    PERFORM public.submit_claim_with_photo(
      v_claim_bad, 'Bad coords', NULL, v_cat_id, -35.39, -62.42, NULL, NULL, now(), false,
      '[{"lat": -95.0, "lon": -62.42}, {"lat": -35.39, "lon": -62.42}]'::jsonb
    );
  EXCEPTION WHEN OTHERS THEN
    v_caught := true;
  END;
  IF NOT v_caught THEN
    RAISE EXCEPTION 'FAIL Test 4d: debió rechazar coordenadas fuera de rango.';
  END IF;

  -- ---------------------------------------------------------------------------
  -- TEST 5: get_admin_map_claims devuelve segment_geojson al admin
  -- ---------------------------------------------------------------------------
  PERFORM set_config('request.jwt.claim.sub', v_uid_admin::text, true);
  PERFORM set_config('request.jwt.claim.role', 'authenticated', true);

  SELECT segment_geojson INTO v_admin_seg
  FROM public.get_admin_map_claims(-62.50, -35.45, -62.35, -35.35, 'all', NULL)
  WHERE id = v_claim_seg;

  IF v_admin_seg IS NULL OR (v_admin_seg->>'type') <> 'LineString' THEN
    RAISE EXCEPTION 'FAIL Test 5: get_admin_map_claims no devolvió segment_geojson.';
  END IF;

  -- ---------------------------------------------------------------------------
  -- TEST 6: Permisos anon revocados en ambas funciones recreadas
  -- ---------------------------------------------------------------------------
  IF has_function_privilege('anon', 'public.submit_claim_with_photo(uuid,text,text,uuid,double precision,double precision,text,text,timestamptz,boolean,jsonb)', 'EXECUTE') THEN
    RAISE EXCEPTION 'FAIL Test 6: anon NO debe tener EXECUTE sobre submit_claim_with_photo.';
  END IF;

  IF has_function_privilege('anon', 'public.get_admin_map_claims(double precision,double precision,double precision,double precision,text,uuid)', 'EXECUTE') THEN
    RAISE EXCEPTION 'FAIL Test 6: anon NO debe tener EXECUTE sobre get_admin_map_claims.';
  END IF;

  RAISE NOTICE 'OK: Todos los tests de claim_segments_v25_test.sql pasaron correctamente.';
END $$;

ROLLBACK;
