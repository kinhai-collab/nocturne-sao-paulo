'use strict';

const plannerProfile = (() => {
  const maxSourceBytes = 5 * 1024 * 1024;
  const maxPhotoBytes = 100 * 1024;
  const maxBioLength = 280;
  const decodeMessage = 'This device could not open that photo. Try a JPEG or PNG.';
  const unavailableMessage = "Profile photos aren't available right now";
  let owner;

  function secureUrl(value) {
    try {
      const url = new URL(value);
      return url.protocol === 'https:' && !url.username && !url.password ? url.href : '';
    } catch { return ''; }
  }

  function label(fallbackName, profile, {preserveLabel = false} = {}) {
    const names = (preserveLabel ? [fallbackName] : [profile?.name, fallbackName])
      .filter(name => typeof name === 'string').map(name => name.trim()).filter(Boolean);
    return names.find(name => !/[^\s@]+@[^\s@]+/u.test(name)) || (names.length ? 'Enkai member' : 'Guest');
  }

  function avatar(fallbackName, profile, options = {}) {
    const name = label(fallbackName, profile, options);
    const useProfileInitials = !options.preserveLabel && name === profile?.name &&
      typeof profile.initials === 'string' && profile.initials.trim() && !profile.initials.includes('@');
    const initials = useProfileInitials ? profile.initials : name.split(/\s+/u).slice(0, 2).map(word => Array.from(word)[0]).join('').toUpperCase();
    const color = /^#[0-9a-f]{6}$/i.test(profile?.color) ? profile.color : '#455b57';
    const urls = [profile?.url, ...(Array.isArray(profile?.fallbackUrls) ? profile.fallbackUrls : [])];
    const [first, ...later] = [...new Set(urls.map(secureUrl).filter(Boolean))];
    return `<span class="profile-avatar" style="background-color:${color}"><span aria-hidden="true">${escape(initials)}</span>` +
      (first ? `<img data-profile-image data-fallbacks="${escape(JSON.stringify(later))}" src="${escape(first)}" width="36" height="36" alt="Profile photo of ${escape(name)}" referrerpolicy="no-referrer">` : '') + '</span>';
  }

  document.addEventListener('error', event => {
    const image = event.target;
    if (!image.matches?.('img[data-profile-image]')) return;
    const urls = JSON.parse(image.dataset.fallbacks);
    const next = urls.shift();
    if (next) {
      image.dataset.fallbacks = JSON.stringify(urls);
      image.src = next;
    } else image.remove();
  }, true);

  function person(fallbackName, profile, options = {}) {
    const name = label(fallbackName, profile, options);
    return `<span class="profile-person">${avatar(fallbackName, profile, options)}<span>${escape(name)}` +
      (options.showBio && profile?.bio ? `<small class="profile-bio">${escape(profile.bio)}</small>` : '') + '</span></span>';
  }

  async function validatePhoto(file) {
    if (!file || !file.size) throw Error('Choose a photo to upload.');
    if (file.size > maxSourceBytes) throw Error('Choose a photo that is 5 MB or smaller.');
    const bytes = new Uint8Array(await file.slice(0, 128).arrayBuffer());
    const header = String.fromCharCode(...bytes);
    if (header.startsWith('\xff\xd8\xff') || header.startsWith('\x89PNG\r\n\x1a\n') ||
        (header.startsWith('RIFF') && header.slice(8, 12) === 'WEBP')) return;
    if (header.slice(4, 8) === 'ftyp') {
      const brands = [header.slice(8, 12), ...(header.slice(16).match(/.{4}/gs) || [])];
      if (brands.some(brand => /^(heic|heix|hevc|hevx|heim|heis|hevm|hevs|mif1|msf1)$/.test(brand)) &&
          !brands.some(brand => ['avif', 'avis'].includes(brand))) return;
    }
    throw Error('Choose a JPEG, PNG, WebP, HEIC or HEIF photo.');
  }

  async function transformPhoto(file) {
    await validatePhoto(file);
    const objectUrl = URL.createObjectURL(file);
    try {
      const image = new Image();
      await new Promise((resolve, reject) => {
        image.onload = resolve;
        image.onerror = () => reject(Error(decodeMessage));
        image.src = objectUrl;
      });
      const side = Math.min(image.naturalWidth, image.naturalHeight);
      if (!side) throw Error(decodeMessage);
      const canvas = document.createElement('canvas');
      canvas.width = canvas.height = 256;
      const context = canvas.getContext('2d');
      if (!context) throw Error(decodeMessage);
      context.fillStyle = '#ffffff';
      context.fillRect(0, 0, 256, 256);
      context.imageSmoothingQuality = 'high';
      context.drawImage(image, (image.naturalWidth - side) / 2, (image.naturalHeight - side) / 2, side, side, 0, 0, 256, 256);
      for (const mime of ['image/webp', 'image/jpeg']) {
        for (const quality of [0.88, 0.72, 0.55, 0.4]) {
          const blob = await new Promise(resolve => {
            try { canvas.toBlob(resolve, mime, quality); } catch { resolve(null); }
          });
          if (!blob || blob.type !== mime) break; // Unsupported encoders can silently produce PNG.
          if (blob.size > 0 && blob.size <= maxPhotoBytes) return blob;
        }
      }
      throw Error('This photo is too large after resizing. Try a different photo.');
    } finally { URL.revokeObjectURL(objectUrl); }
  }

  function uploadBody(blob) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve({mime: blob.type, data: reader.result.split(',')[1]});
      reader.onerror = () => reject(Error(decodeMessage));
      reader.readAsDataURL(blob);
    });
  }

  function clear() { owner = null; }

  function account() {
    if (!credential) return null;
    if (owner?.session !== credential || owner.epoch !== socialEpoch) {
      owner = {session: credential, epoch: socialEpoch, draft: null, edits: 0, canDraft: false, permissionVersion: 0};
    }
    return owner;
  }

  function preferences(caps) {
    const state = account();
    if (!state) return;
    const enabled = caps?.consent === 'granted' && caps.learningEnabled === true &&
      ['ai_signals', 'ai_recommend', 'ai_explanations'].every(flag => caps.flags?.[flag] === true);
    if (enabled !== state.canDraft) state.permissionVersion++;
    state.canDraft = enabled;
    state.updateControls?.();
  }

  async function settings(container) {
    const state = account();
    if (!state || !container) return;
    const current = () => owner === state && credential === state.session && socialEpoch === state.epoch &&
      state.container === container && container.isConnected;
    state.container = container;
    state.updateControls = null;
    container.innerHTML = '<p role="status">Loading your profile…</p>';
    let profile;
    try {
      await state.write;
      if (!current()) return;
      ({profile} = await socialRequest('profile-get'));
      if (!profile || typeof profile.bio !== 'string') throw Error();
    } catch {
      if (!current()) return;
      container.innerHTML = '<p class="muted" role="status">' + unavailableMessage + '</p>';
      return;
    }
    if (!current()) return;
    setSettingsSummary(container, profile.name, settingsAccountFallback);
    container.innerHTML = `<div data-profile-person></div>
      <label>Profile photo<input data-photo type="file" accept="image/jpeg,image/png,image/webp,image/heic,image/heif,.heic,.heif" aria-describedby="photo-help"></label>
      <small id="photo-help"></small>
      <div><button type="button" data-remove-photo>Remove photo</button></div>
      <label class="option"><input type="checkbox" data-gravatar aria-describedby="gravatar-help"> Use Gravatar</label>
      <small id="gravatar-help"></small>
      <label for="food-bio"><strong>About my food tastes</strong></label>
      <textarea id="food-bio" rows="3" aria-describedby="bio-count"></textarea><small id="bio-count"></small>
      <p data-draft-help></p>
      <div class="row"><button type="button" data-draft></button><button type="button" data-save>Save bio</button><button type="button" data-clear>Clear bio</button></div>
      <label class="option"><input type="checkbox" data-share> Show to my connections</label>
      <p data-profile-status role="status"></p>`;
    const field = selector => container.querySelector(selector);
    const bio = field('textarea'), file = field('[data-photo]'), gravatar = field('[data-gravatar]'), share = field('[data-share]');
    const generate = field('[data-draft]'), save = field('[data-save]'), clearBio = field('[data-clear]'), remove = field('[data-remove-photo]');
    const status = field('[data-profile-status]');
    let generating = false;
    function updateControls() {
      if (!current()) return;
      const busy = Boolean(state.write);
      file.disabled = gravatar.disabled = share.disabled = remove.disabled = busy;
      save.disabled = busy || bio.value === profile.bio;
      clearBio.disabled = busy || (!bio.value && !profile.bio);
      generate.disabled = busy || generating || !state.canDraft;
      generate.textContent = bio.value ? 'Regenerate draft' : 'Draft with AI';
      field('[data-draft-help]').textContent = state.canDraft
        ? 'OpenAI can draft a bio from food categories in your taste profile. Save any draft you want to keep.'
        : 'You can write your own bio. AI drafts require AI permission and an enabled taste profile.';
      field('#bio-count').textContent = Array.from(bio.value).length + ' of 280 characters';
    }
    state.updateControls = updateControls;
    function paint() {
      field('[data-profile-person]').innerHTML = person('Your account', profile);
      const source = {upload: 'Uploaded photo', provider: 'Sign-in photo', gravatar: 'Gravatar', initials: 'Initials'};
      field('#photo-help').textContent = (source[profile.source] || 'Initials') + ' selected. Choose a photo up to 5 MB. It will be cropped to a square.';
      remove.hidden = profile.hasUpload !== true && profile.source !== 'upload';
      share.checked = profile.showBio === true;
      gravatar.checked = profile.gravatarEnabled === true;
      field('#gravatar-help').textContent = 'When enabled, Enkai shares a hash of your email address with Gravatar to look up your photo.' +
        (gravatar.checked && profile.gravatarReady === false ? ' Sign in again with an account email to look up your Gravatar.' : '');
      bio.value = state.draft ?? profile.bio;
      updateControls();
    }
    paint();

    bio.oninput = () => {
      if (!current()) return;
      const characters = Array.from(bio.value);
      if (characters.length > maxBioLength) bio.value = characters.slice(0, maxBioLength).join('');
      state.edits++;
      state.draft = bio.value;
      status.textContent = characters.length > maxBioLength ? 'Your bio can be up to 280 characters.' : '';
      updateControls();
    };

    async function write(action, payload, notice) {
      if (state.write || !current()) return;
      if (typeof payload.bio === 'string') state.edits++;
      const revision = state.edits;
      status.textContent = action === 'profile-upload' ? 'Preparing your photo…' : 'Saving…';
      const pending = (async () => {
        const body = typeof payload === 'function' ? await payload() : payload;
        // Image decoding can finish after the user has changed accounts.
        if (owner !== state || state.session !== credential || state.epoch !== socialEpoch) return;
        const result = await socialRequest(action, body);
        if (typeof result?.profile?.bio !== 'string') throw Error();
        if (owner !== state) return;
        profile = result.profile;
        if (typeof body.bio === 'string' && state.edits === revision) state.draft = null;
      })();
      state.write = pending.catch(() => {});
      updateControls();
      try {
        await pending;
        if (current()) status.textContent = notice;
      } catch (error) {
        if (current()) status.textContent = error instanceof PhotoError ? error.message : unavailableMessage;
      } finally {
        state.write = null;
        if (current()) paint();
      }
    }
    file.onchange = () => {
      const chosen = file.files[0];
      file.value = '';
      if (chosen) return write('profile-upload', async () => {
        try { return await uploadBody(await transformPhoto(chosen)); }
        catch (error) { throw new PhotoError(error.message || decodeMessage); }
      }, 'Photo updated.');
    };
    remove.onclick = () => write('profile-remove', {}, 'Uploaded photo removed.');
    gravatar.onchange = () => write('profile-save', {gravatarEnabled: gravatar.checked}, 'Photo preference saved.');
    share.onchange = () => write('profile-save', {showBio: share.checked}, share.checked ? 'Bio visible to your connections.' : 'Bio is private.');
    save.onclick = () => write('profile-save', {bio: bio.value}, 'Bio saved.');
    clearBio.onclick = () => write('profile-save', {bio: ''}, 'Bio cleared.');
    generate.onclick = async () => {
      if (!current() || generate.disabled || !state.canDraft) return;
      const revision = state.edits, permission = state.permissionVersion;
      generating = true;
      updateControls();
      status.textContent = 'Drafting your bio…';
      try {
        const result = await socialRequest('ai-bio-draft');
        if (!current()) return;
        if (!state.canDraft || permission !== state.permissionVersion) { status.textContent = ''; return; }
        if (state.edits !== revision) { status.textContent = 'Your edits have been kept.'; return; }
        if (typeof result?.draft !== 'string' || !result.draft.trim() || Array.from(result.draft).length > maxBioLength) throw Error();
        state.draft = bio.value = result.draft;
        state.edits++;
        status.textContent = 'Draft ready. Edit or save your bio.';
      } catch {
        if (current()) status.textContent = 'No draft is available. You can write your own bio.';
      } finally {
        generating = false;
        updateControls();
      }
    };
  }

  class PhotoError extends Error {}
  return {avatar, label, person, settings, preferences, clear, transformPhoto};
})();
