(() => {
  const menuButton = document.querySelector('.menu-toggle');
  const mobileNav = document.querySelector('#mobile-nav');
  function closeMenu() { if (!menuButton || !mobileNav) return; mobileNav.hidden = true; menuButton.setAttribute('aria-expanded', 'false'); menuButton.setAttribute('aria-label', '打开导航'); }
  menuButton?.addEventListener('click', () => { mobileNav.hidden = !mobileNav.hidden; menuButton.setAttribute('aria-expanded', String(!mobileNav.hidden)); menuButton.setAttribute('aria-label', mobileNav.hidden ? '打开导航' : '关闭导航'); });
  mobileNav?.querySelectorAll('a').forEach(link => link.addEventListener('click', closeMenu));
  document.addEventListener('keydown', event => { if (event.key === 'Escape') closeMenu(); });
  let toastTimer;
  function toast(text) { const target = document.querySelector('#toast'); if (!target) return; target.textContent = text; target.classList.add('visible'); clearTimeout(toastTimer); toastTimer = setTimeout(() => target.classList.remove('visible'), 3600); }
  document.querySelectorAll('[data-copy]').forEach(button => button.addEventListener('click', async () => {
    const groupNumber = button.dataset.copy;
    try { await navigator.clipboard.writeText(groupNumber); toast(`群号 ${groupNumber} 已复制，用 QQ 搜索即可加入。`); }
    catch { toast(`群号 ${groupNumber}，请长按或选中群号复制。`); }
  }));
})();
