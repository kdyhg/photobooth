import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { randomBytes, randomInt } from 'node:crypto';
import path from 'node:path';
import { createApp } from './app.js';
import { selectCloudStorage } from './storage.js';

const dataDir = path.resolve(process.env.DATA_DIR || './data');
await mkdir(dataDir, { recursive: true, mode: 0o700 });
async function persisted(name, generate) {
  const filename = path.join(dataDir, name);
  try { return (await readFile(filename, 'utf8')).trim(); }
  catch (error) {
    if (error.code !== 'ENOENT') throw error;
    const value = generate();
    try { await writeFile(filename, value, { flag: 'wx', mode: 0o600 }); return value; }
    catch (writeError) { if (writeError.code === 'EEXIST') return (await readFile(filename, 'utf8')).trim(); throw writeError; }
  }
}
const pin = process.env.BOOTH_PIN || await persisted('booth-pin.txt', () => String(randomInt(100000, 1000000)));
const secret = await persisted('session-secret.txt', () => randomBytes(32).toString('hex'));
const ttlMs = Number(process.env.PHOTO_TTL_HOURS || 24) * 3600000;
const storageMode = String(process.env.STORAGE_MODE || '').trim().toLowerCase();
const storage = storageMode === 'supabase' || storageMode === 'blob'
  ? await selectCloudStorage(process.env, { ttlMs })
  : undefined;
const { app, cleanup } = await createApp({ dataDir, storage, pin, secret, ttlMs, publicUrl: process.env.PUBLIC_URL || '', trustProxy: process.env.TRUST_PROXY === '1' });
await cleanup();
const cleanupTimer = setInterval(() => cleanup().catch(error => console.error('Photo cleanup failed:', error.code || error.name)), 60000);
cleanupTimer.unref();
const port = Number(process.env.PORT || 3000);
const server = app.listen(port, process.env.HOST || '0.0.0.0', () => {
  console.log(`Photo booth listening on ${process.env.PUBLIC_URL || `http://localhost:${port}`}`);
  if (!process.env.BOOTH_PIN) console.log(`Operating PIN: ${pin} (also saved in DATA_DIR/booth-pin.txt)`);
  console.log('Open booth settings on the iPad and pair with the operating PIN.');
});
function shutdown() { clearInterval(cleanupTimer); server.close(() => process.exit(0)); }
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
