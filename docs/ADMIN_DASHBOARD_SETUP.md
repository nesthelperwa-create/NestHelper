# NestHelper Admin Dashboard Operations

The Admin dashboard is already installed and active. This document replaces the old installation/update-package instructions.

## Main Admin areas

Examples include:

```text
/admin
/admin/requests
/admin/helpers
/admin/partners
/admin/contact
/admin/rewards
/admin/smart-labels
/admin/smart-label-packs
/admin/helper-ops
/admin/marketing
```

These pages are private and should not be linked as public customer navigation.

## Authentication and authorization

- Firebase Authentication is required.
- Server routes also validate the signed-in user against the Admin authorization configuration.
- Firestore rules restrict direct database access.
- Do not add public Admin signup.

## Local testing

```powershell
npm ci
npm run dev
```

Then open the Admin URL locally and sign in with an authorized Admin account.

## Production updates

Do not copy entire `app`, `components`, `lib`, or `firebase` folders over the production project using an old update script.

Use targeted replacement files only, then verify:

```powershell
npm run verify
git status --short
```

Stage only the intended files, inspect the staged diff, commit, and push `main`.

## Firestore rules

Only when the rules file changed:

```powershell
firebase deploy --only firestore:rules --project nest-helper-reset-nc888n
```

## Request terminology

- **Repeat**: another one-time service request copied from a prior completed request.
- **Recurring**: an ongoing weekly/biweekly/monthly service arrangement.
- **Follow-up**: reserve for a true continuation/problem-resolution context rather than a normal repeat booking.

The original customer-requested service should remain preserved for history. When Admin approves a different service for checkout, the approved service should drive current payment/admin display without erasing the original request.
