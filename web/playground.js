import { fmtSats, fmtUsd } from '/calc-core.js?v=20270101';
import {
  PLAYGROUND_PRESETS,
  PLAYGROUND_PROTOCOLS,
  buildPaymentWalkthrough,
  buildPlaygroundRequest,
  buildPlaygroundSnippets,
  simulatePlaygroundResponse,
} from '/playground-core.js?v=20270101';
import { copyWithFeedback } from '/setup.js?v=20270101';

const $ = (s) => document.querySelector(s);

export async function mountPlayground() {
  const modelSel = $('#pg-model');
  if (!modelSel) return;

  const catalog = await fetch('/catalog.json?v=20270101').then((r) => r.json());
  const models = catalog.models || [];
  const countEl = $('#pg-model-count');
  if (countEl && models.length) countEl.textContent = String(models.length);
  const byId = new Map(models.map((m) => [m.model, m]));

  const urlModel = new URLSearchParams(location.search).get('model');
  const initialPreset = PLAYGROUND_PRESETS[0];

  const state = {
    protocol: initialPreset.protocol,
    model: urlModel && byId.has(urlModel) ? urlModel : initialPreset.model,
    system: initialPreset.system,
    prompt: initialPreset.prompt,
    promptPrefixTokens: initialPreset.promptPrefixTokens,
    maxTokens: initialPreset.maxTokens,
    temperature: initialPreset.temperature,
    cacheEnabled: initialPreset.cacheEnabled,
    btcUsd: catalog.defaultBtcUsd || 96_000,
    usdPerEur: catalog.defaultUsdPerEur || 1.07,
    origin: location.origin && location.origin !== 'null' ? location.origin : 'https://sats4tokens.com',
    lang: 'curl',
    payMethod: 'lightning',
  };

  let streamTimer = 0;
  let lastSim = null;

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

  function renderProtocols() {
    $('#pg-protocols').replaceChildren(
      ...PLAYGROUND_PROTOCOLS.map((p) => {
        const b = document.createElement('button');
        b.type = 'button';
        b.role = 'tab';
        b.className = 'pg-proto-btn' + (state.protocol === p.id ? ' on' : '');
        b.setAttribute('aria-selected', String(state.protocol === p.id));
        const title = document.createElement('b');
        title.textContent = p.label;
        const pathEl = document.createElement('small');
        pathEl.className = 'mono';
        pathEl.textContent = p.path;
        b.append(title, pathEl);
        b.onclick = () => {
          state.protocol = p.id;
          renderProtocols();
          runSimulation(false);
        };
        return b;
      }),
    );
  }

  function renderPresets() {
    $('#pg-presets').replaceChildren(
      ...PLAYGROUND_PRESETS.map((preset) => {
        const b = document.createElement('button');
        b.type = 'button';
        b.className = 'guide-chip';
        b.textContent = preset.name;
        b.onclick = () => {
          state.protocol = preset.protocol;
          state.model = byId.has(preset.model) ? preset.model : state.model;
          state.system = preset.system;
          state.prompt = preset.prompt;
          state.promptPrefixTokens = preset.promptPrefixTokens;
          state.maxTokens = preset.maxTokens;
          state.temperature = preset.temperature;
          state.cacheEnabled = preset.cacheEnabled;
          syncInputs();
          renderProtocols();
          runSimulation(true);
        };
        return b;
      }),
    );
  }

  function syncInputs() {
    modelSel.value = state.model;
    $('#pg-prefix-tokens').value = String(state.promptPrefixTokens);
    $('#pg-max-tokens').value = String(state.maxTokens);
    $('#pg-temp').value = String(state.temperature);
    $('#pg-system').value = state.system;
    $('#pg-prompt').value = state.prompt;
    $('#pg-cache-toggle').checked = state.cacheEnabled;
  }

  function renderSnippets(catalogModel) {
    const snippets = buildPlaygroundSnippets(state, catalogModel);
    for (const btn of document.querySelectorAll('#pg-lang-tabs [data-lang]')) {
      const on = btn.dataset.lang === state.lang;
      btn.classList.toggle('on', on);
      btn.setAttribute('aria-selected', String(on));
    }
    const text = snippets[state.lang] || snippets.curl;
    const area = $('#pg-snippet-code');
    area.value = text;
    area.rows = Math.min(22, Math.max(8, text.split('\n').length + 1));
  }

  function renderWalkthrough(sim) {
    for (const btn of document.querySelectorAll('#pg-pay-tabs [data-pay]')) {
      const on = btn.dataset.pay === state.payMethod;
      btn.classList.toggle('on', on);
      btn.setAttribute('aria-selected', String(on));
    }
    const walk = buildPaymentWalkthrough(state.payMethod, sim);
    $('#pg-walk-summary').textContent = walk.summary;
    $('#pg-walk-steps').replaceChildren(
      ...walk.steps.map((step) => {
        const box = document.createElement('div');
        box.className = 'guide-step-box';
        const h = document.createElement('h4');
        h.textContent = step.title;
        const reqLbl = document.createElement('p');
        reqLbl.className = 'hint';
        reqLbl.textContent = 'Request';
        const reqPre = document.createElement('pre');
        reqPre.className = 'pg-wire-pre';
        reqPre.textContent = step.request;
        const resLbl = document.createElement('p');
        resLbl.className = 'hint';
        resLbl.textContent = 'Response';
        const resPre = document.createElement('pre');
        resPre.className = 'pg-wire-pre';
        resPre.textContent = step.response;
        box.append(h, reqLbl, reqPre, resLbl, resPre);
        return box;
      }),
    );
  }

  function playSseChunks(chunks) {
    clearTimeout(streamTimer);
    const box = $('#pg-stream-preview');
    box.hidden = false;
    box.replaceChildren();
    let idx = 0;
    const pushNext = () => {
      if (idx >= chunks.length) return;
      const line = document.createElement('div');
      line.className = 'pg-sse-line mono';
      line.textContent = `data: ${chunks[idx].data}`;
      box.append(line);
      box.scrollTop = box.scrollHeight;
      idx++;
      if (idx < chunks.length) {
        streamTimer = setTimeout(pushNext, 70);
      }
    };
    pushNext();
  }

  function runSimulation(animateSse = false) {
    clearTimeout(streamTimer);
    const catalogModel = byId.get(state.model) ?? models[0];
    const req = buildPlaygroundRequest(state, catalogModel);
    const sim = simulatePlaygroundResponse(state, catalogModel);
    lastSim = sim;

    $('#pg-endpoint-badge').textContent = `${req.method} ${req.endpointPath}`;
    $('#pg-req-json').value = req.bodyJson;
    $('#pg-warn').textContent = req.warnings.join(' ');
    $('#pg-warn').hidden = req.warnings.length === 0;

    $('#pg-status-pill').textContent = `${sim.status} OK · ${sim.telemetry.ttftMs}ms TTFT`;
    $('#pg-telemetry').replaceChildren(
      ...Object.entries({
        Input: `${sim.telemetry.inputTokens.toLocaleString('en-US')} tok`,
        Cached: `${sim.telemetry.cachedTokens.toLocaleString('en-US')} tok (${sim.telemetry.cacheHitPct}%)`,
        Output: `${sim.telemetry.outputTokens.toLocaleString('en-US')} tok`,
        Total: `${sim.telemetry.totalMs} ms`,
      }).map(([k, v]) => {
        const span = document.createElement('span');
        span.className = 'guide-pill';
        span.textContent = `${k}: ${v}`;
        return span;
      }),
    );

    const isSse = state.protocol === 'sse';
    $('#pg-replay-sse').hidden = !isSse;
    if (isSse) {
      if (animateSse) {
        playSseChunks(sim.chunks);
      } else {
        const box = $('#pg-stream-preview');
        box.hidden = false;
        box.replaceChildren(
          ...sim.chunks.map((c) => {
            const line = document.createElement('div');
            line.className = 'pg-sse-line mono';
            line.textContent = `data: ${c.data}`;
            return line;
          }),
        );
      }
    } else {
      $('#pg-stream-preview').hidden = true;
    }

    $('#pg-resp-json').value = sim.responseJson;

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
    const callsDollar = Number.isFinite(sim.cost.perRequest.callsPerDollar)
      ? sim.cost.perRequest.callsPerDollar.toLocaleString('en-US')
      : '∞';
    $('#pg-cost-stats').replaceChildren(
      tile(fmtUsd(sim.cost.perRequest.usd), 'USDC / USDT this call'),
      tile(fmtSats(sim.cost.perRequest.exactSats, sim.cost.perRequest.invoiceSats), 'Lightning / Cashu'),
      tile(fmtUsd(sim.cost.perRequest.cacheSavingsUsd), `${Math.round(sim.cost.perRequest.cacheSavingsPct)}% cache savings`),
      tile(callsDollar, 'calls per $1 key'),
    );

    const kv = document.createElement('div');
    kv.className = 'guide-kv';
    for (const [label, val, note] of [
      ['Uncached input', fmtUsd(sim.cost.perRequest.inputCostUsd), `${sim.cost.tokens.uncachedTokens.toLocaleString('en-US')} tok`],
      ['Cache read', fmtUsd(sim.cost.perRequest.cacheReadCostUsd), `${sim.cost.tokens.cachedTokens.toLocaleString('en-US')} tok`],
      ['Output', fmtUsd(sim.cost.perRequest.outputCostUsd), `${sim.cost.tokens.outputTokens.toLocaleString('en-US')} tok`],
    ]) {
      const row = document.createElement('div');
      row.className = 'guide-kv-row';
      const sp = document.createElement('span');
      sp.textContent = label;
      const cd = document.createElement('code');
      cd.textContent = val;
      const nt = document.createElement('span');
      nt.className = 'muted small';
      nt.textContent = note;
      row.append(sp, cd, nt);
      kv.append(row);
    }
    $('#pg-cost-breakdown').replaceChildren(kv);

    $('#pg-calc-link').href = `/calculator?model=${encodeURIComponent(state.model)}&in=${sim.telemetry.inputTokens}&out=${sim.telemetry.outputTokens}&cacheOn=${state.cacheEnabled ? '1' : '0'}&cache=85`;

    renderSnippets(catalogModel);
    renderWalkthrough(sim);
  }

  modelSel.addEventListener('change', () => {
    state.model = modelSel.value;
    runSimulation(false);
  });
  $('#pg-prefix-tokens').addEventListener('input', (e) => {
    const n = Number(e.target.value);
    if (Number.isFinite(n) && n >= 0) {
      state.promptPrefixTokens = Math.min(500_000, Math.round(n));
      runSimulation(false);
    }
  });
  $('#pg-max-tokens').addEventListener('input', (e) => {
    const n = Number(e.target.value);
    if (Number.isFinite(n) && n >= 16) {
      state.maxTokens = Math.min(32_768, Math.round(n));
      runSimulation(false);
    }
  });
  $('#pg-temp').addEventListener('input', (e) => {
    const n = Number(e.target.value);
    if (Number.isFinite(n) && n >= 0 && n <= 2) {
      state.temperature = n;
      runSimulation(false);
    }
  });
  $('#pg-system').addEventListener('input', (e) => {
    state.system = e.target.value;
    runSimulation(false);
  });
  $('#pg-prompt').addEventListener('input', (e) => {
    state.prompt = e.target.value;
    runSimulation(false);
  });
  $('#pg-cache-toggle').addEventListener('change', (e) => {
    state.cacheEnabled = Boolean(e.target.checked);
    runSimulation(false);
  });

  $('#pg-run-btn').addEventListener('click', () => runSimulation(true));
  $('#pg-replay-sse').addEventListener('click', () => {
    if (lastSim) playSseChunks(lastSim.chunks);
  });

  for (const btn of document.querySelectorAll('#pg-lang-tabs [data-lang]')) {
    btn.addEventListener('click', () => {
      state.lang = btn.dataset.lang;
      renderSnippets(byId.get(state.model) ?? models[0]);
    });
  }
  for (const btn of document.querySelectorAll('#pg-pay-tabs [data-pay]')) {
    btn.addEventListener('click', () => {
      state.payMethod = btn.dataset.pay;
      if (lastSim) renderWalkthrough(lastSim);
    });
  }

  $('#pg-copy-snippet').addEventListener('click', (e) => void copyWithFeedback($('#pg-snippet-code'), e.currentTarget));
  for (const btn of document.querySelectorAll('[data-copy-el]')) {
    btn.addEventListener('click', () => {
      const target = document.getElementById(btn.dataset.copyEl);
      if (target) void copyWithFeedback(target, btn);
    });
  }

  syncInputs();
  renderProtocols();
  renderPresets();
  runSimulation(false);
}

void mountPlayground();
