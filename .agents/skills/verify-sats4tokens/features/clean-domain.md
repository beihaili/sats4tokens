# Feature Checklist: Clean-Domain Hygiene

- [ ] **Binary media assets**: `web/og-card.png`, `web/demo-poster.jpg`, `docs/images/1-cover.png`, `2-flow.png`, `3-keypage.png`, `5-arch.png` visually inspected; zero unrelated third-party brand domains or maintainer handles, zero local workstation paths, zero `€1`-only pricing copy, zero stale model names or old test counts; `web/demo.mp4` absent.
- [ ] **Tracked skill & test hygiene**: zero hardcoded local filesystem home paths or private brand/handle literals across `.agents/skills/` and `test/`; optional `CLEAN_DOMAIN_EXTRA_DENYLIST` comma-separated denylist checks pass cleanly when configured.
- [ ] **Public docs & guide**: `docs/apps.md` contains zero `relayups` references; `web/guide.html` contains zero `sats4tokens.example` fallbacks; `/guide/zh`, `/apps/zh`, `/guide-zh.html` redirect `302 /guide`.
- [ ] **Public JS hygiene**: `web/guide.js` contains zero dead Chinese strings; `web/models.js` contains zero internal upstream codenames; copy drift (`claim.js`, `index.html`, `network.js`, `home.js`) resolved.
- [ ] **Secrets check**: zero API keys, tokens, personal emails, production IPs, or tunnel UUIDs in repo files or verification reports.
