(() => {
  'use strict';
  const t = SmootherText;
  const preview = document.querySelector('.motion-preview');
  const toggle = document.getElementById('preview-toggle');
  const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)');

  // Both pucks cross the lane in one second. The echoes mark the last
  // quarter second at each sample rate, including at direction changes.
  function addEchoes(track, fps) {
    const count = fps / 4;
    for (let i = count; i > 0; i--) {
      const echo = document.createElement('i');
      echo.className = 'preview-echo';
      echo.style.setProperty('--delay', (i / fps - 0.625) + 's');
      echo.style.setProperty('--echo-opacity', 0.12 + (1 - i / (count + 1)) * 0.56);
      track.append(echo);
    }
  }
  const tracks = preview.querySelectorAll('.preview-track');
  addEchoes(tracks[0], 12);
  addEchoes(tracks[1], 24);

  let playing;
  function setPlaying(value) {
    playing = value;
    preview.dataset.playing = String(playing && !document.hidden);
    toggle.dataset.playing = String(playing);
    const label = t(playing ? 'samplePause' : 'samplePlay');
    toggle.setAttribute('aria-label', label);
    toggle.title = label;
  }

  setPlaying(!reducedMotion.matches);
  toggle.addEventListener('click', () => setPlaying(!playing));
  reducedMotion.addEventListener('change', () => {
    if (reducedMotion.matches) setPlaying(false);
  });
  document.addEventListener('visibilitychange', () => setPlaying(playing));
})();
