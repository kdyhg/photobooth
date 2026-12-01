import { test as base, expect } from '@playwright/test';
import {rm,mkdtemp} from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
// Isolated trusted-proxy client addresses preserve production PIN rate limits.
export const test=base.extend({extraHTTPHeaders:async({},use,info)=>{
  let hash=0;for(const c of info.testId)hash=(hash*31+c.charCodeAt(0))>>>0;
  await use({'X-Forwarded-For':`198.18.${hash>>>8&255}.${hash&255}`});
}});
// Windows WebKit private contexts reject IDB Blobs. Normal profiles on a Unicode
// path also fail to retain native HTTP cookies, so use its ASCII TEMP directory.
export const storageTest=test.extend({context:async({playwright,browserName,baseURL,viewport,extraHTTPHeaders},use,info)=>{
  const prefix=path.join(path.resolve(os.tmpdir()),'photobooth-browser-'),profile=await mkdtemp(prefix);
  let context;
  try{context=await playwright[browserName].launchPersistentContext(profile,{headless:true,baseURL,viewport,hasTouch:true,serviceWorkers:'block',extraHTTPHeaders});await use(context);}
  finally{await context?.close().catch(()=>{});if(!path.resolve(profile).startsWith(prefix))throw new Error('Unexpected test profile path');await rm(profile,{recursive:true,force:true,maxRetries:3,retryDelay:100});}
}});

export async function syntheticCamera(page, { denied = false } = {}) {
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
        ctx.fillStyle = '#788292'; ctx.fillRect(0,0,1280,720); ctx.fillStyle = ['#cbd3df','#a43e45','#3b6cb8','#4d986a','#cf9d45','#9764c4','#329baf'][shot]; ctx.fillRect(160,80,960,560);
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
    window.__tones = [];
    const Audio = window.AudioContext || window.webkitAudioContext;
    window.__supportsAudio = !!Audio;
    if (Audio) {
      const resume = Audio.prototype.resume; Audio.prototype.resume = function (...args) { window.__audioResumes++; return resume.apply(this,args); };
      const oscillator=Audio.prototype.createOscillator;
      Audio.prototype.createOscillator=function(...args){const node=oscillator.apply(this,args),start=node.start.bind(node);node.start=(...args)=>{window.__tones.push(node.frequency.value);return start(...args);};return node;};
    }
  },{ denied });
}
export async function pair(page) {
  await page.goto('/');
  await page.evaluate(() => document.fonts.ready);
  await expect(page.locator('#hero-stage')).not.toHaveAttribute('data-render-state','initializing');
  await openSettings(page);
  await page.getByLabel('운영 PIN',{exact:true}).fill('automated-test-pin');
  const [response]=await Promise.all([page.waitForResponse(response=>response.url().endsWith('/api/pair')),page.getByRole('button',{name:'기기 연결',exact:true}).click()]);
  expect(response.status(),await response.text()).toBe(200);
  expect((await page.context().cookies()).some(cookie=>cookie.name==='booth_session'),'browser retains the pairing cookie').toBe(true);
  await expect(page.locator('#pair-status')).toContainText('연결되어');
  await page.locator('#setting-capture-mode').selectOption('quick4');
  await expect(page.locator('.unpaired-dot')).toBeHidden();
  await page.getByRole('tab',{name:'학교와 로고'}).click();
  await page.locator('#setting-school').fill('우리학교 학예회');
  await page.getByRole('button',{name:'설정 저장',exact:true}).click();
  await expect(page.locator('#settings-dialog')).toBeHidden();
}
export async function openSettings(page) {
  await expect(page.locator('#hero-stage')).not.toHaveAttribute('data-render-state','initializing');
  await expect(page.locator('#settings-open')).toBeEnabled();
  // Keep setup independent from host input latency; the dedicated hotspot test
  // separately exercises four/five real pointer clicks and consecutive-tap reset.
  await page.locator('#settings-open').evaluate(button=>{for(let i=0;i<5;i++)button.click();});
  await expect(page.locator('#settings-dialog')).toBeVisible();
}
export async function welcome(page) {
  await page.locator('#welcome-screen').click({position:{x:30,y:30}});
  await expect(page.locator('[data-design-step="1"]')).toBeVisible();
}
export async function design(page, layout = 'strip', frame = '클래식 화이트') {
  await welcome(page);
  await page.locator(`[data-layout="${layout}"]`).click();
  await page.locator('#shape-next').click();
  await page.getByRole('button',{name:frame,exact:true}).click();
  await page.locator('#frame-next').click();
}
export async function chooseCamera(page) {
  await page.locator('#design-next').click();
  await expect(page.locator('#capture-start')).toBeVisible();
  await expect(page.locator('#filter-controls')).toBeVisible();
}
export async function noOverflow(page) {
  expect(await page.evaluate(() => document.documentElement.scrollHeight <= innerHeight + 1 && document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true);
  for (const selector of ['#main','.design-subscreen:not([hidden])']) {
    const element = page.locator(selector);
    if (await element.count()) expect(await element.evaluate(el => el.scrollHeight <= el.clientHeight + 2 && el.scrollWidth <= el.clientWidth + 2)).toBe(true);
  }
}
export function errorsOn(page) { const errors = []; page.on('pageerror',error => errors.push(error.message)); return errors; }
export async function canRecord(page) {
  return page.evaluate(() => typeof window.MediaRecorder?.isTypeSupported === 'function' && !!HTMLCanvasElement.prototype.captureStream && ['video/mp4;codecs=avc1.42E01E','video/mp4','video/webm;codecs=vp8','video/webm'].some(type => MediaRecorder.isTypeSupported(type)));
}

