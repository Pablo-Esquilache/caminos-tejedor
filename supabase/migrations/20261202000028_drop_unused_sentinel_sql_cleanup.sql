-- =============================================================================
-- Migración 028: Eliminar función SQL sin uso cleanup_old_sentinel_cache
-- =============================================================================
-- La limpieza de tiles antiguos en sentinel-tiles-cache se realiza únicamente
-- mediante la API oficial de Supabase Storage desde la función programada de
-- Netlify (cleanup-sentinel-cache.mjs) para liberar espacio físico real en disco.
-- =============================================================================

DROP FUNCTION IF EXISTS public.cleanup_old_sentinel_cache(integer);
