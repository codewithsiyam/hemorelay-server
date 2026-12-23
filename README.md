# HEMORELAY Server

Backend API for **HEMORELAY** (*Connecting Donors. Delivering Hope.*) - a blood donation request and donor coordination platform for Bangladesh.

- **Live API URL:** https://hemorelay-server.vercel.app
- **Client URL:** https://hemorelay.vercel.app
- **Repository:** https://github.com/codewithsiyam/hemorelay-server

Built with Express.js, TypeScript (strict), the official MongoDB Node.js driver, Better Auth (MongoDB adapter + JWT/JWKS plugin), Zod, Multer, Pino, Helmet, and Stripe Checkout.

## Key Features

- **Authentication & JWT verification** — Better Auth mounted at `/api/auth/*` with email/password sign-up and sign-in. Protected business APIs verify Bearer JWTs cryptographically against the Better Auth JWKS endpoint using `jose`, then load the live user record from MongoDB so role and `active`/`blocked` status changes take effect immediately.
- **Role-based access control** — `donor`, `volunteer`, and `admin`. New registrations are always forced to `donor` + `active`. Volunteers can view and filter all donation requests and update status only (per PDF Section 4.3); admin-only actions cover user management, role changes, request overrides, deletions, audit logs, and the contact inbox. Guards prevent blocking yourself or removing the last active admin.
- **Donation request lifecycle** — validated fields (real calendar date, `HH:mm` time, valid district/upazila, blood group), `pending` → `inprogress` → `done` / `canceled` state machine, requester/donor kept as separate identities, atomic single-document claim (`POST /api/donation-requests/:id/claim`) that returns `409 Conflict` on a race, status history, notifications, and audit logs. Owner edit/delete is restricted to `pending` requests; public listing returns `pending` requests only and strips private fields (request message, emails, exact address).
- **Donor search** — public search by blood group, district, and upazila across 64 districts and 495 upazilas with optional compatible blood groups and an `availableNow` filter based on the 120-day donation interval. Never returns emails, phone numbers, or inactive/blocked donors.
- **Funding via Stripe Checkout** — amounts stored as integer `amountPoisha`; checkout sessions are created server-side in BDT. A funding row becomes `paid` **only** after a signature-verified Stripe webhook (`checkout.session.completed` / `async_payment_succeeded`), never from a browser redirect. Duplicate webhook deliveries are handled idempotently. Totals count verified `paid` rows only.
- **Contact form, notifications, and audit logs** — validated contact messages, admin contact inbox, per-user notifications with ownership checks, and an admin audit trail of role, status, request, and deletion events.
- **AI Blood Donation Chatbot** — educational answers about eligibility, preparation, the donation process, and aftercare. Supports Gemini or OpenAI through a lightweight fetch adapter, or a curated FAQ fallback when no key is configured. Every reply includes a medical disclaimer; the API never claims a live AI response unless one was actually produced.
- **ImageBB avatar uploads** — Multer memory upload with MIME allow-list, magic-byte signature verification, 2 MB size cap, 15-second ImageBB timeout, and a dedicated rate limiter.
- **Extended engagement & trust features** — request urgency (`normal`/`urgent`/`critical`) and `unitsNeeded` (1–10), donor temporary pause (`pausedUntil`, hidden from search/matching until the date passes), in-app smart-match notifications to compatible active donors on request creation, requester feedback (1–5 stars, unique per request) after a completed donation, donor impact stats (`GET /api/users/me/impact`), response analytics for admin/volunteer (`GET /api/dashboard/analytics`), blood drives with registration (`/api/blood-drives*`), and community reports with admin moderation (`/api/reports`, `/api/admin/reports*`). All new admin mutations are audit-logged.
- **Server-side donation cooldown** - claiming a request is blocked with HTTP 403 while the donor is inside the `DONATION_COOLDOWN_DAYS` (default 120) window after `lastDonationDate`; the error names the eligible date. Smart-matching notifications also skip donors in cooldown, and marking a request `done` records the donor's `lastDonationDate`. Covered by unit tests.
- **Private coordination messages** - `GET/POST /api/donation-requests/:id/messages` plus the SSE stream `GET /api/donation-requests/:id/messages/stream` let only the requester and the assigned donor exchange messages (max 1000 chars) after a claim; admin/volunteer accounts have read-only moderation access. New messages create a `message_received` in-app notification with a deep link to the request page.

## Key npm packages

- Runtime: `express`, `mongodb`, `better-auth`, `@better-auth/mongo-adapter`, `jose`, `zod`, `stripe`, `cors`, `helmet`, `express-rate-limit`, `multer`, `pino`, `pino-http`, `dotenv`.
- Development: `typescript`, `tsx`, `vitest`, `supertest`, `@types/node`, `@types/express`, `@types/cors`, `@types/multer`, `@types/supertest`.

## Environment Variables

Copy `.env.example` to `.env` and fill in real values. Never commit `.env`.

| Variable | Purpose |
| --- | --- |
| `NODE_ENV`, `PORT` | Runtime mode and port |
| `CLIENT_ORIGIN` | Allowed CORS origin of the Next.js client |
| `API_PUBLIC_URL`, `BETTER_AUTH_URL` | Public URLs used for Better Auth and callbacks |
| `BETTER_AUTH_SECRET` | Secret (≥32 chars in production) |
| `MONGODB_URI`, `MONGODB_DB_NAME` | MongoDB Atlas/connection string and database name |
| `IMGBB_API_KEY` | ImageBB API key for avatar uploads |
| `AI_PROVIDER`, `GEMINI_API_KEY`, `OPENAI_API_KEY` | `none` (curated fallback), `gemini`, or `openai` |
| `RESEND_API_KEY`, `EMAIL_FROM` | Password-reset email delivery via Resend. Leave the key empty in development to print the reset link in the server log instead; production requires a real key. |
| `PAYMENT_PROVIDER`, `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET` | Stripe Checkout configuration (server-only) |
| `CONTACT_PHONE`, `CONTACT_EMAIL` | Public contact details served by `/api/contact/info` (optional) |

## Local Development

```bash
npm install
cp .env.example .env
npm run dev
```

## Build & Test

```bash
npm run typecheck
npm run build
npm test
```

GitHub Actions (`.github/workflows/ci.yml`) runs typecheck, tests, and the build on every push/PR to `main`.

## Stripe Webhook

Point a Stripe webhook endpoint at `POST https://<api-host>/api/funding/stripe/webhook` with events:

- `checkout.session.completed`
- `checkout.session.async_payment_succeeded`
- `checkout.session.async_payment_failed`
- `checkout.session.expired`

The webhook route is mounted with `express.raw()` before the JSON body parser so the signature can be verified against the raw request body.

## Promoting an Examiner Admin Account

The public API never allows self-promotion to admin. After registering the account through `/register`, run:

```bash
npm run promote-admin -- examiner@example.com
```

Admin credentials and `.env` files must never be committed or published.

## API Surface (summary)

- `GET /api/health`, `GET /api/public/stats`
- `ALL /api/auth/*` (Better Auth), `GET /api/auth/jwks`, `GET /api/auth/token`
- `GET/PATCH /api/users/me`, `POST /api/uploads/avatar`
- `GET /api/admin/users`, `PATCH /api/admin/users/:id/status`, `PATCH /api/admin/users/:id/role`, `GET /api/admin/audit-logs`
- `GET/POST /api/donation-requests`, `GET/PATCH/DELETE /api/donation-requests/:id`, `POST /api/donation-requests/:id/claim`, `PATCH /api/donation-requests/:id/status`
- `GET /api/donors/search`, `GET /api/dashboard/summary`, `GET /api/dashboard/donation-trends`
- `GET /api/funding`, `POST /api/funding/checkout`, `POST /api/funding/stripe/webhook`
- `GET /api/notifications`, `PATCH /api/notifications/:id/read`, `PATCH /api/notifications/read-all`
- `GET /api/users/me/impact`, `GET /api/dashboard/analytics`
- `GET /api/donation-requests/:id/feedback`, `POST /api/donation-requests/:id/feedback`
- `GET /api/donation-requests/:id/messages`, `GET /api/donation-requests/:id/messages/stream` (Server-Sent Events, ~20s connection with auto-reconnect), `POST /api/donation-requests/:id/messages`
- `GET/POST /api/blood-drives`, `PATCH /api/blood-drives/:id`, `POST/DELETE /api/blood-drives/:id/register`, `GET /api/blood-drives/:id/registrations`
- `POST /api/reports`, `GET /api/admin/reports`, `PATCH /api/admin/reports/:id`
- `GET /api/contact/info`, `POST /api/contact`, `GET /api/contact/messages`, `PATCH /api/contact/messages/:id`
- `POST /api/chatbot/messages`
