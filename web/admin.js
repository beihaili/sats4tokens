// Operator page: balance + orders from /admin, inline-confirmed withdraw.
// The key stays in the URL hash (#key=...) and is sent via the x-admin-key request header
// so it does not appear in HTTP query strings or proxy access logs.
import { copyWithFeedback } from '/setup.js?v=20270101';

const $ = (s) => document.querySelector(s);
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
let key = new URLSearchParams(location.hash.slice(1)).get('key') ?? '';
let loading = false;
let withdrawing = false;
let hasLoaded = false;
let lastUpdated = '';
const adminHeaders = () => ({ 'x-admin-key': key });

function hideDashboard() {
  hasLoaded = false;
  $('#wallet').hidden = true;
  $('#orders-card').hidden = true;
  $('#stable-card').hidden = true;
  $('#funnel-card').hidden = true;
  $('#withdraw-confirm').hidden = true;
}

async function fetchWithTimeout(url, options = {}, ms = 12000) {
  const controller = typeof AbortController === 'function' ? new AbortController() : null;
  let timedOut = false;
  let timer = null;
  const timeoutPromise = new Promise((_, reject) => {
    timer = setTimeout(() => {
      timedOut = true;
      if (controller) controller.abort();
      reject(new Error(`Request timed out (${Math.round(ms / 1000)}s).`));
    }, ms);
  });
  try {
    const r = await Promise.race([
      fetch(url, { ...options, signal: controller ? controller.signal : undefined }),
      timeoutPromise,
    ]);
    const text = await Promise.race([r.text(), timeoutPromise]);
    let json = null;
    try { json = text ? JSON.parse(text) : null; } catch {}
    return { ok: r.ok, status: r.status, json };
  } catch (e) {
    if (timedOut || (controller && controller.signal.aborted)) {
      throw new Error(`Request timed out (${Math.round(ms / 1000)}s).`);
    }
    throw e;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function showLoadError(msg) {
  $('#load-err').hidden = false;
  $('#load-err-text').textContent = hasLoaded && lastUpdated
    ? `${msg} Showing last update from ${lastUpdated}.`
    : msg;
}

async function load({ manual = false } = {}) {
  if (!key) {
    hideDashboard();
    $('#load-err').hidden = true;
    $('#login').hidden = false;
    return;
  }
  if (loading) return;
  loading = true;
  const goBtn = $('#go');
  const retryBtn = $('#retry-load');
  if (manual) {
    goBtn.disabled = true;
    goBtn.textContent = 'Checking…';
    if (retryBtn) {
      retryBtn.disabled = true;
      retryBtn.textContent = 'Retrying…';
    }
  }
  try {
    const r = await fetchWithTimeout('/admin', { cache: 'no-store', headers: adminHeaders() }, 12000);
    if (r.status === 403) {
      key = ''; // stop polling with a wrong key
      hideDashboard();
      $('#load-err').hidden = true;
      $('#login').hidden = false;
      $('#login-err').hidden = false;
      $('#login-err').textContent = 'Invalid ADMIN_KEY. Check and try again.';
      $('#key').focus();
      $('#key').select();
      return;
    }
    if (!r.ok || !r.json || typeof r.json !== 'object') {
      const msg = r.json?.error || `Could not load operator status (HTTP ${r.status}).`;
      if (!hasLoaded && !$('#login').hidden) {
        $('#login-err').hidden = false;
        $('#login-err').textContent = msg;
      } else {
        showLoadError(msg);
      }
      return;
    }
    const a = r.json;
    hasLoaded = true;
    lastUpdated = new Date().toLocaleTimeString();
    $('#login').hidden = true;
    $('#login-err').hidden = true;
    $('#load-err').hidden = true;
    $('#wallet').hidden = false;
    $('#orders-card').hidden = false;
    $('#mint').textContent = a.mint;
    $('#balance').textContent = a.balance.toLocaleString();
    $('#withdraw').disabled = withdrawing || a.balance <= 0;
    if (a.balance <= 0 && !withdrawing) $('#withdraw-confirm').hidden = true;
    // key pool (FIAT): what the shop can still sell; it stops selling an amount when amount + reserve > available − pending
    const f = (x) => `${x.toFixed(2)} ${esc(a.fiat.toUpperCase())}`;
    $('#pool').hidden = !a.pool;
    if (a.pool) {
      const left = a.pool.available - a.pool.pending;
      $('#pool').innerHTML = `Key pool: <b class="${left < a.pool.alert ? 'bad' : ''}">${f(left)}</b> left to sell
        (pool user ${f(a.pool.quota)} − sold keys hold ${f(a.pool.owed)} − open orders ${f(a.pool.pending)}; reserve ${a.pool.reserve}, alert below ${a.pool.alert})`;
    }
    const refunds = a.orders.filter((o) => o.topup?.needsRefund);
    $('#refunds').hidden = refunds.length === 0;
    $('#refunds').textContent = `Needs refund (top-up paid, key gone): ${refunds.map((o) => `${o.id} ${o.money} ${o.fiat.toUpperCase()} ${o.paid?.sats} sat`).join(' · ')}`;
    $('#funnel-card').hidden = !a.funnel?.length && !a.methods?.length;
    const tot = (a.funnel ?? []).reduce((t, r) => ({ views: t.views + r.views, visitors: t.visitors + r.visitors, setupCopies: t.setupCopies + (r.setupCopies ?? 0), orders: t.orders + r.orders, paid: t.paid + r.paid, money: t.money + r.money }), { views: 0, visitors: 0, setupCopies: 0, orders: 0, paid: 0, money: 0 });
    $('#funnel').innerHTML = '<thead><tr><th class="name">Day</th><th class="name">Ref</th><th>Views</th><th>New</th><th>Setup copies</th><th>Orders</th><th>Paid</th><th>Money</th></tr></thead><tbody>' +
      (a.funnel ?? []).map((r) => `<tr><td class="name">${r.day.slice(5)}</td><td class="name">${esc(r.ref)}</td><td>${r.views}</td><td>${r.visitors}</td><td>${r.setupCopies ?? 0}</td><td>${r.orders}</td><td>${r.paid}</td><td>${r.money ? f(r.money) : ''}</td></tr>`).join('') +
      `<tr class="vendor"><td class="name">14 days</td><td></td><td>${tot.views}</td><td>${tot.visitors}</td><td>${tot.setupCopies}</td><td>${tot.orders}</td><td>${tot.paid}</td><td>${f(tot.money)}</td></tr></tbody>`;
    $('#methods').innerHTML = '<thead><tr><th class="name">Method</th><th>Opened</th><th>Paid</th><th>Money</th></tr></thead><tbody>' +
      (a.methods ?? []).map((r) => `<tr><td class="name">${icon(r.via)} ${esc(r.via)}</td><td>${r.via === 'cashu' ? '–' : r.picked}</td><td>${r.paid}</td><td>${r.money ? f(r.money) : ''}</td></tr>`).join('') + '</tbody>';
    renderStable(a);
    const time = (t) => new Date(t).toLocaleString([], { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' });
    $('#orders').innerHTML = a.orders.slice().reverse().slice(0, 30).map((o) => `<tr>
      <td class="muted">${time(o.createdAt)}</td><td>${o.kind === 'keytopup' ? '🔋 ' : o.kind === 'key' ? '🔑 ' : ''}${esc(o.money)} ${esc(o.fiat.toUpperCase())}</td>
      <td>${!o.paid ? `<span class="muted">${o.sats} sat${(o.stable?.quotes ?? []).map((q) => ` · ${esc(q.amount)} ${esc(q.rail)}`).join('')}</span>`
        : o.paid.amount ? `${esc(o.paid.amount)} ${esc(o.paid.token)} 💵 <span class="muted">${esc(o.paid.via)}</span>` : `${o.paid.sats} sat ${icon(o.paid.via)}`}</td>
      <td class="${o.state === 'PAID' ? 'ok' : 'muted'}">${esc(o.state)}${o.paid && !o.notify.done && !o.stable?.hold ? ' · notify…' : ''}${o.bitcoin?.review ? ' · <span class="bad">BTC review: ' + esc(o.bitcoin.review) + '</span>' : ''}${o.topup?.needsRefund ? ' · needs refund' : ''}${o.stable?.hold ? ' · <span class="bad">held</span>' : ''}${o.stable?.ratio ? ` · short, ${Math.round(o.stable.ratio * 100)}% credit` : ''}${o.stable?.overpaid ? ` · <span class="bad">overpaid ${esc(o.stable.overpaid)}</span>` : ''}${o.stable?.payments?.length && o.state === 'PENDING' ? ' · part-paid' : ''}</td></tr>`).join('');
  } catch (e) {
    const msg = e?.message || 'Network error while loading operator status.';
    if (!hasLoaded && !$('#login').hidden) {
      $('#login-err').hidden = false;
      $('#login-err').textContent = msg;
    } else {
      showLoadError(msg);
    }
  } finally {
    loading = false;
    if (manual) {
      goBtn.disabled = false;
      goBtn.textContent = 'Open';
      if (retryBtn) {
        retryBtn.disabled = false;
        retryBtn.textContent = 'Retry';
      }
    }
  }
}

const icon = (via) => (via === 'cashu' ? '🥜' : via === 'lightning' ? '⚡' : '💵');

/** Rails (watch status) and everything a human has to sort out: held, overpaid and unmatched transfers. */
function renderStable(a) {
  $('#stable-card').hidden = !a.stable;
  if (!a.stable) return;
  $('#late').textContent = a.stable.lateHours;
  const time = (t) => (t ? new Date(t).toLocaleTimeString() : '–');
  const ex = (rail, tx) => {
    const r = a.stable.rails.find((x) => x.id === rail);
    return r?.explorer ? `<a href="${esc(r.explorer + tx)}" target="_blank" rel="noreferrer" class="mono">${esc(tx.slice(0, 12))}…</a>` : `<span class="mono">${esc(tx.slice(0, 12))}…</span>`;
  };
  $('#rails').innerHTML = '<thead><tr><th class="name">Rail</th><th class="name">Address</th><th>Conf.</th><th class="name">RPC</th><th>Last scan</th></tr></thead><tbody>' +
    a.stable.rails.map((r) => `<tr><td class="name nowrap">${esc(r.id)}</td><td class="name nowrap"><code>${esc(r.address.slice(0, 6))}…${esc(r.address.slice(-4))}</code></td><td>${r.confirmations}</td><td class="name">${esc(r.rpcHost)}</td>
      <td>${time(r.lastScan)}${r.lastError ? ` <span class="bad">${esc(r.lastError)} (#${r.failures})</span>` : ''}</td></tr>`).join('') + '</tbody>';
  const items = [];
  for (const o of a.orders) {
    const s = o.stable;
    if (!s) continue;
    const pay = (s.payments ?? []).map((p) => ex(p.rail, p.tx)).join(' ');
    if (s.hold) items.push(`<b>${esc(o.id)}</b> held: ${esc(s.hold)} ${pay}`);
    if (s.overpaid) items.push(`<b>${esc(o.id.slice(0, 10))}…</b> overpaid ${esc(s.overpaid)} USD (refund) ${pay}`);
    // part-paid in stablecoins, then paid in full with sats before the rest came: that part is the buyer's
    else if (s.payments?.length && o.paid && !o.paid.amount) items.push(`<b>${esc(o.id.slice(0, 10))}…</b> paid via ${esc(o.paid.via)}, but stablecoins came too (refund) ${pay}`);
  }
  for (const p of a.stable.unmatched) {
    const n = Number((BigInt(p.units) * 1000000n) / 10n ** BigInt(p.decimals)) / 1e6;
    const amount = n.toFixed(Math.max(2, (String(n).split('.')[1] ?? '').length)); // exact, for a refund
    items.push(`unmatched ${amount} on ${esc(p.rail)} at ${new Date(p.at).toLocaleString()} ${ex(p.rail, p.tx)}${p.from ? ` from <span class="mono">${esc(p.from.slice(0, 8))}…</span>` : ''}`);
  }
  $('#stable-human').hidden = items.length === 0;
  $('#stable-list').innerHTML = items.map((x) => `<li>${x}</li>`).join('');
}

function submitLogin() {
  const val = $('#key').value.trim();
  if (!val) {
    $('#login-err').hidden = false;
    $('#login-err').textContent = 'Enter ADMIN_KEY to open the operator view.';
    $('#key').focus();
    return;
  }
  $('#login-err').hidden = true;
  key = val;
  location.hash = 'key=' + encodeURIComponent(key);
  void load({ manual: true });
}

$('#go').addEventListener('click', submitLogin);
$('#retry-load').addEventListener('click', () => void load({ manual: true }));
$('#change-key').addEventListener('click', () => {
  key = '';
  location.hash = '';
  hideDashboard();
  $('#load-err').hidden = true;
  $('#login').hidden = false;
  $('#login-err').hidden = true;
  $('#key').focus();
});
$('#key').addEventListener('keydown', (e) => {
  if (e.key === 'Enter') {
    e.preventDefault();
    submitLogin();
  }
});

$('#withdraw').addEventListener('click', () => {
  if (withdrawing || $('#withdraw').disabled) return;
  $('#err').hidden = true;
  $('#withdraw-sats').textContent = $('#balance').textContent;
  $('#withdraw-confirm').hidden = false;
});

$('#withdraw-no').addEventListener('click', () => {
  if (withdrawing) return;
  $('#withdraw-confirm').hidden = true;
});

$('#withdraw-yes').addEventListener('click', async () => {
  if (withdrawing) return;
  withdrawing = true;
  const yes = $('#withdraw-yes');
  const no = $('#withdraw-no');
  const btn = $('#withdraw');
  yes.disabled = true;
  no.disabled = true;
  yes.textContent = 'Withdrawing…';
  btn.disabled = true;
  $('#err').hidden = true;
  try {
    const r = await fetchWithTimeout('/admin/withdraw', { method: 'POST', headers: adminHeaders() }, 30000);
    const w = r.json;
    if (!r.ok || !w) throw new Error(w?.error || `HTTP ${r.status}`);
    $('#withdraw-confirm').hidden = true;
    $('#out').hidden = false;
    $('#out-sats').textContent = w.sats.toLocaleString();
    // the gateway only returns the token when WITHDRAW_TOKEN_OVER_HTTP=1; otherwise it's in the file only
    $('#out-token').hidden = !w.token;
    $('#token').value = w.token ?? '';
    $('#out-file').hidden = false;
    $('#out-file').textContent = w.token ? `Also saved on the gateway: ${w.file}` : `Saved on the gateway host: ${w.file} (copy it from there)`;
  } catch (e) {
    $('#err').hidden = false;
    $('#err').textContent = e?.message || 'Withdrawal failed.';
  } finally {
    withdrawing = false;
    yes.disabled = false;
    no.disabled = false;
    yes.textContent = 'Confirm withdraw';
  }
  void load();
});

$('#copy').addEventListener('click', (e) => copyWithFeedback($('#token'), e.currentTarget));

document.addEventListener('visibilitychange', () => {
  if (!document.hidden && key) void load();
});

void load();
setInterval(() => {
  if (!document.hidden && key) void load();
}, 3000);
