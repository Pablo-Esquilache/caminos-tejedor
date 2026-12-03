import React, { useEffect, useRef, useState } from 'react';
import maplibregl from 'maplibre-gl';
import {
  CARLOS_TEJEDOR_CENTER,
  CLAIM_PRIORITY_LABELS,
  CLAIM_STATUS_LABELS,
  ROAD_CLASS_LABELS,
  type ClaimPriority,
  type ClaimStatus,
  INTERVENTION_STATUS_LABELS,
  type InterventionStatus,
  type MapInterventionFeature,
  type RoadClass,
} from '@shared';
import { supabase } from '../lib/supabase';
import { getMapStyle } from '../lib/mapStyle';
import { formatDistance } from '../lib/format';
import { escapeHtml } from '../lib/htmlEscape';
import { syncPendingRoadElevations, type LowZoneMapItem } from '../lib/elevationDem';
import {
  WATER_OVERLAY_LAYER_ID,
  WATER_OVERLAY_PRODUCTS,
  WATER_OVERLAY_SOURCE_ID,
  SENTINEL_PROXY_PATH,
  fetchSentinelAvailableDates,
  getUtcDateString,
  isSentinelProduct,
  probeAvailableDatesForTejedor,
  syncWaterOverlayOnMap,
  type WaterOverlayProduct,
} from '../lib/waterOverlay';

interface MapTripFeature {
  id: string;
  original_name: string;
  status: 'pending' | 'approved' | 'rejected';
  distance_m: number;
  duration_s: number;
  started_at: string;
  auto_approved: boolean;
  geojson: {
    type: 'LineString';
    coordinates: Array<[number, number]>;
  };
}

interface MapRoadSegmentFeature {
  segment_id: string;
  road_id: string;
  normalized_name: string;
  road_class: RoadClass;
  total_length_m: number;
  approved_trips_count: number;
  min_elevation_m?: number | null;
  max_elevation_m?: number | null;
  has_low_zone?: boolean;
  low_zone_length_m?: number;
  geojson: {
    type: 'LineString';
    coordinates: Array<[number, number]>;
  };
}

interface MapClaimPointFeature {
  id: string;
  title: string;
  status: ClaimStatus;
  priority: ClaimPriority;
  category_id: string;
  category_name: string;
  category_icon: string | null;
  lat: number;
  lon: number;
  segment_geojson?: { type: 'LineString'; coordinates: Array<[number, number]> } | null;
  created_at: string;
}

interface AdminMapProps {
  mode: 'general' | 'single';
  singleRouteCoords?: Array<[number, number]>;
  singlePointCoords?: [number, number] | null;
  onSelectTripId?: (tripId: string) => void;
  onSelectClaimId?: (claimId: string) => void;
  height?: string;
}

export const AdminMap: React.FC<AdminMapProps> = ({
  mode,
  singleRouteCoords = [],
  singlePointCoords = null,
  onSelectTripId,
  onSelectClaimId,
  height = '600px',
}) => {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const mapRef = useRef<maplibregl.Map | null>(null);
  const mapLoadedRef = useRef<boolean>(false);
  const [mapStyle, setMapStyle] = useState<'hybrid' | 'streets'>('hybrid');
  const [showConsolidatedRoads, setShowConsolidatedRoads] = useState(true);
  const [showClaimsLayer, setShowClaimsLayer] = useState(true);
  const [showInterventionsLayer, setShowInterventionsLayer] = useState(true);
  const [visibleInterventionsCount, setVisibleInterventionsCount] = useState(0);
  const [showApproved, setShowApproved] = useState(false);
  const [showPending, setShowPending] = useState(true);
  const [visibleCount, setVisibleCount] = useState(0);
  const [visibleRoadsCount, setVisibleRoadsCount] = useState(0);
  const [visibleClaimsCount, setVisibleClaimsCount] = useState(0);
  const [showLowZonesLayer, setShowLowZonesLayer] = useState(false);
  const [visibleLowZonesCount, setVisibleLowZonesCount] = useState(0);
  const [pendingDemCount, setPendingDemCount] = useState(0);
  const [lowZonesTruncated, setLowZonesTruncated] = useState(false);
  const [syncingDem, setSyncingDem] = useState(false);
  const [demError, setDemError] = useState<string | null>(null);
  const [selectedLowZone, setSelectedLowZone] = useState<LowZoneMapItem | null>(null);
  const [loadingBbox, setLoadingBbox] = useState(false);

  // Capa de Agua detectada por satélite (Sentinel-2 Copernicus 10m por defecto + NASA GIBS respaldo)
  const [showWaterOverlay, setShowWaterOverlay] = useState(false);
  const [waterProduct, setWaterProduct] = useState<WaterOverlayProduct>('sentinel_mndwi');
  const [waterDateIso, setWaterDateIso] = useState<string>(() => getUtcDateString(2));
  const [waterAvailableDates, setWaterAvailableDates] = useState<string[]>([]);
  const [probingWaterDates, setProbingWaterDates] = useState(false);
  const [waterOpacity, setWaterOpacity] = useState<number>(0.85);
  const [sentinelFallbackNotice, setSentinelFallbackNotice] = useState<string | null>(null);
  const [layerPanelCollapsed, setLayerPanelCollapsed] = useState(false);
  const accessTokenRef = useRef<string | null>(null);
  const sentinelFallbackTriggeredRef = useRef(false);

  useEffect(() => {
    let active = true;
    supabase.auth.getSession().then(({ data }) => {
      if (active) accessTokenRef.current = data.session?.access_token ?? null;
    });
    const { data: sub } = supabase.auth.onAuthStateChange((_ev, sess) => {
      accessTokenRef.current = sess?.access_token ?? null;
    });
    return () => {
      active = false;
      sub.subscription.unsubscribe();
    };
  }, []);

  const isMapReady = (map: maplibregl.Map | null): map is maplibregl.Map =>
    Boolean(map && mapLoadedRef.current && map.getStyle());

  const layersStateRef = useRef({
    showConsolidatedRoads,
    showClaimsLayer,
    showInterventionsLayer,
    showApproved,
    showPending,
    showLowZonesLayer,
    showWaterOverlay,
    waterProduct,
    waterDateIso,
    waterOpacity,
  });
  layersStateRef.current = {
    showConsolidatedRoads,
    showClaimsLayer,
    showInterventionsLayer,
    showApproved,
    showPending,
    showLowZonesLayer,
    showWaterOverlay,
    waterProduct,
    waterDateIso,
    waterOpacity,
  };

  const viewportCacheRef = useRef<{
    key: string;
    roads: MapRoadSegmentFeature[] | null;
    claims: MapClaimPointFeature[] | null;
    interventions: MapInterventionFeature[] | null;
    trips: MapTripFeature[] | null;
    lowZones: LowZoneMapItem[] | null;
  }>({
    key: '',
    roads: null,
    claims: null,
    interventions: null,
    trips: null,
    lowZones: null,
  });

  const setLayerGroupVisibility = (map: maplibregl.Map, layerIds: string[], visible: boolean) => {
    const val = visible ? 'visible' : 'none';
    for (const id of layerIds) {
      if (map.getLayer(id)) {
        map.setLayoutProperty(id, 'visibility', val);
      }
    }
  };

  const fetchViewportData = async (map: maplibregl.Map) => {
    if (mode !== 'general') return;
    const bounds = map.getBounds();
    const zoom = map.getZoom();
    const viewportKey = `${bounds.getWest().toFixed(5)},${bounds.getSouth().toFixed(5)},${bounds.getEast().toFixed(5)},${bounds.getNorth().toFixed(5)}@${zoom.toFixed(2)}`;

    if (viewportCacheRef.current.key !== viewportKey) {
      viewportCacheRef.current = {
        key: viewportKey,
        roads: null,
        claims: null,
        interventions: null,
        trips: null,
        lowZones: null,
      };
    }

    const {
      showConsolidatedRoads: wantRoads,
      showClaimsLayer: wantClaims,
      showInterventionsLayer: wantInterventions,
      showApproved: wantApproved,
      showPending: wantPending,
      showLowZonesLayer: wantLowZones,
    } = layersStateRef.current;

    const cache = viewportCacheRef.current;
    const pendingRequests: Promise<void>[] = [];

    // 1. Red de Caminos Consolidados
    const roadLayerIds = ['consolidated-roads-casing', 'consolidated-roads-line', 'consolidated-roads-label'];
    if (!wantRoads) {
      setVisibleRoadsCount(0);
      setLayerGroupVisibility(map, roadLayerIds, false);
    } else if (cache.roads !== null) {
      setVisibleRoadsCount(cache.roads.length);
      setLayerGroupVisibility(map, roadLayerIds, true);
    } else {
      pendingRequests.push(
        (async () => {
          const { data: roadData } = await supabase.rpc('get_consolidated_roads_map', {
            p_min_lon: bounds.getWest(),
            p_min_lat: bounds.getSouth(),
            p_max_lon: bounds.getEast(),
            p_max_lat: bounds.getNorth(),
            p_zoom: zoom,
          });
          if (Array.isArray(roadData)) {
            const segs = roadData as MapRoadSegmentFeature[];
            cache.roads = segs;
            if (layersStateRef.current.showConsolidatedRoads) {
              setVisibleRoadsCount(segs.length);
              updateConsolidatedRoadsLayer(map, segs);
              setLayerGroupVisibility(map, roadLayerIds, true);
            }
          }
        })()
      );
    }

    // 2. Reclamos Georreferenciados con Clustering
    const claimLayerIds = ['admin-claims-segments', 'admin-claims-clusters', 'admin-claims-cluster-count', 'admin-claims-unclustered', 'admin-claims-label'];
    if (!wantClaims) {
      setVisibleClaimsCount(0);
      setLayerGroupVisibility(map, claimLayerIds, false);
    } else if (cache.claims !== null) {
      setVisibleClaimsCount(cache.claims.length);
      setLayerGroupVisibility(map, claimLayerIds, true);
    } else {
      pendingRequests.push(
        (async () => {
          const { data: claimData } = await supabase.rpc('get_admin_map_claims', {
            p_min_lon: bounds.getWest(),
            p_min_lat: bounds.getSouth(),
            p_max_lon: bounds.getEast(),
            p_max_lat: bounds.getNorth(),
            p_status: null,
            p_category_id: null,
          });
          if (Array.isArray(claimData)) {
            const claims = (claimData as MapClaimPointFeature[]).filter((c) =>
              ['received', 'evaluating', 'in_progress'].includes(c.status)
            );
            cache.claims = claims;
            if (layersStateRef.current.showClaimsLayer) {
              setVisibleClaimsCount(claims.length);
              updateClaimsClusterLayer(map, claims);
              setLayerGroupVisibility(map, claimLayerIds, true);
            }
          }
        })()
      );
    }

    // 3. Intervenciones Viales
    const intLayerIds = ['interventions-linear-approved', 'interventions-linear-active', 'interventions-punctual-pts'];
    if (!wantInterventions) {
      setVisibleInterventionsCount(0);
      setLayerGroupVisibility(map, intLayerIds, false);
    } else if (cache.interventions !== null) {
      setVisibleInterventionsCount(cache.interventions.length);
      setLayerGroupVisibility(map, intLayerIds, true);
    } else {
      pendingRequests.push(
        (async () => {
          const { data: intData } = await supabase.rpc('get_map_interventions_geojson', {
            p_min_lon: bounds.getWest(),
            p_min_lat: bounds.getSouth(),
            p_max_lon: bounds.getEast(),
            p_max_lat: bounds.getNorth(),
            p_include_planned: true,
          });
          if (Array.isArray(intData)) {
            const list = intData as MapInterventionFeature[];
            cache.interventions = list;
            if (layersStateRef.current.showInterventionsLayer) {
              setVisibleInterventionsCount(list.length);
              updateInterventionsLayer(map, list);
              setLayerGroupVisibility(map, intLayerIds, true);
            }
          }
        })()
      );
    }

    // 4. Recorridos individuales (aprobados / pendientes)
    const tripLayerIds = ['admin-trips-casing', 'admin-trips-line'];
    if (!wantApproved && !wantPending) {
      setVisibleCount(0);
      setLayerGroupVisibility(map, tripLayerIds, false);
    } else if (cache.trips !== null) {
      const filtered = cache.trips.filter(
        (it) => (wantApproved && it.status === 'approved') || (wantPending && it.status === 'pending')
      );
      setVisibleCount(filtered.length);
      updateGeneralLayers(map, filtered);
      setLayerGroupVisibility(map, tripLayerIds, filtered.length > 0);
    } else {
      pendingRequests.push(
        (async () => {
          const { data, error } = await supabase.rpc('get_admin_map_trips', {
            p_min_lon: bounds.getWest(),
            p_min_lat: bounds.getSouth(),
            p_max_lon: bounds.getEast(),
            p_max_lat: bounds.getNorth(),
            p_statuses: ['approved', 'pending'],
          });
          if (!error && Array.isArray(data)) {
            const items = data as MapTripFeature[];
            cache.trips = items;
            const cur = layersStateRef.current;
            const filtered = items.filter(
              (it) => (cur.showApproved && it.status === 'approved') || (cur.showPending && it.status === 'pending')
            );
            setVisibleCount(filtered.length);
            updateGeneralLayers(map, filtered);
            setLayerGroupVisibility(map, tripLayerIds, filtered.length > 0);
          }
        })()
      );
    }

    // 5. Zonas Bajas / Relieve (MDE 30m)
    const lowZoneLayerIds = ['admin-low-zones-casing', 'admin-low-zones-line'];
    if (!wantLowZones) {
      setVisibleLowZonesCount(0);
      setLayerGroupVisibility(map, lowZoneLayerIds, false);
    } else if (cache.lowZones !== null) {
      setVisibleLowZonesCount(cache.lowZones.length);
      setLayerGroupVisibility(map, lowZoneLayerIds, true);
    } else {
      pendingRequests.push(
        (async () => {
          const { data: lzData, error: lzErr } = await supabase.rpc('get_admin_low_zones_map', {
            p_min_lon: bounds.getWest(),
            p_min_lat: bounds.getSouth(),
            p_max_lon: bounds.getEast(),
            p_max_lat: bounds.getNorth(),
          });
          if (!lzErr && lzData) {
            const payload = lzData as { pending_count?: number; truncated?: boolean; items?: LowZoneMapItem[] };
            const list = Array.isArray(payload.items) ? payload.items : [];
            setPendingDemCount(Number(payload.pending_count || 0));
            setLowZonesTruncated(Boolean(payload.truncated));
            cache.lowZones = list;
            if (layersStateRef.current.showLowZonesLayer) {
              setVisibleLowZonesCount(list.length);
              updateLowZonesLayer(map, list);
              setLayerGroupVisibility(map, lowZoneLayerIds, true);
            }
          }
        })()
      );
    }

    if (pendingRequests.length > 0) {
      setLoadingBbox(true);
      try {
        await Promise.all(pendingRequests);
      } finally {
        setLoadingBbox(false);
      }
    } else {
      setLoadingBbox(false);
    }
  };

  const updateLowZonesLayer = (map: maplibregl.Map, items: LowZoneMapItem[]) => {
    if (!isMapReady(map)) return;

    const fc: GeoJSON.FeatureCollection = {
      type: 'FeatureCollection',
      features: items
        .filter((it) => it.low_zones_geojson)
        .map((it) => ({
          type: 'Feature',
          properties: {
            segment_id: it.segment_id,
            road_name: it.road_name,
            min_elevation_m: it.min_elevation_m,
            max_elevation_m: it.max_elevation_m,
            avg_elevation_m: it.avg_elevation_m,
          },
          geometry: it.low_zones_geojson,
        })),
    };

    const existing = map.getSource('admin-low-zones') as maplibregl.GeoJSONSource | undefined;
    if (existing) {
      existing.setData(fc);
    } else {
      map.addSource('admin-low-zones', { type: 'geojson', data: fc });
      map.addLayer({
        id: 'admin-low-zones-casing',
        type: 'line',
        source: 'admin-low-zones',
        layout: { 'line-join': 'round', 'line-cap': 'round' },
        paint: {
          'line-color': '#0f172a',
          'line-gap-width': 8,
          'line-width': 5,
          'line-opacity': 0.85,
        },
      });
      map.addLayer({
        id: 'admin-low-zones-line',
        type: 'line',
        source: 'admin-low-zones',
        layout: { 'line-join': 'round', 'line-cap': 'round' },
        paint: {
          'line-color': '#00e5ff',
          'line-gap-width': 9,
          'line-width': 3,
        },
      });

      map.on('click', 'admin-low-zones-line', (e) => {
        const feat = e.features?.[0];
        const segId = feat?.properties?.segment_id as string | undefined;
        if (!segId) return;
        const found = viewportCacheRef.current.lowZones?.find((it) => it.segment_id === segId);
        if (found) {
          setSelectedLowZone(found);
        }
      });
      map.on('mouseenter', 'admin-low-zones-line', () => {
        map.getCanvas().style.cursor = 'pointer';
      });
      map.on('mouseleave', 'admin-low-zones-line', () => {
        map.getCanvas().style.cursor = '';
      });
    }
  };

  const handleSyncDem = async () => {
    if (syncingDem) return;
    setSyncingDem(true);
    setDemError(null);
    try {
      await syncPendingRoadElevations(undefined, 12);
      viewportCacheRef.current.lowZones = null;
      viewportCacheRef.current.roads = null;
      const map = mapRef.current;
      if (isMapReady(map)) {
        await fetchViewportData(map);
      }
    } catch (err) {
      setDemError(err instanceof Error ? err.message : 'Error calculando relieve MDE.');
    } finally {
      setSyncingDem(false);
    }
  };

  const updateInterventionsLayer = (
    map: maplibregl.Map,
    interventions: MapInterventionFeature[]
  ) => {
    if (!isMapReady(map)) return;

    const fc: GeoJSON.FeatureCollection = {
      type: 'FeatureCollection',
      features: interventions
        .filter((i) => i.geojson)
        .map((i) => {
          const wtColor = i.work_types?.[0]?.color || '#7c3aed';
          return {
            type: 'Feature',
            properties: {
              id: i.id,
              title: i.title,
              status: i.status,
              execution_mode: i.execution_mode,
              worked_length_m: i.worked_length_m,
              planned_length_m: i.planned_length_m,
              color: wtColor,
              work_types_text: (i.work_types || []).map((w) => w.name).join(', '),
              machines_text: (i.machines || []).map((m) => m.name).join(', '),
              road_name: i.road_name || '',
            },
            geometry: i.geojson,
          };
        }),
    };

    const existing = map.getSource('interventions-layer') as maplibregl.GeoJSONSource | undefined;
    if (existing) {
      existing.setData(fc);
    } else {
      map.addSource('interventions-layer', { type: 'geojson', data: fc });

      // Trabajos lineales aprobados (sólido)
      map.addLayer({
        id: 'interventions-linear-approved',
        type: 'line',
        source: 'interventions-layer',
        filter: ['all', ['!=', '$type', 'Point'], ['==', 'status', 'approved']],
        layout: { 'line-join': 'round', 'line-cap': 'round' },
        paint: {
          'line-color': ['get', 'color'],
          'line-width': 5,
          'line-opacity': 0.9,
        },
      });

      // Trabajos lineales programados / en ejecución / por aprobar (punteado)
      map.addLayer({
        id: 'interventions-linear-active',
        type: 'line',
        source: 'interventions-layer',
        filter: ['all', ['!=', '$type', 'Point'], ['!=', 'status', 'approved']],
        layout: { 'line-join': 'round', 'line-cap': 'round' },
        paint: {
          'line-color': '#f59e0b',
          'line-width': 4,
          'line-dasharray': [2, 2],
        },
      });

      // Trabajos puntuales (alcantarillas / bacheo)
      map.addLayer({
        id: 'interventions-punctual-pts',
        type: 'circle',
        source: 'interventions-layer',
        filter: ['==', '$type', 'Point'],
        paint: {
          'circle-radius': 8,
          'circle-color': ['get', 'color'],
          'circle-stroke-width': 2.5,
          'circle-stroke-color': '#ffffff',
        },
      });

      const showIntPopup = (e: maplibregl.MapLayerMouseEvent) => {
        const feat = e.features?.[0];
        if (!feat || !feat.properties) return;
        const p = feat.properties;
        const stLabel =
          INTERVENTION_STATUS_LABELS[p.status as InterventionStatus] || String(p.status);
        const lenStr =
          p.execution_mode === 'punctual'
            ? 'Obra puntual georreferenciada'
            : Number(p.worked_length_m) > 0
              ? `Trabajado neto: ${formatDistance(Number(p.worked_length_m))}`
              : `Planificado: ${formatDistance(Number(p.planned_length_m || 0))}`;

        const popupNode = document.createElement('div');
        popupNode.className = 'map-popup-box';
        popupNode.innerHTML = `
          <strong>🚧 ${escapeHtml(p.title)}</strong>
          <div>Estado: <b>${escapeHtml(stLabel)}</b></div>
          ${p.work_types_text ? `<div>Obra: ${escapeHtml(p.work_types_text)}</div>` : ''}
          ${p.machines_text ? `<div>Equipo: ${escapeHtml(p.machines_text)}</div>` : ''}
          <div>${escapeHtml(lenStr)}</div>
        `;
        new maplibregl.Popup({ closeButton: true })
          .setLngLat(e.lngLat)
          .setDOMContent(popupNode)
          .addTo(map);
      };

      map.on('click', 'interventions-linear-approved', showIntPopup);
      map.on('click', 'interventions-linear-active', showIntPopup);
      map.on('click', 'interventions-punctual-pts', showIntPopup);
    }
  };

  const updateConsolidatedRoadsLayer = (
    map: maplibregl.Map,
    segs: MapRoadSegmentFeature[]
  ) => {
    if (!isMapReady(map)) return;

    const fc: GeoJSON.FeatureCollection = {
      type: 'FeatureCollection',
      features: segs
        .filter((s) => s.geojson && Array.isArray(s.geojson.coordinates))
        .map((s) => ({
          type: 'Feature',
          properties: {
            segment_id: s.segment_id,
            road_id: s.road_id,
            normalized_name: s.normalized_name,
            road_class: s.road_class,
            total_length_m: s.total_length_m,
            approved_trips_count: s.approved_trips_count,
            min_elevation_m: s.min_elevation_m ?? null,
            max_elevation_m: s.max_elevation_m ?? null,
            has_low_zone: Boolean(s.has_low_zone),
            low_zone_length_m: Number(s.low_zone_length_m || 0),
          },
          geometry: s.geojson,
        })),
    };

    const existing = map.getSource('consolidated-roads') as
      | maplibregl.GeoJSONSource
      | undefined;
    if (existing) {
      existing.setData(fc);
    } else {
      map.addSource('consolidated-roads', {
        type: 'geojson',
        data: fc,
      });

      map.addLayer({
        id: 'consolidated-roads-casing',
        type: 'line',
        source: 'consolidated-roads',
        layout: { 'line-join': 'round', 'line-cap': 'round' },
        paint: {
          'line-color': '#0f172a',
          'line-width': [
            'match',
            ['get', 'road_class'],
            'troncal',
            9,
            'principal',
            7,
            'secundario',
            6,
            5,
          ],
          'line-opacity': 0.75,
        },
      });

      map.addLayer({
        id: 'consolidated-roads-line',
        type: 'line',
        source: 'consolidated-roads',
        layout: { 'line-join': 'round', 'line-cap': 'round' },
        paint: {
          'line-color': [
            'match',
            ['get', 'road_class'],
            'troncal',
            '#dc2626',
            'principal',
            '#ea580c',
            'secundario',
            '#2563eb',
            '#10b981',
          ],
          'line-width': [
            'match',
            ['get', 'road_class'],
            'troncal',
            6,
            'principal',
            4.5,
            'secundario',
            3.5,
            3,
          ],
        },
      });

      map.addLayer({
        id: 'consolidated-roads-label',
        type: 'symbol',
        source: 'consolidated-roads',
        layout: {
          'symbol-placement': 'line',
          'text-field': ['get', 'normalized_name'],
          'text-size': 12,
          'text-offset': [0, -0.8],
        },
        paint: {
          'text-color': '#ffffff',
          'text-halo-color': '#0f172a',
          'text-halo-width': 2,
        },
      });

      map.on('click', 'consolidated-roads-line', (e) => {
        const feat = e.features?.[0];
        if (!feat || !feat.properties) return;
        const {
          segment_id,
          normalized_name,
          road_class,
          total_length_m,
          approved_trips_count,
          min_elevation_m,
          max_elevation_m,
          has_low_zone,
          low_zone_length_m,
        } = feat.properties;
        const classLabel =
          ROAD_CLASS_LABELS[road_class as RoadClass] || String(road_class);

        const hasElev =
          min_elevation_m !== null &&
          min_elevation_m !== undefined &&
          min_elevation_m !== 'null' &&
          max_elevation_m !== null &&
          max_elevation_m !== undefined &&
          max_elevation_m !== 'null';

        const isLow = has_low_zone === true || has_low_zone === 'true';
        const lowLen = Number(low_zone_length_m || 0);

        const elevHtml = hasElev
          ? `<div>Cota MDE 90m (indicio): <b>${Number(min_elevation_m).toFixed(1)} m – ${Number(max_elevation_m).toFixed(1)} m s.n.m.</b></div>
             <div>Zona baja / inundable: <b style="color:${isLow ? '#0284c7' : '#475569'}">${
               isLow
                 ? `Tramo bajo detectado (${formatDistance(lowLen)})`
                 : 'Sin tramo bajo crítico (< 0,45 m)'
             }</b></div>`
          : `<div>Zona baja / inundable: <span style="color:#64748b">Sin analizar aún (activar filtro Zonas Bajas)</span></div>`;

        const popupNode = document.createElement('div');
        popupNode.className = 'map-popup-box';
        popupNode.innerHTML = `
          <strong>${escapeHtml(normalized_name)}</strong>
          <div>Jerarquía: <b>${escapeHtml(classLabel)}</b></div>
          <div>Longitud: ${escapeHtml(formatDistance(Number(total_length_m)))}</div>
          <div>Recorridos aprobados: <b>${escapeHtml(approved_trips_count)}</b></div>
          ${elevHtml}
        `;

        if (isLow && segment_id) {
          const foundLz = viewportCacheRef.current.lowZones?.find(
            (it) => it.segment_id === String(segment_id)
          );
          if (foundLz) {
            const btn = document.createElement('button');
            btn.className = 'popup-open-btn';
            btn.textContent = 'Ver perfil de zona baja';
            btn.onclick = () => setSelectedLowZone(foundLz);
            popupNode.appendChild(btn);
          }
        }

        new maplibregl.Popup({ closeButton: true })
          .setLngLat(e.lngLat)
          .setDOMContent(popupNode)
          .addTo(map);
      });
    }
  };

  const updateClaimsClusterLayer = (
    map: maplibregl.Map,
    claims: MapClaimPointFeature[]
  ) => {
    if (!isMapReady(map)) return;

    const fc: GeoJSON.FeatureCollection = {
      type: 'FeatureCollection',
      features: claims.map((c) => ({
        type: 'Feature',
        properties: {
          id: c.id,
          title: c.title,
          status: c.status,
          priority: c.priority,
          category_name: c.category_name,
        },
        geometry: {
          type: 'Point',
          coordinates: [c.lon, c.lat],
        },
      })),
    };

    const segFc: GeoJSON.FeatureCollection = {
      type: 'FeatureCollection',
      features: claims
        .filter(
          (c) =>
            c.segment_geojson?.type === 'LineString' &&
            c.segment_geojson.coordinates.length >= 2
        )
        .map((c) => ({
          type: 'Feature',
          properties: {
            id: c.id,
            title: c.title,
            status: c.status,
            priority: c.priority,
            category_name: c.category_name,
          },
          geometry: c.segment_geojson as GeoJSON.LineString,
        })),
    };

    const existingSeg = map.getSource('admin-claims-segments') as
      | maplibregl.GeoJSONSource
      | undefined;
    if (existingSeg) {
      existingSeg.setData(segFc);
    } else {
      map.addSource('admin-claims-segments', {
        type: 'geojson',
        data: segFc,
      });

      map.addLayer({
        id: 'admin-claims-segments',
        type: 'line',
        source: 'admin-claims-segments',
        layout: { 'line-cap': 'round', 'line-join': 'round' },
        paint: {
          'line-color': [
            'match',
            ['get', 'status'],
            'solved',
            '#16a34a',
            'in_progress',
            '#ea580c',
            'evaluating',
            '#d97706',
            'dismissed',
            '#6b7280',
            '#dc2626',
          ],
          'line-width': 4.5,
          'line-opacity': 0.9,
        },
      });
    }

    const existing = map.getSource('admin-claims') as
      | maplibregl.GeoJSONSource
      | undefined;
    if (existing) {
      existing.setData(fc);
    } else {
      map.addSource('admin-claims', {
        type: 'geojson',
        data: fc,
        cluster: true,
        clusterMaxZoom: 14,
        clusterRadius: 45,
      });

      // Círculos de clusters de reclamos cercanos
      map.addLayer({
        id: 'admin-claims-clusters',
        type: 'circle',
        source: 'admin-claims',
        filter: ['has', 'point_count'],
        paint: {
          'circle-color': [
            'step',
            ['get', 'point_count'],
            '#dc2626',
            5,
            '#b91c1c',
            15,
            '#7f1d1d',
          ],
          'circle-radius': ['step', ['get', 'point_count'], 18, 5, 22, 15, 26],
          'circle-stroke-width': 2.5,
          'circle-stroke-color': '#ffffff',
        },
      });

      // Cantidad dentro de cada cluster
      map.addLayer({
        id: 'admin-claims-cluster-count',
        type: 'symbol',
        source: 'admin-claims',
        filter: ['has', 'point_count'],
        layout: {
          'text-field': '{point_count_abbreviated}',
          'text-size': 12,
        },
        paint: {
          'text-color': '#ffffff',
        },
      });

      // Marcadores individuales de reclamos cuando no están agrupados
      map.addLayer({
        id: 'admin-claims-unclustered',
        type: 'circle',
        source: 'admin-claims',
        filter: ['!', ['has', 'point_count']],
        paint: {
          'circle-color': [
            'match',
            ['get', 'status'],
            'solved',
            '#16a34a',
            'in_progress',
            '#ea580c',
            'evaluating',
            '#d97706',
            'dismissed',
            '#6b7280',
            '#dc2626',
          ],
          'circle-radius': [
            'match',
            ['get', 'priority'],
            'high',
            10,
            'medium',
            8,
            7,
          ],
          'circle-stroke-width': 2.5,
          'circle-stroke-color': '#ffffff',
        },
      });

      map.addLayer({
        id: 'admin-claims-label',
        type: 'symbol',
        source: 'admin-claims',
        filter: ['!', ['has', 'point_count']],
        layout: {
          'text-field': ['get', 'category_name'],
          'text-size': 11,
          'text-offset': [0, 1.3],
        },
        paint: {
          'text-color': '#ffffff',
          'text-halo-color': '#0f172a',
          'text-halo-width': 1.8,
        },
      });

      // Al hacer clic en un cluster, hacer zoom para expandir
      map.on('click', 'admin-claims-clusters', async (e) => {
        const features = map.queryRenderedFeatures(e.point, {
          layers: ['admin-claims-clusters'],
        });
        const clusterId = features[0]?.properties?.cluster_id;
        const source = map.getSource('admin-claims') as maplibregl.GeoJSONSource;
        if (clusterId !== undefined && source) {
          const zoom = await source.getClusterExpansionZoom(clusterId);
          const geom = features[0].geometry as GeoJSON.Point;
          map.easeTo({
            center: geom.coordinates as [number, number],
            zoom,
          });
        }
      });

      // Al hacer clic en un reclamo individual (punto o tramo), mostrar popup y botón para abrir detalle
      const handleClaimFeatureClick = (e: maplibregl.MapLayerMouseEvent) => {
        const feat = e.features?.[0];
        if (!feat || !feat.properties) return;
        const { id, title, status, priority, category_name } = feat.properties;

        const statusLabel =
          CLAIM_STATUS_LABELS[status as ClaimStatus] || String(status);
        const prioLabel =
          CLAIM_PRIORITY_LABELS[priority as ClaimPriority] || String(priority);

        const popupNode = document.createElement('div');
        popupNode.className = 'map-popup-box';
        popupNode.innerHTML = `
          <strong>Reclamo: ${escapeHtml(title)}</strong>
          <div>Categoría: <b>${escapeHtml(category_name)}</b></div>
          <div>Estado: <b>${escapeHtml(statusLabel)}</b> • Prioridad: <b>${escapeHtml(prioLabel)}</b></div>
        `;

        if (onSelectClaimId) {
          const btn = document.createElement('button');
          btn.className = 'popup-open-btn';
          btn.textContent = 'Gestionar este reclamo';
          btn.onclick = () => onSelectClaimId(String(id));
          popupNode.appendChild(btn);
        }

        new maplibregl.Popup({ closeButton: true })
          .setLngLat(e.lngLat)
          .setDOMContent(popupNode)
          .addTo(map);
      };

      map.on('click', 'admin-claims-unclustered', handleClaimFeatureClick);
      map.on('click', 'admin-claims-segments', handleClaimFeatureClick);
      map.on('mouseenter', 'admin-claims-segments', () => {
        map.getCanvas().style.cursor = 'pointer';
      });
      map.on('mouseleave', 'admin-claims-segments', () => {
        map.getCanvas().style.cursor = '';
      });
    }
  };

  const updateGeneralLayers = (map: maplibregl.Map, items: MapTripFeature[]) => {
    if (!isMapReady(map)) return;

    const fc: GeoJSON.FeatureCollection = {
      type: 'FeatureCollection',
      features: items
        .filter((it) => it.geojson && Array.isArray(it.geojson.coordinates))
        .map((it) => ({
          type: 'Feature',
          properties: {
            id: it.id,
            original_name: it.original_name,
            status: it.status,
            distance_m: it.distance_m,
          },
          geometry: it.geojson,
        })),
    };

    const existing = map.getSource('admin-trips') as maplibregl.GeoJSONSource | undefined;
    if (existing) {
      existing.setData(fc);
    } else {
      map.addSource('admin-trips', {
        type: 'geojson',
        data: fc,
      });

      map.addLayer({
        id: 'admin-trips-casing',
        type: 'line',
        source: 'admin-trips',
        layout: { 'line-join': 'round', 'line-cap': 'round' },
        paint: {
          'line-color': '#ffffff',
          'line-width': 6,
          'line-opacity': 0.8,
        },
      });

      map.addLayer({
        id: 'admin-trips-line',
        type: 'line',
        source: 'admin-trips',
        layout: { 'line-join': 'round', 'line-cap': 'round' },
        paint: {
          'line-color': [
            'match',
            ['get', 'status'],
            'approved',
            '#16a34a',
            'pending',
            '#f59e0b',
            '#6b7280',
          ],
          'line-width': 4,
          'line-dasharray': [2, 1],
        },
      });

      map.on('mouseenter', 'admin-trips-line', () => {
        map.getCanvas().style.cursor = 'pointer';
      });
      map.on('mouseleave', 'admin-trips-line', () => {
        map.getCanvas().style.cursor = '';
      });

      map.on('click', 'admin-trips-line', (e) => {
        const feat = e.features?.[0];
        if (!feat || !feat.properties) return;
        const { id, original_name, status, distance_m } = feat.properties;

        const popupNode = document.createElement('div');
        popupNode.className = 'map-popup-box';
        popupNode.innerHTML = `
          <strong>Recorrido: ${escapeHtml(original_name)}</strong>
          <div>Estado: <b>${status === 'approved' ? 'Aprobado' : 'Pendiente'}</b></div>
          <div>Distancia: ${escapeHtml(formatDistance(Number(distance_m)))}</div>
        `;
        if (onSelectTripId) {
          const btn = document.createElement('button');
          btn.className = 'popup-open-btn';
          btn.textContent = 'Abrir detalle del recorrido';
          btn.onclick = () => onSelectTripId(String(id));
          popupNode.appendChild(btn);
        }

        new maplibregl.Popup({ closeButton: true })
          .setLngLat(e.lngLat)
          .setDOMContent(popupNode)
          .addTo(map);
      });
    }
  };

  const updateSingleLayer = (
    map: maplibregl.Map,
    coords: Array<[number, number]>,
    pointCoords: [number, number] | null
  ) => {
    if (!isMapReady(map)) return;

    const lineFc: GeoJSON.FeatureCollection = {
      type: 'FeatureCollection',
      features:
        coords.length >= 2
          ? [
              {
                type: 'Feature',
                properties: {},
                geometry: { type: 'LineString', coordinates: coords },
              },
            ]
          : [],
    };

    const endpointsFc: GeoJSON.FeatureCollection = {
      type: 'FeatureCollection',
      features:
        coords.length >= 2
          ? [
              {
                type: 'Feature',
                properties: { role: 'start' },
                geometry: { type: 'Point', coordinates: coords[0] },
              },
              {
                type: 'Feature',
                properties: { role: 'end' },
                geometry: { type: 'Point', coordinates: coords[coords.length - 1] },
              },
            ]
          : pointCoords
            ? [
                {
                  type: 'Feature',
                  properties: { role: 'end' },
                  geometry: { type: 'Point', coordinates: pointCoords },
                },
              ]
            : [],
    };

    const src = map.getSource('single-trip') as maplibregl.GeoJSONSource | undefined;
    if (src) {
      src.setData(lineFc);
    } else {
      map.addSource('single-trip', { type: 'geojson', data: lineFc });
      map.addLayer({
        id: 'single-trip-casing',
        type: 'line',
        source: 'single-trip',
        layout: { 'line-join': 'round', 'line-cap': 'round' },
        paint: { 'line-color': '#ffffff', 'line-width': 8 },
      });
      map.addLayer({
        id: 'single-trip-line',
        type: 'line',
        source: 'single-trip',
        layout: { 'line-join': 'round', 'line-cap': 'round' },
        paint: { 'line-color': '#f59e0b', 'line-width': 5 },
      });
    }

    const ptSrc = map.getSource('single-trip-pts') as maplibregl.GeoJSONSource | undefined;
    if (ptSrc) {
      ptSrc.setData(endpointsFc);
    } else {
      map.addSource('single-trip-pts', { type: 'geojson', data: endpointsFc });
      map.addLayer({
        id: 'single-trip-pts-circle',
        type: 'circle',
        source: 'single-trip-pts',
        paint: {
          'circle-radius': 8,
          'circle-color': ['match', ['get', 'role'], 'start', '#16a34a', '#dc2626'],
          'circle-stroke-width': 2.5,
          'circle-stroke-color': '#ffffff',
        },
      });
    }

    if (coords.length >= 2) {
      const bounds = coords.reduce(
        (b, c) => b.extend(c as [number, number]),
        new maplibregl.LngLatBounds(coords[0], coords[0])
      );
      map.fitBounds(bounds, { padding: 55, maxZoom: 15, duration: 400 });
    } else if (pointCoords) {
      map.easeTo({ center: pointCoords, zoom: 14, duration: 400 });
    }
  };

  useEffect(() => {
    if (!containerRef.current) return;

    mapLoadedRef.current = false;
    const map = new maplibregl.Map({
      container: containerRef.current,
      style: getMapStyle(mapStyle),
      center: [CARLOS_TEJEDOR_CENTER.longitude, CARLOS_TEJEDOR_CENTER.latitude],
      zoom: CARLOS_TEJEDOR_CENTER.defaultZoom,
      attributionControl: false,
      transformRequest: (url) => {
        if (url.includes(SENTINEL_PROXY_PATH) && accessTokenRef.current) {
          return {
            url,
            headers: {
              Authorization: `Bearer ${accessTokenRef.current}`,
            },
          };
        }
        return { url };
      },
    });

    map.addControl(new maplibregl.NavigationControl(), 'top-right');
    map.addControl(new maplibregl.AttributionControl({ compact: true }), 'bottom-right');

    // Ignorar errores de tiles externos de NASA GIBS y activar circuit breaker si Sentinel-2 devuelve 503
    map.on('error', (ev: any) => {
      if (ev?.sourceId === WATER_OVERLAY_SOURCE_ID) {
        const status = ev?.error?.status;
        if (
          isSentinelProduct(layersStateRef.current.waterProduct) &&
          !sentinelFallbackTriggeredRef.current &&
          (status === 503 || status === 429 || status === 404)
        ) {
          sentinelFallbackTriggeredRef.current = true;
          setSentinelFallbackNotice(
            'Sentinel-2 no disponible temporalmente (cuota o servicio): mostrando respaldo NASA GIBS.'
          );
          setWaterProduct('modis_721');
          setWaterOpacity(WATER_OVERLAY_PRODUCTS.modis_721.defaultOpacity);
        }
        return;
      }
      console.error(ev?.error ?? ev);
    });

    map.on('load', () => {
      mapLoadedRef.current = true;
      const cur = layersStateRef.current;
      if (mode === 'general' && cur.showWaterOverlay) {
        syncWaterOverlayOnMap(map, {
          enabled: true,
          product: cur.waterProduct,
          dateIso: cur.waterDateIso,
          opacity: cur.waterOpacity,
        });
      }
      if (mode === 'general') {
        fetchViewportData(map);
      } else {
        updateSingleLayer(map, singleRouteCoords, singlePointCoords);
      }
    });

    map.on('moveend', () => {
      if (mode === 'general') {
        fetchViewportData(map);
      }
    });

    mapRef.current = map;

    return () => {
      mapLoadedRef.current = false;
      viewportCacheRef.current = { key: '', roads: null, claims: null, interventions: null, trips: null, lowZones: null };
      map.remove();
      mapRef.current = null;
    };
  }, [mapStyle, mode]);

  // Sondear fechas recientes con datos observados al activar el switch o cambiar producto
  useEffect(() => {
    if (!showWaterOverlay || mode !== 'general') {
      setProbingWaterDates(false);
      return;
    }
    const controller = new AbortController();
    setProbingWaterDates(true);

    if (isSentinelProduct(waterProduct)) {
      (async () => {
        try {
          if (!accessTokenRef.current) {
            const { data } = await supabase.auth.getSession();
            accessTokenRef.current = data.session?.access_token ?? null;
          }
          const res = await fetchSentinelAvailableDates(
            accessTokenRef.current,
            controller.signal
          );
          if (controller.signal.aborted) return;
          if (res.fallbackTriggered) {
            sentinelFallbackTriggeredRef.current = true;
            setSentinelFallbackNotice(
              'Sentinel-2 no disponible temporalmente: mostrando respaldo NASA GIBS.'
            );
            setWaterProduct('modis_721');
            setWaterOpacity(WATER_OVERLAY_PRODUCTS.modis_721.defaultOpacity);
            return;
          }
          setSentinelFallbackNotice(null);
          setWaterAvailableDates(res.dates);
          if (res.dates.length > 0 && !res.dates.includes(waterDateIso)) {
            setWaterDateIso(res.dates[0]);
          }
        } finally {
          if (!controller.signal.aborted) {
            setProbingWaterDates(false);
          }
        }
      })();
    } else {
      probeAvailableDatesForTejedor(waterProduct, 15, controller.signal)
        .then((dates) => {
          if (controller.signal.aborted) return;
          setWaterAvailableDates(dates);
          if (dates.length > 0 && !dates.includes(waterDateIso)) {
            setWaterDateIso(dates[0]);
          }
        })
        .finally(() => {
          if (!controller.signal.aborted) {
            setProbingWaterDates(false);
          }
        });
    }

    return () => {
      controller.abort();
    };
  }, [showWaterOverlay, waterProduct, mode]);

  // Sincronizar la capa raster de agua cuando cambie el switch, producto o fecha (sin recrear al mover opacidad)
  useEffect(() => {
    const map = mapRef.current;
    if (!isMapReady(map) || mode !== 'general') return;
    syncWaterOverlayOnMap(map, {
      enabled: showWaterOverlay,
      product: waterProduct,
      dateIso: waterDateIso,
      opacity: layersStateRef.current.waterOpacity,
    });
  }, [showWaterOverlay, waterProduct, waterDateIso, mode]);

  // Ajustar opacidad en vivo sin destruir ni volver a descargar los tiles de la capa raster
  useEffect(() => {
    const map = mapRef.current;
    if (!isMapReady(map) || mode !== 'general') return;
    if (map.getLayer(WATER_OVERLAY_LAYER_ID)) {
      map.setPaintProperty(
        WATER_OVERLAY_LAYER_ID,
        'raster-opacity',
        Math.max(0.1, Math.min(1, waterOpacity))
      );
    }
  }, [waterOpacity, mode]);

  useEffect(() => {
    const map = mapRef.current;
    if (!isMapReady(map)) return;
    if (mode === 'general') {
      fetchViewportData(map);
    } else {
      updateSingleLayer(map, singleRouteCoords, singlePointCoords);
    }
  }, [
    showConsolidatedRoads,
    showClaimsLayer,
    showInterventionsLayer,
    showApproved,
    showPending,
    showLowZonesLayer,
    singleRouteCoords,
    singlePointCoords,
  ]);

  return (
    <div className="admin-map-wrapper" style={{ height }}>
      <div ref={containerRef} className="admin-map-canvas" />

      {/* Controles de Capas en Modo Mapa General */}
      {mode === 'general' && (
        <div
          className="map-layer-panel"
          style={layerPanelCollapsed ? { padding: '8px 12px', gap: 0 } : undefined}
        >
          <div
            style={{
              position: 'sticky',
              top: -12,
              background: 'rgba(255, 255, 255, 0.98)',
              paddingTop: 4,
              paddingBottom: 6,
              marginBottom: layerPanelCollapsed ? 0 : 2,
              borderBottom: layerPanelCollapsed ? 'none' : '1px solid #e2e8f0',
              zIndex: 2,
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: 10,
            }}
          >
            <div className="layer-panel-title">
              {layerPanelCollapsed ? 'Capas y Filtros' : 'Capas y Filtros del Mapa'}
            </div>
            <button
              type="button"
              onClick={() => setLayerPanelCollapsed((prev) => !prev)}
              style={{
                border: '1px solid #cbd5e1',
                background: layerPanelCollapsed ? '#eff6ff' : '#f1f5f9',
                color: '#0f172a',
                borderRadius: 6,
                padding: '3px 8px',
                fontSize: '0.73rem',
                fontWeight: 700,
                cursor: 'pointer',
                whiteSpace: 'nowrap',
              }}
            >
              {layerPanelCollapsed ? 'Abrir ▼' : 'Ver mapa ▲'}
            </button>
          </div>
          {layerPanelCollapsed && showWaterOverlay && (
            <div style={{ fontSize: '0.71rem', color: '#1d4ed8', fontWeight: 600, marginTop: 4 }}>
              Agua: {WATER_OVERLAY_PRODUCTS[waterProduct].shortLabel} • {waterDateIso}
            </div>
          )}
          {!layerPanelCollapsed && (
            <>
          <label className="layer-check">
            <input
              type="checkbox"
              checked={showConsolidatedRoads}
              onChange={(e) => setShowConsolidatedRoads(e.target.checked)}
            />
            <span className="legend-dot consolidated" />
            <span>
              <strong>Red Consolidada de Caminos</strong> ({visibleRoadsCount} tramos)
            </span>
          </label>
          <label className="layer-check">
            <input
              type="checkbox"
              checked={showClaimsLayer}
              onChange={(e) => setShowClaimsLayer(e.target.checked)}
            />
            <span className="legend-dot claim-dot" />
            <span>
              <strong>Reclamos Viales (Cluster)</strong> ({visibleClaimsCount} en vista)
            </span>
          </label>
          <label className="layer-check">
            <input
              type="checkbox"
              checked={showPending}
              onChange={(e) => setShowPending(e.target.checked)}
            />
            <span className="legend-dot pending" />
            <span>Recorridos pendientes de revisión</span>
          </label>
          <label className="layer-check">
            <input
              type="checkbox"
              checked={showInterventionsLayer}
              onChange={(e) => setShowInterventionsLayer(e.target.checked)}
            />
            <span className="legend-dot" style={{ background: '#7c3aed' }} />
            <span>
              <strong>Intervenciones Viales</strong> ({visibleInterventionsCount} en vista)
            </span>
          </label>
          <label className="layer-check">
            <input
              type="checkbox"
              checked={showApproved}
              onChange={(e) => setShowApproved(e.target.checked)}
            />
            <span className="legend-dot approved" />
            <span>Trazas individuales aprobadas</span>
          </label>
          <label className="layer-check">
            <input
              type="checkbox"
              checked={showLowZonesLayer}
              onChange={(e) => {
                const checked = e.target.checked;
                setShowLowZonesLayer(checked);
                if (!checked) setSelectedLowZone(null);
              }}
            />
            <span
              className="legend-dot"
              style={{ background: '#00e5ff', border: '1.5px solid #0891b2' }}
            />
            <span>
              <strong>Zonas Bajas / Relieve (MDE)</strong> ({visibleLowZonesCount} en vista)
            </span>
          </label>
          {showLowZonesLayer && pendingDemCount > 0 && (
            <div style={{ marginTop: 4, marginBottom: 4 }}>
              <button
                type="button"
                onClick={handleSyncDem}
                disabled={syncingDem}
                style={{
                  width: '100%',
                  padding: '6px 8px',
                  fontSize: '0.78rem',
                  fontWeight: 600,
                  borderRadius: 8,
                  border: '1px solid #0284c7',
                  background: syncingDem ? '#e0f2fe' : '#0284c7',
                  color: syncingDem ? '#0369a1' : '#ffffff',
                  cursor: syncingDem ? 'wait' : 'pointer',
                }}
              >
                {syncingDem
                  ? 'Analizando relieve MDE...'
                  : `Calcular Zonas Bajas (${pendingDemCount} tramo/s nuevos)`}
              </button>
            </div>
          )}
          {showLowZonesLayer && lowZonesTruncated && (
            <div style={{ fontSize: '0.73rem', color: '#b45309', marginTop: 2 }}>
              Mostrando las primeras 300 zonas bajas del área visible. Acercá el mapa para ver el detalle completo.
            </div>
          )}
          {demError && (
            <div style={{ fontSize: '0.75rem', color: '#C64D43', marginTop: 2 }}>{demError}</div>
          )}

          {/* Capa satelital reciente / contexto de agua (NASA GIBS — solo Admin) */}
          <label className="layer-check" style={{ marginTop: 4 }}>
            <input
              type="checkbox"
              checked={showWaterOverlay}
              onChange={(e) => setShowWaterOverlay(e.target.checked)}
            />
            <span
              className="legend-dot"
              style={{ background: '#1d4ed8', border: '1.5px solid #60a5fa' }}
            />
            <span>
              <strong>
                {waterProduct === 'sentinel_mndwi' || waterProduct === 'opera_s1' || waterProduct === 'opera_hls'
                  ? 'Agua detectada por satélite (indicio)'
                  : 'Imagen satelital reciente (contexto de agua)'}
              </strong>
            </span>
          </label>

          {showWaterOverlay && (
            <div
              style={{
                marginTop: 6,
                marginBottom: 6,
                padding: '8px 10px',
                borderRadius: 8,
                background: '#f8fafc',
                border: '1px solid #cbd5e1',
                fontSize: '0.74rem',
                color: '#1e293b',
                display: 'flex',
                flexDirection: 'column',
                gap: 6,
              }}
            >
              <div>
                <div style={{ fontWeight: 700, marginBottom: 3, color: '#0f172a' }}>
                  Fuente satelital ({WATER_OVERLAY_PRODUCTS[waterProduct].resolution}):
                </div>
                <select
                  value={waterProduct}
                  onChange={(e) => {
                    const nextProd = e.target.value as WaterOverlayProduct;
                    if (isSentinelProduct(nextProd)) {
                      sentinelFallbackTriggeredRef.current = false;
                      setSentinelFallbackNotice(null);
                    }
                    setWaterProduct(nextProd);
                    setWaterOpacity(WATER_OVERLAY_PRODUCTS[nextProd].defaultOpacity);
                  }}
                  style={{
                    width: '100%',
                    padding: '4px 6px',
                    borderRadius: 6,
                    border: '1px solid #94a3b8',
                    fontSize: '0.74rem',
                    background: '#ffffff',
                  }}
                >
                  <optgroup label="Copernicus Sentinel-2 (10 m · Predeterminado)">
                    {Object.values(WATER_OVERLAY_PRODUCTS)
                      .filter((cfg) => cfg.provider === 'copernicus')
                      .map((cfg) => (
                        <option key={cfg.id} value={cfg.id}>
                          {cfg.label}
                        </option>
                      ))}
                  </optgroup>
                  <optgroup label="NASA GIBS (Respaldo · 30 m – 250 m)">
                    {Object.values(WATER_OVERLAY_PRODUCTS)
                      .filter((cfg) => cfg.provider === 'nasa_gibs')
                      .map((cfg) => (
                        <option key={cfg.id} value={cfg.id}>
                          {cfg.label}
                        </option>
                      ))}
                  </optgroup>
                </select>
                {sentinelFallbackNotice && (
                  <div
                    style={{
                      marginTop: 5,
                      padding: '4px 6px',
                      borderRadius: 6,
                      background: '#fffbeb',
                      border: '1px solid #fde68a',
                      color: '#92400e',
                      fontSize: '0.70rem',
                    }}
                  >
                    {sentinelFallbackNotice}
                  </div>
                )}
              </div>

              <div>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 3 }}>
                  <span style={{ fontWeight: 700, color: '#0f172a' }}>
                    {isSentinelProduct(waterProduct)
                      ? 'Ventana 5 días hasta (UTC):'
                      : 'Fecha UTC de observación:'}
                  </span>
                  {probingWaterDates && (
                    <span style={{ fontSize: '0.68rem', color: '#0284c7' }}>
                      Buscando pasadas...
                    </span>
                  )}
                </div>
                <div style={{ display: 'flex', gap: 4, alignItems: 'center' }}>
                  <button
                    type="button"
                    title="Ir a la pasada con datos anterior"
                    disabled={waterAvailableDates.length === 0}
                    onClick={() => {
                      if (waterAvailableDates.length === 0) return;
                      const idx = waterAvailableDates.indexOf(waterDateIso);
                      const nextIdx =
                        idx === -1
                          ? 0
                          : Math.min(waterAvailableDates.length - 1, idx + 1);
                      setWaterDateIso(waterAvailableDates[nextIdx]);
                    }}
                    style={{
                      padding: '3px 7px',
                      borderRadius: 6,
                      border: '1px solid #cbd5e1',
                      background: '#ffffff',
                      cursor: waterAvailableDates.length > 0 ? 'pointer' : 'not-allowed',
                      fontSize: '0.72rem',
                      fontWeight: 600,
                    }}
                  >
                    ◀ Ant.
                  </button>
                  <input
                    type="date"
                    value={waterDateIso}
                    max={getUtcDateString(0)}
                    onChange={(e) => {
                      if (e.target.value) setWaterDateIso(e.target.value);
                    }}
                    style={{
                      flex: 1,
                      padding: '3px 6px',
                      borderRadius: 6,
                      border: '1px solid #94a3b8',
                      fontSize: '0.74rem',
                      background: '#ffffff',
                    }}
                  />
                  <button
                    type="button"
                    title="Ir a la pasada con datos siguiente (más reciente)"
                    disabled={waterAvailableDates.length === 0}
                    onClick={() => {
                      if (waterAvailableDates.length === 0) return;
                      const idx = waterAvailableDates.indexOf(waterDateIso);
                      const prevIdx = idx <= 0 ? 0 : idx - 1;
                      setWaterDateIso(waterAvailableDates[prevIdx]);
                    }}
                    style={{
                      padding: '3px 7px',
                      borderRadius: 6,
                      border: '1px solid #cbd5e1',
                      background: '#ffffff',
                      cursor: waterAvailableDates.length > 0 ? 'pointer' : 'not-allowed',
                      fontSize: '0.72rem',
                      fontWeight: 600,
                    }}
                  >
                    Sig. ▶
                  </button>
                </div>
                {waterAvailableDates.length > 0 && (
                  <div style={{ fontSize: '0.69rem', color: '#334155', marginTop: 3 }}>
                    Última fecha con datos observados (15d):{' '}
                    <button
                      type="button"
                      onClick={() => setWaterDateIso(waterAvailableDates[0])}
                      style={{
                        border: 'none',
                        background: 'transparent',
                        color: '#0284c7',
                        fontWeight: 700,
                        textDecoration: 'underline',
                        cursor: 'pointer',
                        padding: 0,
                        fontSize: '0.69rem',
                      }}
                    >
                      {waterAvailableDates[0]}
                    </button>{' '}
                    ({waterAvailableDates.length} fechas con cobertura en 15 días)
                  </div>
                )}
              </div>

              <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                <span style={{ fontWeight: 600 }}>Opacidad ({Math.round(waterOpacity * 100)}%):</span>
                <input
                  type="range"
                  min={0.2}
                  max={0.95}
                  step={0.05}
                  value={waterOpacity}
                  onChange={(e) => setWaterOpacity(Number(e.target.value))}
                  style={{ flex: 1 }}
                />
              </div>

              <div style={{ display: 'flex', flexWrap: 'wrap', gap: '4px 8px', marginTop: 2 }}>
                {WATER_OVERLAY_PRODUCTS[waterProduct].legendItems.map((item, idx) => (
                  <span key={idx} style={{ display: 'inline-flex', alignItems: 'center', gap: 4, fontSize: '0.69rem' }}>
                    <span
                      style={{
                        width: 10,
                        height: 10,
                        borderRadius: 2,
                        background: item.color,
                        border: item.border ? `1px solid ${item.border}` : 'none',
                        display: 'inline-block',
                      }}
                    />
                    {item.label}
                  </span>
                ))}
              </div>

              <div style={{ fontSize: '0.68rem', color: '#475569', lineHeight: 1.3 }}>
                {WATER_OVERLAY_PRODUCTS[waterProduct].description} Indicio orientativo ({WATER_OVERLAY_PRODUCTS[waterProduct].resolution} no afirma corte de calzada de 6–10 m).
              </div>
            </div>
          )}

          <div className="layer-meta">
            {loadingBbox
              ? 'Consultando área visible...'
              : `${visibleRoadsCount} tramo(s) • ${visibleClaimsCount} reclamo(s) • ${visibleCount} recorrido(s)`}
          </div>
            </>
          )}
        </div>
      )}

      {/* Perfil Longitudinal de Elevación al hacer clic en una Zona Baja */}
      {mode === 'general' && selectedLowZone && selectedLowZone.profile_points.length >= 2 && (
        <div
          style={{
            position: 'absolute',
            left: 14,
            bottom: 14,
            zIndex: 25,
            width: 'min(420px, calc(100% - 28px))',
            background: 'rgba(255, 255, 255, 0.97)',
            border: '1px solid #cbd5e1',
            borderRadius: 12,
            padding: '12px 14px',
            boxShadow: '0 10px 25px rgba(15, 23, 42, 0.22)',
          }}
        >
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 6 }}>
            <div>
              <div style={{ fontSize: '0.86rem', fontWeight: 700, color: '#0f172a' }}>
                {selectedLowZone.road_name}
              </div>
              <div style={{ fontSize: '0.74rem', color: '#475569' }}>
                Cota: {selectedLowZone.min_elevation_m} m – {selectedLowZone.max_elevation_m} m (desnivel{' '}
                {(selectedLowZone.max_elevation_m - selectedLowZone.min_elevation_m).toFixed(1)} m) • MDE 90m (indicio macro)
              </div>
            </div>
            <button
              type="button"
              onClick={() => setSelectedLowZone(null)}
              style={{
                border: 'none',
                background: '#f1f5f9',
                borderRadius: 6,
                padding: '3px 8px',
                cursor: 'pointer',
                fontWeight: 700,
                color: '#334155',
              }}
            >
              ✕
            </button>
          </div>
          {(() => {
            const pts = selectedLowZone.profile_points;
            const w = 380;
            const h = 95;
            const padX = 8;
            const padY = 10;
            const maxDist = Math.max(1, pts[pts.length - 1].dist_m || 1);
            const minE = selectedLowZone.min_elevation_m;
            const maxE = selectedLowZone.max_elevation_m;
            const spanE = Math.max(0.5, maxE - minE);
            const toX = (d: number) => padX + (d / maxDist) * (w - padX * 2);
            const toY = (e: number) => h - padY - ((e - minE) / spanE) * (h - padY * 2);
            const linePath = pts
              .map((p, idx) => `${idx === 0 ? 'M' : 'L'} ${toX(p.dist_m).toFixed(1)} ${toY(p.elev_m).toFixed(1)}`)
              .join(' ');
            return (
              <svg viewBox={`0 0 ${w} ${h}`} style={{ width: '100%', height: 95, display: 'block', background: '#f8fafc', borderRadius: 8 }}>
                <path d={linePath} fill="none" stroke="#245B45" strokeWidth="2" />
                {pts.map((p, idx) =>
                  p.is_low_zone ? (
                    <circle key={idx} cx={toX(p.dist_m)} cy={toY(p.elev_m)} r="3" fill="#0284c7" />
                  ) : null
                )}
              </svg>
            );
          })()}
          <div style={{ fontSize: '0.72rem', color: '#0369a1', marginTop: 4 }}>
            Los puntos azules indican los tramos de bajo relativo respecto a su entorno (~500 m).
          </div>
        </div>
      )}

      {/* Selector de estilo de mapa */}
      <div className="admin-map-style-switch">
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
    </div>
  );
};
