import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');
const chatHtml = fs.readFileSync(path.join(root, 'web/chat.html'), 'utf8');
const chatJs = fs.readFileSync(path.join(root, 'web/chat.js'), 'utf8');

test('chat wallet keeps the key masked in UI while providing copy controls and fallback cleanup', () => {
  // Masked hint stays in place; copy buttons exist both in wallet row and remove-key confirmation
  assert.match(chatHtml, /id="key-hint"/);
  assert.match(chatHtml, /id="key-copy"[^>]*aria-label="Copy full API key"/);
  assert.match(chatHtml, /id="forget-copy"[^>]*>Copy key</);
  assert.match(chatHtml, /\/chat\.css\?v=20261211/);
  assert.match(chatHtml, /\/chat\.js\?v=20261211/);

  // Key hint only renders the masked tail; copy buttons copy the live key via copyWithFeedback
  assert.match(chatJs, /\$\('#key-hint'\)\.textContent\s*=\s*'sk-…'\s*\+\s*key\.slice\(-4\)/);
  assert.match(chatJs, /\$\('#key-copy'\)\.onclick[\s\S]*?copyWithFeedback\(key,/);
  assert.match(chatJs, /\$\('#forget-copy'\)\.onclick[\s\S]*?copyWithFeedback\(key,/);
  assert.match(chatJs, /clearKeyCopyFallback/);
});
