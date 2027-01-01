'use strict';

// Runs in the page at document_start. Media sources, playback queues,
// Media Session controls, and dialogs remain owned by the site.
(() => {
  const GAP_MS = 20000;
  const SWAP_MS = 4000;
  const TAB_RELEASE_MS = 5000;
  const MAX_DETAIL_CHARS = 200;
  const MIN_BUFFER_TIMER_MS = 20;
  const MAX_TIMER_MS = 2147483647;
  const mediaProto = HTMLMediaElement.prototype;
  const hidden = Object.getOwnPropertyDescriptor(Document.prototype, 'hidden').get;
  const hasFocus = Document.prototype.hasFocus;
  const isHidden = () => hidden.call(document);
  const records = new WeakMap();
  const active = new Set();
  // A detached player can start before Firefox resolves extension storage.
  let starting = true;
  const pendingMedia = new Set();
  let config = { enabled: false, keepAlive: false, autoNext: false };
  let phase = 'idle';
  let gap = null;
  let gapTimer = null;
  let context = null;
  let source = null;
  let sleeping = false;
  let localSignal = false;
  let releaseTimer = null;
  const activeBuffers = new Set();

  function audible(el) {
    return !el.muted && el.volume > 0 && (el.readyState === 0 || el.mozHasAudio !== false);
  }

  function inGap() {
    return gap !== null && Date.now() < gap.until;
  }

  function inBackground() {
    // A GeckoView tab can report itself visible while having no display
    // surface. A zero-sized subframe is not enough to infer background state.
    return isHidden() || (window === window.top && window.innerWidth === 0 &&
      window.innerHeight === 0 && !hasFocus.call(document));
  }

  // Firefox may keep reporting audio briefly after a local player stops.
  // A dip to silence immediately re-enables detection for the next sound.
  function updateTabSignal() {
    if (!config.enabled || sleeping || !config.tabAudible || active.size) {
      clearTimeout(releaseTimer);
      releaseTimer = null;
      localSignal = config.tabAudible === true && active.size > 0;
    } else if (localSignal && releaseTimer === null) {
      // If two sounds overlap, Firefox can remain audible without a dip.
      releaseTimer = setTimeout(() => {
        releaseTimer = null;
        localSignal = false;
        sync();
      }, TAB_RELEASE_MS);
    }
  }

  function externalAudio() {
    return activeBuffers.size > 0 || (config.tabAudible === true && !localSignal);
  }

  function protectedNow() {
    return config.enabled && !sleeping &&
      (active.size > 0 || inGap() || externalAudio() || config.frameActive === true);
  }

  function report() {
    let current = config.enabled && !sleeping && !inGap() && externalAudio() ? 'audible' : phase;
    if (active.size) {
      current = 'waiting';
      for (const el of active) {
        if (!records.get(el).waiting) {
          current = 'playing';
          break;
        }
      }
    }
    window.dispatchEvent(new CustomEvent('abgf:status', {
      detail: JSON.stringify({
        phase: current,
        protected: protectedNow(),
        transition: inGap(),
        running: context?.state === 'running'
      })
    }));
  }

  // Own properties are temporary. Other documents and visibility prototypes
  // keep their native descriptors.
  const masks = new Map();

  function mask(name, value) {
    const original = Object.getOwnPropertyDescriptor(document, name);
    if (original || !(name in document)) return;
    const get = () => protectedNow() ? value : Reflect.get(Document.prototype, name, document);
    try {
      Object.defineProperty(document, name, { configurable: true, get });
      masks.set(name, get);
    } catch { /* Property already locked by the player. */ }
  }

  function updateVisibility() {
    if (protectedNow()) {
      if (masks.size) return;
      mask('hidden', false);
      mask('visibilityState', 'visible');
      mask('webkitHidden', false);
      mask('webkitVisibilityState', 'visible');
      mask('hasFocus', () => true);
    } else {
      for (const [name, get] of masks) {
        const current = Object.getOwnPropertyDescriptor(document, name);
        if (current?.get === get && current.configurable) delete document[name];
      }
      masks.clear();
    }
  }

  function onVisibility(event) {
    if (event.target !== document && event.target !== window) return;
    if (!isHidden()) {
      // Do not start a track that was prepared during an earlier absence.
      if (gap) gap.retry = false;
      if (gap && !inGap()) finishGap();
    } else if (protectedNow()) {
      event.stopImmediatePropagation();
    }
  }

  window.addEventListener('visibilitychange', onVisibility, true);
  window.addEventListener('webkitvisibilitychange', onVisibility, true);
  function checkReturn(event) {
    if (event.target === window && gap?.retry && !inBackground()) gap.retry = false;
  }
  window.addEventListener('focus', checkReturn, true);
  window.addEventListener('resize', checkReturn);
  window.addEventListener('blur', event => {
    if (event.target === window && protectedNow()) event.stopImmediatePropagation();
  }, true);

  // One context per page player, with no noise and no polling loop.
  // A rejected or suspended resume must never be reported as active.
  function closeContext() {
    const old = context;
    context = null;
    if (source) {
      try { source.stop(); } catch { /* Source already stopped. */ }
      source.disconnect();
      source = null;
    }
    if (old && old.state !== 'closed') old.close().catch(() => {});
  }

  function updateContext() {
    if (!config.keepAlive || !protectedNow() || (!active.size && !inGap())) {
      closeContext();
      return;
    }
    if (!active.size || context || !window.AudioContext) return;
    try {
      const ctx = new AudioContext({ latencyHint: 'playback' });
      context = ctx;
      source = ctx.createConstantSource();
      source.offset.value = 0;
      source.connect(ctx.destination);
      source.start();
      ctx.addEventListener('statechange', () => {
        if (context !== ctx) return;
        if (ctx.state === 'closed') closeContext();
        report();
      });
      if (ctx.state === 'suspended') ctx.resume().catch(() => {
        if (context === ctx) {
          closeContext();
          report();
        }
      });
    } catch {
      closeContext();
    }
  }

  function sync() {
    updateTabSignal();
    updateVisibility();
    updateContext();
    report();
  }

  function clearGap() {
    clearTimeout(gapTimer);
    gapTimer = null;
    gap = null;
  }

  function finishGap() {
    if (gap && phase === 'loading' && gap.el.paused) phase = 'idle';
    clearGap();
    sync();
  }

  function beginGap(el, previous, natural) {
    clearGap();
    const duration = natural ? GAP_MS : SWAP_MS;
    gap = {
      el, previous, until: Date.now() + duration,
      retry: natural && config.autoNext && inBackground() && !!previous && !el.loop
    };
    gapTimer = setTimeout(finishGap, duration);
  }

  function playFailed(el, error, request) {
    const record = records.get(el);
    if (!config.enabled || sleeping || !record || request !== record.request) return;
    if (error?.name === 'AbortError') {
      if (!active.size && phase === 'loading' && el.paused) phase = 'paused';
    } else if (!el.muted && el.volume > 0) {
      if (el.paused) active.delete(el);
      if (gap?.el === el) clearGap();
      phase = error?.name === 'NotAllowedError' ? 'blocked' : 'error';
    }
    sync();
  }

  // The site chooses the track. Attempt play() once if the same element
  // receives a new source after a natural end in the background without play().
  function considerNext(el) {
    const pending = gap;
    if (!pending?.retry || pending.el !== el) return;
    queueMicrotask(() => {
      if (gap !== pending || !pending.retry || !inGap() || !inBackground()) return;
      if (!config.enabled || !config.autoNext || active.size || sleeping) return;
      // Another player has already taken over in this document or a subframe.
      if (activeBuffers.size || config.frameActive === true) return;
      if (!el.paused || el.ended || el.error || el.srcObject || el.loop || !audible(el)) return;
      if (!el.currentSrc || el.currentSrc === pending.previous) return;
      pending.retry = false;
      try {
        const record = records.get(el);
        const result = el.play();
        // Some players redefine play() after page startup.
        if (el.play !== play) {
          const request = record.request;
          result?.catch(error => playFailed(el, error, request));
        }
      } catch {
        phase = 'error';
        finishGap();
      }
    });
  }

  function silence(el, record) {
    clearTimeout(record.waitTimer);
    if (active.delete(el) && !active.size) {
      phase = 'paused';
    } else if (gap?.el === el || (record.waiting && phase === 'loading')) {
      phase = 'idle';
    }
    record.waiting = false;
    if (gap?.el === el) clearGap();
    sync();
  }

  function loading(el, record) {
    if (gap?.el === el) gap.retry = false;
    if (active.size || el.paused || el.muted || el.volume <= 0) return;
    record.waiting = true;
    phase = 'loading';
    // The screen may be locked before the first media bytes arrive.
    if (!gap) beginGap(el, '', false);
    sync();
  }

  function playing(el) {
    if (el.paused || el.ended) return;
    const record = records.get(el);
    if (!audible(el)) return silence(el, record);
    record.src = el.currentSrc || el.src;
    clearTimeout(record.waitTimer);
    record.waiting = false;
    active.add(el);
    phase = 'playing';
    clearGap();
    sync();
  }

  function mediaEvent(event) {
    if (!config.enabled || sleeping) return;
    const el = event.currentTarget;
    const record = records.get(el);
    switch (event.type) {
      case 'play':
        loading(el, record);
        break;
      case 'playing':
        playing(el);
        break;
      case 'volumechange':
        if (!audible(el)) {
          silence(el, record);
        } else if (el.readyState >= 2 && !el.paused) {
          playing(el);
        }
        break;
      case 'waiting':
      case 'stalled':
        if (active.has(el) && !record.waiting && el.readyState < 3) {
          record.waiting = true;
          record.waitTimer = setTimeout(() => {
            if (!record.waiting || !active.delete(el)) return;
            phase = 'waiting';
            sync();
          }, GAP_MS);
          report();
        }
        break;
      case 'loadstart':
      case 'suspend':
        // With preload="none", Firefox may wait for play() before fetching
        // metadata. currentSrc already points to the new track.
        if (el.readyState === 0 && (el.preload === 'none' || el.networkState === 1)) considerNext(el);
        break;
      case 'loadedmetadata':
      case 'canplay':
        considerNext(el);
        break;
      case 'pause':
      case 'ended':
      case 'emptied':
      case 'error': {
        clearTimeout(record.waitTimer);
        const wasWaiting = record.waiting;
        record.waiting = false;
        const wasActive = active.delete(el);
        const ended = event.type === 'ended' || (event.type === 'pause' && el.ended);
        if (event.type === 'error') {
          if (!wasActive && !wasWaiting && gap?.el !== el && !record.request) break;
          if (gap?.el === el) clearGap();
          phase = 'error';
        } else if (ended && wasActive) {
          phase = 'ended';
          if (!active.size) beginGap(el, record.src, true);
        } else if (event.type === 'emptied' && wasActive) {
          phase = 'loading';
          if (!active.size) beginGap(el, record.src, false);
        } else if (event.type === 'pause' && !ended && (wasActive || wasWaiting || gap?.el === el)) {
          phase = 'paused';
          if (gap?.el === el) clearGap();
        } else {
          break;
        }
        sync();
        break;
      }
    }
  }

  const events = ['play', 'playing', 'volumechange', 'pause', 'ended', 'emptied',
    'error', 'waiting', 'stalled', 'loadstart', 'suspend', 'loadedmetadata', 'canplay'];

  function watch(el) {
    if (!(el instanceof HTMLMediaElement)) return;
    if (!records.has(el)) {
      records.set(el, { request: 0, src: '', waiting: false, waitTimer: null });
      for (const type of events) el.addEventListener(type, mediaEvent, true);
    }
    return records.get(el);
  }

  // play() is also called on detached new Audio() instances outside the DOM.
  // The site receives the exact promise and exceptions from the native player.
  const nativePlay = mediaProto.play;
  const nativePause = mediaProto.pause;
  function play() {
    if (starting && this instanceof HTMLMediaElement) pendingMedia.add(new WeakRef(this));
    const record = config.enabled && !sleeping && watch(this);
    if (!record) return nativePlay.apply(this, arguments);
    if (gap?.el === this) gap.retry = false;
    const request = ++record.request;
    const result = nativePlay.apply(this, arguments);
    result?.catch(error => playFailed(this, error, request));
    return result;
  }

  function pause() {
    // After ended, the element is already paused and will not fire a second
    // pause event. An explicit pause() call must release the audio context.
    if (gap?.el === this) {
      phase = 'paused';
      finishGap();
    }
    return nativePause.apply(this, arguments);
  }

  function setHooks(enabled) {
    for (const [name, original, wrapper] of [['play', nativePlay, play], ['pause', nativePause, pause]]) {
      try {
        if (enabled && mediaProto[name] === original) mediaProto[name] = wrapper;
        if (!enabled && mediaProto[name] === wrapper) mediaProto[name] = original;
      } catch { /* DOM media elements remain tracked via capture events. */ }
    }
  }

  // GeckoView does not always populate tabs.audible. For Web Audio players,
  // track started and connected sources without reading or altering samples.
  const bufferProto = window.AudioBufferSourceNode?.prototype;
  const startBuffer = bufferProto?.start;
  const connectBuffer = bufferProto?.connect;
  const disconnectBuffer = bufferProto?.disconnect;
  const outputs = new WeakMap();
  const bufferUpdates = new WeakMap();
  const watchedBuffers = new Set();

  function observeBuffers() {
    // A player may have cached a method reference before being disabled.
    return !sleeping && (starting || (config.enabled && config.observeBuffers === true));
  }

  function watchBuffer(node, when) {
    const ctx = node.context;
    if (!window.AudioContext || !(ctx instanceof window.AudioContext) || !node.buffer || ctx.state === 'closed') return;
    let timer;

    function update() {
      if (ctx.state === 'closed') return finish();
      clearTimeout(timer);
      const connected = !!outputs.get(node)?.size;
      if (connected && !watchedBuffers.has(finish)) {
        ctx.addEventListener('statechange', update);
        watchedBuffers.add(finish);
      } else if (!connected) {
        ctx.removeEventListener('statechange', update);
        watchedBuffers.delete(finish);
      }
      const before = activeBuffers.size > 0;
      const delaySec = when - ctx.currentTime;
      if (connected && ctx.state === 'running' && delaySec <= 0) {
        activeBuffers.add(node);
      } else {
        activeBuffers.delete(node);
        if (connected && ctx.state === 'running' && delaySec > 0) {
          const delayMs = Math.min(MAX_TIMER_MS, Math.max(MIN_BUFFER_TIMER_MS, delaySec * 1000));
          timer = setTimeout(update, delayMs);
        }
      }
      if (before !== (activeBuffers.size > 0) && !starting) sync();
    }

    function finish() {
      clearTimeout(timer);
      node.removeEventListener('ended', finish);
      ctx.removeEventListener('statechange', update);
      watchedBuffers.delete(finish);
      bufferUpdates.delete(node);
      if (activeBuffers.delete(node) && !activeBuffers.size && !starting) sync();
    }

    bufferUpdates.set(node, update);
    node.addEventListener('ended', finish, { once: true });
    update();
  }

  function start() {
    const result = startBuffer.apply(this, arguments);
    if (observeBuffers()) {
      try { watchBuffer(this, typeof arguments[0] === 'number' ? arguments[0] : 0); }
      catch { /* A redefined property must not break native start(). */ }
    }
    return result;
  }

  function connect(destination) {
    const result = connectBuffer.apply(this, arguments);
    if (!observeBuffers()) return result;
    if (!outputs.has(this)) outputs.set(this, new Set());
    outputs.get(this).add(destination);
    bufferUpdates.get(this)?.();
    return result;
  }

  function disconnect() {
    const result = disconnectBuffer.apply(this, arguments);
    if (!observeBuffers()) return result;
    if (typeof arguments[0] === 'object') outputs.get(this)?.delete(arguments[0]);
    else outputs.delete(this);
    bufferUpdates.get(this)?.();
    return result;
  }

  function setBufferHooks(enabled) {
    if (!bufferProto) return;
    // connect and disconnect are inherited. Never modify AudioNode.prototype.
    for (const [name, original, wrapper] of [['start', startBuffer, start],
      ['connect', connectBuffer, connect], ['disconnect', disconnectBuffer, disconnect]]) {
      try {
        if (enabled && bufferProto[name] === original) bufferProto[name] = wrapper;
        if (!enabled && bufferProto[name] === wrapper) {
          if (name === 'start') bufferProto[name] = original;
          else delete bufferProto[name];
        }
      } catch { /* Respect methods locked by the site. */ }
    }
    if (!enabled) for (const finish of watchedBuffers) finish();
  }

  function capture(event) {
    if (config.enabled && !sleeping) watch(event.target);
  }
  document.addEventListener('play', capture, true);
  document.addEventListener('playing', capture, true);

  function rescan() {
    const existing = new Set(document.querySelectorAll('audio,video'));
    for (const ref of pendingMedia) {
      const el = ref.deref();
      if (el) existing.add(el);
    }
    pendingMedia.clear();
    for (const el of existing) {
      if (!el.paused && !el.ended) {
        const record = watch(el);
        if (!record) continue;
        if (el.readyState >= 2) playing(el);
        else loading(el, record);
      }
    }
  }

  function reset() {
    for (const el of active) {
      clearTimeout(records.get(el).waitTimer);
      if (!el.isConnected) pendingMedia.add(new WeakRef(el));
    }
    active.clear();
    clearGap();
    phase = 'idle';
    sync();
  }

  window.addEventListener('pagehide', () => {
    sleeping = true;
    config.tabAudible = false;
    config.frameActive = false;
    for (const finish of watchedBuffers) finish();
    reset();
  });
  window.addEventListener('pageshow', event => {
    sleeping = false;
    if (event.persisted && config.enabled) rescan();
  });

  window.addEventListener('abgf:config', event => {
    if (typeof event.detail !== 'string' || event.detail.length > MAX_DETAIL_CHARS) return;
    let next;
    try { next = JSON.parse(event.detail); } catch { return; }
    if (!['enabled', 'keepAlive', 'autoNext'].every(key => typeof next?.[key] === 'boolean')) return;
    const changed = config.enabled !== next.enabled;
    const buffersChanged = config.observeBuffers !== next.observeBuffers;
    config = next;
    if (changed || starting) setHooks(config.enabled);
    if (changed || buffersChanged || starting) setBufferHooks(config.enabled && config.observeBuffers === true);
    starting = false;
    if (!config.enabled) {
      reset();
      return;
    }
    if (gap && !config.autoNext) gap.retry = false;
    if (changed && !sleeping) rescan();
    sync();
  });

  window.addEventListener('abgf:query', () => {
    if (gap && !inGap()) finishGap();
    else report();
  });
  setHooks(true);
  setBufferHooks(true);
  window.dispatchEvent(new Event('abgf:ready'));
})();
