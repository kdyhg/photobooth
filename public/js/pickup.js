const $ = selector => document.querySelector(selector);
const token = location.pathname.split('/')[2] || '';
let metadata = null;
let photoBlob = null, photoFile = null, photoObjectUrl = null, photoFilename = 'our-four-moments.png';
let videoBlob = null, videoFile = null, videoObjectUrl = null, videoFilename = 'photobooth-timelapse.mp4';
let videoFetchPromise = null;
let storyUrl = null, storyFile = null;
let pollTimer = null, controller = null;
let pollStarted = Date.now(), generation = 0, activeTab = 'photo', videoStatus = 'none';

function downloadStamp(createdAt) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Seoul',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23'
  }).formatToParts(new Date(createdAt || Date.now()));
  const part = type => parts.find(item => item.type === type)?.value || '00';
  return `${part('year')}${part('month')}${part('day')}-${part('hour')}${part('minute')}`;
}

function filenameFromDisposition(header, fallback) {
  if (typeof header !== 'string') return fallback;
  const match = /filename="([^"]+)"/i.exec(header);
  return match?.[1] ? match[1] : fallback;
}

function updateHelp() {
  const video = activeTab === 'video';
  const supported = !$(video ? '#pickup-video-share' : '#pickup-share').hidden;
  $('#pickup-help').textContent = video && videoStatus === 'pending'
    ? '영상이 준비되면 저장 버튼이 표시돼요.'
    : supported
      ? (video ? '영상 앱에 저장을 누른 후 공유 메뉴에서 ‘비디오 저장’을 선택해 주세요.' : '사진 앱에 저장을 누른 후 공유 메뉴에서 ‘이미지 저장’을 선택해 주세요.')
      : (video ? '파일로 다운로드한 뒤 사진 또는 파일 앱에서 확인해 주세요.' : '사진을 길게 눌러 저장하거나 파일로 다운로드해 주세요.');
}

function canShare(file) {
  try { return !!navigator.canShare?.({ files: [file] }); }
  catch { return false; }
}

function shareStyle(button, link, supported) {
  button.hidden = !supported;
  button.classList.add('primary');
  link.classList.toggle('primary', !supported);
  link.classList.toggle('secondary', supported);
  updateHelp();
}

function videoMime(data = metadata) {
  return data?.videoContentType === 'video/webm' ? 'video/webm' : 'video/mp4';
}

function defaultVideoFilename(data = metadata) {
  const ext = videoMime(data) === 'video/mp4' ? 'mp4' : 'webm';
  return `photobooth-timelapse-${downloadStamp(data?.createdAt)}.${ext}`;
}

function defaultPhotoFilename(data = metadata) {
  return `our-four-moments-${downloadStamp(data?.createdAt)}.png`;
}

function revokeMediaUrls() {
  if (photoObjectUrl) { URL.revokeObjectURL(photoObjectUrl); photoObjectUrl = null; }
  if (videoObjectUrl) { URL.revokeObjectURL(videoObjectUrl); videoObjectUrl = null; }
  if (storyUrl) { URL.revokeObjectURL(storyUrl); storyUrl = null; }
  photoBlob = photoFile = null;
  videoBlob = videoFile = null;
  videoFetchPromise = null;
  storyFile = null;
}

function configureVideoButtons() {
  const type = videoMime();
  const ext = type === 'video/mp4' ? 'mp4' : 'webm';
  const probe = new File([''], `해강네컷-타임랩스.${ext}`, { type });
  const supported = canShare(probe);
  const shareBtn = $('#pickup-video-share');
  const downloadLink = $('#pickup-video-download');
  shareStyle(shareBtn, downloadLink, supported);
  if (videoObjectUrl) {
    downloadLink.href = videoObjectUrl;
    downloadLink.download = videoFilename;
  } else {
    downloadLink.href = '#';
    downloadLink.download = defaultVideoFilename();
  }
  if (supported) {
    shareBtn.disabled = !videoFile;
    shareBtn.textContent = videoFile ? '영상 앱에 저장' : '영상 공유 준비 중...';
  }
}

async function ensureVideoLoaded(id = generation, { allowCapRefresh = true } = {}) {
  if (videoBlob && videoObjectUrl && videoFile) return videoBlob;
  if (videoFetchPromise) return videoFetchPromise;
  if (!metadata?.videoUrl || videoStatus !== 'ready') return null;

  let targetUrl = metadata.videoUrl;
  let type = videoMime(metadata);
  let fallbackName = defaultVideoFilename(metadata);
  const statusEl = $('#pickup-video-status');
  const shareBtn = $('#pickup-video-share');
  const retryBtn = $('#pickup-video-retry');
  retryBtn.hidden = true;
  statusEl.textContent = '영상을 불러오고 있어요.';
  statusEl.hidden = false;
  configureVideoButtons();

  const job = (async () => {
    let response = await fetch(targetUrl, { cache: 'no-store', signal: controller.signal });
    // If a short-lived gateway download cap expired (15m) while the pickup tab stayed open,
    // refresh the original QR metadata at most once to mint a fresh cap without extending the 24h TTL.
    if ((response.status === 401 || response.status === 403) && allowCapRefresh) {
      const metaRes = await fetch(`/api/photos/${token}`, { cache: 'no-store', signal: controller.signal });
      if (id !== generation) return null;
      if (metaRes.status === 404) {
        revokeMediaUrls();
        $('#pickup-content').hidden = true;
        $('#pickup-missing').hidden = false;
        return null;
      }
      if (!metaRes.ok) throw new Error(`Meta HTTP ${metaRes.status}`);
      const fresh = await metaRes.json();
      if (id !== generation) return null;
      metadata = fresh;
      videoStatus = fresh.videoStatus || 'none';
      if (videoStatus !== 'ready' || !fresh.videoUrl) {
        setTab(activeTab);
        statusEl.textContent = '이번 촬영의 영상은 제공되지 않아요. 사진을 저장해 주세요.';
        statusEl.hidden = false;
        return null;
      }
      targetUrl = fresh.videoUrl;
      type = videoMime(fresh);
      fallbackName = defaultVideoFilename(fresh);
      response = await fetch(targetUrl, { cache: 'no-store', signal: controller.signal });
    }
    if (response.status === 404) {
      // Confirm whether the 24h QR itself expired before showing missing state.
      const metaRes = await fetch(`/api/photos/${token}`, { cache: 'no-store', signal: controller.signal }).catch(() => null);
      if (id !== generation) return null;
      if (metaRes?.status === 404) {
        revokeMediaUrls();
        $('#pickup-content').hidden = true;
        $('#pickup-missing').hidden = false;
        return null;
      }
      throw new Error('HTTP 404');
    }
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const blob = await response.blob();
    if (id !== generation) return null;
    const resolvedType = (blob.type && blob.type.startsWith('video/')) ? blob.type.split(';')[0] : type;
    const typedBlob = blob.type ? blob : new Blob([blob], { type: resolvedType });
    const name = filenameFromDisposition(response.headers.get('content-disposition'), fallbackName);
    const objectUrl = URL.createObjectURL(typedBlob);
    const file = new File([typedBlob], name, { type: resolvedType });
    if (id !== generation) {
      URL.revokeObjectURL(objectUrl);
      return null;
    }
    videoBlob = typedBlob;
    videoObjectUrl = objectUrl;
    videoFilename = name;
    videoFile = file;
    const videoEl = $('#pickup-video');
    videoEl.src = videoObjectUrl;
    videoEl.hidden = false;
    statusEl.hidden = true;
    $('#pickup-video-actions').hidden = false;
    configureVideoButtons();
    return videoBlob;
  })().catch(error => {
    if (error?.name === 'AbortError' || id !== generation) return null;
    statusEl.textContent = '영상을 불러오지 못했어요. 다시 확인해 주세요.';
    statusEl.hidden = false;
    if (!shareBtn.hidden) {
      shareBtn.disabled = true;
      shareBtn.textContent = '영상 공유 준비 실패';
    }
    retryBtn.hidden = false;
    return null;
  }).finally(() => {
    if (videoFetchPromise === job) videoFetchPromise = null;
  });

  videoFetchPromise = job;
  return job;
}

function setTab(tab, focus = false) {
  activeTab = tab === 'video' && videoStatus !== 'none' ? 'video' : 'photo';
  document.querySelectorAll('[data-pickup-tab]').forEach(button => {
    const selected = button.dataset.pickupTab === activeTab;
    button.setAttribute('aria-selected', String(selected));
    button.tabIndex = selected ? 0 : -1;
    if (selected && focus) button.focus();
  });
  $('#pickup-photo-section').hidden = activeTab !== 'photo';
  $('#pickup-video-section').hidden = activeTab !== 'video';
  $('#pickup-media-nav').hidden = videoStatus === 'none';
  if (activeTab !== 'video') {
    $('#pickup-video').pause();
  } else if (videoStatus === 'ready') {
    $('#pickup-video-actions').hidden = false;
    configureVideoButtons();
    // Lazily fetch the video binary only when the user actually opens the video tab.
    ensureVideoLoaded(generation);
  }
  updateHelp();
}

document.querySelectorAll('[data-pickup-tab]').forEach(button => {
  button.addEventListener('click', () => setTab(button.dataset.pickupTab));
  button.addEventListener('keydown', event => {
    if (['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) {
      event.preventDefault();
      setTab(event.key === 'Home' ? 'photo' : event.key === 'End' ? 'video' : activeTab === 'photo' ? 'video' : 'photo', true);
    }
  });
});

async function refreshVideo(id = generation, initialData = null) {
  clearTimeout(pollTimer);
  $('#pickup-video-retry').hidden = true;
  try {
    let data = initialData;
    if (!data) {
      const response = await fetch(`/api/photos/${token}`, { cache: 'no-store', signal: controller.signal });
      if (response.status === 404) {
        if (id !== generation) return;
        revokeMediaUrls();
        $('#pickup-content').hidden = true;
        $('#pickup-missing').hidden = false;
        return;
      }
      if (!response.ok) throw new Error();
      data = await response.json();
    }
    if (id !== generation) return;
    metadata = data;
    videoStatus = data.videoStatus || 'none';
    setTab(activeTab);

    if (videoStatus === 'ready') {
      $('#pickup-video-actions').hidden = false;
      configureVideoButtons();
      if (videoObjectUrl) {
        $('#pickup-video-status').hidden = true;
        $('#pickup-video').hidden = false;
      } else if (activeTab === 'video') {
        await ensureVideoLoaded(id, { allowCapRefresh: Boolean(initialData) });
      } else {
        // Keep video binary unloaded while on the photo tab to avoid unnecessary bandwidth.
        $('#pickup-video').hidden = true;
        $('#pickup-video-status').textContent = '타임랩스 영상 탭을 열면 영상을 불러와요.';
        $('#pickup-video-status').hidden = false;
      }
    } else {
      $('#pickup-video').hidden = true;
      $('#pickup-video-actions').hidden = true;
      $('#pickup-video-status').hidden = false;
      if (videoStatus === 'pending') {
        $('#pickup-video-status').textContent = '영상을 준비하고 있어요. 사진은 먼저 저장할 수 있어요.';
        if (Date.now() - pollStarted < 180000) pollTimer = setTimeout(() => refreshVideo(id), 2000);
        else {
          $('#pickup-video-status').textContent = '영상 준비가 오래 걸려요. 잠시 후 다시 확인해 주세요.';
          $('#pickup-video-retry').hidden = false;
        }
      } else if (videoStatus === 'unavailable') {
        $('#pickup-video-status').textContent = '이번 촬영의 영상은 제공되지 않아요. 사진을 저장해 주세요.';
      }
    }
  } catch (error) {
    if (error.name === 'AbortError' || id !== generation) return;
    videoStatus = 'unavailable';
    setTab(activeTab);
    $('#pickup-video-status').textContent = '영상 정보를 불러오지 못했어요.';
    $('#pickup-video-status').hidden = false;
    $('#pickup-video-retry').hidden = false;
  }
}

async function load() {
  const id = ++generation;
  controller?.abort();
  controller = new AbortController();
  clearTimeout(pollTimer);
  pollStarted = Date.now();
  metadata = null;
  revokeMediaUrls();
  $('#pickup-story-ready').hidden = true;
  $('#pickup-image').removeAttribute('src');
  $('#pickup-video').pause();
  $('#pickup-video').removeAttribute('src');
  $('#pickup-content').hidden = true;
  $('#pickup-media-nav').hidden = true;
  $('#pickup-loading').hidden = false;
  $('#pickup-missing').hidden = true;
  $('#pickup-network-error').hidden = true;
  $('#pickup-error-note').hidden = true;
  try {
    if (!/^[a-f0-9]{64}$/.test(token)) { $('#pickup-missing').hidden = false; return; }
    const response = await fetch(`/api/photos/${token}`, { cache: 'no-store', signal: controller.signal });
    if (response.status === 404) { $('#pickup-missing').hidden = false; return; }
    if (!response.ok) throw new Error();
    const data = await response.json();
    if (id !== generation) return;
    const imageResponse = await fetch(data.imageUrl, { cache: 'no-store', signal: controller.signal });
    if (imageResponse.status === 404) { $('#pickup-missing').hidden = false; return; }
    if (!imageResponse.ok) throw new Error();
    const blob = await imageResponse.blob();
    if (id !== generation) return;

    metadata = data;
    photoBlob = blob.type ? blob : new Blob([blob], { type: 'image/png' });
    photoFilename = filenameFromDisposition(imageResponse.headers.get('content-disposition'), defaultPhotoFilename(data));
    photoObjectUrl = URL.createObjectURL(photoBlob);
    photoFile = new File([photoBlob], photoFilename, { type: 'image/png' });

    $('#pickup-image').src = photoObjectUrl;
    shareStyle($('#pickup-share'), $('#pickup-download'), canShare(photoFile));
    // Reuse the already-fetched Blob ObjectURL for explicit downloads (zero second network fetch).
    const downloadLink = $('#pickup-download');
    downloadLink.href = photoObjectUrl;
    downloadLink.download = photoFilename;
    $('#pickup-expiry').textContent = `${new Date(data.expiresAt).toLocaleString('ko-KR', { timeZone: 'Asia/Seoul', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: '2-digit', hour12: true })}까지 저장 가능`;
    videoStatus = data.videoStatus || 'none';
    setTab('photo');
    $('#pickup-content').hidden = false;
    refreshVideo(id, data);
  } catch (error) {
    if (error.name !== 'AbortError' && id === generation) $('#pickup-network-error').hidden = false;
  } finally {
    if (id === generation) $('#pickup-loading').hidden = true;
  }
}

async function share(file, kind) {
  try {
    await navigator.share({ files: [file] });
    return true;
  } catch (error) {
    if (error.name !== 'AbortError') {
      $('#pickup-error-note').textContent = `${kind} 공유 메뉴를 열지 못했어요. 파일로 다운로드를 이용해 주세요.`;
      $('#pickup-error-note').hidden = false;
    }
    return false;
  }
}

$('#pickup-share').addEventListener('click', () => { if (photoFile) share(photoFile, '사진'); });

export async function createStory(image) {
  const canvas = document.createElement('canvas');
  canvas.width = 1080; canvas.height = 1920;
  const ctx = canvas.getContext('2d');
  const sample = document.createElement('canvas');
  sample.width = sample.height = 1;
  const sc = sample.getContext('2d');
  sc.drawImage(image, 0, 0, 1, 1);
  const [r, g, b] = sc.getImageData(0, 0, 1, 1).data;
  sample.width = 0;
  const gradient = ctx.createLinearGradient(0, 0, 1080, 1920);
  gradient.addColorStop(0, `rgb(${r * 0.28},${g * 0.28},${b * 0.28})`);
  gradient.addColorStop(0.5, `rgb(${r * 0.48},${g * 0.48},${b * 0.48})`);
  gradient.addColorStop(1, '#08090c');
  ctx.fillStyle = gradient;
  ctx.fillRect(0, 0, 1080, 1920);
  const iw = image.naturalWidth || image.width;
  const ih = image.naturalHeight || image.height;
  const scale = Math.min(900 / iw, 1640 / ih);
  const w = iw * scale, h = ih * scale;
  ctx.shadowColor = 'rgba(0,0,0,.55)';
  ctx.shadowBlur = 65;
  ctx.shadowOffsetY = 24;
  ctx.drawImage(image, (1080 - w) / 2, (1920 - h) / 2, w, h);
  const blob = await new Promise(resolve => canvas.toBlob(resolve, 'image/png'));
  canvas.width = 0;
  if (!blob) throw new Error('Story generation failed');
  return blob;
}

$('#pickup-story').addEventListener('click', async () => {
  const button = $('#pickup-story'), id = generation;
  if (!photoFile) return;
  // A prepared second tap preserves iOS share-sheet activation after canvas encoding.
  if (storyFile && canShare(storyFile)) { share(storyFile, '스토리 이미지'); return; }
  button.disabled = true;
  try {
    await $('#pickup-image').decode();
    const blob = await createStory($('#pickup-image'));
    if (id !== generation) return;
    storyFile = new File([blob], 'our-four-moments-story.png', { type: 'image/png' });
    if (canShare(storyFile)) {
      try { await navigator.share({ files: [storyFile] }); }
      catch (error) {
        if (error.name !== 'AbortError') {
          button.textContent = '완성된 스토리 이미지 공유';
          $('#pickup-error-note').textContent = '이미지가 준비됐어요. 저장 버튼을 한 번 더 눌러 주세요.';
          $('#pickup-error-note').hidden = false;
        }
      }
    } else {
      if (storyUrl) URL.revokeObjectURL(storyUrl);
      storyUrl = URL.createObjectURL(blob);
      const link = $('#pickup-story-ready');
      link.href = storyUrl;
      link.hidden = false;
      link.click();
    }
  } catch {
    $('#pickup-error-note').textContent = '스토리 이미지를 만들지 못했어요. 다시 시도해 주세요.';
    $('#pickup-error-note').hidden = false;
  } finally {
    button.disabled = false;
  }
});

$('#pickup-video-download').addEventListener('click', async event => {
  if (videoObjectUrl) return;
  event.preventDefault();
  const id = generation;
  const blob = await ensureVideoLoaded(id);
  if (!blob || !videoObjectUrl || id !== generation) return;
  const link = $('#pickup-video-download');
  link.href = videoObjectUrl;
  link.download = videoFilename;
  link.click();
});

$('#pickup-video-share').addEventListener('click', async () => {
  const button = $('#pickup-video-share');
  const id = generation;
  if (!videoFile) {
    await ensureVideoLoaded(id);
    if (!videoFile || id !== generation) return;
    // Prompt a second tap to preserve iOS share-sheet user activation after async fetch.
    $('#pickup-error-note').textContent = '영상이 준비됐어요. ‘영상 앱에 저장’ 버튼을 한 번 더 눌러 주세요.';
    $('#pickup-error-note').hidden = false;
    return;
  }
  button.disabled = true;
  try { await share(videoFile, '영상'); }
  finally { button.disabled = false; }
});

$('#pickup-retry').addEventListener('click', load);
$('#pickup-video-retry').addEventListener('click', () => {
  pollStarted = Date.now();
  // Always refresh metadata first so expired 15m gateway download caps are replaced cleanly.
  refreshVideo(generation);
});

window.addEventListener('pagehide', () => {
  ++generation;
  controller?.abort();
  clearTimeout(pollTimer);
  $('#pickup-video').pause();
  $('#pickup-video').removeAttribute('src');
  $('#pickup-image').removeAttribute('src');
  revokeMediaUrls();
});

window.addEventListener('pageshow', event => { if (event.persisted) load(); });
load();
