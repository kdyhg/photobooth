const DB_NAME = 'school-photobooth';
let connection;
function open() {
  if (!connection) connection = new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, 2);
    request.onupgradeneeded = () => {
      if(!request.result.objectStoreNames.contains('settings'))request.result.createObjectStore('settings');
      if(!request.result.objectStoreNames.contains('frames'))request.result.createObjectStore('frames',{keyPath:'id'});
    };
    request.onsuccess = () => {request.result.onversionchange=()=>{request.result.close();connection=null;};resolve(request.result);};
    request.onerror = () => reject(request.error);
  });
  return connection;
}
export async function readSettings() {
  const db = await open();
  const settings = await new Promise((resolve, reject) => {
    const request = db.transaction('settings').objectStore('settings').get('booth');
    request.onsuccess = () => resolve(request.result || {});
    request.onerror = () => reject(request.error);
  });
  // Convert v1 data URLs once, then atomically remove them from the booth record.
  if(settings.customFrames?.some(frame=>frame.data?.startsWith('data:'))) {
    const frames=settings.customFrames.map(frame=>({...frame,blob:frame.data?.startsWith('data:')?dataBlob(frame.data):undefined}));
    const tx=db.transaction(['settings','frames'],'readwrite');
    frames.forEach(({data,blob,...meta})=>{if(blob)tx.objectStore('frames').put({...meta,showCaption:meta.showCaption!==false,blob});});
    settings.customFrames=frames.map(({data,blob,...meta})=>meta);
    tx.objectStore('settings').put(settings,'booth');await complete(tx);
  }
  return settings;
}
const complete = tx=>new Promise((resolve,reject)=>{tx.oncomplete=resolve;tx.onerror=()=>reject(tx.error||new Error('기기 저장 작업에 실패했어요.'));tx.onabort=()=>reject(tx.error||new Error('기기 저장 작업이 중단됐어요.'));});
function dataBlob(data){const [header,body]=data.split(',');const decoded=atob(body);return new Blob([Uint8Array.from(decoded,char=>char.charCodeAt(0))],{type:header.match(/^data:([^;]+)/)?.[1]||'image/png'});}
const frameUrls=new Map(),frameJobs=new Map();let frameGeneration=0;
export function releaseFrameUrls(){frameGeneration++;frameUrls.forEach(url=>URL.revokeObjectURL(url));frameUrls.clear();frameJobs.clear();}
export async function readFrames(){
  const db=await open();const records=await new Promise((resolve,reject)=>{const req=db.transaction('frames').objectStore('frames').getAll();req.onsuccess=()=>resolve(req.result);req.onerror=()=>reject(req.error);});
  releaseFrameUrls();
  return records.map(({blob,...meta})=>meta);
}
export async function frameSource(id){
  if(frameUrls.has(id))return frameUrls.get(id);if(frameJobs.has(id))return frameJobs.get(id);
  const generation=frameGeneration;
  const pending=(async()=>{const db=await open();const record=await new Promise((resolve,reject)=>{const req=db.transaction('frames').objectStore('frames').get(id);req.onsuccess=()=>resolve(req.result);req.onerror=()=>reject(req.error);});
    if(!record?.blob||generation!==frameGeneration)throw new Error('프레임을 다시 선택해 주세요.');const url=URL.createObjectURL(record.blob);frameUrls.set(id,url);return url;
  })().finally(()=>{if(frameJobs.get(id)===pending)frameJobs.delete(id);});frameJobs.set(id,pending);return pending;
}
export async function writeFrames(frames){
  const db=await open();
  const saved=await new Promise((resolve,reject)=>{const req=db.transaction('frames').objectStore('frames').getAll();req.onsuccess=()=>resolve(new Map(req.result.map(frame=>[frame.id,frame.blob])));req.onerror=()=>reject(req.error);});
  const records=frames.map(({data,blob,...meta})=>({...meta,showCaption:meta.showCaption!==false,blob:blob||saved.get(meta.id)||(data?.startsWith('data:')?dataBlob(data):null)}));
  if(records.some(record=>!(record.blob instanceof Blob)))throw new Error('프레임 파일을 다시 등록해 주세요.');
  const tx=db.transaction('frames','readwrite'),store=tx.objectStore('frames');store.clear();records.forEach(record=>store.put(record));await complete(tx);
}
window.addEventListener('pagehide',releaseFrameUrls);
export async function writeSettings(settings) {
  const db = await open();
  return new Promise((resolve, reject) => {
    const tx = db.transaction('settings', 'readwrite');
    tx.objectStore('settings').put({...settings,customFrames:(settings.customFrames||[]).map(({data,blob,...meta})=>meta)}, 'booth');
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error || new Error('저장 공간이 부족해요.'));
  });
}
