import { mkdir, readFile, writeFile, readdir, unlink, rename } from 'node:fs/promises';
import { createHash, randomBytes } from 'node:crypto';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { supabaseStorage } from './supabase-storage.js';

export { supabaseStorage };

const TOKEN = /^[a-f0-9]{64}$/;
const SIGNAL_KEY = /^[a-f0-9]{32}-(meta|claim|box-host|box-sender)$/;
export const videoExtension = type => type === 'video/mp4' ? 'mp4' : 'webm';
function assertSignalKey(key) {
  if (typeof key !== 'string' || !SIGNAL_KEY.test(key)) throw Object.assign(new Error('신호 키 형식이 올바르지 않아요.'), { status: 400 });
  return key;
}
const sha256Hex = value => createHash('sha256').update(value).digest('hex');
function sendVideoBytes(bytes, request, response) {
  response.set('Accept-Ranges','bytes');
  if (request.method === 'HEAD') return response.set('Content-Length', String(bytes.length)).status(200).end();
  const range = request.get('range');
  if (!range) return response.set('Content-Length',String(bytes.length)).send(bytes);
  const match = /^bytes=(\d*)-(\d*)$/.exec(range);
  if (!match || (!match[1] && !match[2])) return response.status(416).set('Content-Range',`bytes */${bytes.length}`).end();
  const start = match[1] ? Number(match[1]) : Math.max(0,bytes.length-Number(match[2]));
  const end = match[1] && match[2] ? Math.min(Number(match[2]),bytes.length-1) : bytes.length-1;
  if (start >= bytes.length || start > end) return response.status(416).set('Content-Range',`bytes */${bytes.length}`).end();
  response.status(206).set({'Content-Range':`bytes ${start}-${end}/${bytes.length}`,'Content-Length':String(end-start+1)}).send(bytes.subarray(start,end+1));
}
export async function fileStorage(dataDir) {
  const directory = path.join(dataDir, 'photos');
  const signalingDir = path.join(dataDir, 'signaling');
  await mkdir(directory, { recursive: true, mode: 0o700 });
  await mkdir(signalingDir, { recursive: true, mode: 0o700 });
  const filename = (id, extension) => path.join(directory, `${id}.${extension}`);
  const signalFile = key => path.join(signalingDir, `${assertSignalKey(key)}.json`);
  const signalLocks = new Map();
  function withSignalLock(key, task) {
    const previous = signalLocks.get(key) || Promise.resolve();
    const current = previous.catch(() => {}).then(task);
    signalLocks.set(key, current);
    current.finally(() => { if (signalLocks.get(key) === current) signalLocks.delete(key); });
    return current;
  }
  return {
    mode: 'file',
    imagePath: id => `photos/${id}.png`,
    videoPath: (id, type) => `photos/${id}.${videoExtension(type)}`,
    async readMetadata(id) {
      try { return JSON.parse(await readFile(filename(id, 'json'), 'utf8')); }
      catch (error) { if (error.code === 'ENOENT') return null; throw error; }
    },
    async readImage(id) {
      try { return await readFile(filename(id, 'png')); }
      catch (error) { if (error.code === 'ENOENT') return null; throw error; }
    },
    async readVideo(id, type) {
      try { return await readFile(filename(id, videoExtension(type))); }
      catch (error) { if (error.code === 'ENOENT') return null; throw error; }
    },
    async save(id, bytes, metadata) {
      await writeFile(filename(id, 'png'), bytes, { mode: 0o600 });
      await this.saveMetadata(id, metadata);
    },
    async saveMetadata(id, metadata) { await writeFile(filename(id, 'json'), JSON.stringify(metadata), { mode: 0o600 }); },
    async saveVideo(id, bytes, type) { await writeFile(filename(id,videoExtension(type)),bytes,{mode:0o600}); },
    async removeVideo(id,type) { await unlink(filename(id,videoExtension(type))).catch(error=>{if(error.code!=='ENOENT')throw error;}); },
    async removeStagingObject(objectPath) {
      const match = /^photos\/([a-f0-9]{64})\.(png|mp4|webm)$/.exec(String(objectPath || ''));
      if (!match) return;
      await unlink(filename(match[1], match[2])).catch(error => { if (error.code !== 'ENOENT') throw error; });
    },
    async sendVideo(id, type, request, response) { sendVideoBytes(await readFile(filename(id,videoExtension(type))),request,response); },
    async remove(id) {
      await Promise.all(['png', 'json', 'mp4', 'webm'].map(extension => unlink(filename(id, extension)).catch(error => { if (error.code !== 'ENOENT') throw error; })));
    },
    async sendImage(id, response) { response.sendFile(filename(id, 'png'), { dotfiles: 'allow' }); },
    async listIds() { return (await readdir(directory)).filter(name => name.endsWith('.json') && TOKEN.test(name.slice(0, -5))).map(name => name.slice(0, -5)); },
    async claimArchiveLease(id, { now = Date.now(), leaseMs = 60000 } = {}) {
      return withSignalLock(`lease-${id}`, async () => {
        const meta = await this.readMetadata(id);
        if (!meta || (Number(meta.archiveLeaseUntil) || 0) > now) return false;
        await this.saveMetadata(id, { ...meta, archiveStatus: 'archiving', archiveLeaseUntil: now + leaseMs });
        return true;
      });
    },
    async listPendingArchives({ now = Date.now(), limit = 10 } = {}) {
      const ids = await this.listIds();
      const pending = [];
      for (const id of ids) {
        const meta = await this.readMetadata(id);
        if (!meta || meta.expiresAt <= now) continue;
        if (['pending', 'failed'].includes(meta.archiveStatus) && (Number(meta.archiveLeaseUntil) || 0) <= now) {
          pending.push({ id, meta });
          if (pending.length >= limit) break;
        }
      }
      return pending;
    },
    async recordDownload(id, kind) {
      const meta = await this.readMetadata(id).catch(() => null);
      if (!meta) return;
      const field = kind === 'video' ? 'downloadVideoCount' : 'downloadPhotoCount';
      await this.saveMetadata(id, { ...meta, [field]: (Number(meta[field]) || 0) + 1 }).catch(() => {});
    },
    async getOpsSummary({ todayStartMs, now = Date.now() } = {}) {
      const ids = await this.listIds();
      let todayTeams = 0, activeTeams = 0, totalFinalPhotoBytes = 0, totalFinalVideoBytes = 0;
      let pendingArchiveCount = 0, failedArchiveCount = 0, archivedCount = 0, approxTransferBytes = 0, measuredTeams = 0;
      for (const id of ids) {
        const meta = await this.readMetadata(id);
        if (!meta) continue;
        const pBytes = Number(meta.photoBytes) || 0;
        const vBytes = Number(meta.videoBytes) || 0;
        if (todayStartMs && (Number(meta.createdAt) || 0) >= todayStartMs) todayTeams += 1;
        if ((Number(meta.expiresAt) || 0) > now) activeTeams += 1;
        totalFinalPhotoBytes += pBytes;
        totalFinalVideoBytes += vBytes;
        if (pBytes > 0) measuredTeams += 1;
        const status = meta.archiveStatus || 'local';
        if (status === 'pending' || status === 'archiving') pendingArchiveCount += 1;
        else if (status === 'failed') failedArchiveCount += 1;
        else if (status === 'archived') archivedCount += 1;
        approxTransferBytes += pBytes * (Number(meta.downloadPhotoCount) || 0) + vBytes * (Number(meta.downloadVideoCount) || 0);
      }
      return {
        migration002Applied: true,
        todayTeams,
        activeTeams,
        totalTeamsRecorded: ids.length,
        totalFinalPhotoBytes,
        totalFinalVideoBytes,
        avgBytesPerTeam: measuredTeams > 0 ? Math.round((totalFinalPhotoBytes + totalFinalVideoBytes) / measuredTeams) : 0,
        pendingArchiveCount,
        failedArchiveCount,
        archivedCount,
        approxTransferBytes
      };
    },
    async readSignalDoc(key) {
      try {
        const raw = await readFile(signalFile(key));
        return { data: JSON.parse(raw.toString('utf8')), etag: sha256Hex(raw) };
      } catch (error) { if (error.code === 'ENOENT') return null; throw error; }
    },
    async createSignalDoc(key, data) {
      const target = signalFile(key);
      return withSignalLock(key, async () => {
        const payload = Buffer.from(JSON.stringify(data), 'utf8');
        await writeFile(target, payload, { flag: 'wx', mode: 0o600 });
        return { etag: sha256Hex(payload) };
      });
    },
    async writeSignalDoc(key, data, { ifMatch } = {}) {
      const target = signalFile(key);
      return withSignalLock(key, async () => {
        if (ifMatch) {
          let current;
          try { current = await readFile(target); }
          catch (error) { if (error.code === 'ENOENT') throw Object.assign(new Error('Signal conflict'), { code: 'CONFLICT' }); throw error; }
          if (sha256Hex(current) !== ifMatch) throw Object.assign(new Error('Signal conflict'), { code: 'CONFLICT' });
        }
        const payload = Buffer.from(JSON.stringify(data), 'utf8');
        const temp = `${target}.${randomBytes(6).toString('hex')}.tmp`;
        await writeFile(temp, payload, { mode: 0o600 });
        try { await rename(temp, target); }
        catch (error) {
          await unlink(temp).catch(() => {});
          if (error.code === 'EPERM' || error.code === 'EACCES') await writeFile(target, payload, { mode: 0o600 });
          else throw error;
        }
        return { etag: sha256Hex(payload) };
      });
    },
    async removeSignalDocs(keys) {
      const valid = keys.filter(key => typeof key === 'string' && SIGNAL_KEY.test(key));
      await Promise.all(valid.map(key => unlink(signalFile(key)).catch(error => { if (error.code !== 'ENOENT') throw error; })));
    },
    async listSignalKeys() {
      try { return (await readdir(signalingDir)).filter(name => name.endsWith('.json') && SIGNAL_KEY.test(name.slice(0, -5))).map(name => name.slice(0, -5)); }
      catch (error) { if (error.code === 'ENOENT') return []; throw error; }
    }
  };
}

export async function blobStorage({ token = process.env.BLOB_READ_WRITE_TOKEN, ttlMs = 86400000 } = {}) {
  const {
    get,
    put,
    del,
    BlobError,
    BlobAccessError,
    BlobStoreSuspendedError,
    BlobStoreNotFoundError,
    BlobServiceRateLimited,
    BlobServiceNotAvailable,
    BlobPreconditionFailedError,
    BlobRequestAbortedError
  } = await import('@vercel/blob');
  if (!token) throw new Error('BLOB_READ_WRITE_TOKEN is required. Connect a private Vercel Blob store.');
  const options = { token, access: 'private', addRandomSuffix: false, allowOverwrite: true, cacheControlMaxAge: 60, ttlDays: Math.max(1, Math.ceil(ttlMs / 86400000)) };
  const filename = (id, extension) => `photos/${id}.${extension}`;
  const signalPath = key => `signaling/${assertSignalKey(key)}.json`;
  function mapBlobError(error) {
    if (!error || error.status) return error;
    if (BlobStoreSuspendedError && error instanceof BlobStoreSuspendedError) {
      return Object.assign(new Error('Vercel Blob 저장소가 일시 정지되었어요(무료 한도 초과 등). Vercel 대시보드 → Storage → Blob 상태를 확인해 주세요.'), { status: 503, code: 'BLOB_STORE_SUSPENDED' });
    }
    if (BlobServiceRateLimited && error instanceof BlobServiceRateLimited) {
      return Object.assign(new Error('저장소 요청이 잠시 집중되었어요. 잠시 후 다시 시도해 주세요.'), { status: 429, code: 'BLOB_RATE_LIMITED', ...(error.retryAfter ? { retryAfter: error.retryAfter } : {}) });
    }
    if (BlobAccessError && error instanceof BlobAccessError) {
      return Object.assign(new Error('Vercel Blob 저장소 인증 또는 접근 권한을 확인해 주세요(BLOB_READ_WRITE_TOKEN).'), { status: 503, code: 'BLOB_ACCESS_DENIED' });
    }
    if (BlobStoreNotFoundError && error instanceof BlobStoreNotFoundError) {
      return Object.assign(new Error('연결된 Vercel Blob 저장소를 찾지 못했어요. Vercel 프로젝트의 Blob 연결을 확인해 주세요.'), { status: 503, code: 'BLOB_STORE_NOT_FOUND' });
    }
    if (BlobServiceNotAvailable && error instanceof BlobServiceNotAvailable) {
      return Object.assign(new Error('Vercel Blob 저장소에 일시적으로 연결할 수 없어요. 잠시 후 다시 시도해 주세요.'), { status: 503, code: 'BLOB_UNAVAILABLE' });
    }
    if (BlobRequestAbortedError && error instanceof BlobRequestAbortedError) {
      return Object.assign(new Error('저장소 요청이 중단되었어요. 다시 시도해 주세요.'), { status: 503, code: 'BLOB_ABORTED' });
    }
    if (BlobError && error instanceof BlobError) {
      const msg = error.message || '';
      if (/private|public/i.test(msg)) {
        return Object.assign(new Error('Vercel Blob 저장소가 Private 모드로 연결되어 있는지 Vercel 대시보드에서 확인해 주세요.'), { status: 503, code: 'BLOB_ACCESS_MODE_MISMATCH' });
      }
      if (/suspended/i.test(msg)) {
        return Object.assign(new Error('Vercel Blob 저장소가 일시 정지되었어요(무료 한도 초과 등). Vercel 대시보드 → Storage → Blob 상태를 확인해 주세요.'), { status: 503, code: 'BLOB_STORE_SUSPENDED' });
      }
      if (/\b429\b|rate.?limit/i.test(msg)) {
        return Object.assign(new Error('저장소 요청이 잠시 집중되었어요. 잠시 후 다시 시도해 주세요.'), { status: 429, code: 'BLOB_RATE_LIMITED' });
      }
      if (/\b403\b|\b401\b|forbidden|unauthorized/i.test(msg)) {
        return Object.assign(new Error('Vercel Blob 저장소 인증 또는 접근 권한을 확인해 주세요(BLOB_READ_WRITE_TOKEN).'), { status: 503, code: 'BLOB_ACCESS_DENIED' });
      }
      return Object.assign(new Error('Vercel Blob 저장소 처리 중 오류가 발생했어요. 잠시 후 다시 시도하거나 Vercel Blob 상태를 확인해 주세요.'), { status: 503, code: 'BLOB_STORAGE_ERROR' });
    }
    return error;
  }
  async function putSignal(key, data, { allowOverwrite, ifMatch, useTtl = false } = {}) {
    const pathname = signalPath(key);
    const body = JSON.stringify(data);
    const baseOptions = {
      token,
      access: 'private',
      addRandomSuffix: false,
      allowOverwrite,
      ...(ifMatch ? { ifMatch } : {}),
      cacheControlMaxAge: 60,
      ...(useTtl ? { ttlDays: 1 } : {}),
      contentType: 'application/json'
    };
    try {
      return await put(pathname, body, baseOptions);
    } catch (error) {
      const isPrecondition = (BlobPreconditionFailedError && error instanceof BlobPreconditionFailedError) || error?.name === 'BlobPreconditionFailedError';
      if (!isPrecondition && BlobError && error instanceof BlobError && ((useTtl && /ttl/i.test(error.message || '')) || /cache.?control|max.?age/i.test(error.message || ''))) {
        const { ttlDays: _ttl, cacheControlMaxAge: _maxAge, ...minimalOptions } = baseOptions;
        return await put(pathname, body, minimalOptions);
      }
      throw error;
    }
  }
  async function read(id, extension) {
    try { return await get(filename(id, extension), { access: 'private', token, useCache: false }); }
    catch (error) { throw mapBlobError(error); }
  }
  return {
    mode: 'blob', token,
    imagePath: id => filename(id, 'png'),
    videoPath: (id,type) => filename(id,videoExtension(type)),
    ttlDays: options.ttlDays,
    async readMetadata(id) {
      const result = await read(id, 'json');
      return result?.statusCode === 200 ? new Response(result.stream).json() : null;
    },
    async readImage(id) {
      const result = await read(id, 'png');
      return result?.statusCode === 200 ? Buffer.from(await new Response(result.stream).arrayBuffer()) : null;
    },
    async readVideo(id,type) {
      const result = await read(id,videoExtension(type));
      return result?.statusCode === 200 ? Buffer.from(await new Response(result.stream).arrayBuffer()) : null;
    },
    async save(id, bytes, metadata) {
      try { await put(filename(id, 'png'), bytes, { ...options, contentType: 'image/png' }); }
      catch (error) { throw mapBlobError(error); }
      await this.saveMetadata(id, metadata);
    },
    async saveMetadata(id, metadata) {
      try { await put(filename(id, 'json'), JSON.stringify(metadata), { ...options, contentType: 'application/json' }); }
      catch (error) { throw mapBlobError(error); }
    },
    async saveVideo(id,bytes,type) {
      try { await put(filename(id,videoExtension(type)),bytes,{...options,contentType:type}); }
      catch (error) { throw mapBlobError(error); }
    },
    async removeVideo(id,type) {
      try { await del(filename(id,videoExtension(type)),{token}); }
      catch (error) { throw mapBlobError(error); }
    },
    async sendVideo(id,type,request,response) {
      const bytes = await this.readVideo(id,type);
      if (!bytes) return response.status(404).end();
      sendVideoBytes(bytes,request,response);
    },
    async remove(id) {
      try { await del(['png','json','mp4','webm'].map(extension => filename(id,extension)), { token }); }
      catch (error) { throw mapBlobError(error); }
    },
    async sendImage(id, response) {
      const result = await read(id, 'png');
      if (!result || result.statusCode !== 200) return response.status(404).end();
      await pipeline(Readable.fromWeb(result.stream), response);
    },
    // Native Blob TTL deletes abandoned uploads too. No in-process timers on Vercel.
    async listIds() { return []; },
    async readSignalDoc(key) {
      try {
        const result = await get(signalPath(key), { access: 'private', token, useCache: false });
        return result?.statusCode === 200 ? { data: await new Response(result.stream).json(), etag: result.blob.etag } : null;
      } catch (error) { throw mapBlobError(error); }
    },
    async createSignalDoc(key, data) {
      try {
        // Apply native 1-day TTL only on room metadata to avoid doubling Hobby Advanced Ops on every signal write.
        const result = await putSignal(key, data, { allowOverwrite: false, useTtl: key.endsWith('-meta') });
        return { etag: result.etag };
      } catch (error) {
        if ((BlobPreconditionFailedError && error instanceof BlobPreconditionFailedError) || error?.name === 'BlobPreconditionFailedError' || /already exists|allowOverwrite|409/i.test(error?.message || '')) throw Object.assign(new Error('Already exists'), { code: 'EEXIST' });
        throw mapBlobError(error);
      }
    },
    async writeSignalDoc(key, data, { ifMatch } = {}) {
      try {
        const result = await putSignal(key, data, { allowOverwrite: true, ifMatch, useTtl: false });
        return { etag: result.etag };
      } catch (error) {
        if ((BlobPreconditionFailedError && error instanceof BlobPreconditionFailedError) || error?.name === 'BlobPreconditionFailedError' || /precondition|etag|ifMatch|412/i.test(error?.message || '')) throw Object.assign(new Error('Signal conflict'), { code: 'CONFLICT' });
        throw mapBlobError(error);
      }
    },
    async removeSignalDocs(keys) {
      const valid = keys.filter(key => typeof key === 'string' && SIGNAL_KEY.test(key));
      if (valid.length) await del(valid.map(signalPath), { token }).catch(error => { throw mapBlobError(error); });
    },
    async listSignalKeys() { return []; }
  };
}

export async function selectCloudStorage(env = process.env, { ttlMs = 86400000, fetchImpl } = {}) {
  const mode = String(env?.STORAGE_MODE || '').trim().toLowerCase();
  const supabaseUrl = env?.SUPABASE_URL;
  const supabaseKey = env?.SUPABASE_SECRET_KEY || env?.SUPABASE_SERVICE_ROLE_KEY;
  const hasSupabase = Boolean(supabaseUrl && supabaseKey);
  const hasBlob = Boolean(env?.BLOB_READ_WRITE_TOKEN);

  if (mode === 'supabase' || (!mode && hasSupabase)) {
    return supabaseStorage({
      url: supabaseUrl,
      key: supabaseKey,
      bucket: env?.SUPABASE_BUCKET || 'photobooth',
      ...(fetchImpl ? { fetchImpl } : {})
    });
  }
  if (mode === 'blob' || (!mode && hasBlob)) {
    return blobStorage({ token: env?.BLOB_READ_WRITE_TOKEN, ttlMs });
  }
  if (mode) {
    throw new Error(`Unsupported STORAGE_MODE "${mode}". Use "supabase" or "blob".`);
  }
  throw new Error('Configure SUPABASE_URL + SUPABASE_SECRET_KEY (recommended free tier) or BLOB_READ_WRITE_TOKEN.');
}
