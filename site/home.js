(() => {
  // Keep the original per-feature links working from bookmarks and the Wiki.
  const tools = [...document.querySelectorAll('.workbench details')];
  function openLinkedTool() {
    const target = tools.find(tool => '#' + tool.id === location.hash);
    if (!target) return;
    target.open = true;
    document.querySelector('#features').scrollIntoView({ behavior: 'instant' });
  }
  window.addEventListener('hashchange', openLinkedTool);
  openLinkedTool();
  tools.forEach(tool => tool.addEventListener('toggle', () => {
    if (!tool.open) return;
    // Older browsers ignore the shared details name.
    tools.forEach(other => { if (other !== tool) other.open = false; });
    if (tool.contains(document.activeElement) && tool.getBoundingClientRect().top < 0 && matchMedia('(max-width: 860px)').matches) {
      tool.scrollIntoView({ block: 'start', behavior: 'instant' });
    }
  }));

  const play = document.querySelector('.play');
  const seek = document.querySelector('.timeline input');
  const clock = document.querySelector('#elapsed');
  const buttons = document.querySelectorAll('[data-stem]');
  const waveform = document.querySelector('.waveform');
  const error = document.querySelector('.audio-error');
  const duration = Number(seek.max);
  // RMS of the 20 s demo mix, in equal time bins. No audio downloads on page load.
  const levels = [
    22,12,13,10,8,16,13,10,11,17,10,11,7,10,8,22,11,11,9,7,17,13,18,12,16,10,12,6,9,7,
    22,12,10,11,8,17,13,11,13,18,12,11,5,8,7,23,11,10,9,7,18,13,15,12,18,10,11,6,10,12,
    22,12,11,10,8,16,13,11,13,17,11,11,5,8,6,22,11,12,10,8,17,13,18,12,16,9,12,7,10,8,
    22,12,12,10,8,18,13,11,11,18,11,12,7,8,7,23,11,10,9,7,18,13,15,12,18,10,11,6,7,5
  ];
  const bars = levels.map(level => {
    const bar = document.createElement('i');
    bar.style.height = (level / 23) ** 1.65 * 100 + '%';
    waveform.append(bar);
    return bar;
  });

  let context, tracks, startedAt, frame;
  let selection = 'mix';
  let offset = 0;
  let playing = false;
  let progress = 0;

  function showTime(seconds) {
    const elapsed = Math.floor(seconds);
    clock.textContent = '00:' + String(elapsed).padStart(2, '0');
    seek.value = seconds;
    seek.setAttribute('aria-valuetext', elapsed + ' 秒，共 20 秒');
    const count = Math.round(seconds * bars.length / duration);
    while (progress < count) bars[progress++].classList.add('heard');
    while (progress > count) bars[--progress].classList.remove('heard');
  }

  function stop(position) {
    cancelAnimationFrame(frame);
    for (const track of tracks) track.source.stop();
    offset = position;
    playing = false;
    play.classList.remove('playing');
    play.setAttribute('aria-label', '播放分轨示例');
    showTime(position);
  }

  function update() {
    const position = context.currentTime - startedAt;
    if (position >= duration) return stop(duration);
    showTime(position);
    frame = requestAnimationFrame(update);
  }

  function volume(name) {
    return selection === 'mix' || selection === name ? 1 : 0;
  }

  function start() {
    if (offset >= duration) offset = 0;
    // Schedule all stems against one clock. Soloing only changes the gains.
    const when = context.currentTime;
    for (const track of tracks) {
      const source = context.createBufferSource();
      source.buffer = track.buffer;
      source.connect(track.gain);
      track.gain.gain.cancelScheduledValues(when);
      track.gain.gain.setValueAtTime(volume(track.name), when);
      source.start(when, offset);
      track.source = source;
    }
    startedAt = when - offset;
    playing = true;
    play.classList.add('playing');
    play.setAttribute('aria-label', '暂停分轨示例');
    update();
  }

  async function loadTrack(name) {
    const response = await fetch('assets/demo-' + name + '.mp3');
    if (!response.ok) throw new Error('Audio unavailable');
    const buffer = await context.decodeAudioData(await response.arrayBuffer());
    const gain = context.createGain();
    gain.connect(context.destination);
    return { name, buffer, gain };
  }

  play.addEventListener('click', async () => {
    if (playing) return stop(Math.min(duration, context.currentTime - startedAt));
    if (play.hasAttribute('aria-busy')) return;
    error.textContent = '';
    play.setAttribute('aria-busy', 'true');
    try {
      context ??= new AudioContext();
      await context.resume();
      tracks ??= await Promise.all(['guitar', 'bass', 'drums'].map(loadTrack));
      start();
    } catch {
      error.textContent = '试听加载失败，请检查网络或浏览器音频设置后重试。';
    } finally {
      play.removeAttribute('aria-busy');
    }
  });

  buttons.forEach(button => button.addEventListener('click', () => {
    selection = button.dataset.stem;
    buttons.forEach(item => item.setAttribute('aria-pressed', String(item === button)));
    if (!playing) return;
    tracks.forEach(track => track.gain.gain.setTargetAtTime(volume(track.name), context.currentTime, .012));
  }));

  seek.addEventListener('input', () => {
    offset = Number(seek.value);
    if (!playing) return showTime(offset);
    stop(offset);
    if (offset < duration) start();
  });
  window.addEventListener('pagehide', () => {
    if (playing) stop(Math.min(duration, context.currentTime - startedAt));
  });
})();
