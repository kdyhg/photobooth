import { randomBytes } from 'node:crypto';

// Optional server-only integration. Never sends credentials or backup URLs to clients.
export function createDriveBackup({ env = process.env, fetch: request = globalThis.fetch, now = Date.now } = {}) {
  const {GOOGLE_CLIENT_ID:clientId,GOOGLE_CLIENT_SECRET:clientSecret,GOOGLE_REFRESH_TOKEN:refreshToken,GOOGLE_DRIVE_FOLDER_ID:root} = env;
  if (![clientId,clientSecret,refreshToken,root].every(value=>typeof value==='string'&&value.trim())) return {enabled:false,backup:async()=>{}};
  let token, expires=0, tokenJob;
  const folders=new Map(), jobs=new Map();
  async function accessToken(){
    if(token && now()<expires-60000)return token;
    if(!tokenJob)tokenJob=(async()=>{
      const response=await request('https://oauth2.googleapis.com/token',{method:'POST',headers:{'Content-Type':'application/x-www-form-urlencoded'},body:new URLSearchParams({client_id:clientId,client_secret:clientSecret,refresh_token:refreshToken,grant_type:'refresh_token'}),signal:AbortSignal.timeout(15000)});
      if(!response.ok)throw new Error(`Drive token HTTP ${response.status}`);
      const data=await response.json();if(!data.access_token)throw new Error('Drive token missing');
      token=data.access_token;expires=now()+Number(data.expires_in||3600)*1000;return token;
    })().finally(()=>tokenJob=null);
    return tokenJob;
  }
  async function api(url,options={},retry=true){
    const response=await request(url,{...options,headers:{...options.headers,Authorization:`Bearer ${await accessToken()}`},signal:AbortSignal.timeout(20000)});
    if(response.status===401&&retry){token=null;return api(url,options,false);}
    if(!response.ok)throw new Error(`Drive API HTTP ${response.status}`);
    return response.json();
  }
  const quote=value=>String(value).replace(/\\/g,'\\\\').replace(/'/g,"\\'");
  async function folder(day){
    if(!folders.has(day)){
      const job=(async()=>{
        const query=`'${quote(root)}' in parents and name = '${day}' and mimeType = 'application/vnd.google-apps.folder' and trashed = false`;
        const found=await api(`https://www.googleapis.com/drive/v3/files?${new URLSearchParams({q:query,fields:'files(id)',pageSize:'100'})}`);
        if(found.files?.length)return found.files[0].id;
        const created=await api('https://www.googleapis.com/drive/v3/files?fields=id',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({name:day,mimeType:'application/vnd.google-apps.folder',parents:[root]})});return created.id;
      })();folders.set(day,job);job.catch(()=>{if(folders.get(day)===job)folders.delete(day);});
      // Cache only recent date folders in long-running local servers.
      if(folders.size>32)folders.delete(folders.keys().next().value);
    }return folders.get(day);
  }
  async function backup({id,bytes,type,createdAt,kind}){
    const key=`${id}:${kind}`;if(jobs.has(key))return jobs.get(key);
    const job=(async()=>{
      const parts=new Intl.DateTimeFormat('en-CA',{timeZone:'Asia/Seoul',year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',hourCycle:'h23'}).formatToParts(new Date(createdAt));
      const p=type=>parts.find(part=>part.type===type).value,day=`${p('year')}-${p('month')}-${p('day')}`,parent=await folder(day);
      const name=`${day.replaceAll('-','')}-${p('hour')}${p('minute')}-${id.slice(0,6)}-${kind==='photo'?'photo.png':`timelapse.${type==='video/mp4'?'mp4':'webm'}`}`;
      // appProperties also avoids a duplicate after an uncertain network response.
      const q=`'${quote(parent)}' in parents and appProperties has { key='boothKey' and value='${quote(key)}' } and trashed = false`;
      const found=await api(`https://www.googleapis.com/drive/v3/files?${new URLSearchParams({q,fields:'files(id)',pageSize:'1'})}`);if(found.files?.length)return;
      const boundary=`photobooth-${randomBytes(12).toString('hex')}`;
      const metadata={name,parents:[parent],appProperties:{boothKey:key}};
      const body=Buffer.concat([Buffer.from(`--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify(metadata)}\r\n--${boundary}\r\nContent-Type: ${type}\r\n\r\n`),Buffer.from(bytes),Buffer.from(`\r\n--${boundary}--\r\n`)]);
      await api('https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id',{method:'POST',headers:{'Content-Type':`multipart/related; boundary=${boundary}`},body});
    })().catch(error=>{console.error('Drive backup failed:',error.message);}).finally(()=>jobs.delete(key));
    jobs.set(key,job);return job;
  }
  return {enabled:true,backup};
}
