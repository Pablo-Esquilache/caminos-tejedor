-- =============================================================================
-- Migración 026: Bucket privado de caché para tiles satelitales Sentinel-2
-- =============================================================================
-- Solo accesible vía service_role desde el proxy de servidor (sin políticas
-- públicas ni de usuarios autenticados). No modifica ninguna tabla ni RPC.
-- =============================================================================

INSERT INTO storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
VALUES (
  'sentinel-tiles-cache',
  'sentinel-tiles-cache',
  false,
  2097152, -- 2 MB máx por tile PNG 512x512
  ARRAY['image/png', 'application/json']
)
ON CONFLICT (id) DO UPDATE
SET
  public = false,
  file_size_limit = 2097152,
  allowed_mime_types = ARRAY['image/png', 'application/json'];
