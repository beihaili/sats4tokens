// Small Markdown → HTML renderer for the chat page. Model output is untrusted: every piece of text is HTML-escaped
// before any tag is added, and links are http(s) only. Covers what chat models write: fenced code, inline code,
// headings, bold/italic/strike, links, lists (nested), quotes, tables, rules. An unclosed fence (mid-stream) renders
// as code up to the end.
const ESC = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
export const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ESC[c]);

const LIST = /^(\s*)([-*+]|\d{1,9}[.)])\s+(.*)$/;
const FENCE = /^\s*(`{3,}|~{3,})\s*([\w+#.-]*)/;
const TABLE_SEP = /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/;
const indent = (l) => l.match(/^\s*/)[0].replace(/\t/g, '    ').length;

/** Inline markup of one line or paragraph (raw text in, HTML out). */
export function inline(s) {
  const codes = [];
  s = s.replace(/`([^`\n]+)`/g, (_, c) => `\u0000${codes.push(c) - 1}\u0000`);
  s = esc(s);
  s = s.replace(/\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)/g, (_, t, u) => `<a href="${u}" target="_blank" rel="noopener noreferrer">${t}</a>`);
  s = s.replace(/(^|[\s(])(https?:\/\/[^\s<)]+[^\s<).,;:!?'"])/g, (_, pre, u) => `${pre}<a href="${u}" target="_blank" rel="noopener noreferrer">${u}</a>`);
  s = s.replace(/\*\*(?=\S)([^\n]*?\S)\*\*/g, '<strong>$1</strong>');
  s = s.replace(/__(?=\S)([^\n]*?\S)__/g, '<strong>$1</strong>');
  s = s.replace(/(^|[^*\w])\*(?=\S)([^*\n]*?\S)\*(?!\w)/g, '$1<em>$2</em>');
  s = s.replace(/~~(?=\S)([^\n]*?\S)~~/g, '<del>$1</del>');
  return s.replace(/\u0000(\d+)\u0000/g, (_, i) => `<code>${esc(codes[i])}</code>`);
}

function codeBlock(lang, body) {
  return `<div class="code"><div class="code-head"><span>${esc(lang || 'code')}</span><button type="button" class="copy-code">Copy</button></div>`
    + `<pre><code>${esc(body)}</code></pre></div>`;
}

function cells(row) {
  return row.trim().replace(/^\|/, '').replace(/(?<!\\)\|$/, '').split(/(?<!\\)\|/).map((c) => c.trim().replace(/\\\|/g, '|'));
}

function list(lines) {
  const base = indent(lines[0]);
  const first = lines[0].match(LIST);
  const ordered = /\d/.test(first[2]);
  const items = [];
  for (const l of lines) {
    const m = l.match(LIST);
    if (m && indent(l) <= base + 1) items.push([m[3]]);
    else items[items.length - 1].push(l.slice(Math.min(indent(l), base + 2)));
  }
  const start = ordered && parseInt(first[2], 10) !== 1 ? ` start="${parseInt(first[2], 10)}"` : '';
  const tag = ordered ? 'ol' : 'ul';
  return `<${tag}${start}>` + items.map(([head, ...rest]) => {
    const tail = rest.join('\n').trim() ? blocks(rest.join('\n')) : '';
    return `<li>${inline(head)}${tail}</li>`;
  }).join('') + `</${tag}>`;
}

/** Block markup of a whole message. */
export function blocks(src) {
  const lines = String(src).replace(/\r\n?/g, '\n').split('\n');
  const out = [];
  let i = 0;
  while (i < lines.length) {
    const l = lines[i];
    if (!l.trim()) { i++; continue; }
    const f = l.match(FENCE);
    if (f) {
      const close = new RegExp('^\\s*' + f[1][0] + '{' + f[1].length + ',}\\s*$');
      const body = [];
      i++;
      while (i < lines.length && !close.test(lines[i])) body.push(lines[i++]);
      i++;
      out.push(codeBlock(f[2], body.join('\n')));
      continue;
    }
    const h = l.match(/^\s{0,3}(#{1,6})\s+(.*?)\s*#*\s*$/);
    if (h) { out.push(`<h${h[1].length}>${inline(h[2])}</h${h[1].length}>`); i++; continue; }
    if (/^\s{0,3}([-*_])(\s*\1){2,}\s*$/.test(l)) { out.push('<hr>'); i++; continue; }
    if (/^\s{0,3}>/.test(l)) {
      const q = [];
      while (i < lines.length && /^\s{0,3}>/.test(lines[i])) q.push(lines[i++].replace(/^\s{0,3}>\s?/, ''));
      out.push(`<blockquote>${blocks(q.join('\n'))}</blockquote>`);
      continue;
    }
    if (l.includes('|') && i + 1 < lines.length && TABLE_SEP.test(lines[i + 1])) {
      const head = cells(l);
      const align = cells(lines[i + 1]).map((c) => (c.endsWith(':') ? (c.startsWith(':') ? 'center' : 'right') : ''));
      i += 2;
      const rows = [];
      while (i < lines.length && lines[i].includes('|') && lines[i].trim()) rows.push(cells(lines[i++]));
      const td = (t, c, k) => `<${t}${align[k] ? ` style="text-align:${align[k]}"` : ''}>${inline(c ?? '')}</${t}>`;
      out.push('<div class="table"><table><thead><tr>' + head.map((c, k) => td('th', c, k)).join('') + '</tr></thead><tbody>'
        + rows.map((r) => '<tr>' + head.map((_, k) => td('td', r[k], k)).join('') + '</tr>').join('') + '</tbody></table></div>');
      continue;
    }
    if (LIST.test(l)) {
      const items = [];
      const kind = (x) => /\d/.test(x.match(LIST)[2]);
      const base = indent(l);
      while (i < lines.length) {
        const x = lines[i];
        // "- a" then "1. b" at the same depth: two lists
        if (items.length && LIST.test(x) && indent(x) <= base + 1 && kind(x) !== kind(l)) break;
        if (LIST.test(x) || (x.trim() && indent(x) > 0 && items.length)) { items.push(x); i++; continue; }
        // a blank line inside the list: keep going only if the list continues after it
        if (!x.trim() && i + 1 < lines.length && (LIST.test(lines[i + 1]) || indent(lines[i + 1]) > 1)) { items.push(''); i++; continue; }
        break;
      }
      out.push(list(items));
      continue;
    }
    const para = [];
    while (i < lines.length && lines[i].trim() && !FENCE.test(lines[i]) && !/^\s{0,3}(#{1,6}\s|>)/.test(lines[i])
      && !(para.length && LIST.test(lines[i]))) para.push(lines[i++].trim());
    if (!para.length) para.push(lines[i++].trim()); // never stall on a line no rule above took
    out.push(`<p>${para.map(inline).join('<br>')}</p>`);
  }
  return out.join('');
}

/** Split a reply into thinking + answer when a model writes its reasoning inline as <think>…</think>. */
export function splitThink(text) {
  const m = text.match(/^\s*<think>([\s\S]*?)(<\/think>|$)/);
  if (!m) return { think: '', answer: text };
  return { think: m[1].trim(), answer: text.slice(m[0].length).trimStart(), open: !m[2] };
}
