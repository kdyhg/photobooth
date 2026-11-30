const $ = selector => document.querySelector(selector);
const token = location.pathname.split('/')[2] || '';
let metadata;
let photoBlob;
let videoFile;
let pollTimer, pollStarted = Date.now();
function syncMediaNav() {
  const current = location.hash === '#pickup-video-section' ? location.hash : '#pickup-photo-section';
  document.querySelectorAll('#pickup-media-nav a').forEach(link => {
    if (link.hash === current) link.setAttribute('aria-current','location');
    else link.removeAttribute('aria-current');
  });
}
async function refreshVideo() {
  clearTimeout(pollTimer);
  $('#pickup-video-retry').hidden = true;
  try {
    const response = await fetch(`/api/photos/${token}`,{cache:'no-store'});
    if (!response.ok) throw new Error();
    metadata = await response.json();
    const status = metadata.videoStatus || 'none';
    $('#pickup-video-section').hidden = status === 'none';
    $('#pickup-media-nav').hidden = status === 'none';
    syncMediaNav();
    $('#pickup-video-status').hidden = false;
    if (status === 'ready') {
      $('#pickup-video-status').textContent = '';
      $('#pickup-video-status').hidden = true;
      $('#pickup-video').src = metadata.videoUrl; $('#pickup-video').hidden = false;
      $('#pickup-video-download').href = `${metadata.videoUrl}?download=1`;
      $('#pickup-video-actions').hidden = false;
      const extension = metadata.videoContentType === 'video/mp4' ? 'mp4' : 'webm';
      const probe = new File([''],`우리의-타임랩스.${extension}`,{type:metadata.videoContentType});
      if (navigator.canShare?.({files:[probe]})) {
        // Fetch before the tap: iOS share needs the tap's user activation intact.
        try {
          const response = await fetch(metadata.videoUrl,{cache:'no-store'});
          if (response.ok) {
            videoFile = new File([await response.blob()],probe.name,{type:metadata.videoContentType});
            $('#pickup-video-share').hidden = !navigator.canShare({files:[videoFile]});
          }
        } catch { /* The download link and inline player remain available. */ }
      }
    } else if (status === 'pending') {
      $('#pickup-video-status').textContent = '영상을 준비하고 있어요. 사진은 먼저 저장할 수 있어요.';
      if (Date.now() - pollStarted < 180000) pollTimer = setTimeout(refreshVideo,2000);
      else { $('#pickup-video-status').textContent = '영상 준비가 오래 걸려요. 잠시 후 다시 확인해 주세요.'; $('#pickup-video-retry').hidden = false; }
    } else if (status === 'unavailable') $('#pickup-video-status').textContent = '이번 촬영의 영상은 제공되지 않아요. 사진을 저장해 주세요.';
  } catch {
    $('#pickup-video-section').hidden = false;
    $('#pickup-media-nav').hidden = false;
    $('#pickup-video-status').textContent = '영상 정보를 불러오지 못했어요.';
    $('#pickup-video-retry').hidden = false;
  }
}
async function load() {
  $('#pickup-loading').hidden = false;
  $('#pickup-missing').hidden = true;
  $('#pickup-network-error').hidden = true;
  try {
    if (!/^[a-f0-9]{64}$/.test(token)) { $('#pickup-missing').hidden = false; return; }
    const response = await fetch(`/api/photos/${token}`, { cache: 'no-store' });
    if (response.status === 404) { $('#pickup-missing').hidden = false; return; }
    if (!response.ok) throw new Error('사진을 불러올 수 없어요.');
    metadata = await response.json();
    const imageResponse = await fetch(metadata.imageUrl, { cache: 'no-store' });
    if (imageResponse.status === 404) { $('#pickup-missing').hidden = false; return; }
    if (!imageResponse.ok) throw new Error('사진을 불러올 수 없어요.');
    photoBlob = await imageResponse.blob();
    $('#pickup-image').src = URL.createObjectURL(photoBlob);
    $('#pickup-download').href = `${metadata.imageUrl}?download=1`;
    $('#pickup-expiry').textContent = `${new Date(metadata.expiresAt).toLocaleString('ko-KR')}까지 받을 수 있어요.`;
    const file = new File([photoBlob], '우리의-네컷.png', { type: 'image/png' });
    if (navigator.canShare?.({ files: [file] })) $('#pickup-share').hidden = false;
    $('#pickup-content').hidden = false;
    refreshVideo();
  } catch { $('#pickup-network-error').hidden = false; }
  finally { $('#pickup-loading').hidden = true; }
}
$('#pickup-share').addEventListener('click', async () => {
  try {
    const file = new File([photoBlob], '우리의-네컷.png', { type: 'image/png' });
    await navigator.share({ files: [file] });
  } catch (error) {
    if (error.name !== 'AbortError') {
      $('#pickup-error-note').textContent = '공유 메뉴를 열지 못했어요. 사진을 길게 눌러 저장하거나 다운로드를 이용해 주세요.';
      $('#pickup-error-note').hidden = false;
    }
  }
});
$('#pickup-retry').addEventListener('click', load);
$('#pickup-video-retry').addEventListener('click', () => { pollStarted = Date.now(); refreshVideo(); });
$('#pickup-video-share').addEventListener('click', async () => {
  const button = $('#pickup-video-share'); button.disabled = true;
  try {
    if (!videoFile) throw new Error();
    await navigator.share({files:[videoFile]});
  } catch (error) {
    if (error.name !== 'AbortError') { $('#pickup-error-note').textContent = '공유 메뉴를 열지 못했어요. 영상 다운로드를 이용해 주세요.'; $('#pickup-error-note').hidden = false; }
  } finally { button.disabled = false; }
});
window.addEventListener('hashchange',syncMediaNav);
load();
