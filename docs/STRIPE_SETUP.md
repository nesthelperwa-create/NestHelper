# Stripe Operations for NestHelper

NestHelper uses Stripe in several different flows. Do not assume one tax/payment configuration applies to every flow.

## Family-service request-first flow

1. Customer submits a service request.
2. Admin reviews/approves the scope and service.
3. Admin uses Quick Checkout or the Family Payment Breakdown / invoice flow.
4. Stripe hosts the customer payment page.
5. Stripe webhook events update the matching request/payment state.

The original customer-requested service is preserved for history. If Admin approves a different checkout service, the approved service should be used for payment metadata/customer checkout while the original request remains intact.

## Current primary service model

- Parent Reset Plan — $199 standard first visit, 3 hours
- Parent Reset recurring — $189 every 2 weeks / $179 weekly after the first standard visit when approved
- Whole Home Cleaning — reviewed amount
- Specific Area(s) Reset — reviewed amount
- Move-In / Move-Out Cleaning — reviewed amount
- Move Prep & Home Reset — package/review based
- Errand Helper — starts at $119
- Laundry Rescue — $59 intro minimum including up to about 26.2 lbs; $2.25/lb above the included amount

Legacy 2-Hour Parent Reset and 4-Hour Helper Block Stripe identifiers may still exist for old records. Do not treat them as the current public offering.

## Customer checkout snapshots

When a Checkout Session is created, NestHelper stores the relevant checkout snapshot so Admin can see what was actually sent, including amount/service information when available.

For older standard-price sessions that were created before snapshot fields existed, the Admin recovery action may retrieve the historical Checkout Session from Stripe and backfill the saved snapshot.

Stable NestHelper `/pay/[token]` links can refresh an expired Stripe Checkout Session. The refreshed session should preserve the approved service and save the new Stripe amount/service snapshot.

## Family-service tax handling

Family-service Quick Checkout and Family Invoice flows explicitly keep Stripe automatic tax disabled.

Manual sales tax may be enabled from Admin when appropriate. The service flow saves the manual tax setting/rate and Stripe applies the configured manual tax rate to the payment/invoice.

Do not globally turn on automatic tax for these service flows without reviewing the code and business/tax treatment first.

## Laundry Rescue

Laundry Rescue uses the service checkout/final-balance flow, not the direct retail Smart Label tax flow.

- $59 non-refundable intro minimum
- Up to about 26.2 lbs included
- $2.25/lb above the included amount
- Customer selects auto-charge or final-payment-link preference during the deposit checkout
- Final dry weight drives the additional-weight balance
- Manual service tax controls are available where required

## Direct retail Smart Labels

Direct Smart Label product checkout is intentionally different:

- 24 labels per retail kit
- $19.99 per kit before applicable tax
- Stripe automatic tax is enabled for the direct physical-product checkout
- Shipping address is collected for the retail order

Do not copy the family-service manual-tax configuration into this direct product route.

## Webhook

Production endpoint:

```text
https://www.nesthelperwa.com/api/stripe/webhook
```

Webhook signing must remain enabled and the signing secret must stay in secure environment configuration.

Do not put Stripe secret keys or webhook secrets in Git, docs, screenshots, or patch ZIPs.

## Public checkout

The general instant public service checkout route is feature-flagged. NestHelper's normal family-service operating model remains request-first rather than sending customers straight into instant booking/payment.

## Environment changes

Stripe-related environment values are managed securely in Vercel/local environment configuration. If an environment value is intentionally changed, verify the affected checkout flow after redeploying.
