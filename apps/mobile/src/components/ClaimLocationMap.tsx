import React, { useEffect, useRef, useState } from 'react';
import maplibregl from 'maplibre-gl';
import { CARLOS_TEJEDOR_CENTER } from '@shared';
import { getMapStyle } from '../lib/mapStyle';

export interface ClaimSegmentPoint {
  lat: number;
  lon: number;
}

interface ClaimLocationMapProps {
  lat: number;
  lon: number;
  editable?: boolean;
  onChangeLocation?: (lat: number, lon: number) => void;
  segmentMode?: boolean;
  segmentPoints?: ClaimSegmentPoint[];
  onChangeSegment?: (points: ClaimSegmentPoint[]) => void;
  height?: string;
}

const MAX_SEGMENT_POINTS = 200;

function buildSegmentFc(points: ClaimSegmentPoint[]): GeoJSON.FeatureCollection {
  const features: GeoJSON.Feature[] = [];
  if (points.length >= 2) {
    features.push({
      type: 'Feature',
      properties: { kind: 'line' },
      geometry: {
        type: 'LineString',
        coordinates: points.map((p) => [p.lon, p.lat]),
      },
    });
  }
  points.forEach((p, idx) => {
    features.push({
      type: 'Feature',
      properties: {
        kind: idx === 0 ? 'start' : idx === points.length - 1 ? 'end' : 'mid',
      },
      geometry: {
        type: 'Point',
        coordinates: [p.lon, p.lat],
      },
    });
  });
  return { type: 'FeatureCollection', features };
}

export const ClaimLocationMap: React.FC<ClaimLocationMapProps> = ({
  lat,
  lon,
  editable = false,
  onChangeLocation,
  segmentMode = false,
  segmentPoints = [],
  onChangeSegment,
  height = '220px',
}) => {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const mapRef = useRef<maplibregl.Map | null>(null);
  const markerRef = useRef<maplibregl.Marker | null>(null);
  const [mapStyle, setMapStyle] = useState<'hybrid' | 'streets'>('hybrid');

  const segmentModeRef = useRef(segmentMode);
  segmentModeRef.current = segmentMode;
  const segmentPointsRef = useRef(segmentPoints);
  segmentPointsRef.current = segmentPoints;
  const onChangeLocationRef = useRef(onChangeLocation);
  onChangeLocationRef.current = onChangeLocation;
  const onChangeSegmentRef = useRef(onChangeSegment);
  onChangeSegmentRef.current = onChangeSegment;

  const syncSegmentLayers = (map: maplibregl.Map, pts: ClaimSegmentPoint[]) => {
    try {
      const src = map.getSource('claim-segment-src') as maplibregl.GeoJSONSource | undefined;
      if (src) {
        src.setData(buildSegmentFc(pts) as any);
      }
    } catch {
      // Ignorar si el estilo aún no terminó de cargar
    }
  };

  useEffect(() => {
    if (!containerRef.current) return;

    const initialLon = Number.isFinite(lon) ? lon : CARLOS_TEJEDOR_CENTER.longitude;
    const initialLat = Number.isFinite(lat) ? lat : CARLOS_TEJEDOR_CENTER.latitude;

    const map = new maplibregl.Map({
      container: containerRef.current,
      style: getMapStyle(mapStyle),
      center: [initialLon, initialLat],
      zoom: 13.5,
      attributionControl: false,
    });

    map.addControl(new maplibregl.NavigationControl({ showCompass: false }), 'top-right');

    const marker = new maplibregl.Marker({
      color: '#dc2626',
      draggable: editable,
    })
      .setLngLat([initialLon, initialLat])
      .addTo(map);

    if (segmentModeRef.current || (!editable && segmentPointsRef.current.length >= 2)) {
      marker.getElement().style.display = 'none';
    }

    map.on('load', () => {
      map.addSource('claim-segment-src', {
        type: 'geojson',
        data: buildSegmentFc(segmentPointsRef.current) as any,
      });

      map.addLayer({
        id: 'claim-segment-line',
        type: 'line',
        source: 'claim-segment-src',
        filter: ['==', '$type', 'LineString'],
        layout: { 'line-cap': 'round', 'line-join': 'round' },
        paint: {
          'line-color': '#dc2626',
          'line-width': 5,
          'line-opacity': 0.92,
        },
      });

      map.addLayer({
        id: 'claim-segment-pts',
        type: 'circle',
        source: 'claim-segment-src',
        filter: ['==', '$type', 'Point'],
        paint: {
          'circle-radius': ['match', ['get', 'kind'], 'start', 7, 'end', 7, 5],
          'circle-color': ['match', ['get', 'kind'], 'start', '#16a34a', 'end', '#dc2626', '#f59e0b'],
          'circle-stroke-width': 2,
          'circle-stroke-color': '#ffffff',
        },
      });

      if (!editable && segmentPointsRef.current.length >= 2) {
        const coords = segmentPointsRef.current.map((p) => [p.lon, p.lat] as [number, number]);
        const bounds = new maplibregl.LngLatBounds(coords[0], coords[0]);
        coords.forEach((c) => bounds.extend(c));
        map.fitBounds(bounds, { padding: 36, maxZoom: 15, duration: 0 });
      }
    });

    if (editable) {
      marker.on('dragend', () => {
        if (segmentModeRef.current) return;
        const lngLat = marker.getLngLat();
        onChangeLocationRef.current?.(
          Number(lngLat.lat.toFixed(6)),
          Number(lngLat.lng.toFixed(6))
        );
      });

      map.on('click', (e) => {
        const nextLat = Number(e.lngLat.lat.toFixed(6));
        const nextLon = Number(e.lngLat.lng.toFixed(6));
        if (segmentModeRef.current) {
          const cur = segmentPointsRef.current;
          if (cur.length >= MAX_SEGMENT_POINTS) return;
          const nextPts = [...cur, { lat: nextLat, lon: nextLon }];
          onChangeSegmentRef.current?.(nextPts);
          if (nextPts.length === 1) {
            onChangeLocationRef.current?.(nextLat, nextLon);
          }
          return;
        }
        marker.setLngLat(e.lngLat);
        onChangeLocationRef.current?.(nextLat, nextLon);
      });
    }

    mapRef.current = map;
    markerRef.current = marker;

    return () => {
      map.remove();
      mapRef.current = null;
      markerRef.current = null;
    };
  }, [mapStyle, editable]);

  useEffect(() => {
    if (markerRef.current) {
      const hideMarker = segmentMode || (!editable && segmentPoints.length >= 2);
      markerRef.current.getElement().style.display = hideMarker ? 'none' : '';
    }
    if (mapRef.current && mapRef.current.isStyleLoaded()) {
      syncSegmentLayers(mapRef.current, segmentPoints);
    }
  }, [segmentMode, segmentPoints, editable]);

  useEffect(() => {
    if (markerRef.current && mapRef.current && Number.isFinite(lat) && Number.isFinite(lon)) {
      markerRef.current.setLngLat([lon, lat]);
      if (!segmentMode || segmentPoints.length === 0) {
        mapRef.current.easeTo({ center: [lon, lat], duration: 350 });
      }
    }
  }, [lat, lon]);

  return (
    <div className="map-wrapper" style={{ height }}>
      <div ref={containerRef} className="map-canvas" />
      <div className="map-style-toggle">
        <button
          type="button"
          className={mapStyle === 'hybrid' ? 'active' : ''}
          onClick={() => setMapStyle('hybrid')}
        >
          Satélite + Caminos
        </button>
        <button
          type="button"
          className={mapStyle === 'streets' ? 'active' : ''}
          onClick={() => setMapStyle('streets')}
        >
          Mapa Vial
        </button>
      </div>
      {editable && segmentMode && segmentPoints.length > 0 && (
        <div
          style={{
            position: 'absolute',
            left: 8,
            bottom: 8,
            display: 'flex',
            gap: 6,
            zIndex: 5,
          }}
        >
          <button
            type="button"
            className="btn-small"
            style={{ background: '#ffffff', boxShadow: '0 1px 4px rgba(0,0,0,0.22)' }}
            onClick={() => {
              const next = segmentPoints.slice(0, -1);
              onChangeSegment?.(next);
            }}
          >
            Deshacer
          </button>
          <button
            type="button"
            className="btn-small"
            style={{
              background: '#fef2f2',
              color: '#991b1b',
              borderColor: '#fecaca',
              boxShadow: '0 1px 4px rgba(0,0,0,0.22)',
            }}
            onClick={() => onChangeSegment?.([])}
          >
            Limpiar
          </button>
        </div>
      )}
    </div>
  );
};
