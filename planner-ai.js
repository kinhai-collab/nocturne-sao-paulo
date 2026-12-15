'use strict';

const plannerAi = (() => {
  let profileWrite;
  let recommendationRead;

  function updateBioPreferences(caps) {
    if (typeof plannerProfile !== 'undefined') plannerProfile.preferences(caps);
  }

  function clear() {
    document.querySelectorAll('[data-ai-ui]').forEach(element => element.remove());
    profileWrite = null;
    recommendationRead = null;
  }

  // Every callback belongs to one signed-in view. A new login, linked account,
  // closed dinner, or detached Settings card invalidates both reads and clicks.
  function viewGuard(anchor, meal) {
    const session = credential, epoch = socialEpoch;
    return () => Boolean(session && session === credential && epoch === socialEpoch && anchor.isConnected &&
      (!meal || (panel.open && activeMeal?.id === meal.id && state.meals.some(item =>
        item.id === meal.id && Boolean(item.organizer && !item.hostRemoved) === Boolean(meal.organizer && !meal.hostRemoved)))));
  }

  // A refresh can revoke access or change the role while the dinner is open.
  function refreshDinner() {
    const section = panel.querySelector('[data-ai-dinner]');
    if (section && !section.dinnerIsCurrent()) section.remove();
  }

  function addSection(after, title, level) {
    const section = document.createElement('section');
    section.dataset.aiUi = '';
    section.className = 'card stack ai-section';
    const heading = document.createElement(level);
    heading.textContent = title;
    section.append(heading);
    after.after(section);
    return section;
  }

  function addBody(section) {
    const body = document.createElement('div');
    body.className = 'stack';
    section.append(body);
    return body;
  }

  function addSettingsSection(after, id, title, icon, summary) {
    after.insertAdjacentHTML('afterend', settingsSection(id, title, icon, summary));
    const section = after.nextElementSibling;
    section.dataset.aiUi = '';
    section.classList.add('ai-section');
    return section;
  }

  function askConsent(section, caps, current, onSaved) {
    if (!current() || section.querySelector('dialog[open]')) return;
    const dialog = document.createElement('dialog');
    dialog.setAttribute('aria-labelledby', 'ai-consent-title');
    dialog.innerHTML = `<div class="stack"><h2 id="ai-consent-title">Restaurant explanations</h2>
      <p>Enkai can use <strong>OpenAI</strong> to write short explanations for restaurant suggestions. We send the restaurant names, the options for your date and a one-line summary such as 'Fri 7 PM works for the group'. We never send your calendar events, email, phone number or contacts.</p>
      <p>If you ask for a food bio draft, Enkai sends food categories from your taste profile to OpenAI.</p>
      <div class="row"><button type="button" data-consent="granted">Allow</button><button type="button" data-consent="declined">Not now</button></div>
      <p role="status"></p></div>`;
    section.append(dialog);
    let saving = false;
    dialog.oncancel = event => { if (saving) event.preventDefault(); };
    dialog.onclose = () => dialog.remove();
    dialog.onclick = async event => {
      const choice = event.target.closest('[data-consent]')?.dataset.consent;
      if (!choice || saving || !current()) return;
      saving = true;
      const buttons = dialog.querySelectorAll('button');
      buttons.forEach(button => { button.disabled = true; });
      try {
        const result = await socialRequest('ai-consent-set', {status: choice});
        if (result?.ok !== true) throw Error();
        caps.consent = choice;
        if (!current()) return;
        updateBioPreferences(caps);
        dialog.close();
        onSaved();
      } catch {
        if (current()) dialog.querySelector('[role=status]').textContent = 'Couldn’t save your choice. Try again.';
      } finally {
        saving = false;
        buttons.forEach(button => { button.disabled = false; });
      }
    };
    dialog.showModal();
  }

  function card(option, index, mealName) {
    const source = {dinner: mealName + ' option', suggestion: 'Guest suggestion', list: 'Your place list'}[option.source];
    const link = option.placeId ? '<a href="https://www.google.com/maps/search/?api=1&amp;query=' +
      escape(encodeURIComponent(option.name)) + '&amp;query_place_id=' + escape(encodeURIComponent(option.placeId)) +
      '" target="_blank" rel="noopener noreferrer">View on Maps</a>' : '';
    return `<article class="card stack"><h4>${escape(option.name)}</h4><p>${escape(option.why)}</p>
      ${option.tradeoffs ? '<p>Trade-offs · ' + escape(option.tradeoffs) + '</p>' : ''}
      <small>${escape(source)} · ${escape(option.confidence)} confidence</small>
      ${option.aiWritten === true ? '<small>Written with AI</small>' : ''}
      <div class="row">${link}<button type="button" data-dismiss="${index}" aria-label="Not for us — ${escape(option.name)}">Not for us</button></div></article>`;
  }

  async function readSuggestions(meal, consent) {
    // Opening a host's Find a time history can repaint the same dinner while
    // its explanation request is still running. Reuse that pending read.
    const current = recommendationRead;
    if (current?.session === credential && current.epoch === socialEpoch && current.id === meal.id &&
        current.version === meal.version && current.consent === consent) return current.request;
    const read = {session: credential, epoch: socialEpoch, id: meal.id, version: meal.version, consent,
      request: socialRequest('ai-recommend', {id: meal.id})};
    recommendationRead = read;
    try { return await read.request; }
    finally { if (read === recommendationRead) recommendationRead = null; }
  }

  async function dinner(meal, anchor) {
    if (!anchor || !meal?.id) return;
    const current = viewGuard(anchor, meal);
    if (!current()) return;
    const caps = (await readAccountInfo())?.aiCapabilities;
    if (!current() || caps?.flags?.ai_recommend !== true) return;
    const section = addSection(anchor, 'Suggestions', 'h3');
    section.dataset.aiDinner = '';
    section.dinnerIsCurrent = current;
    const body = addBody(section);
    const status = document.createElement('p');
    status.setAttribute('role', 'status');
    section.append(status);

    async function load() {
      if (!current()) return;
      body.onclick = null;
      body.textContent = '';
      status.textContent = 'Loading suggestions…';
      try {
        const result = await readSuggestions(meal, caps.consent);
        if (!current()) return;
        const options = result.options;
        if (!Array.isArray(options)) throw Error();
        const mealName = mealLabel(meal);
        const empty = 'No restaurant suggestions for this ' + mealName.toLowerCase() + ' yet.';
        status.textContent = options.length ? '' : empty;
        body.innerHTML = (result.matcherSummary ? '<p>' + escape(result.matcherSummary) + '</p>' : '') +
          options.map((option, index) => card(option, index, mealName)).join('');
        body.onclick = async event => {
          const button = event.target.closest('[data-dismiss]');
          if (!button || button.disabled || !current()) return;
          const option = options[Number(button.dataset.dismiss)];
          if (!option) return;
          button.disabled = true;
          try {
            const result = await socialRequest('ai-dismiss', {id: meal.id, name: option.name, placeId: option.placeId});
            if (result?.ok !== true) throw Error();
            if (!current()) return;
            button.closest('article').remove();
            status.textContent = body.querySelector('article') ? 'Suggestion dismissed.' : empty;
            const next = body.querySelector('[data-dismiss]') || section.querySelector('h3');
            if (!next.hasAttribute('tabindex') && next.tagName === 'H3') next.tabIndex = -1;
            next.focus();
          } catch {
            if (current()) status.textContent = 'Couldn’t dismiss this suggestion. Try again.';
            button.disabled = false;
          }
        };
      } catch (error) {
        if (!current()) return;
        if (error.message === 'unavailable') { section.remove(); return; }
        status.textContent = 'Couldn’t load suggestions.';
        body.innerHTML = '<button type="button">Try again</button>';
        body.onclick = load;
      }
    }

    if (caps.flags.ai_explanations === true && !['granted', 'declined'].includes(caps.consent)) {
      body.innerHTML = '<button type="button">View suggestions</button>';
      body.onclick = () => ['granted', 'declined'].includes(caps.consent) ? load() : askConsent(section, caps, current, load);
    } else await load();
  }

  const activity = {
    vote: 'Voted for', suggest: 'Suggested', rsvp: 'Responded to a date',
    'list-save': 'Saved', 'list-remove': 'Removed from a list', 'guide-heart': 'Saved from a guide',
    shown: 'Shown', dismissed: 'Dismissed', chosen: 'Chosen'
  };

  function profileItem(item) {
    const date = new Date(item.createdAt);
    const time = Number.isFinite(date.getTime())
      ? '<time datetime="' + date.toISOString() + '">' + escape(date.toLocaleDateString(undefined, {dateStyle: 'medium'})) + '</time>'
      : '';
    const label = (activity[item.kind] || 'Restaurant activity') + (item.name ? ' · ' + item.name : '');
    return `<li><div class="row spread"><span>${escape(label)}<br><small>${time}</small></span>
      <button type="button" data-remove="${escape(item.id)}" aria-label="Remove ${escape(label)}">Remove</button></div></li>`;
  }

  function learningSummary(caps) {
    if (typeof caps.learningEnabled !== 'boolean') return 'Tap to view';
    return caps.learningEnabled ? 'Learning on' : 'Learning off';
  }

  async function profile(section, caps) {
    const current = viewGuard(section);
    const content = section.querySelector('[data-settings-body]');
    const body = addBody(content);
    const status = document.createElement('p');
    status.setAttribute('role', 'status');
    content.append(status);
    let editing = false;
    async function load(notice = '') {
      status.textContent = 'Loading your taste profile…';
      try {
        // A Settings re-render can replace this section while a write is saving.
        await profileWrite;
        if (!current()) return;
        const data = await socialRequest('ai-profile-get');
        if (!current()) return;
        if (typeof data?.learningEnabled !== 'boolean' || !Array.isArray(data.items)) throw Error();
        caps.learningEnabled = data.learningEnabled;
        setSettingsSummary(section, learningSummary(caps));
        updateBioPreferences(caps);
        status.textContent = notice;
        body.innerHTML = `<label class="option"><input type="checkbox" role="switch" data-learning ${data.learningEnabled ? 'checked' : ''}>
          <span>Learn from my restaurant choices</span></label>
          ${data.items.length ? '<ul class="stack">' + data.items.map(profileItem).join('') +
            '</ul><details><summary>Delete all</summary><p>Permanently remove every item in your taste profile?</p><button type="button" data-clear>Delete all items</button></details>' :
            '<p>No items in your taste profile.</p>'}`;
      } catch (error) {
        if (!current()) return;
        if (error.message === 'unavailable') { section.remove(); return; }
        body.innerHTML = '<button type="button" data-retry>Try again</button>';
        status.textContent = 'Couldn’t load your taste profile.';
      }
    }

    async function save(action, payload, notice) {
      if (editing || !current()) return;
      editing = true;
      body.querySelectorAll('button, input').forEach(control => { control.disabled = true; });
      const pending = socialRequest(action, payload);
      profileWrite = pending.catch(() => {});
      try {
        if ((await pending)?.ok !== true) throw Error();
      } catch { notice = 'Couldn’t save that change. Try again.'; }
      if (current()) {
        await load(notice);
        if (current()) body.querySelector('[data-learning], [data-retry]')?.focus();
      }
      editing = false;
    }
    body.onchange = event => {
      if (!event.target.matches('[data-learning]')) return;
      const learningEnabled = event.target.checked;
      if (!learningEnabled && current()) {
        caps.learningEnabled = false;
        updateBioPreferences(caps);
      }
      save('ai-profile-set', {learningEnabled}, learningEnabled ? 'Learning is on.' : 'Learning is off. You can delete existing items below.');
    };
    body.onclick = event => {
      const button = event.target.closest('button');
      if (!button || !current()) return;
      if (button.hasAttribute('data-remove')) save('ai-profile-remove', {id: button.dataset.remove}, 'Item removed.');
      if (button.hasAttribute('data-clear')) save('ai-profile-clear', {}, 'Your taste profile has been cleared.');
      if (button.hasAttribute('data-retry')) load();
    };
    await load();
  }

  function settings(container, caps) {
    if (!credential || !container.isConnected) return;
    let anchor = container.closest('[data-settings-section="account"]');
    if (!anchor) return;
    updateBioPreferences(caps);
    if (caps.flags?.ai_signals === true) {
      anchor = addSettingsSection(anchor, 'taste-profile', 'Your taste profile', '🥢', learningSummary(caps));
      profile(anchor, caps);
    }
    if (caps.flags?.ai_explanations !== true) return;
    const section = addSettingsSection(anchor, 'restaurant-explanations', 'Restaurant explanations', '💬', '');
    const body = section.querySelector('[data-settings-body]');
    const description = document.createElement('p');
    const change = document.createElement('button');
    change.type = 'button';
    change.textContent = 'Change permission';
    body.append(description, change);
    function paint() {
      const label = {granted: 'Allowed', declined: 'Off'}[caps.consent] || 'Permission needed';
      setSettingsSummary(section, 'OpenAI explanations: ' + label);
      description.textContent = 'OpenAI explanations · ' + label;
    }
    paint();
    const current = viewGuard(section);
    change.onclick = () => askConsent(body, caps, current, paint);
  }
  return {clear, settings, dinner, refreshDinner};
})();
