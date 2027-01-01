// Trial key for bitcoin holders: address → message to sign (from the gateway) → signature → a paid key order, whose
// /pay/ page shows the key. The gateway checks the signature and the address's coins at its snapshot block.
import { USES, savePlan, pickDefaultModel, copyWithFeedback } from '/setup.js?v=20261226';
const $ = (s) => document.querySelector(s);

let liveModels = [];
const modelFor = (use) => pickDefaultModel(use, liveModels);
let use = 'claude-code';
function renderUses() {
  $('#uses').replaceChildren(...USES.map((u) => {
    const b = Object.assign(document.createElement('button'), { type: 'button', textContent: u.name, title: u.sub });
    b.setAttribute('role', 'radio');
    b.setAttribute('aria-checked', String(u.id === use));
    b.classList.toggle('on', u.id === use);
    b.onclick = () => ((use = u.id), renderUses());
    return b;
  }));
  const u = USES.find((x) => x.id === use);
  $('#use-hint').textContent = `${u.sub}. Your key page will open with this setup, on ${modelFor(use)}. The key works with every model.`;
}
const remember = () => savePlan({ use, model: modelFor(use) });
const post = async (path, body) => {
  const r = await fetch(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j.error || `HTTP ${r.status}`);
  return j;
};
const sayS1 = (text) => { $('#s1-error').textContent = text; $('#s1-error').hidden = !text; };
const say = (text) => { $('#error').textContent = text; $('#error').hidden = !text; };

// funnel: same ?ref= memory as the homepage, so trial keys are counted per channel
let ref = new URLSearchParams(location.search).get('ref') || '';
try {
  ref ||= localStorage.getItem('s4t-ref') || '';
  if (ref) localStorage.setItem('s4t-ref', ref);
} catch { /* storage blocked: no ref */ }
// one beacon per load, counted as 'proof-<ref>' next to the trial keys claimed from that channel
let first = true;
try {
  first = !localStorage.getItem('s4t-seen-claim');
  localStorage.setItem('s4t-seen-claim', '1');
} catch { /* storage blocked: every load counts as a first visit */ }
fetch('/api/hit', { method: 'POST', body: JSON.stringify({ ref, first, page: 'claim' }), keepalive: true }).catch(() => {});

let issued; // {address, message, expiresAt}
let challengeGen = 0;
let busyGet = false;
let busyClaim = false;
let busyWallet = false;
const isBusy = () => busyGet || busyClaim || busyWallet;

function hasUniSat() {
  const w = window.unisat;
  return Boolean(w && typeof w.requestAccounts === 'function' && typeof w.signMessage === 'function');
}

function syncUniSatUI() {
  const installed = hasUniSat();
  $('#unisat-primary').hidden = !installed;
  $('#unisat-note').hidden = installed;
  $('#get').classList.toggle('primary', !installed);
}

function updateReady() {
  const busy = isBusy();
  $('#unisat-btn').disabled = busy;
  $('#get').disabled = busy || !$('#addr').value.trim();
  $('#claim').disabled = busy || !issued || !$('#msg').value || !$('#sig').value.trim();
}

async function rules() {
  const [r, models] = await Promise.all([
    fetch('/api/proof').then((x) => x.json()).catch(() => ({ enabled: false })),
    fetch('/api/models').then((x) => (x.ok ? x.json() : [])).catch(() => []),
  ]);
  liveModels = Array.isArray(models) ? models : [];
  if (!r.enabled) {
    $('#rules').innerHTML = 'Trial keys aren\'t on right now. <a href="/buy">Buy a key from $1 / €1 instead →</a>';
    return;
  }
  const btc = (r.minSats / 1e8).toLocaleString('en', { maximumFractionDigits: 8 });
  // the threshold is the operator's setting (PROOF_MIN_SATS): the page never hard-codes it
  $('#tagline').textContent = `Sign a message with an address that holds ${btc} BTC, get a free AI API key. No account, no KYC.`;
  $('#rules').innerHTML = `
    <ol class="steps">
      <li>An address that held at least <b>${btc} BTC</b> (${r.minSats.toLocaleString('en')} sat) at block
        <b>${r.snapshot.toLocaleString('en')}</b>, in coins it still holds now.</li>
      <li>Sign one message with it. You get a key worth <b>$${r.grantUsd}</b>, for any model on the list.</li>
      <li>One key per address. <b>${r.left}</b> of ${r.total} keys left${r.leftToday < r.left ? `, ${r.leftToday} today` : ''}.</li>
    </ol>`;
  if (r.leftToday > 0) {
    renderUses();
    syncUniSatUI();
    updateReady();
    $('#use-card').hidden = false;
    $('#s1').hidden = false;
    // Some extensions inject window.unisat slightly after DOM load.
    setTimeout(syncUniSatUI, 600);
  } else {
    $('#rules').insertAdjacentHTML('beforeend', `<p class="bad">${r.left ? 'Today\'s keys are gone: come back tomorrow.' : 'All trial keys are gone.'}</p>`);
  }
}

/** Message to sign for the address in the box; returns the issued challenge or null (else the error stays in step 1). */
async function getChallenge({ allowDuringWallet = false } = {}) {
  if (busyGet || busyClaim || (busyWallet && !allowDuringWallet)) return null;
  sayS1('');
  say('');
  const addr = $('#addr').value.trim();
  if (!addr) return null;
  const gen = ++challengeGen;
  busyGet = true;
  $('#get').textContent = 'Getting message…';
  updateReady();
  try {
    const ch = await post('/api/proof/challenge', { address: addr });
    if (gen !== challengeGen || $('#addr').value.trim() !== addr) return null;
    issued = ch;
    $('#addr').value = ch.address;
    $('#msg').value = ch.message;
    $('#exp').textContent = 'valid until ' + new Date(ch.expiresAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    $('#s2').hidden = false;
    $('#s2').scrollIntoView({ behavior: 'smooth', block: 'start' });
    return ch;
  } catch (e) {
    if (gen !== challengeGen) return null;
    issued = undefined;
    $('#msg').value = '';
    $('#s2').hidden = true;
    sayS1(e.message);
    return null;
  } finally {
    busyGet = false;
    $('#get').textContent = 'Get message';
    updateReady();
  }
}
$('#get').onclick = () => void getChallenge();

// ---- UniSat (browser extension / its app's browser): address → our message → wallet signs → claim, in one click.
const walletSay = (html, bad = true) => {
  $('#wallet-msg').innerHTML = html;
  $('#wallet-msg').className = bad ? 'bad' : 'hint';
  $('#wallet-msg').hidden = !html;
};
$('#unisat-btn').onclick = async () => {
  if (isBusy()) return;
  walletSay('');
  sayS1('');
  const w = window.unisat;
  if (!hasUniSat()) {
    return walletSay('UniSat isn\'t installed in this browser. <a href="https://unisat.io/download" target="_blank" rel="noopener">Get UniSat</a>, or sign by hand below.');
  }
  const btn = $('#unisat-btn');
  busyWallet = true;
  updateReady();
  try {
    btn.textContent = 'Connecting to UniSat…';
    const [address] = await w.requestAccounts();
    if (!address) throw new Error('UniSat didn\'t share an address.');
    $('#addr').value = address;
    const ch = await getChallenge({ allowDuringWallet: true });
    if (!ch) return;
    btn.textContent = 'Sign the message in UniSat…';
    const type = /^bc1[qp]/i.test(ch.address || address) ? 'bip322-simple' : 'ecdsa';
    const sig = await w.signMessage(ch.message, type);
    $('#sig').value = sig;
    btn.textContent = 'Checking…';
    await claim({ challenge: ch, signature: sig, allowDuringWallet: true });
  } catch (e) {
    walletSay(e?.code === 4001 ? 'You cancelled in UniSat.' : (e?.message || String(e)).replace(/</g, '&lt;'));
  } finally {
    busyWallet = false;
    btn.textContent = 'Connect UniSat and sign';
    updateReady();
  }
};
$('#addr').addEventListener('keydown', (e) => { if (e.key === 'Enter' && !$('#get').disabled) $('#get').click(); });
// a changed address needs a fresh message: hide stale step 2 immediately
$('#addr').addEventListener('input', () => {
  sayS1('');
  challengeGen++;
  if (issued && $('#addr').value.trim().toLowerCase() !== String(issued.address || '').toLowerCase()) {
    issued = undefined;
    $('#msg').value = '';
    $('#s2').hidden = true;
  }
  updateReady();
});
$('#sig').addEventListener('input', () => {
  say('');
  updateReady();
});

$('#copy-msg').onclick = (e) => void copyWithFeedback($('#msg'), e.currentTarget);

$('#claim').onclick = () => void claim();
async function claim({ challenge = issued, signature = $('#sig').value.trim(), allowDuringWallet = false } = {}) {
  if (busyClaim || busyGet || (busyWallet && !allowDuringWallet)) return;
  say('');
  if (!challenge || !challenge.message) return say('Get a message for this address first (step 1).');
  if (!signature) return say('Paste the signature from your wallet.');
  busyClaim = true;
  $('#claim').textContent = 'Checking the signature and the address…';
  updateReady();
  try {
    const { id } = await post('/api/proof/claim', { address: challenge.address, message: challenge.message, signature, ref });
    remember();
    location.href = '/pay/' + id;
  } catch (e) {
    say(e.message);
    busyClaim = false;
    $('#claim').textContent = 'Get my trial key';
    updateReady();
  }
}

void rules();
