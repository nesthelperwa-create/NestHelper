# Payment Approval Flow

## Goal

Keep NestHelper request-first. Customers request service first; Admin reviews scope and sends payment only after the service and amount are approved.

## Current primary service pricing/handling

```text
Parent Reset Plan: $199 standard first visit / 3 hours
Parent Reset recurring: $189 every 2 weeks or $179 weekly after the first completed standard visit when approved
Whole Home Cleaning: reviewed/quoted
Specific Area(s) Reset: reviewed/quoted
Move-In / Move-Out Cleaning: reviewed/quoted
Move Prep & Home Reset: package/review based, starting at $199
Errand Helper: starts at $119
Laundry Rescue: $59 intro minimum includes up to about 26.2 lbs; additional laundry is $2.25/lb
```

Legacy 2-Hour Parent Reset and 4-Hour Helper Block records remain supported for historical compatibility but are not the normal public package flow.

## Admin steps

1. Open `/admin/requests`.
2. Review the request, service address, scope, access, pets/safety, preferred timing, photos/details, and discounts/credits.
3. If using the Family Payment Breakdown, confirm the approved checkout service. It may be different from the customer's original request.
4. Review/edit every customer-facing line and optional note.
5. Save the draft before creating the checkout/invoice.
6. Confirm discount/credit and manual tax settings if applicable.
7. Create the appropriate Stripe checkout/invoice and send/copy the customer link.
8. Use the saved checkout/invoice snapshot in Admin to see what amount/service was actually sent.
9. Stripe webhook/payment updates move the request through the payment statuses.
10. Confirm scheduling after the required payment is received.

## Standard vs reviewed/custom amount

Standard pricing and reviewed/custom pricing should both retain a checkout amount snapshot in Admin. Older Stripe sessions that predate snapshot storage may be recoverable from Stripe through the Admin recovery action.

Do not infer an old customer's payment amount from today's editable builder when a Stripe session snapshot exists.

## Discount / credit

The saved Family Payment Breakdown stores the discount amount/type. Reopening a saved draft should restore those fields. Verify the final amount before creating payment.

## Tax

Family-service Checkout Sessions and family invoices run with Stripe automatic tax disabled. Admin may deliberately apply manual sales tax when the service/payment requires it.

Direct retail Smart Label checkout is separate and uses Stripe automatic tax.

## Laundry Rescue deposit + final balance

1. Admin reviews the Laundry Rescue request.
2. The first checkout is the non-refundable $59 intro minimum, including up to about 26.2 lbs.
3. Customer selects the final-balance preference during deposit checkout: auto-charge saved payment method or final payment link before delivery.
4. After wash/dry/fold, Admin records final dry weight.
5. Additional laundry above the included amount is calculated at $2.25/lb, plus approved add-ons/bulky items.
6. NestHelper creates the final balance through the dedicated Laundry flow.
7. Avoid creating duplicate final-balance payments; the Admin hides/restricts actions based on the customer's chosen payment method and existing Stripe state.
8. When the final balance is paid, the request can move to fully paid/completion handling.

## Testing a customer link

Opening the NestHelper `/pay/...` link does not itself text the customer or send a verification code. Do not enter the customer's phone number or complete payment while inspecting their checkout.
