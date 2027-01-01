// Small Markdown → HTML renderer for the chat page. Model output is untrusted: every piece of text is HTML-escaped
// before any tag is added, and links are http(s) only. Covers what chat models write: fenced code, inline code,
// headings, bold/italic/strike, links, lists (nested), quotes, tables, rules. An unclosed fence (mid-stream) renders
// as code up to the end.
const ESC = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
const ESC_TEST = /[&<>"']/;
const ESC_RE = /[&<>"']/g;
export const esc = (s) => {
  const str = String(s);
  return ESC_TEST.test(str) ? str.replace(ESC_RE, (c) => ESC[c]) : str;
};

const LIST = /^(\s*)([-*+]|\d{1,9}[.)])\s+(.*)$/;
const FENCE = /^\s*(`{3,}|~{3,})\s*([\w+#.-]*)/;
const TABLE_SEP = /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/;
const HEADING_RE = /^\s{0,3}(#{1,6})\s+(.*?)\s*#*\s*$/;
const HR_RE = /^\s{0,3}([-*_])(\s*\1){2,}\s*$/;
const QUOTE_RE = /^\s{0,3}>/;
const QUOTE_STRIP_RE = /^\s{0,3}>\s?/;
const PARA_STOP_RE = /^\s{0,3}(#{1,6}\s|>)/;
const CRLF_RE = /\r\n?/g;
const INDENT_RE = /^\s*/;
const INLINE_CODE_RE = /`([^`\n]+)`/g;
const LINK_RE = /\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)/g;
const AUTOLINK_RE = /(^|[\s(])(https?:\/\/[^\s<)]+[^\s<).,;:!?'"])/g;
const BOLD_STAR_RE = /\*\*(?=\S)([^\n]*?\S)\*\*/g;
const BOLD_UNDER_RE = /__(?=\S)([^\n]*?\S)__/g;
const EM_RE = /(^|[^*\w])\*(?=\S)([^*\n]*?\S)\*(?!\w)/g;
const DEL_RE = /~~(?=\S)([^\n]*?\S)~~/g;
const CODE_PH_RE = /\u0000(\d+)\u0000/g;
const EDGE_PIPE_RE = /^\||(?<!\\)\|$/g;
const SPLIT_PIPE_RE = /(?<!\\)\|/;
const UNESC_PIPE_RE = /\\\|/g;
const DIGIT_RE = /\d/;
const THINK_RE = /^\s*<think>([\s\S]*?)(<\/think>|$)/;
const CLOSE_BACKTICK_3 = /^\s*`{3,}\s*$/;
const CLOSE_TILDE_3 = /^\s*~{3,}\s*$/;

function indent(l) {
  const len = l.length;
  if (len === 0) return 0;
  const c0 = l.charCodeAt(0);
  if (c0 > 32 && c0 < 127) return 0;
  let n = 0;
  for (let i = 0; i < len; i++) {
    const c = l.charCodeAt(i);
    if (c === 32) n++;
    else if (c === 9) n += 4;
    else if (c > 32 && c < 127) return n;
    else return l.match(INDENT_RE)[0].replace(/\t/g, '    ').length;
  }
  return n;
}

/** Inline markup of one line or paragraph (raw text in, HTML out). */
export function inline(s) {
  let codes = null;
  if (s.includes('`')) {
    codes = [];
    s = s.replace(INLINE_CODE_RE, (_, c) => `\u0000${codes.push(c) - 1}\u0000`);
  }
  s = esc(s);
  if (s.includes('http')) {
    if (s.includes('](')) {
      s = s.replace(LINK_RE, (_, t, u) => `<a href="${u}" target="_blank" rel="noopener noreferrer">${t}</a>`);
    }
    s = s.replace(AUTOLINK_RE, (_, pre, u) => `${pre}<a href="${u}" target="_blank" rel="noopener noreferrer">${u}</a>`);
  }
  if (s.includes('**')) s = s.replace(BOLD_STAR_RE, '<strong>$1</strong>');
  if (s.includes('__')) s = s.replace(BOLD_UNDER_RE, '<strong>$1</strong>');
  if (s.includes('*')) s = s.replace(EM_RE, '$1<em>$2</em>');
  if (s.includes('~~')) s = s.replace(DEL_RE, '<del>$1</del>');
  if (codes !== null && codes.length > 0) {
    s = s.replace(CODE_PH_RE, (_, i) => `<code>${esc(codes[i])}</code>`);
  }
  return s;
}

function codeBlock(lang, body) {
  return `<div class="code"><div class="code-head"><span>${esc(lang || 'code')}</span><button type="button" class="copy-code">Copy</button></div>`
    + `<pre><code>${esc(body)}</code></pre></div>`;
}

function cells(row) {
  const trimmed = row.trim();
  const stripped = trimmed.replace(EDGE_PIPE_RE, '');
  const parts = stripped.split(SPLIT_PIPE_RE);
  for (let i = 0; i < parts.length; i++) {
    const t = parts[i].trim();
    parts[i] = t.includes('\\|') ? t.replace(UNESC_PIPE_RE, '|') : t;
  }
  return parts;
}

function list(lines) {
  const base = indent(lines[0]);
  const first = lines[0].match(LIST);
  const ordered = DIGIT_RE.test(first[2]);
  const items = [];
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    const ind = indent(l);
    const m = ind <= base + 1 ? l.match(LIST) : null;
    if (m) items.push([m[3]]);
    else items[items.length - 1].push(l.slice(Math.min(ind, base + 2)));
  }
  const startNum = ordered ? parseInt(first[2], 10) : 1;
  const start = ordered && startNum !== 1 ? ` start="${startNum}"` : '';
  const tag = ordered ? 'ol' : 'ul';
  let html = `<${tag}${start}>`;
  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    const head = item[0];
    let tail = '';
    if (item.length > 1) {
      const restJoined = item.slice(1).join('\n');
      if (restJoined.trim()) tail = blocks(restJoined);
    }
    html += `<li>${inline(head)}${tail}</li>`;
  }
  return `${html}</${tag}>`;
}

/** Block markup of a whole message. */
export function blocks(src) {
  const raw = String(src);
  const lines = (raw.includes('\r') ? raw.replace(CRLF_RE, '\n') : raw).split('\n');
  const out = [];
  let i = 0;
  const len = lines.length;
  while (i < len) {
    const l = lines[i];
    if (!l.trim()) { i++; continue; }
    const c0 = l.charCodeAt(0);
    const alphaStart = (c0 >= 65 && c0 <= 90) || (c0 >= 97 && c0 <= 122);
    if (!alphaStart) {
      const f = (l.includes('`') || l.includes('~')) ? l.match(FENCE) : null;
      if (f) {
        const ch = f[1][0];
        const flen = f[1].length;
        const close = flen === 3
          ? (ch === '`' ? CLOSE_BACKTICK_3 : CLOSE_TILDE_3)
          : new RegExp('^\\s*' + ch + '{' + flen + ',}\\s*$');
        const body = [];
        i++;
        while (i < len && !close.test(lines[i])) body.push(lines[i++]);
        i++;
        out.push(codeBlock(f[2], body.join('\n')));
        continue;
      }
      const h = l.includes('#') ? l.match(HEADING_RE) : null;
      if (h) { out.push(`<h${h[1].length}>${inline(h[2])}</h${h[1].length}>`); i++; continue; }
      if (HR_RE.test(l)) { out.push('<hr>'); i++; continue; }
      if (l.includes('>') && QUOTE_RE.test(l)) {
        const q = [];
        while (i < len && QUOTE_RE.test(lines[i])) q.push(lines[i++].replace(QUOTE_STRIP_RE, ''));
        out.push(`<blockquote>${blocks(q.join('\n'))}</blockquote>`);
        continue;
      }
    }
    if (l.includes('|') && i + 1 < len && TABLE_SEP.test(lines[i + 1])) {
      const head = cells(l);
      const align = cells(lines[i + 1]).map((c) => (c.endsWith(':') ? (c.startsWith(':') ? 'center' : 'right') : ''));
      i += 2;
      const rows = [];
      while (i < len && lines[i].includes('|') && lines[i].trim()) rows.push(cells(lines[i++]));
      const td = (t, c, k) => `<${t}${align[k] ? ` style="text-align:${align[k]}"` : ''}>${inline(c ?? '')}</${t}>`;
      out.push('<div class="table"><table><thead><tr>' + head.map((c, k) => td('th', c, k)).join('') + '</tr></thead><tbody>'
        + rows.map((r) => '<tr>' + head.map((_, k) => td('td', r[k], k)).join('') + '</tr>').join('') + '</tbody></table></div>');
      continue;
    }
    const listMatch = alphaStart ? null : LIST.exec(l);
    if (listMatch) {
      const items = [];
      const firstOrdered = DIGIT_RE.test(listMatch[2]);
      const base = indent(l);
      while (i < len) {
        const x = lines[i];
        const xm = LIST.exec(x);
        // "- a" then "1. b" at the same depth: two lists
        if (items.length && xm && indent(x) <= base + 1 && DIGIT_RE.test(xm[2]) !== firstOrdered) break;
        if (xm || (x.trim() && indent(x) > 0 && items.length)) { items.push(x); i++; continue; }
        // a blank line inside the list: keep going only if the list continues after it
        if (!x.trim() && i + 1 < len && (LIST.test(lines[i + 1]) || indent(lines[i + 1]) > 1)) { items.push(''); i++; continue; }
        break;
      }
      out.push(list(items));
      continue;
    }
    const para = [];
    while (i < len) {
      const cur = lines[i];
      const trimmed = cur.trim();
      if (!trimmed) break;
      const cc = cur.charCodeAt(0);
      const curAlpha = (cc >= 65 && cc <= 90) || (cc >= 97 && cc <= 122);
      if (!curAlpha && (FENCE.test(cur) || PARA_STOP_RE.test(cur) || (para.length && LIST.test(cur)))) break;
      para.push(trimmed);
      i++;
    }
    if (!para.length) para.push(lines[i++].trim()); // never stall on a line no rule above took
    out.push(para.length === 1 ? `<p>${inline(para[0])}</p>` : `<p>${para.map(inline).join('<br>')}</p>`);
  }
  return out.join('');
}

/** Split a reply into thinking + answer when a model writes its reasoning inline as <think>…</think>. */
export function splitThink(text) {
  if (!text.includes('<think>')) return { think: '', answer: text };
  const m = text.match(THINK_RE);
  if (!m) return { think: '', answer: text };
  return { think: m[1].trim(), answer: text.slice(m[0].length).trimStart(), open: !m[2] };
}
