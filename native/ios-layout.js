(() => {
  'use strict';
  const viewport = window.visualViewport;
  if (!viewport) return;
  const root = document.documentElement;
  function fitPanel() {
    const field = document.activeElement;
    const editing = field?.matches('input, textarea, select') && field.closest('dialog[open]');
    const inset = Math.max(0, window.innerHeight - viewport.height - viewport.offsetTop);
    // A keyboard that already resizes the layout viewport needs no adjustment.
    if (!editing || viewport.scale !== 1 || window.innerHeight - viewport.height < 1) {
      root.removeAttribute('data-panel-keyboard');
      for (const name of ['--enkai-visible-height', '--enkai-visible-top', '--enkai-keyboard-inset'])
        root.style.removeProperty(name);
      return;
    }
    root.setAttribute('data-panel-keyboard', '');
    root.style.setProperty('--enkai-visible-height', viewport.height + 'px');
    root.style.setProperty('--enkai-visible-top', viewport.offsetTop + 'px');
    root.style.setProperty('--enkai-keyboard-inset', inset + 'px');
    const bounds = field.getBoundingClientRect();
    if (bounds.bottom > viewport.offsetTop + viewport.height || bounds.top < viewport.offsetTop)
      field.scrollIntoView({block: 'center'});
  }
  viewport.addEventListener('resize', fitPanel);
  viewport.addEventListener('scroll', fitPanel);
  document.addEventListener('focusin', fitPanel);
  document.addEventListener('focusout', () => requestAnimationFrame(fitPanel));
})();
