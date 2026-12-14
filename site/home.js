(() => {
  // Native lazy loading can fetch the initially expanded panel several screens early.
  const preview = document.querySelector('#practice img[data-src]');
  preview.hidden = false;
  function loadPreview() {
    preview.src = preview.dataset.src;
    delete preview.dataset.src;
  }
  if ('IntersectionObserver' in window) {
    const observer = new IntersectionObserver(entries => {
      if (!entries.some(entry => entry.isIntersecting)) return;
      observer.disconnect();
      loadPreview();
    }, { rootMargin: '120px 0px' });
    observer.observe(preview);
  } else loadPreview();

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
  const stems = [...buttons].filter(button => button.dataset.audio);
  const introEnd = 4.5;
  let playable = duration;
  let requested = false;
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

  function position() {
    return startedAt == null ? offset : Math.min(playable, context.currentTime - startedAt);
  }

  function stop(time) {
    cancelAnimationFrame(frame);
    for (const track of tracks) {
      for (const source of track.sources) source.stop();
      track.sources.length = 0;
    }
    startedAt = null;
    offset = time;
    playing = false;
    play.removeAttribute('aria-busy');
    play.classList.remove('playing');
    play.setAttribute('aria-label', '播放分轨示例');
    showTime(time);
  }

  function waitForAudio(time) {
    startedAt = null;
    offset = time;
    play.setAttribute('aria-busy', 'true');
    showTime(time);
  }

  function update() {
    const time = position();
    if (time >= duration) return stop(duration);
    if (time >= playable) return waitForAudio(playable);
    showTime(time);
    frame = requestAnimationFrame(update);
  }

  function volume(name) {
    return selection === 'mix' || selection === name ? 1 : 0;
  }

  // Start and stop the three sources at the same audio samples, independently of UI frames.
  function schedule(when, from) {
    for (const track of tracks) {
      const source = context.createBufferSource();
      source.buffer = track.buffer;
      source.connect(track.gain);
      source.start(when, from, playable - from);
      track.sources.push(source);
    }
    startedAt = when - from;
  }

  function start() {
    if (offset >= duration) offset = 0;
    playing = true;
    play.classList.add('playing');
    play.setAttribute('aria-label', '暂停分轨示例');
    if (offset >= playable) return waitForAudio(offset);
    play.removeAttribute('aria-busy');
    const when = context.currentTime;
    for (const track of tracks) {
      track.gain.gain.cancelScheduledValues(when);
      track.gain.gain.setValueAtTime(volume(track.name), when);
    }
    schedule(when, offset);
    update();
  }

  let audioFiles;
  function fetchAudio() {
    return audioFiles ??= Promise.all(stems.map(async button => {
      const response = await fetch(button.dataset.audio);
      if (!response.ok) throw new Error('Audio unavailable');
      return response;
    })).catch(error => {
      audioFiles = undefined;
      throw error;
    });
  }

  // A hover or a solo selection can begin fetching. Only Play creates audio nodes.
  function warmAudio() {
    if (!tracks && !navigator.connection?.saveData) fetchAudio().catch(() => {});
  }
  // A stationary pointer over Play on a returning visit isn't playback intent.
  play.addEventListener('pointermove', warmAudio, { once: true });
  document.querySelector('.stems').addEventListener('click', warmAudio, { once: true });

  // These 20 s constant-bitrate MP3s contain about 4.94 s of decodable audio
  // in their first quarter. Leave the incomplete final frames out of playback.
  async function decodeIntro(response) {
    const length = Number(response.headers.get('content-length'));
    if (!length || !response.body) throw new Error('Full download required');
    const reader = response.clone().body.getReader();
    const bytes = new Uint8Array(Math.floor(length / 4));
    try {
      for (let at = 0; at < bytes.length;) {
        const { value, done } = await reader.read();
        if (done) throw new Error('Short audio stream');
        bytes.set(value.subarray(0, bytes.length - at), at);
        at += value.length;
      }
    } finally {
      reader.cancel().catch(() => {});
    }
    const buffer = await context.decodeAudioData(bytes.buffer);
    if (Math.abs(buffer.duration - 4.938) > .005) throw new Error('Unsupported partial decode');
    return buffer;
  }

  function audioError() {
    if (playing) stop(position());
    tracks = undefined;
    playable = duration;
    error.textContent = '试听加载失败，请检查网络或浏览器音频设置后重试。';
  }

  async function loadAudio(responses) {
    // Read both versions from one HTTP response per stem. Decoders that need
    // complete files and seeks beyond the intro use the original full mix.
    const intro = offset < introEnd && Promise.all(responses.map(decodeIntro));
    const full = Promise.all(responses.map(async response => {
      const buffer = await context.decodeAudioData(await response.arrayBuffer());
      if (buffer.duration < duration - .1) throw new Error('Incomplete audio');
      return buffer;
    }));
    const buffers = await (intro ? Promise.race([intro.catch(() => full), full]) : full);
    tracks = buffers.map((buffer, i) => {
      const gain = context.createGain();
      gain.connect(context.destination);
      return { name: stems[i].dataset.stem, buffer, gain, sources: [] };
    });
    if (buffers[0].duration >= duration - .1) return;
    playable = introEnd;
    full.then(complete => {
      tracks.forEach((track, i) => { track.buffer = complete[i]; });
      playable = duration;
      if (!playing) return;
      if (startedAt == null) return start();
      schedule(Math.max(context.currentTime, startedAt + introEnd), introEnd);
    }).catch(audioError);
  }

  play.addEventListener('click', async () => {
    if (playing) return stop(position());
    if (play.hasAttribute('aria-busy')) return;
    requested = true;
    error.textContent = '';
    play.setAttribute('aria-busy', 'true');
    try {
      context ??= new AudioContext();
      const ready = context.resume();
      if (!tracks) {
        const [, responses] = await Promise.all([ready, fetchAudio()]);
        audioFiles = undefined;
        await loadAudio(responses);
      } else await ready;
      if (requested) start();
    } catch {
      audioError();
    } finally {
      if (!playing) play.removeAttribute('aria-busy');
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
    requested = false;
    if (playing) stop(position());
  });
})();
