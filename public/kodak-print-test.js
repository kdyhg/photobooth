/* PD460 experimental print test: based on a single captured successful job. */
'use strict';
const $=id=>document.getElementById(id);
const uuid=x=>'9877e0'+x+'-a4d5-4860-a50b-ac10d83b6967';
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
const hex=b=>Array.from(b,v=>v.toString(16).padStart(2,'0')).join(' ');
let device,writer,status,busy=false,used=false;
const log=s=>{$('log').textContent+=s+'\n';};
function update(){
  const connected=!!device?.gatt?.connected&&!!writer&&!!status;
  $('connect').disabled=busy||connected||used;
  $('print').disabled=busy||!connected||used;
  $('disconnect').disabled=busy||!connected;
}
async function readStatus(){
 const d=await status.readValue(); const a=new Uint8Array(d.buffer,d.byteOffset,d.byteLength);
 if(a.length!==17||a[0]!==6)throw new Error('Unexpected status format: '+hex(a));
 return a;
}
function u24(b,p,n){if(n<0||n>0xffffff||!Number.isInteger(n))throw new Error('Invalid 24-bit value');b[p]=n>>>16;b[p+1]=(n>>>8)&255;b[p+2]=n&255;}
function header(n){const h=new Uint8Array([0,0,0,0,0,0,1,0,0,0]);u24(h,0,n);return h;}
function packet(bytes,offset){const s=bytes.subarray(offset,offset+200),p=new Uint8Array(s.length+5);u24(p,0,offset);p[3]=s.length>>>8;p[4]=s.length&255;p.set(s,5);return p;}
function draw(){
 const c=$('preview'),x=c.getContext('2d');x.fillStyle='#fff';x.fillRect(0,0,c.width,c.height);
 x.fillStyle='#132839';x.fillRect(70,70,1100,1724);x.fillStyle='#fff';x.fillRect(95,95,1050,1674);
 x.fillStyle='#132839';x.font='bold 90px sans-serif';x.textAlign='center';x.fillText('KODAK PD460',620,270);
 x.font='52px sans-serif';x.fillText('BLE PRINT TEST',620,360);
 ['#e74949','#32a26d','#386bce','#e7b847','#111827'].forEach((color,i)=>{x.fillStyle=color;x.fillRect(155,470+i*170,930,135);});
 x.fillStyle='#132839';x.font='44px sans-serif';x.fillText('1240 x 1864',620,1520);x.fillText('TEST 01',620,1620);
}
async function imageBytes(){
 const blob=await new Promise((resolve,reject)=>$('preview').toBlob(b=>b?resolve(b):reject(new Error('JPEG encoding failed')),'image/jpeg',0.92));
 const b=new Uint8Array(await blob.arrayBuffer());
 if(b.length<4||b[0]!==255||b[1]!==216||b[b.length-2]!==255||b[b.length-1]!==217||b.length>0xffffff)throw new Error('Invalid JPEG');
 return b;
}
$('connect').onclick=async()=>{
 busy=true;update();$('log').textContent='';
 try{
  if(!navigator.bluetooth)throw new Error('Web Bluetooth unavailable. Use Bluefy.');
  device=await navigator.bluetooth.requestDevice({acceptAllDevices:true,optionalServices:[uuid('cb')]});
  log('Device: '+device.name);
  device.addEventListener('gattserverdisconnected',()=>{writer=status=null;log('Disconnected');update();});
  const server=await device.gatt.connect(); const s=await server.getPrimaryService(uuid('cb'));
  writer=await s.getCharacteristic(uuid('cc'));status=await s.getCharacteristic(uuid('cd'));
  if(!writer.properties.writeWithoutResponse||typeof writer.writeValueWithoutResponse!=='function')throw new Error('writeValueWithoutResponse unavailable in this browser');
  log('Status: '+hex(await readStatus()));log('Connected. No data sent.');
 }catch(e){log('ERROR: '+e.message);if(device?.gatt?.connected)device.gatt.disconnect();writer=status=null;}
 finally{busy=false;update();}
};
$('disconnect').onclick=()=>{if(device?.gatt?.connected)device.gatt.disconnect();};
$('print').onclick=async()=>{
 if(busy||used||!writer||!status)return;
 busy=true;update();
 let started=false;
 try{
  const bytes=await imageBytes();const initial=await readStatus();log('Before: '+hex(initial));
  if(initial[1]!==0||initial[3]!==0)throw new Error('Printer not idle or reports a fault. No data sent.');
  if(!confirm('테스트 이미지 한 장을 인쇄할까요? 인화지가 소모됩니다.'))return;
  used=true;started=true;
  const send=async b=>{if(!device?.gatt?.connected||!writer)throw new Error('BLE disconnected');await writer.writeValueWithoutResponse(b);};
  log('JPEG: '+bytes.length+' bytes; 200-byte payload; header: '+hex(header(bytes.length)));
  await send(header(bytes.length));await sleep(10);
  for(let offset=0;offset<bytes.length;offset+=200){
   await send(packet(bytes,offset));await sleep(5);
   if(offset%10000===0||offset+200>=bytes.length){const count=Math.min(offset+200,bytes.length);$('progress').value=count/bytes.length*100;$('pct').textContent=Math.round(count/bytes.length*100)+'%';}
  }
  log('All writes submitted. Printer acceptance not yet confirmed.');
  let busySeen=false,prev='';
  const deadline=Date.now()+180000;
  while(Date.now()<deadline){
   const s=await readStatus();const h=hex(s);if(h!==prev){log('Status: '+h);prev=h;}
   if(s[1]===1)busySeen=true;
   if(s[1]===0&&s[2]===7&&s[3]===0&&(busySeen||s[10]!==initial[10]||s[11]!==initial[11])){log('Observed completion status. Check actual paper output.');return;}
   await sleep(600);
  }
  log('Completion not confirmed. Inspect printer; do not automatically retry.');
 }catch(e){log('ERROR: '+e.message);if(started)log('Transfer may be incomplete. Do not retry until the printer has been power-cycled and checked.');}
 finally{busy=false;update();}
};
$('copy').onclick=async()=>{try{await navigator.clipboard.writeText($('log').textContent);$('copy').textContent='복사 완료';}catch{const t=document.createElement('textarea');t.value=$('log').textContent;$('log').after(t);t.focus();t.select();}};
draw();update();log('Web Bluetooth: '+(navigator.bluetooth?'available':'unavailable'));
