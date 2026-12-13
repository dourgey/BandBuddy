(() => {
  const root = document.documentElement;
  const validTheme = theme => theme === 'light' || theme === 'dark';
  const url = new URL(location.href);
  const linkedTheme = url.searchParams.get('theme');
  if (validTheme(linkedTheme)) {
    root.dataset.theme = linkedTheme;
    url.searchParams.delete('theme');
    history.replaceState(history.state, '', url);
  }
  try {
    if (validTheme(linkedTheme)) localStorage.setItem('bandbuddy-theme', linkedTheme);
    const savedTheme = localStorage.getItem('bandbuddy-theme');
    if (validTheme(savedTheme)) root.dataset.theme = savedTheme;
    const motion = localStorage.getItem('bandbuddy-motion');
    if (motion === 'paused' || motion === 'playing') root.dataset.motion = motion;
  } catch { /* Storage is optional. */ }

  document.addEventListener('DOMContentLoaded', () => {
    const buttons = document.querySelectorAll('.theme-toggle');
    const links = document.querySelectorAll('a[data-theme-link]');
    const themeColor = document.querySelector('meta[name="theme-color"]');
    function reflectTheme() {
      const dark = root.dataset.theme !== 'light';
      for (const button of buttons) {
        button.title = dark ? '切换到浅色模式' : '切换到深色模式';
        button.setAttribute('aria-label', button.title);
      }
      themeColor?.setAttribute('content', getComputedStyle(root).getPropertyValue('--bg').trim());
      for (const link of links) {
        const destination = new URL(link.href);
        destination.searchParams.set('theme', dark ? 'dark' : 'light');
        link.href = destination.href;
      }
    }
    reflectTheme();
    for (const button of buttons) button.addEventListener('click', () => {
      root.dataset.theme = root.dataset.theme === 'light' ? 'dark' : 'light';
      try { localStorage.setItem('bandbuddy-theme', root.dataset.theme); } catch { /* optional */ }
      reflectTheme();
      document.dispatchEvent(new Event('bandbuddy-theme-change'));
    });
  });
})();
