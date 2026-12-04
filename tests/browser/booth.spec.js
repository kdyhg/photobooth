import { expect } from '@playwright/test';
import path from 'node:path';

import {test,storageTest,syntheticCamera,pair,openSettings,welcome,design,chooseCamera,noOverflow,errorsOn,canRecord} from './helpers.js';

test('default six captures map the chosen order to both final photo and movie and release rejected stills',async({page},info)=>{
  test.setTimeout(120000);await syntheticCamera(page);await pair(page);await openSettings(page);
  await page.locator('#setting-capture-mode').selectOption('pick6');await page.getByRole('button',{name:'설정 저장',exact:true}).click();await expect(page.locator('#settings-dialog')).toBeHidden();
  await design(page,'postcard');await page.locator('#message').fill('여섯 장 중 우리의 네컷');await chooseCamera(page);
  await page.locator('#guide-grid-toggle').click();await expect(page.locator('#camera-guide-grid')).toBeVisible();
  await page.evaluate(()=>{window.__capturedStills=[];const blob=HTMLCanvasElement.prototype.toBlob;HTMLCanvasElement.prototype.toBlob=function(...args){if(this.width===1000&&!window.__capturedStills.includes(this))window.__capturedStills.push(this);return blob.apply(this,args);};});
  await page.locator('#capture-start').click();await expect(page.locator('#capture-progress')).toHaveText('1 / 6');await expect(page.locator('.shot-dots i')).toHaveCount(6);
  await expect(page.locator('#select-screen')).toBeVisible({timeout:45000});await expect(page.locator('.shot-choice')).toHaveCount(6);await expect(page.locator('#selection-confirm')).toBeDisabled();await noOverflow(page);
  for(const i of [2,0,5,1])await page.locator('.shot-choice').nth(i).click();
  await page.locator('.shot-choice').nth(0).click();await expect(page.locator('.shot-choice').nth(5).locator('.selection-order')).toHaveText('2');await page.locator('.shot-choice').nth(0).click();
  await page.locator('#selection-reset').click();for(const i of [2,0,5,1])await page.locator('.shot-choice').nth(i).click();
  const colors=await page.locator('.shot-choice canvas').evaluateAll(canvases=>[2,0,5,1].map(i=>{const c=canvases[i];return Array.from(c.getContext('2d').getImageData(Math.floor(c.width*.2),Math.floor(c.height*.15),1,1).data).slice(0,3);}));
  await page.screenshot({path:info.outputPath('six-shot-selection.png')});
  const response=page.waitForResponse(r=>r.url().endsWith('/api/photos')&&r.request().method()==='POST');await page.locator('#selection-confirm').click();await expect(page.locator('#processing-screen')).toBeVisible();
  const stills=await page.evaluate(()=>window.__capturedStills.map(c=>c.width));if(stills.length===6){expect(stills[3]).toBe(0);expect(stills[4]).toBe(0);}await expect(page.locator('.shot-choice')).toHaveCount(0);
  const data=await(await response).json();await expect(page.locator('#result-screen')).toBeVisible({timeout:25000});
  const photo=await page.locator('#result-image').evaluate(async image=>{await image.decode();const c=document.createElement('canvas');c.width=image.naturalWidth;c.height=image.naturalHeight;const ctx=c.getContext('2d');ctx.drawImage(image,0,0);const g=(await import('/js/compositor.js')).geometry('postcard');return {size:[c.width,c.height],colors:g.slots.map(s=>Array.from(ctx.getImageData(Math.floor(s.x+g.photoWidth*.2),Math.floor(s.y+g.photoHeight*.15),1,1).data).slice(0,3))};});
  expect(photo.size).toEqual([1800,1200]);photo.colors.forEach((rgb,i)=>rgb.forEach((c,j)=>expect(Math.abs(c-colors[i][j])).toBeLessThan(4)));
  if(await canRecord(page)){
    const actual=await page.evaluate(async url=>{const meta=await(await fetch('/api/photos/'+url.split('/').at(-1))).json();const v=document.createElement('video');v.muted=true;v.src=meta.videoUrl;await new Promise((resolve,reject)=>{v.onloadeddata=resolve;v.onerror=reject;});await v.play();v.pause();await new Promise(resolve=>{v.onseeked=resolve;v.currentTime=1;});const c=document.createElement('canvas');c.width=v.videoWidth;c.height=v.videoHeight;const ctx=c.getContext('2d');ctx.drawImage(v,0,0);const g=(await import('/js/compositor.js')).geometry('postcard'),scale=c.width/g.width;return {size:[c.width,c.height],colors:g.slots.map(s=>Array.from(ctx.getImageData(Math.floor((s.x+g.photoWidth*.2)*scale),Math.floor((s.y+g.photoHeight*.15)*scale),1,1).data).slice(0,3))};},data.url);
    expect(actual.size).toEqual([960,640]);actual.colors.forEach((rgb,i)=>rgb.forEach((c,j)=>expect(Math.abs(c-colors[i][j])).toBeLessThan(20)));
  }
  await page.screenshot({path:info.outputPath('postcard-result.png')});await page.locator('#next-team').click();await openSettings(page);await expect(page.locator('#team-count')).toHaveText('오늘/누적 이용 팀 수: 1팀');await page.locator('#counter-reset').click();await expect(page.locator('#team-count')).toHaveText('오늘/누적 이용 팀 수: 0팀');
});

test('operator test mode completes locally without issuing a QR or counting a real team',async({page},info)=>{
  test.setTimeout(120000);await syntheticCamera(page);await pair(page);await openSettings(page);await page.locator('#setting-test-mode').selectOption('true');await page.getByRole('button',{name:'설정 저장',exact:true}).click();await expect(page.locator('#settings-dialog')).toBeHidden();
  let uploads=0;page.on('request',req=>{if(req.method()==='POST'&&/\/api\/(photos|videos)/.test(req.url()))uploads++;});
  await design(page,'zigzag');await chooseCamera(page);await page.locator('#capture-start').click();await expect(page.locator('#result-screen')).toBeVisible({timeout:55000});await expect(page.locator('#result-ready-note')).toHaveText('테스트 모드 (QR 미발급)');await expect(page.locator('#qr-area')).toBeHidden();expect(uploads).toBe(0);
  await page.screenshot({path:info.outputPath('test-mode-result.png')});await page.locator('#next-team').click();await openSettings(page);await expect(page.locator('#team-count')).toHaveText('오늘/누적 이용 팀 수: 0팀');
});

test('five format cards and independent background-design controls fit the compact kiosk',async({page},info)=>{
  await syntheticCamera(page);await pair(page);await welcome(page);await page.setViewportSize({width:932,height:600});await expect(page.locator('.layout-option')).toHaveCount(5);await noOverflow(page);await page.screenshot({path:info.outputPath('five-layouts.png')});
  for(const layout of ['strip','grid','zigzag','poster','postcard']){
    await page.locator(`[data-layout=${layout}]`).click();await page.locator('#shape-next').click();await page.getByRole('button',{name:'스카이 블루',exact:true}).click();await page.locator('[data-overlay=comic]').click();await expect(page.getByRole('button',{name:'스카이 블루',exact:true})).toHaveAttribute('aria-pressed','true');await noOverflow(page);await expect(page.locator('#design-preview')).toBeInViewport({ratio:1});
    await page.locator('#frame-next').click();if(layout==='poster')await expect(page.locator('[data-date-position=top-center]')).toHaveAttribute('aria-pressed','true');
    await page.locator('[data-caption-font=serif]').click();await page.locator('.message-presets button').first().click();await expect(page.locator('#message-clear')).toBeVisible();await page.locator('#message-clear').click();await expect(page.locator('#message')).toHaveValue('');await noOverflow(page);
    if(layout==='postcard')await page.screenshot({path:info.outputPath('postcard-caption.png')});await page.locator('#message-back').click();await page.locator('#frame-back').click();
  }
});

storageTest('frame management stores Blobs and keeps the selected background for a complete custom design',async({page},info)=>{
  test.setTimeout(120000);
  await syntheticCamera(page);await page.goto('/');await openSettings(page);await expect(page.locator('#setting-capture-mode')).toHaveValue('pick6');
  await page.getByRole('tab',{name:'우리 반 프레임'}).click();await page.locator('#setting-frame-caption').uncheck();await page.locator('#setting-frame').setInputFiles(path.resolve('public/templates/strip-overlay.png'));await expect(page.locator('.custom-frame-chip')).toHaveCount(1);
  await page.getByRole('button',{name:'설정 저장',exact:true}).click();await expect(page.locator('#settings-dialog')).toBeHidden();
  await design(page,'strip','클래식 블랙');await page.locator('#message-back').click();await page.getByRole('button',{name:'strip-overlay',exact:true}).click();await expect(page.getByRole('button',{name:'클래식 블랙',exact:true})).toHaveAttribute('aria-pressed','true');await page.locator('#frame-next').click();await expect(page.locator('#caption-note')).toContainText('완성형 프레임');await expect(page.locator('.caption-highlight')).toBeHidden();
  await page.reload();await openSettings(page);await page.getByRole('tab',{name:'우리 반 프레임'}).click();await expect(page.locator('.frame-caption-toggle input')).not.toBeChecked();await page.screenshot({path:info.outputPath('frame-blob-settings.png')});
  const stored=await page.evaluate(async()=>{const db=await new Promise(resolve=>{const r=indexedDB.open('school-photobooth',2);r.onsuccess=()=>resolve(r.result);});const frames=await new Promise(resolve=>{const r=db.transaction('frames').objectStore('frames').getAll();r.onsuccess=()=>resolve(r.result);});db.close();return frames.map(f=>({blob:f.blob instanceof Blob,data:'data'in f,showCaption:f.showCaption}));});expect(stored).toEqual([{blob:true,data:false,showCaption:false}]);
});

test('six-shot selection expires after 120 idle seconds and discards all still canvases',async({page})=>{
  test.setTimeout(90000);await page.clock.install();await syntheticCamera(page);await pair(page);await openSettings(page);await page.locator('#setting-capture-mode').selectOption('pick6');await page.getByRole('button',{name:'설정 저장',exact:true}).click();await expect(page.locator('#settings-dialog')).toBeHidden();
  await design(page);await chooseCamera(page);await page.locator('#capture-start').click();await expect(page.locator('#select-screen')).toBeVisible({timeout:45000});
  await page.evaluate(()=>window.__selectionCanvases=[...document.querySelectorAll('.shot-choice canvas')]);await page.clock.pauseAt(await page.evaluate(()=>Date.now()+5000));
  const remaining=await page.locator('body').evaluate(el=>Number(el.dataset.idleExpiresAt)-Date.now());await page.clock.fastForward(remaining);await expect(page.locator('#welcome-screen')).toBeVisible();expect(await page.evaluate(()=>window.__selectionCanvases.every(c=>c.width===0))).toBe(true);expect(await page.evaluate(()=>window.__stoppedTracks)).toBe(0);await expect(page.locator('.shot-choice')).toHaveCount(0);
});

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
  expect((guide.top+guide.height/2)/guide.paper).toBeCloseTo(1628/1800,2);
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
  await page.locator('#result-ready-note').evaluate(el=>el.hidden=true);
  await page.screenshot({path:info.outputPath('compact-ready-warning.png')});
  const deadline=Number(await page.locator('#result-screen').getAttribute('data-expires-at'));
  await page.locator('#result-extend').click();
  expect(Number(await page.locator('#result-screen').getAttribute('data-expires-at'))).toBe(deadline+30000);
  await expect(page.locator('#result-timeout')).toBeHidden(); await expect(page.locator('#result-ready-note')).toBeVisible();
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
    await expect(phone.getByRole('tab',{name:'타임랩스 영상',exact:true})).toBeVisible();
    await phone.getByRole('tab',{name:'타임랩스 영상',exact:true}).click();
    await expect(phone.locator('#pickup-video-section h2')).toBeInViewport();
    await expect(phone.getByRole('tab',{name:'타임랩스 영상',exact:true})).toHaveAttribute('aria-selected','true');
    await expect(phone.locator('#pickup-photo-section')).toBeHidden();
    await expect(phone.locator('#pickup-video')).toBeVisible({timeout:10000});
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
    await phone.getByRole('tab',{name:'사진',exact:true}).click();
    await expect(phone.locator('#pickup-video-section')).toBeHidden();
    await expect(phone.locator('#pickup-image')).toBeVisible();
  } else await expect(phone.locator('#pickup-media-nav')).toBeHidden();
  await phone.close(); await page.locator('#next-team').click(); await expect(page.locator('#welcome-screen')).toBeVisible();
  expect(await page.evaluate(() => window.__stoppedTracks)).toBe(0); expect(errors).toEqual([]);
});

test('live filter selection waits for start and fits landscape iPads without changing the camera crop',async ({page},info) => {
  await syntheticCamera(page); await pair(page); await design(page); await chooseCamera(page);
  await expect(page.locator('#filter-options button')).toHaveCount(6);
  await expect(page.locator('#camera-back')).toHaveText('이전');
  const filters=await page.locator('#filter-options').boundingBox(),actions=await page.locator('.capture-actions').boundingBox();
  expect(filters.y+filters.height).toBeLessThan(actions.y);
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
    for (const id of ['natural','peach','cool','iphone6s','vintage','mono']) {
      await page.locator(`#filter-options [data-filter="${id}"]`).click();
      await expect(page.locator('#camera-filtered')).toHaveAttribute('data-filter',id);
      await expect(page.locator(`#filter-options [data-filter="${id}"]`)).toHaveAttribute('aria-pressed','true');
      const selected = page.locator(`#filter-options [data-filter="${id}"]`);
      await expect(selected).toHaveCSS('background-color','rgba(255, 255, 255, 0.18)');
      expect(await selected.evaluate(el => getComputedStyle(el).color)).toBe('rgb(255, 255, 255)');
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

storageTest('grid capture keeps its frame and recovers photo and movie upload before revealing results',async ({page},info) => {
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
  for (const [index,layout] of ['strip','grid','zigzag','poster','postcard'].entries()) {
    await page.locator(`[data-guide-layout="${layout}"]`).click();
    await expect(page.locator('#frame-guide-dialog')).toBeVisible();
    await expect(page.locator('#frame-guide-title')).toBeFocused();
    expect(new URL(page.url()).pathname).toBe('/');
    await expect.poll(() => page.locator('#frame-guide-image').evaluate(image => image.naturalWidth)).toBe(layout === 'strip' ? 600 : layout==='postcard'?1800:1200);
    const [download]=await Promise.all([page.waitForEvent('download'),page.locator('#frame-guide-download').click()]);expect(download.suggestedFilename()).toBe(`${layout}-frame.svg`);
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

test('message chips, keyboard filter selection and both abort controls return to a clean preview',async({page},info)=>{
  const errors=errorsOn(page);await syntheticCamera(page);await pair(page);await design(page);
  await page.getByRole('button',{name:'오늘의 레전드',exact:true}).click();
  await expect(page.locator('#message')).toHaveValue('오늘의 레전드');await expect(page.locator('#message-count')).toHaveText('7 / 20');
  await page.locator('#message').focus();await page.keyboard.press('Enter');
  await expect(page.locator('#design-screen')).toBeVisible();
  await chooseCamera(page); await page.keyboard.press('ArrowRight');
  if(await page.locator('#camera-filtered').getAttribute('data-render-state')==='active') {
    await expect(page.locator('#filter-options [data-filter=peach]')).toHaveAttribute('aria-pressed','true');
    await page.keyboard.press('ArrowLeft');await expect(page.locator('#filter-options [data-filter=natural]')).toHaveAttribute('aria-pressed','true');
  } else await expect(page.locator('#filter-options button:disabled')).toHaveCount(6);
  await page.keyboard.press('Space');await expect(page.locator('#capture-abort')).toBeVisible();
  await page.keyboard.press('Escape');await expect(page.locator('#capture-start')).toBeVisible();
  await expect(page.locator('#camera-intro')).toBeHidden();await expect(page.locator('#capture-freeze')).toBeHidden();
  await page.keyboard.press('Enter');await expect(page.locator('#countdown')).toHaveText('5');
  await page.locator('#capture-abort').click();await expect(page.locator('#capture-start')).toBeVisible();
  // Let the invalidated loop wake up; it must not overwrite the new ready state.
  await page.waitForTimeout(1100);await expect(page.locator('body')).toHaveAttribute('data-capture-state','ready');
  expect(await page.evaluate(()=>window.__stoppedTracks)).toBe(0);expect(await page.evaluate(()=>window.__cameraCalls)).toBe(1);
  await page.screenshot({path:info.outputPath('six-filter-controls.png')});expect(errors).toEqual([]);
});

test('unpaired status stays subtle and operator app update activates a waiting worker',async({page})=>{
  await page.addInitScript(()=>{
    const events=new EventTarget();
    const registration={installing:null,waiting:{postMessage(message){localStorage.setItem('test-update-message',message.type);events.dispatchEvent(new Event('controllerchange'));}},async update(){localStorage.setItem('test-update-called','yes');}};
    Object.defineProperty(navigator,'serviceWorker',{configurable:true,value:{register:async()=>registration,getRegistration:async()=>registration,addEventListener:events.addEventListener.bind(events),removeEventListener:events.removeEventListener.bind(events)}});
  });
  await page.goto('/');await expect(page.locator('#hero-stage')).not.toHaveAttribute('data-render-state','initializing');
  await expect(page.locator('.unpaired-dot')).toBeVisible();
  expect(await page.locator('.unpaired-dot').evaluate(el=>[el.clientWidth,el.clientHeight])).toEqual([6,6]);
  await openSettings(page);await expect(page.locator('#app-version')).toHaveText('v2.4');
  await Promise.all([page.waitForEvent('load'),page.locator('#app-update').click()]);
  expect(await page.evaluate(()=>localStorage.getItem('test-update-called'))).toBe('yes');
  expect(await page.evaluate(()=>localStorage.getItem('test-update-message'))).toBe('SKIP_WAITING');
  const worker=await (await page.request.get('/sw.js')).text();
  expect(worker).toContain('four-shots-shell-v14');expect(worker).toContain('/js/direct-upload.js');expect(worker).toContain('/camera.html');expect(worker).toContain('/js/remote-camera.js');expect(worker).toContain('/templates/strip-frame.svg');expect(worker).toContain('/templates/grid-frame.svg');
});
