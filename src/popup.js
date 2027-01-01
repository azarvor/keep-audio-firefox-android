'use strict';

(() => {
  const POLL_INTERVAL_MS = 2000;
  const settings = globalThis.AbgfSettings;
  const byId = id => document.getElementById(id);
  const fields = ['enabled', 'siteEnabled', 'autoNext', 'keepAlive'];
  const priority = ['idle', 'ended', 'paused', 'loading', 'error', 'blocked', 'audible', 'waiting', 'playing'];
  const labels = {
    idle: 'Idle',
    audible: 'Audio detected',
    loading: 'Loading',
    playing: 'Active',
    waiting: 'Buffering',
    paused: 'Paused',
    ended: 'Ended',
    blocked: 'Autoplay blocked',
    error: 'Media error'
  };
  let tabId;
  let host = '';
  let config;
  let request = 0;
  let revision = 0;
  let topStatus;
  let frames = [];
  let timer;

  function status(text, tone = 'on', advice = '') {
    byId('message').textContent = text;
    document.querySelector('.current').dataset.tone = tone;
    byId('advice').textContent = advice;
    byId('advice').hidden = !advice;
  }

  function render() {
    if (!config) return;
    byId('host').textContent = host || '-';
    byId('site-control').hidden = !host;
    for (const id of fields) {
      byId(id).checked = config[id];
      byId(id).disabled = id !== 'enabled' && !config.enabled;
    }

    if (!config.enabled) return status('Disabled', 'off');
    if (!host) return status('Unavailable', 'off', 'Open a web page or reload.');
    if (!config.siteEnabled) return status('Disabled on this domain', 'off');
    if (!topStatus) return status('Unavailable', 'warn', 'Reload the page.');

    const best = frames.reduce((current, frame) =>
      priority.indexOf(frame.phase) > priority.indexOf(current.phase) ? frame : current, topStatus);
    const warning = best.phase === 'blocked' || best.phase === 'error';
    let advice = '';
    if (best.phase === 'blocked') {
      advice = 'Allow autoplay for this site in Firefox.';
    } else if (best.phase === 'playing' && best !== topStatus) {
      advice = 'Embedded player';
    } else if (best.phase === 'ended' && best.transition && best.running) {
      advice = 'Transition active';
    }
    status(labels[best.phase] || labels.idle, warning ? 'warn' : 'on', advice);
  }

  function showError(text) {
    byId('error').textContent = text;
    byId('error').hidden = !text;
  }

  async function loadConfig() {
    const current = ++revision;
    try {
      const values = await browser.storage.local.get(settings.keys(host));
      if (current !== revision) return;
      config = settings.read(values, host);
      render();
    } catch {
      showError('Failed to read settings.');
    }
  }

  async function refresh() {
    const id = ++request;
    const previousHost = host;
    frames = [];
    let result;
    try {
      const [tab] = await browser.tabs.query({ active: true, currentWindow: true });
      if (id !== request) return;
      tabId = tab?.id;
      if (typeof tabId === 'number') {
        result = await browser.tabs.sendMessage(tabId, { type: 'abgf:get-status', request: id });
      }
    } catch { /* Internal Firefox pages do not allow content scripts. */ }
    if (id !== request) return;
    host = result?.host || '';
    topStatus = result?.status;
    if (!config || previousHost !== host) await loadConfig();
    else render();
  }

  // Subframe replies must not shadow the top-level page response.
  browser.runtime.onMessage.addListener((message, sender) => {
    if (message?.type !== 'abgf:frame-status' || message.request !== request ||
        sender.tab?.id !== tabId || !sender.frameId || !message.status) return;
    frames.push(message.status);
    if (topStatus) render();
  });

  for (const id of fields) {
    byId(id).addEventListener('change', async event => {
      if (id === 'siteEnabled' && !host) return;
      const key = id === 'siteEnabled' ? settings.siteKey(host) : id;
      const checked = event.currentTarget.checked;
      showError('');
      try {
        await browser.storage.local.set({ [key]: checked });
      } catch {
        showError('Failed to save settings.');
      }
      await loadConfig();
      await refresh();
    });
  }

  browser.storage.onChanged.addListener((changes, area) => {
    if (area === 'local' && settings.keys(host).some(key => key in changes)) loadConfig();
  });

  // Poll only while the popup is visible.
  async function poll() {
    await refresh();
    if (!document.hidden) timer = setTimeout(poll, POLL_INTERVAL_MS);
  }
  document.addEventListener('visibilitychange', () => {
    clearTimeout(timer);
    if (!document.hidden) poll();
  });
  poll();
})();
