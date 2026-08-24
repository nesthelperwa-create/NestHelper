# NestHelper Next.js Site

Production website and admin system for NestHelper.

## Current stack

- Next.js 16 / React / TypeScript
- Firebase Authentication + Firestore
- Stripe Checkout / Invoices / webhooks
- Resend email delivery
- Vercel deployment from GitHub `main`
- Sentry monitoring

## Safe local workflow

From the project root in PowerShell:

```powershell
npm ci
npm run verify
```

`npm run verify` runs both TypeScript checking and the production Next.js build.

For normal production updates, do not deploy directly with the Vercel CLI. After verification, stage only the intended files, commit them, and push `main`; Vercel deploys from GitHub.

Example:

```powershell
git status --short
git add "path/to/changed-file.tsx"
git diff --cached --check
git diff --cached --stat
git commit -m "Describe the change"
git push origin main
```

Do not use `git add .` for routine patches.

## Firebase rules

Only deploy Firestore rules when `firebase/firestore.rules` actually changed:

```powershell
firebase deploy --only firestore:rules --project nest-helper-reset-nc888n
```

Do not deploy rules as part of unrelated UI, checkout, email, or documentation changes.

## Sensitive files

Never commit, email, or include these in a patch ZIP:

- `.env.local`
- `.env.sentry-build-plugin`
- service-account/private-key files
- `node_modules`
- `.next`
- `.git`

Keep environment values in the local secure environment and Vercel settings.

## Service model

The public site is request-first. Current public-facing service direction centers on:

- Parent Reset Plan — 3 hours, $199 standard; recurring rates may be approved after the first visit
- Whole Home Cleaning — reviewed/quoted
- Specific Area(s) Reset — reviewed/quoted
- Move-In / Move-Out Cleaning — reviewed/quoted
- Move Prep & Home Reset — package/review based
- Errand Helper — starts at $119
- Laundry Rescue — $59 intro minimum including up to about 26.2 lbs, then $2.25/lb above the included amount
- Smart Labels — direct retail kits plus optional in-home setup services

Legacy 2-Hour Parent Reset and 4-Hour Helper Block identifiers remain in the code for backward compatibility with older requests/payment records, but they are hidden from the normal public service selection.

## Operational documentation

Start with:

- [`CURRENT_OPERATIONS.md`](CURRENT_OPERATIONS.md) — authoritative day-to-day workflow
- [`docs/POWERSHELL_SETUP.md`](docs/POWERSHELL_SETUP.md) — local Windows setup
- [`docs/PAYMENT_APPROVAL_FLOW.md`](docs/PAYMENT_APPROVAL_FLOW.md) — current request/payment workflow
- [`docs/STRIPE_SETUP.md`](docs/STRIPE_SETUP.md) — Stripe behavior and tax handling
- [`docs/FIREBASE_SETUP.md`](docs/FIREBASE_SETUP.md) — Firebase rules/auth guidance

Files under `docs/patch-history/` are historical records. Do not treat old prices, package names, commands, or screenshots in patch-history files as current operating instructions.
