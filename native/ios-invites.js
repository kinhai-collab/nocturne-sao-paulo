/* Enkai iOS invitation parsing: no credentials or user data in deep links.
   Only the existing invitation UUID is accepted from approved destinations. */
(function (root) {
  'use strict';
  const WEB_HOST = 'kinhai-collab.github.io';
  const PREVIEW_HOST = 'enkai-invites.vercel.app';
  const PREFIX = '/nocturne-sao-paulo/';
  const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
  const CODE = /^[A-Za-z0-9_-]{22}$/;
  function decodeInvitation(code) {
    if (typeof code !== 'string' || !CODE.test(code)) return null;
    try {
      const value = atob(code.replace(/-/g, '+').replace(/_/g, '/') + '==');
      if (value.length !== 16) return null;
      const hex = [...value].map(c => c.charCodeAt(0).toString(16).padStart(2, '0')).join('');
      const uuid = [hex.slice(0,8), hex.slice(8,12), hex.slice(12,16),
        hex.slice(16,20), hex.slice(20)].join('-');
      return UUID.test(uuid) ? uuid : null;
    } catch { return null; }
  }
  function parseInviteLink(input) {
    if (typeof input !== 'string' || input.length > 2048 || /[\s\\]/.test(input)) return null;
    let url;
    try { url = new URL(input); } catch { return null; }
    if (url.username || url.password || url.port) return null;
    const native = url.protocol === 'enkai:' && url.host === 'invite' &&
      (url.pathname === '' || url.pathname === '/');
    const website = url.protocol === 'https:' && url.host === WEB_HOST;
    const planner = website && url.pathname === PREFIX + 'planner.html';
    const landing = website && (url.pathname === PREFIX + 'i.html' ||
      /^\/nocturne-sao-paulo\/invite\/[a-z0-9-]+\.html$/.test(url.pathname));
    const preview = url.protocol === 'https:' && url.host === PREVIEW_HOST && url.pathname === '/i';
    if (!native && !planner && !landing && !preview) return null;

    const seen = new Set();
    for (const [key, value] of url.searchParams) {
      if (seen.has(key)) return null;
      seen.add(key);
      if (key === 'code' || (key === 'theme' && ['supper-club','after-hours'].includes(value))) continue;
      if (preview && key === 'image' && value === 'food1') continue;
      if (preview && key === 'v' && /^[1-9]\d*$/.test(value) && Number.isSafeInteger(Number(value))) continue;
      return null;
    }
    if (input.includes('#')) {
      if (!(native || planner) || seen.has('code') || !url.hash.startsWith('#invite=')) return null;
      const candidate = url.hash.slice('#invite='.length);
      return UUID.test(candidate) ? candidate.toLowerCase() : null;
    }
    return decodeInvitation(url.searchParams.get('code'));
  }
  const api = Object.freeze({parseInviteLink, decodeInvitation});
  root.EnkaiIOSLinks = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof window !== 'undefined' ? window : globalThis);
