import { money, bonusText } from './models.js?v=20270101';
import { preferredCurrency, rememberCurrency } from './setup.js?v=20270101';

/** Create a key (or key top-up) order and go to its checkout page. Throws the gateway's error message. */
export async function buy({ money, currency, key, ref }) {
  const r = await fetch('/api/buy', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ money, currency, key, ref }),
  });
  const order = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(order.error || `HTTP ${r.status}`);
  location.href = '/pay/' + order.id;
}

// A currency switch invalidates every button from the previous quote, including in-flight renders.
export function mountShop({ select, buttons, message, key, ref, onShop }) {
  let generation = 0;
  const allowed = [...select.options].map((o) => o.value);
  const initial = preferredCurrency(allowed);
  if (allowed.includes(initial)) select.value = initial;
  const say = (text) => { message.textContent = text; message.hidden = !text; };

  async function refresh() {
    const current = ++generation;
    const currency = select.value;
    buttons.replaceChildren();
    say('Loading amounts…');
    try {
      const response = await fetch('/api/shop?currency=' + encodeURIComponent(currency));
      const shop = await response.json();
      if (current !== generation) return;
      if (!response.ok) throw new Error(shop.error || `HTTP ${response.status}`);
      onShop?.(shop);
      if (!shop.enabled || !shop.amounts?.length) {
        return say('Sold out right now. Try another currency or check back later.');
      }
      // Show only purchasable tiers when at least one is available (don't clutter with dead sold-out buttons).
      for (const amount of shop.amounts) {
        const b = document.createElement('button');
        b.type = 'button';
        b.className = 'primary';
        const label = money(Number(amount), currency);
        const credit = Number(amount) * (1 + (shop.bonus[amount] ?? 0) / 100);
        const head = Object.assign(document.createElement('b'), { textContent: (key ? '+ ' : '') + label });
        b.append(head);
        if (!key && shop.sats?.[amount]) {
          b.append(Object.assign(document.createElement('small'), { textContent: '≈ ' + shop.sats[amount].toLocaleString('en') + ' sat' }));
        }
        const bonus = bonusText(shop, amount);
        if (key || bonus) {
          b.append(Object.assign(document.createElement(key ? 'small' : 'em'), {
            textContent: [bonus, key && money(credit, currency) + ' credit'].filter(Boolean).join(' · '),
          }));
        }
        b.onclick = async () => {
          const prevText = head.textContent;
          head.textContent = 'Creating order…';
          select.disabled = true;
          for (const button of buttons.children) button.disabled = true;
          try {
            await buy({ money: amount, currency, key, ref });
          } catch (e) {
            head.textContent = prevText;
            say(e.message);
            select.disabled = false;
            for (const button of buttons.children) button.disabled = false;
          }
        };
        buttons.append(b);
      }
      say(currency === shop.accountFiat
        ? ''
        : `Account credit in ${shop.accountFiat.toUpperCase()} · 1 ${currency.toUpperCase()} ≈ ${Number(shop.accountRate.toFixed(4))} ${shop.accountFiat.toUpperCase()}. Final quote on checkout.`);
    } catch (e) {
      if (current === generation) {
        say(e.message + ' ');
        const retry = document.createElement('button');
        retry.type = 'button';
        retry.textContent = 'Retry';
        retry.onclick = refresh;
        message.append(retry);
      }
    }
  }
  select.onchange = () => {
    rememberCurrency(select.value);
    void refresh();
  };
  void refresh();
}

/**
 * Existing-key balance lookup & top-up drawer (bookmark-loss recovery).
 * Calls POST /api/key, renders live remaining balance with safe DOM APIs, and mounts top-up tiers for the same key.
 * Never persists the raw key in localStorage, sessionStorage, or the URL query string.
 */
export function mountKeyDrawer(root) {
  if (!root || typeof document === 'undefined') return;
  const form = root.querySelector('.key-drawer-form');
  const input = root.querySelector('.key-drawer-input');
  const submitBtn = root.querySelector('.key-drawer-check');
  const statusEl = root.querySelector('.key-drawer-status');
  const resultEl = root.querySelector('.key-drawer-result');
  const metricsEl = root.querySelector('.key-drawer-metrics');
  const selectEl = root.querySelector('.key-drawer-currency');
  const amountsEl = root.querySelector('.key-drawer-amounts');
  const topupMsgEl = root.querySelector('.key-drawer-topup-msg');
  if (!form || !input || !submitBtn || !statusEl || !resultEl || !metricsEl || !selectEl || !amountsEl || !topupMsgEl) return;

  const showStatus = (text, isBad = false) => {
    statusEl.textContent = text;
    statusEl.className = isBad ? 'key-drawer-status bad' : 'key-drawer-status hint';
    statusEl.hidden = !text;
  };

  form.addEventListener('submit', async (ev) => {
    ev.preventDefault();
    const keyVal = input.value.trim();
    if (!keyVal) {
      showStatus('Paste an sk-… key first.', true);
      return;
    }
    submitBtn.disabled = true;
    submitBtn.textContent = 'Checking…';
    showStatus('Checking live balance…', false);
    resultEl.hidden = true;
    metricsEl.replaceChildren();
    amountsEl.replaceChildren();

    try {
      const r = await fetch('/api/key', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ key: keyVal }),
      });
      const data = await r.json().catch(() => ({}));
      if (!r.ok) {
        if (r.status === 404) throw new Error('Key not found in this shop. Double-check for typos or buy a new key.');
        if (r.status === 410) throw new Error('This key no longer exists.');
        throw new Error(data.error || `Could not check key (HTTP ${r.status}).`);
      }

      const fiat = data.fiat || 'eur';
      const remaining = Number(data.remaining ?? 0);
      const used = Number(data.used ?? 0);
      const exhausted = Boolean(data.exhausted) || remaining <= 0;

      const makeStat = (label, value, tone = '') => {
        const box = document.createElement('div');
        box.className = 'stat';
        const b = document.createElement('b');
        if (tone) b.className = tone;
        b.textContent = value;
        const s = document.createElement('span');
        s.textContent = label;
        box.append(b, s);
        return box;
      };

      metricsEl.replaceChildren(
        makeStat('Remaining balance', money(Math.max(0, remaining), fiat, remaining < 10 ? 3 : 2), exhausted ? 'bad' : ''),
        makeStat('Spent so far', money(Math.max(0, used), fiat, used < 10 ? 3 : 2)),
        makeStat('Key status', exhausted ? 'Exhausted' : 'Active', exhausted ? 'bad' : 'copy-feedback-ok'),
      );

      showStatus('', false);
      resultEl.hidden = false;
      const ref = typeof window !== 'undefined' && typeof window.s4tRef === 'function' ? window.s4tRef() : '';
      mountShop({
        select: selectEl,
        buttons: amountsEl,
        message: topupMsgEl,
        key: keyVal,
        ref,
      });
    } catch (e) {
      showStatus(e?.message || 'Could not reach the gateway right now.', true);
    } finally {
      submitBtn.disabled = false;
      submitBtn.textContent = 'Check balance';
    }
  });
}
