# Bus Booking Platform — Security Architecture & Hardening Guide

This document outlines the security risks and concrete mitigation strategies for the Bus Booking API (`api_connect`), focusing on two core threats:
1. **Browser Access Token Theft / Replay** (XSS, DevTools copy-paste, stolen Bearer tokens)
2. **Endpoint Discovery & API Surface Abuse** (reconnaissance via DevTools/JS bundles, payment bypass, inventory hoarding, and admin surface exposure)

---

## Threat 1: Access Token Copied from the Browser

### Reality Check
If your browser app stores a Bearer token in `localStorage` or `sessionStorage`, or sends an unbound JWT in `Authorization: Bearer <token>`, **any XSS script or attacker with browser access can copy it**, and the backend cannot distinguish a `fetch()` call from `curl`/Postman using that copied token unless you add browser-binding and revocation controls.

### Current Gaps Identified in Codebase
| Component | Observed Issue | Location |
|---|---|---|
| JWT Fallback Secrets | `JWT_ACCESS_SECRET` and `JWT_REFRESH_SECRET` fall back to `'default_jwt_access_secret'` and `'default_jwt_refresh_secret'` if env vars are missing. | `src/config/environment.js` |
| QR Signing Secret | `getQrSecret()` falls back to `JWT_ACCESS_SECRET` if `QR_SIGNING_SECRET` is unset. | `src/services/busTicket.service.js` |
| No Access-Token Revocation | Logout revokes the `refresh_token` in `OAuthToken`, but `verifyToken` only runs `jwt.verify()` — copied access tokens remain valid until `exp` (`900s`). | `src/middleware/auth.middleware.js` |
| Security Headers & CSP | No `helmet()` middleware or Content-Security-Policy (`CSP`) configured on Express. | `src/App.js` |

### Recommended Mitigations

1. **Keep Tokens Out of `localStorage` / `sessionStorage`**
   - Issue the long-lived `refresh_token` inside an **`HttpOnly; Secure; SameSite=Lax`** cookie (`SameSite=None; Secure` with `cors({ credentials: true })` if frontend and API remain on separate `.onrender.com` domains, or serve both under one parent custom domain such as `app.yourdomain.com` + `api.yourdomain.com`).
   - Store the short-lived `access_token` **only in React memory** (state/closure) and silently refresh via the `HttpOnly` cookie on page reload. JavaScript/XSS cannot read `HttpOnly` cookies.

2. **Bind Access Tokens to an `HttpOnly` Client Fingerprint Cookie**
   - At login, generate a random nonce and store it in an `HttpOnly; Secure` cookie (e.g., `device_fp`).
   - Embed `fgp = sha256(device_fp + req.headers['user-agent'])` inside the signed JWT payload.
   - Verify `fgp` inside `verifyToken` (`src/middleware/auth.middleware.js`). If someone copies `Authorization: Bearer <token>` into Postman, `curl`, or another device, the request is rejected (`401`) because the `HttpOnly` cookie is missing.
   - *Note:* Avoid pinning strictly to client IP so mobile passengers switching between Wi-Fi and 4G/5G mid-checkout are not logged out.

3. **Shorten Access Token TTL & Support Instant Revocation**
   - Lower `JWT_ACCESS_EXPIRES_IN` from `900s` (15 min) to **`180–300s` (3–5 min)**, with even shorter TTLs for admin sessions.
   - Include a unique `jti` (and/or `tokenVersion` on the `User`/`Admin` document) inside every JWT.
   - On logout, password/MPIN reset, or suspected reuse, add the `jti` to Redis/memory denylist (with TTL matching remaining token lifetime) or bump `tokenVersion`, and validate it in `verifyToken`.
   - Maintain strict **Refresh Token Rotation with Reuse Detection**: if an already-used/revoked refresh token is presented again, revoke all active refresh tokens for that user.

4. **Fail Fast Without Production Secrets & Add CSP**
   - Throw a startup error when `NODE_ENV === 'production'` and `JWT_ACCESS_SECRET`, `JWT_REFRESH_SECRET`, or `QR_SIGNING_SECRET` are missing or still set to defaults.
   - Add `helmet()` with a strict Content-Security-Policy (`CSP`) in `src/App.js` to block inline/third-party XSS scripts from reading page memory or cookies.

---

## Threat 2: Attackers Discovering the List of Endpoints

### Reality Check
Any web frontend **must** contain the API URLs it calls. Opening Chrome DevTools -> Network tab or inspecting your bundled React JS exposes every consumer endpoint. **Security by obscurity (renaming routes or hiding URLs) does not stop attackers.** Instead, assume attackers already know every route path and enforce strict controls behind every endpoint.

### Current Gaps Identified in Codebase
| Component | Observed Issue | Location |
|---|---|---|
| Mock Payment Bypass | `verifyPayment` passes `skipSignatureInMock: Boolean(req.body.skipSignatureInMock)` from `req.body`, and `confirmPayment` allows skipping HMAC checks when `gateway === 'MOCK_SANDBOX'` without verifying `NODE_ENV !== 'production'` or checking `booking.userId === req.user`. | `src/controllers/bus.controller.js`, `src/services/busBooking.service.js` |
| Unlimited Active Seat Holds | `lockSeats` limits a single call to `<= 6` seats, but does not cap total concurrent `HELD` locks per `userId`, allowing inventory-hoarding loops. | `src/services/busLock.service.js` |
| Raw `req.body` Writes | Admin endpoints (`createOperator`, `createBus`, `createRoute`, `createTrip`) pass raw `req.body` into `.create()` / `.findOneAndUpdate()`. | `src/controllers/bus.controller.js` |
| In-Memory Rate Limiter | `rateLimiter.middleware.js` stores hit counters in an in-memory `Map`, which resets on server restart or across horizontally scaled instances. | `src/middleware/rateLimiter.middleware.js` |

### Recommended Mitigations

1. **Enforce Strict Ownership (BOLA/IDOR) & Disable Sandbox Bypasses in Production**
   - In `POST /api/v1/bus/payments/verify`, **block `skipSignatureInMock` whenever `NODE_ENV === 'production'`** and require `booking.userId === currentUserId` (unless admin).
   - Verify resource ownership on every user-facing endpoint (already enforced on `getBookingByPnr`, `cancelBooking`, `getTicketByPnr`, `deleteTicketByPnr`; verify `releaseHold` and `checkout` enforce the same check consistently).

2. **Prevent Seat Inventory Hoarding**
   - Enforce a maximum number of active `HELD` `SeatHold` records (e.g., max `1–2` active holds or `<= 6` total held seats) per `userId` inside `BusLockService.lockSeats`.
   - Combine with per-user & per-IP rate limiting on `POST /api/v1/bus/trips/:tripId/seats/lock`.

3. **Isolate the Admin Surface (`/api/v1/bus/admin/*`)**
   - Keep admin screens, service calls, and API paths **out of the public passenger frontend bundle** (deploy as a separate admin app or admin-authenticated micro-app).
   - Sign admin tokens with a distinct audience (`aud: 'bus-admin'`) or separate secret (`JWT_ADMIN_ACCESS_SECRET`) so a stolen passenger token structure cannot interact with admin validation.
   - Whitelist allowed payload fields on admin create/update routes instead of spreading raw `req.body` into Mongoose `.create()` / `.findOneAndUpdate()`.
   - Optionally restrict `/api/v1/bus/admin/*` by corporate/VPN IP allowlist or require MPIN step-up verification.

4. **Harden API Surface Against Probing, Enumeration & Injection**
   - **Headers & Payload Limits:** Enable `helmet()`, `express.json({ limit: '100kb' })`, and NoSQL operator sanitization (strip keys starting with `$` or containing `.` from `req.body`, `req.query`, and `req.params`) in `src/App.js`.
   - **Unguessable Identifiers:** Keep PNRs and `holdId` values cryptographically random (`crypto.randomBytes`), never sequential integers.
   - **Disable Discovery in Production:** Never expose `/api-docs`, Swagger UI, route tables, or stack traces when `NODE_ENV === 'production'`. Return generic error messages for `401`/`403`/`500`.
   - **Distributed Rate Limiting:** Back `rateLimiter.middleware.js` with Redis when connected (with in-memory fallback) and apply strict IP-based throttling to login/OTP endpoints and repeated `404` scanners.

---

## Priority Implementation Checklist

| Priority | Hardening Task | Target Files |
|---|---|---|
| **P0 (Critical)** | Block `skipSignatureInMock` in production & check booking ownership on `/payments/verify` | `src/controllers/bus.controller.js`, `src/services/busBooking.service.js` |
| **P0 (Critical)** | Fail startup if prod JWT/QR secrets are missing or using defaults | `src/config/environment.js`, `src/services/busTicket.service.js` |
| **P1 (High)** | Cap active `SeatHold` locks per user in `lockSeats` | `src/services/busLock.service.js` |
| **P1 (High)** | Add `helmet()`, payload limit, and NoSQL sanitization middleware | `src/App.js` |
| **P1 (High)** | Add `jti` / `tokenVersion` revocation + `HttpOnly` refresh & fingerprint cookie binding | `src/middleware/auth.middleware.js`, `src/controllers/user.controller.js`, `src/controllers/admin.controller.js` |
| **P2 (Medium)** | Whitelist fields on admin `POST`/`PATCH`/`PUT` handlers & back rate limiters with Redis | `src/controllers/bus.controller.js`, `src/middleware/rateLimiter.middleware.js` |
