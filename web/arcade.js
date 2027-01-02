// Interactive Pixel "Sats-to-Tokens" Vending Showcase, 20s Arcade Mini-Game,
// Vendor Plaque & /api/compare Price-Savings Sync, and Real-Time Presence Floor.
// Pure native Canvas 2D + DOM, zero external CDN dependencies.

const $ = (sel) => document.querySelector(sel);

const PRESENCE_POLL_MS = 15_000;
const ARCADE_DURATION_S = 20;

export const VENDORS = [
  {
    id: 'claude',
    station: 0,
    name: 'Anthropic',
    short: 'CLAUDE',
    badge: 'Claude',
    color: '#d97757',
    light: '#f3a68c',
    dark: '#8f3f25',
    matchModel: (id, vendor) => /claude|anthropic/i.test(`${id} ${vendor}`),
    preferred: ['claude-opus-5-5', 'claude-sonnet-5-5', 'claude-fable-5-2', 'claude-opus-5', 'claude-opus-4-8'],
    fallbackModel: 'claude-opus-5-5',
    fallbackName: 'Claude Opus 5.5',
    fallbackUsd: [4, 20],
  },
  {
    id: 'openai',
    station: 1,
    name: 'OpenAI',
    short: 'OPENAI',
    badge: 'GPT',
    color: '#10a37f',
    light: '#5eead4',
    dark: '#065f46',
    matchModel: (id, vendor) => /openai|^gpt-|^o[134]-|codex/i.test(`${id} ${vendor}`),
    preferred: ['gpt-6.1-sol', 'gpt-6-astra', 'gpt-6.3-astra', 'gpt-6-sol'],
    fallbackModel: 'gpt-6.1-sol',
    fallbackName: 'GPT-6.1 Sol',
    fallbackUsd: [2, 10],
  },
  {
    id: 'gemini',
    station: 2,
    name: 'Google',
    short: 'GEMINI',
    badge: 'Gemini',
    color: '#4285f4',
    light: '#93c5fd',
    dark: '#1d4ed8',
    matchModel: (id, vendor) => /gemini|google/i.test(`${id} ${vendor}`),
    preferred: ['gemini-4-carbon', 'gemini-3.1-pro', 'gemini-2.5-pro', 'gemini-2.5-flash'],
    fallbackModel: 'gemini-4-carbon',
    fallbackName: 'Gemini Pro',
    fallbackUsd: [1.25, 10],
  },
  {
    id: 'deepseek',
    station: 3,
    name: 'DeepSeek',
    short: 'DEEPSEEK',
    badge: 'DeepSeek',
    color: '#4d6bfe',
    light: '#93b4ff',
    dark: '#2238a8',
    matchModel: (id, vendor) => /deepseek/i.test(`${id} ${vendor}`),
    preferred: ['deepseek-flash', 'deepseek-v4-pro', 'deepseek-v4.1-flash-1214', 'deepseek-chat'],
    fallbackModel: 'deepseek-flash',
    fallbackName: 'DeepSeek Flash',
    fallbackUsd: [0.28, 0.42],
  },
];

export function vendorIndexFor(modelId = '', vendorName = '') {
  for (let i = 0; i < VENDORS.length; i++) {
    if (VENDORS[i].matchModel(modelId, vendorName)) return i;
  }
  return 0;
}

// ---------------------------------------------------------------------------
// Crisp Pixel-Art Sprite Bitmaps (rendered at integer coordinates)
// ---------------------------------------------------------------------------
const SPRITE_BOLT = [
  '....OO...',
  '...OYYO..',
  '..OYYYO..',
  '.OYYYYOO.',
  'OYYYYYYYO',
  'OOOOYYYO.',
  '...OYYO..',
  '..OYYYO..',
  '.OYYYO...',
  '.OYYO....',
  '..OO.....',
];

const SPRITE_NUT = [
  '..CCCCC..',
  '.CDDDDDC.',
  'ODDDDDDDO',
  'OOBBBBBBO',
  'OBBHBBBBO',
  'OBBBBBBO.',
  '.OBBBBO..',
  '..OOOO...',
];

const SPRITE_AVATAR_A = [
  '..OOOOOO..',
  '.OHHHHHHO.',
  'OHVVVVVVHO',
  'OHVGGGGVHO',
  '.OHHHHHHO.',
  '.OBBBBBBO.',
  'OBBCCCCBBO',
  'O.BBBBBB.O',
  '..OBBBBO..',
  '..OO..OO..',
  '.OO....OO.',
];

const SPRITE_AVATAR_B = [
  '..OOOOOO..',
  '.OHHHHHHO.',
  'OHVVVVVVHO',
  'OHVGGGGVHO',
  '.OHHHHHHO.',
  '.OBBBBBBO.',
  'OBBCCCCBBO',
  'O.BBBBBB.O',
  '..OBBBBO..',
  '...OO.OO..',
  '..OO...OO.',
];

const SPRITE_STAR = [
  '...O...',
  '..OYO..',
  'OOYYYO.',
  'OYYYYYO',
  '.OYYYO.',
  '..OYO..',
  '...O...',
];

const PEER_PALETTES = [
  { H: '#0ea5e9', V: '#0f172a', G: '#7dd3fc', B: '#0369a1', C: '#38bdf8' },
  { H: '#10b981', V: '#0f172a', G: '#6ee7b7', B: '#047857', C: '#34d399' },
  { H: '#8b5cf6', V: '#0f172a', G: '#ddd6fe', B: '#5b21b6', C: '#a78bfa' },
  { H: '#ec4899', V: '#0f172a', G: '#fbcfe8', B: '#9d174d', C: '#f472b6' },
];

const YOU_PALETTE = {
  H: '#f7931a',
  V: '#17181c',
  G: '#fef08a',
  B: '#c2410c',
  C: '#fbbf24',
};

function drawSprite(ctx, x, y, s, rows, map) {
  const rx = Math.round(x);
  const ry = Math.round(y);
  for (let r = 0; r < rows.length; r++) {
    const line = rows[r];
    for (let c = 0; c < line.length; c++) {
      const ch = line[c];
      if (ch === '.') continue;
      const col = map[ch];
      if (!col) continue;
      ctx.fillStyle = col;
      ctx.fillRect(rx + c * s, ry + r * s, s, s);
    }
  }
}

function fmtUsd(x) {
  if (!Number.isFinite(x)) return '—';
  return '$' + Number(x.toFixed(x < 1 ? 3 : 2));
}

function fmtSats(n) {
  if (!Number.isFinite(n) || n <= 0) return '';
  return Math.round(n).toLocaleString('en') + ' sat';
}

function createSessionId() {
  try {
    const existing = sessionStorage.getItem('s4t-presence-id');
    if (existing && /^[a-zA-Z0-9_-]{8,40}$/.test(existing)) return existing;
    const bytes = new Uint8Array(10);
    crypto.getRandomValues(bytes);
    const id = 's4t_' + [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('');
    sessionStorage.setItem('s4t-presence-id', id);
    return id;
  } catch {
    return 's4t_' + Math.random().toString(36).slice(2, 14).padEnd(10, '0');
  }
}

export function mountArcade({ onSelectModel } = {}) {
  const canvas = $('#s4t-canvas');
  const stage = $('#s4t-stage');
  if (!canvas || !stage) {
    return {
      setModels() {},
      setCompare() {},
      highlightCompareRow() {},
    };
  }
  const ctx = canvas.getContext('2d');
  const darkMql = window.matchMedia('(prefers-color-scheme: dark)');
  const reducedMql = window.matchMedia('(prefers-reduced-motion: reduce)');

  // -------------------------------------------------------------------------
  // Shared State (live data, active vendor, presence, particles, arcade)
  // -------------------------------------------------------------------------
  const dataState = {
    models: [],
    shop: null,
    compare: null,
    satsPerAccountUnit: null, // sats per 1 accountFiat (e.g. 1 EUR)
    satsPerUsd: null, // sats per $1 USD
    usdPerAccountUnit: null,
  };

  let activeVendor = 0; // 0=Claude, 1=OpenAI, 2=Gemini, 3=DeepSeek
  let activeCompareRow = null;
  let zapCount = 0;
  let zapCoinType = 0; // alternates Lightning bolt & Cashu nut
  let machinePulse = 0;
  let chuteOpen = 0;
  let hoveredBooth = -1;

  const MIN_VISIBLE_PRESENCE = 3;
  const myId = createSessionId();
  let presenceCount = 0;
  let myStation = 0;
  let peerStates = new Map(); // key -> { key, avatar, station, x, targetX, phase, label }
  let selfActor = { x: 0.25, targetX: 0.25, phase: 0, bounce: 0 };
  let presenceTimer = null;

  // Visual effects
  const particles = [];
  const conduits = [];
  const arcs = [];
  const popups = [];
  const dispensedKeys = [];

  // Arcade mini-game state
  const game = {
    playing: false,
    timeLeft: ARCADE_DURATION_S,
    score: 0,
    combo: 0,
    maxCombo: 0,
    tokensM: 0, // millions of tokens caught
    caughtByVendor: [0, 0, 0, 0],
    caughtItems: 0,
    dodgedOrHit: 0,
    shieldS: 0,
    shake: 0,
    playerX: 0.5, // normalized 0.08..0.92
    targetPlayerX: null,
    keys: { left: false, right: false },
    items: [],
    spawnAcc: 0,
    bestScore: 0,
  };
  try {
    game.bestScore = Number(localStorage.getItem('s4t-arcade-best') || 0) || 0;
  } catch {}

  let width = 800;
  let height = 280;
  let dpr = Math.min(window.devicePixelRatio || 1, 2);
  let lastTs = 0;
  let elapsed = 0;
  let rafId = 0;
  let needsStaticDraw = true;

  // -------------------------------------------------------------------------
  // Layout geometry helpers (normalized -> canvas px)
  // -------------------------------------------------------------------------
  function layout() {
    const compact = width < 560;
    const floorY = Math.round(height * 0.67);
    const boothW = Math.round(Math.max(54, Math.min(104, width * (compact ? 0.165 : 0.135))));
    const boothH = Math.round(Math.max(58, Math.min(78, height * 0.27)));
    const machineW = Math.round(Math.max(66, Math.min(112, width * (compact ? 0.19 : 0.145))));
    const machineH = Math.round(Math.max(82, Math.min(116, height * 0.41)));
    // Positions: 2 booths left of machine, 2 booths right
    const xs = compact ? [0.105, 0.295, 0.705, 0.895] : [0.13, 0.30, 0.70, 0.87];
    const booths = VENDORS.map((v, i) => ({
      index: i,
      vendor: v,
      cx: Math.round(width * xs[i]),
      x: Math.round(width * xs[i] - boothW / 2),
      y: floorY - boothH,
      w: boothW,
      h: boothH,
      normX: xs[i],
    }));
    const machine = {
      cx: Math.round(width * 0.5),
      x: Math.round(width * 0.5 - machineW / 2),
      y: floorY - machineH,
      w: machineW,
      h: machineH,
    };
    return { compact, floorY, booths, machine };
  }

  function resize() {
    const rect = stage.getBoundingClientRect();
    if (!rect.width) return;
    width = Math.max(280, Math.round(rect.width));
    height = Math.round(rect.height || (width < 560 ? 248 : 280));
    dpr = Math.min(window.devicePixelRatio || 1, 2);
    canvas.width = Math.round(width * dpr);
    canvas.height = Math.round(height * dpr);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.imageSmoothingEnabled = false;
    needsStaticDraw = true;
    drawFrame(0);
  }

  // -------------------------------------------------------------------------
  // Pricing & Vendor Metrics Computation (grounded in live /api/models, /api/shop, /api/compare)
  // -------------------------------------------------------------------------
  function recomputeRates() {
    const shop = dataState.shop;
    const cmp = dataState.compare;
    if (shop?.sats && shop.accountRate > 0) {
      const sampleAmt = shop.amounts?.[0] ?? Object.keys(shop.sats)[0];
      const satVal = sampleAmt ? Number(shop.sats[sampleAmt]) : 0;
      const acctUnits = Number(sampleAmt) * Number(shop.accountRate);
      if (satVal > 0 && acctUnits > 0) {
        dataState.satsPerAccountUnit = satVal / acctUnits;
      }
    }
    if (cmp?.usdPerFiat > 0) {
      dataState.usdPerAccountUnit = cmp.usdPerFiat;
    } else if (shop?.fiat === 'usd' && shop.accountRate > 0) {
      dataState.usdPerAccountUnit = 1 / shop.accountRate;
    } else if (shop?.accountFiat === 'usd') {
      dataState.usdPerAccountUnit = 1;
    }
    if (dataState.satsPerAccountUnit && dataState.usdPerAccountUnit) {
      dataState.satsPerUsd = dataState.satsPerAccountUnit / dataState.usdPerAccountUnit;
    } else if (shop?.fiat === 'usd' && shop?.sats) {
      const sampleAmt = shop.amounts?.[0] ?? Object.keys(shop.sats)[0];
      const satVal = sampleAmt ? Number(shop.sats[sampleAmt]) : 0;
      if (satVal > 0 && Number(sampleAmt) > 0) {
        dataState.satsPerUsd = satVal / Number(sampleAmt);
      }
    }
  }

  function vendorSnapshot(vendorIdx) {
    const v = VENDORS[vendorIdx];
    const cmpRows = dataState.compare?.rows ?? [];
    const cmpMatch =
      (activeCompareRow && vendorIndexFor(activeCompareRow.model, activeCompareRow.name) === vendorIdx
        ? activeCompareRow
        : null) || cmpRows.find((r) => v.matchModel(r.model, r.name));

    const matchingModels = dataState.models.filter(
      (m) => m.perCall === undefined && v.matchModel(m.model, m.vendor),
    );
    let modelObj = null;
    if (cmpMatch) {
      modelObj = matchingModels.find((m) => m.model === cmpMatch.model) || null;
    }
    if (!modelObj) {
      for (const pref of v.preferred) {
        const hit = matchingModels.find((m) => m.model === pref);
        if (hit) { modelObj = hit; break; }
      }
    }
    if (!modelObj) modelObj = matchingModels[0] || null;

    const modelId = cmpMatch?.model ?? modelObj?.model ?? v.fallbackModel;
    const displayName = cmpMatch?.name ?? modelObj?.model ?? v.fallbackName;
    const usdRate = dataState.usdPerAccountUnit;

    let inUsd = cmpMatch?.ours?.[0];
    let outUsd = cmpMatch?.ours?.[1];
    if (inUsd === undefined && modelObj && usdRate) {
      inUsd = modelObj.input * usdRate;
      outUsd = modelObj.output * usdRate;
    }

    let inSats = null;
    let outSats = null;
    if (modelObj && dataState.satsPerAccountUnit) {
      inSats = modelObj.input * dataState.satsPerAccountUnit;
      outSats = modelObj.output * dataState.satsPerAccountUnit;
    } else if (outUsd !== undefined && dataState.satsPerUsd) {
      inSats = inUsd * dataState.satsPerUsd;
      outSats = outUsd * dataState.satsPerUsd;
    }

    const ppqOff = cmpMatch && cmpMatch.ppq[1] > 0
      ? Math.floor((1 - cmpMatch.ours[1] / cmpMatch.ppq[1]) * 100)
      : null;

    return {
      vendor: v,
      modelId,
      displayName,
      modelObj,
      cmpRow: cmpMatch,
      inUsd,
      outUsd,
      inSats,
      outSats,
      offList: cmpMatch?.off ?? null,
      offPpq: ppqOff,
      count: matchingModels.length,
    };
  }

  function renderPlaquesAndBreakdown() {
    recomputeRates();

    for (let i = 0; i < VENDORS.length; i++) {
      const snap = vendorSnapshot(i);
      const btn = document.querySelector(`.s4t-plaque[data-station="${i}"]`);
      if (!btn) continue;
      const isOn = i === activeVendor;
      btn.classList.toggle('is-active', isOn);
      btn.setAttribute('aria-pressed', String(isOn));

      const modelEl = btn.querySelector('.s4t-plaque-model');
      const priceEl = btn.querySelector('.s4t-plaque-price');
      const satsEl = btn.querySelector('.s4t-plaque-sats');
      const badgeEl = btn.querySelector('.s4t-plaque-badge');

      if (modelEl) modelEl.textContent = snap.displayName;
      if (priceEl) {
        if (snap.outUsd !== undefined) {
          priceEl.textContent = `${fmtUsd(snap.outUsd)} / 1M out`;
        } else if (snap.modelObj) {
          const fiatSym = (dataState.shop?.accountFiat || 'eur').toUpperCase();
          priceEl.textContent = `${Number(snap.modelObj.output.toFixed(snap.modelObj.output < 1 ? 3 : 2))} ${fiatSym} / 1M`;
        } else {
          priceEl.textContent = 'Pay per token';
        }
      }
      if (satsEl) {
        satsEl.textContent = snap.outSats ? `≈ ${fmtSats(snap.outSats)}` : 'No KYC';
      }
      if (badgeEl) {
        if (snap.offList !== null && snap.offList > 0) {
          badgeEl.textContent = `−${snap.offList}% list`;
          badgeEl.classList.add('is-save');
        } else if (snap.count > 0) {
          badgeEl.textContent = `${snap.count} ${snap.count === 1 ? 'model' : 'models'}`;
          badgeEl.classList.remove('is-save');
        } else {
          badgeEl.textContent = 'Live API';
          badgeEl.classList.remove('is-save');
        }
      }
    }

    // Update breakdown bar
    const active = vendorSnapshot(activeVendor);
    const bdVendor = $('#s4t-bd-vendor');
    const bdModel = $('#s4t-bd-model');
    const bdRates = $('#s4t-bd-rates');
    const bdSavings = $('#s4t-bd-savings');
    const pickBtn = $('#s4t-pick-active');

    if (bdVendor) {
      bdVendor.textContent = active.vendor.name;
      bdVendor.style.setProperty('--v-col', active.vendor.color);
    }
    if (bdModel) bdModel.textContent = active.modelId;
    if (bdRates) {
      const parts = [];
      if (active.inUsd !== undefined && active.outUsd !== undefined) {
        const inSatTxt = active.inSats ? ` (≈ ${fmtSats(active.inSats)})` : '';
        const outSatTxt = active.outSats ? ` (≈ ${fmtSats(active.outSats)})` : '';
        parts.push(`In ${fmtUsd(active.inUsd)}${inSatTxt} · Out ${fmtUsd(active.outUsd)}${outSatTxt} per 1M`);
      } else if (active.modelObj) {
        const u = (dataState.shop?.accountFiat || 'eur').toUpperCase();
        parts.push(`In ${active.modelObj.input.toFixed(2)} ${u} · Out ${active.modelObj.output.toFixed(2)} ${u} per 1M`);
      } else {
        parts.push('Live per-token pricing — no monthly subscription.');
      }
      bdRates.textContent = parts.join(' ');
    }
    if (bdSavings) {
      if (active.cmpRow) {
        const ppqPart = active.offPpq !== null && active.offPpq > 0 ? ` · −${active.offPpq}% vs ppq.ai` : '';
        bdSavings.textContent = `List ${fmtUsd(active.cmpRow.list[1])} → ppq.ai ${fmtUsd(active.cmpRow.ppq[1])} → Ours ${fmtUsd(active.cmpRow.ours[1])} (−${active.offList}% vs list${ppqPart})`;
        bdSavings.hidden = false;
      } else {
        bdSavings.textContent = 'One capped Bitcoin key unlocks Anthropic, OpenAI, Google, and DeepSeek.';
        bdSavings.hidden = false;
      }
    }
    if (pickBtn) {
      pickBtn.dataset.model = active.modelId;
    }

    // Update hero price tag #tag + sats readout if a compare row matches
    updateHeroPriceTag(active.cmpRow || activeCompareRow || dataState.compare?.rows?.[0] || null);

    // Sync highlight class on #compare table rows
    for (const tr of document.querySelectorAll('#compare tbody tr')) {
      const rowModel = tr.dataset.model || '';
      const rowVendor = vendorIndexFor(rowModel, tr.dataset.name || '');
      const exact = activeCompareRow && activeCompareRow.model === rowModel;
      tr.classList.toggle('is-synced', exact || (!activeCompareRow && rowVendor === activeVendor));
    }

    needsStaticDraw = true;
  }

  function updateHeroPriceTag(row) {
    if (!row) return;
    const tagModel = $('#tag-model');
    const tagList = $('#tag-list');
    const tagOurs = $('#tag-ours');
    const tagMaker = $('#tag-maker');
    const tagSats = $('#tag-sats');
    if (tagModel) tagModel.textContent = row.name;
    if (tagList) tagList.textContent = '$' + row.list[1].toFixed(2);
    if (tagOurs) tagOurs.textContent = '$' + row.ours[1].toFixed(2);
    if (tagMaker) {
      const vIdx = vendorIndexFor(row.model, row.name);
      tagMaker.textContent = `${VENDORS[vIdx].name} list`;
    }
    if (tagSats) {
      const bits = [];
      if (dataState.satsPerUsd) {
        bits.push(`≈ ${fmtSats(row.ours[1] * dataState.satsPerUsd)} / 1M out`);
      }
      const ppqOff = row.ppq[1] > 0 ? Math.floor((1 - row.ours[1] / row.ppq[1]) * 100) : 0;
      if (ppqOff > 0) bits.push(`${ppqOff}% below ppq.ai`);
      tagSats.textContent = bits.join(' · ');
      tagSats.hidden = bits.length === 0;
    }
  }

  function selectVendor(idx, { source = 'click', compareRow = null, zap = false } = {}) {
    const clamped = Math.max(0, Math.min(VENDORS.length - 1, idx));
    const changedVendor = clamped !== activeVendor || compareRow !== activeCompareRow;
    activeVendor = clamped;
    activeCompareRow = compareRow;
    myStation = clamped;

    const { booths } = layout();
    if (booths[clamped]) {
      selfActor.targetX = booths[clamped].normX;
      if (source === 'click') selfActor.bounce = 1;
    }
    if (changedVendor || zap) {
      spawnConduitPulse(clamped, 3);
      if (zap || source === 'click') {
        spawnLightningArc(clamped);
      }
    }
    renderPlaquesAndBreakdown();
    if (source === 'click') {
      void sendPresence(false);
    }
    if (reducedMql.matches && !game.playing) drawFrame(0);
  }

  // -------------------------------------------------------------------------
  // Real-Time Anonymized Presence Heartbeat (/api/presence)
  // -------------------------------------------------------------------------
  function renderPresenceBadge() {
    const show = presenceCount >= MIN_VISIBLE_PRESENCE;
    const count = show ? presenceCount : 0;
    const word = count === 1 ? 'builder browsing' : 'builders browsing';
    const pill = $('#s4t-presence-pill');
    const heroWrap = $('#hero-presence-wrap');
    if (pill) pill.hidden = !show;
    if (heroWrap) heroWrap.hidden = !show;
    const elCount = $('#s4t-presence-count');
    const elWord = $('#s4t-presence-word');
    const heroN = $('#hero-presence-n');
    const heroW = $('#hero-presence-w');
    if (elCount) elCount.textContent = show ? String(count) : '';
    if (elWord) elWord.textContent = word;
    if (heroN) heroN.textContent = show ? String(count) : '';
    if (heroW) heroW.textContent = word;
  }

  function applyPresenceSnapshot(snap) {
    if (!snap || typeof snap.onlineCount !== 'number') return;
    presenceCount = snap.onlineCount;
    renderPresenceBadge();

    const { booths } = layout();
    const seen = new Set();
    const stationCounts = [0, 0, 0, 0, 0]; // idx 0..3 for stations, 4 for lobby
    const visitors = Array.isArray(snap.visitors) ? snap.visitors : [];

    for (const v of visitors) {
      if (v.self) continue;
      seen.add(v.key);
      const st = typeof v.station === 'number' && v.station >= 0 && v.station <= 3 ? v.station : -1;
      const bucket = st >= 0 ? st : 4;
      const slot = stationCounts[bucket]++;
      const spread = (slot % 2 === 0 ? 1 : -1) * (0.028 + Math.floor(slot / 2) * 0.022);
      const baseNorm = st >= 0 && booths[st] ? booths[st].normX : 0.5;
      const targetX = Math.max(0.06, Math.min(0.94, baseNorm + spread));

      const prev = peerStates.get(v.key);
      if (prev) {
        prev.station = st;
        prev.targetX = targetX;
        prev.label = v.label || '';
      } else {
        peerStates.set(v.key, {
          key: v.key,
          avatar: v.avatar ?? 0,
          station: st,
          x: Math.random() < 0.5 ? 0.04 : 0.96,
          targetX,
          phase: Math.random() * Math.PI * 2,
          label: v.label || '',
        });
      }
    }
    for (const key of [...peerStates.keys()]) {
      if (!seen.has(key)) peerStates.delete(key);
    }
    needsStaticDraw = true;
    if (reducedMql.matches && !game.playing) drawFrame(0);
  }

  async function sendPresence(leaving = false) {
    const payload = JSON.stringify({ id: myId, station: myStation, leaving });
    if (leaving) {
      try {
        if (navigator.sendBeacon) {
          navigator.sendBeacon('/api/presence', new Blob([payload], { type: 'application/json' }));
          return;
        }
      } catch {}
    }
    try {
      const r = await fetch('/api/presence', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: payload,
        keepalive: leaving,
      });
      if (!r.ok) return;
      const data = await r.json();
      if (!leaving && data?.ok) applyPresenceSnapshot(data);
    } catch {
      // Keep local YOU count without inventing peers
      renderPresenceBadge();
    }
  }

  function startPresenceLoop() {
    renderPresenceBadge();
    void sendPresence(false);
    presenceTimer = setInterval(() => {
      if (document.visibilityState === 'visible') {
        void sendPresence(false);
      }
    }, PRESENCE_POLL_MS);

    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') {
        void sendPresence(false);
      }
    });
    window.addEventListener('pagehide', () => {
      void sendPresence(true);
    });
  }

  // -------------------------------------------------------------------------
  // Idle FX: Zap Lightning / Insert Cashu Nut -> Mint Tokens
  // -------------------------------------------------------------------------
  function spawnParticles(x, y, color, count = 12, speed = 95) {
    if (reducedMql.matches && !game.playing) return;
    for (let i = 0; i < count; i++) {
      const a = Math.random() * Math.PI * 2;
      const sp = speed * (0.35 + Math.random() * 0.8);
      particles.push({
        x,
        y,
        vx: Math.cos(a) * sp,
        vy: Math.sin(a) * sp - 35,
        size: Math.random() < 0.5 ? 3 : 4,
        color,
        life: 0.45 + Math.random() * 0.35,
        maxLife: 0.8,
      });
    }
  }

  function spawnPopup(x, y, text, color = '#f7931a') {
    popups.push({ x, y, text, color, life: 1.25, maxLife: 1.25 });
  }

  function spawnConduitPulse(stationIdx, count = 2) {
    const v = VENDORS[stationIdx];
    for (let i = 0; i < count; i++) {
      conduits.push({
        station: stationIdx,
        t: -i * 0.22,
        speed: 1.45 + Math.random() * 0.35,
        color: v.color,
      });
    }
  }

  function spawnLightningArc(stationIdx) {
    arcs.push({ station: stationIdx, life: 0.38, maxLife: 0.38 });
  }

  function triggerZap(stationIdx = activeVendor) {
    if (game.playing) return;
    zapCount++;
    const useCashu = zapCoinType++ % 2 === 1;
    machinePulse = 1;
    chuteOpen = 1;
    selfActor.bounce = 1;

    const { machine, booths, floorY } = layout();
    const targetBooth = booths[stationIdx] || booths[0];
    const snap = vendorSnapshot(stationIdx);

    // Drop bolt or Cashu nut into top of machine + dispense glowing key
    dispensedKeys.push({
      x: machine.cx,
      y: machine.y - 26,
      vy: 140,
      kind: useCashu ? 'nut' : 'bolt',
      phase: 'in',
      life: 0.5,
      color: useCashu ? '#eab308' : '#f7931a',
    });
    dispensedKeys.push({
      x: machine.cx,
      y: machine.y + machine.h - 14,
      vx: (targetBooth.cx - machine.cx) * 0.42,
      vy: -78,
      kind: 'key',
      phase: 'out',
      life: 1.15,
      color: targetBooth.vendor.color,
    });

    spawnParticles(machine.cx, machine.y + 18, '#f7931a', 14, 115);
    spawnParticles(targetBooth.cx, targetBooth.y + 18, targetBooth.vendor.color, 12, 95);
    spawnLightningArc(stationIdx);
    spawnConduitPulse(stationIdx, 4);

    // Compute how many tokens 1,000 sats buys on this vendor!
    let tokenText = '+250K TOKENS';
    if (snap.outSats && snap.outSats > 0) {
      const mOut = 1000 / snap.outSats;
      tokenText = mOut >= 1
        ? `+${mOut.toFixed(1)}M ${snap.vendor.short}`
        : `+${Math.max(10, Math.round(mOut * 1000))}K ${snap.vendor.short}`;
    }
    const via = useCashu ? 'CASHU NUT' : '1,000 SATS ⚡';
    spawnPopup(machine.cx, Math.max(20, machine.y - 34), `${via} → ${tokenText}`, '#fbbf24');
    spawnPopup(targetBooth.cx, Math.max(20, floorY - targetBooth.h - 22), '0 KYC · INSTANT', targetBooth.vendor.light);

    if (reducedMql.matches) drawFrame(0);
  }

  // -------------------------------------------------------------------------
  // 20-Second "Zap Sats -> Mint Tokens" Arcade Mini-Game
  // -------------------------------------------------------------------------
  function startArcade() {
    game.playing = true;
    game.timeLeft = ARCADE_DURATION_S;
    game.score = 0;
    game.combo = 0;
    game.maxCombo = 0;
    game.tokensM = 0;
    game.caughtByVendor = [0, 0, 0, 0];
    game.caughtItems = 0;
    game.dodgedOrHit = 0;
    game.shieldS = 0;
    game.shake = 0;
    game.playerX = 0.5;
    game.targetPlayerX = null;
    game.items = [];
    game.spawnAcc = 0;
    particles.length = 0;
    popups.length = 0;

    stage.classList.add('is-playing');
    const hud = $('#s4t-hud');
    const hint = $('#s4t-controls-hint');
    const receipt = $('#s4t-receipt');
    const playBtn = $('#s4t-play-btn');
    const zapBtn = $('#s4t-zap-btn');
    if (hud) hud.hidden = false;
    if (hint) hint.hidden = false;
    if (receipt) receipt.hidden = true;
    if (playBtn) playBtn.textContent = '■ Exit Arcade';
    if (zapBtn) zapBtn.disabled = true;

    updateHud();
    stage.scrollIntoView({ behavior: reducedMql.matches ? 'auto' : 'smooth', block: 'nearest' });
    canvas.focus?.();
    ensureLoop();
  }

  function stopArcade({ showReceipt = false } = {}) {
    game.playing = false;
    stage.classList.remove('is-playing');
    const hud = $('#s4t-hud');
    const hint = $('#s4t-controls-hint');
    const playBtn = $('#s4t-play-btn');
    const zapBtn = $('#s4t-zap-btn');
    if (hud) hud.hidden = true;
    if (hint) hint.hidden = true;
    if (playBtn) playBtn.textContent = '▶ Play 20s Arcade';
    if (zapBtn) zapBtn.disabled = false;

    if (showReceipt) {
      if (game.score > game.bestScore) {
        game.bestScore = game.score;
        try { localStorage.setItem('s4t-arcade-best', String(game.bestScore)); } catch {}
      }
      renderReceipt();
    }
    needsStaticDraw = true;
    if (reducedMql.matches) drawFrame(0);
  }

  function updateHud() {
    const tEl = $('#hud-time');
    const sEl = $('#hud-score');
    const cEl = $('#hud-combo');
    const mEl = $('#hud-tokens');
    const wEl = $('#hud-wave');
    const shEl = $('#hud-shield');

    const elapsedRun = ARCADE_DURATION_S - game.timeLeft;
    const wave = elapsedRun < 6.5 ? 1 : elapsedRun < 13.5 ? 2 : 3;
    if (wEl) {
      wEl.textContent = wave === 1 ? 'W1 MEMPOOL' : wave === 2 ? 'W2 LIGHTNING' : 'W3 PEAK BLOCK';
      wEl.dataset.wave = String(wave);
    }
    if (tEl) tEl.textContent = `${Math.max(0, game.timeLeft).toFixed(1)}s`;
    if (sEl) sEl.textContent = String(Math.round(game.score));
    if (cEl) cEl.textContent = `×${Math.max(1, game.combo)}`;
    if (mEl) mEl.textContent = `${game.tokensM.toFixed(1)}M`;
    if (shEl) {
      shEl.hidden = game.shieldS <= 0;
      if (game.shieldS > 0) shEl.textContent = `⚡ NO-KYC SHIELD ${game.shieldS.toFixed(1)}s`;
    }
  }

  function spawnArcadeItem(wave) {
    const roll = Math.random();
    const x = 0.08 + Math.random() * 0.84;
    const baseSpeed = 105 + wave * 34 + Math.random() * 48;
    const hazardChance = wave === 1 ? 0.24 : wave === 2 ? 0.30 : 0.36;

    const spawnY = 46;
    if (roll < 0.075) {
      game.items.push({ kind: 'shield', label: 'NO-KYC', x, y: spawnY, vy: baseSpeed * 0.95, pts: 80, tokensM: 0.5, color: '#fbbf24' });
      return;
    }
    if (roll < 0.075 + hazardChance) {
      const hazards = [
        { sub: 'kyc', label: 'KYC', pts: -35 },
        { sub: 'sub', label: '$20/MO', pts: -30 },
        { sub: '429', label: '429', pts: -25 },
      ];
      const hz = hazards[Math.floor(Math.random() * hazards.length)];
      game.items.push({ kind: 'hazard', sub: hz.sub, label: hz.label, x, y: spawnY, vy: baseSpeed * 1.08, pts: hz.pts, tokensM: 0, color: '#ef4444' });
      return;
    }
    const goodRoll = Math.random();
    if (goodRoll < 0.26) {
      const nut = Math.random() < 0.45;
      game.items.push({
        kind: nut ? 'nut' : 'bolt',
        label: nut ? 'CASHU' : 'SATS',
        x,
        y: spawnY,
        vy: baseSpeed,
        pts: nut ? 30 : 25,
        tokensM: nut ? 0.25 : 0.20,
        color: nut ? '#eab308' : '#f7931a',
      });
    } else {
      const vIdx = Math.floor(Math.random() * VENDORS.length);
      const v = VENDORS[vIdx];
      const ptsByV = [45, 40, 35, 30];
      const tokByV = [0.40, 0.35, 0.45, 0.60];
      game.items.push({
        kind: 'chip',
        vendorIdx: vIdx,
        label: v.badge.toUpperCase(),
        x,
        y: spawnY,
        vy: baseSpeed * (0.95 + Math.random() * 0.2),
        pts: ptsByV[vIdx],
        tokensM: tokByV[vIdx],
        color: v.color,
      });
    }
  }

  function stepArcade(dt) {
    game.timeLeft -= dt;
    if (game.shieldS > 0) game.shieldS = Math.max(0, game.shieldS - dt);
    if (game.shake > 0) game.shake = Math.max(0, game.shake - dt * 3.5);

    // Move collector smoothly via keyboard or pointer
    const moveSpeed = 1.05;
    if (game.keys.left) {
      game.playerX = Math.max(0.07, game.playerX - moveSpeed * dt);
      game.targetPlayerX = null;
    }
    if (game.keys.right) {
      game.playerX = Math.min(0.93, game.playerX + moveSpeed * dt);
      game.targetPlayerX = null;
    }
    if (game.targetPlayerX !== null) {
      const dx = game.targetPlayerX - game.playerX;
      game.playerX += dx * Math.min(1, dt * 18);
    }

    const elapsedRun = ARCADE_DURATION_S - game.timeLeft;
    const wave = elapsedRun < 6.5 ? 1 : elapsedRun < 13.5 ? 2 : 3;
    const spawnInterval = wave === 1 ? 0.56 : wave === 2 ? 0.44 : 0.35;
    game.spawnAcc += dt;
    while (game.spawnAcc >= spawnInterval) {
      game.spawnAcc -= spawnInterval;
      spawnArcadeItem(wave);
    }

    const catchY = height - 42;
    const px = game.playerX * width;
    const catchHalfW = Math.max(30, Math.min(44, width * 0.055));

    for (let i = game.items.length - 1; i >= 0; i--) {
      const it = game.items[i];
      it.y += it.vy * dt;
      const ix = it.x * width;

      // Collision check with player catcher tray
      if (it.y >= catchY - 14 && it.y <= catchY + 20 && Math.abs(ix - px) <= catchHalfW + 14) {
        game.items.splice(i, 1);
        if (it.kind === 'hazard') {
          if (game.shieldS > 0) {
            game.score += 20;
            spawnParticles(ix, catchY, '#fbbf24', 10, 120);
            spawnPopup(ix, catchY - 16, `ZAPPED ${it.label} +20`, '#fbbf24');
          } else {
            game.score = Math.max(0, game.score + it.pts);
            game.combo = 0;
            game.dodgedOrHit++;
            game.shake = 1;
            spawnParticles(ix, catchY, '#ef4444', 12, 110);
            spawnPopup(ix, catchY - 16, `${it.pts} ${it.label}!`, '#ef4444');
          }
        } else {
          game.combo++;
          if (game.combo > game.maxCombo) game.maxCombo = game.combo;
          const mult = Math.min(3, 1 + Math.floor(game.combo / 5) * 0.5);
          const gained = Math.round(it.pts * mult);
          game.score += gained;
          game.tokensM += it.tokensM;
          game.caughtItems++;
          if (it.kind === 'chip') game.caughtByVendor[it.vendorIdx]++;
          if (it.kind === 'shield') {
            game.shieldS = 3.5;
            spawnPopup(ix, catchY - 22, 'NO-KYC SHIELD 3.5s!', '#fbbf24');
          } else {
            spawnPopup(ix, catchY - 16, `+${gained} ${it.label}`, it.color);
          }
          spawnParticles(ix, catchY, it.color, 10, 105);
        }
        continue;
      }

      if (it.y > height + 24) {
        game.items.splice(i, 1);
      }
    }

    updateHud();
    if (game.timeLeft <= 0) {
      stopArcade({ showReceipt: true });
    }
  }

  function renderReceipt() {
    const box = $('#s4t-receipt');
    if (!box) return;

    const totalM = Math.max(0.4, Number(game.tokensM.toFixed(2)));
    // Use live /api/compare flagship row (or Claude Opus fallback) for crisp, auditable receipt math
    const cmpRows = dataState.compare?.rows ?? [];
    const primaryRow = cmpRows[0] ?? {
      model: 'claude-opus-5-5',
      name: 'Claude Opus 5.5',
      list: [4, 20],
      ppq: [4.22, 21.1],
      ours: [1.63, 8.14],
      off: 59,
    };
    // Blend 70% input + 30% output (typical developer coding mix) across caught tokens
    const blend = (pair) => (pair[0] * 0.7 + pair[1] * 0.3) * totalM;
    const listCost = blend(primaryRow.list);
    const ppqCost = blend(primaryRow.ppq);
    const ourCost = blend(primaryRow.ours);
    const saveListPct = listCost > 0 ? Math.max(1, Math.round((1 - ourCost / listCost) * 100)) : primaryRow.off;
    const savePpqPct = ppqCost > 0 ? Math.max(1, Math.round((1 - ourCost / ppqCost) * 100)) : 60;
    const ourSats = dataState.satsPerUsd ? Math.max(1, Math.round(ourCost * dataState.satsPerUsd)) : null;

    const rank =
      game.score >= 900 ? 'SOVEREIGN MAXI'
      : game.score >= 550 ? 'LIGHTNING WIZARD'
      : game.score >= 280 ? 'ECASH RUNNER'
      : 'MEMPOOL SCOUT';

    // Pick favorite vendor caught to highlight in Step 1 if user clicks "Get a Real Key"
    let topV = activeVendor;
    let bestC = -1;
    for (let i = 0; i < game.caughtByVendor.length; i++) {
      if (game.caughtByVendor[i] > bestC) {
        bestC = game.caughtByVendor[i];
        topV = i;
      }
    }
    const topSnap = vendorSnapshot(topV);

    const set = (id, text) => {
      const node = $(id);
      if (node) node.textContent = text;
    };
    set('#rcpt-rank', rank);
    set('#rcpt-score', `${Math.round(game.score).toLocaleString('en')} pts · max ×${Math.max(1, game.maxCombo)}`);
    set('#rcpt-tokens', `${totalM.toFixed(2)}M tokens`);
    set('#rcpt-mix', `Claude ${game.caughtByVendor[0]} · GPT ${game.caughtByVendor[1]} · Gemini ${game.caughtByVendor[2]} · DeepSeek ${game.caughtByVendor[3]}`);
    set('#rcpt-list', fmtUsd(listCost));
    set('#rcpt-ppq', fmtUsd(ppqCost));
    set('#rcpt-ours', ourSats ? `${fmtUsd(ourCost)} (≈ ${ourSats.toLocaleString('en')} sat)` : fmtUsd(ourCost));
    set('#rcpt-saved', `SAVED ${saveListPct}% vs LIST · ${savePpqPct}% vs PPQ.AI`);
    set('#rcpt-basis', `Simulated at live ${primaryRow.name} mix (70% in / 30% out) · Skip $20–$40/mo locked subscriptions.`);

    const buyBtn = $('#s4t-receipt-buy-btn');
    if (buyBtn) buyBtn.dataset.model = topSnap.modelId;

    box.hidden = false;
  }

  // -------------------------------------------------------------------------
  // Canvas 2D Rendering (Light & Dark Themes, Idle Diorama + Active Arcade)
  // -------------------------------------------------------------------------
  function themeColors() {
    const dark = darkMql.matches;
    if (dark) {
      return {
        dark: true,
        skyTop: '#101219',
        skyBot: '#181c28',
        grid: 'rgba(247, 147, 26, 0.06)',
        star: 'rgba(255, 255, 255, 0.45)',
        floor: '#1f2330',
        floorEdge: '#2e3447',
        floorTile: '#262b3a',
        ink: '#0d0e13',
        text: '#eef0f6',
        muted: '#9ca3b8',
        cabBody: '#242836',
        cabShade: '#191c26',
        cabTrim: '#3b4257',
        screenBg: '#0b0e14',
        boothBg: '#1c202c',
        wireIdle: '#3a4156',
      };
    }
    return {
      dark: false,
      skyTop: '#edf2f7',
      skyBot: '#e2e9f2',
      grid: 'rgba(23, 24, 28, 0.055)',
      star: 'rgba(255, 255, 255, 0.85)',
      floor: '#d5dde8',
      floorEdge: '#b8c3d4',
      floorTile: '#c7d1df',
      ink: '#17181c',
      text: '#17181c',
      muted: '#555b69',
      cabBody: '#242730',
      cabShade: '#17181c',
      cabTrim: '#424858',
      screenBg: '#10131a',
      boothBg: '#ffffff',
      wireIdle: '#9ca8ba',
    };
  }

  function drawSkyAndFloor(th, floorY) {
    // Crisp banded pixel sky
    const bands = 6;
    const bandH = Math.ceil(floorY / bands);
    for (let i = 0; i < bands; i++) {
      ctx.fillStyle = i < 3 ? th.skyTop : th.skyBot;
      ctx.fillRect(0, i * bandH, width, bandH);
    }

    // Subtle pixel blueprint grid
    ctx.fillStyle = th.grid;
    const step = 24;
    for (let gx = 0; gx < width; gx += step) ctx.fillRect(gx, 0, 1, floorY);
    for (let gy = 0; gy < floorY; gy += step) ctx.fillRect(0, gy, width, 1);

    // Atmosphere: twinkling pixel stars in dark mode, drifting pixel clouds in light mode
    if (th.dark) {
      for (let i = 0; i < 22; i++) {
        const sx = Math.round(((i * 97 + 23) % 100) * 0.01 * width);
        const sy = Math.round(((i * 53 + 11) % 52) * 0.01 * floorY + 8);
        const twinkle = Math.sin(elapsed * 2.2 + i * 1.7) > 0.25 ? 2 : 1;
        ctx.fillStyle = i % 5 === 0 ? 'rgba(247, 147, 26, 0.55)' : th.star;
        ctx.fillRect(sx, sy, twinkle * 2, twinkle * 2);
      }
    } else {
      ctx.fillStyle = 'rgba(255, 255, 255, 0.78)';
      for (let i = 0; i < 4; i++) {
        const speed = reducedMql.matches ? 0 : 8 + i * 2;
        const cx = ((i * 230 + elapsed * speed) % (width + 120)) - 60;
        const cy = 22 + (i % 2) * 26;
        ctx.fillRect(Math.round(cx), cy, 44, 10);
        ctx.fillRect(Math.round(cx) + 10, cy - 6, 24, 6);
      }
    }

    // Workshop floor
    ctx.fillStyle = th.floor;
    ctx.fillRect(0, floorY, width, height - floorY);
    ctx.fillStyle = th.floorEdge;
    ctx.fillRect(0, floorY, width, 3);
    // Perspective pixel floor dashes
    ctx.fillStyle = th.floorTile;
    for (let x = 12; x < width; x += 36) {
      ctx.fillRect(x, floorY + 12, 18, 3);
      ctx.fillRect(x + 14, floorY + 34, 18, 3);
    }
  }

  function drawVendorIconPixel(ctx, vIdx, cx, cy, col) {
    ctx.fillStyle = col;
    const x = Math.round(cx);
    const y = Math.round(cy);
    if (vIdx === 0) {
      // Claude radiating pixel starburst
      ctx.fillRect(x - 1, y - 6, 2, 12);
      ctx.fillRect(x - 6, y - 1, 12, 2);
      ctx.fillRect(x - 4, y - 4, 2, 2);
      ctx.fillRect(x + 2, y - 4, 2, 2);
      ctx.fillRect(x - 4, y + 2, 2, 2);
      ctx.fillRect(x + 2, y + 2, 2, 2);
    } else if (vIdx === 1) {
      // OpenAI geometric pixel hexagon knot
      ctx.fillRect(x - 4, y - 6, 8, 2);
      ctx.fillRect(x - 4, y + 4, 8, 2);
      ctx.fillRect(x - 6, y - 4, 2, 8);
      ctx.fillRect(x + 4, y - 4, 2, 8);
      ctx.fillRect(x - 2, y - 2, 4, 4);
    } else if (vIdx === 2) {
      // Gemini 4-point pixel sparkle
      ctx.fillRect(x - 1, y - 6, 2, 12);
      ctx.fillRect(x - 6, y - 1, 12, 2);
      ctx.fillRect(x - 3, y - 3, 6, 6);
    } else {
      // DeepSeek pixel whale / fin
      ctx.fillRect(x - 6, y - 2, 10, 5);
      ctx.fillRect(x - 4, y - 4, 6, 2);
      ctx.fillRect(x + 4, y - 4, 3, 3);
      ctx.fillRect(x + 4, y + 1, 3, 2);
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(x - 4, y - 1, 2, 2);
    }
  }

  function drawConduits(th, geom) {
    const wireY = geom.floorY - 6;
    for (const b of geom.booths) {
      const isHot = b.index === activeVendor || b.index === hoveredBooth;
      const x1 = Math.min(geom.machine.cx, b.cx);
      const x2 = Math.max(geom.machine.cx, b.cx);
      ctx.fillStyle = isHot ? b.vendor.color : th.wireIdle;
      ctx.fillRect(x1, wireY, x2 - x1, isHot ? 3 : 2);
    }
    // Animated energy packets zipping along conduits
    for (const c of conduits) {
      if (c.t < 0 || c.t > 1) continue;
      const b = geom.booths[c.station];
      if (!b) continue;
      const px = Math.round(geom.machine.cx + (b.cx - geom.machine.cx) * c.t);
      ctx.fillStyle = '#fbbf24';
      ctx.fillRect(px - 4, wireY - 2, 8, 6);
      ctx.fillStyle = c.color;
      ctx.fillRect(px - 2, wireY - 1, 4, 4);
    }
  }

  function drawBooth(th, b) {
    const isActive = b.index === activeVendor;
    const isHover = b.index === hoveredBooth;

    // Subtle vertical spotlight on active booth
    if (isActive) {
      ctx.fillStyle = th.dark ? 'rgba(247, 147, 26, 0.09)' : 'rgba(247, 147, 26, 0.11)';
      ctx.fillRect(b.x - 4, b.y - 26, b.w + 8, b.h + 28);
    }

    // Outer pixel shadow + body
    ctx.fillStyle = th.ink;
    ctx.fillRect(b.x - 2, b.y - 2, b.w + 4, b.h + 4);
    ctx.fillStyle = th.boothBg;
    ctx.fillRect(b.x, b.y, b.w, b.h);

    // Striped pixel awning in vendor brand color
    const awningH = 14;
    ctx.fillStyle = b.vendor.color;
    ctx.fillRect(b.x, b.y, b.w, awningH);
    ctx.fillStyle = b.vendor.dark;
    for (let sx = b.x + 6; sx < b.x + b.w - 4; sx += 12) {
      ctx.fillRect(sx, b.y, 4, awningH);
    }
    ctx.fillStyle = th.ink;
    ctx.fillRect(b.x, b.y + awningH, b.w, 2);

    // Booth screen & pixel vendor emblem
    const screenY = b.y + awningH + 6;
    const screenH = b.h - awningH - 22;
    ctx.fillStyle = th.screenBg;
    ctx.fillRect(b.x + 6, screenY, b.w - 12, Math.max(18, screenH));

    drawVendorIconPixel(ctx, b.index, b.cx, screenY + Math.max(18, screenH) / 2, isActive ? b.vendor.light : b.vendor.color);

    // Label strip at bottom of booth
    ctx.fillStyle = isActive || isHover ? (th.dark ? b.vendor.light : b.vendor.color) : th.text;
    ctx.font = `700 ${b.w < 68 ? 9 : 10}px ui-monospace, SFMono-Regular, Menlo, monospace`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(b.vendor.short, b.cx, b.y + b.h - 7);

    // Active orange pixel marker arrow floating above booth
    if (isActive) {
      const bob = reducedMql.matches ? 0 : Math.round(Math.sin(elapsed * 5) * 3);
      const ay = b.y - 14 + bob;
      ctx.fillStyle = '#f7931a';
      ctx.fillRect(b.cx - 5, ay, 10, 3);
      ctx.fillRect(b.cx - 3, ay + 3, 6, 3);
      ctx.fillRect(b.cx - 1, ay + 6, 2, 2);
    }
  }

  function drawVendingMachine(th, m) {
    const pulseGlow = Math.max(0, machinePulse);

    // Subtle orange aura when zapped
    if (pulseGlow > 0.05) {
      ctx.fillStyle = `rgba(247, 147, 26, ${(0.22 * pulseGlow).toFixed(3)})`;
      ctx.fillRect(m.x - 8, m.y - 8, m.w + 16, m.h + 10);
    }

    // Rooftop marquee ("₿ SATS→TOK" on desktop, compact "₿ SATS" on narrow phones)
    const signLabel = m.w < 78 ? '₿ SATS' : '₿ SATS→TOK';
    const signW = Math.max(m.w < 78 ? 58 : 80, Math.round(m.w * 0.78));
    const signX = Math.round(m.cx - signW / 2);
    const signY = m.y - 20;
    ctx.fillStyle = th.ink;
    ctx.fillRect(signX - 2, signY - 2, signW + 4, 20);
    ctx.fillStyle = '#f7931a';
    ctx.fillRect(signX, signY, signW, 16);
    ctx.fillStyle = '#17181c';
    ctx.font = `800 ${m.w < 78 ? 9.5 : 11}px ui-monospace, SFMono-Regular, Menlo, monospace`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(signLabel, m.cx, signY + 8);

    // Cabinet frame
    ctx.fillStyle = th.ink;
    ctx.fillRect(m.x - 3, m.y - 2, m.w + 6, m.h + 4);
    ctx.fillStyle = th.cabBody;
    ctx.fillRect(m.x, m.y, m.w, m.h);
    // Side shading & rivets
    ctx.fillStyle = th.cabShade;
    ctx.fillRect(m.x + m.w - 8, m.y, 8, m.h);
    ctx.fillStyle = th.cabTrim;
    ctx.fillRect(m.x + 2, m.y + 2, m.w - 10, 3);

    // Top bolt/ecash intake slot
    ctx.fillStyle = th.ink;
    ctx.fillRect(m.cx - 14, m.y + 9, 28, 6);
    ctx.fillStyle = pulseGlow > 0.1 ? '#fef08a' : '#f7931a';
    ctx.fillRect(m.cx - 10, m.y + 11, 20, 2);

    // Central LED window with pixel lightning bolt + cycling ticker
    const winX = m.x + 8;
    const winY = m.y + 20;
    const winW = m.w - 18;
    const winH = Math.round(m.h * 0.44);
    ctx.fillStyle = th.ink;
    ctx.fillRect(winX - 2, winY - 2, winW + 4, winH + 4);
    ctx.fillStyle = th.screenBg;
    ctx.fillRect(winX, winY, winW, winH);

    // Pixel bolt centered inside reactor window
    const boltScale = winH > 46 ? 3 : 2;
    const boltW = 9 * boltScale;
    const boltH = 11 * boltScale;
    const boltBob = reducedMql.matches ? 0 : Math.round(Math.sin(elapsed * 4) * 2);
    drawSprite(
      ctx,
      winX + (winW - boltW) / 2,
      winY + (winH - boltH) / 2 - 4 + boltBob,
      boltScale,
      SPRITE_BOLT,
      { O: '#17181c', Y: pulseGlow > 0.2 ? '#fef08a' : '#f7931a' },
    );

    // Mini LED status ticker
    const offTag = dataState.compare?.minOff ? `−${dataState.compare.minOff}% LIST` : 'LOW RATES';
    const tickers = ['NO KYC', '⚡ LN OK', '🥜 CASHU', offTag];
    const ticker = tickers[Math.floor(elapsed / 2.2) % tickers.length];
    ctx.fillStyle = '#4ade80';
    ctx.font = '700 8.5px ui-monospace, SFMono-Regular, Menlo, monospace';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'bottom';
    ctx.fillText(ticker, winX + winW / 2, winY + winH - 2);

    // Dispenser chute at bottom
    const chuteW = Math.round(m.w * 0.62);
    const chuteH = 16;
    const chuteX = Math.round(m.cx - chuteW / 2);
    const chuteY = m.y + m.h - chuteH - 7;
    ctx.fillStyle = th.ink;
    ctx.fillRect(chuteX - 2, chuteY - 2, chuteW + 4, chuteH + 4);
    ctx.fillStyle = chuteOpen > 0.1 ? '#1e3a2f' : '#0b0d12';
    ctx.fillRect(chuteX, chuteY, chuteW, chuteH);
    ctx.fillStyle = chuteOpen > 0.1 ? '#4ade80' : '#f7931a';
    ctx.fillRect(chuteX + 4, chuteY + 3, chuteW - 8, 2);
    if (chuteOpen > 0.15) {
      ctx.fillStyle = '#fbbf24';
      ctx.fillRect(m.cx - 8, chuteY + 7, 16, 6);
    }
  }

  function drawAvatar(x, y, palette, isYou, walkPhase, bounce = 0) {
    const s = 3;
    const spriteW = 10 * s;
    const spriteH = 11 * s;
    const lift = Math.round(Math.sin(bounce * Math.PI) * 14);
    const bob = reducedMql.matches ? 0 : Math.round(Math.abs(Math.sin(walkPhase)) * 2);
    const sprite = Math.sin(walkPhase) >= 0 ? SPRITE_AVATAR_A : SPRITE_AVATAR_B;

    // Ground shadow
    ctx.fillStyle = 'rgba(0, 0, 0, 0.22)';
    ctx.fillRect(Math.round(x - 10), Math.round(y - 2), 20, 4);

    drawSprite(
      ctx,
      x - spriteW / 2,
      y - spriteH - lift - bob,
      s,
      sprite,
      { O: '#17181c', ...palette },
    );

    if (isYou) {
      const tagY = Math.round(y - spriteH - lift - bob - 16);
      const tagW = 30;
      ctx.fillStyle = '#17181c';
      ctx.fillRect(Math.round(x - tagW / 2) - 1, tagY - 1, tagW + 2, 13);
      ctx.fillStyle = '#f7931a';
      ctx.fillRect(Math.round(x - tagW / 2), tagY, tagW, 11);
      ctx.fillStyle = '#17181c';
      ctx.font = '800 8.5px ui-monospace, SFMono-Regular, Menlo, monospace';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText('YOU', Math.round(x), tagY + 6);
    }
  }

  function drawLightningArcs(geom) {
    for (const a of arcs) {
      const b = geom.booths[a.station];
      if (!b) continue;
      const x0 = geom.machine.cx;
      const y0 = geom.machine.y + 32;
      const x1 = b.cx;
      const y1 = b.y + 10;
      const alpha = Math.max(0, a.life / a.maxLife);
      ctx.strokeStyle = `rgba(254, 240, 138, ${alpha.toFixed(2)})`;
      ctx.lineWidth = 3;
      ctx.beginPath();
      ctx.moveTo(x0, y0);
      const steps = 6;
      for (let i = 1; i < steps; i++) {
        const t = i / steps;
        const jx = (Math.random() - 0.5) * 14;
        const jy = (Math.random() - 0.5) * 16 - 10;
        ctx.lineTo(Math.round(x0 + (x1 - x0) * t + jx), Math.round(y0 + (y1 - y0) * t + jy));
      }
      ctx.lineTo(x1, y1);
      ctx.stroke();
    }
  }

  function drawDispensedItems() {
    for (const d of dispensedKeys) {
      if (d.kind === 'bolt') {
        drawSprite(ctx, d.x - 9, d.y - 11, 2, SPRITE_BOLT, { O: '#17181c', Y: '#f7931a' });
      } else if (d.kind === 'nut') {
        drawSprite(ctx, d.x - 9, d.y - 8, 2, SPRITE_NUT, { O: '#17181c', C: '#fde68a', D: '#d97706', B: '#92400e', H: '#fef3c7' });
      } else {
        // Mini pixel API key card ("sk-⚡")
        const kx = Math.round(d.x - 13);
        const ky = Math.round(d.y - 7);
        ctx.fillStyle = '#17181c';
        ctx.fillRect(kx - 1, ky - 1, 28, 14);
        ctx.fillStyle = d.color;
        ctx.fillRect(kx, ky, 26, 12);
        ctx.fillStyle = '#ffffff';
        ctx.font = '800 8px ui-monospace, SFMono-Regular, Menlo, monospace';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText('sk-⚡', kx + 13, ky + 6);
      }
    }
  }

  function drawArcadeScene(th) {
    ctx.save();
    if (game.shake > 0 && !reducedMql.matches) {
      const mag = game.shake * 5;
      ctx.translate(Math.round((Math.random() - 0.5) * mag), Math.round((Math.random() - 0.5) * mag));
    }

    const trackY = height - 28;
    drawSkyAndFloor(th, trackY);

    // Subtle vendor channel lanes in background
    for (let i = 0; i < VENDORS.length; i++) {
      const lx = Math.round((i + 0.5) * (width / 4));
      ctx.fillStyle = th.dark ? 'rgba(255,255,255,0.03)' : 'rgba(23,24,28,0.03)';
      ctx.fillRect(lx - 1, 38, 2, trackY - 38);
    }

    // Falling items
    for (const it of game.items) {
      const ix = Math.round(it.x * width);
      const iy = Math.round(it.y);
      if (it.kind === 'bolt') {
        drawSprite(ctx, ix - 9, iy - 11, 2, SPRITE_BOLT, { O: '#17181c', Y: '#f7931a' });
      } else if (it.kind === 'nut') {
        drawSprite(ctx, ix - 9, iy - 8, 2, SPRITE_NUT, { O: '#17181c', C: '#fde68a', D: '#d97706', B: '#92400e', H: '#fef3c7' });
      } else if (it.kind === 'shield') {
        drawSprite(ctx, ix - 11, iy - 11, 3, SPRITE_STAR, { O: '#17181c', Y: '#fbbf24' });
      } else if (it.kind === 'hazard') {
        const w = 46;
        const h = 20;
        ctx.fillStyle = '#17181c';
        ctx.fillRect(ix - w / 2 - 2, iy - h / 2 - 2, w + 4, h + 4);
        ctx.fillStyle = '#dc2626';
        ctx.fillRect(ix - w / 2, iy - h / 2, w, h);
        ctx.fillStyle = '#fca5a5';
        ctx.fillRect(ix - w / 2, iy - h / 2, w, 3);
        ctx.fillStyle = '#ffffff';
        ctx.font = '800 9.5px ui-monospace, SFMono-Regular, Menlo, monospace';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText(it.label, ix, iy + 1);
      } else {
        // Model token chip
        const w = 52;
        const h = 20;
        ctx.fillStyle = '#17181c';
        ctx.fillRect(ix - w / 2 - 2, iy - h / 2 - 2, w + 4, h + 4);
        ctx.fillStyle = it.color;
        ctx.fillRect(ix - w / 2, iy - h / 2, w, h);
        ctx.fillStyle = 'rgba(255,255,255,0.28)';
        ctx.fillRect(ix - w / 2, iy - h / 2, w, 3);
        ctx.fillStyle = '#ffffff';
        ctx.font = '800 9px ui-monospace, SFMono-Regular, Menlo, monospace';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText(it.label, ix, iy + 1);
      }
    }

    // Player catcher tray + golden YOU cypherpunk avatar
    const px = Math.round(game.playerX * width);
    const catchY = height - 42;
    const trayW = Math.max(54, Math.min(76, Math.round(width * 0.095)));

    // Shield dome
    if (game.shieldS > 0) {
      ctx.strokeStyle = '#fbbf24';
      ctx.lineWidth = 3;
      ctx.strokeRect(px - trayW / 2 - 6, catchY - 26, trayW + 12, 46);
    }

    // Catcher tray
    ctx.fillStyle = '#17181c';
    ctx.fillRect(px - trayW / 2 - 2, catchY - 6, trayW + 4, 12);
    ctx.fillStyle = '#f7931a';
    ctx.fillRect(px - trayW / 2, catchY - 4, trayW, 8);
    ctx.fillStyle = '#fef08a';
    ctx.fillRect(px - trayW / 2 + 4, catchY - 2, trayW - 8, 2);

    drawAvatar(px, trackY + 12, YOU_PALETTE, true, elapsed * 9, 0);

    drawParticlesAndPopups();
    ctx.restore();
  }

  function drawParticlesAndPopups() {
    for (const p of particles) {
      ctx.globalAlpha = Math.max(0, p.life / p.maxLife);
      ctx.fillStyle = p.color;
      ctx.fillRect(Math.round(p.x), Math.round(p.y), p.size, p.size);
    }
    ctx.globalAlpha = 1;

    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.font = '800 10.5px ui-monospace, SFMono-Regular, Menlo, monospace';
    for (const pop of popups) {
      const alpha = Math.min(1, (pop.life / pop.maxLife) * 1.4);
      ctx.globalAlpha = Math.max(0, alpha);
      const tw = Math.ceil(ctx.measureText(pop.text).width) + 12;
      const px = Math.round(Math.max(tw / 2 + 6, Math.min(width - tw / 2 - 6, pop.x)));
      const py = Math.round(Math.max(14, pop.y));
      ctx.fillStyle = 'rgba(16, 18, 25, 0.9)';
      ctx.fillRect(px - Math.round(tw / 2), py - 9, tw, 18);
      ctx.fillStyle = pop.color;
      ctx.fillRect(px - Math.round(tw / 2), py - 9, tw, 2);
      ctx.fillText(pop.text, px, py + 1);
    }
    ctx.globalAlpha = 1;
  }

  function stepEffects(dt) {
    if (machinePulse > 0) machinePulse = Math.max(0, machinePulse - dt * 2.2);
    if (chuteOpen > 0) chuteOpen = Math.max(0, chuteOpen - dt * 1.4);
    if (selfActor.bounce > 0) selfActor.bounce = Math.max(0, selfActor.bounce - dt * 2.8);

    // Move YOU avatar smoothly toward active vendor booth
    const sdx = selfActor.targetX - selfActor.x;
    if (Math.abs(sdx) > 0.002) {
      selfActor.x += Math.sign(sdx) * Math.min(Math.abs(sdx), dt * 0.42);
      selfActor.phase += dt * 10;
    } else {
      selfActor.phase += dt * 2.5;
    }

    // Move real peer avatars smoothly toward their reported stations
    for (const peer of peerStates.values()) {
      const pdx = peer.targetX - peer.x;
      if (Math.abs(pdx) > 0.002) {
        peer.x += Math.sign(pdx) * Math.min(Math.abs(pdx), dt * 0.34);
        peer.phase += dt * 9;
      } else {
        peer.phase += dt * 2.1;
      }
    }

    for (let i = conduits.length - 1; i >= 0; i--) {
      conduits[i].t += conduits[i].speed * dt;
      if (conduits[i].t > 1.05) conduits.splice(i, 1);
    }
    for (let i = arcs.length - 1; i >= 0; i--) {
      arcs[i].life -= dt;
      if (arcs[i].life <= 0) arcs.splice(i, 1);
    }
    for (let i = particles.length - 1; i >= 0; i--) {
      const p = particles[i];
      p.life -= dt;
      p.x += p.vx * dt;
      p.y += p.vy * dt;
      p.vy += 240 * dt;
      if (p.life <= 0) particles.splice(i, 1);
    }
    for (let i = popups.length - 1; i >= 0; i--) {
      popups[i].life -= dt;
      popups[i].y -= 28 * dt;
      if (popups[i].life <= 0) popups.splice(i, 1);
    }
    for (let i = dispensedKeys.length - 1; i >= 0; i--) {
      const d = dispensedKeys[i];
      d.life -= dt;
      if (d.phase === 'in') {
        d.y += d.vy * dt;
      } else {
        d.x += d.vx * dt;
        d.y += d.vy * dt;
        d.vy += 170 * dt;
      }
      if (d.life <= 0) dispensedKeys.splice(i, 1);
    }

    // Subtle ambient conduit pulse every ~2.2s when not reduced motion
    if (!reducedMql.matches && Math.random() < dt * 0.55) {
      spawnConduitPulse(activeVendor, 1);
    }
  }

  function drawFrame(dt) {
    elapsed += dt;
    const th = themeColors();

    if (game.playing) {
      stepArcade(dt);
      stepEffects(dt);
      drawArcadeScene(th);
      return;
    }

    stepEffects(dt);
    const geom = layout();
    drawSkyAndFloor(th, geom.floorY);
    drawConduits(th, geom);

    for (const b of geom.booths) drawBooth(th, b);
    drawVendingMachine(th, geom.machine);
    drawLightningArcs(geom);
    drawDispensedItems();

    // Draw real peers first, then golden YOU cleanly on the foreground walkway (leaving booth labels 100% readable)
    const peerY = Math.min(height - 16, geom.floorY + 52);
    const youY = Math.min(height - 8, geom.floorY + 62);
    for (const peer of peerStates.values()) {
      const pal = PEER_PALETTES[peer.avatar % PEER_PALETTES.length];
      drawAvatar(peer.x * width, peerY, pal, false, peer.phase, 0);
    }
    drawAvatar(selfActor.x * width, youY, YOU_PALETTE, true, selfActor.phase, selfActor.bounce);

    drawParticlesAndPopups();
  }

  function tick(ts) {
    if (!lastTs) lastTs = ts;
    const dt = Math.min(0.05, Math.max(0, (ts - lastTs) / 1000));
    lastTs = ts;

    if (document.visibilityState === 'visible') {
      if (!reducedMql.matches || game.playing || needsStaticDraw) {
        drawFrame(reducedMql.matches && !game.playing ? 0 : dt);
        needsStaticDraw = false;
      }
    }
    if (!reducedMql.matches || game.playing) {
      rafId = requestAnimationFrame(tick);
    } else {
      rafId = 0;
    }
  }

  function ensureLoop() {
    if (!rafId) {
      lastTs = 0;
      rafId = requestAnimationFrame(tick);
    }
  }

  // -------------------------------------------------------------------------
  // Canvas & DOM Event Wiring
  // -------------------------------------------------------------------------
  function canvasPoint(ev) {
    const rect = canvas.getBoundingClientRect();
    return {
      x: ev.clientX - rect.left,
      y: ev.clientY - rect.top,
      normX: Math.max(0.07, Math.min(0.93, (ev.clientX - rect.left) / rect.width)),
    };
  }

  function hitTestBooth(pt) {
    const geom = layout();
    for (const b of geom.booths) {
      if (pt.x >= b.x - 8 && pt.x <= b.x + b.w + 8 && pt.y >= b.y - 16 && pt.y <= geom.floorY + 28) {
        return { kind: 'booth', index: b.index };
      }
    }
    const m = geom.machine;
    if (pt.x >= m.x - 8 && pt.x <= m.x + m.w + 8 && pt.y >= m.y - 24 && pt.y <= geom.floorY + 24) {
      return { kind: 'machine' };
    }
    return null;
  }

  canvas.addEventListener('pointermove', (ev) => {
    const pt = canvasPoint(ev);
    if (game.playing) {
      game.targetPlayerX = pt.normX;
      return;
    }
    const hit = hitTestBooth(pt);
    hoveredBooth = hit?.kind === 'booth' ? hit.index : -1;
    canvas.style.cursor = hit ? 'pointer' : 'default';
    if (reducedMql.matches) drawFrame(0);
  });

  canvas.addEventListener('pointerleave', () => {
    hoveredBooth = -1;
    canvas.style.cursor = 'default';
  });

  canvas.addEventListener('pointerdown', (ev) => {
    const pt = canvasPoint(ev);
    if (game.playing) {
      game.targetPlayerX = pt.normX;
      return;
    }
    const hit = hitTestBooth(pt);
    if (hit?.kind === 'booth') {
      selectVendor(hit.index, { source: 'click', zap: true });
      triggerZap(hit.index);
    } else if (hit?.kind === 'machine') {
      triggerZap(activeVendor);
    } else {
      // Walk YOU toward clicked floor spot
      selfActor.targetX = pt.normX;
      selfActor.bounce = 0.6;
      if (reducedMql.matches) drawFrame(0);
    }
  });

  window.addEventListener('keydown', (ev) => {
    if (!game.playing) return;
    if (ev.key === 'ArrowLeft' || ev.key === 'a' || ev.key === 'A') {
      game.keys.left = true;
      ev.preventDefault();
    } else if (ev.key === 'ArrowRight' || ev.key === 'd' || ev.key === 'D') {
      game.keys.right = true;
      ev.preventDefault();
    } else if (ev.key === 'Escape') {
      stopArcade({ showReceipt: false });
    }
  });

  window.addEventListener('keyup', (ev) => {
    if (ev.key === 'ArrowLeft' || ev.key === 'a' || ev.key === 'A') game.keys.left = false;
    if (ev.key === 'ArrowRight' || ev.key === 'd' || ev.key === 'D') game.keys.right = false;
  });

  // Buttons & Vendor Plaques
  $('#s4t-zap-btn')?.addEventListener('click', () => triggerZap(activeVendor));
  $('#s4t-play-btn')?.addEventListener('click', () => (game.playing ? stopArcade({ showReceipt: false }) : startArcade()));
  const drawer = $('#arcade-drawer');
  drawer?.addEventListener('toggle', () => {
    if (drawer.open) {
      resize();
      drawFrame(0);
    }
  });
  $('#s4t-exit-btn')?.addEventListener('click', () => stopArcade({ showReceipt: false }));
  $('#s4t-replay-btn')?.addEventListener('click', () => startArcade());
  $('#s4t-receipt-close-btn')?.addEventListener('click', () => {
    const box = $('#s4t-receipt');
    if (box) box.hidden = true;
  });

  const handlePickJump = (btn) => {
    const modelId = btn?.dataset?.model;
    if (modelId && typeof onSelectModel === 'function') {
      onSelectModel(modelId);
    }
    const target = $('#s1');
    if (target) target.scrollIntoView({ behavior: reducedMql.matches ? 'auto' : 'smooth', block: 'start' });
  };
  $('#s4t-pick-active')?.addEventListener('click', (e) => handlePickJump(e.currentTarget));
  $('#s4t-receipt-buy-btn')?.addEventListener('click', (e) => handlePickJump(e.currentTarget));

  for (const plaque of document.querySelectorAll('.s4t-plaque')) {
    const idx = Number(plaque.dataset.station);
    plaque.addEventListener('click', () => {
      selectVendor(idx, { source: 'click', compareRow: null, zap: true });
    });
    plaque.addEventListener('mouseenter', () => {
      if (!game.playing) selectVendor(idx, { source: 'hover', compareRow: null });
    });
  }

  // Theme & Resize observers
  darkMql.addEventListener?.('change', () => {
    needsStaticDraw = true;
    drawFrame(0);
  });
  reducedMql.addEventListener?.('change', () => {
    if (!reducedMql.matches) ensureLoop();
    else drawFrame(0);
  });
  if (typeof ResizeObserver !== 'undefined') {
    new ResizeObserver(() => resize()).observe(stage);
  } else {
    window.addEventListener('resize', resize);
  }

  // Initial setup
  const initialBooths = layout().booths;
  selfActor.x = initialBooths[0].normX;
  selfActor.targetX = initialBooths[0].normX;
  resize();
  renderPlaquesAndBreakdown();
  startPresenceLoop();
  if (!reducedMql.matches) ensureLoop();
  else drawFrame(0);

  return {
    setModels(models, shop) {
      if (Array.isArray(models) && models.length) dataState.models = models;
      if (shop) dataState.shop = shop;
      renderPlaquesAndBreakdown();
    },
    setCompare(compareData) {
      if (!compareData) return;
      dataState.compare = compareData;
      renderPlaquesAndBreakdown();
    },
    highlightCompareRow(row, source = 'hover') {
      if (!row) return;
      if (source === 'click' && drawer && !drawer.open) {
        drawer.open = true;
        resize();
      }
      const idx = vendorIndexFor(row.model, row.name);
      selectVendor(idx, { source, compareRow: row, zap: source === 'click' });
    },
  };
}
