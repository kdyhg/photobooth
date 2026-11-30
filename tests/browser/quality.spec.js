import { test, expect } from '@playwright/test';
import {syntheticCamera,pair,openSettings,design,chooseCamera} from './helpers.js';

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
  await page.clock.install(); await page.goto('/');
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
  for (const message of messages) {
    await page.locator('#result-greeting').evaluate((el,value)=>el.textContent=value,message);
    await expect(page.locator('#next-team')).toBeInViewport({ratio:1});
    await expect(page.locator('#result-timeout')).toBeInViewport({ratio:1});
    expect(await page.locator('.result-copy').evaluate(el=>el.scrollWidth<=el.clientWidth+1)).toBe(true);
    const title=await page.locator('#result-greeting').boundingBox(),qr=await page.locator('#qr-area').boundingBox();
    expect(title.y+title.height).toBeLessThanOrEqual(qr.y);
  }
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
  await page.clock.pauseAt(await page.evaluate(()=>Date.now()+100));
  const remaining=await page.locator('body').evaluate(el=>Number(el.dataset.idleExpiresAt)-Date.now());
  await page.clock.fastForward(remaining-1000);await expect(page.locator('#capture-start')).toBeVisible();
  await page.keyboard.press('ArrowRight');await page.clock.fastForward(119000);await expect(page.locator('#capture-start')).toBeVisible();
  await page.clock.fastForward(1000);await expect(page.locator('#welcome-screen')).toBeVisible();
  if(effects==='active')await expect(page.locator('#camera-filtered')).toHaveAttribute('data-render-state','disposed');
  expect(await page.locator('#camera-video').evaluate(video=>video.srcObject)).toBe(null);
  expect(await page.evaluate(()=>window.__stoppedTracks)).toBe(0);
  await design(page);await openSettings(page);await page.clock.fastForward(180000);
  await expect(page.locator('#settings-dialog')).toBeVisible();await page.locator('#settings-close').click();
  await expect(page.locator('body')).toHaveAttribute('data-idle-expires-at',/^\d+$/);
  await page.clock.fastForward(119000);await expect(page.locator('#design-screen')).toBeVisible();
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
