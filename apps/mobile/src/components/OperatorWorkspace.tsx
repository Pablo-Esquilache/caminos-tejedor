import React, { useEffect, useMemo, useRef, useState } from 'react';
import maplibregl from 'maplibre-gl';
import {
  CARLOS_TEJEDOR_CENTER,
  INTERVENTION_STATUS_LABELS,
  isPointInsideCarlosTejedor,
  type InterventionStatus,
  type InterventionSummary,
  type MachineItem,
  type NearbyClaimOption,
  type OperatorItem,
  type RawGpsPoint,
  type WorkExecutionMode,
  type WorkTypeItem,
} from '@shared';
import {
  AlertTriangle,
  Camera,
  CheckCircle2,
  Clock,
  Image as ImageIcon,
  MapPin,
  Navigation,
  Pause,
  Play,
  Plus,
  RefreshCw,
  Route as RouteIcon,
  Square,
  Truck,
  WifiOff,
  Wrench,
} from 'lucide-react';
import { App as CapApp } from '@capacitor/app';
import { Geolocation } from '@capacitor/geolocation';
import { supabase } from '../lib/supabase';
import {
  buildSimulatedPoint,
  calculateDistanceMeters,
  DEFAULT_MAX_GPS_ACCURACY_M,
  formatDistance,
  formatDuration,
  SAMPLE_TEJEDOR_ROUTES,
  isGpsJitterOrReverse,
  cleanTrackLoopsAndJitter,
} from '../lib/geo';
import { getMapStyle } from '../lib/mapStyle';
import { OperatorLiveMap } from './OperatorLiveMap';
import { compressClaimPhoto } from '../lib/imageCompression';
import {
  belongsToUser,
  getCachedOperatorTasks,
  getCachedStaffCatalogs,
  listOutboxInterventions,
  removeInterventionFromOutbox,
  saveCachedOperatorTasks,
  saveCachedStaffCatalogs,
  saveInterventionToOutbox,
  type PendingInterventionOutboxItem,
} from '../lib/localDb';
import { BackgroundGps, isNativeGps, toRawPoint, drainNative } from '../lib/nativeGps';

const OP_ACTIVE_WORK_KEY = 'operator_active_work_v1';

function playWorkAlertTone() {
  try {
    const AudioCtx = window.AudioContext || (window as any).webkitAudioContext;
    if (!AudioCtx) return;
    const ctx = new AudioCtx();
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = 'sine';
    osc.frequency.setValueAtTime(587.33, ctx.currentTime);
    osc.frequency.setValueAtTime(880, ctx.currentTime + 0.15);
    gain.gain.setValueAtTime(0.25, ctx.currentTime);
    gain.gain.exponentialRampToValueAtTime(0.01, ctx.currentTime + 0.5);
    osc.connect(gain);
    gain.connect(ctx.destination);
    osc.start();
    osc.stop(ctx.currentTime + 0.5);
  } catch {
    // Noop
  }
}

interface OperatorWorkspaceProps {
  userId: string;
  isOnline: boolean;
  onSyncPendingChange?: (count: number) => void;
}

const SHOW_SIMULATORS =
  import.meta.env.DEV || import.meta.env.VITE_ENABLE_SIMULATORS === 'true';

export const OperatorWorkspace: React.FC<OperatorWorkspaceProps> = ({
  userId,
  isOnline,
  onSyncPendingChange,
}) => {
  const [tasks, setTasks] = useState<InterventionSummary[]>([]);
  const [workTypes, setWorkTypes] = useState<WorkTypeItem[]>([]);
  const [machines, setMachines] = useState<MachineItem[]>([]);
  const [operators, setOperators] = useState<OperatorItem[]>([]);
  const [outboxList, setOutboxList] = useState<PendingInterventionOutboxItem[]>([]);
  const [loadingTasks, setLoadingTasks] = useState(false);
  const [syncingOutbox, setSyncingOutbox] = useState(false);
  const [bannerMsg, setBannerMsg] = useState<string | null>(null);
  const [bannerTone, setBannerTone] = useState<'success' | 'warning' | 'error'>('success');
  const bannerTimerRef = useRef<number | null>(null);

  // Vista de tarea seleccionada en mapa de detalle
  const [previewTaskId, setPreviewTaskId] = useState<string | null>(null);
  const [previewCurrentLoc, setPreviewCurrentLoc] = useState<[number, number] | null>(null);
  const [previewLocNeedsPerm, setPreviewLocNeedsPerm] = useState(false);
  const previewMapRef = useRef<maplibregl.Map | null>(null);
  const previewContainerRef = useRef<HTMLDivElement | null>(null);
  const previewBoundsRef = useRef<maplibregl.LngLatBounds | null>(null);
  const previewDidFitUserRef = useRef<boolean>(false);

  // Flujo de ejecución en campo (Lineal GPS o Puntual o Espontáneo)
  const [activeWork, setActiveWork] = useState<{
    interventionId: string | null;
    isSpontaneous: boolean;
    title: string;
    executionMode: WorkExecutionMode;
    workTypeIds: string[];
    machineIds: string[];
    participantOperatorIds: string[];
    linkedClaimId: string | null;
  } | null>(null);

  // Estado para Nueva Tarea Espontánea (modal de inicio)
  const [showSpontaneousModal, setShowSpontaneousModal] = useState(false);
  const [spontTitle, setSpontTitle] = useState('');
  const [spontMode, setSpontMode] = useState<WorkExecutionMode>('linear');
  const [spontWtId, setSpontWtId] = useState('');
  const [spontMachId, setSpontMachId] = useState('');

  // Grabación lineal (Fase 13 + Geofence + Temporizador 1h + Velocidad)
  const [recStatus, setRecStatus] = useState<'idle' | 'recording' | 'paused' | 'finishing'>('idle');
  const [finishAction, setFinishAction] = useState<'suspend' | 'submit'>('submit');
  const [points, setPoints] = useState<RawGpsPoint[]>([]);
  const [distanceM, setDistanceM] = useState(0);
  const [elapsedSec, setElapsedSec] = useState(0);
  const [startedAtIso, setStartedAtIso] = useState<string>('');
  const [accumulatedMs, setAccumulatedMs] = useState(0);
  const [lastResumedAt, setLastResumedAt] = useState<number | null>(null);
  const [gpsAccuracy, setGpsAccuracy] = useState<number | null>(null);
  const [gpsError, setGpsError] = useState<string | null>(null);
  const [useSimulator, setUseSimulator] = useState(false);
  const [showHourlyPrompt, setShowHourlyPrompt] = useState(false);

  // Ejecución puntual & Confirmación final (reclamos cercanos + fotos + notas)
  const [punctualLat, setPunctualLat] = useState<number | null>(null);
  const [punctualLon, setPunctualLon] = useState<number | null>(null);
  const [nearbyClaims, setNearbyClaims] = useState<NearbyClaimOption[]>([]);
  const [photos, setPhotos] = useState<
    Array<{ photoBlob: Blob; thumbBlob: Blob; previewUrl: string }>
  >([]);
  const [compressingPhoto, setCompressingPhoto] = useState(false);
  const [photoError, setPhotoError] = useState<string | null>(null);
  const [photoDiag, setPhotoDiag] = useState<string | null>(null);
  const [notes, setNotes] = useState('');
  const [submittingWork, setSubmittingWork] = useState(false);

  const cameraInputRef = useRef<HTMLInputElement | null>(null);
  const galleryInputRef = useRef<HTMLInputElement | null>(null);
  const pendingPhotoPickRef = useRef<{
    source: 'camera' | 'gallery';
    openedAt: number;
    changeFired: boolean;
  } | null>(null);
  const photoReturnTimerRef = useRef<number | null>(null);
  const photoProcessingRef = useRef(false);
  const lastProcessedFileSigRef = useRef<{ sig: string; at: number } | null>(null);
  const photosLengthRef = useRef(photos.length);
  photosLengthRef.current = photos.length;

  const showBanner = (
    msg: string,
    tone: 'success' | 'warning' | 'error' = 'success',
    autoDismissMs?: number
  ) => {
    if (bannerTimerRef.current !== null) {
      window.clearTimeout(bannerTimerRef.current);
      bannerTimerRef.current = null;
    }
    setBannerMsg(msg);
    setBannerTone(tone);
    if (tone !== 'error' && autoDismissMs) {
      bannerTimerRef.current = window.setTimeout(() => {
        setBannerMsg(null);
        bannerTimerRef.current = null;
      }, autoDismissMs);
    }
  };

  const watchIdRef = useRef<number | null>(null);
  const nativeWatchRef = useRef<string | null>(null);
  const nativeBgListenerRef = useRef<any>(null);
  const simTimerRef = useRef<number | null>(null);
  const simStepRef = useRef(0);
  const wakeLockRef = useRef<WakeLockSentinel | null>(null);
  const recStatusRef = useRef(recStatus);
  recStatusRef.current = recStatus;
  const pointsRef = useRef(points);
  pointsRef.current = points;
  const distRef = useRef(distanceM);
  distRef.current = distanceM;
  const highSpeedStartRef = useRef<number | null>(null);
  const hourlyPromptHourRef = useRef<number>(0);
  const opSessionIdRef = useRef<string | null>(null);
  const nativeSeqRef = useRef<number>(0);

  const operatorActiveWorkKey = `${OP_ACTIVE_WORK_KEY}_${userId}`;

  const persistOperatorSessionMeta = (
    sid: string | null,
    work: typeof activeWork,
    startedIso: string,
    accMs: number,
    resumedAt: number | null
  ) => {
    try {
      if (!sid || !work) {
        localStorage.removeItem(operatorActiveWorkKey);
      } else {
        localStorage.setItem(
          operatorActiveWorkKey,
          JSON.stringify({
            owner_user_id: userId,
            sid,
            activeWork: work,
            startedAtIso: startedIso,
            accumulatedMs: accMs,
            lastResumedAt: resumedAt,
          })
        );
      }
    } catch {}
  };

  const loadDataAndCache = async () => {
    setLoadingTasks(true);
    if (isOnline) {
      const [{ data: tasksData }, { data: catData }] = await Promise.all([
        supabase.rpc('operator_list_my_tasks'),
        supabase.rpc('list_active_staff_catalogs'),
      ]);

      if (Array.isArray(tasksData)) {
        const list = tasksData as InterventionSummary[];
        setTasks(list);
        saveCachedOperatorTasks(list, userId).catch(() => {});
      }
      if (catData) {
        const cats = {
          work_types: (catData.work_types || []) as WorkTypeItem[],
          machines: (catData.machines || []) as MachineItem[],
          operators: (catData.operators || []) as OperatorItem[],
        };
        setWorkTypes(cats.work_types);
        setMachines(cats.machines);
        setOperators(cats.operators);
        saveCachedStaffCatalogs(cats, userId).catch(() => {});
      }
    } else {
      const [cachedTasks, cachedCats] = await Promise.all([
        getCachedOperatorTasks(userId),
        getCachedStaffCatalogs(userId),
      ]);
      setTasks(cachedTasks);
      if (cachedCats) {
        setWorkTypes(cachedCats.work_types);
        setMachines(cachedCats.machines);
        setOperators(cachedCats.operators);
      }
    }
    await refreshOutbox();
    setLoadingTasks(false);
  };

  const refreshOutbox = async () => {
    const pending = await listOutboxInterventions(userId);
    setOutboxList(pending);
    onSyncPendingChange?.(pending.length);
    return pending;
  };

  const syncSingleOutboxItem = async (
    item: PendingInterventionOutboxItem
  ): Promise<{ ok: boolean; error?: string }> => {
    if (!belongsToUser(item, userId)) {
      return { ok: false, error: 'Elemento perteneciente a otra cuenta' };
    }
    const uploadedPhotos: Array<{ storage_path: string; thumb_path: string }> = [];
    const targetFolderId = item.intervention_id || item.session_id;

    try {
      for (let idx = 0; idx < (item.photo_blobs || []).length; idx++) {
        const ph = item.photo_blobs[idx];
        const mainPath = `${userId}/interventions/${targetFolderId}/${item.session_id}_${idx}.jpg`;
        const thumbPath = `${userId}/interventions/${targetFolderId}/${item.session_id}_${idx}_thumb.jpg`;

        const { error: upErr } = await supabase.storage
          .from('claim-photos')
          .upload(mainPath, ph.photoBlob, { contentType: 'image/jpeg', upsert: true });
        if (upErr) throw new Error(upErr.message);

        const { error: thumbErr } = await supabase.storage
          .from('claim-photos')
          .upload(thumbPath, ph.thumbBlob, { contentType: 'image/jpeg', upsert: true });
        if (thumbErr) {
          throw new Error(thumbErr.message || 'Error al subir miniatura de foto');
        }

        uploadedPhotos.push({ storage_path: mainPath, thumb_path: thumbPath });
      }

      const { error } = await supabase.rpc('operator_submit_session', {
        p_session_id: item.session_id,
        p_intervention_id: item.intervention_id,
        p_action: item.action,
        p_execution_mode: item.execution_mode,
        p_title: item.title,
        p_description: item.description,
        p_started_at: item.started_at,
        p_ended_at: item.ended_at,
        p_raw_points: item.raw_points,
        p_raw_distance_m: item.raw_distance_m,
        p_duration_s: item.duration_s,
        p_punctual_lat: item.punctual_lat,
        p_punctual_lon: item.punctual_lon,
        p_work_type_ids: item.work_type_ids,
        p_machine_ids: item.machine_ids,
        p_participant_operator_ids: item.participant_operator_ids,
        p_linked_claim_id: item.linked_claim_id,
        p_photo_paths: uploadedPhotos,
        p_notes: item.notes,
      });

      if (error) throw new Error(error.message);

      await removeInterventionFromOutbox(item.session_id);
      return { ok: true };
    } catch (err: any) {
      const msg = err?.message || 'Error al sincronizar trabajo';
      await saveInterventionToOutbox({
        ...item,
        status: 'error',
        last_error: msg,
      });
      return { ok: false, error: msg };
    }
  };

  const syncPendingInterventions = async () => {
    if (!isOnline || syncingOutbox) return;
    const pending = await refreshOutbox();
    if (pending.length === 0) return;

    setSyncingOutbox(true);
    let okCount = 0;
    let lastErr: string | undefined;
    for (const item of pending) {
      const res = await syncSingleOutboxItem(item);
      if (res.ok) {
        okCount++;
      } else if (res.error) {
        lastErr = res.error;
      }
    }
    setSyncingOutbox(false);
    await refreshOutbox();
    await loadDataAndCache();
    if (lastErr) {
      showBanner(`Error al enviar parte pendiente: ${lastErr}`, 'error');
    } else if (okCount > 0) {
      showBanner(`Se sincronizaron ${okCount} parte(s) de trabajo con el Municipio.`, 'success', 5000);
    }
  };

  useEffect(() => {
    loadDataAndCache();
  }, [userId, isOnline]);

  useEffect(() => {
    if (isOnline) {
      syncPendingInterventions();
    }
  }, [isOnline]);

  // Reloj de duración efectiva + Temporizador de seguridad de 1 hora (60 min)
  useEffect(() => {
    const timer = window.setInterval(() => {
      if (recStatusRef.current === 'recording' && lastResumedAt !== null) {
        const totalSec = Math.floor((accumulatedMs + (Date.now() - lastResumedAt)) / 1000);
        setElapsedSec(totalSec);

        if (totalSec >= 3600) {
          const hr = Math.floor(totalSec / 3600);
          if (hr > hourlyPromptHourRef.current) {
            hourlyPromptHourRef.current = hr;
            pauseLinearGps();
            setShowHourlyPrompt(true);
            playWorkAlertTone();
            navigator.vibrate?.([400, 200, 400]);
          }
        }
      } else {
        setElapsedSec(Math.floor(accumulatedMs / 1000));
      }
    }, 500);
    return () => window.clearInterval(timer);
  }, [accumulatedMs, lastResumedAt]);

  // Mapa de vista previa de tarea planificada/suspendida
  useEffect(() => {
    if (!previewTaskId || !previewContainerRef.current) return;
    const task = tasks.find((t) => t.id === previewTaskId);
    if (!task) return;

    if (previewMapRef.current) {
      previewMapRef.current.remove();
      previewMapRef.current = null;
    }

    const map = new maplibregl.Map({
      container: previewContainerRef.current,
      style: getMapStyle('hybrid'),
      center: [CARLOS_TEJEDOR_CENTER.longitude, CARLOS_TEJEDOR_CENTER.latitude],
      zoom: 12,
      attributionControl: false,
    });

    map.on('load', () => {
      const bounds = new maplibregl.LngLatBounds();
      let hasCoords = false;
      const walk = (c: any) => {
        if (typeof c[0] === 'number' && typeof c[1] === 'number') {
          bounds.extend([c[0], c[1]]);
          hasCoords = true;
        } else if (Array.isArray(c)) {
          c.forEach(walk);
        }
      };

      if (task.planned_geojson) {
        walk(task.planned_geojson.coordinates);
        map.addSource('op-planned', {
          type: 'geojson',
          data: { type: 'Feature', properties: {}, geometry: task.planned_geojson } as any,
        });
        map.addLayer({
          id: 'op-planned-line',
          type: 'line',
          source: 'op-planned',
          filter: ['!=', '$type', 'Point'],
          paint: { 'line-color': '#f59e0b', 'line-width': 4, 'line-dasharray': [2, 2] },
        });
        map.addLayer({
          id: 'op-planned-pt',
          type: 'circle',
          source: 'op-planned',
          filter: ['==', '$type', 'Point'],
          paint: { 'circle-radius': 8, 'circle-color': '#f59e0b', 'circle-stroke-width': 2, 'circle-stroke-color': '#fff' },
        });
      }

      if (task.worked_geojson) {
        walk(task.worked_geojson.coordinates);
        map.addSource('op-worked', {
          type: 'geojson',
          data: { type: 'Feature', properties: {}, geometry: task.worked_geojson } as any,
        });
        map.addLayer({
          id: 'op-worked-line',
          type: 'line',
          source: 'op-worked',
          filter: ['!=', '$type', 'Point'],
          paint: { 'line-color': '#16a34a', 'line-width': 5 },
        });
      }

      if (hasCoords && !bounds.isEmpty()) {
        previewBoundsRef.current = bounds;
        map.fitBounds(bounds, { padding: 40, maxZoom: 15 });
      } else {
        previewBoundsRef.current = null;
      }
    });

    previewDidFitUserRef.current = false;
    previewBoundsRef.current = null;
    previewMapRef.current = map;
    return () => {
      map.remove();
      previewMapRef.current = null;
      previewBoundsRef.current = null;
      previewDidFitUserRef.current = false;
    };
  }, [previewTaskId]);

  const previewWatchIdRef = useRef<string | null>(null);
  const previewHasAccurateFixRef = useRef(false);

  const stopPreviewWatch = async () => {
    const id = previewWatchIdRef.current;
    previewWatchIdRef.current = null;
    if (id) {
      try {
        await Geolocation.clearWatch({ id });
      } catch {
        // Ignorar si ya fue liberado
      }
    }
  };

  const startPreviewWatch = async (isCancelled?: () => boolean) => {
    await stopPreviewWatch();
    previewHasAccurateFixRef.current = false;
    try {
      const watchId = await Geolocation.watchPosition(
        {
          enableHighAccuracy: true,
          timeout: 15000,
          maximumAge: 0,
        },
        (pos, err) => {
          if (isCancelled?.() || err || !pos?.coords) return;
          const { latitude, longitude, accuracy } = pos.coords;
          if (!Number.isFinite(latitude) || !Number.isFinite(longitude)) return;
          // Evitar saltos bruscos de antena celular (>150 m) si ya tenemos un fix GPS preciso
          if (
            typeof accuracy === 'number' &&
            accuracy > 150 &&
            previewHasAccurateFixRef.current
          ) {
            return;
          }
          if (typeof accuracy === 'number' && accuracy <= 50) {
            previewHasAccurateFixRef.current = true;
          }
          setPreviewCurrentLoc([longitude, latitude]);
        }
      );
      if (isCancelled?.()) {
        await Geolocation.clearWatch({ id: watchId }).catch(() => {});
        return;
      }
      previewWatchIdRef.current = watchId;
    } catch {
      // Fallback silencioso si no hay soporte o señal GPS
    }
  };

  const handleRequestPreviewLocation = async () => {
    try {
      const perm = await Geolocation.requestPermissions();
      if (perm.location !== 'granted' && perm.coarseLocation !== 'granted') {
        return;
      }
      setPreviewLocNeedsPerm(false);
      await startPreviewWatch();
    } catch {
      // Ignorar si el usuario cancela o no hay soporte
    }
  };

  // Seguir ubicación GPS actual en vivo mientras el mapa de vista previa esté abierto
  useEffect(() => {
    setPreviewCurrentLoc(null);
    setPreviewLocNeedsPerm(false);
    if (!previewTaskId) {
      void stopPreviewWatch();
      return;
    }

    let cancelled = false;
    (async () => {
      try {
        const perm = await Geolocation.checkPermissions();
        if (perm.location !== 'granted' && perm.coarseLocation !== 'granted') {
          if (!cancelled) {
            const isPrompt =
              perm.location === 'prompt' ||
              perm.location === 'prompt-with-rationale' ||
              perm.coarseLocation === 'prompt';
            setPreviewLocNeedsPerm(isPrompt);
          }
          return;
        }
        await startPreviewWatch(() => cancelled);
      } catch {
        // Fallback silencioso si no hay permiso o señal GPS
      }
    })();

    return () => {
      cancelled = true;
      void stopPreviewWatch();
    };
  }, [previewTaskId]);

  // Dibujar marcador de ubicación actual en el mapa de vista previa en efecto separado
  useEffect(() => {
    const map = previewMapRef.current;
    if (!previewTaskId || !map || !previewCurrentLoc) return;

    const drawMarker = () => {
      if (!previewMapRef.current) return;
      const featureData: GeoJSON.FeatureCollection = {
        type: 'FeatureCollection',
        features: [
          {
            type: 'Feature',
            properties: {},
            geometry: { type: 'Point', coordinates: previewCurrentLoc },
          },
        ],
      };

      try {
        const existing = map.getSource('op-preview-current-loc') as maplibregl.GeoJSONSource | undefined;
        if (existing) {
          existing.setData(featureData as any);
        } else {
          map.addSource('op-preview-current-loc', {
            type: 'geojson',
            data: featureData as any,
          });
          map.addLayer({
            id: 'op-preview-current-halo',
            type: 'circle',
            source: 'op-preview-current-loc',
            paint: {
              'circle-radius': 13,
              'circle-color': '#2563eb',
              'circle-opacity': 0.22,
            },
          });
          map.addLayer({
            id: 'op-preview-current-dot',
            type: 'circle',
            source: 'op-preview-current-loc',
            paint: {
              'circle-radius': 7,
              'circle-color': '#2563eb',
              'circle-stroke-width': 2.5,
              'circle-stroke-color': '#ffffff',
            },
          });
        }

        // Encuadrar obra + ubicación una sola vez si el operario está cerca (< 2 km)
        if (!previewDidFitUserRef.current && previewBoundsRef.current && !previewBoundsRef.current.isEmpty()) {
          previewDidFitUserRef.current = true;
          const center = previewBoundsRef.current.getCenter();
          const distM = calculateDistanceMeters(
            center.lat,
            center.lng,
            previewCurrentLoc[1],
            previewCurrentLoc[0]
          );
          if (distM < 2000) {
            const combined = new maplibregl.LngLatBounds(
              previewBoundsRef.current.getSouthWest(),
              previewBoundsRef.current.getNorthEast()
            );
            combined.extend(previewCurrentLoc);
            map.fitBounds(combined, { padding: 48, maxZoom: 16 });
          }
        }
      } catch {
        // Ignorar si el mapa se desmontó mientras se dibujaba el marcador
      }
    };

    if (map.loaded() || map.isStyleLoaded()) {
      drawMarker();
      return;
    }

    map.once('idle', drawMarker);
    return () => {
      map.off('idle', drawMarker);
    };
  }, [previewTaskId, previewCurrentLoc]);

  const stopWebAndFallbackGps = () => {
    if (nativeBgListenerRef.current?.remove) {
      nativeBgListenerRef.current.remove();
      nativeBgListenerRef.current = null;
    }
    if (watchIdRef.current !== null) {
      navigator.geolocation.clearWatch(watchIdRef.current);
      watchIdRef.current = null;
    }
    if (nativeWatchRef.current !== null) {
      Geolocation.clearWatch({ id: nativeWatchRef.current });
      nativeWatchRef.current = null;
    }
    if (simTimerRef.current !== null) {
      window.clearInterval(simTimerRef.current);
      simTimerRef.current = null;
    }
    try {
      wakeLockRef.current?.release();
      wakeLockRef.current = null;
    } catch {}
  };

  const stopAllGps = () => {
    stopWebAndFallbackGps();
    if (isNativeGps()) {
      BackgroundGps.stop().catch(() => {});
    }
  };

  useEffect(() => {
    // Recuperar sesión de trabajo lineal activa perteneciente a este operario
    const rawSaved = localStorage.getItem(operatorActiveWorkKey);
    if (rawSaved) {
      try {
        const saved = JSON.parse(rawSaved);
        if (saved && saved.owner_user_id === userId && saved.sid && saved.activeWork) {
          opSessionIdRef.current = saved.sid;
          nativeSeqRef.current = 0;
          const extraMs = saved.lastResumedAt ? Math.max(0, Date.now() - saved.lastResumedAt) : 0;
          const restoredAccMs = (saved.accumulatedMs || 0) + extraMs;
          setActiveWork(saved.activeWork);
          setStartedAtIso(saved.startedAtIso || new Date().toISOString());
          setAccumulatedMs(restoredAccMs);
          setLastResumedAt(null);
          setRecStatus('paused');
          recStatusRef.current = 'paused';
          persistOperatorSessionMeta(
            saved.sid,
            saved.activeWork,
            saved.startedAtIso || new Date().toISOString(),
            restoredAccMs,
            null
          );

          if (isNativeGps()) {
            drainNative(saved.sid, 0)
              .then(async ({ points: rawPts, lastSeq }) => {
                nativeSeqRef.current = lastSeq;
                let accPts: RawGpsPoint[] = [];
                let accDist = 0;
                for (const pt of rawPts) {
                  if (!isPointInsideCarlosTejedor(pt.lat, pt.lon, 3)) continue;
                  if (pt.accuracy > DEFAULT_MAX_GPS_ACCURACY_M) continue;
                  let delta = 0;
                  if (accPts.length > 0) {
                    const prev = accPts[accPts.length - 1];
                    delta = calculateDistanceMeters(prev.lat, prev.lon, pt.lat, pt.lon);
                    const dt = (pt.timestamp - prev.timestamp) / 1000;
                    if (dt > 0.3 && delta / dt > 42) continue;
                    if (isGpsJitterOrReverse(accPts, pt, delta)) continue;
                  }
                  accPts.push(pt);
                  accDist += delta;
                }
                pointsRef.current = accPts;
                distRef.current = accDist;
                setPoints(accPts);
                setDistanceM(accDist);
                await BackgroundGps.stop().catch(() => {});
              })
              .catch(() => {});
          }
        }
      } catch {}
    }

    return () => {
      stopWebAndFallbackGps();
    };
  }, []);

  const opDrainingRef = useRef<Promise<void> | null>(null);
  const opPauseInFlightRef = useRef<boolean>(false);
  const opRejectPointsRef = useRef<boolean>(false);

  const pushIncomingPoint = (pt: RawGpsPoint, seq?: number) => {
    if (recStatusRef.current !== 'recording' || opRejectPointsRef.current) return;
    if (typeof seq === 'number') {
      if (seq <= nativeSeqRef.current) return;
      nativeSeqRef.current = seq;
    }
    setGpsAccuracy(Math.round(pt.accuracy));

    // Regla unificada: Límite del Partido de Carlos Tejedor (buffer 3 km)
    if (!isPointInsideCarlosTejedor(pt.lat, pt.lon, 3)) {
      opRejectPointsRef.current = true;
      void pauseLinearGps().then(() =>
        setGpsError(
          'Saliste del Partido de Carlos Tejedor (límite municipal con tolerancia de 3 km). Trabajo pausado preventivamente.'
        )
      );
      return;
    }

    // Regla unificada: Filtro de velocidad sostenida (>100 km/h durante 30 minutos)
    const speedKmH = pt.speed != null ? pt.speed * 3.6 : null;
    if (speedKmH != null && speedKmH > 100) {
      if (highSpeedStartRef.current === null) {
        highSpeedStartRef.current = pt.timestamp || Date.now();
      } else if ((pt.timestamp || Date.now()) - highSpeedStartRef.current >= 30 * 60 * 1000) {
        highSpeedStartRef.current = null;
        opRejectPointsRef.current = true;
        void pauseLinearGps().then(() =>
          setGpsError(
            'Se detectó velocidad de ruta sostenida (> 100 km/h por 30 min). Trabajo pausado preventivamente.'
          )
        );
        return;
      }
    } else if (speedKmH != null && speedKmH < 90) {
      highSpeedStartRef.current = null;
    }

    if (pt.accuracy > DEFAULT_MAX_GPS_ACCURACY_M) return;

    const prevPts = pointsRef.current;
    let delta = 0;
    if (prevPts.length > 0) {
      const prev = prevPts[prevPts.length - 1];
      delta = calculateDistanceMeters(prev.lat, prev.lon, pt.lat, pt.lon);
      // Filtro cinemático de velocidad aparente (> 42 m/s ~ 151 km/h entre dos puntos = salto espurio)
      const dt = (pt.timestamp - prev.timestamp) / 1000;
      if (dt > 0.3 && delta / dt > 42) return;
      // Filtro Anti-Jitter y Anti-Retroceso (evita idas y vueltas artificiales en esquinas o paradas)
      if (isGpsJitterOrReverse(prevPts, pt, delta)) return;
    }

    const nextPts = [...prevPts, pt];
    pointsRef.current = nextPts;
    distRef.current = distRef.current + delta;
    setPoints(nextPts);
    setDistanceM(distRef.current);
  };

  // Drena los puntos del diario nativo GpsJournal con cerrojo en curso (evita lecturas solapadas)
  const drainNativeLocationBuffer = (): Promise<void> => {
    if (opDrainingRef.current) return opDrainingRef.current;
    const job = (async () => {
      const sid = opSessionIdRef.current;
      if (!sid || !isNativeGps()) return;
      try {
        const startSeq = nativeSeqRef.current;
        const { points: rawPts, lastSeq } = await drainNative(sid, startSeq);
        if (lastSeq > nativeSeqRef.current) {
          nativeSeqRef.current = lastSeq;
        }
        for (const pt of rawPts) {
          if (recStatusRef.current !== 'recording' || opRejectPointsRef.current) break;
          pushIncomingPoint(pt);
        }
      } catch (err) {
        console.warn('Error drenando diario nativo en Operario:', err);
      } finally {
        opDrainingRef.current = null;
      }
    })();
    opDrainingRef.current = job;
    return job;
  };

  // Escuchar desbloqueo de pantalla y cambios de foco para volcar el diario nativo
  useEffect(() => {
    const handleWake = () => {
      if (document.visibilityState === 'visible' && recStatus === 'recording') {
        void drainNativeLocationBuffer();
      }
    };

    document.addEventListener('visibilitychange', handleWake);
    window.addEventListener('focus', handleWake);

    const appStateSub = CapApp.addListener('appStateChange', (state: { isActive: boolean }) => {
      if (state.isActive && recStatus === 'recording') {
        void drainNativeLocationBuffer();
      }
    });

    const drainTimer = window.setInterval(() => {
      if (recStatus === 'recording') {
        void drainNativeLocationBuffer();
      }
    }, 2000);

    return () => {
      document.removeEventListener('visibilitychange', handleWake);
      window.removeEventListener('focus', handleWake);
      appStateSub.then((s: any) => s?.remove?.()).catch(() => {});
      window.clearInterval(drainTimer);
    };
  }, [recStatus]);

  const attachLinearGps = async () => {
    stopWebAndFallbackGps();
    setGpsError(null);
    try {
      if ('wakeLock' in navigator) {
        wakeLockRef.current = await navigator.wakeLock.request('screen');
      }
    } catch {}

    if (useSimulator) {
      const route = SAMPLE_TEJEDOR_ROUTES[0];
      const first = route.coords[simStepRef.current % route.coords.length];
      pushIncomingPoint(buildSimulatedPoint(first[0], first[1], 5));
      simTimerRef.current = window.setInterval(() => {
        simStepRef.current += 1;
        const idx = simStepRef.current % route.coords.length;
        const [lon, lat] = route.coords[idx];
        pushIncomingPoint(buildSimulatedPoint(lon, lat, 5));
      }, 900);
      return;
    }

    if (isNativeGps()) {
      const perm = await Geolocation.requestPermissions();
      if (perm.location !== 'granted') {
        await pauseLinearGps();
        setGpsError(
          perm.coarseLocation === 'granted'
            ? 'Elegiste "Ubicación aproximada". Para registrar la jornada con pantalla bloqueada activá "Ubicación precisa" en los permisos de la app.'
            : 'Permiso de ubicación GPS requerido para grabar el tramo.'
        );
        return;
      }

      const sid = opSessionIdRef.current || crypto.randomUUID();
      opSessionIdRef.current = sid;
      try {
        await BackgroundGps.start({ sessionId: sid });
        void drainNativeLocationBuffer();
        return; // ÚNICA fuente GPS en Android nativo
      } catch (err) {
        console.warn('BackgroundGps falló en Operario, usando fallback:', err);
        setGpsError(
          'No se pudo iniciar el servicio GPS en segundo plano. Mantené la pantalla encendida durante la jornada.'
        );
      }

      nativeWatchRef.current = await Geolocation.watchPosition(
        { enableHighAccuracy: true, timeout: 10000, maximumAge: 1000 },
        (pos) => {
          if (pos) {
            pushIncomingPoint({
              lat: pos.coords.latitude,
              lon: pos.coords.longitude,
              timestamp: pos.timestamp || Date.now(),
              accuracy: pos.coords.accuracy || 5,
              altitude: pos.coords.altitude ?? undefined,
              speed: pos.coords.speed ?? undefined,
            });
          }
        }
      );
      return;
    }

    if (!('geolocation' in navigator)) {
      setGpsError('Tu navegador no soporta geolocalización GPS.');
      return;
    }

    watchIdRef.current = navigator.geolocation.watchPosition(
      (pos) => {
        pushIncomingPoint({
          lat: pos.coords.latitude,
          lon: pos.coords.longitude,
          timestamp: pos.timestamp || Date.now(),
          accuracy: pos.coords.accuracy || 10,
          altitude: pos.coords.altitude,
          speed: pos.coords.speed,
        });
      },
      (err) => {
        setGpsError(`Error GPS (${err.message}).`);
      },
      { enableHighAccuracy: true, maximumAge: 1000, timeout: 15000 }
    );
  };

  const pauseLinearGps = async () => {
    if (opPauseInFlightRef.current) return;
    opPauseInFlightRef.current = true;
    try {
      await drainNativeLocationBuffer();
      stopWebAndFallbackGps();
      if (isNativeGps()) {
        try {
          await BackgroundGps.stop();
        } catch {}
        await drainNativeLocationBuffer();
      }
      let nextAcc = accumulatedMs;
      if (lastResumedAt !== null) {
        nextAcc = accumulatedMs + (Date.now() - lastResumedAt);
        setAccumulatedMs(nextAcc);
      }
      setLastResumedAt(null);
      setRecStatus('paused');
      recStatusRef.current = 'paused';
      persistOperatorSessionMeta(opSessionIdRef.current, activeWork, startedAtIso, nextAcc, null);
    } finally {
      opPauseInFlightRef.current = false;
    }
  };

  const resumeLinearGps = () => {
    const now = Date.now();
    opRejectPointsRef.current = false;
    setLastResumedAt(now);
    setRecStatus('recording');
    recStatusRef.current = 'recording';
    persistOperatorSessionMeta(opSessionIdRef.current, activeWork, startedAtIso, accumulatedMs, now);
    attachLinearGps();
  };

  const startExecution = async (
    task: InterventionSummary | null,
    spontaneousConfig?: { title: string; mode: WorkExecutionMode; wtId: string; machId: string }
  ) => {
    setPreviewTaskId(null);
    setGpsError(null);
    setPhotoError(null);
    setCompressingPhoto(false);
    setPhotos([]);
    setNotes('');
    setNearbyClaims([]);
    setPoints([]);
    pointsRef.current = [];
    setDistanceM(0);
    distRef.current = 0;
    setAccumulatedMs(0);
    hourlyPromptHourRef.current = 0;
    highSpeedStartRef.current = null;
    opRejectPointsRef.current = false;
    simStepRef.current = 0;
    setShowHourlyPrompt(false);

    const execMode = task ? task.execution_mode : spontaneousConfig!.mode;
    const workObj = {
      interventionId: task ? task.id : null,
      isSpontaneous: !task,
      title: task ? task.title : spontaneousConfig!.title,
      executionMode: execMode,
      workTypeIds: task
        ? (task.work_types || []).map((w) => w.id)
        : spontaneousConfig?.wtId
          ? [spontaneousConfig.wtId]
          : [],
      machineIds: task
        ? (task.machines || []).map((m) => m.id)
        : spontaneousConfig?.machId
          ? [spontaneousConfig.machId]
          : [],
      participantOperatorIds: task
        ? (task.operators || []).filter((o) => !o.is_responsible).map((o) => o.id)
        : [],
      linkedClaimId: task?.linked_claim_id || null,
    };

    const nowIso = new Date().toISOString();
    setActiveWork(workObj);
    setStartedAtIso(nowIso);

    if (execMode === 'linear') {
      const sid = crypto.randomUUID();
      opSessionIdRef.current = sid;
      nativeSeqRef.current = 0;
      const nowMs = Date.now();
      setRecStatus('recording');
      recStatusRef.current = 'recording';
      setLastResumedAt(nowMs);
      persistOperatorSessionMeta(sid, workObj, nowIso, 0, nowMs);
      attachLinearGps();
    } else {
      // Tarea Puntual: capturar ubicación única al abrir (sin trackeo continuo)
      setRecStatus('finishing');
      setFinishAction('submit');
      capturePunctualPoint();
    }
  };

  const capturePunctualPoint = () => {
    setGpsError(null);
    if (!('geolocation' in navigator)) {
      setPunctualLat(CARLOS_TEJEDOR_CENTER.latitude);
      setPunctualLon(CARLOS_TEJEDOR_CENTER.longitude);
      return;
    }
    navigator.geolocation.getCurrentPosition(
      (pos) => {
        const lat = pos.coords.latitude;
        const lon = pos.coords.longitude;
        setPunctualLat(lat);
        setPunctualLon(lon);
        loadNearbyClaims(lat, lon);
      },
      () => {
        // Fallback para pruebas de escritorio bajo techo
        setPunctualLat(CARLOS_TEJEDOR_CENTER.latitude);
        setPunctualLon(CARLOS_TEJEDOR_CENTER.longitude);
        loadNearbyClaims(CARLOS_TEJEDOR_CENTER.latitude, CARLOS_TEJEDOR_CENTER.longitude);
      },
      { enableHighAccuracy: true, timeout: 8000 }
    );
  };

  const loadNearbyClaims = async (lat: number, lon: number) => {
    if (!isOnline) return;
    const { data } = await supabase.rpc('operator_list_nearby_claims', {
      p_lat: lat,
      p_lon: lon,
      p_radius_m: 3000,
    });
    if (Array.isArray(data)) {
      setNearbyClaims(data as NearbyClaimOption[]);
    }
  };

  const openLinearFinishSheet = async (action: 'suspend' | 'submit') => {
    await pauseLinearGps();

    // Limpieza geométrica de lazos, retrocesos espurios y micro-ruido de esquinas
    const cleaned = cleanTrackLoopsAndJitter(pointsRef.current);
    let cleanedDist = 0;
    for (let i = 1; i < cleaned.length; i++) {
      cleanedDist += calculateDistanceMeters(
        cleaned[i - 1].lat,
        cleaned[i - 1].lon,
        cleaned[i].lat,
        cleaned[i].lon
      );
    }
    pointsRef.current = cleaned;
    distRef.current = cleanedDist > 0 ? cleanedDist : distRef.current;
    setPoints(cleaned);
    setDistanceM(distRef.current);

    setFinishAction(action);
    setRecStatus('finishing');
    if (action === 'submit' && pointsRef.current.length > 0) {
      const lastPt = pointsRef.current[pointsRef.current.length - 1];
      loadNearbyClaims(lastPt.lat, lastPt.lon);
    }
  };

  const processSelectedPhotoFiles = async (
    files: FileList | null,
    inputEl: HTMLInputElement | null,
    origin: 'change' | 'focus-rescue',
    source: 'camera' | 'gallery'
  ) => {
    if (photoProcessingRef.current) return;

    if (photoReturnTimerRef.current !== null) {
      window.clearTimeout(photoReturnTimerRef.current);
      photoReturnTimerRef.current = null;
    }
    if (pendingPhotoPickRef.current) {
      pendingPhotoPickRef.current.changeFired = true;
      pendingPhotoPickRef.current = null;
    }

    const fileCount = files?.length ?? 0;
    const srcLabel = source === 'camera' ? 'cámara' : 'galería';

    if (!files || fileCount === 0) {
      const recentSig = lastProcessedFileSigRef.current;
      if (recentSig && Date.now() - recentSig.at < 15000) {
        if (inputEl) inputEl.value = '';
        return;
      }
      setPhotoDiag(
        `Diagnóstico foto: fuente=${srcLabel} | origen=${origin} | archivos=0 | handlePhotoPick=sí`
      );
      setPhotoError(
        `No llegó ningún archivo desde ${srcLabel}. Probá de nuevo o usá "Elegir de galería".`
      );
      if (inputEl) inputEl.value = '';
      return;
    }

    // Guarda contra foto duplicada (rescate + evento change tardío del mismo archivo)
    const firstFile = files[0];
    const batchSig = `${source}:${fileCount}:${firstFile.name}:${firstFile.size}:${firstFile.lastModified}`;
    const lastSig = lastProcessedFileSigRef.current;
    if (lastSig && lastSig.sig === batchSig && Date.now() - lastSig.at < 15000) {
      if (inputEl) inputEl.value = '';
      return;
    }

    photoProcessingRef.current = true;
    lastProcessedFileSigRef.current = { sig: batchSig, at: Date.now() };
    setPhotoDiag(
      `Diagnóstico foto: fuente=${srcLabel} | origen=${origin} | archivos=${fileCount} | handlePhotoPick=sí`
    );

    setGpsError(null);
    setPhotoError(null);
    setCompressingPhoto(true);
    try {
      const remaining = Math.max(0, 3 - photosLengthRef.current);
      const added: Array<{ photoBlob: Blob; thumbBlob: Blob; previewUrl: string }> = [];
      for (let i = 0; i < Math.min(fileCount, remaining); i++) {
        const comp = await compressClaimPhoto(files[i]);
        added.push({
          photoBlob: comp.photoBlob,
          thumbBlob: comp.thumbBlob,
          previewUrl: comp.thumbDataUrl,
        });
      }
      setPhotos((prev) => [...prev, ...added]);
      setPhotoDiag(
        `Diagnóstico foto: fuente=${srcLabel} | origen=${origin} | archivos=${fileCount} | adjuntadas=+${added.length}`
      );
    } catch (err: any) {
      lastProcessedFileSigRef.current = null;
      console.error('Error procesando fotografía:', err);
      const errTxt = `No se pudo procesar la fotografía: ${err?.message || 'Error de memoria'}. Probá seleccionando otra foto o con menor resolución.`;
      setPhotoError(errTxt);
      setPhotoDiag(
        `Diagnóstico foto: fuente=${srcLabel} | origen=${origin} | archivos=${fileCount} | error compresión`
      );
    } finally {
      photoProcessingRef.current = false;
      setCompressingPhoto(false);
      if (inputEl) inputEl.value = '';
    }
  };

  // Rescate y aviso al volver de la cámara/galería si Android pierde el evento change
  useEffect(() => {
    const PENDING_PHOTO_TTL_MS = 5 * 60 * 1000; // Vencimiento de la marca pendiente (5 minutos)

    const checkReturnedPhoto = () => {
      const pending = pendingPhotoPickRef.current;
      if (!pending || pending.changeFired) return;

      if (Date.now() - pending.openedAt > PENDING_PHOTO_TTL_MS) {
        pendingPhotoPickRef.current = null;
        return;
      }

      if (photoReturnTimerRef.current !== null) {
        window.clearTimeout(photoReturnTimerRef.current);
      }

      const inspectInput = (isFinalCheck: boolean) => {
        const currentPending = pendingPhotoPickRef.current;
        if (!currentPending || currentPending.changeFired) return;

        if (Date.now() - currentPending.openedAt > PENDING_PHOTO_TTL_MS) {
          pendingPhotoPickRef.current = null;
          photoReturnTimerRef.current = null;
          return;
        }

        const targetInput =
          currentPending.source === 'camera' ? cameraInputRef.current : galleryInputRef.current;
        const count = targetInput?.files?.length ?? 0;

        if (count > 0 && targetInput?.files) {
          void processSelectedPhotoFiles(
            targetInput.files,
            targetInput,
            'focus-rescue',
            currentPending.source
          );
          return;
        }

        if (isFinalCheck) {
          const srcLabel = currentPending.source === 'camera' ? 'cámara' : 'galería';
          pendingPhotoPickRef.current = null;
          photoReturnTimerRef.current = null;
          setPhotoDiag(
            `Diagnóstico foto: fuente=${srcLabel} | change=no | archivos al volver=0 | handlePhotoPick=no`
          );
          setPhotoError(
            'No llegó la foto de la cámara. Probá de nuevo o usá "Elegir de galería".'
          );
        } else {
          photoReturnTimerRef.current = window.setTimeout(() => inspectInput(true), 2000);
        }
      };

      photoReturnTimerRef.current = window.setTimeout(() => inspectInput(false), 600);
    };

    const onFocus = () => checkReturnedPhoto();
    const onVisibility = () => {
      if (document.visibilityState === 'visible') checkReturnedPhoto();
    };
    window.addEventListener('focus', onFocus);
    document.addEventListener('visibilitychange', onVisibility);

    let capHandle: { remove: () => Promise<void> } | null = null;
    CapApp.addListener('appStateChange', ({ isActive }) => {
      if (isActive) checkReturnedPhoto();
    })
      .then((h) => {
        capHandle = h;
      })
      .catch(() => {});

    return () => {
      window.removeEventListener('focus', onFocus);
      document.removeEventListener('visibilitychange', onVisibility);
      if (capHandle) capHandle.remove().catch(() => {});
      if (photoReturnTimerRef.current !== null) {
        window.clearTimeout(photoReturnTimerRef.current);
        photoReturnTimerRef.current = null;
      }
    };
  }, []);

  const handlePhotoInputClick = (source: 'camera' | 'gallery') => {
    if (photoReturnTimerRef.current !== null) {
      window.clearTimeout(photoReturnTimerRef.current);
      photoReturnTimerRef.current = null;
    }
    pendingPhotoPickRef.current = {
      source,
      openedAt: Date.now(),
      changeFired: false,
    };
    setPhotoError(null);
    setPhotoDiag(
      `Diagnóstico foto: abriendo ${source === 'camera' ? 'cámara' : 'galería'}...`
    );
  };

  const handlePhotoPick =
    (source: 'camera' | 'gallery') => async (e: React.ChangeEvent<HTMLInputElement>) => {
      await processSelectedPhotoFiles(e.target.files, e.target, 'change', source);
    };

  const submitCurrentWork = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!activeWork) return;
    if (compressingPhoto) {
      setPhotoError('Esperá unos segundos a que termine de procesarse la fotografía.');
      return;
    }

    if (activeWork.executionMode === 'linear' && points.length < 2) {
      setGpsError('Necesitás al menos 2 puntos GPS grabados en el tramo para guardar la jornada.');
      return;
    }
    if (activeWork.executionMode === 'punctual' && (punctualLat === null || punctualLon === null)) {
      setGpsError('Necesitás capturar las coordenadas GPS del punto trabajado.');
      return;
    }
    const effectiveAction = activeWork.executionMode === 'punctual' ? 'submit' : finishAction;
    if (effectiveAction === 'submit' && photos.length === 0) {
      const sendWithoutPhotos = window.confirm(
        'No adjuntaste fotografías del trabajo. ¿Querés enviar igual sin fotos?'
      );
      if (!sendWithoutPhotos) return;
    }

    setSubmittingWork(true);
    const sessionId = opSessionIdRef.current || crypto.randomUUID();
    const finalInterventionId = activeWork.interventionId || crypto.randomUUID();
    const totalDuration = Math.max(1, elapsedSec);

    const outboxItem: PendingInterventionOutboxItem = {
      session_id: sessionId,
      owner_user_id: userId,
      intervention_id: finalInterventionId,
      action: activeWork.executionMode === 'punctual' ? 'submit' : finishAction,
      execution_mode: activeWork.executionMode,
      title: activeWork.isSpontaneous ? activeWork.title : null,
      description: null,
      started_at: startedAtIso || new Date().toISOString(),
      ended_at: new Date().toISOString(),
      raw_points: activeWork.executionMode === 'linear' ? points : [],
      raw_distance_m: Math.round(distanceM),
      duration_s: totalDuration,
      punctual_lat: activeWork.executionMode === 'punctual' ? punctualLat : null,
      punctual_lon: activeWork.executionMode === 'punctual' ? punctualLon : null,
      work_type_ids: activeWork.workTypeIds.length > 0 ? activeWork.workTypeIds : null,
      machine_ids: activeWork.machineIds.length > 0 ? activeWork.machineIds : null,
      participant_operator_ids:
        activeWork.participantOperatorIds.length > 0
          ? activeWork.participantOperatorIds
          : null,
      linked_claim_id: activeWork.linkedClaimId,
      photo_blobs: photos.map((p) => ({ photoBlob: p.photoBlob, thumbBlob: p.thumbBlob })),
      notes: notes.trim() || null,
      status: 'pending_sync',
      last_error: null,
      created_at: new Date().toISOString(),
    };

    await saveInterventionToOutbox(outboxItem);
    if (opSessionIdRef.current && isNativeGps()) {
      await BackgroundGps.clear({ sessionId: opSessionIdRef.current }).catch(() => {});
    }
    opSessionIdRef.current = null;
    nativeSeqRef.current = 0;
    persistOperatorSessionMeta(null, null, '', 0, null);
    let syncResult: { ok: boolean; error?: string } = { ok: false };
    if (isOnline) {
      syncResult = await syncSingleOutboxItem(outboxItem);
    }

    setSubmittingWork(false);
    setActiveWork(null);
    setRecStatus('idle');
    await refreshOutbox();
    await loadDataAndCache();

    if (syncResult.ok) {
      showBanner(
        finishAction === 'suspend'
          ? 'Jornada guardada ("Terminar por hoy"). Quedó lista para reanudar mañana sin duplicar la tarea.'
          : '¡Trabajo enviado a validación municipal exitosamente!',
        'success',
        6000
      );
    } else if (!isOnline) {
      showBanner(
        'Sin señal en el campo: el parte de trabajo y sus fotos quedaron guardados en el dispositivo y se enviarán automáticamente al volver la señal.',
        'warning',
        6000
      );
    } else {
      showBanner(
        `No se pudo enviar el parte: ${syncResult.error || 'Error inesperado'}. Quedó guardado en pendientes para reintentar.`,
        'error'
      );
    }
  };

  const activeTaskOverlay = useMemo(() => {
    if (!activeWork?.interventionId) {
      return { planned: null, worked: null };
    }
    const matched = tasks.find((t) => t.id === activeWork.interventionId);
    return {
      planned: matched?.planned_geojson || null,
      worked: matched?.worked_geojson || null,
    };
  }, [activeWork?.interventionId, tasks]);

  const liveMapCoords = useMemo(
    () => points.map((p) => [p.lon, p.lat] as [number, number]),
    [points]
  );

  const { activeTasks, rejectedTasks } = useMemo(() => {
    const active: InterventionSummary[] = [];
    const rejected: InterventionSummary[] = [];
    for (const task of tasks) {
      if (task.status === 'rejected') {
        rejected.push(task);
      } else {
        active.push(task);
      }
    }
    return { activeTasks: active, rejectedTasks: rejected };
  }, [tasks]);

  // ===========================================================================
  // RENDERIZADO: MODO EJECUCIÓN EN CAMPO (ACTIVO)
  // ===========================================================================
  if (activeWork) {
    return (
      <div className="tab-pane">
        <div className="card">
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
            <span className="pill-badge" style={{ background: '#fef3c7', color: '#92400e' }}>
              {activeWork.executionMode === 'linear' ? '🚜 Obra Lineal (GPS)' : '📍 Obra Puntual'}
            </span>
            {recStatus !== 'finishing' && (
              <button
                type="button"
                className="btn-outline"
                onClick={() => {
                  if (window.confirm('¿Descartar esta sesión en curso sin guardar?')) {
                    const oldSid = opSessionIdRef.current;
                    stopAllGps();
                    if (oldSid && isNativeGps()) {
                      BackgroundGps.clear({ sessionId: oldSid }).catch(() => {});
                    }
                    opSessionIdRef.current = null;
                    nativeSeqRef.current = 0;
                    persistOperatorSessionMeta(null, null, '', 0, null);
                    setActiveWork(null);
                    setRecStatus('idle');
                  }
                }}
              >
                Cancelar
              </button>
            )}
          </div>

          <h2 style={{ marginTop: 8 }}>{activeWork.title}</h2>

          {gpsError && (
            <div className="alert-box error">
              <AlertTriangle size={16} />
              <span>{gpsError}</span>
            </div>
          )}

          {/* MODO LINEAL: Grabando / Pausado */}
          {activeWork.executionMode === 'linear' && recStatus !== 'finishing' && (
            <div>
              <p className="muted-text" style={{ fontSize: 13 }}>
                Recordá activar la grabación al llegar al tramo real de trabajo (sin grabar el traslado desde el corralón). Las pasadas repetidas ida y vuelta se consolidan automáticamente sin duplicar km.
              </p>

              <div style={{ margin: '10px 0' }}>
                <OperatorLiveMap
                  coordinates={liveMapCoords}
                  plannedGeojson={activeTaskOverlay.planned}
                  workedGeojson={activeTaskOverlay.worked}
                  height="250px"
                />
                <div style={{ display: 'flex', flexWrap: 'wrap', gap: 10, fontSize: 11, color: '#475569', marginTop: 6 }}>
                  {activeTaskOverlay.planned && (
                    <span>🟠 Punteado: tramo asignado</span>
                  )}
                  {activeTaskOverlay.worked && (
                    <span>🟢 Verde: ya trabajado</span>
                  )}
                  <span>🔵 Azul: tu recorrido en vivo</span>
                </div>
              </div>

              <div className="metrics-grid">
                <div className="metric-box">
                  <span className="metric-label">Recorrido GPS</span>
                  <strong className="metric-value">{formatDistance(distanceM)}</strong>
                </div>
                <div className="metric-box">
                  <span className="metric-label">Tiempo trabajado</span>
                  <strong className="metric-value">{formatDuration(elapsedSec)}</strong>
                </div>
                <div className="metric-box">
                  <span className="metric-label">Puntos / Precisión</span>
                  <strong className="metric-value">
                    {points.length} ({gpsAccuracy ? `${gpsAccuracy}m` : '-'})
                  </strong>
                </div>
              </div>

              {SHOW_SIMULATORS && (
                <label
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    gap: 6,
                    fontSize: 12,
                    color: '#475569',
                    margin: '8px 0 12px',
                  }}
                >
                  <input
                    type="checkbox"
                    checked={useSimulator}
                    onChange={(e) => {
                      setUseSimulator(e.target.checked);
                    }}
                  />
                  Usar simulador de prueba (escritorio / sin movimiento real)
                </label>
              )}

              <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                <div style={{ display: 'flex', gap: 8 }}>
                  {recStatus === 'recording' ? (
                    <button type="button" className="btn-secondary" style={{ flex: 1 }} onClick={pauseLinearGps}>
                      <Pause size={18} /> Pausar GPS
                    </button>
                  ) : (
                    <button type="button" className="btn-primary" style={{ flex: 1 }} onClick={resumeLinearGps}>
                      <Play size={18} /> Reanudar GPS
                    </button>
                  )}
                </div>

                {/* Botón multi-jornada: Terminar por hoy */}
                <button
                  type="button"
                  className="btn-outline"
                  style={{ width: '100%', padding: '12px', borderColor: '#f59e0b', color: '#b45309', fontWeight: 700 }}
                  onClick={() => openLinearFinishSheet('suspend')}
                >
                  <Clock size={18} /> Terminar por hoy (Suspender y seguir otro día)
                </button>

                {/* Botón de finalización definitiva */}
                <button
                  type="button"
                  className="btn-primary"
                  style={{ width: '100%', background: '#15803d' }}
                  onClick={() => openLinearFinishSheet('submit')}
                >
                  <Square size={18} /> Finalizar Trabajo Completo
                </button>
              </div>
            </div>
          )}

          {/* FORMULARIO FINAL / PUNTUAL */}
          {recStatus === 'finishing' && (
            <form onSubmit={submitCurrentWork} style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
              <div className="alert-box" style={{ background: '#f8fafc', border: '1px solid #cbd5e1', color: '#0f172a' }}>
                {activeWork.executionMode === 'punctual' ? (
                  <div>
                    <strong>Ubicación puntual capturada:</strong>{' '}
                    {punctualLat && punctualLon
                      ? `${punctualLat.toFixed(5)}, ${punctualLon.toFixed(5)}`
                      : 'Obteniendo GPS...'}
                    <button
                      type="button"
                      className="btn-outline"
                      style={{ marginLeft: 8, padding: '4px 8px', fontSize: 12 }}
                      onClick={capturePunctualPoint}
                    >
                      Recapturar punto
                    </button>
                  </div>
                ) : (
                  <div>
                    <strong>
                      {finishAction === 'suspend'
                        ? '⏸️ Cierre de jornada ("Terminar por hoy")'
                        : '✅ Cierre final de intervención'}
                    </strong>
                    <div style={{ fontSize: 13 }}>
                      Puntos registrados: {points.length} • Distancia bruta: {formatDistance(distanceM)} • Duración: {formatDuration(elapsedSec)}
                    </div>
                  </div>
                )}
              </div>

              {/* Maquinaria utilizada */}
              <div>
                <label style={{ fontWeight: 600, fontSize: 13, display: 'block', marginBottom: 4 }}>
                  Maquinaria utilizada:
                </label>
                <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
                  {machines.map((m) => (
                    <label
                      key={m.id}
                      style={{
                        display: 'inline-flex',
                        alignItems: 'center',
                        gap: 4,
                        padding: '6px 10px',
                        borderRadius: 8,
                        border: '1px solid #cbd5e1',
                        fontSize: 12,
                        background: activeWork.machineIds.includes(m.id) ? '#dcfce7' : '#fff',
                      }}
                    >
                      <input
                        type="checkbox"
                        checked={activeWork.machineIds.includes(m.id)}
                        onChange={(ev) =>
                          setActiveWork((prev) =>
                            prev
                              ? {
                                  ...prev,
                                  machineIds: ev.target.checked
                                    ? [...prev.machineIds, m.id]
                                    : prev.machineIds.filter((id) => id !== m.id),
                                }
                              : null
                          )
                        }
                      />
                      {m.name}
                    </label>
                  ))}
                </div>
              </div>

              {/* Compañeros participantes */}
              {operators.filter((o) => !o.is_me).length > 0 && (
                <div>
                  <label style={{ fontWeight: 600, fontSize: 13, display: 'block', marginBottom: 4 }}>
                    Compañeros participantes (trabajo compartido):
                  </label>
                  <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
                    {operators
                      .filter((o) => !o.is_me)
                      .map((o) => (
                        <label
                          key={o.id}
                          style={{
                            display: 'inline-flex',
                            alignItems: 'center',
                            gap: 4,
                            padding: '5px 8px',
                            borderRadius: 8,
                            border: '1px solid #cbd5e1',
                            fontSize: 12,
                          }}
                        >
                          <input
                            type="checkbox"
                            checked={activeWork.participantOperatorIds.includes(o.id)}
                            onChange={(ev) =>
                              setActiveWork((prev) =>
                                prev
                                  ? {
                                      ...prev,
                                      participantOperatorIds: ev.target.checked
                                        ? [...prev.participantOperatorIds, o.id]
                                        : prev.participantOperatorIds.filter((id) => id !== o.id),
                                    }
                                  : null
                              )
                            }
                          />
                          {o.full_name}
                        </label>
                      ))}
                  </div>
                </div>
              )}

              {/* Fotos (alcantarillas / obras puntuales o comprobantes) */}
              <div>
                <label style={{ fontWeight: 600, fontSize: 13, display: 'block', marginBottom: 4 }}>
                  Fotografías del trabajo (hasta 3, comprimidas automáticamente):
                </label>
                <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
                  {photos.map((ph, idx) => (
                    <div key={idx} style={{ position: 'relative' }}>
                      <img
                        src={ph.previewUrl}
                        alt="Foto obra"
                        style={{ width: 72, height: 72, objectFit: 'cover', borderRadius: 8 }}
                      />
                      <button
                        type="button"
                        onClick={() => {
                          lastProcessedFileSigRef.current = null;
                          setPhotos((prev) => prev.filter((_, i) => i !== idx));
                        }}
                        style={{
                          position: 'absolute',
                          top: -4,
                          right: -4,
                          background: '#ef4444',
                          color: '#fff',
                          border: 'none',
                          borderRadius: '50%',
                          width: 20,
                          height: 20,
                          fontSize: 12,
                        }}
                      >
                        ×
                      </button>
                    </div>
                  ))}
                  {photos.length < 3 && (
                    <>
                      <label
                        style={{
                          display: 'inline-flex',
                          alignItems: 'center',
                          gap: 6,
                          padding: '10px 14px',
                          borderRadius: 8,
                          border: '1px dashed #64748b',
                          cursor: 'pointer',
                          fontSize: 13,
                        }}
                      >
                        <Camera size={16} />{' '}
                        {compressingPhoto ? 'Procesando foto...' : 'Sacar foto'}
                        <input
                          ref={cameraInputRef}
                          type="file"
                          accept="image/*"
                          capture="environment"
                          disabled={compressingPhoto}
                          style={{ display: 'none' }}
                          onClick={() => handlePhotoInputClick('camera')}
                          onChange={handlePhotoPick('camera')}
                        />
                      </label>
                      <label
                        style={{
                          display: 'inline-flex',
                          alignItems: 'center',
                          gap: 6,
                          padding: '10px 14px',
                          borderRadius: 8,
                          border: '1px dashed #64748b',
                          cursor: 'pointer',
                          fontSize: 13,
                        }}
                      >
                        <ImageIcon size={16} />{' '}
                        {compressingPhoto ? 'Procesando foto...' : 'Elegir de galería'}
                        <input
                          ref={galleryInputRef}
                          type="file"
                          accept="image/*"
                          disabled={compressingPhoto}
                          style={{ display: 'none' }}
                          onClick={() => handlePhotoInputClick('gallery')}
                          onChange={handlePhotoPick('gallery')}
                        />
                      </label>
                    </>
                  )}
                </div>
                {photoError && (
                  <div className="alert-box error" style={{ marginTop: 8, marginBottom: 0 }}>
                    <AlertTriangle size={16} />
                    <span style={{ flex: 1 }}>{photoError}</span>
                    <button
                      type="button"
                      onClick={() => setPhotoError(null)}
                      style={{ background: 'transparent', border: 'none', color: 'inherit', fontWeight: 700, cursor: 'pointer' }}
                      aria-label="Cerrar error de foto"
                    >
                      ×
                    </button>
                  </div>
                )}
                {photoError && photoDiag && (
                  <div style={{ fontSize: 11, color: '#64748b', marginTop: 6 }}>
                    {photoDiag}
                  </div>
                )}
              </div>

              {/* Vinculación opcional con reclamo cercano */}
              {(activeWork.executionMode === 'punctual' || finishAction === 'submit') &&
                nearbyClaims.length > 0 && (
                  <div>
                    <label style={{ fontWeight: 600, fontSize: 13, display: 'block', marginBottom: 4 }}>
                      🔗 ¿Este trabajo resuelve algún reclamo cercano? (opcional)
                    </label>
                    <select
                      value={activeWork.linkedClaimId || ''}
                      onChange={(e) =>
                        setActiveWork((prev) =>
                          prev ? { ...prev, linkedClaimId: e.target.value || null } : null
                        )
                      }
                      style={{ width: '100%', padding: 10, borderRadius: 8, border: '1px solid #cbd5e1' }}
                    >
                      <option value="">-- Ninguno / No vincular --</option>
                      {nearbyClaims.map((c) => (
                        <option key={c.id} value={c.id}>
                          {c.title} ({c.category_name} a {c.distance_m}m)
                        </option>
                      ))}
                    </select>
                  </div>
                )}

              <textarea
                rows={2}
                placeholder="Observaciones de campo (ej. lluvia, tubos colocados, material utilizado...)"
                value={notes}
                onChange={(e) => setNotes(e.target.value)}
                style={{ width: '100%', padding: 10, borderRadius: 8, border: '1px solid #cbd5e1' }}
              />

              <div style={{ display: 'flex', gap: 8 }}>
                {activeWork.executionMode === 'linear' ? (
                  <button
                    type="button"
                    className="btn-outline"
                    onClick={() => {
                      setRecStatus('paused');
                      recStatusRef.current = 'paused';
                    }}
                    disabled={submittingWork}
                  >
                    Volver atrás
                  </button>
                ) : (
                  <button
                    type="button"
                    className="btn-outline"
                    onClick={() => {
                      setActiveWork(null);
                      setRecStatus('idle');
                    }}
                    disabled={submittingWork}
                  >
                    Cancelar
                  </button>
                )}

                <button
                  type="submit"
                  className="btn-primary"
                  style={{ flex: 1 }}
                  disabled={submittingWork || compressingPhoto}
                >
                  <CheckCircle2 size={18} />
                  {compressingPhoto
                    ? 'Procesando foto...'
                    : submittingWork
                      ? 'Guardando...'
                      : finishAction === 'suspend'
                        ? 'Confirmar Pausa hasta mañana'
                        : 'Enviar Trabajo Terminado'}
                </button>
              </div>
            </form>
          )}
        </div>

        {/* Modal Temporizador de seguridad de 1 hora */}
        {showHourlyPrompt && (
          <div className="modal-backdrop">
            <div className="modal-card">
              <div className="modal-icon" style={{ background: '#fef3c7', color: '#d97706' }}>
                <Clock size={28} />
              </div>
              <h2>¿Seguís trabajando en el tramo?</h2>
              <p>
                Llevás <strong>1 hora continua</strong> grabando. Pausamos el GPS preventivamente para cuidar la batería.
              </p>
              <div className="modal-actions" style={{ flexDirection: 'column', gap: 10 }}>
                <button
                  type="button"
                  className="btn-primary"
                  style={{ width: '100%', justifyContent: 'center' }}
                  onClick={() => {
                    setShowHourlyPrompt(false);
                    resumeLinearGps();
                  }}
                >
                  <Play size={18} /> Sí, seguir grabando
                </button>
                <button
                  type="button"
                  className="btn-secondary"
                  style={{ width: '100%', justifyContent: 'center' }}
                  onClick={() => {
                    setShowHourlyPrompt(false);
                    openLinearFinishSheet('suspend');
                  }}
                >
                  <Pause size={18} /> Terminar por hoy (Suspender)
                </button>
              </div>
            </div>
          </div>
        )}
      </div>
    );
  }

  const renderTaskCard = (t: InterventionSummary) => {
    const isActionable = ['planned', 'suspended', 'in_progress'].includes(
      t.status
    );
    const isExpanded = previewTaskId === t.id;

    return (
      <div
        key={t.id}
        style={{
          border: '1px solid #cbd5e1',
          borderRadius: 12,
          padding: 12,
          background: t.status === 'suspended' ? '#fffbeb' : '#ffffff',
        }}
      >
        <div style={{ display: 'flex', justifyContent: 'space-between', gap: 8, alignItems: 'flex-start' }}>
          <div>
            <strong style={{ fontSize: 15 }}>{t.title}</strong>
            <div style={{ fontSize: 12, color: '#64748b', marginTop: 2 }}>
              {t.road_name ? `Camino: ${t.road_name}` : 'Traza en mapa'} •{' '}
              {t.execution_mode === 'linear' ? 'Lineal (GPS)' : 'Puntual (Foto/Punto)'}
            </div>
          </div>
          <span
            className={`pill-badge`}
            style={{
              background:
                t.status === 'approved'
                  ? '#dcfce7'
                  : t.status === 'suspended'
                    ? '#fef3c7'
                    : t.status === 'rejected'
                      ? '#fee2e2'
                      : '#e0f2fe',
              color:
                t.status === 'approved'
                  ? '#166534'
                  : t.status === 'suspended'
                    ? '#92400e'
                    : t.status === 'rejected'
                      ? '#991b1b'
                      : '#075985',
              fontSize: 11,
              whiteSpace: 'nowrap',
            }}
          >
            {INTERVENTION_STATUS_LABELS[t.status as InterventionStatus] || t.status}
          </span>
        </div>

        {t.description && (
          <p style={{ fontSize: 13, color: '#475569', margin: '6px 0' }}>{t.description}</p>
        )}

        {t.review_note && t.status === 'rejected' && (
          <div className="alert-box error" style={{ fontSize: 12, padding: '6px 10px', margin: '6px 0' }}>
            Observación Admin: {t.review_note}
          </div>
        )}

        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, margin: '8px 0', fontSize: 12 }}>
          {(t.work_types || []).map((w) => (
            <span
              key={w.id}
              style={{
                background: `${w.color}22`,
                color: w.color,
                padding: '2px 8px',
                borderRadius: 6,
                fontWeight: 600,
              }}
            >
              <Wrench size={11} style={{ verticalAlign: 'middle', marginRight: 3 }} />
              {w.name}
            </span>
          ))}
          {(t.machines || []).map((m) => (
            <span
              key={m.id}
              style={{
                background: '#f1f5f9',
                color: '#334155',
                padding: '2px 8px',
                borderRadius: 6,
              }}
            >
              <Truck size={11} style={{ verticalAlign: 'middle', marginRight: 3 }} />
              {m.name}
            </span>
          ))}
        </div>

        <div style={{ fontSize: 12, color: '#475569', marginBottom: 8 }}>
          {t.execution_mode === 'linear' && (
            <>
              {t.planned_length_m > 0 && (
                <span>Planificado: {formatDistance(Number(t.planned_length_m))} • </span>
              )}
              <strong>
                Trabajado ({t.sessions_count || 0} jornadas):{' '}
                {formatDistance(Number(t.worked_length_m || 0))}
              </strong>
            </>
          )}
        </div>

        {/* Mapa colapsable de la tarea */}
        {(t.planned_geojson || t.worked_geojson) && (
          <div style={{ marginBottom: 8 }}>
            <button
              type="button"
              className="btn-outline"
              style={{ width: '100%', fontSize: 12, padding: '6px' }}
              onClick={() => setPreviewTaskId(isExpanded ? null : t.id)}
            >
              <MapPin size={14} /> {isExpanded ? 'Ocultar mapa del tramo' : 'Ver tramo en mapa'}
            </button>
            {isExpanded && (
              <>
                <div
                  ref={previewContainerRef}
                  style={{
                    width: '100%',
                    height: 220,
                    borderRadius: 8,
                    marginTop: 6,
                    overflow: 'hidden',
                    border: '1px solid #cbd5e1',
                  }}
                />
                {previewLocNeedsPerm && (
                  <button
                    type="button"
                    className="btn-outline"
                    style={{ width: '100%', fontSize: 12, padding: '6px', marginTop: 6 }}
                    onClick={handleRequestPreviewLocation}
                  >
                    <Navigation size={13} /> Ver mi ubicación
                  </button>
                )}
              </>
            )}
          </div>
        )}

        {isActionable && (
          <button
            type="button"
            className="btn-primary"
            style={{ width: '100%', justifyContent: 'center' }}
            onClick={() => startExecution(t)}
          >
            {t.execution_mode === 'linear' ? (
              <>
                <Navigation size={16} />{' '}
                {t.status === 'suspended' ? 'Reanudar Trabajo con GPS' : 'Ejecutar Trabajo con GPS'}
              </>
            ) : (
              <>
                <MapPin size={16} /> Registrar Punto y Fotos
              </>
            )}
          </button>
        )}
      </div>
    );
  };

  // ===========================================================================
  // RENDERIZADO: LISTA DE TAREAS DEL OPERARIO (FASE 11)
  // ===========================================================================
  return (
    <div className="tab-pane">
      {bannerMsg && (
        <div
          className="alert-box"
          style={
            bannerTone === 'error'
              ? { background: '#fee2e2', color: '#991b1b', border: '1px solid #fca5a5' }
              : bannerTone === 'warning'
                ? { background: '#fef3c7', color: '#92400e', border: '1px solid #fcd34d' }
                : { background: '#dcfce7', color: '#166534', border: '1px solid #86efac' }
          }
        >
          {bannerTone === 'error' ? <AlertTriangle size={18} /> : <CheckCircle2 size={18} />}
          <span style={{ flex: 1 }}>{bannerMsg}</span>
          <button
            type="button"
            onClick={() => setBannerMsg(null)}
            style={{ background: 'transparent', border: 'none', color: 'inherit', fontWeight: 700, fontSize: 16, cursor: 'pointer' }}
            aria-label="Cerrar aviso"
          >
            ×
          </button>
        </div>
      )}

      {outboxList.length > 0 && (
        <div className="alert-box warning">
          <WifiOff size={18} />
          <div style={{ flex: 1 }}>
            <strong>{outboxList.length} parte(s) pendiente(s) de envío</strong>
            <div style={{ fontSize: 12 }}>
              {isOnline ? 'Listo para sincronizar.' : 'Se enviarán al recuperar señal.'}
            </div>
            {outboxList.some((it) => it.last_error) && (
              <div style={{ fontSize: 12, color: '#991b1b', marginTop: 4 }}>
                {outboxList
                  .filter((it) => it.last_error)
                  .map((it) => (
                    <div key={it.session_id}>
                      • {it.title || 'Parte'}: {it.last_error}
                    </div>
                  ))}
              </div>
            )}
          </div>
          {isOnline && (
            <button
              type="button"
              className="btn-outline"
              onClick={syncPendingInterventions}
              disabled={syncingOutbox}
            >
              {syncingOutbox
                ? 'Enviando...'
                : outboxList.some((it) => it.status === 'error')
                  ? 'Reintentar'
                  : 'Enviar'}
            </button>
          )}
        </div>
      )}

      <div className="card">
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 10 }}>
          <div>
            <h2 style={{ margin: 0 }}>Lista de Tareas Viales</h2>
            <p className="muted-text" style={{ margin: 0, fontSize: 13 }}>
              Órdenes asignadas por el Municipio {isOnline ? '• En línea' : '• Modo Offline (Caché local)'}
            </p>
          </div>
          <button
            type="button"
            className="btn-outline"
            onClick={loadDataAndCache}
            disabled={loadingTasks}
          >
            <RefreshCw size={15} />
          </button>
        </div>

        <button
          type="button"
          className="btn-primary"
          style={{ width: '100%', justifyContent: 'center', marginBottom: 12 }}
          onClick={() => setShowSpontaneousModal(true)}
        >
          <Plus size={18} /> Registrar Trabajo Espontáneo (Sin orden previa)
        </button>

        {loadingTasks && tasks.length === 0 ? (
          <p className="muted-text">Cargando tus tareas asignadas...</p>
        ) : tasks.length === 0 ? (
          <p className="muted-text">
            No tenés órdenes asignadas pendientes en este momento. Podés iniciar un trabajo espontáneo con el botón de arriba.
          </p>
        ) : (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
            {activeTasks.length === 0 ? (
              <p className="muted-text" style={{ margin: 0 }}>
                No tenés órdenes pendientes ni aprobadas arriba.
              </p>
            ) : (
              activeTasks.map(renderTaskCard)
            )}

            {rejectedTasks.length > 0 && (
              <div
                style={{
                  marginTop: 8,
                  paddingTop: 12,
                  borderTop: '1px dashed #cbd5e1',
                  display: 'flex',
                  flexDirection: 'column',
                  gap: 10,
                }}
              >
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                  <strong style={{ fontSize: 13, color: '#991b1b' }}>
                    Rechazadas (revisar)
                  </strong>
                  <span
                    className="pill-badge"
                    style={{ background: '#fee2e2', color: '#991b1b', fontSize: 11 }}
                  >
                    {rejectedTasks.length}
                  </span>
                </div>
                {rejectedTasks.map(renderTaskCard)}
              </div>
            )}
          </div>
        )}
      </div>

      {/* Modal para Nueva Tarea Espontánea */}
      {showSpontaneousModal && (
        <div className="modal-backdrop">
          <div className="modal-card">
            <h2 style={{ marginTop: 0 }}>Nuevo Trabajo Espontáneo</h2>
            <p style={{ fontSize: 13, color: '#475569' }}>
              Para trabajos urgentes o imprevistos sin orden previa.
            </p>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 10, marginBottom: 14 }}>
              <input
                type="text"
                placeholder="Título / Lugar (ej. Limpieza cruce Escuela 12)"
                value={spontTitle}
                onChange={(e) => setSpontTitle(e.target.value)}
                style={{ padding: 10, borderRadius: 8, border: '1px solid #cbd5e1' }}
              />
              <div style={{ display: 'flex', gap: 8 }}>
                <button
                  type="button"
                  className={spontMode === 'linear' ? 'btn-primary' : 'btn-outline'}
                  style={{ flex: 1, fontSize: 12 }}
                  onClick={() => {
                    setSpontMode('linear');
                    setSpontWtId('');
                  }}
                >
                  <RouteIcon size={14} /> Lineal (GPS)
                </button>
                <button
                  type="button"
                  className={spontMode === 'punctual' ? 'btn-primary' : 'btn-outline'}
                  style={{ flex: 1, fontSize: 12 }}
                  onClick={() => {
                    setSpontMode('punctual');
                    setSpontWtId('');
                  }}
                >
                  <MapPin size={14} /> Puntual (Foto)
                </button>
              </div>
              <select
                value={spontWtId}
                onChange={(e) => setSpontWtId(e.target.value)}
                style={{ padding: 10, borderRadius: 8, border: '1px solid #cbd5e1' }}
              >
                <option value="">-- Tipo de trabajo --</option>
                {workTypes
                  .filter((w) => w.execution_mode === spontMode)
                  .map((w) => (
                    <option key={w.id} value={w.id}>
                      {w.name}
                    </option>
                  ))}
              </select>
              <select
                value={spontMachId}
                onChange={(e) => setSpontMachId(e.target.value)}
                style={{ padding: 10, borderRadius: 8, border: '1px solid #cbd5e1' }}
              >
                <option value="">-- Maquinaria utilizada (opcional) --</option>
                {machines.map((m) => (
                  <option key={m.id} value={m.id}>
                    {m.name} {m.code ? `(${m.code})` : ''}
                  </option>
                ))}
              </select>
            </div>
            <div className="modal-actions">
              <button
                type="button"
                className="btn-secondary"
                onClick={() => setShowSpontaneousModal(false)}
              >
                Cancelar
              </button>
              <button
                type="button"
                className="btn-primary"
                onClick={() => {
                  if (!spontTitle.trim()) {
                    alert('Ingresá un nombre o referencia del lugar.');
                    return;
                  }
                  setShowSpontaneousModal(false);
                  startExecution(null, {
                    title: spontTitle.trim(),
                    mode: spontMode,
                    wtId: spontWtId,
                    machId: spontMachId,
                  });
                }}
              >
                Comenzar ahora
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
