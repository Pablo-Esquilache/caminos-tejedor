-- =============================================================================
-- Migración 027: Soporte JPEG en caché Sentinel-2 y limpieza automática
-- =============================================================================
-- 1. Habilita 'image/jpeg' en sentinel-tiles-cache (tiles true_color ~10x más livianos).
-- 2. Crea cleanup_old_sentinel_cache(p_keep_days) exclusiva para service_role
--    para depurar tiles antiguos del bucket sin competir con fotos de reclamos.
-- =============================================================================

UPDATE storage.buckets
SET allowed_mime_types = ARRAY['image/png', 'image/jpeg', 'application/json']
WHERE id = 'sentinel-tiles-cache';

CREATE OR REPLACE FUNCTION public.cleanup_old_sentinel_cache(
  p_keep_days integer DEFAULT 21
)
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, storage
AS $$
DECLARE
  v_days integer := LEAST(GREATEST(COALESCE(p_keep_days, 21), 3), 90);
  v_deleted integer := 0;
BEGIN
  DELETE FROM storage.objects
  WHERE bucket_id = 'sentinel-tiles-cache'
    AND created_at < now() - make_interval(days => v_days);

  GET DIAGNOSTICS v_deleted = ROW_COUNT;
  RETURN v_deleted;
END;
$$;

REVOKE ALL ON FUNCTION public.cleanup_old_sentinel_cache(integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.cleanup_old_sentinel_cache(integer) FROM anon;
REVOKE ALL ON FUNCTION public.cleanup_old_sentinel_cache(integer) FROM authenticated;
GRANT EXECUTE ON FUNCTION public.cleanup_old_sentinel_cache(integer) TO service_role;
