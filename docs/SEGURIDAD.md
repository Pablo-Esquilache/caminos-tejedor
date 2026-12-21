# Auditoría de Seguridad, Permisos (RLS) y Privacidad — Caminos Rurales de Carlos Tejedor

## 1. Principios de Seguridad Aplicados
1. **Separación estricta de claves**:
   - La aplicación móvil (`apps/mobile`) y el panel web (`apps/admin`) utilizan **exclusivamente** la clave pública (`SUPABASE_ANON_KEY` / `sb_publishable_...`).
   - La clave secreta de administración (`SUPABASE_SERVICE_ROLE_KEY` / `sb_secret_...`) y la cadena de conexión a PostgreSQL (`DATABASE_URL`) residen únicamente en `.env` local (ignorado en `.gitignore`) para migraciones y scripts de consola.
2. **Row Level Security (RLS) activado en las 15 tablas**:
   - Ninguna tabla del esquema `public` queda abierta. El rol `anon` tiene revocados todos los permisos directos (`REVOKE ALL ON ALL TABLES IN SCHEMA public FROM anon`).
3. **Verificación de rol Administrador en Base de Datos (`public.is_admin()`)**:
   - El rol de administrador nunca se confía al frontend: toda función administrativa (`review_trip`, `review_trips_batch`, `update_claim`, `rename_road`, `merge_roads`, `reprocess_all_roads`, `upsert_claim_category`, `get_admin_statistics`) verifica `IF NOT public.is_admin() THEN RAISE EXCEPTION ...` dentro de PostgreSQL.
4. **Protección contra escalación de estados en el alta (Triggers)**:
   - `enforce_trip_insert_rules`: Si un vecino común envía un recorrido intentando forzar `status = 'approved'`, el trigger `BEFORE INSERT` lo sobrescribe automáticamente a `status = 'pending'`. Si quien graba pertenece a `public.admins`, ingresa automáticamente como `status = 'approved'` y `auto_approved = true`.
   - `enforce_claim_insert_rules`: Todo reclamo de vecino común ingresa obligatoriamente con `status = 'received'` y `priority = 'medium'`.
5. **Inmutabilidad de trazas GPS originales (`public.trip_tracks`)**:
   - El trigger `trg_prevent_trip_tracks_mutation` bloquea cualquier `UPDATE` o `DELETE` sobre `public.trip_tracks`, garantizando que la evidencia GPS cruda nunca pueda alterarse.
6. **Privacidad de los vecinos**:
   - Los nombres y correos electrónicos (`public.profiles`) son datos internos exclusivos para gestión municipal.
   - Los endpoints que consumen los vecinos para ver el mapa de caminos consolidados (`get_consolidated_roads_map`) devuelven únicamente geometrías consolidadas, nombres normalizados, jerarquía y longitud, sin exponer jamás `user_id`, nombre ni email de quién grabó cada tramo.
7. **Almacenamiento privado de fotografías (`claim-photos`)**:
   - El bucket `claim-photos` de Supabase Storage está configurado como **privado (`public = false`)** con límite de 5 MB por archivo y tipos MIME restringidos (`image/jpeg`, `image/png`, `image/webp`).
   - Las fotos solo pueden visualizarse mediante **URLs firmadas temporales (`createSignedUrls`)** con vencimiento de 1 hora, y las políticas RLS de `storage.objects` solo permiten a cada vecino acceder a su propia carpeta `{user_id}/*` (mientras que los administradores pueden auditar todas).

---

## 2. Matriz de Políticas RLS por Tabla

| Tabla | Rol Anónimo (`anon`) | Vecino Autenticado (`authenticated`) | Administrador (`public.is_admin()`) |
| :--- | :--- | :--- | :--- |
| `profiles` | Bloqueado | Lee y edita solo su propio perfil (`id = auth.uid()`) | Lee todos los perfiles |
| `admins` | Bloqueado | Solo puede consultar si su propio `user_id` está en `admins` | Lectura y gestión completa |
| `trips` | Bloqueado | Inserta y lee solo sus propios recorridos (`user_id = auth.uid()`). Sin `UPDATE`/`DELETE` | Lee todos y valida mediante RPCs auditados |
| `trip_tracks` | Bloqueado | Inserta y lee solo trazas de sus propios recorridos. Inmutable (` UPDATE`/`DELETE` prohibidos) | Lee todas las trazas completas |
| `roads` | Bloqueado | Solo lectura (`SELECT`) de caminos consolidados (sin datos personales) | Lectura y gestión completa |
| `road_segments` | Bloqueado | Solo lectura (`SELECT`) de tramos consolidados | Lectura y gestión completa |
| `trip_segment_usage` | Bloqueado | Bloqueado | Exclusivo administradores |
| `road_name_aliases` | Bloqueado | Bloqueado | Exclusivo administradores |
| `claim_categories` | Bloqueado | Lee categorías activas (o vinculadas a reclamos propios históricos) | CRUD completo |
| `claims` | Bloqueado | Inserta y lee solo sus propios reclamos (`user_id = auth.uid()`). Sin `UPDATE`/`DELETE` | Lee y actualiza todos |
| `claim_photos` | Bloqueado | Inserta y lee solo fotos de sus propios reclamos | Lee e inserta todas |
| `claim_history` | Bloqueado | Lee solo el historial de sus propios reclamos | Lee e inserta historial |
| `notifications` | Bloqueado | Lee sus propios avisos y los marca como leídos | Lee e inserta avisos |
| `audit_log` | Bloqueado | Bloqueado | Exclusivo administradores |
| `settings` | Bloqueado | Bloqueado | Exclusivo administradores |

---

## 3. Endurecimiento Adicional (Migraciones 020–021 y App Móvil)
1. **Privilegios por defecto y Whitelist de RPCs (Migración 020 y 021):**
   - `ALTER DEFAULT PRIVILEGES` revoca `EXECUTE` público sobre nuevas funciones.
   - `REVOKE ALL` sobre funciones de `public` (excluyendo triggers y extensiones) y `GRANT EXECUTE` explícito únicamente a la lista blanca de **51 RPCs** consumidas por los clientes autenticados.
   - `admin_recalculate_intervention_metrics` y `unconsolidate_trip` aplican guarda estricta `public.is_admin()`.
2. **RLS por Intervención y Storage de Operarios:**
   - `operator_has_access_to_intervention` restringe lectura/escritura en intervenciones, sesiones, fotos, historial y rutas de `storage.objects` (`{userId}/interventions/...`) únicamente al operario asignado o a administradores.
3. **Concurrencia y Validación en MDE (`admin_save_segment_elevation`):**
   - Exige `p_expected_geom_hash` para rechazar perfiles calculados sobre una geometría desactualizada y valida longitud del payload y rango físico de cotas (`-50` a `500 m`).
4. **Permisos de Ubicación en Android (`App.tsx`, `OperatorWorkspace.tsx`, `MainActivity.java`):**
   - La grabación nativa rechaza `coarseLocation`-only y exige `location === 'granted'` (Ubicación precisa), además de solicitar `POST_NOTIFICATIONS` en Android 13+.
   - `AndroidManifest.xml` mantiene `allowBackup="false"` y no solicita `ACCESS_BACKGROUND_LOCATION`, operando mediante Foreground Service (`foregroundServiceType="location"`).


---

## 4. Endurecimiento Pre-Piloto, Alertas Vecinales, Tramos y Proxy Satelital (Migraciones 022–026)

1. **Cierre de escrituras directas y protección XSS (Migración 022 + Frontend):**
   - Revocación de escrituras directas por RLS en tablas gestionadas por RPC; todas las mutaciones de reclamos, recorridos e intervenciones pasan por funciones `SECURITY DEFINER` con validaciones de propiedad, estado y límites.
   - Escape HTML estricto (`apps/admin/src/lib/htmlEscape.ts`) en todos los popups de `AdminMap.tsx` y `ConsolidatedRoadsMap.tsx`, verificado con tests unitarios en Vitest.
2. **Mapa Colaborativo de Alertas Vecinales sin exposición de PII (Migración 023):**
   - `get_public_claim_alerts` y `get_recent_public_alerts` nunca devuelven `user_id` ni correo electrónico (solo `is_mine`).
   - Las fotografías de alertas públicas activas (`received`, `evaluating`, `in_progress`) se habilitan únicamente vía `public.is_public_alert_photo(name)` y desaparecen automáticamente de Storage y del mapa al pasar el reclamo a `solved` o `dismissed`.
   - Tope de 5 alertas públicas activas por vecino y límites de texto (120 / 600 caracteres) con degradación silenciosa a reclamo privado (el reclamo nunca falla).
3. **Endurecimiento de Estados, Concurrencia y Rutas de Fotos (Migración 024):**
   - `operator_submit_session` bloquea explícitamente intervenciones en estado `rejected` (`SQLSTATE 22023`); la reapertura es exclusiva del Administrador.
   - `pg_advisory_xact_lock` serializa publicaciones concurrentes del mismo usuario antes de verificar el tope de 5 alertas.
   - Prefijo de ruta obligatorio por reclamo `${auth.uid()}/${p_claim_id}/` (y rechazo de `..`) tanto en `storage_path` como en `thumb_path`.
   - Reintento idempotente en `submit_claim_with_photo` nunca muta ni publica un reclamo ya existente.
4. **Reclamos con Tramo Polilínea (Migración 025):**
   - `submit_claim_with_photo` (11 args con `p_segment_points jsonb DEFAULT NULL`, `REVOKE PUBLIC/anon`, `GRANT authenticated`) valida entre 2 y 200 vértices, coordenadas finitas en rango y longitud geográfica `<= 10 km` (`ST_Length(geography)`), derivando `location` del primer vértice e ignorando `p_segment_points` en reintentos idempotentes.
   - `get_admin_map_claims` recreada con `REVOKE PUBLIC/anon` y `GRANT authenticated` devolviendo `segment_geojson` (6 decimales).
5. **Proxy Satelital Copernicus Sentinel-2 y Caché Privada (Migración 026 + `netlify/functions/sentinel-tiles.mjs`):**
   - Bucket privado `sentinel-tiles-cache` (`public = false`, sin políticas de lectura pública ni autenticada; solo accesible vía `service_role` desde la Netlify Function).
   - El proxy acepta únicamente `GET`, verifica el JWT de Supabase y pertenencia a `public.admins`, aplica rate limit por usuario (`200 req/min`), restringe capas a una lista cerrada (`sentinel_mndwi`, `sentinel_truecolor`) con evalscripts fijos en servidor, valida zoom `11..15` y bbox configurable, y activa circuit breaker server-side hacia NASA GIBS ante cuota agotada.
6. **Firma Release Definitiva de Android (`build.gradle` + `.github/workflows/build-apk.yml`):**
   - Keystore PKCS12 fija almacenada únicamente fuera del repositorio y en GitHub Actions Secrets (`*.jks`, `*.keystore`, `*.p12` ignorados en `.gitignore`).
   - El workflow falla si falta algún secret, elimina `/tmp/release.jks` siempre (`if: always()`), y valida la firma con `apksigner verify` comparando la huella SHA-256 contra el certificado definitivo esperado antes de publicar el release.
7. **Aislamiento de datos offline por cuenta (`apps/mobile/src/lib/localDb.ts`):**
   - Todas las estructuras persistidas localmente (`ActiveRecordingSession`, `PendingTripOutboxItem`, `PendingClaimOutboxItem`, `PendingInterventionOutboxItem`, cachés de operario y sesión activa de operario en `localStorage`) se etiquetan con `owner_user_id` y claves separadas por usuario.
   - Al sincronizar o recuperar sesiones, solo se leen y envían los ítems cuyo `owner_user_id` coincide exactamente con el usuario autenticado; cerrar sesión detiene el GPS y limpia el estado en memoria preservando los datos pendientes bajo su propietario original.
