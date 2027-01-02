// Checkout page: polls /api/order/:id, shows the lightning invoice, takes a pasted cashu token, or shows the address and
// exact amount for a USDT/USDC transfer on the network the buyer picks.
import { loadModels, renderModels, money } from '/models.js?v=20270101';
import { mountShop } from '/shop.js?v=20270101';
import { USES, setupFor, loadPlan, copyWithFeedback, pickDefaultModel, pickSmallClaude } from '/setup.js?v=20270101';
import { mountErrorDoctor } from '/error-doctor.js?v=20270101';
const id = location.pathname.split('/').pop();
const $ = (s) => document.querySelector(s);
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
let shownInvoice = '';
let payError = '';
let invoiceError = '';
let requestingInvoice = false;
let redirectTimer = 0;
let liveApiKey = '';
let lastOrder = null;
let pollTimer = 0;
let modelsList = [];
let redrawSetup = null;

function render(o) {
  renderSupport(o);
  if (o.state === 'PAID' || o.state === 'EXPIRED') stopScan(); // the pay card is hidden from here on
  $('#order').innerHTML = `
    <div class="muted">${esc(o.name)} · order <span class="mono">${esc(o.kind ? o.id.slice(0, 10) + '…' : o.id)}</span></div>
    <div class="amount">${o.sats.toLocaleString()} <small>sat</small></div>
    <div class="muted">= ${esc(o.money)} ${esc(o.fiat.toUpperCase())} · 1 BTC = ${o.btcPrice.toLocaleString()} ${esc(o.fiat.toUpperCase())}</div>`;
  if (o.kind) {
    const selected = o.purchase;
    const paid = selected ? money(Number(selected.amount), selected.currency) : money(Number(o.money), o.fiat);
    $('#order .muted:last-child').textContent = 'Pay ' + paid + ' · Account credit ' + money(credit(o), o.fiat) +
      (o.bonus ? ' (includes ' + o.bonus + '% bonus)' : '');
  }
  if (o.paid?.via === 'proof') { // trial key for a signed bitcoin address: nothing was paid
    $('#order .amount').innerHTML = 'Free <small>trial</small>';
    $('#order .muted:last-child').textContent = 'Key credit ' + money(credit(o), o.fiat);
  }
  $('#mint').textContent = o.mint;

  if (o.state === 'PAID' && o.kind === 'keytopup') {
    // a top-up page may be a friend's who pays for you: it never shows the key or links to the key's page
    $('#pay').hidden = true;
    $('#done').hidden = false;
    $('#back').hidden = true;
    const t = o.topup;
    $('#done-detail').textContent = `${paidText(o)} ` + (t.applied
      ? `Added ${money(credit(o), o.fiat)}${o.bonus ? ` (incl. ${o.bonus}% bonus)` : ''} to key ${t.key} · its balance is now ${money(t.applied.remaining, o.fiat, 2)}.`
      : t.needsRefund
        ? `Key ${t.key} no longer exists, so nothing was added. You get the money back: keep this page's URL (don't post it publicly) and contact us.`
        : `Adding it to key ${t.key}…${o.keyError ? ' (retrying: ' + o.keyError + ')' : ''}`);
    return;
  }
  if (o.state === 'PAID' && o.kind === 'key') {
    // key shop: no merchant to go back to — the key itself is the product
    $('#pay').hidden = true;
    $('#done').hidden = false;
    $('#back').hidden = true;
    $('#done-detail').textContent = o.apiKey
      ? paidText(o)
      : `${paidText(o)} Creating your key…${o.keyError ? ' (retrying: ' + o.keyError + ')' : ''}`;
    if (o.apiKey && $('#key').hidden) {
      liveApiKey = o.apiKey.key;
      $('#key').hidden = false;
      startUsage();
      showSetup(o.apiKey);
      $('#prices').hidden = false;
      loadModels().then((data) => {
        if (data?.list) {
          modelsList = data.list;
          redrawSetup?.();
        }
        renderModels($('#models'), { data });
      });
      $('#env').value = `OPENAI_BASE_URL=${o.apiKey.baseUrl}\nOPENAI_API_KEY=${o.apiKey.key}`;
      showTopup(o.apiKey.key);
      // /chat reads the key from localStorage (same origin), so it never travels in a URL
      $('#chat-link').onclick = () => { try { localStorage.setItem('s4t-chat-key', JSON.stringify(o.apiKey.key)); } catch { /* private mode: paste it there */ } };
      setupAuto(o.apiKey.key, o.auto, o.fiat);
    }
    renderTopups(o.topups ?? []);
    renderAuto(o.auto);
    return;
  }
  if (o.state === 'PAID') {
    $('#pay').hidden = true;
    $('#done').hidden = false;
    $('#done .big').textContent = o.stable?.hold ? '⏳ Received' : '✅ Paid';
    $('#done-detail').textContent = o.stable?.hold
      ? `${paidText(o)} That is less than this top-up needs, so it was not credited automatically. Keep this page's URL (don't post it publicly) and contact us: we credit or refund it by hand.`
      : `${paidText(o)} Your balance is being credited.`;
    const safeReturn = /^https?:\/\//i.test(o.returnUrl ?? '') ? o.returnUrl : '';
    $('#back').hidden = !safeReturn;
    $('#back').href = safeReturn;
    if (safeReturn && !redirectTimer) redirectTimer = setTimeout(() => (location.href = safeReturn), 5000);
    return;
  }
  if (o.state === 'EXPIRED') {
    $('#pay').hidden = true;
    if (o.bitcoin?.received) {
      $('#order').insertAdjacentHTML('beforeend', '<p class="hint"></p>');
      $('#order p:last-child').textContent = bitcoinStatus(o.bitcoin);
      return;
    }
    const again = o.kind === 'keytopup' ? 'Start a new top-up from the key\'s page.' : o.kind === 'key' ? '<a href="/buy">Start a new order</a>.' : 'Go back and start a new top-up.';
    $('#order').insertAdjacentHTML('beforeend', `<p class="bad">This order expired. ${again}</p>`);
    return;
  }
  $('#pay').hidden = false;
  // first render picks the tab: #cashu / #ln in the URL wins, else the gateway's CHECKOUT_TAB
  document.querySelector('[data-tab="cashu"]').hidden = o.cashuEnabled === false;
  $('#stable-btn').textContent = o.cashuEnabled === false ? '💵 USDC' : '💵 USDC / USDT';
  $('#stable-btn').hidden = !o.rails?.length; // only networks the gateway has an address for
  $('#btc-btn').hidden = !o.bitcoinEnabled && !o.bitcoin;
  if (o.bitcoin) {
    const q = o.bitcoin;
    $('#btc-status').textContent = bitcoinStatus(q);
    $('#btc-details').hidden = q.received > 0;
    $('#btc-address').value = q.address;
    $('#btc-amount').value = (o.sats / 1e8).toFixed(8);
    $('#btc-link').href = 'bitcoin:' + q.address + '?amount=' + $('#btc-amount').value;
    if (!$('#btc-qr').getAttribute('src')) $('#btc-qr').src = '/api/order/' + id + '/bitcoin.svg';
  }
  if (!tabShown) showTab((location.hash === '#bitcoin' && (o.bitcoinEnabled || o.bitcoin)) || (!location.hash && o.bitcoin) ? 'bitcoin' : location.hash === '#cashu' && o.cashuEnabled !== false ? 'cashu' : location.hash === '#ln' ? 'ln' : location.hash === '#stable' && o.rails?.length ? 'stable' : o.tab);
  const hasInvoice = Boolean(o.invoice);
  const lnErr = hasInvoice ? '' : (invoiceError || (o.mintReady === false ? 'Lightning invoices are temporarily unavailable while the mint reconnects.' : ''));
  $('#tab-ln').classList.toggle('loading', !hasInvoice && !lnErr);
  $('#ln-loading').hidden = hasInvoice || Boolean(lnErr);
  $('#ln-invoice-box').hidden = !hasInvoice;
  $('#ln-fallback').hidden = !lnErr;
  if (lnErr) {
    $('#ln-err-msg').textContent = lnErr;
    const toStable = $('#ln-to-stable');
    toStable.hidden = !o.rails?.length;
    toStable.textContent = o.cashuEnabled === false ? 'Pay with USDC instead →' : 'Pay with USDC / USDT instead →';
  }
  if (o.invoice && o.invoice !== shownInvoice) {
    shownInvoice = o.invoice;
    invoiceError = '';
    $('#qr').src = `/api/order/${id}/qr.svg`;
    $('#ln-link').href = 'lightning:' + o.invoice;
    $('#invoice').value = o.invoice;
  }
  const err = o.lastError ?? payError; // payError: the last pasted token's rejection, kept across polls
  $('#err').hidden = !err;
  $('#err').textContent = err ?? '';
  renderStable(o);
  updateCountdown(o);
}

function updateCountdown(o) {
  if (!o || o.state === 'PAID' || o.state === 'EXPIRED') return;
  const left = Math.max(0, Math.round((o.expiresAt - Date.now()) / 1000));
  $('#countdown').textContent = o.state === 'SETTLING' ? '(settling with the mint…)' : `(${Math.floor(left / 60)}:${String(left % 60).padStart(2, '0')} left)`;
}

function nextPollDelay(o) {
  if (!o) return 2000;
  if (o.state === 'EXPIRED' && !o.bitcoin?.received) return 0; // terminal
  if (o.state === 'PAID') {
    const waitingKey = o.kind === 'key' && !o.apiKey;
    const waitingTopup = (o.kind === 'keytopup' && !o.topup?.applied && !o.topup?.needsRefund)
      || (o.topups ?? []).some((t) => !t.applied && !t.needsRefund);
    if (waitingKey || waitingTopup) return 1500;
    return o.kind === 'key' ? 15_000 : 0;
  }
  return 1500;
}

function schedulePoll(ms) {
  clearTimeout(pollTimer);
  pollTimer = 0;
  if (!ms || document.hidden) return;
  pollTimer = setTimeout(poll, ms);
}

async function poll() {
  clearTimeout(pollTimer);
  pollTimer = 0;
  try {
    const r = await fetch(`/api/order/${id}`, { cache: 'no-store' });
    const j = await r.json();
    if (!r.ok) throw new Error(j.error || `HTTP ${r.status}`);
    render(j);
    lastOrder = j;
    schedulePoll(nextPollDelay(j));
  } catch (e) {
    if (!lastOrder) $('#order').innerHTML = `<p class="bad">${esc(e.message)}</p>`;
    schedulePoll(4000);
  }
}

// The invoice is created only when the Lightning tab is shown (cashu payers never get one).
function bitcoinStatus(q) {
  if (q.review) return 'Payment received; manual review required. Keep this order link and contact support.';
  return q.received ? 'Payment detected · ' + q.confirmations + '/' + q.need + ' confirmations. Keep this link to check progress.'
    : 'Waiting for payment. Credit is added after ' + q.need + ' confirmations.';
}
let requestingAddress = false;
async function requestAddress() {
  if (requestingAddress || $('#btc-address').value) return;
  requestingAddress = true;
  $('#btc-status').textContent = 'Preparing receiving address…';
  try {
    const r = await fetch('/api/order/' + id + '/bitcoin', { method: 'POST' });
    const o = await r.json();
    if (!r.ok) throw new Error(o.error);
    render(o);
  } catch (e) { $('#btc-status').textContent = e.message + ' Select BTC on-chain to retry.'; }
  finally { requestingAddress = false; }
}
let invoiceAsked = false;
let tabShown = false;
async function requestInvoice(force = false) {
  if (requestingInvoice || shownInvoice) return;
  if (invoiceAsked && !force) return;
  invoiceAsked = true;
  requestingInvoice = true;
  invoiceError = '';
  if (lastOrder) render(lastOrder);
  try {
    const r = await fetch(`/api/order/${id}/invoice`, { method: 'POST' });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(j.error || `Lightning invoice unavailable (HTTP ${r.status})`);
    render(j);
    lastOrder = j;
  } catch (e) {
    invoiceError = e.message || 'Lightning invoice temporarily unavailable.';
    if (lastOrder) render(lastOrder);
  } finally {
    requestingInvoice = false;
    void poll();
  }
}
function showTab(tab) {
  tabShown = true;
  document.querySelectorAll('.tabs button').forEach((x) => {
    const active = x.dataset.tab === tab;
    x.classList.toggle('on', active);
    x.setAttribute('aria-pressed', String(active));
  });
  $('#tab-bitcoin').hidden = tab !== 'bitcoin';
  if (tab === 'bitcoin') void requestAddress();
  $('#tab-ln').hidden = tab !== 'ln';
  $('#tab-cashu').hidden = tab !== 'cashu';
  $('#tab-stable').hidden = tab !== 'stable';
  if (tab !== 'cashu') stopScan();
  if (tab === 'ln') void requestInvoice(false);
}
$('#ln-retry').addEventListener('click', () => void requestInvoice(true));
$('#ln-to-stable').addEventListener('click', () => showTab('stable'));
document.querySelectorAll('.tabs button').forEach((b) => b.addEventListener('click', () => showTab(b.dataset.tab)));
$('#btc-copy-address').addEventListener('click', (e) => void copyWithFeedback($('#btc-address'), e.currentTarget));
$('#btc-copy-amount').addEventListener('click', (e) => void copyWithFeedback($('#btc-amount'), e.currentTarget));
$('#copykey').addEventListener('click', (e) => {
  void copyWithFeedback(liveApiKey, e.currentTarget);
  if (typeof window.s4tTrackSetupCopy === 'function') window.s4tTrackSetupCopy();
});
$('#copyenv').addEventListener('click', (e) => {
  void copyWithFeedback($('#env'), e.currentTarget);
  if (typeof window.s4tTrackSetupCopy === 'function') window.s4tTrackSetupCopy();
});
$('#copysetup').addEventListener('click', (e) => {
  void copyWithFeedback($('#setup'), e.currentTarget);
  if (typeof window.s4tTrackSetupCopy === 'function') window.s4tTrackSetupCopy();
});
mountErrorDoctor($('#checkout-error-doctor-root'));

/** The key's setup snippets, one tab per client; opens on the client picked on the homepage (if this browser bought it). */
function showSetup(apiKey) {
  const plan = loadPlan();
  let use = USES.some((u) => u.id === plan.use) ? plan.use : 'claude-code';
  const draw = () => {
    const names = new Set(modelsList.map((m) => m.model));
    const plannedModel = use === plan.use && plan.model && (!names.size || names.has(plan.model)) ? plan.model : undefined;
    const model = plannedModel ?? pickDefaultModel(use, modelsList);
    const s = setupFor(use, { base: apiKey.baseUrl, key: apiKey.key, model, smallModel: pickSmallClaude(modelsList) });
    $('#setup-hint').textContent = s.hint;
    $('#setup').value = s.text;
    $('#setup').rows = s.rows;
    for (const b of $('#setup-tabs').children) b.classList.toggle('on', b.dataset.use === use);
  };
  redrawSetup = draw;
  $('#setup-tabs').replaceChildren(...USES.map((u) => {
    const b = Object.assign(document.createElement('button'), { type: 'button', textContent: u.name, title: u.sub });
    b.dataset.use = u.id;
    b.onclick = () => ((use = u.id), draw());
    return b;
  }));
  draw();
}
$('#copy-addr').addEventListener('click', (e) => void copyWithFeedback($('#stable-addr'), e.currentTarget));
$('#copy-amount').addEventListener('click', (e) => void copyWithFeedback($('#stable-amount').dataset.value || '', e.currentTarget));

// The operator's help channel (SUPPORT_URL on the gateway), worded for where the buyer is. Every "contact us" on this
// page points here.
function renderSupport(o) {
  const p = $('#support');
  p.hidden = !o.support;
  if (!o.support) return;
  p.querySelector('a').href = o.support;
  p.querySelector('span').textContent = o.state === 'EXPIRED' ? "Payment didn't go through? We'll help you finish it:"
    : o.state === 'PAID' ? 'Questions, or trouble topping up?'
    : 'Payment not going through? Try another tab above, or';
}

/** "1,234 sat received via lightning." or "5.42 USDT received on Tron (TRC-20)." plus what a stablecoin payment's size meant. */
function paidText(o) {
  if (o.paid.via === 'proof') return 'Free trial key for a bitcoin holder: nothing to pay.';
  if (!o.paid.amount) return `${o.paid.sats.toLocaleString()} sat received via ${o.paid.via}.`;
  const s = o.stable ?? {};
  const net = s.quotes?.find((q) => q.rail === o.paid.via)?.net ?? o.paid.via;
  let t = `${o.paid.amount} ${o.paid.token} received on ${net}.`;
  if (s.ratio) t += ` That is ${Math.round(s.ratio * 100)}% of the order, so the key gets ${money(credit(o), o.fiat, 2)}.`;
  if (s.overpaid) t += ` ${s.overpaid} ${o.paid.token} more than due arrived: keep this page's URL (don't post it publicly) and contact us for a refund.`;
  return t;
}

// ---- USDT / USDC: the buyer picks a network; the gateway answers with our address there and an exact amount (its
// cents tell this order apart from others on the same address). The chain watcher marks the order paid.
let pickedRail = '';
let shownRails = '';
let shownQr = '';
function renderStable(o) {
  if (!o.rails?.length) return;
  const quotes = o.stable?.quotes ?? [];
  if (!pickedRail && quotes.length) pickedRail = quotes.at(-1).rail; // reload: show the last network picked
  const key = o.rails.map((r) => r.id).join() + '|' + pickedRail;
  if (key !== shownRails) {
    shownRails = key;
    $('#rails').replaceChildren(...o.rails.map((r) => {
      const b = document.createElement('button');
      b.className = r.id === pickedRail ? 'on' : '';
      b.setAttribute('aria-label', `${r.token} on ${r.net}`);
      b.append(Object.assign(document.createElement('b'), { textContent: r.token }), ` on ${r.net}`);
      b.onclick = () => pickRail(r.id);
      return b;
    }));
  }
  const q = quotes.find((x) => x.rail === pickedRail);
  $('#stable-pay').hidden = !q;
  if (q) {
    if (shownQr !== q.rail) {
      shownQr = q.rail;
      $('#stable-qr').src = `/api/order/${id}/stable.svg?rail=${encodeURIComponent(q.rail)}`;
    }
    $('#stable-warn').innerHTML = `⚠️ Send only <b>${esc(q.token)} on ${esc(q.net)}</b>. Any other coin, or the same coin on another network, does not reach this order: we can only return it by hand, if at all.`;
    $('#stable-amount').innerHTML = `${esc(q.amount)} <small>${esc(q.token)}</small>`;
    $('#stable-amount').dataset.value = q.amount;
    $('#stable-addr').value = q.address;
    const wait = q.need > 1 ? `${q.need} confirmations` : 'it is final';
    $('#stable-hint').textContent = `Send exactly this amount: the cents tell your payment apart from others. If your exchange takes its withdrawal fee out of the amount, add the fee on top. Paid once ${wait}.`;
  }
  const s = o.stable;
  const line = !s ? '' : s.lacks
    ? `Received ${s.received}; ${s.lacks} still missing. Send the rest to the same address before the time runs out.`
    : s.seen ? `Transfer of ${s.seen.amount} seen: ${s.seen.need > 1 ? `${s.seen.confirmations}/${s.seen.need} confirmations…` : 'waiting until it is final…'}` : '';
  $('#stable-status').hidden = !line;
  $('#stable-status').textContent = line;
}
async function pickRail(rail) {
  pickedRail = rail;
  payError = '';
  try {
    const r = await fetch(`/api/order/${id}/stable`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ rail }) });
    const j = await r.json();
    if (!r.ok) throw new Error(j.error);
    render(j);
  } catch (e) {
    payError = e.message;
    $('#err').hidden = false;
    $('#err').textContent = payError;
  }
}

// key shop: what the key has spent (balance + latest calls), refreshed every 10s while the key is shown
const cash = (x, fiat) => money(x, fiat, 6); // €0.997648, €0.002352, €0 — small calls stay visible
let usageTimer;
async function loadUsage() {
  try {
    const r = await fetch(`/api/order/${id}/usage`, { cache: 'no-store' });
    const u = await r.json();
    if (!r.ok) {
      $('#balance').textContent = `(${u.error || 'HTTP ' + r.status})`;
      return false;
    }
    $('#balance').textContent = `${cash(u.remaining, u.fiat)} left · ${cash(u.used, u.fiat)} used · ${u.totalCalls} call${u.totalCalls === 1 ? '' : 's'}`;
    // a spent key answers 403 "quota exhausted": point at the top-up buttons before that happens
    const low = u.remaining <= 0.1 * (u.used + u.remaining);
    $('#low').hidden = !low;
    if (low) $('#low').innerHTML = `${u.remaining > 0 ? 'Running low.' : 'This key is used up.'} <a href="#topup">Top it up ↓</a>`;
    $('#nocalls').hidden = u.calls.length > 0;
    $('#calls').hidden = u.calls.length === 0;
    $('#calls tbody').replaceChildren(
      ...u.calls.map((c) => {
        const tr = document.createElement('tr');
        const cells = [new Date(c.time * 1000).toLocaleTimeString(), c.model, `${c.promptTokens} / ${c.completionTokens}`, cash(c.cost, u.fiat)];
        for (const v of cells) tr.append(Object.assign(document.createElement('td'), { textContent: v }));
        return tr;
      }),
    );
    return true;
  } catch {
    return false;
  }
}
// Top-up buttons under the usage: a new order for this key (its page shows only the key's last 4 characters, so the
// link can go to someone else to pay). Amounts come from /api/shop, which leaves out what the pool can't sell now.
function showTopup(key) {
  let ref = typeof window.s4tRef === 'function' ? window.s4tRef() : '';
  if (!ref) {
    try { ref = localStorage.getItem('s4t-ref') || ''; } catch {}
  }
  mountShop({ select: $('#topup-currency'), buttons: $('#topup-amounts'), message: $('#topup-msg'), key, ref });
}
// Auto top-up (NWC): the form saves to /api/autotopup with the key as authorization; the order poll brings its state
// (never the connection string). Settings are copied into the form once; the textarea stays empty after saving.
// what an order puts on the key (a stablecoin order paid short: its share)
const credit = (o) => Number(o.money) * (1 + (o.bonus ?? 0) / 100) * (o.stable?.ratio ?? 1);
let autoKey = '';
let autoFiat = '';
let autoFilled = false;
async function setupAuto(key, a, fiat) {
  autoFiat = fiat;
  const amounts = ['1', '2', '5', '10']; // the shop's amounts (KEY_AMOUNTS)
  const shop = await (await fetch('/api/shop')).json().catch(() => ({}));
  const label = (x) => money(Number(x), fiat) + (shop.autoBonus?.[x] ? ` (+${shop.autoBonus[x]}% bonus)` : '');
  $('#auto-money').replaceChildren(...amounts.map((x) => Object.assign(document.createElement('option'), { value: x, textContent: label(x) })));
  $('#auto-money').value = '2';
  autoKey = key; // only now: renderAuto (also called by every poll) fills the form once the options exist
  renderAuto(a);
  $('#auto-save').onclick = () => saveAuto({
    nwc: $('#auto-nwc').value.trim() || undefined,
    money: $('#auto-money').value, below: Number($('#auto-below').value), perDay: Number($('#auto-perday').value),
  });
  $('#auto-off').onclick = () => {
    $('#auto-off-confirm').hidden = !$('#auto-off-confirm').hidden;
    if (!$('#auto-off-confirm').hidden) $('#auto-off-cancel').focus();
  };
  $('#auto-off-cancel').onclick = () => { $('#auto-off-confirm').hidden = true; };
  $('#auto-off-exec').onclick = () => saveAuto({ off: true });
}
async function saveAuto(body) {
  const msg = $('#auto-msg');
  msg.hidden = true;
  msg.className = 'bad';
  $('#auto-save').disabled = true;
  $('#auto-off-exec').disabled = true;
  const prevLabel = $('#auto-save').textContent;
  if (!body.off) $('#auto-save').textContent = 'Saving…';
  try {
    const r = await fetch('/api/autotopup', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ key: autoKey, ...body }) });
    const j = await r.json();
    if (!r.ok) throw new Error(j.error || `HTTP ${r.status}`);
    $('#auto-nwc').value = '';
    $('#auto-off-confirm').hidden = true;
    autoFilled = false;
    renderAuto(j.auto);
    msg.className = 'copy-feedback-ok';
    msg.textContent = body.off ? 'Auto top-up turned off and wallet connection removed.' : 'Settings saved ✓';
    msg.hidden = false;
  } catch (e) {
    $('#auto-save').textContent = prevLabel;
    msg.className = 'bad';
    msg.hidden = false;
    msg.textContent = e.message;
  } finally {
    $('#auto-save').disabled = false;
    $('#auto-off-exec').disabled = false;
  }
}
function renderAuto(a) {
  if (!autoKey) return;
  $('#auto-off').hidden = !a;
  if (!a) $('#auto-off-confirm').hidden = true;
  $('#auto-save').textContent = a ? (a.paused ? 'Save and resume' : 'Save settings') : 'Turn on auto top-up';
  $('#auto-nwc').placeholder = a ? `Connected: wallet ${a.wallet} via ${a.relay}. Paste a new connection to replace it.` : 'nostr+walletconnect://…';
  if (a && !autoFilled) {
    autoFilled = true;
    $('#auto-money').value = a.money;
    $('#auto-below').value = a.below;
    $('#auto-perday').value = a.perDay;
  }
  if (!a) return void ($('#auto-state').textContent = 'Off. Never run dry: let your own wallet top this key up when it gets low.');
  const m = (x) => money(Number(x), autoFiat, 2);
  const last = a.last
    ? ` Last: ${new Date(a.last.at).toLocaleString()}, +${m(a.last.money)}, ${a.last.applied ? 'added ✓' : a.last.outcome === 'declined' ? 'wallet did not pay' : a.last.state === 'EXPIRED' ? 'not paid' : 'in progress…'}.`
    : '';
  $('#auto-state').innerHTML = esc(a.paused
    ? `Paused after ${a.failures} failed tries${a.lastError ? ` (${a.lastError})` : ''}. Fix it in your wallet, then save again to resume.`
    : `On: +${m(a.money)} when below ${m(a.below)}, at most ${m(a.perDay)} a day (${m(a.spent24h)} in the last 24 h).${a.lastError ? ` Note: ${a.lastError}.` : ''}${last}`);
}

let shownTopups = '';
function renderTopups(list) {
  const s = JSON.stringify(list);
  if (s === shownTopups) return;
  shownTopups = s;
  $('#topups').hidden = list.length === 0;
  $('#topups').replaceChildren(
    ...list.map((t) => Object.assign(document.createElement('li'), {
      textContent: `${new Date(t.at).toLocaleString()} · +${money(credit(t), t.fiat)}${t.bonus ? ` (incl. ${t.bonus}% bonus)` : ''}${t.applied ? '' : t.needsRefund ? ' · not added (key was gone)' : ' · adding…'}`,
    })),
  );
  if (list.some((t) => t.applied)) loadUsage(); // a top-up just landed: show the new balance now
}

function startUsage() {
  if (usageTimer) return;
  loadUsage();
  usageTimer = setInterval(() => { if (!document.hidden) loadUsage(); }, 10_000);
}
let refreshBtnTimer = 0;
$('#refresh').addEventListener('click', async () => {
  const b = $('#refresh');
  b.disabled = true;
  b.textContent = 'Refreshing…';
  clearTimeout(refreshBtnTimer);
  let ok = false;
  try {
    ok = await loadUsage();
  } finally {
    b.textContent = ok ? 'Updated ✓' : 'Refresh failed';
    b.disabled = false;
    refreshBtnTimer = setTimeout(() => { b.textContent = '↻ Refresh'; }, ok ? 1200 : 2500);
  }
});
$('#copy').addEventListener('click', (e) => void copyWithFeedback($('#invoice'), e.currentTarget));
async function payWithToken() {
  const btn = $('#paytoken');
  if (btn.disabled) return; // a payment is already in flight
  btn.disabled = true;
  btn.textContent = 'Paying…';
  payError = '';
  try {
    const r = await fetch(`/api/order/${id}/token`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token: $('#token').value }),
    });
    const j = await r.json();
    if (!r.ok) throw new Error(j.error);
    render(j);
  } catch (e) {
    payError = e.message;
    $('#err').hidden = false;
    $('#err').textContent = payError;
  } finally {
    btn.disabled = false;
    btn.textContent = 'Pay with token';
  }
}
$('#paytoken').addEventListener('click', payWithToken);
// Pasting a whole token pays right away (one step less on stage). Typing never matches, so no surprise submits.
let autoPaid = '';
$('#token').addEventListener('input', () => {
  const v = $('#token').value.trim().replace(/^cashu:/i, '');
  if (/^cashu[AB][A-Za-z0-9_\-+/=]{40,}$/.test(v) && v !== autoPaid) {
    autoPaid = v; // the same token is auto-submitted once; after an error the button still works
    payWithToken();
  }
});

// ---- camera QR scan (cashu tab). BarcodeDetector where the browser has it (Chrome on Android/macOS), else the
// vendored jsQR (Safari, Firefox). Wallets show tokens with >2 proofs (any 1 € or $ key) as an animated NUT-16 QR
// (ur:bytes/… fountain-coded frames, cashu.me: 150 bytes per frame, a new frame every 150ms); those frames go to
// the vendored bc-ur decoder until the token is complete. Both vendor scripts load on first use. Needs https.
const TOKEN_RE = /cashu[AB][A-Za-z0-9_\-+/=]{40,}/; // also finds it inside "cashu:…" or a wallet link
let cam = null; // { stream, timer, ur } while scanning; ur = the animated-QR decoder once a ur: frame was seen
function scanMsg(text) {
  $('#scanmsg').hidden = !text;
  $('#scanmsg').textContent = text ?? '';
}
function stopScan() {
  if (!cam) return;
  clearTimeout(cam.timer);
  cam.stream.getTracks().forEach((t) => t.stop());
  cam = null;
  $('#cam').hidden = true;
  $('#cam').srcObject = null;
  $('#scan').textContent = '📷 Scan QR';
  scanMsg('');
}
const loaded = {};
/** Load a vendored classic script once; resolves to the global it defines. */
function loadVendor(file, global) {
  loaded[file] ??= new Promise((ok, fail) => {
    const s = document.createElement('script');
    s.src = `/vendor/${file}`;
    s.onload = () => ok(window[global]);
    s.onerror = () => {
      delete loaded[file]; // allow a retry
      fail(new Error(`${file} failed to load`));
    };
    document.head.append(s);
  });
  return loaded[file];
}
/** Returns { name, decode: async (video) => string|null } reading one QR from the current frame. */
async function makeDecoder() {
  if ('BarcodeDetector' in window && (await BarcodeDetector.getSupportedFormats()).includes('qr_code')) {
    const d = new BarcodeDetector({ formats: ['qr_code'] });
    return { name: 'native', decode: async (v) => (await d.detect(v))[0]?.rawValue ?? null };
  }
  const jsQR = await loadVendor('jsQR.js', 'jsQR');
  const canvas = document.createElement('canvas');
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  let crop = false;
  return {
    name: 'jsQR',
    decode: async (v) => {
      // jsQR is pure JS, so frames are capped at 960px. Odd frames: the whole picture, downscaled. Even frames: the
      // centre square at full resolution, where a phone held up to the camera usually is, so dense QRs keep their detail.
      const w = v.videoWidth, h = v.videoHeight;
      const side = Math.min(w, h) * 0.8;
      const [sx, sy, sw, sh] = (crop = !crop) ? [(w - side) / 2, (h - side) / 2, side, side] : [0, 0, w, h];
      const k = Math.min(1, 960 / Math.max(sw, sh));
      canvas.width = Math.round(sw * k);
      canvas.height = Math.round(sh * k);
      ctx.drawImage(v, sx, sy, sw, sh, 0, 0, canvas.width, canvas.height);
      const img = ctx.getImageData(0, 0, canvas.width, canvas.height);
      return jsQR(img.data, img.width, img.height, { inversionAttempts: 'attemptBoth' })?.data ?? null;
    },
  };
}
/** Pay with the token found in `text`. Returns true if there was one. */
function payScanned(text) {
  let t = text.trim();
  try { t = decodeURIComponent(t); } catch { /* not URI-encoded */ }
  const m = t.match(TOKEN_RE);
  if (!m) return false;
  stopScan();
  $('#token').value = m[0];
  autoPaid = m[0];
  payWithToken();
  return true;
}
/** Handle one decoded QR. Returns true when scanning is done (a token was found and is being paid). */
async function onScanned(text) {
  if (/^ur:/i.test(text)) {
    const scan = cam;
    if (!scan.ur) {
      scan.ur = 'loading';
      try {
        const BCUR = await loadVendor('bcur.js', 'BCUR');
        if (cam === scan) scan.ur = BCUR.makeURDecoder();
      } catch (e) {
        if (cam === scan) scan.ur = null;
        scanMsg(`${e.message}. Paste the token instead.`);
        return false;
      }
    }
    if (cam !== scan || scan.ur === 'loading') return false; // frames while the decoder loads are skipped
    let out = null;
    try {
      out = scan.ur.receive(text);
    } catch {
      // all frames in but the result doesn't check out (misread frames are skipped inside): collect again
      scan.ur = null;
      scanMsg('Animated QR: decoding failed, starting over…');
      return false;
    }
    if (out) {
      if (payScanned(out)) return true;
      scan.ur = null;
      scanMsg('That animated QR is not a Cashu token.');
      return false;
    }
    scanMsg(`Animated QR: ${Math.round(scan.ur.progress() * 100)}% · keep holding it steady…`);
    return false;
  }
  if (payScanned(text)) return true;
  if (/^(lightning:)?ln(bc|tb)/i.test(text)) scanMsg('That is a Lightning invoice. Show the QR of a Cashu token (cashuA…/cashuB…).');
  else scanMsg('Not a Cashu token. Show the QR of a cashuA…/cashuB… token.');
  return false;
}
async function startScan() {
  if (!navigator.mediaDevices?.getUserMedia) return scanMsg('The camera needs https. Paste the token instead.');
  let stream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment', width: { ideal: 1920 }, height: { ideal: 1080 } } });
  } catch (e) {
    return scanMsg(e.name === 'NotAllowedError' ? 'Camera permission denied. Paste the token instead.'
      : e.name === 'NotFoundError' ? 'No camera found. Paste the token instead.' : `Camera error: ${e.message}`);
  }
  if ($('#pay').hidden || $('#tab-cashu').hidden) return stream.getTracks().forEach((t) => t.stop()); // left the tab meanwhile
  const track = stream.getVideoTracks()[0];
  track.applyConstraints({ advanced: [{ focusMode: 'continuous' }] }).catch(() => {}); // where supported (Android)
  cam = { stream, timer: 0, ur: null };
  const v = $('#cam');
  v.srcObject = stream;
  v.hidden = false;
  // a laptop or selfie camera: mirror the preview so moving the phone feels natural (decoding uses the raw frames)
  v.classList.toggle('mirror', track.getSettings().facingMode !== 'environment');
  $('#scan').textContent = 'Stop camera';
  scanMsg('Hold the token’s QR in front of the camera.');
  await v.play().catch(() => {});
  let dec;
  try {
    dec = await makeDecoder();
  } catch (e) {
    stopScan();
    return scanMsg(`${e.message}. Paste the token instead.`);
  }
  const mine = cam;
  if (mine) scanMsg(`Hold the token’s QR in front of the camera. (${dec.name}, ${v.videoWidth}×${v.videoHeight})`);
  const tick = async () => {
    if (cam !== mine) return; // stopped (or restarted) while decoding
    let text = null;
    if (v.readyState >= 2) text = await dec.decode(v).catch(() => null);
    if (cam !== mine) return;
    if (text && (await onScanned(text))) return;
    if (cam !== mine) return;
    // animated QRs change frame every ~150ms, so read often; one decode is a few ms native, tens of ms in jsQR
    cam.timer = setTimeout(tick, 40);
  };
  tick();
}
$('#scan').addEventListener('click', () => (cam ? stopScan() : startScan()));
window.addEventListener('pagehide', stopScan);

document.addEventListener('visibilitychange', () => {
  if (!document.hidden) {
    void poll();
    if (usageTimer) void loadUsage();
  }
});
setInterval(() => updateCountdown(lastOrder), 1000);
poll();
