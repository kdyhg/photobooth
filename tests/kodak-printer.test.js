import test from 'node:test';import assert from 'node:assert/strict';import {header,packet,decodeStatus,completed,placement,createKodakPrinter} from '../public/js/kodak-printer.js';
test('captured header and 200 byte chunks',()=>{assert.deepEqual([...header(1044467)],[15,239,243,0,0,0,1,0,0,0]);const b=Uint8Array.from({length:403},(_,i)=>i%256);assert.deepEqual([...packet(b,200).slice(0,5)],[0,0,200,0,200]);assert.deepEqual([...packet(b,400).slice(0,5)],[0,1,144,0,3]);assert.deepEqual([...packet(b,400).slice(5)],[144,145,146]);});
test('completion needs observed change; fault never completes',()=>{const a=new Uint8Array(17);a[0]=6;const b=a.slice();b[2]=7;assert.equal(completed(a,b,false),false);assert.equal(completed(a,b,true),true);b[3]=2;assert.equal(completed(a,b,true),false);assert.equal(decodeStatus(b).fault,2);assert.throws(()=>decodeStatus(new Uint8Array(16)));});
test('layout fits 1240 x 1864 without crop',()=>{for(const [l,w,h] of [['strip',600,1800],['grid',1200,1800],['postcard',1800,1200]]){const p=placement(l,w,h);assert.ok(p.x>=-1e-9&&p.y>=-1e-9);assert.ok(p.x+p.w*p.copies<=1240+1e-9);assert.ok(p.y+p.h<=1864+1e-9);assert.equal(p.copies,l==='strip'?2:1);assert.equal(p.rotated,l==='postcard');}});

function fixture({failAt=0}={}){
  const data=new Map(),writes=[];let auto=false,readCount=0,connected=false,callback,phase=0;
  const store={
    list:async()=>[...data.values()].map(x=>({...x})),
    add:async j=>{if(data.has(j.id))return false;data.set(j.id,{...j});return true;},
    change:async(id,allowed,patch)=>{const r=data.get(id);if(!r||!allowed.includes(r.state))return false;data.set(id,{...r,...patch});return true;},
    claim:async enabled=>{if([...data.values()].some(x=>['printing','uncertain'].includes(x.state)))return null;const r=[...data.values()].find(x=>x.state==='pending'&&(enabled||x.manual));if(!r)return null;const j={...r,state:'printing'};data.set(r.id,j);return j;},
    recover:async()=>{},prune:async()=>{},clearFinished:async()=>{}
  };
  const makeStatus=()=>{const a=new Uint8Array(17);a[0]=6;if(phase===1){a[1]=1;phase=2;}else if(phase===2){a[2]=7;a[10]=++readCount;phase=0;}else a[10]=readCount;return new DataView(a.buffer);};
  const model=new Uint8Array(343);model.set([80,68,52,54,48],183);
  const writer={properties:{writeWithoutResponse:true},writeValueWithoutResponse:async a=>{writes.push([...a]);if(failAt&&writes.length===failAt)throw Error('simulated write failure');if(a.length===10)phase=1;}};
  const gatt={get connected(){return connected;},connect:async()=>{connected=true;return gatt;},disconnect:()=>{connected=false;callback?.();},getPrimaryService:async()=>({getCharacteristic:async u=>u.startsWith('9877e0cc')?writer:u.startsWith('9877e0ce')?{readValue:async()=>new DataView(model.buffer)}:{readValue:async()=>makeStatus()}})};
  const browser={bluetooth:{requestDevice:async()=>({gatt,addEventListener:(_,cb)=>{callback=cb;}})}};
  const printer=createKodakPrinter({store,browser,prefs:{getItem:()=>String(auto),setItem:(_,v)=>{auto=v==='true';}},encode:async b=>b,delay:async()=>{}});
  const bytes=Uint8Array.from([255,216,1,2,3,255,217]);
  const image={size:bytes.length,arrayBuffer:async()=>bytes.buffer};
  const put=id=>printer.enqueue({id,blob:image,layout:'grid',createdAt:Date.now()});
  return {printer,writes,data,put};
}
async function until(fn){for(let i=0;i<2000;i++){if(fn())return;await Promise.resolve();}throw Error('condition not reached');}
test('OFF skips registration; FIFO, same ID dedup and one transfer at a time',async()=>{const f=fixture();try{await until(()=>f.printer.snapshot().ready);assert.equal(await f.put('off'),false);f.printer.setAuto(true);await f.put('one');await f.put('two');assert.equal(await f.put('one'),false);assert.equal(f.writes.length,0);await f.printer.connect();await until(()=>[...f.data.values()].every(x=>x.state==='done')&&!f.printer.snapshot().working);assert.equal(f.writes.length,4);assert.deepEqual([...f.data.keys()],['one','two']);}finally{f.printer.dispose();}});
test('mid-write failure blocks next job and is not automatically retried',async()=>{const f=fixture({failAt:2});try{await until(()=>f.printer.snapshot().ready);f.printer.setAuto(true);await f.put('one');await f.put('two');await f.printer.connect();await until(()=>f.data.get('one').state==='uncertain'&&!f.printer.snapshot().working);assert.equal(f.data.get('two').state,'pending');assert.equal(f.writes.length,2);assert.equal(f.printer.snapshot().paused,true);}finally{f.printer.dispose();}});
