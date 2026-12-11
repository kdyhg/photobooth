// Local-only PD460 spooler. Framing and pacing match the successful Bluefy test.
const UUID = x => '9877e0'+x+'-a4d5-4860-a50b-ac10d83b6967';
const wait = ms => new Promise(r => setTimeout(r,ms));
const DAY = 86400000, MAX_JOBS = 40, MAX_BYTES = 60*1024*1024;
const FAULT = {1:'리본 소진 가능',2:'용지 부족 가능',3:'용지 걸림 가능',4:'모드 위치 오류 가능',5:'카트리지 없음 가능',6:'전원 오류 가능',9:'용지 경로 오류 가능',10:'온도 대기 가능'};
const LABEL = {pending:'대기',printing:'인쇄 중',done:'완료',failed:'실패 (미전송)',uncertain:'출력 확인 필요',cancelled:'취소'};
function put24(b,p,n){if(!Number.isInteger(n)||n<0||n>0xffffff)throw Error('Invalid 24-bit value');b[p]=n>>>16;b[p+1]=(n>>>8)&255;b[p+2]=n&255;}
export function header(n){const h=new Uint8Array([0,0,0,0,0,0,1,0,0,0]);put24(h,0,n);return h;}
export function packet(bytes,offset){const s=bytes.subarray(offset,offset+200),p=new Uint8Array(s.length+5);put24(p,0,offset);p[3]=s.length>>>8;p[4]=s.length&255;p.set(s,5);return p;}
export function decodeStatus(a){if(a.length!==17||a[0]!==6)throw Error('PD460 상태 형식 불일치');return {busy:a[1]!==0,phase:a[2],fault:a[3],raw:a};}
export function completed(initial,current,busySeen){return current[1]===0&&current[2]===7&&current[3]===0&&(busySeen||current[10]!==initial[10]||current[11]!==initial[11]);}
function faultMessage(s){return '프린터 오류 '+s.fault+' · '+(FAULT[s.fault]||'기기 확인 필요')+' (코드 해석은 추정)';}
function jpegValid(b){return b.length>4&&b.length<=0xffffff&&b[0]===255&&b[1]===216&&b[b.length-2]===255&&b[b.length-1]===217;}
export function placement(layout,w,h){
  const portrait=layout==='postcard'?{w:h,h:w}:{w,h};
  const copies=layout==='strip'?2:1, scale=Math.min(1240/(portrait.w*copies),1864/portrait.h);
  return {copies,rotated:layout==='postcard',w:portrait.w*scale,h:portrait.h*scale,x:(1240-portrait.w*scale*copies)/2,y:(1864-portrait.h*scale)/2};
}
async function makeJpeg(blob,layout){
  const url=URL.createObjectURL(blob), img=new Image();
  const canvas=document.createElement('canvas');canvas.width=1240;canvas.height=1864;
  try{
    await new Promise((resolve,reject)=>{img.onload=resolve;img.onerror=()=>reject(Error('완성 사진을 읽을 수 없어요.'));img.src=url;});
    const p=placement(layout,img.naturalWidth,img.naturalHeight),ctx=canvas.getContext('2d');
    ctx.fillStyle='#fff';ctx.fillRect(0,0,1240,1864);
    if(p.rotated){ctx.save();ctx.translate(p.x+p.w,p.y);ctx.rotate(Math.PI/2);ctx.drawImage(img,0,0,p.h,p.w);ctx.restore();}
    else for(let i=0;i<p.copies;i++)ctx.drawImage(img,p.x+i*p.w,p.y,p.w,p.h);
    return await new Promise((resolve,reject)=>canvas.toBlob(b=>b?resolve(b):reject(Error('JPEG 변환 실패')),'image/jpeg',0.92));
  }finally{URL.revokeObjectURL(url);canvas.width=canvas.height=0;}
}
// Separate IndexedDB: upload queue and participant QR data are untouched.
function createStore(){
  let opening;
  function open(){return opening ||= new Promise((resolve,reject)=>{
    const req=indexedDB.open('four-shots-kodak-spool-v1',1);
    req.onupgradeneeded=()=>req.result.createObjectStore('jobs',{keyPath:'id'});
    req.onsuccess=()=>resolve(req.result);req.onerror=()=>{opening=null;reject(req.error);};
    req.onblocked=()=>{opening=null;reject(Error('인쇄 저장소가 다른 탭에서 사용 중이에요.'));};
  });}
  async function tx(mode,fn){const db=await open();return new Promise((resolve,reject)=>{
    const t=db.transaction('jobs',mode),s=t.objectStore('jobs');let result,err;
    t.oncomplete=()=>resolve(result);t.onerror=()=>reject(err||t.error);t.onabort=()=>reject(err||t.error||Error('저장 실패'));
    const get=s.getAll();get.onsuccess=()=>{try{result=fn(s,get.result);}catch(e){err=e;t.abort();}};
  });}
  return {
    list:()=>tx('readonly',(_,rows)=>rows.sort((a,b)=>a.createdAt-b.createdAt)),
    add:job=>tx('readwrite',(s,rows)=>{
      if(rows.some(r=>r.id===job.id))return false;
      const keep=rows.filter(r=>r.state==='printing'||Date.now()-r.createdAt<DAY);
      for(const r of rows)if(!keep.includes(r))s.delete(r.id);
      if(keep.filter(r=>r.jpeg).length>=MAX_JOBS||keep.reduce((n,r)=>n+(r.jpeg?.size||0),0)+job.jpeg.size>MAX_BYTES)throw Error('인쇄 저장 한도 도달 · 완료 항목을 정리해 주세요.');
      s.add(job);return true;
    }),
    change:(id,allowed,patch)=>tx('readwrite',(s,rows)=>{const r=rows.find(v=>v.id===id);if(!r||!allowed.includes(r.state))return false;s.put({...r,...patch,updatedAt:Date.now()});return true;}),
    claim:(auto)=>tx('readwrite',(s,rows)=>{
      if(rows.some(r=>r.state==='printing'||r.state==='uncertain'))return null;
      const r=rows.filter(r=>r.state==='pending'&&(auto||r.manual)&&Date.now()-r.createdAt<DAY).sort((a,b)=>a.createdAt-b.createdAt)[0];
      if(!r)return null;const next={...r,state:'printing',updatedAt:Date.now(),attempts:(r.attempts||0)+1};s.put(next);return next;
    }),
    recover:()=>tx('readwrite',(s,rows)=>{for(const r of rows){
      if(r.state==='printing')s.put({...r,state:'uncertain',message:'앱이 중단되어 실제 출력 여부 확인 필요'});
      else if(Date.now()-r.createdAt>=DAY)s.delete(r.id);
    }}),
    prune:()=>tx('readwrite',(s,rows)=>{for(const r of rows)if(r.state!=='printing'&&Date.now()-r.createdAt>=DAY)s.delete(r.id);}),
    clearFinished:()=>tx('readwrite',(s,rows)=>{for(const r of rows)if(['done','cancelled'].includes(r.state))s.put({...r,jpeg:null});}),
  };
}
export function createKodakPrinter({onChange=()=>{},onError=()=>{},store=createStore(),encode=makeJpeg,delay=wait,browser=globalThis.navigator,prefs}={}){
 let auto=false,device,writer,reader,working=false,connecting=false,checking=false,paused=false,active=null,progress=0,notice='',rows=[],ready=false,init,leaseRelease=null,leasePending=false,renderVersion=0;
  const supported=()=>Boolean(browser?.bluetooth?.requestDevice);
  try{auto=(prefs??globalThis.localStorage)?.getItem('four-shots-kodak-auto')==='true';}catch{}
  const connected=()=>Boolean(device?.gatt?.connected&&writer&&reader);
  const snapshot=()=>({auto,connected:connected(),supported:supported(),working,connecting,paused,ready,active,progress,notice,rows});
  function emit(){try{onChange(snapshot());}catch{}}
  async function refresh(){const token=++renderVersion;const next=await store.list();if(token===renderVersion){rows=next;emit();}return next;}
  function error(e){notice=e?.message||String(e);emit();try{onError(notice);}catch{}}
  async function acquireLease(){
    if(leaseRelease)return;
    if(!browser.locks?.request)return; // Bluefy builds without Web Locks: use only one booth tab.
    if(leasePending)throw Error('프린터 연결 중이에요.');
    leasePending=true;
    try{await new Promise((resolve,reject)=>{
      browser.locks.request('four-shots-kodak-printer',{ifAvailable:true},lock=>{
        if(!lock){reject(Error('다른 부스 탭이 프린터를 사용 중이에요.'));return;}
        return new Promise(done=>{leaseRelease=done;resolve();});
      }).catch(reject);
    });}finally{leasePending=false;}
  }
  function releaseLease(){if(leaseRelease){leaseRelease();leaseRelease=null;}}
  function initialize(){return init ||= (async()=>{try{await store.prune();await refresh();ready=true;emit();}catch(e){error(e);}})();}
  async function status(){
    if(!connected())throw Error('블루투스 연결 끊김');
    const d=await reader.readValue(),a=new Uint8Array(d.buffer,d.byteOffset,d.byteLength);
    return decodeStatus(a);
  }
  function disconnected(){writer=reader=null;paused=true;notice='블루투스 연결 끊김 · 다시 연결 후 상태 확인';if(!working)releaseLease();emit();}
  async function connect(){
    if(working||connecting||connected())return;
    if(!supported()){error(Error('이 브라우저는 BLE를 지원하지 않아요. Bluefy에서 열어 주세요.'));return;}
    connecting=true;emit();
    try{
      // Keep the picker directly in the user gesture. No await before requestDevice.
      const selected=await browser.bluetooth.requestDevice({acceptAllDevices:true,optionalServices:[UUID('cb')]});
      await initialize();if(!ready)throw Error('인쇄 저장소를 열 수 없어요.');
      await acquireLease();
      await store.recover();await refresh();
      device=selected;device.addEventListener('gattserverdisconnected',disconnected);
      const server=await device.gatt.connect(),s=await server.getPrimaryService(UUID('cb'));
      writer=await s.getCharacteristic(UUID('cc'));reader=await s.getCharacteristic(UUID('cd'));
      if(!writer.properties.writeWithoutResponse||typeof writer.writeValueWithoutResponse!=='function')throw Error('BLE 쓰기 기능 미지원');
      const identity=await s.getCharacteristic(UUID('ce')),value=await identity.readValue();
      const model=new Uint8Array(value.buffer,value.byteOffset,value.byteLength);
      if(model.length<199||String.fromCharCode(...model.slice(183,199)).split('\0')[0].trim()!=='PD460')throw Error('PD460 모델만 지원해요.');
      const current=await status();
      paused=Boolean(current.fault||current.busy||rows.some(r=>r.state==='uncertain'));
      notice=current.fault?faultMessage(current):current.busy?'프린터가 작동 중이에요. 완료 후 재개하세요.':paused?'이전 출력 여부를 확인해 주세요.':'PD460 연결 완료';
    }catch(e){if(device?.gatt?.connected)device.gatt.disconnect();writer=reader=null;releaseLease();paused=true;error(e);}
    finally{connecting=false;emit();kick();}
  }
  function disconnect(){if(working||connecting||checking)return;if(device?.gatt?.connected)device.gatt.disconnect();writer=reader=null;releaseLease();paused=true;notice='연결 해제됨';emit();}
  async function enqueue({id,blob,layout,createdAt}){
    if(!auto)return false;
    try{
      await initialize();if(!ready)throw Error('인쇄 저장소를 열 수 없어요.');
      const existing=await store.list();if(existing.some(r=>r.id===id))return false;
      const jpeg=await encode(blob,layout);
      const added=await store.add({id,layout,createdAt:createdAt||Date.now(),updatedAt:Date.now(),jpeg,state:'pending',manual:false,attempts:0,message:''});
      await refresh();kick();return added;
    }catch(e){error(e);throw e;}
  }
  function setAuto(value){
    auto=Boolean(value);try{(prefs??globalThis.localStorage)?.setItem('four-shots-kodak-auto',String(auto));}catch{notice='자동 인쇄 설정을 영구 저장하지 못했어요.';}
    emit();if(auto)kick();
  }
  async function resume(){
    if(working||connecting||checking||!connected())return;
    if(rows.some(r=>r.state==='uncertain')){error(Error('출력 확인 필요 항목을 먼저 완료 처리하거나 재인쇄·취소해 주세요.'));return;}
    checking=true;emit();
    try{const s=await status();if(s.fault)throw Error(faultMessage(s));if(s.busy)throw Error('프린터가 아직 작동 중이에요.');paused=false;notice='대기열 재개 가능';}
    catch(e){paused=true;error(e);}finally{checking=false;emit();kick();}
  }
  async function performAction(id,kind){
    if(active===id)return;
    const r=rows.find(v=>v.id===id);if(!r)return;
    if(kind==='retry'){
      if(!connected()||!r.jpeg){error(Error('프린터를 연결하고 보관된 사진을 선택해 주세요.'));return;}
      if(!confirm('이 사진 한 장을 다시 인쇄할까요? 이미 출력된 경우 중복 인쇄될 수 있어요.'))return;
      await store.change(id,['failed','uncertain','done','cancelled'],{state:'pending',manual:true,message:'운영자 재인쇄 요청'});
    }else if(kind==='done'){
      if(!confirm('실제 출력된 사진을 확인했나요? 완료 처리할까요?'))return;
      await store.change(id,['uncertain'],{state:'done',manual:false,message:'운영자 실물 확인'});
    }else if(kind==='cancel'){
      if(!confirm('이 인쇄 요청만 취소할까요? 기존 QR은 유지돼요.'))return;
      await store.change(id,['pending','failed','uncertain'],{state:'cancelled',manual:false,message:'운영자 취소'});
    }
    await refresh();kick();
  }
  async function action(id,kind){try{await performAction(id,kind);}catch(e){error(e);}}
  async function printJob(job){
    let started=false;
    try{
      const before=await status();
      if(before.fault)throw Error(faultMessage(before));
      if(before.busy)throw Error('프린터가 아직 작동 중이에요.');
      const b=new Uint8Array(await job.jpeg.arrayBuffer());
      if(!jpegValid(b))throw Error('JPEG 데이터 오류');
      const send=async data=>{if(!connected())throw Error('전송 중 블루투스 연결 끊김');await writer.writeValueWithoutResponse(data);};
      started=true;await send(header(b.length));await delay(10);
      for(let off=0;off<b.length;off+=200){
        await send(packet(b,off));await delay(5);
        if(off%10000===0||off+200>=b.length){progress=Math.min(100,Math.round((off+200)/b.length*100));notice='사진 전송 중 '+progress+'%';emit();}
      }
      notice='사진 전송 완료 · 실제 인쇄 완료 확인 중';emit();
      let busySeen=false;const deadline=Date.now()+180000;
      while(Date.now()<deadline){
        const s=await status();if(s.fault)throw Error(faultMessage(s));if(s.raw[1]===1)busySeen=true;
        if(completed(before.raw,s.raw,busySeen)){
          await store.change(job.id,['printing'],{state:'done',manual:false,message:'프린터 완료 상태 확인'});notice='인쇄 완료';return;
        }
        await delay(600);
      }
      throw Error('인쇄 완료를 확인하지 못했어요.');
    }catch(e){
      paused=true;const message=(e?.message||String(e))+(started?' · 실제 출력 확인 후에만 재인쇄하세요.':' · 이미지 미전송');
      await store.change(job.id,['printing'],{state:started?'uncertain':'failed',manual:false,message});
      error(Error(message));
    }
  }
  async function drain(){
    if(working||connecting||checking||paused||!ready||!connected())return;
    working=true;emit();
    try{
      await store.prune();
      while(connected()&&!paused){
        const job=await store.claim(auto);if(!job)break;
        active=job.id;progress=0;await refresh();await printJob(job);active=null;progress=0;await refresh();
      }
    }catch(e){paused=true;error(e);}
    finally{active=null;working=false;progress=0;if(!connected())releaseLease();emit();}
  }
  function kick(){if(!rows.some(r=>r.state==='uncertain')&&rows.some(r=>r.state==='pending'&&(auto||r.manual)))void drain();}
  // Idle status reads never overlap with the write loop.
  async function idleCheck(){
    if(!connected()||working||checking||connecting)return;
    checking=true;
    try{const s=await status();if(s.fault){paused=true;notice=faultMessage(s);emit();}else if(s.busy){paused=true;notice='프린터 작동 중 · 완료 후 재개';emit();}}
    catch(e){paused=true;error(e);}finally{checking=false;kick();}
  }
  const interval=setInterval(()=>{if(connected()&&(auto||rows.some(r=>r.state==='pending')))void idleCheck();},10000);
  const expiryInterval=setInterval(()=>{if(!working)void store.prune().then(refresh).catch(error);},60000);
  // No device picker, print, or server request on startup.
  void initialize();
  return {snapshot,connect,disconnect,setAuto,enqueue,resume,action,refresh,clearFinished:async()=>{await store.clearFinished();await refresh();},dispose:()=>{clearInterval(interval);clearInterval(expiryInterval);disconnect();}};
}
// Mount only inside the existing operator dialog.
export function mountKodakPrinter(panel,{onError=()=>{}}={}){
  if(!panel)return null;
  const $=id=>panel.querySelector('#'+id);
  const el=(tag,text,cls)=>{const n=document.createElement(tag);if(text)n.textContent=text;if(cls)n.className=cls;return n;};
  let urls=[],lastRows=null,lastConnected=null,lastActive=null;
  function button(text,fn){const b=el('button',text,'button secondary');b.type='button';b.addEventListener('click',()=>{Promise.resolve().then(fn).catch(onError);});return b;}
  function render(s){
    $('kodak-auto').checked=s.auto;
    $('kodak-connect').disabled=!s.supported||!s.ready||s.connecting||s.working||s.connected;
    $('kodak-disconnect').disabled=!s.connected||s.working||s.connecting;
    $('kodak-resume').disabled=!s.connected||s.working||s.connecting;
    $('kodak-status').textContent=!s.supported?'Bluefy에서 열어 주세요.':s.connecting?'연결 중':s.connected?'PD460 연결됨'+(s.paused?' · 일시 정지':''):'프린터 연결 안 됨';
    $('kodak-notice').textContent=s.notice||'자동 인쇄는 기본 꺼짐입니다.';
    $('kodak-progress').hidden=!s.working||!s.active;$('kodak-progress').value=s.progress;
    $('kodak-count').textContent='대기 '+s.rows.filter(r=>r.state==='pending').length+'건 · 완료 '+s.rows.filter(r=>r.state==='done').length+'장 · 확인 필요 '+s.rows.filter(r=>['failed','uncertain'].includes(r.state)).length+'건';
    if(panel.hidden||!panel.closest('dialog')?.open){lastRows=null;for(const u of urls)URL.revokeObjectURL(u);urls=[];$('kodak-jobs').replaceChildren();return;}
    if(lastRows===s.rows&&lastConnected===s.connected&&lastActive===s.active)return;
    lastRows=s.rows;lastConnected=s.connected;lastActive=s.active;
    for(const u of urls)URL.revokeObjectURL(u);urls=[];
    const list=$('kodak-jobs');list.replaceChildren();
    for(const r of [...s.rows].reverse()){
      const row=el('div','','kodak-job'),meta=el('div','','kodak-meta');
      if(r.jpeg){const img=el('img');const url=URL.createObjectURL(r.jpeg);urls.push(url);img.src=url;img.alt='인쇄용 사진 미리보기';row.append(img);}
      meta.append(el('strong',LABEL[r.state]||r.state),el('span',new Date(r.createdAt).toLocaleTimeString('ko-KR',{hour:'2-digit',minute:'2-digit'})+' · '+r.id.slice(0,8),'small-note'));
      if(r.message)meta.append(el('span',r.message,'small-note'));
      row.append(meta);
      const actions=el('div','','kodak-actions');
      if(r.jpeg&&['done','failed','uncertain','cancelled'].includes(r.state)){const b=button('재인쇄',()=>api.action(r.id,'retry'));b.disabled=!s.connected||r.id===s.active;actions.append(b);}
      if(r.state==='uncertain')actions.append(button('출력 확인 완료',()=>api.action(r.id,'done')));
      if(['pending','failed','uncertain'].includes(r.state))actions.append(button('취소',()=>api.action(r.id,'cancel')));
      row.append(actions);list.append(row);
    }
    if(!s.rows.length)list.append(el('p','아직 인쇄 작업이 없어요.','small-note'));
  }
  const api=createKodakPrinter({onChange:render,onError});
  $('kodak-auto').addEventListener('change',e=>api.setAuto(e.target.checked));
  $('kodak-connect').addEventListener('click',()=>void api.connect());
  $('kodak-disconnect').addEventListener('click',()=>api.disconnect());
  $('kodak-resume').addEventListener('click',()=>void api.resume());
  $('kodak-clear').addEventListener('click',()=>{if(confirm('완료·취소 사진의 로컬 인쇄용 복사본을 지울까요? QR은 그대로 유지돼요.'))void api.clearFinished().catch(onError);});
  panel.closest('dialog')?.addEventListener('close',()=>render(api.snapshot()));
  render(api.snapshot());return {...api,render:()=>render(api.snapshot())};
}
