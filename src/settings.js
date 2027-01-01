'use strict';

// This file is only loaded inside extension contexts.
globalThis.AbgfSettings = (() => {
  const cleanHost = host => String(host || '').toLowerCase().replace(/\.$/, '');
  const siteKey = host => 'site:' + cleanHost(host);

  function keys(host) {
    const names = ['enabled', 'keepAlive', 'autoNext'];
    if (host) names.push(siteKey(host));
    return names;
  }

  function read(values, hostname) {
    const host = cleanHost(hostname);
    return {
      enabled: values.enabled !== false,
      siteEnabled: values[siteKey(host)] !== false,
      keepAlive: values.keepAlive !== false,
      autoNext: values.autoNext !== false
    };
  }

  return { cleanHost, siteKey, keys, read };
})();
