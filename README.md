# HEMORELAY Server

Backend API and services for the **HEMORELAY** (*Connecting Donors. Delivering Hope.*) Blood Donation & Donor Management System, built with Express.js, TypeScript, MongoDB, Better Auth, and cryptographic JWT/JWKS verification (`jose`).

## Key Features
- **Better Auth + MongoDB Adapter + JWT Plugin**: Email/password registration and login, JWKS endpoint at `/api/auth/jwks`, session persistence, and custom donor fields (`role`, `status`, `avatar`, `bloodGroup`, `district`, `upazila`, `isAvailable`, `lastDonationDate`).
- **Role-Based Access Control (RBAC)**: Strict enforcement of `donor`, `volunteer`, and `admin` permissions plus live database `active`/`blocked` status checks on every protected request.
- **Atomic Donation Claim**: Single MongoDB conditional update prevents double-claiming (`409 Conflict`).
- **Funding & SSLCOMMERZ Sandbox**: Integer poisha storage, server-side validation, and idempotent IPN/callback handling.
- **AI Blood Donation Chatbot**: Server-side Gemini/OpenAI adapter with clearly labelled curated fallback and medical disclaimer.

## Local Setup
```bash
cp .env.example .env
npm install
npm run dev
```

## Build & Test
```bash
npm run typecheck
npm run build
npm test
```

## Promoting an Examiner Admin Account
1. Register the examiner account via `/register`.
2. Run:
```bash
npm run promote-admin -- examiner@example.com
```
Never commit real admin passwords or `.env` files.
