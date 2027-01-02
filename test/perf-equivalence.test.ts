import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
// @ts-expect-error -- untyped browser ESM module
import { blocks, esc, inline, splitThink } from '../web/md.js';
import { anonymize, family, providerKey, type RawAbility, type RawChannel } from '../src/upstreams.ts';
import { dayOf, Funnel } from '../src/funnel.ts';
import { checkSubmit, emptyLedger, findKeyOrder, Ledger, makeKeyOrder, makeOrder } from '../src/ledger.ts';

function naiveMdInline(s: string): string {
  const map: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
  const e = (x: string) => String(x).replace(/[&<>"']/g, (c) => map[c]);
  const codes: string[] = [];
  s = s.replace(/`([^`\n]+)`/g, (_, c) => `\u0000${codes.push(c) - 1}\u0000`);
  s = e(s);
  s = s.replace(/\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)/g, (_, t, u) => `<a href="${u}" target="_blank" rel="noopener noreferrer">${t}</a>`);
  s = s.replace(/(^|[\s(])(https?:\/\/[^\s<)]+[^\s<).,;:!?'"])/g, (_, pre, u) => `${pre}<a href="${u}" target="_blank" rel="noopener noreferrer">${u}</a>`);
  s = s.replace(/\*\*(?=\S)([^\n]*?\S)\*\*/g, '<strong>$1</strong>');
  s = s.replace(/__(?=\S)([^\n]*?\S)__/g, '<strong>$1</strong>');
  s = s.replace(/(^|[^*\w])\*(?=\S)([^*\n]*?\S)\*(?!\w)/g, '$1<em>$2</em>');
  s = s.replace(/~~(?=\S)([^\n]*?\S)~~/g, '<del>$1</del>');
  return s.replace(/\u0000(\d+)\u0000/g, (_, i) => `<code>${e(codes[Number(i)])}</code>`);
}

function naiveAnonymize(channels: RawChannel[], abilities: RawAbility[], group: string, now: number) {
  const letters = (i: number): string =>
    i < 26 ? String.fromCharCode(65 + i) : letters(Math.floor(i / 26) - 1) + letters(i % 26);
  const mine = abilities.filter((a) => a.group === group);
  const byId = new Map(channels.map((c) => [c.id, c]));
  const used = [...new Set(mine.map((a) => a.channel))].filter((id) => byId.has(id)).sort((a, b) => a - b);
  const provOf = new Map<string, string>();
  const providers: Array<{ name: string; nodes: any[] }> = [];
  const nodeOf = new Map<number, any>();
  for (const id of used) {
    const c = byId.get(id)!;
    const key = providerKey(c.host);
    if (!provOf.has(key)) {
      provOf.set(key, letters(provOf.size));
      providers.push({ name: provOf.get(key)!, nodes: [] });
    }
    const p = providers.find((x) => x.name === provOf.get(key))!;
    const models = [...new Set(mine.filter((a) => a.channel === id).map((a) => a.model))].sort();
    const node = {
      name: p.name + (p.nodes.length + 1),
      provider: p.name,
      channel: id,
      active: c.status === 1,
      latencyMs: c.latencyMs && c.latencyMs > 0 ? c.latencyMs : undefined,
      families: [...new Set(models.map(family))].sort(),
      models,
    };
    p.nodes.push(node);
    nodeOf.set(id, node);
  }
  const routes: Record<string, any> = {};
  for (const model of [...new Set(mine.map((a) => a.model))].sort()) {
    const cands = mine
      .filter((a) => a.model === model && Boolean(a.enabled) && nodeOf.get(a.channel)?.active)
      .map((a) => byId.get(a.channel)!);
    if (!cands.length) continue;
    const prios = [...new Set(cands.map((c) => c.priority))].sort((a, b) => b - a);
    routes[model] = prios.map((p) => {
      const tier = cands.filter((c) => c.priority === p);
      const sum = tier.reduce((s, c) => s + c.weight, 0);
      return tier.map((c) => ({ node: nodeOf.get(c.id)!.name, share: sum ? c.weight / sum : 1 / tier.length }));
    });
  }
  return { generatedAt: now, group, providers, routes };
}

describe('perf equivalence: upstreams, md, funnel, and ledger fast paths', () => {
  it('anonymize matches naive reference bit-for-bit across active/inactive/duplicate abilities', () => {
    const channels: RawChannel[] = [
      { id: 10, status: 1, host: 'api.alpha.example.com:443', priority: 20, weight: 3, latencyMs: 110 },
      { id: 12, status: 1, host: 'edge.alpha.example.com', priority: 20, weight: 1, latencyMs: null },
      { id: 15, status: 2, host: 'api.beta.example.com', priority: 30, weight: 5, latencyMs: 80 },
      { id: 20, status: 1, host: '198.51.100.7:8443', priority: 10, weight: 0, latencyMs: 0 },
    ];
    const abilities: RawAbility[] = [
      { group: 'default', model: 'claude-sonnet-5', channel: 10, enabled: 1 },
      { group: 'default', model: 'claude-sonnet-5', channel: 12, enabled: true },
      { group: 'default', model: 'claude-sonnet-5', channel: 15, enabled: true },
      { group: 'default', model: 'gpt-6-sol', channel: 20, enabled: true },
      { group: 'default', model: 'gpt-6-sol', channel: 10, enabled: false },
      { group: 'default', model: 'orphan-model', channel: 999, enabled: true },
      { group: 'other', model: 'gpt-6-sol', channel: 12, enabled: true },
    ];
    const now = 1_766_700_000_000;
    assert.deepEqual(anonymize(channels, abilities, 'default', now), naiveAnonymize(channels, abilities, 'default', now));
  });

  it('web/md.js esc, inline, blocks, and splitThink preserve exact output parity', () => {
    const samples = [
      'plain text without markup 123',
      'HTML <script>&"\'</script>',
      'Mix *__bold-em__* and **star** and ~~del~~ and `code_1`',
      'Link [site](https://example.com/a) and bare https://example.com/b.',
      'Code `*not-em*` then *real-em*',
    ];
    for (const s of samples) {
      assert.equal(inline(s), naiveMdInline(s));
    }
    assert.equal(esc('clean'), 'clean');
    assert.equal(esc('a<b>&"c"\''), 'a&lt;b&gt;&amp;&quot;c&quot;&#39;');
    const doc = [
      '<think>internal</think>',
      '# Title',
      '',
      'Alpha line one',
      'Beta line two',
      '',
      '| A | B |',
      '| :--- | ---: |',
      '| x\\|y | **z** |',
      '',
      '- item 1',
      '  - nested',
      '1. ordered',
      '',
      '> quote',
      '',
      '```js',
      'const a = 1 < 2;',
      '```',
      '',
      '---',
    ].join('\r\n');
    const sp = splitThink(doc);
    assert.equal(sp.think, 'internal');
    const html = blocks(sp.answer);
    assert.ok(html.includes('<h1>Title</h1>'));
    assert.ok(html.includes('<p>Alpha line one<br>Beta line two</p>'));
    assert.ok(html.includes('<td>x|y</td>'));
    assert.ok(html.includes('<ul><li>item 1<ul><li>nested</li></ul></li></ul>'));
    assert.ok(html.includes('<ol><li>ordered</li></ol>'));
    assert.ok(html.includes('<blockquote><p>quote</p></blockquote>'));
    assert.ok(html.includes('<pre><code>const a = 1 &lt; 2;</code></pre>'));
    assert.ok(html.includes('<hr>'));
  });

  it('Funnel dayOf cache, report, and methods match exact UTC day boundaries', () => {
    const now = Date.UTC(2026, 11, 26, 12, 0, 0);
    assert.equal(dayOf(now), '2026-12-26');
    assert.equal(dayOf(Date.UTC(2026, 11, 26, 23, 59, 59)), '2026-12-26');
    assert.equal(dayOf(Date.UTC(2026, 11, 25, 0, 0, 0)), '2026-12-25');
    assert.throws(() => dayOf(NaN));

    const f = new Funnel('/tmp/nonexistent-funnel-equiv-test.json');
    f.hit('x', true, now);
    f.hit('x', false, now);
    const o1 = makeKeyOrder('10', { fiat: 'usd', btcPrice: 95000, now, ttlMs: 3600_000 });
    o1.ref = 'x';
    o1.state = 'PAID';
    o1.quote = { id: 'q1', request: 'lnbc1' };
    o1.paid = { at: now, via: 'lightning', sats: o1.sats, fee: 0 };
    const o2 = makeKeyOrder('5', { fiat: 'usd', btcPrice: 95000, now: now - 10 * 86_400_000, ttlMs: 3600_000 });
    o2.state = 'PAID';
    o2.paid = { at: now - 10 * 86_400_000, via: 'cashu', sats: o2.sats, fee: 0 };

    const rep = f.report([o1, o2], 3, now);
    assert.equal(rep.length, 1);
    assert.deepEqual(rep[0], { day: '2026-12-26', ref: 'x', views: 2, visitors: 1, setupCopies: 0, orders: 1, paid: 1, money: 10 });
    const meth = f.methods([o1, o2], 3, now);
    assert.deepEqual(meth, [{ via: 'lightning', picked: 1, paid: 1, money: 10 }]);
  });

  it('Ledger WeakMap index stays exact across append, lazy apiKey attachment, and array splice', () => {
    const data = emptyLedger();
    const p1 = { pid: '1', type: 'alipay', out_trade_no: 'T1', notify_url: 'https://example.com/n', name: 'N', money: '5.00' };
    assert.equal(checkSubmit(data, p1, '1').kind, 'new');
    const o1 = makeOrder(p1, { fiat: 'usd', btcPrice: 95000, now: 1_766_700_000_000, ttlMs: 60_000 });
    data.orders.push(o1);
    assert.equal(checkSubmit(data, p1, '1').kind, 'existing');

    // Key order indexed BEFORE apiKey is attached must be found AFTER apiKey is lazily attached
    const ko = makeKeyOrder('10', { fiat: 'usd', btcPrice: 95000, now: 1_766_700_000_000, ttlMs: 60_000 });
    data.orders.push(ko);
    assert.equal(findKeyOrder(data, 'sk-lazykey12345678'), undefined);
    ko.apiKey = { key: 'sk-lazykey12345678', baseUrl: 'https://example.com/v1', tokenId: 7 };
    assert.equal(findKeyOrder(data, 'sk-lazykey12345678')?.id, ko.id);
    assert.equal(findKeyOrder(data, 'lazykey12345678')?.id, ko.id);

    // Splicing the array invalidates the cache safely
    data.orders.splice(0, 1);
    assert.equal(checkSubmit(data, p1, '1').kind, 'new');
    const l = new Ledger('/tmp/nonexistent-ledger-equiv-test.json');
    l.data = data;
    assert.equal(l.order(ko.id)?.id, ko.id);
    assert.equal(l.order(o1.id), undefined);
  });
});
