# Sharabia Store — Fixes Implementation Plan

Plan derived from the project review. Goal: take the store from a working MVP to a
production-safe state, in phases that can each be merged, deployed, and rolled back
independently. Nothing in this plan changes behavior silently — the three product
decisions in §1 are confirmed first.

**Estimated total effort:** ~4–6 focused developer-days, plus one business-sign-off
checkpoint (§1) before Phase 2/3 work starts.

---

## 1. Decisions to confirm before starting (Phase 0 gate)

| # | Decision | Recommendation | Why / trade-off |
|---|----------|----------------|-----------------|
| D1 | Stripe: remove or revive? | ✅ **DECIDED (2026-12-13): Remove it.** Checkout is WhatsApp/COD-only in practice; the code charges USD against EGP prices and is unreachable from the frontend. Phase 3 executes the removal path. | If Stripe is ever revived, it returns as a new, separately-planned feature — the current half-state must not remain in prod. |
| D2 | Canonical WhatsApp number | ✅ **DECIDED (2026-12-13): `201121193709`** is the single store number everywhere. Phase 5 sets it as the `VITE_WHATSAPP_NUMBER` default and replaces the other two numbers in code. | Every wrong number loses customers silently — this was confirmed by the owner, no longer an open question. |
| D3 | When is stock reserved? | ✅ **DECIDED (2026-12-13): Reserve at order creation**, with atomic conditional decrements; release on `failed`. Alternative (reserve at approval) risks overselling pending orders. | Reservation at creation matches current code intent and prevents oversell; downside is abandoned orders hold stock until admin marks them failed. |
| D4 | Guest order-access method | **Per-order access token** (random token, stored SHA-256-hashed on the order, returned once at creation). Frontend keeps it in `sessionStorage`. | Lets guests view the success page without exposing PII publicly; better than leaking the order via URL query params. |
| D5 | JWT storage | **Keep `localStorage` for now**, revisit httpOnly cookies later (Phase 8, optional). Same-origin Vercel deployment makes cookies feasible, but it is a bigger refactor (CSRF, refresh flow) than the rest of this plan combined. | Documented residual risk; not a blocker. |

**Gate rule:** ✅ D1–D3 answered 2026-12-13 (see Appendix decision log) — Phase 2
and Phase 3 are unblocked. D4/D5 default to the recommendations above unless
objected; neither blocks Phase 0/1.

---

## 2. Phase 0 — Safety baseline (½ day)

*Purpose: make every later phase reversible and verifiable.*

| Task | Files / actions | Acceptance |
|------|----------------|------------|
| 0.1 Record D1–D3 decisions | This file, §10 | Decisions written down |
| 0.2 Branch strategy | One branch per phase (`fix/phase-N-…`), PR per phase | Each phase independently revertible |
| 0.3 DB backup | MongoDB Atlas snapshot / `mongodump` of prod cluster before Phase 2 | Restore tested or at least dump verified |
| 0.4 Inventory & order audit script | New `backend/src/utils/auditStock.js` (read-only): list products with `stock < 0`, orders in `failed` whose stock was never restored, count of orders per status | Run report saved; known-bad data quantified before touching lifecycle logic |
| 0.5 Baseline verification | `npm run build` (frontend), `node --check` all backend files, smoke-test current behavior (register → order → admin status change) and note results | Green baseline recorded so regressions are visible |

---

## 3. Phase 1 — Critical security (1 day) · depends on: Phase 0

### 1a. Fail-closed JWT secret + rotation

| Task | Files / actions |
|------|-----------------|
| Create central env module that throws at boot if `JWT_SECRET` missing or < 32 chars (also validates `MONGODB_URI`; in production also `CLIENT_URL`) | New `backend/src/config/env.js`; call it first in `backend/src/server.js` |
| Remove all three hardcoded fallbacks | `backend/src/controllers/authController.js:6`, `backend/src/middleware/auth.js:18,55` → import secret from config |
| Generate a new random 64-char `JWT_SECRET`; set it in local `backend/.env` **and** Vercel env vars | Expect: all existing tokens invalidated → users must log in again (communicate; acceptable, it's a security fix) |
| Add `backend/.env.example` and `frontend/.env.example` documenting every key | Keys only, no values |
| Seed-script guard: refuse to seed an admin with a default password when `NODE_ENV=production`; read admin password from `ADMIN_PASSWORD` env in dev | `backend/src/utils/seed.js` (~line 235) |
| Remove seeded credentials from `README.md` (replace with "see `.env.example` / set your own") | `README.md:40-56` |

**Verify:** server refuses to boot without `JWT_SECRET`; a token signed with the old
published secret (`sharabiastore_secret_key_987654321`) is rejected with 401;
normal login still works.

### 1b. Protect order PII — replace public `GET /orders/:id`

| Task | Files / actions |
|------|-----------------|
| Add `orderAccessTokenHash` (String, `select: false`) to the Order schema | `backend/src/models/Order.js` (no migration needed — field is optional) |
| On order creation: generate 32-byte random token, store its SHA-256 hash, return the plaintext token **once** in the `201` response alongside the order | `backend/src/controllers/orderController.js` (`createOrder`) |
| `GET /api/orders/:id`: allow if (a) logged-in owner (`order.userId === req.user._id`), (b) admin, or (c) valid `X-Order-Token` header matching the hash (constant-time compare). Otherwise 403/404 (use 404 to avoid ID enumeration). Uses `optionalProtect` instead of fully public | `orderController.js` (`getOrderById`), `backend/src/routes/orderRoutes.js:17` |
| Frontend: on checkout success, save `{orderId → token}` in `sessionStorage`; send header when fetching the success page; strip the token from the URL | `frontend/src/pages/CheckoutPage.jsx` (onSubmit), `frontend/src/pages/OrderSuccessPage.jsx:27` |
| Legacy orders created before this phase have no hash → their success pages stop loading; acceptable (they're already completed), note it in release notes | — |

**Verify:** anonymous `GET /orders/<id>` → 404; guest with token fetched from the
create response → 200; wrong token → 404; logged-in owner still sees own orders
in Profile; admin still sees all.

### 1c. Split rate limits (quick win, full redesign in Phase 6)

| Task | Files / actions |
|------|-----------------|
| Keep a generous global limiter; add a strict limiter (e.g. **10 attempts / 15 min / IP**) on `POST /auth/login` and `/auth/register` | `backend/src/server.js`, `backend/src/routes/authRoutes.js` (use `express-rate-limit` per-route) |

**Verify:** 11 rapid bad logins → 429; normal browsing unaffected.

---

## 4. Phase 2 — Order lifecycle & inventory correctness (1–1½ days) · depends on: D3, Phase 0 audit

*The core business-logic fix. Do as one PR — the pieces only make sense together.*

### 2a. Fix creation status

- `createOrder`: set `orderStatus: 'pending_approval'` (match model default,
  `Order.js:105`, and the admin "Approve" flow at `AdminOrders.jsx:263`).
  - `backend/src/controllers/orderController.js:87`

### 2b. Atomic stock reservation with compensation

| Task | Files / actions |
|------|-----------------|
| Replace check-then-decrement with a **conditional atomic decrement** per item: `findOneAndUpdate({_id, stock: {$gte: qty}}, {$inc: {stock: -qty}})`; if it returns null → insufficient stock → **compensate** (increment back items already reserved in this order) and return `409` | `orderController.js:38-103` |
| Remove the separate post-save decrement loop (lines 93–103) | Same file |
| Guard against duplicate line items for the same product silently double-reserving — aggregate quantities per `productId` before reserving | Same file |

### 2c. Explicit status-transition machine + one-time restock

| Task | Files / actions |
|------|-----------------|
| Define allowed transitions: `pending_approval → processing \| failed`; `processing → shipped \| succeeded \| failed`; `shipped → delivered \| succeeded`; `delivered/succeeded/failed` terminal. Reject others with `400` | `orderController.js` (`updateOrderStatus`, lines 178–216) |
| Use a **conditional update** (`findOneAndUpdate({_id, orderStatus: {$ne: target}}…)`) so side-effects fire exactly once even on double-clicks/retries | Same function |
| On transition **into `failed`** (and only then): increment stock back per item. On `succeeded/delivered`: payment → `paid` (existing logic) | Same function |
| Keep the admin UI in sync (it already renders the right buttons per status; add disabled state for terminal statuses if missing) | `frontend/src/pages/admin/AdminOrders.jsx` |

**Verify (test matrix in §9):** create → `pending_approval` + stock reserved;
approve → `processing`, stock unchanged; fail → stock restored exactly once
(repeat the fail call → no second restore); two concurrent orders for last
items → one succeeds, other gets 409, stock never negative; invalid transition
(e.g. `failed → shipped`) → 400.

### 2d. Data repair (one-off, using Phase 0 audit output)

- Run a reviewed, dry-run-first script to: restore stock for historically
  `failed` orders that were deducted, and flag negative-stock products for
  manual correction. **Never run against prod without the Phase 0 backup.**

---

## 5. Phase 3 — Remove Stripe ✅ DECIDED — removal path locked (½ day) · depends on: D1 ✔

**Removing (decided 2026-12-13):**

| Task | Files / actions |
|------|-----------------|
| Delete payment routes/controller/util + the raw-body webhook branch in server + route mount | `backend/src/routes/paymentRoutes.js`, `backend/src/controllers/paymentController.js`, `backend/src/utils/stripe.js`, `backend/src/server.js:69-78,96` |
| Delete frontend loader + Stripe packages | `frontend/src/services/stripe.js`, `frontend/package.json` (`@stripe/react-stripe-js`, `@stripe/stripe-js`) |
| Remove `stripe` backend dependency, webhook route in `vercel.json`, `STRIPE_*` env docs | `backend/package.json`, `vercel.json:17-21`, `.env.example`s |
| Disable/delete the webhook endpoint in the Stripe dashboard (prevent stray calls) | External dashboard (manual checklist item) |

**If keeping instead (separate, larger plan):** charge in EGP with a Stripe
account that supports it, never deduct stock in both create-order *and*
webhook (Phase 2 reservation makes the webhook deduction delete mandatory),
verify `payment_intent.amount` against `order.total` in the webhook, and
handle `payment_intent.payment_failed`. Do not ship the current USD code.

**Verify:** `grep -ri stripe frontend/src backend/src` returns only historical
docs; full checkout still works via WhatsApp; build passes.

---

## 6. Phase 4 — API hardening: validation, search, pagination (1 day) · depends on: none

| Task | Files / actions |
|------|-----------------|
| Wire the existing (currently unused) `validate` middleware into all routes; add Zod schemas for: register (valid email, password ≥ 8), login, profile update (incl. current-password requirement for password change — new field, frontend adds the input), product create/update (finite `price > 0`, integer `stock ≥ 0`, bounded strings/arrays, image URLs), analytics track (`path` ≤ 200 chars, `action` enum, `sessionID` pattern), ad-spend | `backend/src/middleware/validation.js`, `backend/src/routes/*.js`, new `backend/src/validators/*.js` (or inline schemas per controller, matching existing order-schema style) |
| Normalize emails to lowercase in login/register/profile lookups (schema already lowercases on save) | `backend/src/controllers/authController.js` |
| Extract a tested `slugify` + shared `uniqueSlug()` used by **both** create and update (update currently collides: `productController.js:222`) | `productController.js` |
| Escape user search input before building `$regex` (escape `.*+?^${}()\|[]\`), cap length (≤ 50 chars); reject NaN `minPrice/maxPrice` with 400 | `productController.js:34-51` |
| Shared pagination helper: `page ≥ 1`, **`limit` capped at 100 (products) / 50 (orders)**, returns `{page, limit, skip}` | New `backend/src/utils/pagination.js`; use in `getProducts`, `getAllOrders` |
| Multi-category support on the server: accept comma-separated `category=بلدي,اطقم` → `$in` with enum validation (prerequisite for Phase 5 shop fix — removes client-side filtering) | `getProducts` |
| Product create: allow `price: 0` edge correctly (`price === undefined` check instead of `!price`), reject non-finite numbers | `productController.js:151,178` |

**Verify:** invalid register payloads → 400 with field errors; searching
`.*` or `(a+)+$` returns literal/no matches quickly (no regex dump, no hang);
`?limit=999999` is clamped; renaming a product to an existing slug suffixes
instead of 500ing.

---

## 7. Phase 5 — Frontend fixes (1 day) · depends on: Phases 1b, 2, 4

| Task | Files / actions |
|------|-----------------|
| **Single WhatsApp config:** `export const WHATSAPP_NUMBER = import.meta.env.VITE_WHATSAPP_NUMBER \|\| '<confirmed default per D2>'`; replace all hardcoded numbers | New `frontend/src/config/store.js`; `CheckoutPage.jsx:110`, `ContactPage.jsx:7`, `ProductCard.jsx:120`, `ProductDetailPage.jsx:235`, `CategorySidebar.jsx:125`, `OrderSuccessPage.jsx:185` (note: `AdminOrders.jsx:255` correctly uses the *customer's* number — leave it) |
| **Shop pagination:** page state in URL search params, request `page/limit`, render pager using `pagination.totalPages`, reset to page 1 on filter/search change; delete client-side multi-category filtering (now server-side) and the hard-coded `count={8}` | `frontend/src/pages/ShopPage.jsx:36-70,128`, `frontend/src/components/product/ProductGrid.jsx` if needed |
| Order-success token flow (from 1b) | `CheckoutPage.jsx`, `OrderSuccessPage.jsx` |
| Password-change field in profile (current password) to match Phase 4 backend rule | `frontend/src/pages/ProfilePage.jsx` |
| Localize remaining English user-facing strings (cart toasts) to Arabic for consistency | `frontend/src/context/CartContext.jsx:50-72` |

**Verify:** clicking every WhatsApp CTA opens the same number; catalog with
>12 products pages correctly in all categories incl. multi-select; checkout →
success page survives refresh (sessionStorage token) but not for a stranger's ID.

---

## 8. Phase 6 — Analytics & rate-limit redesign (½ day) · depends on: Phase 4 schemas

| Task | Files / actions |
|------|-----------------|
| Three limiters: global API (generous, e.g. 600/15 min/IP), auth (from 1c, keep), analytics-track (e.g. 120/15 min/IP). Document that in-memory limiting is per-Vercel-instance; note Upstash/Redis as a later upgrade if abuse appears | `backend/src/server.js` |
| Fire-and-forget tracking on the client (don't `await` in the route-change effect path) so a slow/429'd tracker never blocks UX | `frontend/src/components/shared/TrafficTracker.jsx:53` |
| TrafficLog hygiene: TTL index (`createdAt` expire after ~90 days) so the collection can't grow unbounded | `backend/src/models/TrafficLog.js` |
| Fix revenue definition: count **paid** orders only in Business Health + Marketing (pending ≠ revenue); keep pending count as its own metric if desired | `backend/src/controllers/analyticsController.js:93,144` |

**Verify:** 20 page views no longer risk the global limit; `POST /analytics/track`
spam gets 429 at its own limit; dashboard revenue drops to paid-only (expected change — note in release notes).

---

## 9. Phase 7 — Dependencies, deployment, docs, performance (½–1 day) · depends on: Phases 3–5 merged

| Task | Files / actions |
|------|-----------------|
| `npm audit fix` at root; re-audit; bump within-major versions (Express, Mongoose, axios, Vite…). **Major bumps are a separate follow-up PR**, not bundled here | Root + backend `package.json`/lockfiles |
| Remove unused `multer` (confirm no uploads exist) — or keep only if image upload is scheduled | `backend/package.json` |
| Decide lockfile strategy: root workspace lock is canonical (Vercel builds from root); remove `backend/package-lock.json` duplication if root install is verified on a preview deploy | Repo root |
| Modernize `vercel.json`: replace deprecated `builds`/`routes` with `rewrites`/`functions` — **validate on a preview deployment first**, keep old file in git history for revert. Remove the now-dead webhook route (Phase 3) | `vercel.json` (root), `backend/vercel.json` (reconcile/remove duplication) |
| `og:url`/canonical: build-time `VITE_SITE_URL` with the real domain as default instead of `localhost` | `frontend/index.html:15` |
| Rewrite `walkthrough.md` to describe the actual system (WhatsApp COD, approval flow, analytics) or delete it and link README; fix stale `Desktop\store` paths | `walkthrough.md`, `README.md` |
| Repo hygiene: delete tracked `New Microsoft Word Document.docx` from git (`git rm --cached` + commit; add to `.gitignore` if needed) | Root |
| Performance (quick wins only): lazy-load route components (`React.lazy` for admin + secondary pages), compress/resize the three ~800 KB hero PNGs (WebP) | `frontend/src/App.jsx`, `frontend/src/assets/` |

**Verify:** `npm audit` clean or only accepted-risk items documented; preview
deploy serves SPA + `/api/*` correctly; Lighthouse sanity on Home/Shop.

---

## 10. Testing & rollout

### Test infrastructure (Phase 0.5 extension, throughout)

No tests exist today. Minimum viable safety net, added incrementally per phase
(built-in `node:test` for backend — no new framework weight; add `supertest`
as a backend devDependency for endpoint tests):

- Unit: `slugify`/`uniqueSlug`, pagination helper, regex-escaping, order Zod schema, env validation.
- Endpoint: auth (register/login/forged-secret rejection), order creation + stock reservation, status transitions + restock-once, order-access token, search literalness.
- Frontend: production build + manual E2E checklist below (Playwright is a Phase 8 nicety, not required here).

### Manual E2E checklist (run per phase + before prod)

1. Register (mixed-case email) → login → profile persists; password change requires current password; old token rejected after secret rotation.
2. Browse Shop with >12 products: filter single + multiple categories, search Arabic text, search `.*`, paginate, verify counts.
3. Add to cart (variants), checkout as guest → order is `pending_approval`, stock decremented once, WhatsApp opens with correct number/message; success page reloads; incognito without token cannot open the order.
4. Admin: approve → `processing`; ship → delivered → `paid`; separate order → fail → stock restored (repeat action = no double-restore); illegal transition rejected.
5. Oversell race: two simultaneous checkouts for remaining stock → exactly one succeeds.
6. Login brute-force: rapid failures → 429.
7. Analytics: page views recorded; `/admin/traffic` loads; revenue = paid only.

### Rollout

- Deploy phase-by-phase to a **Vercel preview** first; run the checklist against preview + a staging DB if available (never seed test data into prod).
- Prod env checklist each time secrets change: `JWT_SECRET`, `MONGODB_URI`, `CLIENT_URL`, `VITE_API_URL`, `VITE_WHATSAPP_NUMBER`.
- Rollback per phase = revert that phase's PR + redeploy; **exception:** Phase 2's data-repair script and Phase 1's secret rotation are not code-revertible — hence the Phase 0 backup and explicit go/no-go before each.

### Definition of done (whole plan)

- [ ] No hardcoded secrets anywhere (`grep` clean); boot fails without env.
- [ ] Anonymous order access returns nothing; guests/admins/owners pass.
- [ ] Order lifecycle matches README; stock is conserved across create/approve/fail/paid (audit script shows no negatives, no leaks).
- [ ] Stripe fully removed (or fully fixed per §5 alternative) — no half-state.
- [ ] All endpoints validated; search literal; pagination capped; auth rate-limited.
- [ ] One WhatsApp number, from config, everywhere.
- [ ] Shop pagination correct server-side; `npm audit` clean/accepted; docs match reality.
- [ ] E2E checklist green on preview, then prod.

---

## Progress log

| Date | Phase | Status | Notes |
|------|-------|--------|-------|
| 2026-12-13 | 0 | ✅ Done (branch `fix/phase-0-1-security`) | `audit:stock` script added & run: 0 negative-stock products, 15 orders (3 per status), 5 users — DB is at seed state. Backup via Atlas snapshot still recommended before Phase 2d (manual step). |
| 2026-12-13 | 1 | ✅ Done | Fail-closed `JWT_SECRET` (`backend/src/config/env.js`, validated at startup; all 3 hardcoded fallbacks removed; new secret generated into local `backend/.env` — **Vercel must be set with the same/new value before deploy**). Per-order access token (SHA-256 hash stored, `select:false`, stripped from all responses; `X-Order-Token` header; owner/admin bypass; anon → 404). Auth rate-limit 10/15 min on login+register. Seed: production refuses default admin password without `ADMIN_PASSWORD`. `.env.example` added for both apps; README credentials removed. Tests: `backend/src/config/env.test.js` 5/5 pass (`npm test --prefix backend`). Live smoke: anon order fetch 404, token fetch 200, wrong token 404, admin login/me/fetch OK, no hash leaked; smoke order cleaned up + stock restored. Frontend build passes. |
| 2026-12-13 | 2 | ✅ Done | Orders created as `pending_approval`; stock reserved atomically at creation (aggregated per product, conditional `$inc` with `$gte` guard, compensating release on failure/save-error, 409 on insufficient); explicit transition machine (`ALLOWED_TRANSITIONS`) with conditional update so restock-on-`failed` fires exactly once + idempotent same-status no-op; admin UI disables invalid options/buttons. Phase 2d: no repair needed — audit's 3 `failed` orders are seed inserts that never deducted stock. Live smoke 13/13 pass incl. oversell race (one 201 / one 409, stock exactly 0), double-fail no double-restock, invalid transitions 400. Smoke data cleaned up, DB back to baseline. |
| 2026-12-13 | 3 | ✅ Done (code) | Stripe removed: backend routes/controller/util + webhook raw-body branch deleted, `paymentIntentId` field removed, frontend loader deleted, `stripe`/`@stripe/*` deps removed, lockfiles regenerated, webhook route removed from root `vercel.json`, `STRIPE_*`/`VITE_STRIPE_*` removed from `.env.example`s. Verified: no `stripe` references in `frontend/src`/`backend/src`, `POST /api/payments/*` → 404, frontend build passes. **Manual remainder:** disable/delete the webhook endpoint in the Stripe dashboard; optionally delete `STRIPE_*` vars from Vercel env. |

## Appendix — decision log

| Date | Decision | Notes |
|------|----------|-------|
| 2026-12-13 | D1 Stripe: **remove** | Phase 3 removal path locked. Delete backend payment routes/controller/util + webhook branch, frontend `services/stripe.js` + `@stripe/*` deps, `stripe` backend dep, webhook route in `vercel.json`, `STRIPE_*` env docs; disable webhook in Stripe dashboard (manual step). |
| 2026-12-13 | D2 WhatsApp: **`201121193709`** | Canonical number. Phase 5: `VITE_WHATSAPP_NUMBER` default = `201121193709`; replace `201234567890` (ProductCard/ProductDetailPage) and `201090600300` (CategorySidebar). |
| 2026-12-13 | D3 Stock: **reserve at order creation** | Phase 2 locked: atomic conditional decrement at creation (with compensation on partial failure → 409), release stock exactly once on transition to `failed`, no deduction at approval/payment/webhook. |
| | D4 Guest order access token | Default per §1 recommendation (hashed per-order token) unless objected — not blocking Phase 0/1. |
| | D5 JWT storage: keep localStorage / move to cookie | Default per §1 recommendation (keep localStorage, defer cookie migration to Phase 8/optional) unless objected — not blocking. |
