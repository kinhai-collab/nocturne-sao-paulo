const {planner, section} = require('./dinner-render.cjs');

const settingsHelpers = section(planner, 'const settingsSectionsKey =', 'function settings()');

// Standalone browser fixtures load just the Settings helpers and their controls.
function wireSettingsToggles() {
  document.addEventListener('click', event => {
    const button = event.target.closest('[data-action="toggle-settings-section"]');
    if (button) toggleSettingsSection(button);
  });
}

module.exports = {settingsHelpers, wireSettingsToggles};
