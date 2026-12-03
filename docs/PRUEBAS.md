# Guía de Pruebas Automatizadas, Rendimiento y Despliegue — Caminos Rurales

## 1. Suites de Pruebas Automatizadas en Base de Datos (`npm run db:test`)

El comando `npm run db:test` ejecuta contra Supabase PostgreSQL (dentro de transacciones seguras con `ROLLBACK` automático para no ensuciar datos reales) las **11 suites de verificación**:

1. **`supabase/tests/rls_permissions_test.sql` (Fase 1):** aislamiento entre Vecino A / B, bloqueo de `anon`, inmutabilidad de `trip_tracks` y auto-aprobación de Admin.
2. **`supabase/tests/consolidation_test.sql` (Fase 4):** consolidación PostGIS en `EPSG:32720`, idempotencia, paralelos > 70 m, `ST_Difference`, des-consolidación y privacidad.
3. **`supabase/tests/claims_notifications_test.sql` (Fase 5):** alta idempotente de reclamo + foto, respuesta oficial + historial + notificación In-App y resumen semanal.
4. **`supabase/tests/stats_checks.sql` (Fase 6):** consistencia matemática de totales y asociación espacial PostGIS reclamo → camino.
5. **`supabase/tests/performance_explain_test.sql` (Fase 7):** verificación de índices espaciales `GIST` y `EXPLAIN ANALYZE` en milisegundos.
6. **`supabase/tests/operator_interventions_test.sql` (Fases 9–14):** módulo operarios, deduplicación multi-pasada (ida/vuelta, 90°, multijornada) y permisos por rol.
7. **`supabase/tests/audit_v21_fixes_test.sql` (Migración 021):** `p_expected_geom_hash`, cotas MDE `-50..500`, payload > 300, no-admin y `truncated=true`.
8. **`supabase/tests/security_v22_test.sql` (Migración 022):** cierre de escrituras directas RLS, rutas Storage, asignación, estados, `is_manual_class` y escape HTML.
9. **`supabase/tests/public_claim_alerts_test.sql` (Migración 023):** 12 escenarios de alertas vecinales (privacidad sin PII, Storage `is_public_alert_photo`, `solved`/`dismissed`, tope 5/largos y baja propia/admin).
10. **`supabase/tests/security_v24_test.sql` (Migración 024):** bloqueo de `rejected` (`22023`), prefijo por reclamo `${uid}/${claim_id}/`, advisory lock y reintentos idempotentes coherentes.
11. **`supabase/tests/claim_segments_v25_test.sql` (Migración 025):** reclamo puntual retrocompatible, recta de 2 puntos, curva de 3 puntos, derivación de `location`, bbox solo sobre el tramo + bbox disjunto, validaciones negativas con `SQLERRM LIKE` y revocación a `anon`.

### Suites Frontend (Vitest + TypeScript)
- **Móvil (`npm --prefix apps/mobile test && npm --prefix apps/mobile run typecheck`):** 14/14 tests en `recordingReducer.test.ts` (reductor GPS y geocerca urbana) + `tsc --noEmit`.
- **Admin (`npm --prefix apps/admin test && npm --prefix apps/admin run typecheck`):** 11/11 tests (`htmlEscape.test.ts`, `elevationDem.test.ts`, `claimGeometry.test.ts`) + `tsc --noEmit`.

---

## 1.B. Verificaciones en Node y Checklist de Pruebas de Campo

* **Simulaciones verificadas en Node:**
  * **Detector MDE cóncavo bilateral (`elevationDem.ts`):** 6 perfiles sintéticos de 3 km (`0%` falsos positivos en 3 pendientes suaves y 2 planos con ruido; `9%` / 3 de 34 muestras en depresión real de 1 m).
  * **Flujo de drenaje y pausa (`App.tsx` y `OperatorWorkspace.tsx`):** Pausa manual y Finalizar con 5 puntos pendientes incorporan `5/5` puntos (`cursor=5/5`); auto-pausa con punto #3 fuera del partido corta en el #3 y transiciona a `paused` en `< 80 ms` sin deadlock.
* **Pruebas pendientes en teléfono real (cierre de auditoría móvil):**
  1. Grabar 30 min con pantalla bloqueada en dos marcas distintas.
  2. Repetir con ahorro de batería activado.
  3. Matar la app desde recientes y reabrir (recuperación desde `GpsJournal`).
  4. Elegir "Ubicación aproximada" (debe mostrar aviso y bloquear inicio).
  5. Pausar y finalizar justo al desbloquear (verificar puntos del final).
  6. Cortar GPS a mitad de recorrido.
  7. Confirmar ausencia del "abanico" de líneas hacia antenas del pueblo.
  8. Sacar foto vertical y horizontal y validar orientación correcta.
* **Pruebas específicas de Geocerca Urbana (`npm --prefix apps/mobile test` + campo):**
  1. Iniciar dentro de un pueblo con pantalla bloqueada, salir al camino rural (por 3 accesos conocidos) y verificar que arranca en el borde sin grabar cuadras urbanas.
  2. Pasar por un pueblo intermedio y confirmar que no hay cuerdas artificiales.
  3. Volver al pueblo y finalizar: la traza guardada debe contener solo camino rural.
  4. Matar la app en espera (`0 puntos` dentro del pueblo) y reabrir.
  5. Matar la app ya en el campo y reabrir (recuperación normal).
* **Pruebas visuales en Admin (capa satelital Copernicus Sentinel-2 10 m + NASA GIBS):**
  * Activar *Agua detectada por satélite* (arranca en `Sentinel-2 Agua MNDWI 10m`), alternar a `Sentinel-2 Color Real 10m` para verificar visualmente la misma semana, y probar el respaldo manual a `NASA GIBS`.
  * Verificar que un segundo pase sobre la misma fecha y zona responda desde caché (`X-Sentinel-Cache: STORAGE-HIT`).
* **Pruebas de firma definitiva APK, Alertas Vecinales y Tramos:**
  1. Instalar `caminos-rurales.apk` firmado (desinstalando el `debug` viejo una única vez tras sincronizar lo pendiente).
  2. Instalar un segundo build release encima sin desinstalar y confirmar que conserva sesión y datos locales.
  3. Crear reclamo puntual y reclamo con **Marcar tramo** (2 puntos rectos y 3+ puntos en curva), con cámara y galería, online y en modo avión (confirmar resumen real de publicación al recuperar señal).
  4. Verificar alerta pública en el mapa de vecinos desde otra cuenta y baja propia del aviso.
  5. En Admin: confirmar tramo visible en *Mapa General*, *Gestionar reclamo* y *Planificador de intervenciones* (botón *Usar tramo/ubicación del reclamo como tarea*, y mapa *Satélite + Caminos* por defecto en *Ver y validar*).

---

## 2. Cómo Desplegar en Netlify (Sitio Unificado: PWA + Panel Admin + Proxy Satelital)

El repositorio cuenta con `netlify.toml` en la raíz que compila en un único despliegue tanto la app móvil PWA (`/`), el Panel Admin (`/admin`) y la Netlify Function `/.netlify/functions/sentinel-tiles`:

1. Conectar `Pablo-Esquilache/caminos-tejedor` en [app.netlify.com](https://app.netlify.com/) con `Build command = npm run build` y `Publish directory = dist`.
2. Cargar en **Site configuration → Environment variables**:
   - Públicas de frontend: `VITE_SUPABASE_URL`, `VITE_SUPABASE_ANON_KEY`, `VITE_MAPTILER_API_KEY`, `VITE_MAPBOX_TOKEN`.
   - Exclusivas de servidor (para el proxy Sentinel-2): `COPERNICUS_CLIENT_ID`, `COPERNICUS_CLIENT_SECRET`, `SUPABASE_SERVICE_ROLE_KEY` (y opcionales `SENTINEL_BBOX`, `MNDWI_THRESHOLD_LOW`, `MNDWI_THRESHOLD_HIGH`).
3. En **Supabase → Authentication → URL Configuration**, registrar la URL de Netlify en **Site URL** y **Redirect URLs** (incluyendo `/auth-callback.html`).
