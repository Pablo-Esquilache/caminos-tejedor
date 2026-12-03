import type maplibregl from 'maplibre-gl';

export type WaterOverlayProduct =
  | 'sentinel_mndwi'
  | 'sentinel_truecolor'
  | 'modis_721'
  | 'hls_truecolor'
  | 'opera_s1'
  | 'opera_hls';

export interface WaterOverlayProductConfig {
  id: WaterOverlayProduct;
  provider: 'copernicus' | 'nasa_gibs';
  gibsLayerId?: string;
  label: string;
  shortLabel: string;
  resolution: string;
  tileMatrixSet?: string;
  tileSize: 256 | 512;
  minZoom: number;
  maxZoom: number;
  formatExt: 'png' | 'jpg';
  defaultOpacity: number;
  description: string;
  legendItems: Array<{ color: string; border?: string; label: string }>;
}

export const SENTINEL_PROXY_PATH = '/.netlify/functions/sentinel-tiles';
export const WATER_OVERLAY_SOURCE_ID = 'nasa-gibs-water-source';
export const WATER_OVERLAY_LAYER_ID = 'nasa-gibs-water-layer';
export const WATER_OVERLAY_ATTRIBUTION =
  'Contiene datos modificados de Copernicus Sentinel · NASA GIBS / OPERA DSWx (JPL) · MODIS';

const SENTINEL_TEJEDOR_BOUNDS: [number, number, number, number] = [-62.95, -35.8, -61.95, -35.05];

export function isSentinelProduct(product: WaterOverlayProduct): boolean {
  return product === 'sentinel_mndwi' || product === 'sentinel_truecolor';
}

export const WATER_OVERLAY_PRODUCTS: Record<WaterOverlayProduct, WaterOverlayProductConfig> = {
  sentinel_mndwi: {
    id: 'sentinel_mndwi',
    provider: 'copernicus',
    label: 'Sentinel-2 Agua MNDWI (10–20m · Copernicus · sin fondo blanco)',
    shortLabel: 'Sentinel-2 Agua (10–20m)',
    resolution: '10–20 m/píxel',
    tileSize: 512,
    minZoom: 11,
    maxZoom: 15,
    formatExt: 'png',
    defaultOpacity: 0.85,
    description:
      'Índice de agua MNDWI (banda verde 10 m + infrarrojo SWIR 20 m) de Copernicus Sentinel-2 con descarte automático de nubes y ventana de 5 días hasta la fecha elegida.',
    legendItems: [
      { color: '#0d59f2', label: 'Espejo de agua / laguna clara' },
      { color: '#26b8fa', label: 'Agua superficial / anegamiento en bajos' },
    ],
  },
  sentinel_truecolor: {
    id: 'sentinel_truecolor',
    provider: 'copernicus',
    label: 'Sentinel-2 Color Real (10m · Copernicus · alta nitidez)',
    shortLabel: 'Sentinel-2 Color Real (10m)',
    resolution: '10 m/píxel',
    tileSize: 512,
    minZoom: 11,
    maxZoom: 15,
    formatExt: 'jpg',
    defaultOpacity: 0.9,
    description:
      'Foto satelital reciente Sentinel-2 L2A en color real a 10 m/píxel (ventana de 5 días hasta la fecha elegida con menor nubosidad). Permite confirmar visualmente caminos, bajos y lagunas.',
    legendItems: [
      { color: '#1e3a8a', label: 'Agua / lagunas (azul oscuro/negro)' },
      { color: '#f8fafc', border: '#94a3b8', label: 'Nubes (blanco brillante)' },
    ],
  },
  modis_721: {
    id: 'modis_721',
    provider: 'nasa_gibs',
    gibsLayerId: 'MODIS_Terra_CorrectedReflectance_Bands721',
    label: 'NASA MODIS Infrarrojo 7-2-1 (Diario · 250m)',
    shortLabel: 'MODIS 7-2-1 (Diario)',
    resolution: '250 m/píxel',
    tileMatrixSet: 'GoogleMapsCompatible_Level9',
    tileSize: 256,
    minZoom: 0,
    maxZoom: 9,
    formatExt: 'jpg',
    defaultOpacity: 0.75,
    description:
      'Imagen diaria continua NASA MODIS (bandas 7-2-1). Resalta espejos de agua y suelos muy anegados en azul oscuro/negro y vegetación en verde brillante, sin rectángulos blancos.',
    legendItems: [
      { color: '#0f172a', label: 'Agua / lagunas / zonas anegadas' },
      { color: '#22c55e', label: 'Vegetación / cultivos' },
      { color: '#d97706', label: 'Suelo desnudo / rastrojo' },
      { color: '#38bdf8', label: 'Nubes (celeste/turquesa)' },
    ],
  },
  hls_truecolor: {
    id: 'hls_truecolor',
    provider: 'nasa_gibs',
    gibsLayerId: 'HLS_S30_Nadir_BRDF_Adjusted_Reflectance',
    label: 'NASA Color Real (HLS Sentinel-2 · 30m)',
    shortLabel: 'Color Real NASA (30m)',
    resolution: '30 m/píxel',
    tileMatrixSet: 'GoogleMapsCompatible_Level12',
    tileSize: 256,
    minZoom: 0,
    maxZoom: 12,
    formatExt: 'png',
    defaultOpacity: 0.85,
    description:
      'Reflectancia corregida en color real (NASA HLS 30 m). Útil como respaldo si Sentinel-2 directo no está disponible.',
    legendItems: [
      { color: '#1e3a8a', label: 'Agua / lagunas (azul oscuro/negro)' },
      { color: '#f8fafc', border: '#94a3b8', label: 'Nubes (blanco brillante)' },
    ],
  },
  opera_s1: {
    id: 'opera_s1',
    provider: 'nasa_gibs',
    gibsLayerId: 'OPERA_L3_Dynamic_Surface_Water_Extent-Sentinel-1',
    label: 'NASA Radar Sentinel-1 (OPERA DSWx-S1 · 30m)',
    shortLabel: 'Radar S1 NASA (30m)',
    resolution: '30 m/píxel',
    tileMatrixSet: 'GoogleMapsCompatible_Level12',
    tileSize: 256,
    minZoom: 0,
    maxZoom: 12,
    formatExt: 'png',
    defaultOpacity: 0.45,
    description:
      'Compuesto diario UTC de radar SAR (OPERA DSWx-S1). Nota: NASA GIBS pinta la tierra seca de blanco opaco y puede tener rayado de franja.',
    legendItems: [
      { color: '#0000ff', label: 'Agua abierta' },
      { color: '#00ff00', border: '#15803d', label: 'Vegetación inundada' },
      { color: '#ffffff', border: '#94a3b8', label: 'Suelo sin agua (blanco opaco)' },
      { color: '#c8c8c8', border: '#64748b', label: 'Máscara HAND / sombra radar' },
    ],
  },
  opera_hls: {
    id: 'opera_hls',
    provider: 'nasa_gibs',
    gibsLayerId: 'OPERA_L3_Dynamic_Surface_Water_Extent-HLS',
    label: 'NASA Óptico HLS (OPERA DSWx-HLS · 30m)',
    shortLabel: 'Óptico HLS NASA (30m)',
    resolution: '30 m/píxel',
    tileMatrixSet: 'GoogleMapsCompatible_Level12',
    tileSize: 256,
    minZoom: 0,
    maxZoom: 12,
    formatExt: 'png',
    defaultOpacity: 0.45,
    description:
      'Clasificación óptica de agua superficial (NASA OPERA DSWx-HLS). Pinta suelo seco en blanco opaco y nubes en gris.',
    legendItems: [
      { color: '#0000ff', label: 'Agua abierta' },
      { color: '#b4d5f4', border: '#0284c7', label: 'Agua superficial parcial' },
      { color: '#ffffff', border: '#94a3b8', label: 'Suelo sin agua (blanco opaco)' },
      { color: '#afafaf', border: '#475569', label: 'Nube (sin dato óptico)' },
    ],
  },
};

const TEJEDOR_Z10_TILES: Array<{ z: number; x: number; y: number }> = [
  { z: 10, x: 333, y: 619 },
  { z: 10, x: 334, y: 619 },
  { z: 10, x: 333, y: 620 },
  { z: 10, x: 334, y: 620 },
];

const VECTOR_SOURCE_IDS = new Set([
  'admin-low-zones',
  'interventions-layer',
  'consolidated-roads',
  'admin-claims',
  'admin-claims-segments',
  'admin-trips',
  'single-trip',
  'single-trip-pts',
]);

export function getUtcDateString(daysAgo = 0): string {
  const now = new Date();
  const utcMs = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() - daysAgo);
  return new Date(utcMs).toISOString().slice(0, 10);
}

export function buildGibsTileUrlTemplate(product: WaterOverlayProduct, dateIso: string): string {
  const cfg = WATER_OVERLAY_PRODUCTS[product];
  const cleanDate = /^\d{4}-\d{2}-\d{2}$/.test(dateIso) ? dateIso : getUtcDateString(1);
  return `https://gibs.earthdata.nasa.gov/wmts/epsg3857/best/${cfg.gibsLayerId}/default/${cleanDate}/${cfg.tileMatrixSet}/{z}/{y}/{x}.${cfg.formatExt}`;
}

export function buildSentinelTileUrlTemplate(product: WaterOverlayProduct, dateIso: string): string {
  const cleanDate = /^\d{4}-\d{2}-\d{2}$/.test(dateIso) ? dateIso : getUtcDateString(1);
  return `${SENTINEL_PROXY_PATH}?layer=${encodeURIComponent(product)}&date=${encodeURIComponent(cleanDate)}&z={z}&x={x}&y={y}`;
}

function buildProbeTileUrl(
  product: WaterOverlayProduct,
  dateIso: string,
  tile: { z: number; x: number; y: number }
): string {
  const cfg = WATER_OVERLAY_PRODUCTS[product];
  return `https://gibs.earthdata.nasa.gov/wmts/epsg3857/best/${cfg.gibsLayerId}/default/${dateIso}/${cfg.tileMatrixSet}/${tile.z}/${tile.y}/${tile.x}.${cfg.formatExt}`;
}

export interface SentinelDatesResult {
  dates: string[];
  fallbackTriggered: boolean;
}

/**
 * Consulta las fechas recientes disponibles en Copernicus Sentinel-2 vía el proxy seguro.
 * Si el proxy responde 503 / X-Sentinel-Fallback: nasa-gibs (o no está disponible en dev local),
 * indica fallbackTriggered = true para conmutar automáticamente a NASA GIBS.
 */
export async function fetchSentinelAvailableDates(
  accessToken: string | null,
  signal?: AbortSignal
): Promise<SentinelDatesResult> {
  if (!accessToken) {
    return { dates: [], fallbackTriggered: true };
  }

  const todayUtc = getUtcDateString(0);
  const cacheKey = `caminos_sentinel_dates_v1_${todayUtc}`;
  try {
    const cached = sessionStorage.getItem(cacheKey);
    if (cached) {
      const parsed = JSON.parse(cached);
      if (Array.isArray(parsed) && parsed.length > 0) {
        return { dates: parsed as string[], fallbackTriggered: false };
      }
    }
  } catch {
    // Ignorar errores de sessionStorage
  }

  try {
    const res = await fetch(`${SENTINEL_PROXY_PATH}?action=dates`, {
      headers: { Authorization: `Bearer ${accessToken}` },
      signal,
    });
    if (res.status === 503 || res.status === 404 || res.headers.get('X-Sentinel-Fallback') === 'nasa-gibs') {
      return { dates: [], fallbackTriggered: true };
    }
    if (!res.ok) {
      return { dates: [], fallbackTriggered: true };
    }
    const contentType = res.headers.get('content-type') || '';
    if (!contentType.includes('application/json')) {
      return { dates: [], fallbackTriggered: true };
    }
    const data = await res.json();
    const dates = Array.isArray(data?.dates) ? (data.dates as string[]) : [];
    if (dates.length > 0) {
      try {
        sessionStorage.setItem(cacheKey, JSON.stringify(dates));
      } catch {
        // Ignorar cuota sessionStorage
      }
    }
    return { dates, fallbackTriggered: false };
  } catch (err: any) {
    if (err?.name === 'AbortError') {
      return { dates: [], fallbackTriggered: false };
    }
    return { dates: [], fallbackTriggered: true };
  }
}

export async function probeAvailableDatesForTejedor(
  product: WaterOverlayProduct,
  lookbackDays = 15,
  signal?: AbortSignal
): Promise<string[]> {
  if (isSentinelProduct(product)) {
    return [];
  }
  const clampedDays = Math.min(15, Math.max(1, lookbackDays));
  const todayUtc = getUtcDateString(0);
  const cacheKey = `caminos_gibs_dates_v1_${product}_${todayUtc}`;

  try {
    const cached = sessionStorage.getItem(cacheKey);
    if (cached) {
      const parsed = JSON.parse(cached);
      if (Array.isArray(parsed) && parsed.length > 0) {
        return parsed as string[];
      }
    }
  } catch {
    // sessionStorage deshabilitado o lleno
  }

  const candidateDates: string[] = [];
  for (let d = 0; d < clampedDays; d++) {
    candidateDates.push(getUtcDateString(d));
  }

  const datesWithPass: string[] = [];
  const BATCH_SIZE = 5;

  const probeTiles =
    WATER_OVERLAY_PRODUCTS[product].maxZoom < 10
      ? [
          { z: 9, x: 166, y: 309 },
          { z: 9, x: 167, y: 309 },
        ]
      : TEJEDOR_Z10_TILES;

  for (let i = 0; i < candidateDates.length; i += BATCH_SIZE) {
    if (signal?.aborted) break;
    const batch = candidateDates.slice(i, i + BATCH_SIZE);
    const batchResults = await Promise.all(
      batch.map(async (dateIso) => {
        if (signal?.aborted) return null;
        try {
          const tileChecks = await Promise.all(
            probeTiles.map(async (tile) => {
              const res = await fetch(buildProbeTileUrl(product, dateIso, tile), { signal });
              if (!res.ok) return 0;
              const buf = await res.arrayBuffer();
              return buf.byteLength;
            })
          );
          const maxBytes = Math.max(0, ...tileChecks);
          return maxBytes > 1800 ? dateIso : null;
        } catch {
          return null;
        }
      })
    );
    for (const hit of batchResults) {
      if (hit) datesWithPass.push(hit);
    }
  }

  if (!signal?.aborted && datesWithPass.length > 0) {
    try {
      sessionStorage.setItem(cacheKey, JSON.stringify(datesWithPass));
    } catch {
      // Ignorar errores de cuota en sessionStorage
    }
  }

  return datesWithPass;
}

export function findFirstVectorLayerId(map: maplibregl.Map): string | undefined {
  const layers = map.getStyle()?.layers;
  if (!Array.isArray(layers)) return undefined;
  for (const layer of layers) {
    if ('source' in layer && typeof layer.source === 'string' && VECTOR_SOURCE_IDS.has(layer.source)) {
      return layer.id;
    }
  }
  return undefined;
}

export function syncWaterOverlayOnMap(
  map: maplibregl.Map,
  options: {
    enabled: boolean;
    product: WaterOverlayProduct;
    dateIso: string;
    opacity: number;
  }
): void {
  if (!map.getStyle()) return;

  if (map.getLayer(WATER_OVERLAY_LAYER_ID)) {
    map.removeLayer(WATER_OVERLAY_LAYER_ID);
  }
  if (map.getSource(WATER_OVERLAY_SOURCE_ID)) {
    map.removeSource(WATER_OVERLAY_SOURCE_ID);
  }

  if (!options.enabled || !options.dateIso) {
    return;
  }

  const cfg = WATER_OVERLAY_PRODUCTS[options.product];
  const isSentinel = isSentinelProduct(options.product);
  const tileUrl = isSentinel
    ? buildSentinelTileUrlTemplate(options.product, options.dateIso)
    : buildGibsTileUrlTemplate(options.product, options.dateIso);
  const beforeId = findFirstVectorLayerId(map);

  map.addSource(WATER_OVERLAY_SOURCE_ID, {
    type: 'raster',
    tiles: [tileUrl],
    tileSize: cfg.tileSize,
    minzoom: cfg.minZoom,
    maxzoom: cfg.maxZoom,
    ...(isSentinel ? { bounds: SENTINEL_TEJEDOR_BOUNDS } : {}),
    attribution: WATER_OVERLAY_ATTRIBUTION,
  });

  map.addLayer(
    {
      id: WATER_OVERLAY_LAYER_ID,
      type: 'raster',
      source: WATER_OVERLAY_SOURCE_ID,
      paint: {
        'raster-opacity': Math.max(0.1, Math.min(1, options.opacity)),
        'raster-resampling': isSentinel ? 'linear' : 'nearest',
      },
    },
    beforeId
  );
}
