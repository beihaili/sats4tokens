(() => {
  const REF_RE = /^[a-z0-9_-]{1,24}$/i;
  const FORBIDDEN = new Set([
    '__proto__',
    'constructor',
    'prototype',
    'tostring',
    'valueof',
    'hasownproperty',
    '__definegetter__',
    '__definesetter__',
    '__lookupgetter__',
    '__lookupsetter__',
  ]);

  function cleanSlug(raw) {
    const s = String(raw || '').trim().toLowerCase();
    if (!s) return '';
    if (FORBIDDEN.has(s)) return 'other';
    return REF_RE.test(s) ? s : 'other';
  }

  const pathname = (String(location.pathname || '/').replace(/\/+$/, '') || '/');
  const isClaim = pathname === '/claim';
  const isPay = pathname.startsWith('/pay/');
  const isLandingCc = pathname === '/claude-code-bitcoin';

  let urlRef = '';
  try {
    urlRef = cleanSlug(new URLSearchParams(location.search).get('ref'));
  } catch {}

  let storedRef = '';
  try {
    if (urlRef) {
      localStorage.setItem('s4t-ref', urlRef);
      storedRef = urlRef;
    } else {
      storedRef = cleanSlug(localStorage.getItem('s4t-ref'));
    }
  } catch {
    storedRef = urlRef;
  }

  const currentRef = storedRef || (isLandingCc ? 'landing-cc' : isClaim ? '' : 'direct');

  window.s4tRef = () => currentRef || 'direct';

  function sendHit(payload) {
    try {
      fetch('/api/hit', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
        keepalive: true,
      }).catch(() => {});
    } catch {}
  }

  if (!isPay) {
    const bucket = isClaim ? 'proof-' + (currentRef || 'direct') : (currentRef || 'direct');
    const hitKey = 's4t-hit:' + bucket;
    const seenKey = isClaim ? 's4t-seen-claim' : 's4t-seen';
    let alreadySent = false;
    try {
      alreadySent = sessionStorage.getItem(hitKey) === '1';
      if (!alreadySent) sessionStorage.setItem(hitKey, '1');
    } catch {}
    if (!alreadySent) {
      let first = true;
      try {
        first = !localStorage.getItem(seenKey);
        localStorage.setItem(seenKey, '1');
      } catch {}
      const payload = { ref: currentRef, first, event: 'view' };
      if (isClaim) payload.page = 'claim';
      sendHit(payload);
    }
  }

  window.s4tTrackSetupCopy = () => {
    const copyKey = 's4t-setup-copy:' + pathname;
    try {
      if (sessionStorage.getItem(copyKey) === '1') return false;
      sessionStorage.setItem(copyKey, '1');
    } catch {}
    const payload = { ref: currentRef, event: 'setup_copied' };
    if (isClaim) payload.page = 'claim';
    sendHit(payload);
    return true;
  };
})();
