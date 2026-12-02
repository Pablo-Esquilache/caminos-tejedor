import { describe, expect, it } from 'vitest';
import { claimToPlannedGeometry, estimatePolylineMeters } from './claimGeometry';

describe('claimToPlannedGeometry', () => {
  const segmentClaim = {
    lat: -35.39,
    lon: -62.42,
    segment_geojson: {
      type: 'LineString' as const,
      coordinates: [
        [-62.42, -35.39] as [number, number],
        [-62.42, -35.40] as [number, number],
        [-62.41, -35.40] as [number, number],
      ],
    },
  };

  const pointClaim = {
    lat: -35.39,
    lon: -62.42,
    segment_geojson: null,
  };

  it('precarga tramo en tarea lineal clonando coordenadas y calculando longitud geodésica', () => {
    const res = claimToPlannedGeometry(segmentClaim, 'linear');
    expect(res.ok).toBe(true);
    if (!res.ok) return;

    expect(res.definitionMode).toBe('freehand_draw');
    expect(res.plannedGeojson.type).toBe('LineString');
    expect(res.clickedPoints).toHaveLength(3);
    expect(res.plannedLengthM).toBeGreaterThan(1800);
    expect(res.plannedLengthM).toBeLessThan(2300);
    expect(res.plannedLengthM).toBe(estimatePolylineMeters(segmentClaim.segment_geojson.coordinates));

    // Verificar copia profunda: mutar clickedPoints o plannedGeojson no muta el reclamo original
    res.clickedPoints.push([-62.4, -35.41]);
    res.clickedPoints[0][0] = -60;
    expect(segmentClaim.segment_geojson.coordinates).toHaveLength(3);
    expect(segmentClaim.segment_geojson.coordinates[0][0]).toBe(-62.42);
  });

  it('precarga punto en tarea puntual clonando coordenadas', () => {
    const res = claimToPlannedGeometry(pointClaim, 'punctual');
    expect(res.ok).toBe(true);
    if (!res.ok) return;

    expect(res.definitionMode).toBe('punctual_point');
    expect(res.plannedGeojson).toEqual({ type: 'Point', coordinates: [-62.42, -35.39] });
    expect(res.clickedPoints).toEqual([[-62.42, -35.39]]);
    expect(res.plannedLengthM).toBe(0);
  });

  it('rechaza tramo en tarea puntual sin cambiar modo en silencio y sugiere linear', () => {
    const res = claimToPlannedGeometry(segmentClaim, 'punctual');
    expect(res.ok).toBe(false);
    if (res.ok) return;

    expect(res.mismatch).toBe('segment_in_punctual');
    expect(res.suggestedMode).toBe('linear');
  });

  it('rechaza punto en tarea lineal sin cambiar modo en silencio y sugiere punctual', () => {
    const res = claimToPlannedGeometry(pointClaim, 'linear');
    expect(res.ok).toBe(false);
    if (res.ok) return;

    expect(res.mismatch).toBe('point_in_linear');
    expect(res.suggestedMode).toBe('punctual');
  });

  it('soporta tramos de hasta 200 vértices', () => {
    const coords: Array<[number, number]> = Array.from({ length: 200 }, (_, i) => [
      -62.42 + i * 0.0002,
      -35.39,
    ]);
    const res = claimToPlannedGeometry(
      {
        lat: -35.39,
        lon: -62.42,
        segment_geojson: { type: 'LineString', coordinates: coords },
      },
      'linear'
    );
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.clickedPoints).toHaveLength(200);
    expect(res.plannedLengthM).toBeGreaterThan(3000);
  });
});
