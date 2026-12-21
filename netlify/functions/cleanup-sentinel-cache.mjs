// Netlify Scheduled Function (@daily): Depura tiles antiguos (>21 días) del bucket privado
// sentinel-tiles-cache usando la API oficial de Supabase Storage (libera espacio físico real).

const CACHE_BUCKET = 'sentinel-tiles-cache';
const ALLOWED_LAYERS = ['sentinel_mndwi', 'sentinel_truecolor'];
const KEEP_DAYS = 21;

async function listStoragePrefix(supabaseUrl, serviceKey, prefix) {
  const res = await fetch(`${supabaseUrl}/storage/v1/object/list/${CACHE_BUCKET}`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${serviceKey}`,
      apikey: serviceKey,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ prefix, limit: 1000, offset: 0 }),
  });
  if (!res.ok) {
    throw new Error(`Storage list failed (${res.status}) for prefix "${prefix}"`);
  }
  const rows = await res.json();
  return Array.isArray(rows) ? rows : [];
}

async function deleteStoragePrefixes(supabaseUrl, serviceKey, prefixes) {
  let deleted = 0;
  let failedBatches = 0;
  for (let i = 0; i < prefixes.length; i += 100) {
    const chunk = prefixes.slice(i, i + 100);
    try {
      const res = await fetch(`${supabaseUrl}/storage/v1/object/${CACHE_BUCKET}`, {
        method: 'DELETE',
        headers: {
          Authorization: `Bearer ${serviceKey}`,
          apikey: serviceKey,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ prefixes: chunk }),
      });
      if (res.ok) {
        deleted += chunk.length;
      } else {
        failedBatches++;
        console.error(
          `[cleanup-sentinel-cache] Storage delete batch failed (${res.status}) for ${chunk.length} items.`
        );
      }
    } catch (err) {
      failedBatches++;
      const msg = err instanceof Error ? err.message : String(err);
      console.error(
        `[cleanup-sentinel-cache] Network error deleting batch of ${chunk.length} items: ${msg}`
      );
    }
  }
  return { deleted, failedBatches };
}

export default async function cleanupSentinelCache() {
  const supabaseUrl = process.env.SUPABASE_URL || process.env.VITE_SUPABASE_URL;
  const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!supabaseUrl || !serviceKey) {
    console.error(
      '[cleanup-sentinel-cache] Faltan SUPABASE_URL o SUPABASE_SERVICE_ROLE_KEY en Netlify.'
    );
    return new Response(
      JSON.stringify({ ok: false, error: 'Missing Supabase server configuration' }),
      { status: 500, headers: { 'Content-Type': 'application/json' } }
    );
  }

  const cutoffIso = new Date(Date.now() - KEEP_DAYS * 24 * 3600 * 1000).toISOString().slice(0, 10);
  let deleted = 0;
  let failedBatches = 0;
  const errors = [];

  for (const layer of ALLOWED_LAYERS) {
    try {
      const dateEntries = await listStoragePrefix(supabaseUrl, serviceKey, layer);
      for (const dEntry of dateEntries) {
        const dateName = dEntry?.name;
        if (!dateName || !/^\d{4}-\d{2}-\d{2}$/.test(dateName) || dateName >= cutoffIso) continue;

        const dateToDelete = [];
        try {
          const zEntries = await listStoragePrefix(supabaseUrl, serviceKey, `${layer}/${dateName}`);
          for (const zEntry of zEntries) {
            if (!zEntry?.name) continue;
            const xEntries = await listStoragePrefix(
              supabaseUrl,
              serviceKey,
              `${layer}/${dateName}/${zEntry.name}`
            );
            for (const xEntry of xEntries) {
              if (!xEntry?.name) continue;
              const yEntries = await listStoragePrefix(
                supabaseUrl,
                serviceKey,
                `${layer}/${dateName}/${zEntry.name}/${xEntry.name}`
              );
              for (const yEntry of yEntries) {
                if (yEntry?.name && yEntry?.id) {
                  dateToDelete.push(
                    `${layer}/${dateName}/${zEntry.name}/${xEntry.name}/${yEntry.name}`
                  );
                }
              }
            }
          }

          // Borrar por fecha a medida que avanza para no perder progreso si se acerca al timeout
          if (dateToDelete.length > 0) {
            const res = await deleteStoragePrefixes(supabaseUrl, serviceKey, dateToDelete);
            deleted += res.deleted;
            failedBatches += res.failedBatches;
          }
        } catch (dateErr) {
          const msg = dateErr instanceof Error ? dateErr.message : String(dateErr);
          errors.push(msg);
          console.error(
            `[cleanup-sentinel-cache] Error limpiando "${layer}/${dateName}": ${msg}`
          );
        }
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      errors.push(msg);
      console.error(`[cleanup-sentinel-cache] Error recorriendo capa "${layer}": ${msg}`);
    }
  }

  const hasFailures = errors.length > 0 || failedBatches > 0;
  console.log(
    `[cleanup-sentinel-cache] Cutoff=${cutoffIso} | Eliminados=${deleted} | LotesFallidos=${failedBatches} | ErroresListado=${errors.length}`
  );
  return new Response(
    JSON.stringify({
      ok: !hasFailures,
      cutoff: cutoffIso,
      deleted,
      failedBatches,
      errorsCount: errors.length,
    }),
    {
      status: hasFailures ? 500 : 200,
      headers: { 'Content-Type': 'application/json' },
    }
  );
}

export const config = {
  schedule: '@daily',
};
