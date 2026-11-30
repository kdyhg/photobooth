const $ = selector => document.querySelector(selector);
const token = location.pathname.split('/')[2] || '';
let metadata, photoFile, videoFile, photoObjectUrl, pollTimer, controller;
let pollStarted = Date.now(), generation = 0, activeTab = 'photo', videoStatus = 'none';
function updateHelp() {
  const video=activeTab==='video', supported=!$(video?'#pickup-video-share':'#pickup-share').hidden;
  $('#pickup-help').textContent = video && videoStatus==='pending' ? '영상이 준비되면 저장 버튼이 표시돼요.' : supported
    ? (video ? '영상 앱에 저장을 누른 후 공유 메뉴에서 ‘비디오 저장’을 선택해 주세요.' : '사진 앱에 저장을 누른 후 공유 메뉴에서 ‘이미지 저장’을 선택해 주세요.')
    : (video ? '파일로 다운로드한 뒤 사진 또는 파일 앱에서 확인해 주세요.' : '사진을 길게 눌러 저장하거나 파일로 다운로드해 주세요.');
}
function setTab(tab, focus = false) {
  activeTab = tab === 'video' && videoStatus !== 'none' ? 'video' : 'photo';
  document.querySelectorAll('[data-pickup-tab]').forEach(button=>{
    const selected = button.dataset.pickupTab === activeTab;
    button.setAttribute('aria-selected',String(selected)); button.tabIndex = selected ? 0 : -1;
    if (selected && focus) button.focus();
  });
  $('#pickup-photo-section').hidden = activeTab !== 'photo';
  $('#pickup-video-section').hidden = activeTab !== 'video';
  $('#pickup-media-nav').hidden = videoStatus === 'none';
  if (activeTab !== 'video') $('#pickup-video').pause();
  updateHelp();
}
document.querySelectorAll('[data-pickup-tab]').forEach(button=>{
  button.addEventListener('click',()=>setTab(button.dataset.pickupTab));
  button.addEventListener('keydown',event=>{
    if (['ArrowLeft','ArrowRight','Home','End'].includes(event.key)) {
      event.preventDefault(); setTab(event.key==='Home'?'photo':event.key==='End'?'video':activeTab==='photo'?'video':'photo',true);
    }
  });
});
function canShare(file) { try { return !!navigator.canShare?.({files:[file]}); } catch { return false; } }
function shareStyle(button, link, supported) {
  button.hidden = !supported; button.classList.add('primary');
  link.classList.toggle('primary',!supported); link.classList.toggle('secondary',supported);
  updateHelp();
}
async function refreshVideo(id = generation, initialData = null) {
  clearTimeout(pollTimer); $('#pickup-video-retry').hidden = true;
  try {
    let data = initialData;
    if (!data) {
      const response = await fetch(`/api/photos/${token}`,{cache:'no-store',signal:controller.signal});
      if (!response.ok) throw new Error();
      data = await response.json();
    }
    if (id !== generation) return;
    metadata = data; videoStatus = data.videoStatus || 'none'; setTab(activeTab);
    $('#pickup-video-status').hidden = false;
    if (videoStatus === 'ready') {
      $('#pickup-video-status').hidden = true;
      if ($('#pickup-video').getAttribute('src') !== data.videoUrl) $('#pickup-video').src = data.videoUrl;
      $('#pickup-video').hidden = false; $('#pickup-video-actions').hidden = false;
      $('#pickup-video-download').href = `${data.videoUrl}?download=1`;
      const extension = data.videoContentType === 'video/mp4' ? 'mp4' : 'webm';
      const probe = new File([''],`우리의-타임랩스.${extension}`,{type:data.videoContentType});
      const supported = canShare(probe), button = $('#pickup-video-share');
      shareStyle(button,$('#pickup-video-download'),supported);
      if (supported) {
        button.disabled = !videoFile; button.textContent = videoFile ? '영상 앱에 저장' : '영상 공유 준비 중...';
        if (!videoFile) try {
          const response = await fetch(data.videoUrl,{cache:'no-store',signal:controller.signal});
          if (!response.ok) throw new Error();
          const file = new File([await response.blob()],probe.name,{type:data.videoContentType});
          if (id !== generation) return;
          if (!canShare(file)) throw new Error();
          videoFile = file; button.disabled = false; button.textContent = '영상 앱에 저장';
        } catch (error) {
          if (error.name === 'AbortError' || id !== generation) return;
          button.textContent = '영상 공유 준비 실패'; $('#pickup-video-retry').hidden = false;
        }
      }
    } else {
      $('#pickup-video').hidden = true; $('#pickup-video-actions').hidden = true;
      if (videoStatus === 'pending') {
        $('#pickup-video-status').textContent = '영상을 준비하고 있어요. 사진은 먼저 저장할 수 있어요.';
        if (Date.now()-pollStarted < 180000) pollTimer = setTimeout(()=>refreshVideo(id),2000);
        else { $('#pickup-video-status').textContent = '영상 준비가 오래 걸려요. 잠시 후 다시 확인해 주세요.'; $('#pickup-video-retry').hidden = false; }
      } else if (videoStatus === 'unavailable') $('#pickup-video-status').textContent = '이번 촬영의 영상은 제공되지 않아요. 사진을 저장해 주세요.';
    }
  } catch (error) {
    if (error.name==='AbortError' || id!==generation) return;
    videoStatus = 'unavailable'; setTab(activeTab);
    $('#pickup-video-status').textContent = '영상 정보를 불러오지 못했어요.'; $('#pickup-video-status').hidden = false;
    $('#pickup-video-retry').hidden = false;
  }
}
async function load() {
  const id = ++generation; controller?.abort(); controller = new AbortController(); clearTimeout(pollTimer);
  pollStarted = Date.now(); photoFile = videoFile = null;
  if (photoObjectUrl) URL.revokeObjectURL(photoObjectUrl); photoObjectUrl = null;
  $('#pickup-image').removeAttribute('src'); $('#pickup-video').pause(); $('#pickup-video').removeAttribute('src');
  $('#pickup-content').hidden = true; $('#pickup-media-nav').hidden = true;
  $('#pickup-loading').hidden = false; $('#pickup-missing').hidden = true; $('#pickup-network-error').hidden = true;
  $('#pickup-error-note').hidden = true;
  try {
    if (!/^[a-f0-9]{64}$/.test(token)) { $('#pickup-missing').hidden = false; return; }
    const response = await fetch(`/api/photos/${token}`,{cache:'no-store',signal:controller.signal});
    if (response.status === 404) { $('#pickup-missing').hidden = false; return; }
    if (!response.ok) throw new Error();
    const data = await response.json(); if (id!==generation) return;
    const imageResponse = await fetch(data.imageUrl,{cache:'no-store',signal:controller.signal});
    if (imageResponse.status === 404) { $('#pickup-missing').hidden = false; return; }
    if (!imageResponse.ok) throw new Error();
    const blob = await imageResponse.blob(); if (id!==generation) return;
    metadata = data; photoObjectUrl = URL.createObjectURL(blob); $('#pickup-image').src = photoObjectUrl;
    photoFile = new File([blob],'우리의-네컷.png',{type:'image/png'});
    shareStyle($('#pickup-share'),$('#pickup-download'),canShare(photoFile));
    $('#pickup-download').href = `${data.imageUrl}?download=1`;
    $('#pickup-expiry').textContent = `${new Date(data.expiresAt).toLocaleString('ko-KR',{timeZone:'Asia/Seoul',year:'numeric',month:'numeric',day:'numeric',hour:'numeric',minute:'2-digit',hour12:true})}까지 저장 가능`;
    videoStatus = data.videoStatus || 'none'; setTab('photo'); $('#pickup-content').hidden = false;
    refreshVideo(id,data);
  } catch (error) { if (error.name!=='AbortError' && id===generation) $('#pickup-network-error').hidden = false; }
  finally { if (id===generation) $('#pickup-loading').hidden = true; }
}
async function share(file, kind) {
  try { await navigator.share({files:[file]}); }
  catch (error) {
    if (error.name!=='AbortError') { $('#pickup-error-note').textContent = `${kind} 공유 메뉴를 열지 못했어요. 파일로 다운로드를 이용해 주세요.`; $('#pickup-error-note').hidden = false; }
  }
}
$('#pickup-share').addEventListener('click',()=>{ if(photoFile)share(photoFile,'사진'); });
$('#pickup-video-share').addEventListener('click',async()=>{
  const button=$('#pickup-video-share'); if(!videoFile)return;button.disabled=true;
  try{await share(videoFile,'영상');}finally{button.disabled=false;}
});
$('#pickup-retry').addEventListener('click',load);
$('#pickup-video-retry').addEventListener('click',()=>{pollStarted=Date.now();refreshVideo();});
window.addEventListener('pagehide',()=>{
  ++generation;controller?.abort();clearTimeout(pollTimer);
  if(photoObjectUrl)URL.revokeObjectURL(photoObjectUrl);photoObjectUrl=null;photoFile=videoFile=null;
});
window.addEventListener('pageshow',event=>{if(event.persisted)load();});
load();
