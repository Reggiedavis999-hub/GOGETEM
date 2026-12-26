/* Studio identity: the GOGETDATBIH backdrop and the LLSIAHLOC!! entrance. Looks only; no audio. */
(() => {
  const KEY = 'studio-brand';
  const look = { opacity: 0.55, scale: 1, pos: 0, glow: 0.5 };
  try { Object.assign(look, JSON.parse(localStorage.getItem(KEY)) || {}); } catch (err) { /* private mode */ }
  const apply = () => {
    for (const [k, v] of Object.entries(look)) document.documentElement.style.setProperty(`--brand-${k}`, v);
  };
  apply();
  for (const input of document.querySelectorAll('[data-brand]')) {
    input.value = look[input.dataset.brand];
    input.addEventListener('input', () => {
      look[input.dataset.brand] = Number(input.value);
      apply();
      try { localStorage.setItem(KEY, JSON.stringify(look)); } catch (err) { /* private mode */ }
    });
  }
  window.studioEntrance = () => {
    const el = document.getElementById('entrance');
    el.classList.remove('go');
    void el.offsetWidth;   // restart the animation
    el.classList.add('go');
  };
})();
