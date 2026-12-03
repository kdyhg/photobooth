import { defineConfig } from '@playwright/test';
// Each browser exercises PIN pairing repeatedly; keep their real rate limits isolated.
const browsers = [{name:'chromium',port:3210},{name:'webkit',port:3211}];
export default defineConfig({
  testDir: './tests/browser',
  timeout: 60000,
  expect: { timeout: 10000 },
  fullyParallel: false,
  workers: 1,
  reporter: [['list']],
  // API fault injection must reach page.route, even after an app worker claims clients.
  use: { baseURL: 'http://localhost:3210', viewport: { width: 1180, height: 820 }, hasTouch: true, serviceWorkers: 'block', screenshot: 'only-on-failure', trace: 'retain-on-failure' },
  projects: browsers.map(({name,port})=>({name,use:{browserName:name,baseURL:`http://localhost:${port}`,...(name==='chromium'?{launchOptions:{args:['--disable-features=WebRtcHideLocalIpsWithMdns']}}:{})}})),
  webServer: browsers.map(({name,port})=>({ command: 'node server/index.js', url: `http://localhost:${port}/healthz`, reuseExistingServer: false, env: { PORT: String(port), HOST: '127.0.0.1', DATA_DIR: `./.test-data/${name}`, BOOTH_PIN: 'automated-test-pin', PUBLIC_URL: '', PHOTO_TTL_HOURS: '24', TRUST_PROXY: '1', WEBRTC_ICE_SERVERS: '[]', GOOGLE_CLIENT_ID:'', GOOGLE_CLIENT_SECRET:'', GOOGLE_REFRESH_TOKEN:'', GOOGLE_DRIVE_FOLDER_ID:'' }, timeout: 20000 }))
});
