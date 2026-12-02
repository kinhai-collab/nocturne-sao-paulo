/* Only a validated invitation UUID crosses from the native bridge into the planner. */
(() => {
  'use strict';
  const cap = window.Capacitor;
  if (!cap?.isNativePlatform?.()) return;
  const app = cap.Plugins?.App || cap.registerPlugin?.('App');
  if (!app?.addListener) return;

  let openInvite;
  let pendingInvite;
  window.EnkaiNativeInvites = Object.freeze({
    onOpen(handler) {
      openInvite = handler;
      if (pendingInvite) {
        const uuid = pendingInvite;
        pendingInvite = null;
        openInvite(uuid);
      }
    }
  });

  function route(uuid) {
    if (openInvite) openInvite(uuid);
    else if (document.querySelector('#planner')) pendingInvite = uuid;
    else location.assign('/planner.html#invite=' + uuid);
  }

  let useLaunch = true;
  let launchEcho = null;
  function movedOn() {
    useLaunch = false;
    pendingInvite = null;
  }
  // The dock remains usable while session restoration is waiting on the network.
  document.addEventListener('click', event => {
    if (event.target.closest?.('a[href], [data-view], [data-action]')) movedOn();
  }, true);
  window.addEventListener('popstate', movedOn);
  window.addEventListener('pagehide', movedOn);
  app.addListener('appUrlOpen', data => {
    const uuid = window.EnkaiIOSLinks.parseInviteLink(data?.url);
    if (!uuid) return;
    const duplicate = uuid === launchEcho;
    useLaunch = false; // A new tap takes precedence over an outstanding launch lookup.
    launchEcho = null;
    if (!duplicate) route(uuid);
  });

  // The App plugin can return the same launch URL on every document load.
  // sessionStorage spans internal navigation and ends with the WebView session.
  const launchKey = 'enkai-ios-launch-checked';
  if (!app.getLaunchUrl || sessionStorage.getItem(launchKey)) return;
  sessionStorage.setItem(launchKey, '1');
  // A repeat tap from another app starts a new activation.
  app.addListener('pause', () => { useLaunch = false; launchEcho = null; });
  app.getLaunchUrl().then(data => {
    const uuid = window.EnkaiIOSLinks.parseInviteLink(data?.url);
    if (useLaunch && uuid) {
      launchEcho = uuid;
      route(uuid);
    }
  }).catch(() => {});
})();
