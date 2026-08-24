# NestHelper Production Readiness Checklist

## Business readiness

- LLC/business registrations kept current
- Business bank account active
- Required insurance active before in-home helper work
- Business email/phone active
- Tax treatment reviewed for each payment type

## Website readiness

- Domain and Vercel production deployment healthy
- Request/contact/helper forms tested
- Mobile navigation tested
- Admin login tested
- Stripe test/live payment path verified after material payment changes
- Stripe webhook healthy
- Firestore submissions/admin reads healthy
- Policy pages reviewed when service terms change
- Sentry/error monitoring checked after significant releases

## Payment/tax distinction

- Family-service Checkout/Invoice flows: Stripe automatic tax disabled; manual tax applied deliberately in Admin when required
- Laundry service flow: uses the service manual-tax controls
- Direct retail Smart Label checkout: Stripe automatic tax enabled for the physical product flow

## Deployment checklist

```powershell
npm ci
npm run verify
git status --short
```

Then stage only intended files, inspect the staged diff, commit, and push `main`.

Deploy Firestore rules only if `firebase/firestore.rules` changed:

```powershell
firebase deploy --only firestore:rules --project nest-helper-reset-nc888n
```

## Backup hygiene

Before sharing a full project ZIP, exclude:

- `.env.local`
- `.env.sentry-build-plugin`
- `.git`
- `.next`
- `node_modules`

## Historical docs

`docs/patch-history/` is archival. Do not use old prices, commands, or package names there as current instructions.
