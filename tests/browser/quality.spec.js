import { test, expect } from '@playwright/test';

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
          return c.map(value=>Math.round(Math.min(1,Math.max(0,gray+(value-gray)*preset.saturation))*255));
        });
        samples.push({id:preset.id,actual,expected}); capture.width = 0;
      }
      const gl = canvas.getContext('webgl'); effects.dispose();
      await new Promise(resolve => setTimeout(resolve,20));
      runs.push({samples,disposed:canvas.dataset.renderState,lost:gl.isContextLost()});
    }
    const fresh = document.createElement('canvas'), effects = createCameraEffects(source,fresh,{ratio:1,mirror:false});
    ctx.fillStyle = '#646464'; ctx.fillRect(0,0,64,64);
    await new Promise(resolve=>setTimeout(resolve,50));
    const latest = effects.snapshot(64), updated = Array.from(latest.getContext('2d').getImageData(16,16,1,1).data).slice(0,3);
    effects.dispose(); latest.width = 0;
    return {available:true,runs,updated};
  });
  if (!result.available) { expect(browserName).toBe('webkit'); return; }
  result.updated.forEach(value=>{expect(value).toBeGreaterThan(100);expect(value).toBeLessThan(125);});
  for (const run of result.runs) {
    expect(run.disposed).toBe('disposed'); expect(run.lost).toBe(true);
    for (const sample of run.samples) sample.actual.forEach((rgb,i)=>rgb.forEach((value,ch)=>expect(Math.abs(value-sample.expected[i][ch])).toBeLessThanOrEqual(3)));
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
  expect(output.text[0]).toMatchObject({value:'오늘의 순간',y:1640,alpha:1});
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
  expect(await page.locator('#result-timeout').evaluate(el=>getComputedStyle(el).color)).toBe('rgb(255, 255, 255)');
  await page.screenshot({path:info.outputPath('compact-result-warning.png')});
});

test('mobile pickup exposes photo and video anchors including a pending video',async ({page}) => {
  await page.setViewportSize({width:390,height:844});
  const token='a'.repeat(64); let status='pending';
  await page.route(`**/api/photos/${token}`,route=>route.fulfill({json:{imageUrl:'/icons/icon-192.png',expiresAt:Date.now()+86400000,videoStatus:status}}));
  await page.goto(`/p/${token}`);
  await expect(page.locator('#pickup-content')).toBeVisible();
  expect(await page.locator('meta[name=theme-color]').getAttribute('content')).toBe('#000000');
  expect(await page.locator('.pickup-wordmark').evaluate(el=>getComputedStyle(el).fontFamily)).toContain('Noto Serif KR');
  await page.getByRole('link',{name:'타임랩스 영상',exact:true}).click();
  await expect(page.locator('#pickup-video-status')).toBeInViewport();
  await expect(page.getByRole('link',{name:'타임랩스 영상',exact:true})).toHaveAttribute('aria-current','location');
  await page.getByRole('link',{name:'사진',exact:true}).click();
  await expect(page.locator('#pickup-image')).toBeInViewport();
  status='none'; await page.reload();
  await expect(page.locator('#pickup-content')).toBeVisible();
  await expect(page.locator('#pickup-media-nav')).toBeHidden();
});
