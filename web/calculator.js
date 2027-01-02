import {
  DEFAULT_CALC_PARAMS,
  DEFAULT_EUR_PER_UNIT,
  compareAllModels,
  computeModelCost,
  decodeCalcQuery,
  encodeCalcQuery,
  fmtSats,
  fmtUsd,
} from '/calc-core.js?v=20270101';
import { copyWithFeedback } from '/setup.js?v=20270101';

const $ = (s) => document.querySelector(s);

/** Merge a live /api/models entry without degrading omitted cacheRead to live.input (preserve canonical cacheRead). */
export function mergeLiveModelRate(catalogModel, live) {
  if (!live || typeof live !== 'object') return catalogModel;
  const hasLivePerCall = typeof live.perCall === 'number';
  const hasLiveTokens = typeof live.input === 'number' && typeof live.output === 'number';
  if (!hasLivePerCall && !hasLiveTokens) return catalogModel;
  const hasLiveCacheRead = typeof live.cacheRead === 'number';
  return {
    ...catalogModel,
    input: hasLivePerCall ? undefined : live.input,
    output: hasLivePerCall ? undefined : live.output,
    // If live gateway omits cacheRead, preserve canonical catalog cacheReadUnitsPer1M / cacheReadEur instead of 1.0x input.
    cacheRead: hasLivePerCall ? undefined : (hasLiveCacheRead ? live.cacheRead : undefined),
    cacheReadUnitsPer1M: hasLivePerCall ? null : (hasLiveCacheRead ? null : catalogModel.cacheReadUnitsPer1M),
    perCall: hasLivePerCall ? live.perCall : undefined,
    perCallUnits: null,
    liveCacheReadFallback: !hasLivePerCall && !hasLiveCacheRead,
  };
}

export async function mountCalculator() {
  const root = $('#calc-model');
  if (!root) return;

  let catalog = await fetch('/catalog.json?v=20270101').then((r) => r.json());
  let eurPerUnit = catalog.eurPerUnit || DEFAULT_EUR_PER_UNIT;
  let models = catalog.models || [];
  let sourceLabel = `${models.length}-Model Canonical Catalog`;

  // Opportunistically hydrate live server pricing / FX only if key shop is enabled (avoids console 404s)
  try {
    const shopInfo = await fetch('/api/shop').then((r) => (r.ok ? r.json() : null)).catch(() => null);
    if (shopInfo && shopInfo.enabled) {
      const [liveModelsRes, cmpRes] = await Promise.all([
        fetch('/api/models').then((r) => (r.ok ? r.json() : null)).catch(() => null),
        fetch('/api/compare').then((r) => (r.ok ? r.json() : null)).catch(() => null),
      ]);
      if (Array.isArray(liveModelsRes) && liveModelsRes.length > 0) {
        const liveById = new Map(liveModelsRes.map((m) => [m.model, m]));
        models = models.map((m) => mergeLiveModelRate(m, liveById.get(m.model)));
        sourceLabel = `${models.length} Models · Live Gateway Rates`;
      }
      if (cmpRes && typeof cmpRes.usdPerFiat === 'number' && cmpRes.usdPerFiat > 0) {
        catalog.defaultUsdPerEur = cmpRes.usdPerFiat;
      }
    }
  } catch {
    // Offline/static fallback stays active seamlessly
  }

  $('#catalog-source-pill').textContent = sourceLabel;
  $('#model-count-badge').textContent = String(models.length);
  for (const n of document.querySelectorAll('.nmodels')) n.textContent = String(models.length);

  const parsed = decodeCalcQuery(location.search, models, false);
  const state = {
    ...DEFAULT_CALC_PARAMS,
    ...parsed.state,
    usdPerEur: catalog.defaultUsdPerEur || DEFAULT_CALC_PARAMS.usdPerEur,
  };

  let searchTerm = '';
  let vendorFilter = 'All';
  let sortKey = 'moUsd';
  let sortAsc = true;

  const modelSel = $('#calc-model');
  const vendors = [...new Set(models.map((m) => m.vendor))].sort();
  for (const v of vendors) {
    const og = document.createElement('optgroup');
    og.label = v;
    for (const m of models.filter((x) => x.vendor === v)) {
      const opt = document.createElement('option');
      opt.value = m.model;
      opt.textContent = m.label ? `${m.model} (${m.label})` : m.model;
      og.append(opt);
    }
    modelSel.append(og);
  }

  const vendorChips = $('#vendor-chips');
  const allVendors = ['All', ...vendors];
  const renderVendorChips = () => {
    vendorChips.replaceChildren(
      ...allVendors.map((v) => {
        const count = v === 'All' ? models.length : models.filter((m) => m.vendor === v).length;
        const b = document.createElement('button');
        b.type = 'button';
        b.className = 'chip' + (vendorFilter === v ? ' on' : '');
        b.textContent = `${v} (${count})`;
        b.onclick = () => {
          vendorFilter = v;
          renderVendorChips();
          renderTable();
        };
        return b;
      }),
    );
  };

  function syncControlsFromState() {
    modelSel.value = state.model;
    $('#calc-btc').value = String(state.btcUsd);
    $('#calc-req').value = String(state.requestsPerDay);
    $('#calc-days').value = String(state.daysPerMonth);
    $('#calc-in-slider').value = String(Math.min(300_000, state.promptTokens));
    $('#calc-out-slider').value = String(Math.min(32_000, state.outputTokens));
    $('#calc-cache-slider').value = String(Math.round(state.cacheHitRate * 100));
    $('#calc-cache-toggle').checked = state.cacheEnabled;
    $('#calc-in-val').textContent = state.promptTokens.toLocaleString('en-US');
    $('#calc-out-val').textContent = state.outputTokens.toLocaleString('en-US');
    $('#calc-cache-val').textContent = `${Math.round(state.cacheHitRate * 100)}% ${state.cacheEnabled ? 'ON' : 'OFF'}`;
    $('#calc-cache-slider').disabled = !state.cacheEnabled;
  }

  function syncUrl() {
    try {
      const q = encodeCalcQuery(state);
      history.replaceState(null, '', `${location.pathname}?${q}`);
    } catch {}
  }

  function activeModel() {
    return models.find((m) => m.model === state.model) ?? models[0];
  }

  function renderSummary() {
    const m = activeModel();
    const res = computeModelCost(m, state, eurPerUnit);

    const noteEl = $('#calc-model-note');
    const notes = [];
    if (res.isPerCall) notes.push(`${m.model} is billed per generated image (${fmtUsd(res.rates.perCallUsd)} / call), independent of token sliders.`);
    if (res.codexOnly) notes.push(`${m.model} requires Codex CLI / Desktop (wire_api = "responses").`);
    if (res.claudeCodeOnly) notes.push(`${m.model} accepts Claude Code clients only.`);
    if (res.longContextTriggered) {
      notes.push(`Prompt exceeds ${res.longContextThreshold.toLocaleString('en-US')} tokens — long-context pricing applies on upstream calls.`);
    }
    if (m.liveCacheReadFallback) {
      notes.push('Live gateway rate omits cacheRead; preserving canonical catalog cache-read rate.');
    }
    noteEl.textContent = notes.join(' ');
    noteEl.hidden = notes.length === 0;

    $('#rail-usdc-req').textContent = `${fmtUsd(res.rails.usdc.perRequestUsd)} / call`;
    $('#rail-usdc-mo').textContent = `${fmtUsd(res.rails.usdc.monthlyUsd)} / mo`;
    $('#rail-usdt-req').textContent = `${fmtUsd(res.rails.usdt.perRequestUsd)} / call`;
    $('#rail-usdt-mo').textContent = `${fmtUsd(res.rails.usdt.monthlyUsd)} / mo`;
    $('#rail-ln-req').textContent = fmtSats(res.perRequest.exactSats, res.perRequest.invoiceSats);
    $('#rail-ln-mo').textContent = `${res.monthly.invoiceSats.toLocaleString('en-US')} sat / mo`;
    $('#rail-ln-rate').textContent = `1 BTC = $${state.btcUsd.toLocaleString('en-US')} · 0% fee`;
    $('#rail-cashu-req').textContent = fmtSats(res.perRequest.exactSats, res.perRequest.invoiceSats);
    $('#rail-cashu-mo').textContent = `${res.monthly.invoiceSats.toLocaleString('en-US')} sat / mo`;

    const listBadge = $('#calc-list-badge');
    if (res.monthly.listSavingsPct !== null && res.monthly.listSavingsPct > 0) {
      listBadge.textContent = `${res.monthly.listSavingsPct}% below maker list (${fmtUsd(res.monthly.listUsd)}/mo)`;
      listBadge.hidden = false;
    } else {
      listBadge.hidden = true;
    }

    const tile = (b, s) => {
      const div = document.createElement('div');
      div.className = 'stat';
      const strong = document.createElement('b');
      strong.textContent = b;
      const span = document.createElement('span');
      span.textContent = s;
      div.append(strong, span);
      return div;
    };
    const callsLabel = Number.isFinite(res.perRequest.callsPerDollar)
      ? res.perRequest.callsPerDollar.toLocaleString('en-US')
      : '∞';
    const rec = res.recommendedTier;
    $('#calc-budget-stats').replaceChildren(
      tile(fmtUsd(res.monthly.usd), `${res.monthly.requests.toLocaleString('en-US')} requests / month`),
      tile(`${fmtUsd(res.monthly.cacheSavedUsd)}`, `saved via ${Math.round(res.tokens.effectiveCacheRate * 100)}% cache hit`),
      tile(`${callsLabel}`, 'calls per $1 loaded'),
      tile(`$${rec.priceUsd}${rec.bonusPct ? ` (+${rec.bonusPct}%)` : ''}`, `recommended tier · ${rec.sats.toLocaleString('en-US')} sat`),
    );

    const coverage = Number.isFinite(rec.requestsCovered)
      ? `${rec.requestsCovered.toLocaleString('en-US')} matching calls`
      : 'unlimited matching calls';
    $('#calc-tier-copy').textContent = `A $${rec.priceUsd} prepaid key holds $${rec.creditUsd.toFixed(2)} of credit (${coverage} on ${m.model}) and never expires.`;
    $('#calc-play-link').href = `/playground?model=${encodeURIComponent(m.model)}`;
    $('#calc-buy-link').href = `/buy`;
  }

  function renderTable() {
    const q = searchTerm.trim().toLowerCase();
    const evaluated = compareAllModels(models, state, eurPerUnit);
    const filtered = evaluated.filter((row) => {
      const m = models.find((x) => x.model === row.model);
      if (vendorFilter !== 'All' && row.vendor !== vendorFilter) return false;
      if (q && !row.model.toLowerCase().includes(q) && !row.vendor.toLowerCase().includes(q) && !(m?.label || '').toLowerCase().includes(q)) {
        return false;
      }
      return true;
    });

    const metric = (row) => {
      switch (sortKey) {
        case 'model': return row.model;
        case 'input': return row.isPerCall ? (row.rates.perCallUsd ?? 0) : (row.rates.inputUsdPer1M ?? 0);
        case 'output': return row.isPerCall ? (row.rates.perCallUsd ?? 0) : (row.rates.outputUsdPer1M ?? 0);
        case 'cache': return row.isPerCall ? (row.rates.perCallUsd ?? 0) : (row.rates.cacheReadUsdPer1M ?? 0);
        case 'reqSats': return row.perRequest.exactSats;
        case 'reqUsd': return row.perRequest.usd;
        case 'moUsd':
        default: return row.monthly.usd;
      }
    };

    filtered.sort((a, b) => {
      const av = metric(a);
      const bv = metric(b);
      if (typeof av === 'string') return sortAsc ? av.localeCompare(bv) : bv.localeCompare(av);
      return sortAsc ? av - bv : bv - av;
    });

    $('#matrix-count').textContent = filtered.length === models.length
      ? `${models.length} models`
      : `${filtered.length} of ${models.length} models`;

    const tbody = $('#matrix-body');
    tbody.replaceChildren(
      ...filtered.map((row) => {
        const tr = document.createElement('tr');
        if (row.model === state.model) tr.className = 'picked';
        tr.tabIndex = 0;
        tr.setAttribute('role', 'button');
        tr.setAttribute('aria-label', `Select ${row.model}`);
        const selectRow = () => {
          state.model = row.model;
          syncControlsFromState();
          syncUrl();
          renderSummary();
          renderTable();
        };
        tr.onclick = selectRow;
        tr.onkeydown = (e) => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            selectRow();
          }
        };

        const tdName = document.createElement('td');
        tdName.className = 'name';
        const code = document.createElement('code');
        code.textContent = row.model;
        tdName.append(code);
        if (row.codexOnly) {
          const b = document.createElement('span');
          b.className = 'badge';
          b.textContent = 'Codex';
          tdName.append(b);
        } else if (row.rates.discountPct && row.rates.discountPct > 0) {
          const b = document.createElement('span');
          b.className = 'badge anthropic';
          b.textContent = `-${row.rates.discountPct}%`;
          tdName.append(b);
        }

        const tdVendor = document.createElement('td');
        tdVendor.textContent = row.vendor;

        tr.append(tdName, tdVendor);

        if (row.isPerCall) {
          const tdImg = document.createElement('td');
          tdImg.colSpan = 3;
          tdImg.textContent = `${fmtUsd(row.rates.perCallUsd)} / image`;
          tr.append(tdImg);
        } else {
          const tdIn = document.createElement('td');
          tdIn.textContent = fmtUsd(row.rates.inputUsdPer1M);
          const tdOut = document.createElement('td');
          tdOut.textContent = fmtUsd(row.rates.outputUsdPer1M);
          const tdCache = document.createElement('td');
          tdCache.className = 'cached';
          tdCache.textContent = fmtUsd(row.rates.cacheReadUsdPer1M);
          tr.append(tdIn, tdOut, tdCache);
        }

        const tdReq = document.createElement('td');
        tdReq.textContent = fmtUsd(row.perRequest.usd);
        const tdSats = document.createElement('td');
        tdSats.textContent = row.perRequest.exactSats < 1
          ? `${row.perRequest.exactSats.toFixed(2)}`
          : Math.round(row.perRequest.invoiceSats).toLocaleString('en-US');
        const tdMo = document.createElement('td');
        tdMo.textContent = fmtUsd(row.monthly.usd);

        tr.append(tdReq, tdSats, tdMo);
        return tr;
      }),
    );
  }

  function update() {
    syncControlsFromState();
    syncUrl();
    renderSummary();
    renderTable();
  }

  modelSel.addEventListener('change', () => {
    state.model = modelSel.value;
    update();
  });

  $('#calc-in-slider').addEventListener('input', (e) => {
    state.promptTokens = Math.max(0, Number(e.target.value) || 0);
    update();
  });
  $('#calc-out-slider').addEventListener('input', (e) => {
    state.outputTokens = Math.max(0, Number(e.target.value) || 0);
    update();
  });
  $('#calc-cache-slider').addEventListener('input', (e) => {
    const pct = Math.min(100, Math.max(0, Number(e.target.value) || 0));
    state.cacheHitRate = pct / 100;
    update();
  });
  $('#calc-cache-toggle').addEventListener('change', (e) => {
    state.cacheEnabled = Boolean(e.target.checked);
    update();
  });

  const bindNum = (sel, field, min, max, fallback) => {
    $(sel).addEventListener('input', (e) => {
      const n = Number(e.target.value);
      if (Number.isFinite(n) && n >= min && n <= max) {
        state[field] = n;
        update();
      } else if (e.target.value === '') {
        state[field] = fallback;
      }
    });
  };
  bindNum('#calc-btc', 'btcUsd', 100, 100_000_000, DEFAULT_CALC_PARAMS.btcUsd);
  bindNum('#calc-req', 'requestsPerDay', 0, 1_000_000, DEFAULT_CALC_PARAMS.requestsPerDay);
  bindNum('#calc-days', 'daysPerMonth', 1, 31, DEFAULT_CALC_PARAMS.daysPerMonth);

  for (const btn of document.querySelectorAll('[data-in-preset]')) {
    btn.addEventListener('click', () => {
      state.promptTokens = Number(btn.dataset.inPreset);
      update();
    });
  }
  for (const btn of document.querySelectorAll('[data-out-preset]')) {
    btn.addEventListener('click', () => {
      state.outputTokens = Number(btn.dataset.outPreset);
      update();
    });
  }
  for (const btn of document.querySelectorAll('[data-cache-preset]')) {
    btn.addEventListener('click', () => {
      const pct = Number(btn.dataset.cachePreset);
      state.cacheEnabled = pct > 0;
      state.cacheHitRate = pct / 100;
      update();
    });
  }

  $('#matrix-search').addEventListener('input', (e) => {
    searchTerm = e.target.value;
    renderTable();
  });

  for (const btn of document.querySelectorAll('.sort-btn[data-sort]')) {
    btn.addEventListener('click', () => {
      const k = btn.dataset.sort;
      if (sortKey === k) sortAsc = !sortAsc;
      else {
        sortKey = k;
        sortAsc = k === 'model';
      }
      renderTable();
    });
  }

  $('#copy-share-url').addEventListener('click', (e) => {
    syncUrl();
    void copyWithFeedback(location.href, e.currentTarget, { copied: 'Link copied ✓' });
  });

  renderVendorChips();
  update();
}

if (typeof document !== 'undefined') {
  void mountCalculator();
}
