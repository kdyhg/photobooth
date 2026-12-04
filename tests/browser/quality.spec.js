import { expect } from '@playwright/test';

test('a delayed unpaired session response cannot overwrite a newly paired device',async({page})=>{
  let calls=0,releaseOld,captured;const gate=new Promise(resolve=>releaseOld=resolve),ready=new Promise(resolve=>captured=resolve);
  await page.route('**/api/session',async route=>{
    if(++calls===2){const response=await route.fetch();const stale=await response.json();captured();await gate;await route.fulfill({json:stale});}
    else await route.continue();
  });
  await page.goto('/');await openSettings(page);await ready;
  await page.locator('#booth-pin').fill('automated-test-pin');await page.locator('#pair-button').click();await expect(page.locator('#pair-status')).toContainText('연결되어');
  const oldResponse=page.waitForResponse(r=>r.url().endsWith('/api/session'));releaseOld();await(await oldResponse).finished();
  await page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))));
  await expect(page.locator('#pair-status')).toContainText('연결되어');await expect(page.locator('.unpaired-dot')).toBeHidden();
});

test('five slot layouts share overlay, footer, font and date layers without overlapping portraits',async({page})=>{
  await page.goto('/');
  const outputs=await page.evaluate(async()=>{
    const {geometry,compose,LAYOUTS,BUILTIN_OVERLAYS}=await import('/js/compositor.js');
    const results=[];for(const layout of LAYOUTS){
      const g=geometry(layout.id),c=document.createElement('canvas');
      await compose({layout:layout.id,themeId:'sky',includeDate:false},c);const base=c.toDataURL();
      const changed=[];for(const overlay of BUILTIN_OVERLAYS.slice(1)){await compose({layout:layout.id,themeId:'sky',overlayId:overlay.id,includeDate:false},c);changed.push(c.toDataURL()!==base);}
      const native=CanvasRenderingContext2D.prototype.fillText,texts=[];
      CanvasRenderingContext2D.prototype.fillText=function(t,x,y,...args){texts.push({t,x,y,font:this.font});return native.call(this,t,x,y,...args);};
      try{for(const captionFont of ['gothic','serif','mono'])for(const datePosition of ['bottom-right','top-center','hidden'])await compose({layout:layout.id,themeId:'cream',message:'TEST',captionFont,datePosition,capturedAt:'2026-12-01'},c);}finally{CanvasRenderingContext2D.prototype.fillText=native;}
      results.push({id:layout.id,g,size:[c.width,c.height],changed,texts});c.width=0;
    }return results;
  });
  for(const {id,g,size,changed,texts} of outputs){
    expect(size).toEqual(id==='strip'?[600,1800]:id==='postcard'?[1800,1200]:[1200,1800]);expect(g.ratio).toBe(g.photoWidth/g.photoHeight);expect(changed).toEqual([true,true,true,true]);
    for(const [i,s] of g.slots.entries()){expect(s.x).toBeGreaterThanOrEqual(0);expect(s.y+g.photoHeight).toBeLessThanOrEqual(g.footerTop);for(const t of g.slots.slice(i+1))expect(s.x+g.photoWidth<=t.x||t.x+g.photoWidth<=s.x||s.y+g.photoHeight<=t.y||t.y+g.photoHeight<=s.y).toBe(true);}
    const dates=texts.filter(t=>t.t==='2026.12.01');expect(dates).toHaveLength(6);expect(dates.filter(t=>t.x===g.width/2)).toHaveLength(3);
    for(const font of ['Apple SD Gothic Neo','Noto Serif KR','JetBrains Mono'])expect(texts.some(t=>t.t==='TEST'&&t.font.includes(font))).toBe(true);
    expect(texts.filter(t=>t.t==='TEST').every(t=>t.y===g.footer.messageY)).toBe(true);
  }
  expect(outputs.find(o=>o.id==='zigzag').g.slots).toEqual([{x:52,y:72},{x:614,y:212},{x:52,y:740},{x:614,y:880}]);
});

storageTest('v1 base64 frames migrate to Blob records and a complete PNG suppresses captions',async({page})=>{
  await page.goto('/healthz');
  await page.evaluate(async()=>{
    const canvas=document.createElement('canvas');canvas.width=600;canvas.height=1800;
    await new Promise((resolve,reject)=>{const r=indexedDB.open('school-photobooth',1);r.onupgradeneeded=()=>r.result.createObjectStore('settings');r.onsuccess=()=>{const db=r.result,tx=db.transaction('settings','readwrite');tx.objectStore('settings').put({customFrames:[{id:'legacy',name:'완성 프레임',layout:'strip',showCaption:false,data:canvas.toDataURL()}]},'booth');tx.oncomplete=()=>{db.close();resolve();};};r.onerror=()=>reject(r.error);});
  });
  await page.goto('/');await expect(page.locator('#hero-stage')).not.toHaveAttribute('data-render-state','initializing');
  const result=await page.evaluate(async()=>{
    const storage=await import('/js/storage.js'),settings=await storage.readSettings(),frames=await storage.readFrames();
    const db=await new Promise(resolve=>{const r=indexedDB.open('school-photobooth');r.onsuccess=()=>resolve(r.result);});
    const record=await new Promise(resolve=>{const r=db.transaction('frames').objectStore('frames').get('legacy');r.onsuccess=()=>resolve(r.result);});db.close();
    const {compose}=await import('/js/compositor.js'),native=CanvasRenderingContext2D.prototype.fillText,texts=[];CanvasRenderingContext2D.prototype.fillText=function(t,...args){texts.push(t);return native.call(this,t,...args);};
    try{await compose({layout:'strip',message:'NO CAPTION',school:'NO SCHOOL',customFrame:frames[0],shots:Array.from({length:4},()=>document.createElement('canvas')),includeDate:false},document.createElement('canvas'));}finally{CanvasRenderingContext2D.prototype.fillText=native;}
    return {settings,blob:record.blob instanceof Blob,hasData:'data'in record,url:await storage.frameSource(frames[0].id),texts};
  });
  expect(result.blob).toBe(true);expect(result.hasData).toBe(false);expect(result.url).toMatch(/^blob:/);expect(JSON.stringify(result.settings)).not.toContain('data:image');expect(result.texts).toEqual([]);
});

test('phone story export creates a local 1080 by 1920 PNG and the movie loops',async({page},info)=>{
  await page.setViewportSize({width:390,height:844});const token='d'.repeat(64);
  await page.route(`**/api/photos/${token}`,route=>route.fulfill({json:{imageUrl:'/templates/postcard-overlay.png',expiresAt:Date.now()+86400000,videoStatus:'none'}}));
  await page.goto(`/p/${token}`);await expect(page.locator('#pickup-story')).toBeVisible();
  const [download]=await Promise.all([page.waitForEvent('download'),page.locator('#pickup-story').click()]);expect(download.suggestedFilename()).toBe('our-four-moments-story.png');
  const size=await page.locator('#pickup-story-ready').evaluate(async link=>{const image=new Image();image.src=link.href;await image.decode();return [image.naturalWidth,image.naturalHeight];});expect(size).toEqual([1080,1920]);
  await expect(page.locator('#pickup-video')).toHaveAttribute('loop','');await page.screenshot({path:info.outputPath('story-pickup.png')});
});
import {test,storageTest,syntheticCamera,pair,openSettings,design,chooseCamera} from './helpers.js';

test('WebGL presets use the requested math, preserve orientation and release their contexts',async ({page,browserName}) => {
  await page.goto('/');
  const result = await page.evaluate(async () => {
    const {FILTERS,createCameraEffects} = await import('/js/camera-effects.js');
    const source = document.createElement('canvas'); source.width = source.height = 64;
    Object.defineProperties(source,{videoWidth:{value:64},videoHeight:{value:64},readyState:{value:4},currentTime:{value:0}});
    const ctx = source.getContext('2d'), colors = [[50,90,140],[180,110,70],[60,180,90],[190,180,150]];
    colors.forEach((rgb,index) => { ctx.fillStyle = `rgb(${rgb})`; ctx.fillRect(index%2*32,Math.floor(index/2)*32,32,32); });
    const runs = [];
    for (const mirror of [false,true]) {
      const canvas = document.createElement('canvas');
      const effects = createCameraEffects(source,canvas,{ratio:1,mirror});
      if (!effects) return {available:false};
      const samples = [];
      for (const preset of FILTERS) {
        effects.setFilter(preset.id);
        const capture = effects.snapshot(64), pixels = capture.getContext('2d');
        const actual = colors.map((_,index) => Array.from(pixels.getImageData(index%2*32+16,Math.floor(index/2)*32+16,1,1).data).slice(0,3));
        const expected = colors.map((_,index) => {
          const rgb = colors[mirror ? index^1 : index];
          let c = rgb.map((value,i) => value/255*preset.gain[i]+preset.exposure);
          c = c.map(value => ((value+preset.lift*(1-value)*(1-value))-.5)*preset.contrast+.5);
          const weights = preset.weights || [.2126,.7152,.0722], gray = c.reduce((sum,value,i)=>sum+value*weights[i],0);
          const d=Math.hypot((index%2*32+16.5)/64-.5,(Math.floor(index/2)*32+16.5)/64-.5),t=Math.min(1,Math.max(0,(d-.32)/(.88-.32)));
          const vignette=1-t*t*(3-2*t)*preset.vignette;
          return c.map(value=>Math.round(Math.min(1,Math.max(0,(gray+(value-gray)*preset.saturation)*vignette))*255));
        });
        samples.push({id:preset.id,actual,expected,tolerance:Math.ceil(preset.grain*255)+4}); capture.width = 0;
      }
      const gl = canvas.getContext('webgl'); effects.dispose();
      await new Promise(resolve => setTimeout(resolve,20));
      runs.push({samples,disposed:canvas.dataset.renderState,lost:gl.isContextLost()});
    }
    const fresh = document.createElement('canvas'), effects = createCameraEffects(source,fresh,{ratio:1,mirror:false});
    ctx.fillStyle = '#646464'; ctx.fillRect(0,0,64,64);
    await new Promise(resolve=>setTimeout(resolve,50));
    const latest = effects.snapshot(64), updated = Array.from(latest.getContext('2d').getImageData(16,16,1,1).data).slice(0,3);
    const gl=fresh.getContext('webgl'), nativeUpload=gl.texSubImage2D.bind(gl), nativeDraw=gl.drawArrays.bind(gl), now=performance.now;
    let uploads=0,draws=0;gl.texSubImage2D=(...args)=>{uploads++;return nativeUpload(...args);};gl.drawArrays=(...args)=>{draws++;return nativeDraw(...args);};
    const fixed=performance.now();performance.now=()=>fixed;
    const reusable=document.createElement('canvas');
    let reused;
    try {effects.snapshot(64,reusable);reused=effects.snapshot(64,reusable)===reusable;}finally{performance.now=now;}
    const reusePixel=Array.from(reusable.getContext('2d').getImageData(16,16,1,1).data).slice(0,3);reusable.width=0;
    effects.dispose(); latest.width = 0;
    return {available:true,runs,updated,uploads,draws,reused,reusePixel};
  });
  if (!result.available) { expect(browserName).toBe('webkit'); return; }
  result.updated.forEach(value=>{expect(value).toBeGreaterThan(100);expect(value).toBeLessThan(125);});
  expect(result.uploads).toBeLessThanOrEqual(1);expect(result.draws).toBe(2);expect(result.reused).toBe(true);
  result.reusePixel.forEach(value=>expect(value).toBeGreaterThan(100));
  for (const run of result.runs) {
    expect(run.disposed).toBe('disposed'); expect(run.lost).toBe(true);
    expect(run.samples.map(sample=>sample.id)).toEqual(['natural','peach','cool','iphone6s','vintage','mono']);
    for (const sample of run.samples) sample.actual.forEach((rgb,i)=>rgb.forEach((value,ch)=>expect(Math.abs(value-sample.expected[i][ch])).toBeLessThanOrEqual(sample.tolerance)));
  }
});

test('date, black frame, custom footer contrast and blank captions share one compositor',async ({page}) => {
  await page.goto('/');
  const result = await page.evaluate(async () => {
    const {compose,formatCaptureDate} = await import('/js/compositor.js');
    const shots = Array.from({length:4},()=>{const canvas=document.createElement('canvas');canvas.width=canvas.height=32;return canvas;});
    const native = CanvasRenderingContext2D.prototype.fillText, texts = [];
    CanvasRenderingContext2D.prototype.fillText = function(text,x,y,...args) { texts.push({text,x,y,font:this.font,alpha:this.globalAlpha,ink:this.fillStyle}); return native.call(this,text,x,y,...args); };
    try {
      const canvas = document.createElement('canvas'), capturedAt = '2026-11-30T23:30:00+09:00';
      await compose({layout:'strip',themeId:'black',shots,message:'',school:'',capturedAt},canvas);
      const black = Array.from(canvas.getContext('2d').getImageData(0,0,1,1).data);
      const overlay = document.createElement('canvas'); overlay.width=600;overlay.height=1800;
      overlay.getContext('2d').fillRect(0,1480,600,320);
      await compose({layout:'strip',themeId:'white',shots,capturedAt,customFrame:{data:overlay.toDataURL()}},canvas);
      return {black,texts,formatted:formatCaptureDate(capturedAt)};
    } finally { CanvasRenderingContext2D.prototype.fillText = native; }
  });
  expect(result.black).toEqual([5,5,5,255]); expect(result.formatted).toBe('2026.11.30');
  expect(result.texts).toHaveLength(2);
  for (const text of result.texts) {
    expect(text.text).toBe('2026.11.30'); expect(text.font).toContain('monospace'); expect(text.alpha).toBeCloseTo(.65,2);
    expect(text.ink).toBe('#ffffff'); expect(text.x).toBe(568); expect(text.y).toBe(1768);
  }
});

test('one result set cycles, warns at fifty seconds and resets at sixty seconds',async ({page}) => {
  await page.clock.install({time:new Date('2026-12-01T00:00:00Z')});
  await page.clock.pauseAt(new Date('2026-12-01T01:00:00Z'));await page.goto('/');
  const initial = await page.evaluate(async () => {
    const {createResultSession,RESULT_SETS} = await import('/js/result-session.js');
    window.__resultExpires = 0; window.__resultTest = createResultSession(()=>window.__resultExpires++);
    window.__resultTest.start();
    return {messages:RESULT_SETS[Number(document.querySelector('#result-screen').dataset.messageSet)],text:document.querySelector('#result-greeting').textContent};
  });
  expect(initial.messages).toContain(initial.text);
  await page.clock.runFor(5100);
  expect(initial.messages).toContain(await page.locator('#result-greeting').textContent());
  expect(await page.locator('#result-greeting').textContent()).not.toBe(initial.text);
  await page.clock.fastForward(44900);
  expect(await page.locator('#result-timeout').evaluate(el=>el.hidden)).toBe(false);
  expect(await page.evaluate(()=>window.__resultExpires)).toBe(0);
  expect(await page.locator('#result-ready-note').evaluate(el=>el.hidden)).toBe(true);
  const previous=Number(await page.locator('#result-screen').getAttribute('data-expires-at'));
  await page.evaluate(()=>window.__resultTest.extend());
  expect(Number(await page.locator('#result-screen').getAttribute('data-expires-at'))).toBe(previous+30000);
  expect(await page.locator('#result-ready-note').evaluate(el=>el.hidden)).toBe(false);
  await page.clock.fastForward(29999); expect(await page.evaluate(()=>window.__resultExpires)).toBe(0);
  await page.clock.fastForward(1); expect(await page.locator('#result-timeout').evaluate(el=>el.hidden)).toBe(false);
  await page.clock.fastForward(10000); expect(await page.evaluate(()=>window.__resultExpires)).toBe(1);
  await page.clock.fastForward(60000); expect(await page.evaluate(()=>window.__resultExpires)).toBe(1);
  await page.evaluate(()=>window.__resultTest.start()); await page.clock.fastForward(30000);
  await page.evaluate(()=>window.__resultTest.stop()); await page.clock.fastForward(60000);
  expect(await page.evaluate(()=>window.__resultExpires)).toBe(1);
});

test('print footer balances logo and captions while restoring school opacity',async ({page}) => {
  await page.goto('/');
  const output = await page.evaluate(async () => {
    const {compose} = await import('/js/compositor.js');
    const logo = document.createElement('canvas'); logo.width=logo.height=16;
    const shots = Array.from({length:4},()=>document.createElement('canvas'));
    const nativeText=CanvasRenderingContext2D.prototype.fillText, nativeImage=CanvasRenderingContext2D.prototype.drawImage;
    const text=[],images=[];
    CanvasRenderingContext2D.prototype.fillText=function(value,x,y,...args){text.push({value,x,y,alpha:this.globalAlpha});return nativeText.call(this,value,x,y,...args);};
    CanvasRenderingContext2D.prototype.drawImage=function(image,...args){if(image instanceof HTMLImageElement)images.push(args);return nativeImage.call(this,image,...args);};
    try {
      await compose({layout:'strip',themeId:'white',logo:logo.toDataURL(),message:'오늘의 순간',school:'Haegang High School',shots},document.createElement('canvas'));
      await compose({layout:'grid',themeId:'black',message:'',school:'학교 이름',shots,includeDate:false},document.createElement('canvas'));
      return {text,images};
    } finally {CanvasRenderingContext2D.prototype.fillText=nativeText;CanvasRenderingContext2D.prototype.drawImage=nativeImage;}
  });
  expect(output.images[0]).toEqual([269,1531,62,62]);
  expect(output.text[0]).toMatchObject({value:'오늘의 순간',y:1628,alpha:1});
  expect(output.text[1]).toMatchObject({value:'Haegang High School',y:1684}); expect(output.text[1].alpha).toBeCloseTo(.68,2);
  expect(output.text[2].alpha).toBeCloseTo(.65,2);
  expect(output.text[3]).toMatchObject({value:'학교 이름',y:1640}); expect(output.text[3].alpha).toBeCloseTo(.68,2);
});

test('all result messages and reset warnings fit the compact QR layout',async ({page},info) => {
  await page.setViewportSize({width:932,height:600}); await page.goto('/');
  await page.evaluate(() => document.fonts.ready);
  const messages = await page.evaluate(async () => {
    const {RESULT_SETS} = await import('/js/result-session.js');
    const {compose} = await import('/js/compositor.js');
    document.querySelector('#welcome-screen').hidden=true;
    document.querySelector('#result-screen').hidden=false;document.body.dataset.screen='result';
    document.querySelector('#result-image').src=(await compose({layout:'grid',themeId:'black',message:'우리의 한마디',school:'Haegang High School',logo:'/icons/icon-192.png'},document.createElement('canvas'))).toDataURL();
    document.querySelector('#expiry-label').textContent='2026. 12. 2. 오후 3:45까지 저장 가능';
    document.querySelector('#result-timeout').hidden=false;
    document.querySelector('#result-ready-note').hidden=true;
    return RESULT_SETS.flat();
  });
  const measurements=await page.evaluate(async messages=>{
    const output=[];for(const message of messages){document.querySelector('#result-greeting').textContent=message;await document.fonts.ready;
      const title=document.querySelector('#result-greeting').getBoundingClientRect(),qr=document.querySelector('#qr-area').getBoundingClientRect(),copy=document.querySelector('.result-copy');
      const visible=selector=>{const r=document.querySelector(selector).getBoundingClientRect();return r.top>=0&&r.bottom<=innerHeight&&r.left>=0&&r.right<=innerWidth;};
      output.push({message,fits:copy.scrollWidth<=copy.clientWidth+1,titleFits:title.bottom<=qr.top,button:visible('#next-team'),notice:visible('#result-timeout')});
    }return output;
  },messages);
  for(const result of measurements)expect(result, result.message).toMatchObject({fits:true,titleFits:true,button:true,notice:true});
  expect(await page.locator('#result-timeout').evaluate(el=>getComputedStyle(el).color)).toBe('rgb(253, 230, 138)');
  await page.screenshot({path:info.outputPath('compact-result-warning.png')});
});

test('mobile pickup exposes exclusive photo and video tabs including a pending video',async ({page}) => {
  await page.setViewportSize({width:390,height:844});
  const token='a'.repeat(64); let status='pending';
  await page.route(`**/api/photos/${token}`,route=>route.fulfill({json:{imageUrl:'/icons/icon-192.png',expiresAt:Date.now()+86400000,videoStatus:status}}));
  await page.goto(`/p/${token}`);
  await expect(page.locator('#pickup-content')).toBeVisible();
  expect(await page.locator('meta[name=theme-color]').getAttribute('content')).toBe('#000000');
  expect(await page.locator('.pickup-wordmark').evaluate(el=>getComputedStyle(el).fontFamily)).toContain('Noto Serif KR');
  await page.getByRole('tab',{name:'타임랩스 영상',exact:true}).click();
  await expect(page.locator('#pickup-video-status')).toBeInViewport();
  await expect(page.locator('#pickup-photo-section')).toBeHidden();
  await expect(page.getByRole('tab',{name:'타임랩스 영상',exact:true})).toHaveAttribute('aria-selected','true');
  await page.getByRole('tab',{name:'사진',exact:true}).click();
  await expect(page.locator('#pickup-video-section')).toBeHidden();
  await expect(page.locator('#pickup-image')).toBeInViewport();
  status='none'; await page.reload();
  await expect(page.locator('#pickup-content')).toBeVisible();
  await expect(page.locator('#pickup-media-nav')).toBeHidden();
});

test('five-point date contrast resists a bright center and image decoding is bounded by LRU',async({page})=>{
  await page.goto('/');
  const output=await page.evaluate(async()=>{
    const {drawCaptureDate,loadImage}=await import('/js/compositor.js');
    const canvas=document.createElement('canvas');canvas.width=600;canvas.height=1800;const ctx=canvas.getContext('2d');
    ctx.fillStyle='#000';ctx.fillRect(0,0,600,1800);ctx.font="400 18px 'JetBrains Mono', 'SF Mono', Menlo, 'Courier New', monospace";
    const x=568-ctx.measureText('2026.12.01').width/2,y=1768-9;
    ctx.fillStyle='#fff';ctx.fillRect(Math.floor(x)-2,Math.floor(y)-2,5,5);
    const nativeRead=ctx.getImageData.bind(ctx),nativeText=ctx.fillText.bind(ctx),points=[];let ink;
    ctx.getImageData=(...args)=>{points.push(args.slice(0,2));return nativeRead(...args);};
    ctx.fillText=(...args)=>{ink=ctx.fillStyle;return nativeText(...args);};
    drawCaptureDate(ctx,{layout:'strip',capturedAt:'2026-12-01T01:30:00+09:00'});
    const tiny=document.createElement('canvas');tiny.width=tiny.height=1;const pixel=tiny.getContext('2d');
    const sources=Array.from({length:21},(_,index)=>{pixel.fillStyle=`rgb(${index},0,0)`;pixel.fillRect(0,0,1,1);return tiny.toDataURL();});
    const first=loadImage(sources[0]),same=loadImage(sources[0])===first;await first;
    for(const source of sources.slice(1))await loadImage(source);
    const evicted=loadImage(sources[0])!==first;
    const {VIDEO_TIMING}=await import('/js/timelapse.js');
    return {points,ink,same,evicted,timing:VIDEO_TIMING,frozen:Object.isFrozen(VIDEO_TIMING)};
  });
  expect(output.points).toHaveLength(5);expect(new Set(output.points.map(p=>p.join(':'))).size).toBe(5);
  expect(output.ink).toBe('#ffffff');expect(output.same).toBe(true);expect(output.evicted).toBe(true);
  expect(output.timing).toEqual({fps:30,shotSeconds:5,speed:1.5,repeats:4});expect(output.frozen).toBe(true);
});

test('captured frame remains fixed for 700ms and local countdown tones accompany optional fill light',async({page},info)=>{
  await syntheticCamera(page);await pair(page);await openSettings(page);
  await page.getByRole('tab',{name:'학교와 로고'}).click();await page.locator('#setting-fill-light').selectOption('true');
  await page.getByRole('button',{name:'설정 저장',exact:true}).click();await expect(page.locator('#settings-dialog')).toBeHidden();await page.reload();
  await expect(page.locator('#hero-stage')).not.toHaveAttribute('data-render-state','initializing');
  await expect(page.locator('body')).toHaveAttribute('data-fill-light','true');
  await design(page);await chooseCamera(page);
  await page.evaluate(()=>{
    window.__freezeTimes=[];window.__freezeStable=false;const freeze=document.querySelector('#capture-freeze');
    new MutationObserver(()=>{
      window.__freezeTimes.push({visible:!freeze.hidden,time:performance.now()});
      if(!freeze.hidden) {
        const pixel=()=>Array.from(freeze.getContext('2d').getImageData(freeze.width/2,freeze.height/2,2,2).data).join();
        const first=pixel();setTimeout(()=>{if(!freeze.hidden)window.__freezeStable=first===pixel();},100);
      }
    }).observe(freeze,{attributes:true,attributeFilter:['hidden']});
  });
  await page.locator('#capture-start').click();await expect(page.locator('#capture-freeze')).toBeVisible({timeout:10000});
  expect(await page.locator('.app-shell').evaluate(el=>getComputedStyle(el).backgroundColor)).toBe('rgb(245, 242, 235)');
  await expect(page.locator('.shot-dots i[data-active=true]')).toHaveCount(1);
  await page.screenshot({path:info.outputPath('capture-freeze-fill-light.png')});
  await expect(page.locator('#capture-freeze')).toBeHidden({timeout:2000});
  expect(await page.evaluate(()=>window.__freezeStable)).toBe(true);
  const duration=await page.evaluate(()=>{const first=window.__freezeTimes.findIndex(item=>item.visible);return window.__freezeTimes[first+1].time-window.__freezeTimes[first].time;});
  expect(duration).toBeGreaterThanOrEqual(680);expect(duration).toBeLessThan(1600);
  if(await page.evaluate(()=>window.__supportsAudio))expect((await page.evaluate(()=>window.__tones)).slice(0,6)).toEqual([660,660,880,880,880,1320]);
  await page.keyboard.press('Escape');await expect(page.locator('#capture-start')).toBeVisible();
  expect(await page.locator('.app-shell').evaluate(el=>getComputedStyle(el).backgroundColor)).not.toBe('rgb(245, 242, 235)');
});

test('120-second idle reset respects activity and operator modals and releases preview resources',async({page})=>{
  await page.clock.install();
  await syntheticCamera(page);await pair(page);await design(page);await chooseCamera(page);
  const effects=await page.locator('#camera-filtered').getAttribute('data-render-state');
  await expect(page.locator('body')).toHaveAttribute('data-idle-expires-at',/^\d+$/);
  await page.clock.pauseAt(await page.evaluate(()=>Date.now()+5000));
  const remaining=await page.locator('body').evaluate(el=>Number(el.dataset.idleExpiresAt)-Date.now());
  await page.clock.fastForward(remaining-1000);await expect(page.locator('#capture-start')).toBeVisible();
  await page.keyboard.press('ArrowRight');await page.clock.fastForward(119000);await expect(page.locator('#capture-start')).toBeVisible();
  await page.clock.fastForward(1000);await expect(page.locator('#welcome-screen')).toBeVisible();
  if(effects==='active')await expect(page.locator('#camera-filtered')).toHaveAttribute('data-render-state','disposed');
  expect(await page.locator('#camera-video').evaluate(video=>video.srcObject)).toBe(null);
  expect(await page.evaluate(()=>window.__stoppedTracks)).toBe(0);
  await page.clock.resume();
  await design(page);await chooseCamera(page);await openSettings(page);await page.clock.pauseAt(await page.evaluate(()=>Date.now()+1000));await page.clock.fastForward(180000);
  await expect(page.locator('#settings-dialog')).toBeVisible();await page.locator('#settings-close').click();
  await expect(page.locator('body')).toHaveAttribute('data-idle-expires-at',/^\d+$/);
  await page.clock.fastForward(119000);await expect(page.locator('#camera-screen')).toBeVisible();
  await page.clock.fastForward(1000);await expect(page.locator('#welcome-screen')).toBeVisible();
});

test('iOS file sharing stays primary while video data is prepared and old photo URLs are released',async({page})=>{
  await page.setViewportSize({width:390,height:844});
  await page.addInitScript(()=>{
    window.__shares=[];window.__revoked=[];const revoke=URL.revokeObjectURL;
    URL.revokeObjectURL=url=>{window.__revoked.push(url);revoke.call(URL,url);};
    Object.defineProperty(navigator,'canShare',{value:()=>true,configurable:true});
    Object.defineProperty(navigator,'share',{value:async({files})=>{window.__shares.push(files[0].type);},configurable:true});
  });
  const token='c'.repeat(64);let release;const gate=new Promise(resolve=>release=resolve);
  await page.route(`**/api/photos/${token}`,route=>route.fulfill({json:{imageUrl:'/icons/icon-192.png',expiresAt:Date.parse('2026-12-02T16:30:00Z'),videoStatus:'ready',videoContentType:'video/mp4',videoUrl:'/test-movie'}}));
  await page.route('**/test-movie',async route=>{if(route.request().resourceType()==='fetch')await gate;await route.fulfill({contentType:'video/mp4',body:Buffer.alloc(128)});});
  await page.goto(`/p/${token}`);await expect(page.locator('#pickup-share')).toHaveText('사진 앱에 저장');
  await expect(page.locator('#pickup-share')).toHaveClass(/primary/);await expect(page.locator('#pickup-download')).toHaveClass(/secondary/);
  await page.locator('#pickup-share').click();await page.getByRole('tab',{name:'타임랩스 영상',exact:true}).click();
  await expect(page.locator('#pickup-video-share')).toBeVisible();await expect(page.locator('#pickup-video-share')).toBeDisabled();
  await expect(page.locator('#pickup-video-share')).toHaveText('영상 공유 준비 중...');
  release();await expect(page.locator('#pickup-video-share')).toBeEnabled();await expect(page.locator('#pickup-video-share')).toHaveText('영상 앱에 저장');
  await page.locator('#pickup-video-share').click();expect(await page.evaluate(()=>window.__shares)).toEqual(['image/png','video/mp4']);
  await expect(page.locator('#pickup-expiry')).toHaveText('2026. 12. 3. 오전 1:30까지 저장 가능');
  const oldUrl=await page.locator('#pickup-image').getAttribute('src');
  await page.locator('#pickup-retry').dispatchEvent('click');await expect(page.locator('#pickup-content')).toBeVisible();
  expect(await page.evaluate(()=>window.__revoked)).toContain(oldUrl);
});

test('mobile pickup fetches photo once, loads video lazily once on video tab, reuses ObjectURLs for download/share/story, and revokes on reload',async({page})=>{
  await page.setViewportSize({width:390,height:844});
  await page.addInitScript(()=>{
    window.__shares=[];window.__revoked=[];const revoke=URL.revokeObjectURL;
    URL.revokeObjectURL=url=>{window.__revoked.push(url);revoke.call(URL,url);};
    Object.defineProperty(navigator,'canShare',{value:()=>true,configurable:true});
    Object.defineProperty(navigator,'share',{value:async({files})=>{window.__shares.push(files[0].name);},configurable:true});
  });
  const token='d'.repeat(64);
  let photoFetches=0,videoFetches=0;
  await page.route(`**/api/photos/${token}`,route=>route.fulfill({json:{
    createdAt:Date.parse('2026-12-04T02:00:00Z'),
    expiresAt:Date.parse('2026-12-05T02:00:00Z'),
    width:600,height:1800,
    videoStatus:'ready',videoContentType:'video/mp4',
    imageUrl:'/mock-single-photo',videoUrl:'/mock-lazy-video'
  }}));
  await page.route('**/mock-single-photo*',async route=>{
    photoFetches+=1;
    const png=await (await page.request.get('/icons/icon-192.png')).body();
    await route.fulfill({contentType:'image/png',headers:{'Content-Disposition':'inline; filename="our-four-moments-20261204-1100.png"'},body:png});
  });
  await page.route('**/mock-lazy-video*',async route=>{
    videoFetches+=1;
    const mp4=Buffer.alloc(128);mp4.write('ftyp',4);mp4.write('isom',8);
    await route.fulfill({contentType:'video/mp4',headers:{'Content-Disposition':'inline; filename="photobooth-timelapse-20261204-1100.mp4"'},body:mp4});
  });

  await page.goto(`/p/${token}`);
  await expect(page.locator('#pickup-content')).toBeVisible();
  // Photo fetched once; video MUST NOT be fetched while user is on the photo tab.
  expect(photoFetches).toBe(1);
  expect(videoFetches).toBe(0);
  const photoHref=await page.locator('#pickup-download').getAttribute('href');
  expect(photoHref).toMatch(/^blob:/);
  expect(await page.locator('#pickup-image').getAttribute('src')).toBe(photoHref);

  // Repeated download, share and 1080x1920 story clicks must NOT re-fetch the photo.
  const [dl1]=await Promise.all([page.waitForEvent('download'),page.locator('#pickup-download').click()]);
  expect(dl1.suggestedFilename()).toBe('our-four-moments-20261204-1100.png');
  const [dl2]=await Promise.all([page.waitForEvent('download'),page.locator('#pickup-download').click()]);
  expect(dl2.suggestedFilename()).toBe('our-four-moments-20261204-1100.png');
  await page.locator('#pickup-share').click();
  await page.locator('#pickup-story').click();
  await expect.poll(()=>page.evaluate(()=>window.__shares.length)).toBe(2);
  expect(photoFetches).toBe(1);
  expect(videoFetches).toBe(0);

  // Switching to video tab fetches video ONCE lazily and reuses the ObjectURL for player, download and share.
  await page.getByRole('tab',{name:'타임랩스 영상',exact:true}).click();
  await expect(page.locator('#pickup-video')).toBeVisible();
  await expect(page.locator('#pickup-video-share')).toBeEnabled();
  expect(videoFetches).toBe(1);
  const videoSrc=await page.locator('#pickup-video').getAttribute('src');
  expect(videoSrc).toMatch(/^blob:/);
  expect(await page.locator('#pickup-video-download').getAttribute('href')).toBe(videoSrc);

  const [vdl1]=await Promise.all([page.waitForEvent('download'),page.locator('#pickup-video-download').click()]);
  expect(vdl1.suggestedFilename()).toBe('photobooth-timelapse-20261204-1100.mp4');
  await page.locator('#pickup-video-share').click();
  await page.getByRole('tab',{name:'사진',exact:true}).click();
  await page.getByRole('tab',{name:'타임랩스 영상',exact:true}).click();
  expect(videoFetches).toBe(1);
  expect(photoFetches).toBe(1);

  // Reload revokes both photo and video ObjectURLs.
  await page.locator('#pickup-retry').dispatchEvent('click');
  await expect(page.locator('#pickup-content')).toBeVisible();
  const revoked=await page.evaluate(()=>window.__revoked);
  expect(revoked).toContain(photoHref);
  expect(revoked).toContain(videoSrc);
});

test('operations dashboard distinguishes local vs server counts, shows Drive quota and warnings, and retries archive backlog',async({page},info)=>{
  const errors=[];page.on('pageerror',e=>errors.push(e.message));
  await pair(page);
  let retryCalls=0;
  await page.route('**/api/ops/stats*',route=>route.fulfill({json:{
    todayKst:'2026-12-04',
    storageMode:'supabase',
    primaryMediaStorage:'drive',
    drivePrimaryActive:true,
    driveConfigured:true,
    gatewayEnabled:false,
    migration002Applied:true,
    todayTeams:42,
    activeTeams:38,
    totalFinalPhotoBytes:64*1024*1024,
    totalFinalVideoBytes:148*1024*1024,
    avgBytesPerTeam:5*1024*1024,
    pendingArchiveCount:1,
    failedArchiveCount:retryCalls?0:2,
    archivedCount:retryCalls?41:39,
    approxTransferBytes:310*1024*1024,
    transferNote:'앱 내 측정 기반 추정치(제공사 전체 계정 사용량과 다를 수 있음)',
    driveQuota:{configured:true,limit:15*1024**3,usage:13.2*1024**3,remaining:1.8*1024**3,projectedTeamsRemaining:368,projectionBasis:'measured'},
    warnings:retryCalls?[]:[{level:'warn',code:'ARCHIVE_FAILED_BACKLOG',message:'Drive 보관에 실패한 팀이 2건 있어요. 임시 저장소는 유지 중이며 아래 버튼으로 재시도할 수 있어요.'}]
  }}));
  await page.route('**/api/ops/retry-archives',route=>{retryCalls+=1;return route.fulfill({json:{attempted:2,archived:2,failed:0}});});

  await openSettings(page);
  await page.getByRole('tab',{name:'운영 현황',exact:true}).click();
  await expect(page.locator('#ops-today-teams')).toHaveText('42팀');
  await expect(page.locator('#ops-local-teams')).toHaveText('0팀');
  await expect(page.locator('#ops-generated-bytes')).toHaveText('212.0 MB');
  await expect(page.locator('#ops-drive-quota')).toContainText('1.80 GB / 15.00 GB');
  await expect(page.locator('#ops-drive-projected')).toContainText('368팀');
  await expect(page.locator('#ops-warnings')).toBeVisible();
  await expect(page.locator('#ops-retry-archives')).toBeVisible();
  await page.screenshot({path:info.outputPath('ops-dashboard.png')});

  await page.setViewportSize({width:932,height:600});
  await expect(page.locator('#ops-refresh')).toBeInViewport({ratio:1});
  await page.locator('#ops-retry-archives').click();
  await expect.poll(()=>retryCalls).toBe(1);
  await expect(page.locator('#ops-archive-status')).toContainText('완료 41');
  expect(errors).toEqual([]);
});
