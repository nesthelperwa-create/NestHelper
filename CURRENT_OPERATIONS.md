# NestHelper Current Operations Guide

This is the primary operational reference for the current NestHelper site. If an older README, patch note, or historical document conflicts with this file and the live code, follow the live code and this guide.

## 1. Production source and deployment

Production is deployed from the GitHub `main` branch through Vercel.

Normal update sequence:

```powershell
cd "C:\Users\inwin\nesthelper_nextjs_site"
npm ci
npm run verify
git status --short
```

If verification passes, stage only the intended paths:

```powershell
git add "path/to/file"
git diff --cached --check
git diff --cached --stat
git status --short
```

Then commit and push:

```powershell
git commit -m "Describe the change"
git status --short
git push origin main
```

Vercel deploys the pushed `main` commit automatically.

### Do not

- Do not use `git add .` for routine patches.
- Do not run `npm audit fix --force` as part of a normal update.
- Do not use `npm install` just to recreate dependencies when `package-lock.json` is present; use `npm ci`.
- Do not manually run `npx vercel --prod` for the normal production workflow.
- Do not deploy Firestore rules unless the rules file changed.

## 2. Local setup

Required:

- Node.js compatible with the project
- npm
- a secure local `.env.local`

Install exact locked dependencies:

```powershell
npm ci
```

Run locally:

```powershell
npm run dev
```

Production verification:

```powershell
npm run typecheck
npm run build
```

or:

```powershell
npm run verify
```

The current Next.js middleware/proxy deprecation warning is non-blocking. Treat actual TypeScript or build failures as blockers.

## 3. Sensitive configuration

Keep secrets out of Git and patch ZIPs.

Never share or commit:

- `.env.local`
- `.env.sentry-build-plugin`
- Stripe secret/webhook values
- Firebase private keys/service-account values
- Resend API keys
- Smart Label peppers/secrets

When creating a full project backup for code review, exclude `.env.local`, `.env.sentry-build-plugin`, `.git`, `.next`, and `node_modules`.

## 4. Firebase

Production Firebase project:

```text
nest-helper-reset-nc888n
```

Only when `firebase/firestore.rules` changed:

```powershell
firebase deploy --only firestore:rules --project nest-helper-reset-nc888n
```

Do not deploy an older Firebase project by relying on an ambiguous CLI default.

Admin access is enforced by Firebase authentication plus server/rules-side admin email checks. Do not add public admin signup.

## 5. Current service direction

### Parent Reset Plan

- Standard first visit: $199
- 3-hour visit
- Every 2 weeks recurring rate may be $189/visit after the first completed standard visit
- Weekly recurring rate may be $179/visit after the first completed standard visit

### Whole Home Cleaning

Reviewed before checkout. Pricing depends on size, scope, condition, access, detail work, and scheduling.

### Specific Area(s) Reset

Reviewed before checkout. Use for selected rooms/focused areas rather than the entire home.

### Move-In / Move-Out Cleaning

Reviewed before checkout.

### Move Prep & Home Reset

Current code contains package pricing starting at $199 plus reviewed add-ons. Additional approved Move Prep time is currently $65 per helper-hour with a 1-hour minimum.

### Errand Helper

Starts at $119 for the standard approved block.

### Laundry Rescue

- $59 non-refundable intro minimum
- Includes pickup, wash, dry, fold, return, and up to about 26.2 lbs
- Additional laundry: $2.25/lb above the included amount
- Final dry weight is used for additional-weight calculations
- Customer chooses auto-charge or final-payment-link handling during the deposit checkout

### Legacy package IDs

The code still supports old 2-Hour Parent Reset and 4-Hour Helper Block records for backward compatibility. They are not the normal current public offering. Do not reintroduce them into public copy merely because legacy identifiers remain in code.

## 6. Request, payment, and scheduling flow

Normal family-service flow:

1. Customer submits a request.
2. Admin reviews scope, location, access, safety, availability, photos/details, and any discount/credit.
3. Admin uses the Family Payment Breakdown / checkout builder as needed.
4. Admin saves the draft before creating an invoice or smart checkout when the builder is being used.
5. Admin creates the Stripe checkout/invoice only after the service and amount are approved.
6. The customer pays through Stripe.
7. Webhook/payment status updates the request.
8. Admin schedules/confirms the visit.
9. After completion, use Repeat for another one-time service or Recurring for ongoing service.

Approved checkout service may differ from the customer's original requested service. Preserve the original request for history while using the approved checkout service for payment/admin display.

## 7. Discounts and checkout snapshots

Discount/credit values saved in the Family Payment Breakdown should persist when the builder is reopened.

For customer payment records, use the saved checkout/invoice snapshot rather than recalculating from a later edited builder. The Admin can show the amount/service tied to the actual payment link, and older Stripe Checkout sessions may be recovered from Stripe when a historical snapshot was not previously stored.

Opening a NestHelper customer payment link by itself does not send the customer a text or verification code. Do not enter the customer's phone number or complete payment while testing their link.

## 8. Tax handling

Family-service quick checkout and family invoices use Stripe automatic tax disabled and support deliberate manual sales-tax handling in Admin.

Laundry service checkout/final-balance tax is also handled through the manual tax controls in the service flow.

Direct retail Smart Label checkout is different: it uses Stripe automatic tax for the physical product checkout.

Do not change the global Stripe tax behavior casually; these flows intentionally differ.

## 9. Smart Labels

Important compatibility rules:

- Printed QR URLs/codes must not be regenerated or changed.
- Do not change the Smart Label activation pepper.
- Existing owner/claim data must be preserved.
- Support Hold blocks activation/new claims while allowing already-owned labels to remain usable.
- Activation replacement changes the stored hash and invalidates the old activation code.
- Released labels keep the printed QR but clear ownership/private contents and restore allowance appropriately.

Retail kit configuration in current code:

- 24 labels per kit
- $19.99 per kit before applicable tax
- Direct retail checkout uses Stripe automatic tax

## 10. Documentation hierarchy

Use current files in this order:

1. Live code
2. `CURRENT_OPERATIONS.md`
3. Current files under `docs/`
4. Historical files under `docs/patch-history/`

Patch-history files are archival. They may intentionally contain old package names, prices, and implementation details from the time of that patch.
