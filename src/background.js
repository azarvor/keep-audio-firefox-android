'use strict';

// An embedded player follows the setting chosen for the top-level page.
// The hostname stays inside the extension. No list of tabs is kept.
browser.runtime.onMessage.addListener((message, sender) => {
  if (!sender.tab) return undefined;
  if (message?.type === 'abgf:native-audio') {
    // On GeckoView, this property can be absent even when the tabs API exists.
    return Promise.resolve(typeof sender.tab.audible === 'boolean');
  }
  if (!sender.frameId) return undefined;
  const frame = sender.frameId;
  if (message?.type === 'abgf:top-host') {
    return browser.tabs.sendMessage(sender.tab.id, { type: 'abgf:get-host', frame }, { frameId: 0 })
      .catch(() => null);
  }
  if (message?.type === 'abgf:frame-signal') {
    return browser.tabs.sendMessage(sender.tab.id, {
      type: 'abgf:frame-signal', frame, value: message.value === true
    }, { frameId: 0 }).catch(() => null);
  }
  return undefined;
});

// Some sites produce sound via Web Audio without an <audio> element.
// The native signal also protects a page driving a third-party embedded player.
browser.tabs.onUpdated.addListener((tabId, changes) => {
  if (typeof changes.audible !== 'boolean') return;
  browser.tabs.sendMessage(tabId, { type: 'abgf:audible', value: changes.audible }, { frameId: 0 })
    .catch(() => {}); // Tab closed or page without a content script.
});
