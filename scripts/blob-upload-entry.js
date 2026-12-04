import { upload } from '@vercel/blob/client';
export async function uploadPhoto(blob, uploadId, signal, expectVideo = false, onProgress = () => {}) {
  const headers = { 'Content-Type': 'application/json' };
  const body = JSON.stringify({ uploadId, expectVideo });
  const prepared = await fetch('/api/photos/prepare', { method: 'POST', headers, body, signal });
  const data = await prepared.json().catch(() => ({}));
  if (!prepared.ok) throw Object.assign(new Error(data.error || '사진 전송을 준비하지 못했어요.'), { status: prepared.status });
  if (data.existing) return data.existing;
  await upload(data.pathname, blob, { access: 'private', handleUploadUrl: '/api/blob-upload', clientPayload: body, contentType: 'image/png', abortSignal: signal, onUploadProgress: event => onProgress(event.percentage / 100) });
  const completed = await fetch('/api/photos/complete', { method: 'POST', headers, body, signal });
  const result = await completed.json().catch(() => ({}));
  if (!completed.ok) throw Object.assign(new Error(result.error || '사진 전송을 마치지 못했어요.'), { status: completed.status });
  return result;
}
export async function uploadVideo(blob,uploadId,signal,onProgress = () => {},continuationToken = '') {
  const contentType = blob.type.split(';')[0], headers = {'Content-Type':'application/json'};
  const body = JSON.stringify({uploadId,contentType,kind:'video',...(continuationToken ? {continuationToken} : {})});
  const prepared = await fetch('/api/videos/prepare',{method:'POST',headers,body,signal});
  const data = await prepared.json().catch(()=>({}));
  if (!prepared.ok) throw Object.assign(new Error(data.error || '영상 전송을 준비하지 못했어요.'), { status: prepared.status });
  if (data.existing) return;
  await upload(data.pathname,blob,{access:'private',handleUploadUrl:'/api/blob-upload',clientPayload:body,contentType,abortSignal:signal,onUploadProgress:event => onProgress(event.percentage / 100)});
  const response = await fetch('/api/videos/complete',{method:'POST',headers,body,signal});
  const result = await response.json().catch(()=>({}));
  if (!response.ok) throw Object.assign(new Error(result.error || '영상 전송을 마치지 못했어요.'), { status: response.status });
}
