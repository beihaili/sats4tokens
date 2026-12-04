import { money, bonusText } from './models.js?v=20261203';
import { preferredCurrency, rememberCurrency } from './setup.js?v=20261203';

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
