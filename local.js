(() => {
  'use strict';
  const source = document.querySelector('#source');
  const stage = document.querySelector('#stage');
  const input = document.querySelector('#file');
  const filename = document.querySelector('#filename');
  const status = document.querySelector('#status');
  const fullscreen = document.querySelector('#fullscreen');
  const empty = document.querySelector('#empty');
  let activeUrl = null;
  let ownsActiveUrl = false;
  let activeLoad;
  let pending = null;
  let notice = '';
  let dragDepth = 0;

  function report(message = '') {
    notice = message;
    const {ytRifeDetail, ytRifeOutputFallback} = document.documentElement.dataset;
    status.textContent = notice || (activeUrl ? [ytRifeDetail, ytRifeOutputFallback].filter(Boolean).join(' ') : '');
  }

  function updatePlaybackStatus() {
    const {ytRifeModel, ytRifeBackend, ytRifePrecision, ytRifeState, ytRifePerformance} = document.documentElement.dataset;
    RifeSettingsUI.showEngine(ytRifeModel, ytRifeBackend, ytRifePrecision, ytRifeState || 'waiting');
    document.querySelector('#local-performance').textContent = ytRifePerformance || '';
    if (!notice) report();
  }
  const stateObserver = new MutationObserver(updatePlaybackStatus);
  stateObserver.observe(document.documentElement, {attributes: true,
    attributeFilter: ['data-yt-rife-detail', 'data-yt-rife-state', 'data-yt-rife-model', 'data-yt-rife-backend',
      'data-yt-rife-precision', 'data-yt-rife-performance', 'data-yt-rife-output-fallback']});
  updatePlaybackStatus();
  source.addEventListener('playing', () => {
    if (!pending) report();
  });
  source.addEventListener('error', () => {
    if (activeUrl) report('이 파일을 재생하지 못했습니다. 다른 동영상 파일을 선택해 주세요.');
  });

  function cancelPending() {
    if (!pending) return;
    pending.abort();
    pending = null;
  }

  function selectSource(url, name, ownsUrl, resume = {time: 0, paused: false}) {
    cancelPending();
    // Probe only metadata. Both file and blob URLs allow seeking on disk without a full copy.
    const probe = document.createElement('video');
    const controller = new AbortController();
    let transferred = false;
    pending = controller;
    function cleanup() {
      probe.removeAttribute('src');
      probe.load();
      if (!transferred && ownsUrl) URL.revokeObjectURL(url);
    }
    controller.signal.addEventListener('abort', cleanup, {once: true});
    function invalid() {
      if (pending !== controller) return;
      cancelPending();
      report(ownsUrl ? '브라우저가 이 파일의 동영상 트랙을 읽지 못했습니다. 파일 형식과 코덱을 확인해 주세요.' :
        '동영상 파일을 직접 열 수 없습니다. 파일 열기로 다시 선택해 주세요.');
    }
    probe.addEventListener('error', invalid, {once: true, signal: controller.signal});
    probe.addEventListener('loadedmetadata', () => {
      if (pending !== controller) return;
      if (!probe.videoWidth || !probe.videoHeight) { invalid(); return; }
      transferred = true;
      cancelPending();
      const oldBlob = ownsActiveUrl ? activeUrl : null;
      activeLoad?.abort();
      activeLoad = new AbortController();
      activeUrl = url;
      ownsActiveUrl = ownsUrl;
      filename.textContent = name;
      document.title = name + ' · Smoother';
      empty.hidden = true;
      source.hidden = false;
      fullscreen.disabled = !document.fullscreenEnabled;
      source.addEventListener('loadedmetadata', () => {
        if (resume.time > 0) {
          const position = Number.isFinite(source.duration) ? Math.min(resume.time, source.duration) : resume.time;
          source.currentTime = position;
        }
        if (!resume.paused) source.play().catch(error => {
          if (activeUrl === url && error.name === 'NotAllowedError') report('재생 버튼을 눌러 시작하세요.');
        });
      }, {once: true, signal: activeLoad.signal});
      source.src = url;
      source.load();
      if (oldBlob) URL.revokeObjectURL(oldBlob);
      report();
    }, {once: true, signal: controller.signal});
    report('동영상 파일을 확인하고 있습니다.');
    probe.preload = 'metadata';
    probe.src = url;
  }

  function selectFile(file) {
    if (file) selectSource(URL.createObjectURL(file), file.name, true);
  }

  async function openHandedOffFile() {
    const encoded = location.hash.slice(1);
    if (!encoded) return;
    history.replaceState(null, '', location.pathname);
    try {
      const params = encoded.startsWith('file=') ? new URLSearchParams(encoded) : null;
      const url = new URL(params ? params.get('file') : decodeURIComponent(encoded));
      const seconds = Number(params?.get('t'));
      const resume = {time: Number.isFinite(seconds) ? Math.max(0, seconds) : 0, paused: params?.get('paused') === '1'};
      const pathname = decodeURIComponent(url.pathname).replaceAll('\\', '/');
      if (url.protocol !== 'file:' || url.hostname || url.username || url.password ||
          !pathname.startsWith('/') || pathname.startsWith('//') || pathname.endsWith('/') ||
          /\.(m3u8?|mpd|pls|asx|smil)$/i.test(pathname)) {
        throw new Error();
      }
      if (!await chrome.extension.isAllowedFileSchemeAccess()) {
        report('파일 URL 접근 권한이 없습니다. 파일 열기로 동영상을 선택해 주세요.');
        return;
      }
      // A manual choice made while checking permission takes priority.
      if (!activeUrl && !pending) selectSource(url.href, pathname.split('/').pop(), false, resume);
    } catch {
      report('로컬 동영상 주소를 확인할 수 없습니다. 파일 열기로 동영상을 선택해 주세요.');
    }
  }

  document.querySelector('#choose').addEventListener('click', () => input.click());
  input.addEventListener('change', () => {
    selectFile(input.files[0]);
    input.value = '';
  });
  fullscreen.addEventListener('click', () => {
    stage.requestFullscreen().catch(() => report('전체화면으로 전환할 수 없습니다.'));
  });

  const hasFiles = event => event.dataTransfer?.types.includes('Files');
  document.addEventListener('dragenter', event => {
    if (!hasFiles(event)) return;
    event.preventDefault();
    dragDepth++;
    document.body.classList.add('dragging');
  });
  document.addEventListener('dragleave', event => {
    if (!hasFiles(event)) return;
    dragDepth = Math.max(0, dragDepth - 1);
    if (!dragDepth) document.body.classList.remove('dragging');
  });
  document.addEventListener('dragover', event => {
    if (!hasFiles(event)) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = 'copy';
  });
  document.addEventListener('drop', event => {
    if (!hasFiles(event)) return;
    event.preventDefault();
    dragDepth = 0;
    document.body.classList.remove('dragging');
    selectFile(event.dataTransfer.files[0]);
  });
  window.addEventListener('pagehide', event => {
    if (event.persisted) return;
    cancelPending();
    activeLoad?.abort();
    if (ownsActiveUrl && activeUrl) URL.revokeObjectURL(activeUrl);
  });
  openHandedOffFile();
})();
