async function putDirect(url, blob, contentType, signal, onProgress = () => {}) {
  const payload = blob instanceof ArrayBuffer || ArrayBuffer.isView(blob) ? blob : await blob.arrayBuffer();
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('PUT', url);
    xhr.setRequestHeader('Content-Type', contentType);
    xhr.setRequestHeader('x-upsert', 'true');
    const onAbort = () => {
      try { xhr.abort(); } catch { /* Ignore abort errors. */ }
    };
    if (signal) {
      if (signal.aborted) {
        reject(new DOMException('Aborted', 'AbortError'));
        return;
      }
      signal.addEventListener('abort', onAbort, { once: true });
    }
    const done = () => {
      if (signal) signal.removeEventListener('abort', onAbort);
    };
    xhr.upload.onprogress = event => {
      if (event.lengthComputable && event.total > 0) {
        onProgress(Math.min(1, event.loaded / event.total));
      }
    };
    xhr.onload = () => {
      done();
      if (xhr.status >= 200 && xhr.status < 300) {
        onProgress(1);
        let parsed = null;
        try { parsed = xhr.responseText ? JSON.parse(xhr.responseText) : null; } catch { /* Non-JSON response is fine. */ }
        resolve(parsed);
      } else {
        reject(Object.assign(new Error(`저장소 직접 전송에 실패했어요(HTTP ${xhr.status}).`), { status: xhr.status, stage: 'direct-put' }));
      }
    };
    xhr.onerror = () => {
      done();
      reject(new Error('저장소 직접 전송 중 네트워크 오류가 발생했어요.'));
    };
    xhr.onabort = () => {
      done();
      reject(new DOMException('Aborted', 'AbortError'));
    };
    xhr.send(payload);
  });
}

function formatServerError(data, fallback, status = 0) {
  const base = data?.error || fallback;
  const code = typeof data?.code === 'string' && /^[A-Z0-9_]{2,40}$/.test(data.code) ? data.code : '';
  const msg = code && !base.includes(code) ? `${base} [${code}]` : base;
  return Object.assign(new Error(msg), { ...(status ? { status } : {}), ...(code ? { code } : {}) });
}

export async function uploadPhoto(blob, uploadId, signal, expectVideo = false, onProgress = () => {}) {
  const headers = { 'Content-Type': 'application/json' };
  const body = JSON.stringify({ uploadId, expectVideo });
  const prepared = await fetch('/api/photos/prepare', { method: 'POST', headers, body, signal });
  const data = await prepared.json().catch(() => ({}));
  if (!prepared.ok) throw formatServerError(data, '사진 전송을 준비하지 못했어요.', prepared.status);
  if (data.existing) return data.existing;
  if (!data.uploadUrl) throw new Error('저장소 업로드 주소를 받지 못했어요.');
  const putResult = await putDirect(data.uploadUrl, blob, 'image/png', signal, onProgress);
  const completeBody = JSON.stringify({ uploadId, expectVideo, ...(putResult?.receipt ? { receipt: putResult.receipt } : {}) });
  const completed = await fetch('/api/photos/complete', { method: 'POST', headers, body: completeBody, signal });
  const result = await completed.json().catch(() => ({}));
  if (!completed.ok) throw formatServerError(result, '사진 전송을 마치지 못했어요.', completed.status);
  return result;
}

export async function uploadVideo(blob, uploadId, signal, onProgress = () => {}, continuationToken = '') {
  const contentType = blob.type.split(';')[0];
  const headers = { 'Content-Type': 'application/json' };
  const body = JSON.stringify({ uploadId, contentType, kind: 'video', ...(continuationToken ? { continuationToken } : {}) });
  const prepared = await fetch('/api/videos/prepare', { method: 'POST', headers, body, signal });
  const data = await prepared.json().catch(() => ({}));
  if (!prepared.ok) throw formatServerError(data, '영상 전송을 준비하지 못했어요.', prepared.status);
  if (data.existing) return;
  if (!data.uploadUrl) throw new Error('영상 업로드 주소를 받지 못했어요.');
  const putResult = await putDirect(data.uploadUrl, blob, contentType, signal, onProgress);
  const completeBody = JSON.stringify({ uploadId, contentType, kind: 'video', ...(continuationToken ? { continuationToken } : {}), ...(putResult?.receipt ? { receipt: putResult.receipt } : {}) });
  const response = await fetch('/api/videos/complete', { method: 'POST', headers, body: completeBody, signal });
  const result = await response.json().catch(() => ({}));
  if (!response.ok) throw formatServerError(result, '영상 전송을 마치지 못했어요.', response.status);
}
