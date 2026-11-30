import { upload } from '@vercel/blob/client';
export async function uploadPhoto(blob, uploadId, signal) {
  const headers = { 'Content-Type': 'application/json' };
  const body = JSON.stringify({ uploadId });
  const prepared = await fetch('/api/photos/prepare', { method: 'POST', headers, body, signal });
  const data = await prepared.json();
  if (!prepared.ok) throw new Error(data.error || '사진 전송을 준비하지 못했어요.');
  if (data.existing) return data.existing;
  await upload(data.pathname, blob, { access: 'private', handleUploadUrl: '/api/blob-upload', clientPayload: body, contentType: 'image/png', abortSignal: signal });
  const completed = await fetch('/api/photos/complete', { method: 'POST', headers, body, signal });
  const result = await completed.json();
  if (!completed.ok) throw new Error(result.error || '사진 전송을 마치지 못했어요.');
  return result;
}
