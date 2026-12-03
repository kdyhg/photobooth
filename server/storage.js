import { mkdir, readFile, writeFile, readdir, unlink, rename } from 'node:fs/promises';
import { createHash, randomBytes } from 'node:crypto';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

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
    async readMetadata(id) {
      try { return JSON.parse(await readFile(filename(id, 'json'), 'utf8')); }
      catch (error) { if (error.code === 'ENOENT') return null; throw error; }
    },
    async save(id, bytes, metadata) {
      await writeFile(filename(id, 'png'), bytes, { mode: 0o600 });
      await this.saveMetadata(id, metadata);
    },
    async saveMetadata(id, metadata) { await writeFile(filename(id, 'json'), JSON.stringify(metadata), { mode: 0o600 }); },
    async saveVideo(id, bytes, type) { await writeFile(filename(id,videoExtension(type)),bytes,{mode:0o600}); },
    async removeVideo(id,type) { await unlink(filename(id,videoExtension(type))).catch(error=>{if(error.code!=='ENOENT')throw error;}); },
    async sendVideo(id, type, request, response) { sendVideoBytes(await readFile(filename(id,videoExtension(type))),request,response); },
    async remove(id) {
      await Promise.all(['png', 'json', 'mp4', 'webm'].map(extension => unlink(filename(id, extension)).catch(error => { if (error.code !== 'ENOENT') throw error; })));
    },
    async sendImage(id, response) { response.sendFile(filename(id, 'png'), { dotfiles: 'allow' }); },
    async listIds() { return (await readdir(directory)).filter(name => name.endsWith('.json') && TOKEN.test(name.slice(0, -5))).map(name => name.slice(0, -5)); },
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
  const { get, put, del, BlobPreconditionFailedError } = await import('@vercel/blob');
  if (!token) throw new Error('BLOB_READ_WRITE_TOKEN is required. Connect a private Vercel Blob store.');
  const options = { token, access: 'private', addRandomSuffix: false, allowOverwrite: true, cacheControlMaxAge: 60, ttlDays: Math.max(1, Math.ceil(ttlMs / 86400000)) };
  const filename = (id, extension) => `photos/${id}.${extension}`;
  const signalPath = key => `signaling/${assertSignalKey(key)}.json`;
  async function read(id, extension) {
    return get(filename(id, extension), { access: 'private', token, useCache: false });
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
      await put(filename(id, 'png'), bytes, { ...options, contentType: 'image/png' });
      await this.saveMetadata(id, metadata);
    },
    async saveMetadata(id, metadata) { await put(filename(id, 'json'), JSON.stringify(metadata), { ...options, contentType: 'application/json' }); },
    async saveVideo(id,bytes,type) { await put(filename(id,videoExtension(type)),bytes,{...options,contentType:type}); },
    async removeVideo(id,type) { await del(filename(id,videoExtension(type)),{token}); },
    async sendVideo(id,type,request,response) {
      const bytes = await this.readVideo(id,type);
      if (!bytes) return response.status(404).end();
      sendVideoBytes(bytes,request,response);
    },
    async remove(id) { await del(['png','json','mp4','webm'].map(extension => filename(id,extension)), { token }); },
    async sendImage(id, response) {
      const result = await read(id, 'png');
      if (!result || result.statusCode !== 200) return response.status(404).end();
      await pipeline(Readable.fromWeb(result.stream), response);
    },
    // Native Blob TTL deletes abandoned uploads too. No in-process timers on Vercel.
    async listIds() { return []; },
    async readSignalDoc(key) {
      const result = await get(signalPath(key), { access: 'private', token, useCache: false });
      return result?.statusCode === 200 ? { data: await new Response(result.stream).json(), etag: result.blob.etag } : null;
    },
    async createSignalDoc(key, data) {
      try {
        const result = await put(signalPath(key), JSON.stringify(data), { token, access: 'private', addRandomSuffix: false, allowOverwrite: false, cacheControlMaxAge: 60, ttlDays: 1, contentType: 'application/json' });
        return { etag: result.etag };
      } catch (error) {
        if ((BlobPreconditionFailedError && error instanceof BlobPreconditionFailedError) || error?.name === 'BlobPreconditionFailedError' || /already exists|allowOverwrite|409/i.test(error?.message || '')) throw Object.assign(new Error('Already exists'), { code: 'EEXIST' });
        throw error;
      }
    },
    async writeSignalDoc(key, data, { ifMatch } = {}) {
      try {
        const result = await put(signalPath(key), JSON.stringify(data), { token, access: 'private', addRandomSuffix: false, allowOverwrite: true, ...(ifMatch ? { ifMatch } : {}), cacheControlMaxAge: 60, ttlDays: 1, contentType: 'application/json' });
        return { etag: result.etag };
      } catch (error) {
        if ((BlobPreconditionFailedError && error instanceof BlobPreconditionFailedError) || error?.name === 'BlobPreconditionFailedError' || /precondition|etag|ifMatch|412/i.test(error?.message || '')) throw Object.assign(new Error('Signal conflict'), { code: 'CONFLICT' });
        throw error;
      }
    },
    async removeSignalDocs(keys) {
      const valid = keys.filter(key => typeof key === 'string' && SIGNAL_KEY.test(key));
      if (valid.length) await del(valid.map(signalPath), { token });
    },
    async listSignalKeys() { return []; }
  };
}
