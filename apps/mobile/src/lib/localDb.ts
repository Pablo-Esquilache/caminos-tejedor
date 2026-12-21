import type {
  ClaimCategory,
  InterventionSummary,
  MachineItem,
  OperatorItem,
  RawGpsPoint,
  WorkExecutionMode,
  WorkTypeItem,
} from '@shared';

const DB_NAME = 'caminos_tejedor_local_db';
const DB_VERSION = 3;

export interface ActiveRecordingSession {
  id: string; // 'current:<userId>'
  owner_user_id?: string;
  tripUuid: string;
  status: 'recording' | 'paused' | 'confirming';
  startedAt: string; // ISO
  lastResumedAt: number | null; // epoch ms when last resumed
  accumulatedDurationMs: number; // duration accumulated before current active segment
  distanceMeters: number;
  points: RawGpsPoint[];
  discardedPointsCount: number;
  nativeSeq?: number; // último seq leído del diario nativo Android (GpsJournal)
}

export interface PendingTripOutboxItem {
  id: string; // UUID generated on device
  owner_user_id?: string;
  original_name: string;
  started_at: string;
  ended_at: string;
  distance_m: number;
  duration_s: number;
  raw_points: RawGpsPoint[];
  status: 'pending_sync' | 'syncing' | 'error';
  attempts: number;
  last_error: string | null;
  created_at: string;
}

export interface PendingClaimOutboxItem {
  id: string; // UUID generated on device
  owner_user_id?: string;
  title: string;
  description: string;
  category_id: string;
  category_name: string;
  lat: number;
  lon: number;
  photo_blob: Blob | null;
  thumb_blob: Blob | null;
  thumb_data_url: string | null;
  uploaded_storage_path: string | null;
  uploaded_thumb_path: string | null;
  status: 'pending_sync' | 'syncing' | 'error';
  attempts: number;
  last_error: string | null;
  created_at: string;
  is_public_alert?: boolean;
  segment_points?: Array<{ lat: number; lon: number }> | null;
}

export interface PendingInterventionOutboxItem {
  session_id: string;
  owner_user_id?: string;
  intervention_id: string | null;
  action: 'suspend' | 'submit';
  execution_mode: WorkExecutionMode;
  title: string | null;
  description: string | null;
  started_at: string;
  ended_at: string;
  raw_points: RawGpsPoint[];
  raw_distance_m: number;
  duration_s: number;
  punctual_lat: number | null;
  punctual_lon: number | null;
  work_type_ids: string[] | null;
  machine_ids: string[] | null;
  participant_operator_ids: string[] | null;
  linked_claim_id: string | null;
  photo_blobs: Array<{ photoBlob: Blob; thumbBlob: Blob }>;
  notes: string | null;
  status: 'pending_sync' | 'syncing' | 'error';
  last_error: string | null;
  created_at: string;
}

export interface StaffCatalogsCache {
  id: string;
  owner_user_id?: string;
  work_types: WorkTypeItem[];
  machines: MachineItem[];
  operators: OperatorItem[];
}

export function belongsToUser(
  item: { owner_user_id?: string } | null | undefined,
  userId?: string
): boolean {
  return Boolean(item && userId && item.owner_user_id === userId);
}

export function activeSessionKey(userId: string): string {
  return `current:${userId}`;
}

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains('active_session')) {
        db.createObjectStore('active_session', { keyPath: 'id' });
      }
      if (!db.objectStoreNames.contains('outbox_trips')) {
        db.createObjectStore('outbox_trips', { keyPath: 'id' });
      }
      if (!db.objectStoreNames.contains('outbox_claims')) {
        db.createObjectStore('outbox_claims', { keyPath: 'id' });
      }
      if (!db.objectStoreNames.contains('cached_categories')) {
        db.createObjectStore('cached_categories', { keyPath: 'id' });
      }
      if (!db.objectStoreNames.contains('cached_operator_tasks')) {
        db.createObjectStore('cached_operator_tasks', { keyPath: 'id' });
      }
      if (!db.objectStoreNames.contains('cached_staff_catalogs')) {
        db.createObjectStore('cached_staff_catalogs', { keyPath: 'id' });
      }
      if (!db.objectStoreNames.contains('outbox_interventions')) {
        db.createObjectStore('outbox_interventions', { keyPath: 'session_id' });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

/**
 * Guarda inmediatamente el estado y puntos de la grabación activa en el dispositivo.
 * Si la app se cierra a mitad del camino, al reabrir recupera todos los puntos.
 */
export async function saveActiveRecordingSession(
  session: ActiveRecordingSession
): Promise<void> {
  const db = await openDb();
  const normalized: ActiveRecordingSession = session.owner_user_id
    ? { ...session, id: activeSessionKey(session.owner_user_id) }
    : session;
  return new Promise((resolve, reject) => {
    const tx = db.transaction('active_session', 'readwrite');
    tx.objectStore('active_session').put(normalized);
    tx.oncomplete = () => {
      db.close();
      resolve();
    };
    tx.onerror = () => {
      db.close();
      reject(tx.error);
    };
  });
}

export async function getActiveRecordingSession(
  ownerUserId?: string
): Promise<ActiveRecordingSession | null> {
  if (!ownerUserId) return null;
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction('active_session', 'readonly');
    const req = tx.objectStore('active_session').get(activeSessionKey(ownerUserId));
    req.onsuccess = () => {
      db.close();
      const found = (req.result as ActiveRecordingSession) || null;
      resolve(belongsToUser(found, ownerUserId) ? found : null);
    };
    req.onerror = () => {
      db.close();
      reject(req.error);
    };
  });
}

export async function clearActiveRecordingSession(ownerUserId?: string): Promise<void> {
  const db = await openDb();
  const key = ownerUserId ? activeSessionKey(ownerUserId) : 'current';
  return new Promise((resolve, reject) => {
    const tx = db.transaction('active_session', 'readwrite');
    tx.objectStore('active_session').delete(key);
    tx.oncomplete = () => {
      db.close();
      resolve();
    };
    tx.onerror = () => {
      db.close();
      reject(tx.error);
    };
  });
}

/**
 * Cola local de recorridos pendientes de sincronización (cuando no hay señal en el campo)
 */
export async function saveTripToOutbox(item: PendingTripOutboxItem): Promise<void> {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction('outbox_trips', 'readwrite');
    tx.objectStore('outbox_trips').put(item);
    tx.oncomplete = () => {
      db.close();
      resolve();
    };
    tx.onerror = () => {
      db.close();
      reject(tx.error);
    };
  });
}

export async function listOutboxTrips(
  ownerUserId?: string
): Promise<PendingTripOutboxItem[]> {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction('outbox_trips', 'readonly');
    const req = tx.objectStore('outbox_trips').getAll();
    req.onsuccess = () => {
      db.close();
      const all = (req.result as PendingTripOutboxItem[]) || [];
      const items =
        ownerUserId !== undefined ? all.filter((item) => belongsToUser(item, ownerUserId)) : all;
      items.sort((a, b) => b.created_at.localeCompare(a.created_at));
      resolve(items);
    };
    req.onerror = () => {
      db.close();
      reject(tx.error);
    };
  });
}

export async function removeTripFromOutbox(id: string): Promise<void> {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction('outbox_trips', 'readwrite');
    tx.objectStore('outbox_trips').delete(id);
    tx.oncomplete = () => {
      db.close();
      resolve();
    };
    tx.onerror = () => {
      db.close();
      reject(tx.error);
    };
  });
}

/**
 * Cola local de reclamos pendientes de sincronización (incluye foto y miniatura comprimidas en el celular)
 */
export async function saveClaimToOutbox(item: PendingClaimOutboxItem): Promise<void> {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction('outbox_claims', 'readwrite');
    tx.objectStore('outbox_claims').put(item);
    tx.oncomplete = () => {
      db.close();
      resolve();
    };
    tx.onerror = () => {
      db.close();
      reject(tx.error);
    };
  });
}

export async function listOutboxClaims(
  ownerUserId?: string
): Promise<PendingClaimOutboxItem[]> {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction('outbox_claims', 'readonly');
    const req = tx.objectStore('outbox_claims').getAll();
    req.onsuccess = () => {
      db.close();
      const all = (req.result as PendingClaimOutboxItem[]) || [];
      const items =
        ownerUserId !== undefined ? all.filter((item) => belongsToUser(item, ownerUserId)) : all;
      items.sort((a, b) => b.created_at.localeCompare(a.created_at));
      resolve(items);
    };
    req.onerror = () => {
      db.close();
      reject(req.error);
    };
  });
}

export async function removeClaimFromOutbox(id: string): Promise<void> {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction('outbox_claims', 'readwrite');
    tx.objectStore('outbox_claims').delete(id);
    tx.oncomplete = () => {
      db.close();
      resolve();
    };
    tx.onerror = () => {
      db.close();
      reject(tx.error);
    };
  });
}

/**
 * Caché local de categorías de reclamos activas para poder crear reclamos sin señal
 */
export async function saveCachedCategories(categories: ClaimCategory[]): Promise<void> {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction('cached_categories', 'readwrite');
    const store = tx.objectStore('cached_categories');
    store.clear();
    for (const cat of categories) {
      store.put(cat);
    }
    tx.oncomplete = () => {
      db.close();
      resolve();
    };
    tx.onerror = () => {
      db.close();
      reject(tx.error);
    };
  });
}

export async function getCachedCategories(): Promise<ClaimCategory[]> {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction('cached_categories', 'readonly');
    const req = tx.objectStore('cached_categories').getAll();
    req.onsuccess = () => {
      db.close();
      const items = (req.result as ClaimCategory[]) || [];
      items.sort((a, b) => a.sort_order - b.sort_order);
      resolve(items);
    };
    req.onerror = () => {
      db.close();
      reject(req.error);
    };
  });
}


/**
 * Caché offline de tareas asignadas y catálogos para el Operario Vial (Fase 11)
 */
export async function saveCachedOperatorTasks(
  tasks: InterventionSummary[],
  ownerUserId?: string
): Promise<void> {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction('cached_operator_tasks', 'readwrite');
    const store = tx.objectStore('cached_operator_tasks');
    store.clear();
    for (const t of tasks) {
      store.put(ownerUserId ? { ...t, owner_user_id: ownerUserId } : t);
    }
    tx.oncomplete = () => {
      db.close();
      resolve();
    };
    tx.onerror = () => {
      db.close();
      reject(tx.error);
    };
  });
}

export async function getCachedOperatorTasks(
  ownerUserId?: string
): Promise<InterventionSummary[]> {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction('cached_operator_tasks', 'readonly');
    const req = tx.objectStore('cached_operator_tasks').getAll();
    req.onsuccess = () => {
      db.close();
      const rows = (req.result as Array<InterventionSummary & { owner_user_id?: string }>) || [];
      const filtered =
        ownerUserId !== undefined ? rows.filter((t) => belongsToUser(t, ownerUserId)) : rows;
      resolve(filtered);
    };
    req.onerror = () => {
      db.close();
      reject(req.error);
    };
  });
}

export async function saveCachedStaffCatalogs(
  catalogs: Omit<StaffCatalogsCache, 'id' | 'owner_user_id'>,
  ownerUserId?: string
): Promise<void> {
  const db = await openDb();
  const id = ownerUserId ? `catalogs:${ownerUserId}` : 'current';
  return new Promise((resolve, reject) => {
    const tx = db.transaction('cached_staff_catalogs', 'readwrite');
    tx.objectStore('cached_staff_catalogs').put({ id, owner_user_id: ownerUserId, ...catalogs });
    tx.oncomplete = () => {
      db.close();
      resolve();
    };
    tx.onerror = () => {
      db.close();
      reject(tx.error);
    };
  });
}

export async function getCachedStaffCatalogs(
  ownerUserId?: string
): Promise<StaffCatalogsCache | null> {
  const db = await openDb();
  const id = ownerUserId ? `catalogs:${ownerUserId}` : 'current';
  return new Promise((resolve, reject) => {
    const tx = db.transaction('cached_staff_catalogs', 'readonly');
    const req = tx.objectStore('cached_staff_catalogs').get(id);
    req.onsuccess = () => {
      db.close();
      const found = (req.result as StaffCatalogsCache) || null;
      if (ownerUserId !== undefined && !belongsToUser(found, ownerUserId)) {
        resolve(null);
        return;
      }
      resolve(found);
    };
    req.onerror = () => {
      db.close();
      reject(req.error);
    };
  });
}

/**
 * Cola offline de sesiones y trabajos viales pendientes de sincronización (Fase 13)
 */
export async function saveInterventionToOutbox(
  item: PendingInterventionOutboxItem
): Promise<void> {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction('outbox_interventions', 'readwrite');
    tx.objectStore('outbox_interventions').put(item);
    tx.oncomplete = () => {
      db.close();
      resolve();
    };
    tx.onerror = () => {
      db.close();
      reject(tx.error);
    };
  });
}

export async function listOutboxInterventions(
  ownerUserId?: string
): Promise<PendingInterventionOutboxItem[]> {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction('outbox_interventions', 'readonly');
    const req = tx.objectStore('outbox_interventions').getAll();
    req.onsuccess = () => {
      db.close();
      const all = (req.result as PendingInterventionOutboxItem[]) || [];
      const items =
        ownerUserId !== undefined ? all.filter((item) => belongsToUser(item, ownerUserId)) : all;
      items.sort((a, b) => b.created_at.localeCompare(a.created_at));
      resolve(items);
    };
    req.onerror = () => {
      db.close();
      reject(req.error);
    };
  });
}

export async function removeInterventionFromOutbox(sessionId: string): Promise<void> {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction('outbox_interventions', 'readwrite');
    tx.objectStore('outbox_interventions').delete(sessionId);
    tx.oncomplete = () => {
      db.close();
      resolve();
    };
    tx.onerror = () => {
      db.close();
      reject(tx.error);
    };
  });
}
