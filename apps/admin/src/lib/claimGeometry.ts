import type { WorkExecutionMode } from '@shared';

export interface LinkableClaimGeometry {
  lat: number;
  lon: number;
  segment_geojson?: {
    type: 'LineString';
    coordinates: Array<[number, number]>;
  } | null;
}

export type ClaimToPlannedResult =
  | {
      ok: true;
      definitionMode: 'freehand_draw';
      plannedGeojson: { type: 'LineString'; coordinates: Array<[number, number]> };
      clickedPoints: Array<[number, number]>;
      plannedLengthM: number;
    }
  | {
      ok: true;
      definitionMode: 'punctual_point';
      plannedGeojson: { type: 'Point'; coordinates: [number, number] };
      clickedPoints: Array<[number, number]>;
      plannedLengthM: 0;
    }
  | {
      ok: false;
      mismatch: 'segment_in_punctual' | 'point_in_linear' | 'invalid_coords';
      suggestedMode?: WorkExecutionMode;
      reason: string;
    };

/**
 * Distancia geodésica aproximada (Haversine) en metros de una polilínea [lon, lat].
 * Usada tanto en dibujo libre manual como al precargar un tramo desde un reclamo.
 */
export function estimatePolylineMeters(coords: Array<[number, number]>): number {
  if (!Array.isArray(coords) || coords.length < 2) return 0;
  const R = 6371000;
  let total = 0;
  for (let i = 1; i < coords.length; i++) {
    const [lon1, lat1] = coords[i - 1];
    const [lon2, lat2] = coords[i];
    const dLat = ((lat2 - lat1) * Math.PI) / 180;
    const dLon = ((lon2 - lon1) * Math.PI) / 180;
    const a =
      Math.sin(dLat / 2) * Math.sin(dLat / 2) +
      Math.cos((lat1 * Math.PI) / 180) *
        Math.cos((lat2 * Math.PI) / 180) *
        Math.sin(dLon / 2) *
        Math.sin(dLon / 2);
    const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
    total += R * c;
  }
  return Math.round(total);
}

/**
 * Convierte la ubicación (punto o tramo) de un reclamo en la geometría planificada
 * de una intervención, clonando coordenadas para evitar mutaciones compartidas.
 * Nunca cambia la modalidad en silencio: si no coincide, devuelve el motivo y modo sugerido.
 */
export function claimToPlannedGeometry(
  claim: LinkableClaimGeometry,
  executionMode: WorkExecutionMode
): ClaimToPlannedResult {
  const hasSegment =
    claim.segment_geojson?.type === 'LineString' &&
    Array.isArray(claim.segment_geojson.coordinates) &&
    claim.segment_geojson.coordinates.length >= 2 &&
    claim.segment_geojson.coordinates.every(
      (c) => Array.isArray(c) && Number.isFinite(c[0]) && Number.isFinite(c[1])
    );

  if (hasSegment) {
    if (executionMode !== 'linear') {
      return {
        ok: false,
        mismatch: 'segment_in_punctual',
        suggestedMode: 'linear',
        reason:
          'Este reclamo tiene un tramo marcado, pero la intervención está en modalidad Puntual. Cambiá a Lineal para usar el tramo.',
      };
    }

    const clonedCoords: Array<[number, number]> = claim.segment_geojson!.coordinates.map(
      ([lon, lat]) => [lon, lat]
    );
    const clonedClicks: Array<[number, number]> = clonedCoords.map(([lon, lat]) => [lon, lat]);

    return {
      ok: true,
      definitionMode: 'freehand_draw',
      plannedGeojson: { type: 'LineString', coordinates: clonedCoords },
      clickedPoints: clonedClicks,
      plannedLengthM: estimatePolylineMeters(clonedCoords),
    };
  }

  if (!Number.isFinite(claim.lat) || !Number.isFinite(claim.lon)) {
    return {
      ok: false,
      mismatch: 'invalid_coords',
      reason: 'El reclamo seleccionado no tiene coordenadas válidas.',
    };
  }

  if (executionMode !== 'punctual') {
    return {
      ok: false,
      mismatch: 'point_in_linear',
      suggestedMode: 'punctual',
      reason:
        'Este reclamo es un punto único y no alcanza para trazar una línea. Cambiá a modalidad Puntual o trazá el tramo manualmente en el mapa.',
    };
  }

  const pt: [number, number] = [claim.lon, claim.lat];
  return {
    ok: true,
    definitionMode: 'punctual_point',
    plannedGeojson: { type: 'Point', coordinates: [pt[0], pt[1]] },
    clickedPoints: [[pt[0], pt[1]]],
    plannedLengthM: 0,
  };
}
