const DB_NAME = 'school-photobooth';
export const DB_VERSION = 3;
let connection;

export function openBoothDb() {
  if (!connection) {
    connection = new Promise((resolve, reject) => {
      const request = indexedDB.open(DB_NAME, DB_VERSION);
      request.onupgradeneeded = () => {
        const db = request.result;
        if (!db.objectStoreNames.contains('settings')) db.createObjectStore('settings');
        if (!db.objectStoreNames.contains('frames')) db.createObjectStore('frames', { keyPath: 'id' });
        if (!db.objectStoreNames.contains('uploadQueue')) db.createObjectStore('uploadQueue', { keyPath: 'uploadId' });
        if (!db.objectStoreNames.contains('recoveryLog')) db.createObjectStore('recoveryLog', { keyPath: 'uploadId' });
      };
      request.onblocked = () => {
        connection = null;
        reject(Object.assign(new Error('다른 탭이 기기 저장소를 사용 중이에요. 다른 부스 탭을 닫고 다시 시도해 주세요.'), { code: 'IDB_BLOCKED' }));
      };
      request.onsuccess = () => {
        const db = request.result;
        db.onversionchange = () => {
          db.close();
          connection = null;
        };
        db.onclose = () => {
          connection = null;
        };
        resolve(db);
      };
      request.onerror = () => {
        connection = null;
        reject(request.error || new Error('기기 저장소를 열지 못했어요.'));
      };
    });
  }
  return connection;
}

export const completeTransaction = tx => new Promise((resolve, reject) => {
  tx.oncomplete = () => resolve();
  tx.onerror = () => reject(tx.error || new Error('기기 저장 작업에 실패했어요.'));
  tx.onabort = () => reject(tx.error || new Error('기기 저장 작업이 중단됐어요.'));
});

export async function readSettings() {
  const db = await openBoothDb();
  const settings = await new Promise((resolve, reject) => {
    const request = db.transaction('settings').objectStore('settings').get('booth');
    request.onsuccess = () => resolve(request.result || {});
    request.onerror = () => reject(request.error);
  });
  // Convert v1 data URLs once, then atomically remove them from the booth record.
  if (settings.customFrames?.some(frame => frame.data?.startsWith('data:'))) {
    const frames = settings.customFrames.map(frame => ({ ...frame, blob: frame.data?.startsWith('data:') ? dataBlob(frame.data) : undefined }));
    const tx = db.transaction(['settings', 'frames'], 'readwrite');
    frames.forEach(({ data, blob, ...meta }) => { if (blob) tx.objectStore('frames').put({ ...meta, showCaption: meta.showCaption !== false, blob }); });
    settings.customFrames = frames.map(({ data, blob, ...meta }) => meta);
    tx.objectStore('settings').put(settings, 'booth');
    await completeTransaction(tx);
  }
  return settings;
}

function dataBlob(data) {
  const [header, body] = data.split(',');
  const decoded = atob(body);
  return new Blob([Uint8Array.from(decoded, char => char.charCodeAt(0))], { type: header.match(/^data:([^;]+)/)?.[1] || 'image/png' });
}

const frameUrls = new Map(), frameJobs = new Map();
let frameGeneration = 0;

export function releaseFrameUrls() {
  frameGeneration++;
  frameUrls.forEach(url => URL.revokeObjectURL(url));
  frameUrls.clear();
  frameJobs.clear();
}

export async function readFrames() {
  const db = await openBoothDb();
  const records = await new Promise((resolve, reject) => {
    const req = db.transaction('frames').objectStore('frames').getAll();
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  releaseFrameUrls();
  return records.map(({ blob, ...meta }) => meta);
}

export async function frameSource(id) {
  if (frameUrls.has(id)) return frameUrls.get(id);
  if (frameJobs.has(id)) return frameJobs.get(id);
  const generation = frameGeneration;
  const pending = (async () => {
    const db = await openBoothDb();
    const record = await new Promise((resolve, reject) => {
      const req = db.transaction('frames').objectStore('frames').get(id);
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    if (!record?.blob || generation !== frameGeneration) throw new Error('프레임을 다시 선택해 주세요.');
    const url = URL.createObjectURL(record.blob);
    frameUrls.set(id, url);
    return url;
  })().finally(() => { if (frameJobs.get(id) === pending) frameJobs.delete(id); });
  frameJobs.set(id, pending);
  return pending;
}

export async function writeFrames(frames) {
  const db = await openBoothDb();
  const saved = await new Promise((resolve, reject) => {
    const req = db.transaction('frames').objectStore('frames').getAll();
    req.onsuccess = () => resolve(new Map(req.result.map(frame => [frame.id, frame.blob])));
    req.onerror = () => reject(req.error);
  });
  const records = frames.map(({ data, blob, ...meta }) => ({ ...meta, showCaption: meta.showCaption !== false, blob: blob || saved.get(meta.id) || (data?.startsWith('data:') ? dataBlob(data) : null) }));
  if (records.some(record => !(record.blob instanceof Blob))) throw new Error('프레임 파일을 다시 등록해 주세요.');
  const tx = db.transaction('frames', 'readwrite'), store = tx.objectStore('frames');
  store.clear();
  records.forEach(record => store.put(record));
  await completeTransaction(tx);
}

window.addEventListener('pagehide', releaseFrameUrls);

export async function writeSettings(settings) {
  const db = await openBoothDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction('settings', 'readwrite');
    tx.objectStore('settings').put({ ...settings, customFrames: (settings.customFrames || []).map(({ data, blob, ...meta }) => meta) }, 'booth');
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error || new Error('저장 공간이 부족해요.'));
  });
}
