// Recognized Vercel Express entry point. Never writes runtime state to disk.
import express from 'express';
import { createApp } from './server/app.js';
import { selectCloudStorage } from './server/storage.js';
import { waitUntil } from '@vercel/functions';

const app = express();
let initialization;
app.use(async (request, response, next) => {
  try {
    if (!initialization) initialization = initialize().catch(error => { initialization = null; throw error; });
    const runtime = await initialization;
    runtime.app(request, response, next);
  } catch (error) {
    console.error('Vercel configuration:', error.message);
    response.status(503).set('Cache-Control', 'no-store').json({
      error: 'Vercel 운영 환경 설정을 확인해 주세요. BOOTH_PIN, SESSION_SECRET과 무료 저장소(SUPABASE_URL, SUPABASE_SECRET_KEY) 설정이 필요해요.',
      code: 'SERVER_CONFIG_ERROR'
    });
  }
});
async function initialize() {
  const { BOOTH_PIN, SESSION_SECRET, PUBLIC_URL, PHOTO_TTL_HOURS } = process.env;
  if (!BOOTH_PIN || BOOTH_PIN.length < 6) throw new Error('BOOTH_PIN must have at least 6 characters.');
  if (!SESSION_SECRET || SESSION_SECRET.length < 32) throw new Error('SESSION_SECRET must have at least 32 characters.');
  const ttlMs = Number(PHOTO_TTL_HOURS || 24) * 3600000;
  const storage = await selectCloudStorage(process.env, { ttlMs });
  return createApp({ storage, pin: BOOTH_PIN, secret: SESSION_SECRET, publicUrl: PUBLIC_URL || '', ttlMs, trustProxy: true, scheduleBackground: waitUntil });
}
export default app;
