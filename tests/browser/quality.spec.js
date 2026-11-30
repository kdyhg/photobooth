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
