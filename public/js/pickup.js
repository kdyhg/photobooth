const $ = selector => document.querySelector(selector);
const token = location.pathname.split('/')[2] || '';
let metadata;
let photoBlob;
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
load();
