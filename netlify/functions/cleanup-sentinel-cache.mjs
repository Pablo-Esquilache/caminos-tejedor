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
  if (!res.ok) return [];
  const rows = await res.json();
  return Array.isArray(rows) ? rows : [];
}

async function deleteStoragePrefixes(supabaseUrl, serviceKey, prefixes) {
  let deleted = 0;
  for (let i = 0; i < prefixes.length; i += 100) {
    const chunk = prefixes.slice(i, i + 100);
    const res = await fetch(`${supabaseUrl}/storage/v1/object/${CACHE_BUCKET}`, {
      method: 'DELETE',
      headers: {
        Authorization: `Bearer ${serviceKey}`,
        apikey: serviceKey,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ prefixes: chunk }),
    });
    if (res.ok) deleted += chunk.length;
  }
  return deleted;
}

export default async function cleanupSentinelCache() {
  const supabaseUrl = process.env.SUPABASE_URL || process.env.VITE_SUPABASE_URL;
  const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!supabaseUrl || !serviceKey) {
    console.warn('[cleanup-sentinel-cache] Faltan SUPABASE_URL o SUPABASE_SERVICE_ROLE_KEY; se omite limpieza.');
    return new Response('Missing config', { status: 200 });
  }

  const cutoffIso = new Date(Date.now() - KEEP_DAYS * 24 * 3600 * 1000).toISOString().slice(0, 10);
  const toDelete = [];

  for (const layer of ALLOWED_LAYERS) {
    const dateEntries = await listStoragePrefix(supabaseUrl, serviceKey, layer);
    for (const dEntry of dateEntries) {
      const dateName = dEntry?.name;
      if (!dateName || !/^\d{4}-\d{2}-\d{2}$/.test(dateName) || dateName >= cutoffIso) continue;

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
              toDelete.push(`${layer}/${dateName}/${zEntry.name}/${xEntry.name}/${yEntry.name}`);
            }
          }
        }
      }
    }
  }

  const deletedCount = toDelete.length > 0
    ? await deleteStoragePrefixes(supabaseUrl, serviceKey, toDelete)
    : 0;

  console.log(`[cleanup-sentinel-cache] Cutoff=${cutoffIso} | Eliminados=${deletedCount}`);
  return new Response(JSON.stringify({ ok: true, cutoff: cutoffIso, deleted: deletedCount }), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  });
}

export const config = {
  schedule: '@daily',
};
