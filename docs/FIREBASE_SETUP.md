# Firebase / Firestore Operations

NestHelper already has Firebase/Firestore integrated. This document is for maintaining the existing production setup, not creating a new Firebase project.

## Production project

```text
nest-helper-reset-nc888n
```

## Authentication

The Admin uses Firebase Authentication and additional server/rules-side admin authorization. Keep Admin signup private; do not expose a public Admin-registration flow.

## Firestore rules

The source-of-truth rules file is:

```text
firebase/firestore.rules
```

Only deploy rules when that file intentionally changed.

From the project root:

```powershell
firebase login
firebase deploy --only firestore:rules --project nest-helper-reset-nc888n
```

The explicit `--project` is required in the operational workflow so an older Firebase project is not selected accidentally.

Do not deploy rules after ordinary UI, email, Stripe, checkout, documentation, or Admin-display changes when the rules file did not change.

## Collections

The application now uses more Firestore collections than the original launch version. Treat `firebase/firestore.rules` and the current server code as the authoritative list rather than maintaining a partial collection list in this document.

## Secrets

Firebase web configuration and Firebase Admin credentials belong in secure environment configuration. Do not place private keys in documentation, Git, or patch ZIPs.
