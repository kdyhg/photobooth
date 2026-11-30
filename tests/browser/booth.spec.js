import { test, expect } from '@playwright/test';
import path from 'node:path';

async function syntheticCamera(page, { denied = false } = {}) {
  await page.addInitScript(({ denied }) => {
    window.__recordingAudioTracks = [];
    window.__recordingFrameRates = [];
    if (window.MediaRecorder) {
      const Recorder = window.MediaRecorder;
      window.MediaRecorder = class extends Recorder {
        constructor(stream,options) { super(stream,options); window.__recordingAudioTracks.push(stream.getAudioTracks().length); window.__recordingFrameRates.push(stream.getVideoTracks()[0].getSettings().frameRate); }
      };
    }
    window.__cameraCalls = 0; window.__stoppedTracks = 0; window.__denyCamera = denied;
    const mediaDevices = navigator.mediaDevices || {};
    Object.defineProperty(navigator,'mediaDevices',{configurable:true,value:mediaDevices});
    Object.defineProperty(mediaDevices,'getUserMedia',{configurable:true,value:async constraints => {
      window.__cameraCalls++; window.__cameraConstraints = constraints;
      if (window.__denyCamera) throw new DOMException('Test permission denied','NotAllowedError');
      const canvas = document.createElement('canvas'); canvas.width = 1280; canvas.height = 720;
      const ctx = canvas.getContext('2d'); let frame = 0;
      function paint() {
        const shot = Number(document.querySelector('#countdown')?.dataset.shot || 0);
        ctx.fillStyle = '#788292'; ctx.fillRect(0,0,1280,720); ctx.fillStyle = ['#cbd3df','#a43e45','#3b6cb8','#4d986a','#cf9d45'][shot]; ctx.fillRect(160,80,960,560);
        ctx.fillStyle = '#273242'; ctx.font = '70px sans-serif'; ctx.textAlign = 'center'; ctx.fillText('TEST CAMERA',640,330);
        ctx.fillStyle = '#ffffff'; ctx.fillRect(300+(frame%53)*10,450,60,120);
        ctx.fillStyle = '#273242';
        ctx.font = '30px sans-serif'; ctx.fillText(`FRAME ${frame++}`,640,405);
      }
      paint(); setInterval(paint,100);
      if (typeof canvas.captureStream === 'function') {
        const stream = canvas.captureStream(10), track = stream.getVideoTracks()[0], stop = track.stop.bind(track);
        track.stop = () => { window.__stoppedTracks++; stop(); };
        window.__disconnectCamera = stop;
        return stream;
      }
      // Windows Playwright WebKit has no WebRTC. Replace only the frame source.
      const track = { readyState:'live', stop() { window.__stoppedTracks++; this.readyState = 'ended'; } };
      const stream = { get active() { return track.readyState === 'live'; }, getTracks:() => [track], getVideoTracks:() => [track] };
      window.__disconnectCamera = () => { track.readyState = 'ended'; };
      Object.defineProperty(HTMLVideoElement.prototype,'srcObject',{configurable:true,get() { return this._testStream; },set(value) { this._testStream = value; if (!value) canvas.remove(); }});
      Object.defineProperty(HTMLVideoElement.prototype,'videoWidth',{configurable:true,get() { return this._testStream ? 1280 : 0; }});
      Object.defineProperty(HTMLVideoElement.prototype,'videoHeight',{configurable:true,get() { return this._testStream ? 720 : 0; }});
      Object.defineProperty(HTMLVideoElement.prototype,'readyState',{configurable:true,get() { return this._testStream ? 4 : 0; }});
      Object.defineProperty(HTMLVideoElement.prototype,'paused',{configurable:true,get() { return !this._testStream; }});
      HTMLVideoElement.prototype.play = async function () {
        canvas.className = 'synthetic-preview';
        canvas.style.cssText = `position:absolute;inset:0;width:100%;height:100%;object-fit:cover;transform:${document.querySelector('#camera-window').classList.contains('unmirrored') ? 'none' : 'scaleX(-1)'}`;
        this.after(canvas);
      };
      HTMLVideoElement.prototype.pause = function () {};
      const nativeDraw = CanvasRenderingContext2D.prototype.drawImage;
      CanvasRenderingContext2D.prototype.drawImage = function (source,...args) { return nativeDraw.call(this,source instanceof HTMLVideoElement ? canvas : source,...args); };
      return stream;
    }});
    window.__audioResumes = 0;
    const Audio = window.AudioContext || window.webkitAudioContext;
    window.__supportsAudio = !!Audio;
    if (Audio) { const resume = Audio.prototype.resume; Audio.prototype.resume = function (...args) { window.__audioResumes++; return resume.apply(this,args); }; }
  },{ denied });
}
async function pair(page) {
  await page.goto('/');
  await page.evaluate(() => document.fonts.ready);
  await expect(page.locator('#hero-stage')).not.toHaveAttribute('data-render-state','initializing');
  await openSettings(page);
  await page.getByLabel('운영 PIN',{exact:true}).fill('automated-test-pin');
  await page.getByRole('button',{name:'기기 연결',exact:true}).click();
  await expect(page.locator('#pair-status')).toContainText('연결되어');
  await page.getByRole('tab',{name:'학교와 로고'}).click();
  await page.locator('#setting-school').fill('우리학교 학예회');
  await page.getByRole('button',{name:'설정 저장',exact:true}).click();
}
async function openSettings(page) {
  await page.locator('#settings-open').click({clickCount:5,delay:20});
  await expect(page.locator('#settings-dialog')).toBeVisible();
}
async function welcome(page) {
  await page.locator('#welcome-screen').click({position:{x:30,y:30}});
  await expect(page.locator('[data-design-step="1"]')).toBeVisible();
}
async function design(page, layout = 'strip', frame = '클래식 화이트') {
  await welcome(page);
  await page.locator(`[data-layout="${layout}"]`).click();
  await page.locator('#shape-next').click();
  await page.getByRole('button',{name:frame,exact:true}).click();
  await page.locator('#frame-next').click();
}
async function chooseCamera(page) {
  await page.locator('#design-next').click();
  await expect(page.locator('#capture-start')).toBeVisible();
  await expect(page.locator('#filter-controls')).toBeVisible();
}
async function noOverflow(page) {
  expect(await page.evaluate(() => document.documentElement.scrollHeight <= innerHeight + 1 && document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true);
  for (const selector of ['#main','.design-subscreen:not([hidden])']) {
    const element = page.locator(selector);
    if (await element.count()) expect(await element.evaluate(el => el.scrollHeight <= el.clientHeight + 2 && el.scrollWidth <= el.clientWidth + 2)).toBe(true);
  }
}
function errorsOn(page) { const errors = []; page.on('pageerror',error => errors.push(error.message)); return errors; }
async function canRecord(page) {
  return page.evaluate(() => typeof window.MediaRecorder?.isTypeSupported === 'function' && !!HTMLCanvasElement.prototype.captureStream && ['video/mp4;codecs=avc1.42E01E','video/mp4','video/webm;codecs=vp8','video/webm'].some(type => MediaRecorder.isTypeSupported(type)));
}

test('six local Three.js objects mount, stop immediately outside welcome and resume on return',async ({page,browserName},info) => {
  const errors = errorsOn(page); await syntheticCamera(page); await pair(page);
  expect(await page.evaluate(() => window.__cameraCalls)).toBe(0);
  await expect(page.getByLabel('1단계 시작',{exact:true})).toHaveAttribute('aria-current','step');
  expect(await page.locator('body').evaluate(el => getComputedStyle(el).backgroundColor)).toBe('rgb(0, 0, 0)');
  await expect(page.locator('footer')).toHaveCount(0);
  await expect(page.locator('.wordmark')).toHaveCount(0);
  await expect(page.locator('.welcome-copy .eyebrow')).toHaveText('PHOTO BOOTH');
  expect(await page.locator('h1').first().evaluate(el => getComputedStyle(el).fontFamily)).toContain('Noto Serif KR');
  expect(await page.locator('.touch-cue').evaluate(el => getComputedStyle(el).animationName)).toBe('touch-blink');
  const available = await page.locator('#hero-stage').getAttribute('data-render-state') !== 'unavailable';
  if (browserName === 'chromium') expect(available).toBe(true);
  if (available) {
    await expect(page.locator('#hero-stage canvas')).toHaveCount(1);
    await expect(page.locator('#hero-stage')).toHaveAttribute('data-object-count','6');
    expect(Number(await page.locator('#hero-stage').getAttribute('data-pixel-ratio'))).toBeLessThanOrEqual(2);
    await expect.poll(async () => Number(await page.locator('#hero-stage').getAttribute('data-frames'))).toBeGreaterThan(1);
  }
  await page.screenshot({path:info.outputPath('01-welcome-3d.png')});
  await welcome(page);
  await expect(page.getByLabel('2단계 꾸미기',{exact:true})).toHaveAttribute('aria-current','step');
  if (available) {
    await expect(page.locator('#hero-stage')).toHaveAttribute('data-render-state','paused');
    const count = await page.locator('#hero-stage').getAttribute('data-frames');
    await page.waitForTimeout(180);
    await expect(page.locator('#hero-stage')).toHaveAttribute('data-frames',count);
  }
  await expect.poll(() => page.evaluate(() => window.__cameraCalls)).toBe(1);
  expect(await page.evaluate(() => window.__cameraConstraints)).toEqual({video:{facingMode:'user'},audio:false});
  if (await page.evaluate(() => window.__supportsAudio)) expect(await page.evaluate(() => window.__audioResumes)).toBeGreaterThan(0);
  await page.locator('#design-home').click();
  await expect(page.locator('#welcome-screen')).toBeVisible();
  if (available) await expect(page.locator('#hero-stage')).toHaveAttribute('data-render-state','running');
  expect(await page.evaluate(() => window.__stoppedTracks)).toBe(0);
  expect(errors).toEqual([]);
});

test('three wizard pages fit iPad landscapes, preserve back navigation and support Korean IME',async ({page},info) => {
  const errors = errorsOn(page); await syntheticCamera(page); await pair(page); await welcome(page);
  for (const size of [{width:1180,height:820},{width:1024,height:768},{width:1366,height:1024},{width:932,height:600}]) {
    await page.setViewportSize(size); await noOverflow(page);
    await expect(page.locator('#shape-next')).toBeInViewport({ratio:1});
  }
  await page.screenshot({path:info.outputPath('02-shape-selection.png')});
  await page.locator('[data-layout="grid"]').click(); await page.locator('#shape-next').click();
  await page.getByRole('button',{name:'그린 데이',exact:true}).click(); await noOverflow(page);
  await page.screenshot({path:info.outputPath('03-frame-selection.png')});
  await page.locator('#frame-next').click();
  await expect(page.locator('.caption-highlight')).toBeVisible(); await expect(page.getByText('여기에 문구가 들어가요')).toBeVisible();
  await page.locator('#message').fill('친구야, 우리 오래 보자!');
  expect(await page.locator('#message').evaluate(el => getComputedStyle(el).outlineStyle)).toBe('none');
  expect(await page.locator('#message').evaluate(el => getComputedStyle(el).fontFamily)).toContain('Apple SD Gothic Neo');
  const guide = await page.locator('.caption-highlight').evaluate(el => ({top:el.offsetTop,height:el.offsetHeight,paper:el.parentElement.clientHeight}));
  expect((guide.top+guide.height/2)/guide.paper).toBeCloseTo(1640/1800,2);
  await page.locator('#message').dispatchEvent('keydown',{key:'Enter',isComposing:true,keyCode:229});
  await expect(page.locator('#message')).toBeFocused();
  await expect(page.locator('[data-design-step="3"]')).toBeVisible();
  await page.locator('#message').fill('가나다라마바사아자차카타파하123456789');
  await expect(page.locator('#message-count')).toHaveText('20 / 20');
  for (const size of [{width:1180,height:820},{width:1024,height:768},{width:1366,height:1024},{width:932,height:600}]) {
    await page.setViewportSize(size); await noOverflow(page); await expect(page.locator('#design-next')).toBeInViewport({ratio:1});
  }
  await page.screenshot({path:info.outputPath('04-message-position.png')});
  await page.locator('#message-back').click(); await expect(page.getByRole('button',{name:'그린 데이',exact:true})).toHaveAttribute('aria-pressed','true');
  await page.locator('#frame-back').click(); await expect(page.locator('[data-layout="grid"]')).toHaveAttribute('aria-pressed','true');
  await page.reload(); await openSettings(page); await page.getByRole('tab',{name:'학교와 로고'}).click();
  await expect(page.locator('#setting-school')).toHaveValue('우리학교 학예회'); await page.locator('#settings-close').click();
  await page.setViewportSize({width:820,height:1180}); await expect(page.locator('.rotate-hint')).toBeVisible();
  expect(errors).toEqual([]);
});

test('four fixed countdowns produce a framed four-pane movie and reveal QR only after progress completes',async ({page,context},info) => {
  test.setTimeout(90000);
  const errors = errorsOn(page); await syntheticCamera(page); await pair(page); await design(page);
  await page.locator('#message').fill('우리의 멋진 하루');
  await page.evaluate(() => {
    window.__timing = [];
    const countdown = document.querySelector('#countdown');
    new MutationObserver(() => {
      const text = countdown.textContent, shot = countdown.dataset.shot;
      const key = `${shot}:${text}`;
      if (window.__timing.at(-1)?.key !== key) window.__timing.push({key,text,shot,time:performance.now()});
    }).observe(countdown,{subtree:true,childList:true,characterData:true,attributes:true,attributeFilter:['data-shot']});
  });
  let releaseUpload;
  const gate = new Promise(resolve => { releaseUpload = resolve; });
  await page.route('**/api/photos',async route => { await gate; await route.continue(); });
  let releaseVideo;
  const movieGate = new Promise(resolve => { releaseVideo = resolve; });
  await page.route('**/api/videos',async route => { await movieGate; await route.continue(); });
  const clickAt = Date.now(); await page.locator('#design-next').click();
  await expect(page.locator('#capture-start')).toBeVisible();
  await expect(page.locator('#camera-intro')).toBeHidden();
  expect(Date.now()-clickAt).toBeGreaterThanOrEqual(280);
  await page.locator('#capture-start').click();
  await expect(page.locator('#camera-intro')).toBeVisible();
  await expect(page.locator('#capture-controls')).toBeHidden();
  await expect(page.locator('#capture-label')).toBeHidden();
  await expect(page.locator('.topbar')).toBeHidden();
  await expect(page.locator('#hero-stage')).toHaveAttribute('data-render-state',/paused|unavailable/);
  expect(Date.now()-clickAt).toBeGreaterThanOrEqual(280);
  expect(await page.locator('#camera-video').evaluate(el => getComputedStyle(el).filter)).toBe('blur(16px)');
  await expect(page.locator('#capture-start')).toBeHidden();
  await page.screenshot({path:info.outputPath('05-camera-intro.png')});
  await expect(page.locator('#countdown')).toHaveText('5');
  await expect(page.locator('#camera-intro')).toBeHidden();
  await expect(page.locator('#capture-label')).toHaveText('1 / 4');
  await expect(page.locator('#capture-label')).toBeVisible();
  expect(await page.locator('#countdown').evaluate(el => getComputedStyle(el).fontWeight)).toBe('400');
  await page.screenshot({path:info.outputPath('06-camera-countdown.png')});
  await expect(page.locator('#processing-screen')).toBeVisible({timeout:28000});
  if (await page.locator('#camera-filtered').getAttribute('data-filter')) await expect(page.locator('#camera-filtered')).toHaveAttribute('data-render-state','disposed');
  await expect(page.locator('#result-screen')).toBeHidden(); await expect(page.locator('#qr-image')).toBeHidden();
  await expect(page.locator('#processing-progress')).toBeVisible();
  expect(Number(await page.locator('#processing-progress').getAttribute('aria-valuenow'))).toBeLessThan(100);
  const selected = await page.evaluate(async () => {
    const {MESSAGE_SETS} = await import('/js/processing.js');
    return MESSAGE_SETS[Number(document.querySelector('#processing-screen').dataset.messageSet)];
  });
  expect(selected).toContain(await page.locator('#processing-caption').textContent());
  const firstCaption = await page.locator('#processing-caption').textContent();
  await expect(page.locator('#processing-caption')).not.toHaveText(firstCaption,{timeout:4000});
  expect(selected).toContain(await page.locator('#processing-caption').textContent());
  await noOverflow(page); await page.screenshot({path:info.outputPath('07-processing.png')});
  await expect(page.locator('#hero-stage')).toHaveAttribute('data-render-state',/paused|unavailable/);
  const timings = await page.evaluate(() => ({events:window.__timing,intro:Number(document.querySelector('#camera-intro').dataset.startedAt)}));
  const firstFive = timings.events.find(event => event.text === '5' && event.shot === '1');
  expect(firstFive.time-timings.intro).toBeGreaterThanOrEqual(1990); expect(firstFive.time-timings.intro).toBeLessThan(2500);
  for (let shot = 1; shot <= 4; shot++) {
    const numbers = timings.events.filter(event => event.shot === String(shot) && /^[1-5]$/.test(event.text));
    expect(numbers.map(event => event.text)).toEqual(['5','4','3','2','1']);
    for (let i = 1; i < numbers.length; i++) expect(numbers[i].time-numbers[i-1].time).toBeGreaterThanOrEqual(980);
  }
  expect(await page.locator('#flash').evaluate(el => getComputedStyle(el).animationDuration)).toBe('0.15s');
  expect(await page.locator('#result-image').evaluate(img => [img.naturalWidth,img.naturalHeight])).toEqual([600,1800]);
  const response = page.waitForResponse(res => res.url().endsWith('/api/photos') && res.status() === 201);
  releaseUpload(); const data = await (await response).json();
  if (await canRecord(page)) {
    await expect(page.locator('#processing-screen')).toBeVisible();
    await expect(page.locator('#result-screen')).toBeHidden();
    expect(Number(await page.locator('#processing-progress').getAttribute('aria-valuenow'))).toBeLessThan(100);
  }
  releaseVideo();
  await expect(page.locator('#result-screen')).toBeVisible({timeout:25000});
  await expect(page.locator('#processing-percent')).toHaveText('100%');
  await expect(page.locator('#qr-image')).toBeVisible(); await expect(page.locator('#qr-placeholder')).toBeHidden();
  await expect(page.locator('#expiry-label')).toHaveText(/\d{4}\. \d{1,2}\. \d{1,2}\. (오전|오후) \d{1,2}:\d{2}까지 저장 가능/);
  await expect(page.locator('.topbar')).toBeVisible();
  await noOverflow(page); await page.screenshot({path:info.outputPath('07-result-qr.png')});
  await page.setViewportSize({width:932,height:600});
  await expect(page.locator('#qr-title')).toBeVisible();
  const qrBox = await page.locator('.qr-box').boundingBox(), details = await page.locator('.qr-details').boundingBox();
  expect(qrBox.x+qrBox.width).toBeLessThan(details.x);
  await expect(page.locator('#next-team')).toBeInViewport({ratio:1});
  await page.locator('#result-timeout').evaluate(el=>el.hidden=false);
  await page.screenshot({path:info.outputPath('compact-ready-warning.png')});
  await page.locator('#result-timeout').evaluate(el=>el.hidden=true);
  const phone = await context.newPage(); await phone.setViewportSize({width:390,height:844}); await phone.goto(data.url);
  await expect(phone.locator('#pickup-content')).toBeVisible();
  const [download] = await Promise.all([phone.waitForEvent('download'),phone.locator('#pickup-download').click()]);
  expect(download.suggestedFilename()).toMatch(/\.png$/);
  await expect(page.locator('#local-download')).toHaveCount(0);
  const resultSet = await page.evaluate(async () => {
    const {RESULT_SETS} = await import('/js/result-session.js'); return RESULT_SETS[Number(document.querySelector('#result-screen').dataset.messageSet)];
  });
  expect(resultSet).toContain(await page.locator('#result-greeting').textContent());
  if (await canRecord(page)) {
    await expect(phone.locator('#pickup-video')).toBeVisible({timeout:10000});
    await expect(phone.getByRole('link',{name:'타임랩스 영상',exact:true})).toBeVisible();
    await phone.getByRole('link',{name:'타임랩스 영상',exact:true}).click();
    await expect(phone.locator('#pickup-video-section h2')).toBeInViewport();
    await expect(phone.getByRole('link',{name:'타임랩스 영상',exact:true})).toHaveAttribute('aria-current','location');
    await phone.getByRole('link',{name:'사진',exact:true}).click();
    await expect(phone.locator('#pickup-image')).toBeInViewport();
    const clip = phone.locator('#pickup-video');
    await clip.evaluate(video => new Promise((resolve,reject) => {
      video.onloadedmetadata = resolve; video.onerror = reject;
      if (video.readyState >= 1) resolve();
    }));
    const duration = await clip.evaluate(async video => {
      if (!Number.isFinite(video.duration)) {
        await new Promise((resolve,reject) => {
          const timeout = setTimeout(() => reject(new Error('No video duration')),5000);
          video.addEventListener('durationchange',() => { if (Number.isFinite(video.duration)) { clearTimeout(timeout); resolve(); } });
          video.currentTime = 1e9;
        });
        video.currentTime = 0;
      }
      return video.duration;
    });
    expect(duration).toBeGreaterThan(12.8); expect(duration).toBeLessThan(14.5);
    const content = await clip.evaluate(async video => {
      await video.play(); video.pause(); video.currentTime = 1;
      await new Promise(resolve => video.addEventListener('seeked',resolve,{once:true}));
      const canvas = document.createElement('canvas'); canvas.width = video.videoWidth; canvas.height = video.videoHeight;
      const ctx = canvas.getContext('2d'); ctx.drawImage(video,0,0);
      const {geometry} = await import('/js/compositor.js'), g = geometry('strip'), scale = canvas.width/g.width;
      const colors = Array.from({length:4},(_,i) => Array.from(ctx.getImageData(Math.round((g.margin+g.photoWidth*.2)*scale),Math.round((g.margin+i*(g.photoHeight+g.gap)+g.photoHeight*.15)*scale),1,1).data).slice(0,3));
      async function frame(time) { await new Promise(resolve=>{video.onseeked=resolve;video.currentTime=time;});ctx.drawImage(video,0,0);return ctx.getImageData(0,0,canvas.width,canvas.height).data; }
      function different(a,b) { let count=0;for(let i=0;i<a.length;i+=4)if(Math.abs(a[i]-b[i])+Math.abs(a[i+1]-b[i+1])+Math.abs(a[i+2]-b[i+2])>100)count++;return count; }
      const reference = await frame(.7), repeats = [];
      for(let repeat=1;repeat<4;repeat++) repeats.push(different(reference,await frame(.7+repeat*5/1.5)));
      const motion = different(reference,await frame(1.6));
      return {size:[canvas.width,canvas.height],colors,repeats,motion};
    });
    expect(content.size).toEqual([480,1440]);
    const colors = [[164,62,69],[59,108,184],[77,152,106],[207,157,69]].map(rgb => {
      let c = rgb.map((value,index) => value/255 * [1,.99,1.03][index] + .03);
      c = c.map(value => ((value+.02*(1-value)*(1-value))-.5)*.98+.5);
      const gray = c[0]*.2126+c[1]*.7152+c[2]*.0722;
      return c.map(value => Math.min(1,Math.max(0,gray+(value-gray)*.95))*255);
    });
    content.colors.forEach((rgb,index) => rgb.forEach((value,channel) => expect(Math.abs(value-colors[index][channel])).toBeLessThan(18)));
    content.repeats.forEach(pixels=>expect(pixels).toBeLessThan(4000)); expect(content.motion).toBeGreaterThan(4000);
    expect(await page.evaluate(() => window.__recordingAudioTracks)).toEqual([0]);
    expect(await page.evaluate(() => window.__recordingFrameRates)).toEqual([30]);
    expect(await clip.evaluate(video => video.muted)).toBe(true);
    const [movie] = await Promise.all([phone.waitForEvent('download'),phone.locator('#pickup-video-download').click()]);
    expect(movie.suggestedFilename()).toMatch(/\.(mp4|webm)$/);
    await movie.saveAs(info.outputPath(movie.suggestedFilename()));
  } else await expect(phone.locator('#pickup-video-section')).toBeHidden();
  await phone.close(); await page.locator('#next-team').click(); await expect(page.locator('#welcome-screen')).toBeVisible();
  expect(await page.evaluate(() => window.__stoppedTracks)).toBe(0); expect(errors).toEqual([]);
});

test('live filter selection waits for start and fits landscape iPads without changing the camera crop',async ({page},info) => {
  await syntheticCamera(page); await pair(page); await design(page); await chooseCamera(page);
  await expect(page.locator('.capture-sidebar,.shot-thumbnails')).toHaveCount(0);
  await expect(page.locator('#countdown')).toHaveText(''); await expect(page.locator('#camera-intro')).toBeHidden();
  const available = await page.locator('#camera-filtered').getAttribute('data-render-state') === 'active';
  for (const size of [{width:1180,height:820},{width:1024,height:768},{width:932,height:600}]) {
    await page.setViewportSize(size);
    await expect(page.locator('#capture-start')).toBeInViewport({ratio:1});
    await expect(page.locator('#filter-options')).toBeInViewport({ratio:1}); await noOverflow(page);
    await expect(page.locator('#camera-back')).toBeInViewport({ratio:1});
    const box = await page.locator('#camera-window').boundingBox();
    expect(box.x+box.width/2).toBeCloseTo(size.width/2,0);
    const controls = await page.locator('#capture-controls').boundingBox();
    expect(controls.y).toBeGreaterThanOrEqual(box.y+box.height);
    const ratio = await page.evaluate(async () => (await import('/js/compositor.js')).geometry('strip').ratio);
    expect(box.width/box.height).toBeCloseTo(ratio,2);
  }
  if (available) {
    for (const id of ['natural','peach','warm','mono']) {
      await page.locator(`#filter-options [data-filter="${id}"]`).click();
      await expect(page.locator('#camera-filtered')).toHaveAttribute('data-filter',id);
      await expect(page.locator(`#filter-options [data-filter="${id}"]`)).toHaveAttribute('aria-pressed','true');
      const selected = page.locator(`#filter-options [data-filter="${id}"]`);
      expect(await selected.evaluate(el => getComputedStyle(el).backgroundColor)).toBe('rgb(255, 255, 255)');
      expect(await selected.evaluate(el => getComputedStyle(el).color)).toBe('rgb(0, 0, 0)');
      await expect(selected.locator('.filter-dot')).toBeVisible();
    }
    const pixel = await page.evaluate(async () => {
      const {capture} = await import('/js/camera.js'), {geometry} = await import('/js/compositor.js');
      const canvas = capture(document.querySelector('#camera-video'),geometry('strip').ratio,true,100);
      return Array.from(canvas.getContext('2d').getImageData(20,10,1,1).data).slice(0,3);
    });
    expect(Math.abs(pixel[0]-pixel[1])).toBeLessThanOrEqual(1); expect(Math.abs(pixel[1]-pixel[2])).toBeLessThanOrEqual(1);
  }
  await page.screenshot({path:info.outputPath('live-filters.png')});
  await page.locator('#camera-back').click(); await expect(page.locator('[data-design-step="3"]')).toBeVisible();
  if (available) await expect(page.locator('#camera-filtered')).toHaveAttribute('data-render-state','disposed');
  expect(await page.evaluate(()=>window.__stoppedTracks)).toBe(0);
});

test('grid capture keeps its frame and recovers photo and movie upload before revealing results',async ({page},info) => {
  test.setTimeout(90000);
  await syntheticCamera(page); await pair(page);
  await openSettings(page); await page.getByRole('tab',{name:'학교와 로고'}).click();
  await page.locator('#setting-logo').setInputFiles(path.resolve('public/icons/icon-192.png')); await expect(page.locator('#logo-preview')).toBeVisible();
  await page.getByRole('tab',{name:'우리 반 프레임',exact:true}).click(); await page.locator('#setting-frame-layout').selectOption('grid');
  await page.locator('#setting-frame').setInputFiles(path.resolve('public/templates/grid-overlay.png')); await expect(page.locator('#custom-frame-list')).toContainText('grid-overlay');
  await page.getByRole('button',{name:'설정 저장',exact:true}).click();
  await design(page,'grid','grid-overlay'); await page.locator('#message').fill('우리 반의 한 장');
  await page.route('**/api/photos',route => route.abort('failed'),{times:1});
  await page.route('**/api/videos',route => route.abort('failed'),{times:1});
  await chooseCamera(page); await page.locator('#capture-start').click(); await expect(page.locator('#upload-retry')).toBeVisible({timeout:30000});
  expect(await page.locator('#result-image').evaluate(img => [img.naturalWidth,img.naturalHeight])).toEqual([1200,1800]);
  await expect(page.locator('#result-screen')).toBeHidden();
  await page.locator('#upload-retry').click();
  if (await canRecord(page)) {
    await expect(page.locator('#video-retry')).toBeVisible({timeout:25000});
    await expect(page.locator('#qr-image')).toBeHidden();
    await page.locator('#video-retry').click();
  }
  await expect(page.locator('#result-screen')).toBeVisible({timeout:15000});
  await expect(page.locator('#qr-image')).toBeVisible();
  await page.screenshot({path:info.outputPath('08-grid-result.png')});
  await page.locator('#next-team').click(); await expect(page.locator('#welcome-screen')).toBeVisible();
  await design(page); await expect(page.locator('#message')).toHaveValue('');
  await chooseCamera(page); await page.locator('#capture-start').click(); await expect(page.locator('#camera-intro')).toBeVisible();
  expect(await page.evaluate(() => window.__cameraCalls)).toBe(1); expect(await page.evaluate(() => window.__stoppedTracks)).toBe(0);
});

test('both frame guides stay inside the kiosk and always return to unsaved settings',async ({page},info) => {
  await pair(page); await openSettings(page);
  await page.getByRole('tab',{name:'학교와 로고'}).click(); await page.locator('#setting-school').fill('아직 저장하지 않은 이름');
  await page.getByRole('tab',{name:'우리 반 프레임',exact:true}).click();
  for (const [index,layout] of ['strip','grid'].entries()) {
    await page.locator(`[data-guide-layout="${layout}"]`).click();
    await expect(page.locator('#frame-guide-dialog')).toBeVisible();
    await expect(page.locator('#frame-guide-title')).toBeFocused();
    expect(new URL(page.url()).pathname).toBe('/');
    await expect.poll(() => page.locator('#frame-guide-image').evaluate(image => image.naturalWidth)).toBe(layout === 'strip' ? 600 : 1200);
    await page.setViewportSize({width:932,height:600});
    await expect(page.locator('#frame-guide-back')).toBeInViewport({ratio:1});
    await page.screenshot({path:info.outputPath(`guide-${layout}.png`)});
    await page.locator(index === 0 ? '#frame-guide-back' : '#frame-guide-close').click();
    await expect(page.locator('#frame-guide-dialog')).toBeHidden(); await expect(page.locator('#settings-dialog')).toBeVisible();
  }
  await page.getByRole('tab',{name:'학교와 로고'}).click(); await expect(page.locator('#setting-school')).toHaveValue('아직 저장하지 않은 이름');
  await page.locator('#settings-close').click(); await expect(page.locator('#welcome-screen')).toBeVisible();
});

test('invisible settings needs five consecutive taps and blank fields never print filler text',async ({page}) => {
  await page.goto('/');
  await page.evaluate(() => document.fonts.ready);
  await expect(page.locator('#hero-stage')).not.toHaveAttribute('data-render-state','initializing');
  await page.locator('#settings-open').click({clickCount:4});
  await expect(page.locator('#settings-dialog')).toBeHidden();
  await expect(page.locator('#welcome-screen')).toBeVisible();
  expect(await page.locator('#settings-open').evaluate(el => getComputedStyle(el).borderTopColor)).toBe('rgba(0, 0, 0, 0)');
  await page.waitForTimeout(1900); await openSettings(page);
  await page.locator('#settings-close').click();
  await page.locator('#settings-open').click({clickCount:3});
  await page.waitForTimeout(1900);
  await page.locator('#settings-open').click({clickCount:2}); await expect(page.locator('#settings-dialog')).toBeHidden();
  const printed = await page.evaluate(async () => {
    const {compose} = await import('/js/compositor.js');
    const text = [], native = CanvasRenderingContext2D.prototype.fillText;
    CanvasRenderingContext2D.prototype.fillText = function(value,...args) { text.push(value); return native.call(this,value,...args); };
    try { await compose({layout:'strip',themeId:'white',message:'   ',school:'',shots:Array(4).fill(document.createElement('canvas'))},document.createElement('canvas')); }
    finally { CanvasRenderingContext2D.prototype.fillText = native; }
    return text;
  });
  expect(printed).toHaveLength(1); expect(printed[0]).toMatch(/^\d{4}\.\d{2}\.\d{2}$/);
  expect(await page.locator('meta[name="viewport"]').getAttribute('content')).toContain('user-scalable=no');
  expect(await page.evaluate(() => {
    const event = new Event('gesturestart',{cancelable:true}); document.dispatchEvent(event); return event.defaultPrevented;
  })).toBe(true);
  await page.evaluate(() => window.scrollTo(0,100));
  expect(await page.evaluate(() => window.scrollY)).toBe(0);
});

test('denied camera permission shows recovery and only a dead track causes a new request',async ({page}) => {
  await syntheticCamera(page,{denied:true}); await pair(page); await design(page);
  await page.locator('#message').fill('메시지 유지'); await page.locator('#design-next').click();
  await expect(page.locator('#camera-error')).toContainText('카메라 접근을 허용'); await expect(page.locator('#camera-retry')).toBeVisible();
  await page.setViewportSize({width:932,height:600});
  await expect(page.locator('#camera-retry')).toBeInViewport({ratio:1});
  await expect(page.locator('#camera-back')).toBeInViewport({ratio:1});
  await page.locator('#camera-back').click(); await expect(page.locator('#message')).toHaveValue('메시지 유지');
  await page.evaluate(() => { window.__denyCamera = false; });
  await chooseCamera(page); await page.locator('#capture-start').click(); await expect(page.locator('#camera-intro')).toBeVisible();
  expect(await page.evaluate(() => window.__cameraCalls)).toBe(3);
  expect(await page.evaluate(() => window.__stoppedTracks)).toBe(0);
});

test('no-WebGL fallback stays usable and settings never trigger first-touch audio or camera',async ({page}) => {
  const errors = errorsOn(page);
  await page.addInitScript(() => { const get = HTMLCanvasElement.prototype.getContext; HTMLCanvasElement.prototype.getContext = function (type,...args) { return /^webgl/.test(type) ? null : get.call(this,type,...args); }; });
  await syntheticCamera(page); await pair(page);
  await expect(page.locator('#hero-stage')).toHaveAttribute('data-render-state','unavailable');
  expect(await page.evaluate(() => window.__cameraCalls)).toBe(0); expect(await page.evaluate(() => window.__audioResumes)).toBe(0);
  await expect(page.getByRole('heading',{name:'화면을 눌러 주세요.',exact:true})).toBeVisible();
  await welcome(page); await page.waitForFunction(() => window.__cameraCalls === 1);
  await page.evaluate(() => window.__disconnectCamera());
  await page.locator('#shape-next').click(); await page.locator('#frame-next').click(); await page.locator('#design-next').click();
  await expect(page.locator('#capture-start')).toBeVisible(); await page.locator('#capture-start').click();
  await expect(page.locator('#camera-intro')).toBeVisible();
  expect(await page.evaluate(() => window.__cameraCalls)).toBe(2); expect(await page.evaluate(() => window.__stoppedTracks)).toBe(0);
  expect(errors).toEqual([]);
});
