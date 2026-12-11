'use strict';
const uuid = x => '9877e0'+x+'-a4d5-4860-a50b-ac10d83b6967';
const $ = id => document.getElementById(id);
let device, service, busy = false;
function log(s){$('log').textContent += s+'\n';}
function update(){const connected=!!device?.gatt?.connected; $('connect').disabled=busy||connected; $('read').disabled=busy||!connected||!service; $('disconnect').disabled=busy||!connected; $('state').textContent=busy?'처리 중…':connected?'연결됨':'연결 전 / 해제됨';}
async function readBytes(suffix){const c=await service.getCharacteristic(uuid(suffix));const d=await c.readValue();return new Uint8Array(d.buffer,d.byteOffset,d.byteLength);}
const hex=a=>Array.from(a,b=>b.toString(16).padStart(2,'0').toUpperCase()).join(' ');
async function readAll(){
  try{const a=await readBytes('cd');log('E0CD status: '+a.length+' bytes');log('HEX: '+hex(a));if(a.length===16&&a[0]===6){const faults={0:'none',1:'ribbon empty',2:'paper empty',3:'paper jam',4:'mode position error',5:'no cartridge',6:'battery low',9:'paper path not clear',10:'temperature wait'};log('Model code: '+a[0]);log('Operation: '+(a[1]===0?'idle':a[1]===1?'busy':'unknown '+a[1]));log('Fault: '+a[3]+' ('+(faults[a[3]]??'unknown')+')');log('Firmware: '+a[8]+'.'+a[9]);}else log('PD460 status layout not verified for this response');}catch(e){log('E0CD ERROR: '+e.name+' '+e.message);}
  try{const a=await readBytes('ce');log('E0CE identity: '+a.length+' bytes');if(a.length>=199){const model=Array.from(a.slice(183,199)).map(b=>String.fromCharCode(b)).join('').split('\0')[0].trim();log('OEM model: '+model);}else log('Identity record too short for model field');}catch(e){log('E0CE ERROR: '+e.name+' '+e.message);}
  try{const a=await readBytes('cf');log('E0CF statistics: '+a.length+' bytes');}catch(e){log('E0CF ERROR: '+e.name+' '+e.message);}
  log('Read-only test complete.');
}
$('connect').onclick=async()=>{busy=true;update();$('log').textContent='';try{if(!navigator.bluetooth)throw new Error('Web Bluetooth API unavailable; open this HTTPS page in Bluefy.');device=await navigator.bluetooth.requestDevice({acceptAllDevices:true,optionalServices:[uuid('cb')]});log('Device: '+(device.name||'(unnamed)'));device.addEventListener('gattserverdisconnected',()=>{service=null;log('Disconnected');update();});const server=await device.gatt.connect();log('GATT connected: '+server.connected);service=await server.getPrimaryService(uuid('cb'));log('Service found: '+service.uuid);const w=await service.getCharacteristic(uuid('cc'));log('E0CC writeWithoutResponse: '+w.properties.writeWithoutResponse+' (no write attempted)');await readAll();}catch(e){log('ERROR: '+e.name+' '+e.message);if(device?.gatt?.connected)device.gatt.disconnect();}finally{busy=false;update();}};
$('read').onclick=async()=>{busy=true;update();try{await readAll();}finally{busy=false;update();}};
$('disconnect').onclick=()=>{if(device?.gatt?.connected)device.gatt.disconnect();service=null;update();};
$('copy').onclick=async()=>{try{await navigator.clipboard.writeText($('log').textContent);$('copy').textContent='복사 완료';}catch(e){const t=document.createElement('textarea');t.value=$('log').textContent;$('log').after(t);t.focus();t.select();}};
update();log('Web Bluetooth API: '+(navigator.bluetooth?'available':'unavailable'));
