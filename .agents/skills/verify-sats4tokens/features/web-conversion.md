# Feature Checklist: Web Conversion & Visual QA

- [ ] **Root `/` (`web/chat.html`, `web/chat.js`)**: hero, sidebar, `<title>`, and top-up dialog lead with Base/Solana USDC, Tron TRC-20 USDT, Lightning, and Cashu (`$1 / €1`).
- [ ] **Checkout `/pay/:id` (`web/checkout.html`, `src/gateway-server.ts`)**: `<h1>` lists USDC, USDT, Lightning, and Cashu; default tab is `stable` when stablecoin rails are enabled (`CHECKOUT_TAB`).
- [ ] **Landing `/claude-code-bitcoin`**: displays clean `web/demo-poster.jpg` (zero `demo.mp4` reference).
- [ ] **Unified cache-busting**: every `?v=YYYYMMDD` across `web/*.html` and `web/*.js` matches a single release tag.
- [ ] **24-cell browser matrix**: `/`, `/buy`, `/guide`, `/claude-code-bitcoin`, `/network`, `/pay/<orderId>` pass `1440×900` & `390×844` × `light` & `dark` with `0` console errors, `0` local 4xx/5xx, `0` broken images, and `0px` horizontal overflow.
