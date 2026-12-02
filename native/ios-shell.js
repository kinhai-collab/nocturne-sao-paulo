/* Native invitation handoff remains on the website until the link slice. */
(() => {
  'use strict';
  const cap = window.Capacitor;
  if (!cap?.isNativePlatform?.()) return;
  const webPlanner = 'https://kinhai-collab.github.io/nocturne-sao-paulo/planner.html';
  const handleInvite = raw => {
    const uuid = window.EnkaiIOSLinks?.parseInviteLink(raw);
    if (!uuid) return;
    const browser = cap.Plugins?.Browser;
    const target = new URL(webPlanner);
    target.hash = '#invite=' + encodeURIComponent(uuid);
    if (browser?.open) browser.open({url: target.href}).catch(() => {});
  };
  const app = cap.Plugins?.App;
  if (app?.addListener) {
    app.addListener('appUrlOpen', data => handleInvite(data?.url));
    app.getLaunchUrl?.().then(data => handleInvite(data?.url)).catch(() => {});
  }
})();
