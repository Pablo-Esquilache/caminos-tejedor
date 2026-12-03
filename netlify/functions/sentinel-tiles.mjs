// Netlify Function (Node 22): Proxy seguro + caché en Supabase Storage para tiles Sentinel-2 (Copernicus CDSE)
// Rutas:
//   GET /.netlify/functions/sentinel-tiles?action=dates
//   GET /.netlify/functions/sentinel-tiles?layer=sentinel_mndwi|sentinel_truecolor&date=YYYY-MM-DD&z=12&x=...&y=...

const TOKEN_URL =
  'https://identity.dataspace.copernicus.eu/auth/realms/CDSE/protocol/openid-connect/token';
const CATALOG_URL = 'https://sh.dataspace.copernicus.eu/api/v1/catalog/1.0.0/search';
const PROCESS_URL = 'https://sh.dataspace.copernicus.eu/api/v1/process';
const CACHE_BUCKET = 'sentinel-tiles-cache';

const ALLOWED_LAYERS = new Set(['sentinel_mndwi', 'sentinel_truecolor']);
const MIN_ZOOM = 11;
const MAX_ZOOM = 15;
const RATE_LIMIT_PER_MIN = 200;
const CIRCUIT_BREAKER_MS = 10 * 60 * 1000; // 10 min

// Estado efímero en memoria por instancia warm de la función
let cachedOAuthToken = null;
let cachedOAuthExpiresAt = 0;
let circuitOpenUntil = 0;
let cachedDatesPayload = null;
let cachedDatesExpiresAt = 0;
const userRateMap = new Map();

function parseBboxEnv() {
  const raw = process.env.SENTINEL_BBOX || '-62.95,-35.80,-61.95,-35.05';
  const parts = raw.split(',').map((n) => Number(n.trim()));
  if (parts.length === 4 && parts.every((n) => Number.isFinite(n))) {
    return parts; // [minLon, minLat, maxLon, maxLat]
  }
  return [-62.95, -35.80, -61.95, -35.05];
}

function getMndwiThresholds() {
  const low = Number(process.env.MNDWI_THRESHOLD_LOW ?? '0.05');
  const high = Number(process.env.MNDWI_THRESHOLD_HIGH ?? '0.25');
  return {
    low: Number.isFinite(low) ? low : 0.05,
    high: Number.isFinite(high) ? high : 0.25,
  };
}

function getEvalscript(layer) {
  if (layer === 'sentinel_truecolor') {
    return `//VERSION=3
function setup() {
  return {
    input: ["B04", "B03", "B02", "dataMask"],
    output: { bands: 4 }
  };
}
function evaluatePixel(s) {
  return [s.B04 * 2.6, s.B03 * 2.6, s.B02 * 2.6, s.dataMask];
}`;
  }
  const { low, high } = getMndwiThresholds();
  return `//VERSION=3
function setup() {
  return {
    input: ["B03", "B11", "SCL", "dataMask"],
    output: { bands: 4 }
  };
}
function evaluatePixel(s) {
  if (s.dataMask === 0) return [0, 0, 0, 0];
  if (s.SCL === 3 || s.SCL === 8 || s.SCL === 9 || s.SCL === 10) return [0, 0, 0, 0];
  const mndwi = (s.B03 - s.B11) / (s.B03 + s.B11 + 0.0001);
  if (mndwi > ${high}) return [0.05, 0.35, 0.95, 0.85];
  if (mndwi > ${low}) return [0.15, 0.72, 0.98, 0.65];
  return [0, 0, 0, 0];
}`;
}

function tileToBbox3857(z, x, y) {
  const originShift = 20037508.342789244;
  const tileSize = (2 * originShift) / Math.pow(2, z);
  const minX = -originShift + x * tileSize;
  const maxX = minX + tileSize;
  const maxY = originShift - y * tileSize;
  const minY = maxY - tileSize;
  return [minX, minY, maxX, maxY];
}

function tileToBboxLonLat(z, x, y) {
  const n = Math.pow(2, z);
  const minLon = (x / n) * 360 - 180;
  const maxLon = ((x + 1) / n) * 360 - 180;
  const latRadMax = Math.atan(Math.sinh(Math.PI * (1 - (2 * y) / n)));
  const latRadMin = Math.atan(Math.sinh(Math.PI * (1 - (2 * (y + 1)) / n)));
  return [minLon, (latRadMin * 180) / Math.PI, maxLon, (latRadMax * 180) / Math.PI];
}

function bboxesIntersect(a, b) {
  return !(a[2] < b[0] || a[0] > b[2] || a[3] < b[1] || a[1] > b[3]);
}

function checkRateLimit(userId) {
  const now = Date.now();
  const entry = userRateMap.get(userId);
  if (!entry || now > entry.resetAt) {
    userRateMap.set(userId, { count: 1, resetAt: now + 60_000 });
    return true;
  }
  if (entry.count >= RATE_LIMIT_PER_MIN) {
    return false;
  }
  entry.count++;
  return true;
}

async function verifyAdminJwt(authHeader) {
  const supabaseUrl = process.env.SUPABASE_URL || process.env.VITE_SUPABASE_URL;
  const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!supabaseUrl || !serviceKey) {
    return { ok: false, status: 503, error: 'Configuración de Supabase incompleta en el servidor.' };
  }

  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    return { ok: false, status: 401, error: 'Token de autenticación requerido.' };
  }
  const jwt = authHeader.slice(7).trim();
  if (!jwt) {
    return { ok: false, status: 401, error: 'Token vacío.' };
  }

  const userRes = await fetch(`${supabaseUrl}/auth/v1/user`, {
    headers: {
      Authorization: `Bearer ${jwt}`,
      apikey: serviceKey,
    },
  });
  if (!userRes.ok) {
    return { ok: false, status: 401, error: 'Sesión inválida o expirada.' };
  }
  const user = await userRes.json();
  if (!user?.id) {
    return { ok: false, status: 401, error: 'Usuario no identificado.' };
  }

  const adminRes = await fetch(
    `${supabaseUrl}/rest/v1/admins?user_id=eq.${encodeURIComponent(user.id)}&select=user_id&limit=1`,
    {
      headers: {
        Authorization: `Bearer ${serviceKey}`,
        apikey: serviceKey,
      },
    }
  );
  if (!adminRes.ok) {
    return { ok: false, status: 503, error: 'No se pudo verificar rol de administrador.' };
  }
  const rows = await adminRes.json();
  if (!Array.isArray(rows) || rows.length === 0) {
    return { ok: false, status: 403, error: 'Permiso denegado: solo administradores.' };
  }

  return { ok: true, userId: user.id, supabaseUrl, serviceKey };
}

async function getCopernicusToken() {
  const clientId = process.env.COPERNICUS_CLIENT_ID;
  const clientSecret = process.env.COPERNICUS_CLIENT_SECRET;
  if (!clientId || !clientSecret) {
    const err = new Error('COPERNICUS_NOT_CONFIGURED');
    err.fallback = true;
    throw err;
  }

  const now = Date.now();
  if (cachedOAuthToken && now < cachedOAuthExpiresAt) {
    return cachedOAuthToken;
  }

  const res = await fetch(TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'client_credentials',
      client_id: clientId,
      client_secret: clientSecret,
    }),
  });
  if (!res.ok) {
    const err = new Error(`Copernicus OAuth ${res.status}`);
    if (res.status === 429 || res.status >= 500) err.fallback = true;
    throw err;
  }
  const data = await res.json();
  cachedOAuthToken = data.access_token;
  cachedOAuthExpiresAt = now + Math.max(60, (Number(data.expires_in || 600) - 60)) * 1000;
  return cachedOAuthToken;
}

async function readStorageCache(supabaseUrl, serviceKey, objectPath) {
  try {
    const res = await fetch(
      `${supabaseUrl}/storage/v1/object/${CACHE_BUCKET}/${objectPath}`,
      {
        headers: {
          Authorization: `Bearer ${serviceKey}`,
          apikey: serviceKey,
        },
      }
    );
    if (!res.ok) return null;
    return Buffer.from(await res.arrayBuffer());
  } catch {
    return null;
  }
}

async function writeStorageCache(supabaseUrl, serviceKey, objectPath, buffer, contentType) {
  try {
    await fetch(`${supabaseUrl}/storage/v1/object/${CACHE_BUCKET}/${objectPath}`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${serviceKey}`,
        apikey: serviceKey,
        'Content-Type': contentType,
        'x-upsert': 'true',
      },
      body: buffer,
    });
  } catch {
    // Error de escritura de caché no debe romper la entrega del tile
  }
}

function jsonResp(status, payload, extraHeaders = {}) {
  return {
    statusCode: status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      ...extraHeaders,
    },
    body: JSON.stringify(payload),
  };
}

function fallbackResp(reason) {
  return jsonResp(
    503,
    { error: reason, fallback: 'nasa-gibs' },
    { 'X-Sentinel-Fallback': 'nasa-gibs' }
  );
}

export async function handler(event) {
  if (event.httpMethod !== 'GET') {
    return jsonResp(405, { error: 'Método no permitido. Solo GET.' });
  }

  const auth = await verifyAdminJwt(
    event.headers?.authorization || event.headers?.Authorization
  );
  if (!auth.ok) {
    return jsonResp(auth.status, { error: auth.error });
  }

  if (!checkRateLimit(auth.userId)) {
    return jsonResp(429, { error: 'Límite de tasa alcanzado. Reintentá en unos segundos.' });
  }

  if (Date.now() < circuitOpenUntil) {
    return fallbackResp('Cuota Sentinel-2 temporalmente agotada (circuit breaker activo).');
  }

  const qs = event.queryStringParameters || {};
  const action = qs.action || 'tile';
  const bbox = parseBboxEnv();

  // ---------------------------------------------------------------------------
  // ACCIÓN 1: ?action=dates (últimas pasadas limpias Sentinel-2 del Catalog API)
  // ---------------------------------------------------------------------------
  if (action === 'dates') {
    if (cachedDatesPayload && Date.now() < cachedDatesExpiresAt) {
      return jsonResp(200, cachedDatesPayload, { 'X-Sentinel-Cache': 'MEM-HIT' });
    }

    try {
      const token = await getCopernicusToken();
      const now = new Date();
      const from = new Date(now.getTime() - 45 * 86400 * 1000);
      const res = await fetch(CATALOG_URL, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          bbox,
          datetime: `${from.toISOString()}/${now.toISOString()}`,
          collections: ['sentinel-2-l2a'],
          limit: 40,
        }),
      });

      if (res.status === 429 || res.status === 402 || res.status >= 500) {
        circuitOpenUntil = Date.now() + CIRCUIT_BREAKER_MS;
        return fallbackResp(`Copernicus Catalog respondió ${res.status}`);
      }
      if (!res.ok) {
        return fallbackResp(`Error Catalog API (${res.status})`);
      }

      const data = await res.json();
      const byDate = new Map();
      for (const f of data.features || []) {
        const dt = f?.properties?.datetime;
        if (!dt) continue;
        const dateIso = String(dt).slice(0, 10);
        const cloud = Number(f?.properties?.['eo:cloud_cover'] ?? 100);
        const prev = byDate.get(dateIso);
        if (!prev || cloud < prev.cloud_cover) {
          byDate.set(dateIso, { date: dateIso, cloud_cover: Math.round(cloud * 10) / 10 });
        }
      }

      const allScenes = [...byDate.values()].sort((a, b) => b.date.localeCompare(a.date));
      const cleanScenes = allScenes.filter((s) => s.cloud_cover <= 35);
      const selected = (cleanScenes.length > 0 ? cleanScenes : allScenes).slice(0, 8);

      const payload = {
        dates: selected.map((s) => s.date),
        scenes: selected,
        fetched_at: new Date().toISOString(),
      };
      cachedDatesPayload = payload;
      cachedDatesExpiresAt = Date.now() + 6 * 3600 * 1000;
      return jsonResp(200, payload, { 'X-Sentinel-Cache': 'MISS' });
    } catch (err) {
      if (err?.fallback) {
        circuitOpenUntil = Date.now() + CIRCUIT_BREAKER_MS;
      }
      return fallbackResp('No se pudo consultar Copernicus Catalog API.');
    }
  }

  // ---------------------------------------------------------------------------
  // ACCIÓN 2: Tile PNG 512x512 con caché en Supabase Storage
  // ---------------------------------------------------------------------------
  const layer = String(qs.layer || '');
  const dateIso = String(qs.date || '');
  const z = Number(qs.z);
  const x = Number(qs.x);
  const y = Number(qs.y);

  if (!ALLOWED_LAYERS.has(layer)) {
    return jsonResp(400, { error: 'Capa no permitida.' });
  }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dateIso)) {
    return jsonResp(400, { error: 'Fecha inválida (formato YYYY-MM-DD).' });
  }
  if (
    !Number.isInteger(z) ||
    !Number.isInteger(x) ||
    !Number.isInteger(y) ||
    z < MIN_ZOOM ||
    z > MAX_ZOOM ||
    x < 0 ||
    y < 0 ||
    x >= Math.pow(2, z) ||
    y >= Math.pow(2, z)
  ) {
    return jsonResp(400, { error: `Coordenadas de tile fuera de rango permitido (z ${MIN_ZOOM}..${MAX_ZOOM}).` });
  }

  const tileLonLat = tileToBboxLonLat(z, x, y);
  if (!bboxesIntersect(tileLonLat, bbox)) {
    return jsonResp(400, { error: 'Tile fuera del área geográfica configurada.' });
  }

  const cachePath = `${layer}/${dateIso}/${z}/${x}/${y}.png`;
  const cachedPng = await readStorageCache(auth.supabaseUrl, auth.serviceKey, cachePath);
  if (cachedPng && cachedPng.length > 0) {
    return {
      statusCode: 200,
      isBase64Encoded: true,
      headers: {
        'Content-Type': 'image/png',
        'Cache-Control': 'private, max-age=86400',
        'X-Sentinel-Cache': 'STORAGE-HIT',
      },
      body: cachedPng.toString('base64'),
    };
  }

  try {
    const token = await getCopernicusToken();
    const endDate = new Date(`${dateIso}T23:59:59Z`);
    const startDate = new Date(endDate.getTime() - 4 * 86400 * 1000); // ventana 5 días leastCC (1.0 PU exacto, sin huecos de órbita)
    const bbox3857 = tileToBbox3857(z, x, y);

    const res = await fetch(PROCESS_URL, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
        Accept: 'image/png',
      },
      body: JSON.stringify({
        input: {
          bounds: {
            bbox: bbox3857,
            properties: { crs: 'http://www.opengis.net/def/crs/EPSG/0/3857' },
          },
          data: [
            {
              type: 'sentinel-2-l2a',
              dataFilter: {
                timeRange: {
                  from: startDate.toISOString(),
                  to: endDate.toISOString(),
                },
                mosaickingOrder: 'leastCC',
              },
            },
          ],
        },
        output: {
          width: 512,
          height: 512,
          responses: [{ identifier: 'default', format: { type: 'image/png' } }],
        },
        evalscript: getEvalscript(layer),
      }),
    });

    if (res.status === 429 || res.status === 402 || res.status >= 500) {
      circuitOpenUntil = Date.now() + CIRCUIT_BREAKER_MS;
      return fallbackResp(`Copernicus Process API respondió ${res.status}`);
    }
    if (!res.ok) {
      return fallbackResp(`Error generando tile Sentinel-2 (${res.status})`);
    }

    const pngBuf = Buffer.from(await res.arrayBuffer());
    await writeStorageCache(auth.supabaseUrl, auth.serviceKey, cachePath, pngBuf, 'image/png');

    return {
      statusCode: 200,
      isBase64Encoded: true,
      headers: {
        'Content-Type': 'image/png',
        'Cache-Control': 'private, max-age=86400',
        'X-Sentinel-Cache': 'STORAGE-MISS',
      },
      body: pngBuf.toString('base64'),
    };
  } catch (err) {
    if (err?.fallback) {
      circuitOpenUntil = Date.now() + CIRCUIT_BREAKER_MS;
    }
    return fallbackResp('Error conectando con Copernicus Process API.');
  }
}
