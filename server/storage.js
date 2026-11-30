import { mkdir, readFile, writeFile, readdir, unlink } from 'node:fs/promises';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

const TOKEN = /^[a-f0-9]{64}$/;
export const videoExtension = type => type === 'video/mp4' ? 'mp4' : 'webm';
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
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const filename = (id, extension) => path.join(directory, `${id}.${extension}`);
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
    async listIds() { return (await readdir(directory)).filter(name => name.endsWith('.json') && TOKEN.test(name.slice(0, -5))).map(name => name.slice(0, -5)); }
  };
}

export async function blobStorage({ token = process.env.BLOB_READ_WRITE_TOKEN, ttlMs = 86400000 } = {}) {
  const { get, put, del } = await import('@vercel/blob');
  if (!token) throw new Error('BLOB_READ_WRITE_TOKEN is required. Connect a private Vercel Blob store.');
  const options = { token, access: 'private', addRandomSuffix: false, allowOverwrite: true, cacheControlMaxAge: 60, ttlDays: Math.max(1, Math.ceil(ttlMs / 86400000)) };
  const filename = (id, extension) => `photos/${id}.${extension}`;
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
    async listIds() { return []; }
  };
}
