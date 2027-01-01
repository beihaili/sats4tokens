// Chat page (/, also /chat): talk to any model. Without a key, the free models (GET /api/free) answer through
// POST /api/free/chat (the gateway's own capped token, a few messages a day). With a key bought here, every model:
// replies stream from the key's base URL (/v1/chat/completions, the same OpenAI-compatible endpoint the key works
// with everywhere else) and the balance comes from POST /api/key. The key and the chats live in this browser's
// localStorage, nothing on our server.
import { blocks, splitThink } from '/md.js?v=20261226';
import { money, CLAUDE_CODE_ONLY } from '/models.js?v=20261226';
import { mountShop } from '/shop.js?v=20261226';
import { CHAT_DEFAULT, copyWithFeedback } from '/setup.js?v=20261226';

const $ = (s) => document.querySelector(s);
const el = (tag, props = {}, ...kids) => {
  const e = Object.assign(document.createElement(tag), props);
  e.append(...kids.filter((k) => k !== undefined && k !== null && k !== false));
  return e;
};
const LS = { key: 's4t-chat-key', chats: 's4t-chats', model: 's4t-chat-model' };
const store = {
  get(k, fallback) { try { const v = localStorage.getItem(k); return v === null ? fallback : JSON.parse(v); } catch { return fallback; } },
  set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); return true; } catch { return false; } },
  del(k) { try { localStorage.removeItem(k); } catch { /* private mode */ } },
};

// ------------------------------------------------------------------ state
let key = store.get(LS.key, '');
let account = null; // POST /api/key answer, or {external: true} for a key this shop didn't sell
let base = location.origin + '/v1';
let models = []; // chat-capable models from /api/models
let fiat = 'eur';
let model = store.get(LS.model, '');
let chats = store.get(LS.chats, []);
if (!Array.isArray(chats)) chats = [];
let chat = null; // the open chat; null = a new one, created on the first message
let busy = null; // AbortController of the reply being streamed
let attachments = []; // data: URLs of images for the next message
let free = { enabled: false, models: [], perDay: 0, left: 0 }; // GET /api/free

const isFree = (name) => free.enabled && free.models.includes(name);
/** Can this browser send to `name` right now: any model with a key, the free ones without. */
const usable = (name) => !!key || isFree(name);

const fmtMoney = (x) => money(x, fiat, x < 0.01 ? 4 : x < 0.1 ? 3 : 2);
const priceOf = (name) => models.find((m) => m.model === name);
const priceLabel = (m) => (m ? `${fmtMoney(m.input)} / ${fmtMoney(m.output)}` : '');

// ------------------------------------------------------------------ key + balance
async function connect(k) {
  let r;
  try {
    r = await fetch('/api/key', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ key: k }) });
  } catch {
    account = account ?? { offline: true };
    return;
  }
  if (r.ok) {
    account = await r.json();
    base = account.baseUrl || base;
    return;
  }
  if (r.status === 410) throw new Error('This key no longer exists.');
  if (r.status === 404) {
    // not sold by this shop (a console key, or a typo): it may still be a valid key for the API itself
    const t = await fetch(base + '/models', { headers: { authorization: 'Bearer ' + k } }).catch(() => null);
    if (t && t.status === 401) throw new Error("That key doesn't work here. Check it, or get one below.");
    account = { external: true };
    return;
  }
  account = account ?? { offline: true };
}

function clearKeyCopyFallback(btn) {
  const buttons = btn ? [btn] : [$('#key-copy'), $('#forget-copy')];
  for (const b of buttons) {
    b?._fallbackInput?.remove();
    if (b) b._fallbackInput = null;
  }
}

function drawWallet() {
  const onHero = !key && (!chat || !chat.messages.length);
  $('#wallet').hidden = !key;
  $('#guest').hidden = !!key;
  // Avoid triple competing orange CTAs on the empty hero: show top-bar CTA once the chat starts (or when hero is gone).
  $('#top-buy').hidden = !!key || onHero;
  $('#attach').hidden = !key; // free models take text only
  $('#forget-confirm').hidden = true;
  clearKeyCopyFallback();
  if (!key) {
    $('#free-left').textContent = free.enabled ? `${free.left} / ${free.perDay} left` : 'off';
    const bar = $('#free-bar');
    bar.hidden = !free.enabled;
    bar.querySelector('i').style.width = free.perDay ? Math.round((free.left / free.perDay) * 100) + '%' : '0';
    bar.className = 'bar' + (free.left === 0 ? ' out' : free.left <= 3 ? ' low' : '');
    return;
  }
  $('#key-hint').textContent = 'sk-…' + key.slice(-4);
  const own = account && !account.external && !account.offline;
  $('#topup-open').hidden = !own;
  $('#bal-refresh').hidden = !own;
  $('#bal-bar').hidden = !own;
  const note = $('#bal-note');
  if (!own) {
    $('#bal').textContent = '—';
    note.hidden = false;
    note.textContent = account?.external ? 'Balance shows for keys bought on this site.' : "Couldn't load the balance.";
    return;
  }
  const total = account.used + account.remaining;
  const left = Math.max(0, account.remaining);
  // 3 decimals below 10, so a reply's cost (often < 0.01) visibly moves it: €0.997, not "€1"
  $('#bal').textContent = money(left, fiat, left < 10 ? 3 : 2);
  const share = total > 0 ? left / total : 0;
  const bar = $('#bal-bar');
  bar.querySelector('i').style.width = Math.round(share * 100) + '%';
  const out = account.exhausted || left < 0.0005;
  bar.className = 'bar' + (out ? ' out' : share <= 0.1 ? ' low' : '');
  note.hidden = !(out || share <= 0.1);
  note.textContent = out ? 'This key is used up. Top it up to keep chatting.' : 'Running low.';
}

async function refreshBalance() {
  if (!key || !account || account.external) return false;
  let ok = false;
  try {
    await connect(key);
    ok = Boolean(account && !account.offline);
  } catch { /* shown on the next send */ }
  drawWallet();
  return ok;
}

// ------------------------------------------------------------------ models
async function loadFree() {
  try {
    const r = await fetch('/api/free');
    if (r.ok) free = { ...free, ...(await r.json()) };
  } catch { /* free chat off: keys still work */ }
  free.models ??= [];
}

/** The model to start on: the last one used if this browser may use it, else a free one (no key) or the default. */
function pickDefault() {
  if (priceOf(model) && usable(model)) return drawModel();
  const want = [CHAT_DEFAULT, ...(key ? [] : free.models)].filter((m) => priceOf(m) && usable(m));
  model = want[0] ?? (key ? models[0]?.model : free.models.find((m) => priceOf(m))) ?? model;
  drawModel();
}

async function loadModels() {
  try {
    const [list, shop] = await Promise.all([
      fetch('/api/models').then((r) => (r.ok ? r.json() : [])),
      fetch('/api/shop').then((r) => (r.ok ? r.json() : {})),
      loadFree(),
    ]);
    fiat = shop.accountFiat ?? shop.fiat ?? fiat;
    // chat needs the OpenAI chat endpoint; image models (per call) and Claude-Code-only routes can't answer here
    models = list.filter((m) => m.perCall === undefined && !CLAUDE_CODE_ONLY.has(m.model)
      && (!m.endpoints?.length || m.endpoints.includes('openai')));
  } catch {
    models = [];
  }
  pickDefault();
}

function setModel(name) {
  model = name;
  store.set(LS.model, name);
  if (chat) { chat.model = name; saveChats(); }
  drawModel();
}

const availableFreeModels = () => (free.enabled ? free.models.filter((m) => priceOf(m)) : []);

function updateSendReady() {
  const locked = !!model && !usable(model);
  const hasContent = Boolean($('#input').value.trim() || attachments.length);
  $('#send').disabled = locked || !hasContent;
}

function updateSysIndicator() {
  $('#sys-btn').classList.toggle('has-sys', Boolean($('#sys').value.trim()));
}

function drawModel() {
  $('#model-name').textContent = model || 'Pick a model';
  const m = priceOf(model);
  $('#model-price').textContent = !key && isFree(model) ? 'Free, no key needed' : m ? `${priceLabel(m)} per 1M tokens` : '';
  // a paid model without a key: say so above the box instead of letting the visitor type into a dead end
  const locked = !!model && !usable(model);
  $('#need-key').hidden = !locked;
  $('#need-key-model').textContent = model;
  const freeChoices = availableFreeModels();
  const useFreeBtn = $('#use-free');
  if (useFreeBtn) {
    useFreeBtn.hidden = !(locked && freeChoices.length);
    if (freeChoices.length) useFreeBtn.textContent = `Use ${freeChoices[0]} (free)`;
  }
  updateSendReady();
  const empty = $('#thread .empty .which');
  if (empty) empty.textContent = model;
}

let active = -1;
function drawModelList() {
  const q = $('#model-q').value.trim().toLowerCase();
  const box = $('#model-list');
  box.replaceChildren();
  const match = models.filter((m) => !q || m.model.toLowerCase().includes(q) || m.vendor.toLowerCase().includes(q));
  // without a key the free models come first, in their own group; the rest show their price and a key mark
  const guest = !key && free.enabled;
  const shown = guest ? [...match.filter((m) => isFree(m.model)), ...match.filter((m) => !isFree(m.model))] : match;
  let vendor = '';
  for (const m of shown) {
    const group = guest && isFree(m.model) ? 'Free · no key needed' : m.vendor;
    if (group !== vendor) box.append(el('div', { className: 'vendor', textContent: (vendor = group) }));
    const name = el('span', { textContent: m.model });
    if (guest && isFree(m.model)) name.append(el('span', { className: 'tag-free', textContent: 'FREE' }));
    const b = el('button', { type: 'button', className: 'model-opt' + (m.model === model ? ' on' : '') + (usable(m.model) ? '' : ' locked'), role: 'option' },
      name, el('span', { className: 'p', textContent: guest && isFree(m.model) ? m.vendor : priceLabel(m) }));
    b.dataset.model = m.model;
    b.onclick = () => { setModel(m.model); closePicker(); $('#input').focus(); };
    box.append(b);
  }
  if (!shown.length) box.append(el('p', { className: 'muted small', textContent: models.length ? 'No model matches.' : "Couldn't load the model list." }));
  active = -1;
}
function openPicker() {
  $('#model-pop').hidden = false;
  $('#model-btn').setAttribute('aria-expanded', 'true');
  $('#model-q').value = '';
  drawModelList();
  $('#model-q').focus();
  $('#model-list .on')?.scrollIntoView({ block: 'center' });
}
function closePicker() {
  $('#model-pop').hidden = true;
  $('#model-btn').setAttribute('aria-expanded', 'false');
}
$('#model-btn').onclick = () => ($('#model-pop').hidden ? openPicker() : closePicker());
$('#model-q').oninput = drawModelList;
$('#model-q').onkeydown = (e) => {
  const opts = [...document.querySelectorAll('.model-opt')];
  if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
    e.preventDefault();
    active = Math.max(0, Math.min(opts.length - 1, active + (e.key === 'ArrowDown' ? 1 : -1)));
    opts.forEach((o, i) => o.classList.toggle('active', i === active));
    opts[active]?.scrollIntoView({ block: 'nearest' });
  } else if (e.key === 'Enter') {
    e.preventDefault();
    (opts[active] ?? (opts.length === 1 ? opts[0] : null))?.click();
  } else if (e.key === 'Escape') closePicker();
};
document.addEventListener('click', (e) => { if (!e.target.closest('.picker')) closePicker(); });

// ------------------------------------------------------------------ chats (localStorage)
function saveChats() {
  chats.sort((a, b) => b.updated - a.updated);
  if (store.set(LS.chats, chats)) return;
  // full: images are the big part. Drop them from other chats first, then from all, then the oldest chats.
  const strip = (c) => c.messages.forEach((m) => { if (m.images?.length) { m.images = []; m.imagesDropped = true; } });
  chats.filter((c) => c !== chat).forEach(strip);
  if (store.set(LS.chats, chats)) return;
  chats.forEach(strip);
  while (!store.set(LS.chats, chats) && chats.length > 1) chats.pop();
}

let toastTimer = 0;
function showToast(text, actionLabel = '', onAction = null, ms = 5500) {
  const box = $('#toast');
  const act = $('#toast-action');
  clearTimeout(toastTimer);
  $('#toast-text').textContent = text;
  if (actionLabel && onAction) {
    act.textContent = actionLabel;
    act.hidden = false;
    act.onclick = () => {
      clearTimeout(toastTimer);
      box.hidden = true;
      onAction();
    };
  } else {
    act.hidden = true;
    act.onclick = null;
  }
  box.hidden = false;
  toastTimer = setTimeout(() => { box.hidden = true; }, ms);
}

function drawChats() {
  const box = $('#chats');
  box.replaceChildren();
  const day = 86400_000;
  const today = new Date().setHours(0, 0, 0, 0);
  const label = (t) => (t >= today ? 'Today' : t >= today - day ? 'Yesterday' : t >= today - 7 * day ? 'Previous 7 days' : 'Older');
  let last = '';
  for (const c of chats) {
    const l = label(c.updated);
    if (l !== last) box.append(el('div', { className: 'chats-day', textContent: (last = l) }));
    const a = el('a', { href: '#' + c.id, textContent: c.title || 'New chat', title: c.title || '' });
    a.onclick = (e) => { e.preventDefault(); openChat(c.id); closeSide(); };
    const del = el('button', { type: 'button', className: 'del', textContent: '✕', title: 'Delete chat', ariaLabel: 'Delete chat' });
    del.onclick = () => {
      const idx = chats.indexOf(c);
      const wasOpen = chat === c;
      chats = chats.filter((x) => x !== c);
      saveChats();
      if (wasOpen) newChat();
      else drawChats();
      showToast(`Deleted "${c.title || 'chat'}"`, 'Undo', () => {
        if (!chats.some((x) => x.id === c.id)) {
          chats.splice(Math.min(idx, chats.length), 0, c);
          saveChats();
        }
        if (wasOpen) openChat(c.id);
        else drawChats();
      }, 6000);
    };
    box.append(el('div', { className: 'chat-item' + (c === chat ? ' on' : '') }, a, del));
  }
}

function newChat() {
  if (busy) busy.abort();
  chat = null;
  history.replaceState(null, '', location.pathname);
  $('#sys').value = '';
  $('#sys-box').hidden = true;
  updateSysIndicator();
  drawChats();
  drawThread();
  drawWallet();
  $('#input').focus();
}

function openChat(id) {
  const c = chats.find((x) => x.id === id);
  if (!c) return newChat();
  if (busy && chat !== c) busy.abort();
  chat = c;
  history.replaceState(null, '', '#' + c.id);
  if (c.model && priceOf(c.model)) { model = c.model; drawModel(); }
  $('#sys').value = c.system ?? '';
  $('#sys-box').hidden = !c.system;
  updateSysIndicator();
  drawChats();
  drawThread();
  drawWallet();
}

function ensureChat(firstText) {
  if (chat) return chat;
  const t = (firstText.split('\n').find((l) => l.trim()) ?? 'Image').trim();
  chat = {
    id: Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
    title: t.length > 48 ? t.slice(0, 46) + '…' : t,
    model, system: $('#sys').value.trim(), messages: [], created: Date.now(), updated: Date.now(),
  };
  chats.unshift(chat);
  history.replaceState(null, '', '#' + chat.id);
  return chat;
}

// ------------------------------------------------------------------ thread
const IDEAS = [
  'Explain the Lightning Network to a 12-year-old',
  'Write a Python script that renames photos by the date they were taken',
  'What are the trade-offs between Cashu and Lightning for small payments?',
  'Draft a polite email asking for a deadline extension',
];

function drawThread() {
  const box = $('#thread');
  box.replaceChildren();
  if (!chat || !chat.messages.length) {
    const ideas = el('div', { className: 'ideas' });
    for (const idea of IDEAS) ideas.append(el('button', { type: 'button', textContent: idea, onclick: () => submit(idea) }));
    if (!key) {
      // the front page for a new visitor: try it now, then the way to every model
      const liveFree = availableFreeModels();
      const freeList = liveFree.length ? liveFree : free.models;
      const modelCount = models.length ? `${models.length}` : '25+';
      const cta = el('div', { className: 'cta' },
        el('a', { className: 'btn accent', href: '/buy', textContent: `Get a key for all ${modelCount} models` }),
        el('button', { type: 'button', className: 'btn key-open', textContent: 'I have a key', onclick: openKey }));
      box.append(el('div', { className: 'empty hero-empty' },
        el('h2', { textContent: 'Chat with AI. Pay in USDC or sats.' }),
        el('p', { className: 'muted' }, free.enabled && freeList.length
          ? `Try ${freeList.join(', ')} free, no signup (${free.perDay} messages a day). Claude, GPT and all ${modelCount} models with a key, from $1 / €1 in Base/Solana USDC, Tron TRC-20 USDT, Lightning, or Cashu. No account, no KYC.`
          : `Claude, GPT, DeepSeek and all ${modelCount} models with one key, from $1 / €1 in Base/Solana USDC, Tron TRC-20 USDT, Lightning, or Cashu. No account, no KYC.`),
        cta, ideas));
      return;
    }
    box.append(el('div', { className: 'empty' },
      el('h2', { textContent: 'What can I help with?' }),
      el('p', { className: 'muted' }, 'Talking to ', el('b', { className: 'which', textContent: model }),
        '. Switch models any time from the menu at the top.'),
      ideas));
    return;
  }
  chat.messages.forEach((m, i) => box.append(m.role === 'user' ? userNode(m) : botNode(m, i)));
  box.scrollTop = box.scrollHeight;
}

function userNode(m) {
  const node = el('div', { className: 'msg user' });
  if (m.images?.length) node.append(el('div', { className: 'imgs' }, ...m.images.map((src) => el('img', { src, alt: 'attached image' }))));
  if (m.imagesDropped) node.append(el('p', { className: 'muted small', textContent: '(image removed to free browser storage)' }));
  if (m.text) node.append(el('div', { className: 'body', textContent: m.text }));
  return node;
}

function botNode(m, i) {
  const node = el('div', { className: 'msg bot' });
  node.dataset.i = i;
  fillBot(node, m, false);
  return node;
}

/** (Re)draw one reply. `live` = still streaming: a cursor, no buttons. */
function fillBot(node, m, live) {
  const { think: inlineThink, answer, open } = splitThink(m.text);
  const think = (m.think || '') + (inlineThink ? (m.think ? '\n' : '') + inlineThink : '');
  const kids = [el('div', { className: 'who', textContent: m.model })];
  if (think) {
    const d = el('details', { className: 'think', open: live && (open || !answer) },
      el('summary', { textContent: live && !answer ? 'Thinking…' : 'Thoughts' }), el('div', { textContent: think }));
    kids.push(d);
  }
  const body = el('div', { className: 'body' + (live ? ' cursor' : '') });
  body.innerHTML = blocks(answer); // md.js escapes all text first
  kids.push(body);
  if (m.error) kids.push(errorBox(m.error));
  if (!live) kids.push(metaRow(m, Number(node.dataset.i)));
  // keep a <details> the reader opened while it streamed
  const was = node.querySelector('details.think');
  if (was && kids[1]?.tagName === 'DETAILS' && !live) kids[1].open = was.open && was.dataset.user === '1';
  node.replaceChildren(...kids);
  node.querySelector('details.think')?.addEventListener('toggle', (e) => { e.target.dataset.user = '1'; });
}

function metaRow(m, i) {
  const row = el('div', { className: 'meta' });
  if (m.text) row.append(el('button', { type: 'button', textContent: 'Copy', onclick: (e) => copy(splitThink(m.text).answer, e.target) }));
  const last = chat && i === chat.messages.length - 1;
  if (last) row.append(el('button', { type: 'button', textContent: 'Retry', onclick: () => regenerate() }));
  const bits = [];
  if (m.stopped) bits.push('Stopped');
  if (m.usage) bits.push(`${m.usage.in.toLocaleString('en')} in · ${m.usage.out.toLocaleString('en')} out`);
  if (m.free && !m.error && !m.stopped) bits.push('free');
  else if (m.cost !== undefined) bits.push('≈ ' + fmtMoney(m.cost));
  if (bits.length) row.append(el('span', { className: 'cost', textContent: bits.join(' · ') }));
  return row;
}

function errorBox(err) {
  const box = el('div', { className: 'err' }, el('div', { textContent: err.message }));
  if ((err.kind === 'key' || err.kind === 'funds') && key && account && !account.external) {
    box.append(el('button', { type: 'button', className: 'btn accent', textContent: 'Top up this key', onclick: openTopup }));
  }
  if (['limit', 'budget', 'paid'].includes(err.kind) && !key) {
    box.append(el('div', { className: 'cta-row' },
      el('a', { className: 'btn accent', href: '/buy', textContent: 'Get a key' }), ' ',
      el('button', { type: 'button', className: 'btn', textContent: 'I have a key', onclick: openKey })));
  }
  return box;
}

async function copy(text, btn) {
  await copyWithFeedback(text, btn, { copied: 'Copied ✓', failed: 'Copy failed' });
}

$('#thread').addEventListener('click', (e) => {
  const b = e.target.closest('.copy-code');
  if (b) copy(b.closest('.code').querySelector('code').textContent, b);
});

// ------------------------------------------------------------------ talking to the API
function apiMessages(c) {
  const out = [];
  if (c.system) out.push({ role: 'system', content: c.system });
  for (const m of c.messages) {
    if (m.role === 'user') {
      out.push({ role: 'user', content: m.images?.length
        ? [...(m.text ? [{ type: 'text', text: m.text }] : []), ...m.images.map((url) => ({ type: 'image_url', image_url: { url } }))]
        : m.text });
    } else {
      const answer = splitThink(m.text).answer;
      if (answer && !m.error) out.push({ role: 'assistant', content: answer });
    }
  }
  return out;
}

/** A failed call as {kind, message} in words a buyer understands (new-api's own messages are for developers). */
async function apiError(r) {
  const text = await r.text().catch(() => '');
  let msg = text;
  try { const j = JSON.parse(text); msg = j.error?.message ?? j.message ?? text; } catch { /* plain text */ }
  msg = String(msg).slice(0, 300);
  if (/insufficient_user_quota/i.test(text)) return { kind: 'shop', message: "The shop's model pool is empty right now. Your balance is safe; please try again later or tell us." };
  if (r.status === 401) return { kind: 'key', message: 'This key is used up or not valid. Top it up, or use another key.' };
  if (r.status === 402 || (r.status === 403 && /quota|pre_consume|balance/i.test(text))) {
    return { kind: 'funds', message: 'Not enough balance on this key for this request. Top it up, or pick a cheaper model or a shorter chat.' };
  }
  if (/model_not_found/.test(text)) return { kind: 'model', message: "This model isn't available right now. Pick another one from the menu at the top." };
  if (r.status === 429) return { kind: 'busy', message: 'Too many requests right now. Wait a moment and retry.' };
  if (r.status >= 500) return { kind: 'upstream', message: `The model's provider failed (${r.status}). Retry, or try another model. ${msg}`.trim() };
  return { kind: 'other', message: `Error ${r.status}: ${msg || r.statusText}` };
}

async function readStream(body, onJson) {
  const reader = body.pipeThrough(new TextDecoderStream()).getReader();
  let buf = '';
  for (;;) {
    const { value, done } = await reader.read();
    if (done) return;
    buf += value;
    let n;
    while ((n = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, n).trim();
      buf = buf.slice(n + 1);
      if (!line.startsWith('data:')) continue;
      const data = line.slice(5).trim();
      if (data === '[DONE]') return;
      let j;
      try { j = JSON.parse(data); } catch { continue; }
      if (j.error) throw Object.assign(new Error(j.error.message ?? 'stream error'), { kind: 'upstream' });
      onJson(j);
    }
  }
}

function costOf(name, u) {
  const p = priceOf(name);
  if (!p || !u) return undefined;
  const cached = Math.min(u.cached ?? 0, u.in);
  return ((u.in - cached) * p.input + cached * (p.cacheRead ?? p.input) + u.out * p.output) / 1e6;
}

async function reply() {
  const c = chat;
  const m = { role: 'assistant', model, text: '', think: '', at: Date.now() };
  if (!key) m.free = true; // no key: the gateway's free chat answers (free models only, text, capped)
  c.messages.push(m);
  c.updated = Date.now();
  const box = $('#thread');
  box.querySelector('.empty')?.remove();
  const node = botNode(m, c.messages.length - 1);
  fillBot(node, m, true);
  box.append(node);
  box.scrollTop = box.scrollHeight;

  const ctrl = new AbortController();
  busy = ctrl;
  setBusy(true);
  let queued = false;
  const paint = () => {
    if (queued) return;
    queued = true;
    requestAnimationFrame(() => {
      queued = false;
      if (chat !== c || !node.isConnected) return;
      const stick = box.scrollHeight - box.scrollTop - box.clientHeight < 80;
      fillBot(node, m, busy === ctrl);
      if (stick) box.scrollTop = box.scrollHeight;
    });
  };
  try {
    const r = m.free
      ? await fetch('/api/free/chat', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: m.model, messages: apiMessages(c) }),
        signal: ctrl.signal,
      })
      : await fetch(base + '/chat/completions', {
        method: 'POST',
        headers: { authorization: 'Bearer ' + key, 'content-type': 'application/json' },
        body: JSON.stringify({ model: m.model, messages: apiMessages(c), stream: true, stream_options: { include_usage: true } }),
        signal: ctrl.signal,
      });
    if (m.free) {
      const left = r.headers.get('x-free-left');
      if (left !== null) free.left = Number(left);
      if (!r.ok) {
        const j = await r.json().catch(() => ({}));
        if (typeof j.left === 'number') free.left = j.left;
        throw Object.assign(new Error(''), { api: { kind: j.kind ?? 'other', message: j.error ?? `Error ${r.status}` } });
      }
    }
    if (!r.ok) throw Object.assign(new Error(''), { api: await apiError(r) });
    const take = (u) => {
      if (u) m.usage = { in: u.prompt_tokens ?? 0, out: u.completion_tokens ?? 0, cached: u.prompt_tokens_details?.cached_tokens ?? 0 };
    };
    if (!(r.headers.get('content-type') ?? '').includes('event-stream')) {
      const j = await r.json();
      m.text = j.choices?.[0]?.message?.content ?? '';
      m.think = j.choices?.[0]?.message?.reasoning_content ?? '';
      take(j.usage);
    } else {
      await readStream(r.body, (j) => {
        const d = j.choices?.[0]?.delta;
        if (d?.content) m.text += d.content;
        const t = d?.reasoning_content ?? d?.reasoning;
        if (typeof t === 'string') m.think += t;
        take(j.usage);
        paint();
      });
    }
    if (!m.text && !m.think) m.error = { kind: 'empty', message: 'The model sent an empty reply. Retry, or try another model.' };
  } catch (e) {
    if (e.name === 'AbortError') m.stopped = true;
    else m.error = e.api ?? { kind: e.kind ?? 'network', message: e.message || 'Connection lost. Retry.' };
  } finally {
    if (busy === ctrl) busy = null;
    setBusy(false);
  }
  m.cost = costOf(m.model, m.usage);
  c.updated = Date.now();
  saveChats();
  drawChats();
  if (chat === c && node.isConnected) {
    const stick = box.scrollHeight - box.scrollTop - box.clientHeight < 120;
    fillBot(node, m, false); // adds the buttons / the error box: keep them in view
    if (stick) box.scrollTop = box.scrollHeight;
  }
  if (m.free) drawWallet();
  else if (!m.error || m.error.kind === 'key' || m.error.kind === 'funds') void refreshBalance();
}

function setBusy(on) {
  $('#send').hidden = on;
  $('#stop').hidden = !on;
}

async function submit(text) {
  text = text.trim();
  if (busy || (!text && !attachments.length)) return;
  if (!model) return openPicker();
  if (!usable(model)) return drawModel(); // the "needs a key" bar is showing
  if (!key && attachments.length) { attachments = []; drawAttachments(); }
  const c = ensureChat(text);
  c.messages.push({ role: 'user', text, images: attachments });
  c.system = $('#sys').value.trim();
  c.model = model;
  attachments = [];
  drawAttachments();
  $('#input').value = '';
  grow();
  if (c.messages.length === 1) drawThread();
  else {
    $('#thread .empty')?.remove();
    $('#thread').append(userNode(c.messages[c.messages.length - 1]));
  }
  // the earlier last reply loses its Retry button
  const prev = [...$('#thread').querySelectorAll('.msg.bot')].pop();
  if (prev) fillBot(prev, c.messages[Number(prev.dataset.i)], false);
  drawChats();
  drawWallet();
  updateSendReady();
  await reply();
}

function regenerate() {
  if (busy || !chat) return;
  const last = chat.messages[chat.messages.length - 1];
  if (last?.role === 'assistant') chat.messages.pop();
  drawThread();
  void reply();
}

// ------------------------------------------------------------------ composer
const input = $('#input');
function grow() {
  input.style.height = 'auto';
  input.style.height = Math.min(input.scrollHeight, window.innerHeight * 0.4) + 'px';
  updateSendReady();
}
input.addEventListener('input', grow);
input.addEventListener('keydown', (e) => {
  // isComposing: Enter that confirms a Chinese/Japanese IME candidate must not send
  if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && e.keyCode !== 229) {
    e.preventDefault();
    void submit(input.value);
  }
});
$('#composer').onsubmit = (e) => { e.preventDefault(); void submit(input.value); };
$('#stop').onclick = () => busy?.abort();
$('#sys-btn').onclick = () => { $('#sys-box').hidden = !$('#sys-box').hidden; if (!$('#sys-box').hidden) $('#sys').focus(); };
$('#sys').oninput = () => { updateSysIndicator(); if (chat) { chat.system = $('#sys').value.trim(); saveChats(); } };
$('#use-free')?.addEventListener('click', () => {
  const freeChoices = availableFreeModels();
  if (!freeChoices.length) return;
  setModel(freeChoices[0]);
  input.focus();
});

/** An image as a JPEG data: URL, at most 1280px on its long side (keeps requests and browser storage small). */
async function shrink(file) {
  const img = await createImageBitmap(file);
  const s = Math.min(1, 1280 / Math.max(img.width, img.height));
  const cv = el('canvas', { width: Math.round(img.width * s), height: Math.round(img.height * s) });
  const g = cv.getContext('2d');
  g.fillStyle = '#fff';
  g.fillRect(0, 0, cv.width, cv.height);
  g.drawImage(img, 0, 0, cv.width, cv.height);
  return cv.toDataURL('image/jpeg', 0.85);
}
async function addFiles(files) {
  for (const f of files) {
    if (!f.type.startsWith('image/') || attachments.length >= 4) continue;
    try { attachments.push(await shrink(f)); } catch { /* not a readable image */ }
  }
  drawAttachments();
}
function drawAttachments() {
  const box = $('#attach-list');
  box.replaceChildren(...attachments.map((src, i) => el('div', { className: 'thumb' }, el('img', { src, alt: 'attachment' }),
    el('button', { type: 'button', textContent: '✕', ariaLabel: 'Remove image', onclick: () => { attachments.splice(i, 1); drawAttachments(); } }))));
  box.hidden = !attachments.length;
  updateSendReady();
}
$('#file').onchange = (e) => { void addFiles([...e.target.files]); e.target.value = ''; };
input.addEventListener('paste', (e) => {
  const files = [...(e.clipboardData?.files ?? [])].filter((f) => f.type.startsWith('image/'));
  if (!files.length) return;
  e.preventDefault();
  if (!key) return showToast('Images require a key — free chat is text only.');
  void addFiles(files);
});
const main = document.querySelector('.main');
main.addEventListener('dragover', (e) => { if (key && e.dataTransfer?.types.includes('Files')) { e.preventDefault(); main.classList.add('drop'); } });
main.addEventListener('dragleave', (e) => { if (!main.contains(e.relatedTarget)) main.classList.remove('drop'); });
main.addEventListener('drop', (e) => { e.preventDefault(); main.classList.remove('drop'); if (key) void addFiles([...e.dataTransfer.files]); });

// ------------------------------------------------------------------ key form, top-up, sidebar
$('#key-toggle').onclick = () => {
  const box = $('#key-in');
  const show = box.type === 'password';
  box.type = show ? 'text' : 'password';
  $('#key-toggle').textContent = show ? 'Hide' : 'Show';
  $('#key-toggle').setAttribute('aria-pressed', String(show));
  box.focus();
};
$('#key-form').onsubmit = async (e) => {
  e.preventDefault();
  const raw = $('#key-in').value.trim().replace(/\s+/g, '');
  if (!raw) return;
  const k = 'sk-' + raw.replace(/^sk-/, '');
  const err = $('#key-err');
  err.hidden = true;
  const btn = $('#key-submit');
  btn.disabled = true;
  btn.textContent = 'Checking…';
  try {
    await connect(k);
    key = k;
    store.set(LS.key, k);
    $('#key-in').value = '';
    $('#key-in').type = 'password';
    $('#key-toggle').textContent = 'Show';
    $('#key-toggle').setAttribute('aria-pressed', 'false');
    $('#key-dlg').close();
    drawWallet();
    drawModel();
    if (!chat?.messages.length) drawThread();
    showToast(`Key loaded — ready for all ${models.length || ''} models.`.replace('  ', ' '), '', null, 3200);
    input.focus();
  } catch (x) {
    err.textContent = x.message;
    err.hidden = false;
  } finally {
    btn.disabled = false;
    btn.textContent = 'Use it';
  }
};
$('#key-copy').onclick = (e) => {
  if (!key) return;
  void copyWithFeedback(key, e.currentTarget, { copied: 'Copied ✓', failed: 'Select below' });
};
$('#key-hint').onclick = () => { if (key) $('#key-copy').click(); };
$('#forget-copy').onclick = (e) => {
  if (!key) return;
  void copyWithFeedback(key, e.currentTarget, { copied: 'Copied ✓', failed: 'Select below' });
};
$('#key-forget').onclick = () => {
  $('#forget-hint').textContent = 'sk-…' + key.slice(-4);
  $('#forget-confirm').hidden = !$('#forget-confirm').hidden;
  if ($('#forget-confirm').hidden) clearKeyCopyFallback($('#forget-copy'));
  else $('#forget-cancel').focus();
};
$('#forget-cancel').onclick = () => {
  $('#forget-confirm').hidden = true;
  clearKeyCopyFallback($('#forget-copy'));
};
$('#forget-exec').onclick = () => {
  if (busy) busy.abort();
  key = '';
  account = null;
  shopMounted = false; // the top-up dialog was for that key
  store.del(LS.key);
  $('#forget-confirm').hidden = true;
  drawWallet();
  pickDefault();
  if (!chat?.messages.length) drawThread();
  showToast('Key removed from this browser. Your chats are still here.', '', null, 4000);
};
function openKey() {
  closeSide();
  $('#key-err').hidden = true;
  $('#key-in').type = 'password';
  $('#key-toggle').textContent = 'Show';
  $('#key-toggle').setAttribute('aria-pressed', 'false');
  $('#key-dlg').showModal();
  $('#key-in').focus();
}
for (const dlg of [$('#key-dlg'), $('#topup')]) {
  dlg.addEventListener('click', (e) => {
    if (e.target !== dlg) return;
    const rect = dlg.getBoundingClientRect();
    const outside = e.clientX < rect.left || e.clientX > rect.right || e.clientY < rect.top || e.clientY > rect.bottom;
    if (outside) dlg.close();
  });
}
document.addEventListener('click', (e) => { if (e.target.closest('.key-open')) openKey(); });
$('#bal-refresh').onclick = async () => {
  const b = $('#bal-refresh');
  b.disabled = true;
  try {
    const ok = await refreshBalance();
    showToast(ok ? 'Balance refreshed.' : 'Could not refresh balance.', '', null, ok ? 1800 : 3000);
  } finally {
    b.disabled = false;
  }
};

let shopMounted = false;
function openTopup() {
  if (!shopMounted) {
    mountShop({ select: $('#topup-currency'), buttons: $('#topup-amounts'), message: $('#topup-msg'), key, ref: 'chat' });
    shopMounted = true;
  }
  $('#topup').showModal();
}
$('#topup-open').onclick = openTopup;

function closeSide() { $('#side').classList.remove('open'); $('#scrim').hidden = true; }
$('#side-open').onclick = () => { $('#side').classList.add('open'); $('#scrim').hidden = false; };
$('#side-close').onclick = closeSide;
$('#scrim').onclick = closeSide;
$('#new-chat').onclick = () => { newChat(); closeSide(); };

// back from paying a top-up (or from another tab): fresh balance
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') void refreshBalance(); });
window.addEventListener('pageshow', (e) => { if (e.persisted) void refreshBalance(); });
// back/forward or a pasted #id: open that chat
window.addEventListener('hashchange', () => {
  const id = location.hash.slice(1);
  if (id !== (chat?.id ?? '')) (id ? openChat(id) : newChat());
});
// another tab changed the chats or the key
window.addEventListener('storage', (e) => {
  if (e.key === LS.chats && !busy) {
    chats = store.get(LS.chats, []);
    chat = chat && chats.find((c) => c.id === chat.id) || null;
    drawChats();
    drawThread();
  }
});

// ------------------------------------------------------------------ start
// funnel: this is the front page now. Same ?ref= memory and one beacon per load as the buy page had, so the
// channel that brought a visitor still gets the key they buy later (the buy page reads s4t-ref).
(() => {
  let ref = new URLSearchParams(location.search).get('ref') || '';
  let first = true;
  try {
    ref ||= localStorage.getItem('s4t-ref') || '';
    if (ref) localStorage.setItem('s4t-ref', ref);
    first = !localStorage.getItem('s4t-seen');
    localStorage.setItem('s4t-seen', '1');
  } catch { /* storage blocked */ }
  fetch('/api/hit', { method: 'POST', body: JSON.stringify({ ref, first }), keepalive: true }).catch(() => {});
})();

(async () => {
  drawThread();
  drawWallet();
  await Promise.all([loadModels(), key ? connect(key).catch(() => { account = { offline: true }; }) : null]);
  drawWallet();
  const id = location.hash.slice(1);
  if (id && chats.some((c) => c.id === id)) openChat(id);
  else { drawChats(); drawThread(); }
  input.focus();
})();
