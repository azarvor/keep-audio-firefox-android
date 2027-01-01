'use strict';

(() => {
  const settings = globalThis.AbgfSettings;
  const topFrame = window === window.top;
  let host = topFrame ? settings.cleanHost(location.hostname) : '';
  let config = null;
  let revision = 0;
  let status = null;
  let tabAudible = false;
  let observeBuffers = true;
  let announced = false;
  const MAX_DETAIL_CHARS = 200;
  const activeFrames = new Set();
  const phases = ['idle', 'audible', 'loading', 'playing', 'waiting', 'paused', 'ended', 'blocked', 'error'];

  function sendConfig() {
    if (!config) return;
    // JSON string to cross the two Firefox worlds without sharing objects.
    window.dispatchEvent(new CustomEvent('abgf:config', {
      detail: JSON.stringify({
        enabled: !!host && config.enabled && config.siteEnabled,
        keepAlive: config.keepAlive,
        autoNext: config.autoNext,
        tabAudible: tabAudible && config.enabled && config.siteEnabled,
        frameActive: activeFrames.size > 0,
        observeBuffers
      })
    }));
  }

  // Frames only report activity changes. The background script attaches
  // the tab and source frame identifiers itself.
  function announce(value) {
    if (topFrame || value === announced) return;
    announced = value;
    browser.runtime.sendMessage({ type: 'abgf:frame-signal', value }).catch(() => {});
  }

  function setFrame(frame, value) {
    const previous = activeFrames.size > 0;
    if (value) activeFrames.add(frame);
    else activeFrames.delete(frame);
    if (previous !== (activeFrames.size > 0)) sendConfig();
  }

  async function refresh() {
    const version = ++revision;
    try {
      if (!topFrame && !host) {
        const name = await browser.runtime.sendMessage({ type: 'abgf:top-host' });
        if (version !== revision) return;
        if (typeof name === 'string') host = settings.cleanHost(name);
      }
      const values = await browser.storage.local.get(settings.keys(host));
      if (version !== revision) return;
      config = settings.read(values, host);
    } catch {
      if (version !== revision) return;
      config = { enabled: false, siteEnabled: false, keepAlive: false, autoNext: false };
    }
    sendConfig();
  }

  // Ordering between storage resolution and player startup is unconstrained.
  window.addEventListener('abgf:ready', sendConfig);
  window.addEventListener('abgf:status', event => {
    if (typeof event.detail !== 'string' || event.detail.length > MAX_DETAIL_CHARS) return;
    let data;
    try { data = JSON.parse(event.detail); } catch { return; }
    if (!phases.includes(data?.phase)) return;
    status = {
      phase: data.phase,
      running: data.running === true,
      protected: data.protected === true,
      transition: data.transition === true
    };
    announce(!!config?.enabled && config.siteEnabled && status.protected);
  });

  browser.runtime.onMessage.addListener(message => {
    if (message?.type === 'abgf:audible' && topFrame) {
      tabAudible = message.value === true;
      if (config?.enabled && config?.siteEnabled) sendConfig();
      return undefined;
    }
    if (message?.type === 'abgf:frame-signal' && topFrame) {
      setFrame(message.frame, message.value);
      return undefined;
    }
    if (message?.type === 'abgf:get-host' && topFrame) {
      setFrame(message.frame, false);
      return Promise.resolve(host);
    }
    if (message?.type !== 'abgf:get-status') return undefined;
    window.dispatchEvent(new Event('abgf:query'));
    if (topFrame) return Promise.resolve({ host, status });
    if (status && status.phase !== 'idle') {
      browser.runtime.sendMessage({
        type: 'abgf:frame-status', request: message.request, status
      }).catch(() => {}); // The popup may already be closed.
    }
    return undefined;
  });

  browser.storage.onChanged.addListener((changes, area) => {
    if (area === 'local' && settings.keys(host).some(key => key in changes)) refresh();
  });
  window.addEventListener('pageshow', event => {
    if (event.persisted || (!topFrame && !host)) refresh();
  });
  window.addEventListener('pagehide', () => {
    tabAudible = false;
    activeFrames.clear();
    announce(false);
  });
  if (topFrame) {
    browser.runtime.sendMessage({ type: 'abgf:native-audio' }).then(available => {
      if (available === true) {
        observeBuffers = false;
        sendConfig();
      }
    }).catch(() => {}); // Without the native signal, local tracking remains available.
  }
  refresh();
})();
