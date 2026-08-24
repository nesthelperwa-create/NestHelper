import { NextResponse } from "next/server";
import { FieldValue } from "firebase-admin/firestore";
import { getAuth } from "firebase-admin/auth";
import { getApps } from "firebase-admin/app";
import Stripe from "stripe";
import { isAllowedAdminEmail } from "@/lib/adminAuth";
import { getFirebaseAdminDb } from "@/lib/firebaseAdmin";
import { services } from "@/lib/services";
import { emailAliases } from "@/lib/emailRouting";
import { sendFamilyInvoiceEmail } from "@/lib/sendFamilyInvoiceEmail";
import { REFERRAL_PROGRAM, getAvailableCustomerReferralCreditsForEmail, getTotalCustomerCreditAmount, reserveAppliedCustomerReferralCreditsForPayment } from "@/lib/referrals";
import { buildFamilyDiscountAppliedNote, getFamilyDiscountLabel, inferFamilyDiscountKind, type FamilyDiscountKind } from "@/lib/familyDiscounts";
import { createManualDiscountCoupon, getManualSalesTaxFirestoreFields, getManualSalesTaxMetadata, getOrCreateManualSalesTaxRate, manualTaxRatesParam, resolveManualSalesTaxConfig, type ManualSalesTaxConfig } from "@/lib/stripeManualTax";

export const runtime = "nodejs";

const stripe = process.env.STRIPE_SECRET_KEY ? new Stripe(process.env.STRIPE_SECRET_KEY) : null;
const laundryProductTaxCode = (process.env.STRIPE_LAUNDRY_TAX_CODE || process.env.STRIPE_PRODUCT_TAX_CODE || process.env.STRIPE_TAX_CODE || "txcd_20090012").trim();

type CreateFamilyInvoiceBody = {
  requestId?: string;
  sendEmail?: boolean;
  manualSalesTax?: boolean | string;
  manualSalesTaxRate?: number | string;
};

type LaundryFinalPaymentCustomField = {
  key: string;
  label: { type: "custom"; custom: string };
  type: "dropdown";
  optional: boolean;
  dropdown: { options: Array<{ label: string; value: string }> };
};

function buildLaundryFinalPaymentCustomFields(): LaundryFinalPaymentCustomField[] {
  return [
    {
      key: "laundry_final_payment_preference",
      label: { type: "custom", custom: "Final Laundry Rescue balance" },
      type: "dropdown",
      optional: false,
      dropdown: {
        options: [
          { label: "Auto-charge saved card after final dry weight is confirmed", value: "autocharge" },
          { label: "Send final payment link before delivery", value: "invoicebeforedelivery" },
        ],
      },
    },
  ];
}

function getString(value: unknown) {
  return typeof value === "string" ? value.trim() : "";
}

function formatServicePeriodLabel(start: unknown, end: unknown) {
  const cleanStart = getString(start);
  const cleanEnd = getString(end);
  if (cleanStart && cleanEnd) return `${cleanStart} to ${cleanEnd}`;
  if (cleanStart) return `Starts ${cleanStart}`;
  if (cleanEnd) return `Through ${cleanEnd}`;
  return "";
}

function cleanNumber(value: unknown) {
  const num = typeof value === "string" ? Number(value.replace(/[^0-9.-]/g, "")) : Number(value);
  return Number.isFinite(num) ? num : 0;
}

function moneyToCents(value: unknown) {
  return Math.round(Math.max(0, cleanNumber(value)) * 100);
}

function hasIncomingFamilyReferral(data: Record<string, unknown>) {
  return Boolean(data.incomingReferralCode || data.incomingReferralLinkId || data.referralCode || data.referralShareCode);
}

function getExpectedReferralCreditAmount(data: Record<string, unknown>) {
  if (!hasIncomingFamilyReferral(data)) return 0;
  const savedAmount = cleanNumber(
    data.incomingReferralNewCustomerCreditAmount ||
      data.incomingReferralCreditAmount ||
      data.referralNewCustomerCreditAmount ||
      data.referralCreditAmount
  );
  if (savedAmount > 0) return savedAmount;
  const raw = `${getString(data.service)} ${getString(data.selectedServiceTitle)} ${getString(data.packageType)}`.toLowerCase();
  return raw.includes("laundry") ? REFERRAL_PROGRAM.laundryCredit : REFERRAL_PROGRAM.defaultNewCustomerCredit;
}

function getServiceTitle(data: Record<string, unknown>) {
  const serviceId = getString(data.service);
  return getString(data.selectedServiceTitle) || services.find((item) => item.id === serviceId)?.title || serviceId || "NestHelper family service";
}

function getFamilyCheckoutService(data: Record<string, unknown>, breakdown: Record<string, unknown>) {
  const requestedServiceId = getString(data.service);
  const requestedServiceTitle = getServiceTitle(data);
  const checkoutServiceId = getString(breakdown.checkoutServiceId) || requestedServiceId || "family-service";
  const checkoutServiceTitle =
    getString(breakdown.checkoutServiceLabel || breakdown.serviceLabel) ||
    services.find((item) => item.id === checkoutServiceId)?.title ||
    requestedServiceTitle;
  return {
    requestedServiceId,
    requestedServiceTitle,
    checkoutServiceId,
    checkoutServiceTitle,
    serviceOverrideApplied: Boolean(getString(breakdown.checkoutServiceId)) && checkoutServiceId !== requestedServiceId,
  };
}

function getAddress(data: Record<string, unknown>): Stripe.AddressParam | undefined {
  const line1 = getString(data.address) || getString(data.serviceAddress) || getString(data.streetAddress);
  const city = getString(data.city);
  const state = getString(data.state) || "WA";
  const postal_code = getString(data.zip) || getString(data.zipCode) || getString(data.postalCode);

  if (!line1 && !city && !postal_code) return undefined;
  return {
    line1: line1 || undefined,
    city: city || undefined,
    state: state || undefined,
    postal_code: postal_code || undefined,
    country: "US",
  };
}

function formatRateForInvoice(rate: string, unit: string) {
  if (!rate) return "";
  const rateNumber = cleanNumber(rate);
  if (!Number.isFinite(rateNumber) || rateNumber <= 0) return rate;
  return `$${rateNumber.toLocaleString("en-US", {
    minimumFractionDigits: rateNumber < 10 ? 2 : 0,
    maximumFractionDigits: 2,
  })}`;
}

function cleanCustomerFacingInvoiceText(value: unknown) {
  return getString(value)
    .replace(/selected roor\b/gi, "selected rooms")
    .replace(/Reviewed amount for selected rooms or focused areas such as kitchen, bathroom\(s\), pantry, closet, playroom, laundry area, garage, fridge, oven, or a few rooms\.?/gi, "Reviewed amount for selected rooms or focused areas.")
    .replace(/\s*Review(?:ed)? before sending\.?/gi, "")
    .replace(/[ \t]{2,}/g, " ")
    .trim();
}

function buildLineDescription(line: Record<string, unknown>, servicePeriodLabel = "") {
  const preset = getString(line.preset).toLowerCase();
  const rawLabel = cleanCustomerFacingInvoiceText(line.label) || "NestHelper family line item";
  const isSpecificAreaReviewed = preset.startsWith("specific-area-reset-") || rawLabel.toLowerCase().includes("specific area(s) reset") || rawLabel.toLowerCase().includes("specific area reset");
  const label = isSpecificAreaReviewed && /selected roor/i.test(getString(line.label)) ? "Specific Area(s) Reset reviewed amount" : rawLabel;
  const rawDescription = cleanCustomerFacingInvoiceText(line.description);
  const note = cleanCustomerFacingInvoiceText(line.note);
  const description = isSpecificAreaReviewed
    ? note || "Reviewed amount for selected rooms or focused areas."
    : rawDescription;
  const quantity = getString(line.quantity);
  const unit = getString(line.unit) || "flat";
  const rate = getString(line.rate);
  const isFlat = unit.toLowerCase() === "flat";
  const math = isFlat ? "Flat approved amount" : `Calculation: ${quantity || "0"} ${unit} × ${formatRateForInvoice(rate, unit)}`;

  return [
    label,
    servicePeriodLabel ? `Service period: ${servicePeriodLabel}` : "",
    description ? `Scope: ${description}` : "",
    math,
    !isSpecificAreaReviewed && note ? `Note: ${note}` : "",
  ]
    .filter(Boolean)
    .join("\n")
    .slice(0, 900);
}

function formatMoney(value: number) {
  return new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" }).format(Number.isFinite(value) ? value : 0);
}

async function createLaundryDepositCheckoutFromBreakdown(params: {
  stripe: Stripe;
  requestRef: any;
  requestId: string;
  data: Record<string, unknown>;
  breakdown: Record<string, unknown>;
  amountDueNowCents: number;
  shouldSendEmail: boolean;
  adminEmail: string;
  manualSalesTax: ManualSalesTaxConfig;
  discountKind: FamilyDiscountKind;
}) {
  const { stripe, requestRef, requestId, data, breakdown, amountDueNowCents, shouldSendEmail, adminEmail, manualSalesTax, discountKind } = params;
  const email = getString(data.email);
  const fullName = getString(data.fullName) || getString(data.contactName) || "NestHelper customer";
  const serviceTitle = getServiceTitle(data) || "Laundry Rescue";
  const siteUrl = process.env.NEXT_PUBLIC_SITE_URL || "http://localhost:3000";
  const customerBreakdownText = getString(breakdown.customerBreakdownText);
  const servicePeriodLabel = getString(breakdown.servicePeriodLabel) || formatServicePeriodLabel(breakdown.servicePeriodStart, breakdown.servicePeriodEnd);
  const depositAmount = amountDueNowCents / 100;
  const discountCredit = cleanNumber(breakdown.discountCredit);
  const discountAlreadyAppliedNote = buildFamilyDiscountAppliedNote({
    kind: discountKind,
    discountAmount: discountCredit,
    amountDueNow: depositAmount,
    existingText: [customerBreakdownText, getString(breakdown.customerNote)].filter(Boolean).join(" "),
    formatMoney,
  });

  const address = getAddress(data);
  const manualSalesTaxRateId = await getOrCreateManualSalesTaxRate(stripe, manualSalesTax, { requestId, serviceId: "laundry-rescue", paymentType: "laundry_deposit_checkout" });
  const customerWithServiceAddress = address
    ? await stripe.customers.create({
        email: email || undefined,
        name: fullName || undefined,
        phone: getString(data.phone) || undefined,
        address,
        metadata: { requestId, serviceId: "laundry-rescue", addressSource: "nesthelper_service_request" },
      })
    : null;

  const checkoutParams: any = {
    mode: "payment",
    payment_method_types: ["card"],
    ...(customerWithServiceAddress
      ? {
          customer: customerWithServiceAddress.id,
          customer_update: { address: "auto", name: "auto", shipping: "auto" },
        }
      : {
          customer_creation: "always",
          customer_email: email || undefined,
        }),
    line_items: [
      {
        price_data: {
          currency: "usd",
          unit_amount: amountDueNowCents,
          tax_behavior: "exclusive" as const,
          product_data: {
            tax_code: laundryProductTaxCode,
            name: "Laundry Rescue non-refundable intro minimum",
            description: [
              customerBreakdownText || getString(breakdown.customerNote) || "Non-refundable Laundry Rescue intro minimum includes pickup, wash, dry, fold, return, and up to about 26.2 lbs. Additional weight/add-ons are reviewed after final dry weight is confirmed.",
              discountAlreadyAppliedNote,
              servicePeriodLabel ? `Service period: ${servicePeriodLabel}` : "",
            ].filter(Boolean).join("\n").slice(0, 1000),
          },
        },
        quantity: 1,
        ...manualTaxRatesParam(manualSalesTaxRateId),
      },
    ],
    automatic_tax: { enabled: false },
    billing_address_collection: "required",
    phone_number_collection: { enabled: true },
    client_reference_id: requestId,
    payment_intent_data: { setup_future_usage: "off_session" },
    custom_fields: buildLaundryFinalPaymentCustomFields(),
    custom_text: {
      submit: {
        message:
          "Laundry Rescue intro minimum is non-refundable and includes pickup, wash, dry, fold, return, and up to about 26.2 lbs of final dry-weight laundry. If you choose auto-charge, NestHelper may charge your saved payment method for any additional laundry, approved add-ons, or bulky items after dry weight is confirmed. If you choose the final-payment-link option, laundry is held until the final balance is fully paid.",
      },
    },
    success_url: `${siteUrl}/checkout?success=true&payment_type=laundry_deposit&service_id=laundry-rescue&session_id={CHECKOUT_SESSION_ID}`,
    cancel_url: `${siteUrl}/checkout?cancelled=true&payment_type=laundry_deposit&service_id=laundry-rescue&request_id=${requestId}`,
    metadata: {
      requestId,
      serviceId: "laundry-rescue",
      serviceTitle,
      paymentType: "laundry_deposit",
      paymentMode: "invoice_builder_deposit_checkout",
      laundryDepositNonRefundable: "true",
      laundryDepositAmount: String(Number(depositAmount.toFixed(2))),
      laundryFinalPaymentOptions: "auto_charge_or_invoice_before_delivery",
      servicePeriodLabel,
      servicePeriodStart: getString(breakdown.servicePeriodStart),
      servicePeriodEnd: getString(breakdown.servicePeriodEnd),
      customerName: fullName,
      customerEmail: email,
      customerPhone: getString(data.phone),
      discountAppliedAmount: discountCredit > 0 ? String(Number(discountCredit.toFixed(2))) : "",
      discountType: discountCredit > 0 ? discountKind : "none",
      discountLabel: discountCredit > 0 ? getFamilyDiscountLabel(discountKind) : "",
      referralCreditDeductedAmount: discountKind === "referral_customer_credit" && discountCredit > 0 ? String(Number(discountCredit.toFixed(2))) : "",
      taxHandling: manualSalesTax.enabled ? "manual_sales_tax" : "no_sales_tax",
      ...getManualSalesTaxMetadata(manualSalesTax, manualSalesTaxRateId),
    },
  };

  const session = await stripe.checkout.sessions.create(checkoutParams as any);
  const checkoutUrl = session.url || "";
  if (!checkoutUrl) throw new Error("Stripe created the Laundry Rescue deposit checkout, but no hosted checkout link was returned.");

  let emailSent = false;
  let emailWarning = "";

  if (shouldSendEmail && email) {
    try {
      const result = (await sendFamilyInvoiceEmail({
        to: email,
        customerName: fullName,
        requestId,
        invoiceUrl: checkoutUrl,
        invoicePdf: "",
        invoiceNumber: "Shown in Stripe checkout",
        amountDueCents: amountDueNowCents,
        dueDate: null,
        serviceTitle: "Laundry Rescue intro minimum",
        quoteTitle: "Laundry Rescue intro minimum and final-balance choice",
        quoteBreakdownText: [
          customerBreakdownText,
          discountAlreadyAppliedNote,
          manualSalesTax.enabled ? `Manual sales tax of ${manualSalesTax.rate}% is added in Stripe checkout.` : "No sales tax is added unless NestHelper manually enables it before sending.",
          "During Stripe checkout, the customer chooses either auto-charge for any additional weight/add-ons after final dry weight is confirmed or a final payment link before delivery. Laundry is not released until any final balance is fully paid.",
        ].filter(Boolean).join("\n\n"),
        servicePeriodLabel,
        replyToEmail: emailAliases.laundry,
      })) as any;

      if (result?.skipped) {
        emailWarning = "Laundry deposit checkout was created, but the NestHelper email was skipped because email settings or the customer email are missing.";
      } else if (result?.error) {
        emailWarning = result.error?.message || "Laundry deposit checkout was created, but the NestHelper email could not be sent.";
      } else {
        emailSent = true;
      }
    } catch (emailError: any) {
      console.error("Laundry deposit checkout NestHelper email failed", emailError);
      emailWarning = emailError?.message || "Laundry deposit checkout was created, but the NestHelper email could not be sent.";
    }
  }

  const nextStatus = shouldSendEmail && emailSent ? "Deposit Checkout Sent" : "Deposit Checkout Created";

  await requestRef.update({
    status: nextStatus,
    paymentStatus: nextStatus,
    laundryPaymentStatus: nextStatus,
    checkoutUrl,
    checkoutSessionId: session.id,
    familyInvoiceUrl: checkoutUrl,
    familyInvoicePdf: "",
    familyInvoiceEmailSent: emailSent,
    familyInvoiceEmailWarning: emailWarning,
    familyInvoiceDeliveryMethod: shouldSendEmail ? "nesthelper_email" : "manual",
    familyInvoiceServicePeriodLabel: servicePeriodLabel,
    laundryDepositCheckoutUrl: checkoutUrl,
    laundryDepositCheckoutSessionId: session.id,
    laundryDepositExpectedAmountCents: amountDueNowCents,
    laundryDepositNonRefundable: true,
    laundryDepositTaxMode: manualSalesTax.enabled ? "Manual sales tax on Laundry Rescue deposit" : "No sales tax applied",
    laundryDepositManualSalesTaxEnabled: manualSalesTax.enabled,
    laundryDepositManualSalesTaxRate: manualSalesTax.enabled ? manualSalesTax.rate : 0,
    laundryDepositManualSalesTaxRateId: manualSalesTaxRateId,
    laundryFinalPaymentChoiceRequired: true,
    laundryFinalPaymentOptions: "auto_charge_or_invoice_before_delivery",
    updatedAt: FieldValue.serverTimestamp(),
    updatedBy: adminEmail || "admin",
  });

  const reservedCustomerCredit = await reserveAppliedCustomerReferralCreditsForPayment({
    db: getFirebaseAdminDb(),
    requestId,
    requestData: data,
    paymentKind: "laundry_deposit_checkout",
    paymentId: session.id,
    adminEmail,
  });

  return {
    ok: true,
    invoiceId: session.id,
    invoiceNumber: "",
    customerId: typeof session.customer === "string" ? session.customer : "",
    hostedInvoiceUrl: checkoutUrl,
    invoicePdf: "",
    emailSent,
    emailWarning,
    status: nextStatus,
    paymentStatus: nextStatus,
    servicePeriodLabel,
    deliveryMethod: shouldSendEmail ? "nesthelper_email" : "manual",
    isLaundryDepositCheckout: true,
    reservedCustomerCredit,
    manualSalesTaxEnabled: manualSalesTax.enabled,
    manualSalesTaxRate: manualSalesTax.rate,
  };
}

export async function POST(request: Request) {
  try {
    getFirebaseAdminDb();
    const token = request.headers.get("authorization")?.replace("Bearer ", "");
    if (!token || !getApps().length) return NextResponse.json({ ok: false }, { status: 401 });

    const decoded = await getAuth().verifyIdToken(token);
    if (!isAllowedAdminEmail(decoded.email)) return NextResponse.json({ ok: false }, { status: 403 });

    if (!stripe) {
      return NextResponse.json(
        { ok: false, error: "Stripe is not configured. Add STRIPE_SECRET_KEY in Vercel." },
        { status: 500 }
      );
    }

    const body = (await request.json().catch(() => null)) as CreateFamilyInvoiceBody | null;
    const requestId = getString(body?.requestId);
    const shouldSendEmail = body?.sendEmail !== false;
    const manualSalesTax = resolveManualSalesTaxConfig({ enabled: body?.manualSalesTax, rate: body?.manualSalesTaxRate });

    if (!requestId) return NextResponse.json({ ok: false, error: "Missing request ID." }, { status: 400 });

    const db = getFirebaseAdminDb();
    const requestRef = db.collection("serviceRequests").doc(requestId);
    const requestSnap = await requestRef.get();

    if (!requestSnap.exists) return NextResponse.json({ ok: false, error: "Service request not found." }, { status: 404 });

    const data = requestSnap.data() || {};
    if (getString(data.service) === "commercial-reset") {
      return NextResponse.json(
        { ok: false, error: "Use the Commercial Reset invoice tool for Commercial Reset requests." },
        { status: 400 }
      );
    }

    const email = getString(data.email);
    if (!email) return NextResponse.json({ ok: false, error: "Customer email is missing." }, { status: 400 });

    const breakdown = (data.familyPaymentBreakdown || {}) as Record<string, unknown>;
    const familyCheckoutService = getFamilyCheckoutService(data, breakdown);
    const lineItems = Array.isArray(breakdown.lineItems) ? (breakdown.lineItems as Record<string, unknown>[]) : [];
    const amountDueNowCents = moneyToCents(breakdown.amountDueNow);
    const servicePeriodLabel = getString(breakdown.servicePeriodLabel) || formatServicePeriodLabel(breakdown.servicePeriodStart, breakdown.servicePeriodEnd);
    const expectedReferralCredit = getExpectedReferralCreditAmount(data);
    const availableCustomerCredits = await getAvailableCustomerReferralCreditsForEmail(db, data.email, requestId);
    const availableCustomerCreditAmount = getTotalCustomerCreditAmount(availableCustomerCredits);
    const totalRequiredCredit = expectedReferralCredit + availableCustomerCreditAmount;
    const savedDiscountCredit = cleanNumber(breakdown.discountCredit);
    const savedDiscountKind = inferFamilyDiscountKind({
      breakdown,
      requestData: data,
      requiredReferralCreditAmount: totalRequiredCredit,
    });
    const savedDiscountLabel = getFamilyDiscountLabel(savedDiscountKind);
    const discountAlreadyAppliedNote = buildFamilyDiscountAppliedNote({
      kind: savedDiscountKind,
      discountAmount: savedDiscountCredit,
      amountDueNow: amountDueNowCents / 100,
      existingText: [getString(breakdown.customerBreakdownText), getString(breakdown.customerNote)].filter(Boolean).join(" "),
      formatMoney,
    });
    const verifiedReferralCreditApplied = totalRequiredCredit > 0 && savedDiscountCredit > 0;

    if (totalRequiredCredit > 0 && savedDiscountCredit < totalRequiredCredit) {
      return NextResponse.json(
        {
          ok: false,
          error: `This request has a referral/customer credit. Open the Family Payment Breakdown, apply/save the $${totalRequiredCredit} credit, then create the invoice.`,
        },
        { status: 400 }
      );
    }

    if (!lineItems.length || amountDueNowCents <= 0) {
      return NextResponse.json(
        { ok: false, error: "Save a family payment breakdown with an amount due now before creating an invoice." },
        { status: 400 }
      );
    }

    if (familyCheckoutService.checkoutServiceId === "laundry-rescue") {
      const laundryCheckout = await createLaundryDepositCheckoutFromBreakdown({
        stripe,
        requestRef,
        requestId,
        data,
        breakdown,
        amountDueNowCents,
        shouldSendEmail,
        adminEmail: decoded.email || "admin",
        manualSalesTax,
        discountKind: savedDiscountKind,
      });
      return NextResponse.json(laundryCheckout);
    }

    const customerName = getString(data.fullName) || getString(data.contactName) || "NestHelper customer";
    const serviceTitle = familyCheckoutService.checkoutServiceTitle;
    const serviceId = familyCheckoutService.checkoutServiceId;
    const address = getAddress(data);
    const manualSalesTaxRateId = await getOrCreateManualSalesTaxRate(stripe, manualSalesTax, { requestId, serviceId, paymentType: "family_invoice" });
    const customer = await stripe.customers.create({
      email,
      name: customerName,
      phone: getString(data.phone) || undefined,
      address,
      metadata: { requestId, serviceId, requestedServiceId: familyCheckoutService.requestedServiceId, serviceOverrideApplied: familyCheckoutService.serviceOverrideApplied ? "true" : "false" },
    });

    const siteUrl = process.env.NEXT_PUBLIC_SITE_URL || "http://localhost:3000";
    const discountCreditCents = moneyToCents(breakdown.discountCredit);
    const positiveLineSubtotalCents = lineItems.reduce((sum, line) => sum + moneyToCents(line.amount), 0);
    const preTaxDiscountCents = Math.min(discountCreditCents, positiveLineSubtotalCents);
    const preTaxDiscountCouponId = await createManualDiscountCoupon(stripe, {
      amountCents: preTaxDiscountCents,
      name: `${savedDiscountLabel} ${formatMoney(preTaxDiscountCents / 100)}`,
      metadata: {
        requestId,
        serviceId,
        requestedServiceId: familyCheckoutService.requestedServiceId,
        paymentType: "family_invoice",
        discountType: savedDiscountKind,
        creditType: verifiedReferralCreditApplied ? "referral_customer_credit" : "none",
      },
    });

    const invoice = await stripe.invoices.create({
      customer: customer.id,
      collection_method: "send_invoice",
      days_until_due: 7,
      automatic_tax: { enabled: false },
      discounts: preTaxDiscountCouponId ? [{ coupon: preTaxDiscountCouponId }] : undefined,
      auto_advance: false,
      description: getString(breakdown.quoteTitle) || `${serviceTitle} invoice`,
      footer:
        getString(breakdown.customerNote) ||
        "Final service is based on approved scope, timing, access, and reviewed add-ons. Additional approved work may be invoiced separately.",
      metadata: {
        requestId,
        serviceId,
        serviceTitle,
        requestedServiceId: familyCheckoutService.requestedServiceId,
        requestedServiceTitle: familyCheckoutService.requestedServiceTitle,
        serviceOverrideApplied: familyCheckoutService.serviceOverrideApplied ? "true" : "false",
        paymentType: "family_invoice",
        servicePeriodStart: getString(breakdown.servicePeriodStart),
        servicePeriodEnd: getString(breakdown.servicePeriodEnd),
        servicePeriodLabel,
        siteUrl,
        discountAppliedAmount: preTaxDiscountCents > 0 ? String(Number((preTaxDiscountCents / 100).toFixed(2))) : "",
        discountType: preTaxDiscountCents > 0 ? savedDiscountKind : "none",
        discountLabel: preTaxDiscountCents > 0 ? savedDiscountLabel : "",
        discountMethod: preTaxDiscountCents > 0 ? "stripe_coupon_before_manual_tax" : "none",
        discountCouponId: preTaxDiscountCouponId,
        referralCreditDeductedAmount: verifiedReferralCreditApplied && preTaxDiscountCents > 0 ? String(Number((preTaxDiscountCents / 100).toFixed(2))) : "",
        referralCreditDiscountMethod: verifiedReferralCreditApplied && preTaxDiscountCents > 0 ? "stripe_coupon_before_manual_tax" : "none",
        referralCreditDiscountCouponId: verifiedReferralCreditApplied ? preTaxDiscountCouponId : "",
        taxHandling: manualSalesTax.enabled ? "manual_sales_tax_after_discount" : "no_sales_tax",
        ...getManualSalesTaxMetadata(manualSalesTax, manualSalesTaxRateId),
      },
    });

    let attachedLineCount = 0;

    for (const line of lineItems) {
      const amount = moneyToCents(line.amount);
      if (amount <= 0) continue;
      await stripe.invoiceItems.create({
        customer: customer.id,
        invoice: invoice.id,
        currency: "usd",
        amount,
        description: buildLineDescription(line, servicePeriodLabel),
        discountable: true,
        metadata: {
          requestId,
          serviceId: getString(data.service) || "family-service",
          preset: getString(line.preset),
          lineLabel: getString(line.label) || "NestHelper family line item",
          taxMode: manualSalesTax.enabled ? "manual_sales_tax_after_discount" : "no_sales_tax",
        },
        ...manualTaxRatesParam(manualSalesTaxRateId),
      } as any);
      attachedLineCount += 1;
    }

    if (attachedLineCount === 0) {
      return NextResponse.json(
        { ok: false, error: "No billable invoice line items were attached. Save a breakdown with at least one positive line item before creating an invoice." },
        { status: 400 }
      );
    }

    const finalized = await stripe.invoices.finalizeInvoice(invoice.id, { auto_advance: false });
    const hostedInvoiceUrl = finalized.hosted_invoice_url || "";
    const invoicePdf = finalized.invoice_pdf || "";

    if ((finalized.amount_due ?? 0) <= 0) {
      await requestRef.update({
        familyInvoiceId: finalized.id,
        familyInvoiceNumber: finalized.number || "",
        familyInvoiceUrl: hostedInvoiceUrl,
        familyInvoicePdf: invoicePdf,
        familyInvoiceAmountDue: finalized.amount_due ?? null,
        familyInvoiceEmailWarning: "Stripe finalized this family invoice at $0.00, so NestHelper did not email it. Review the saved breakdown and try again.",
        familyInvoiceCreatedAt: FieldValue.serverTimestamp(),
        updatedAt: FieldValue.serverTimestamp(),
        updatedBy: decoded.email || "admin",
      });
      return NextResponse.json({ ok: false, error: "Stripe finalized the family invoice at $0.00. The invoice link was not emailed." }, { status: 500 });
    }

    if (!hostedInvoiceUrl) {
      return NextResponse.json(
        { ok: false, error: "Stripe created the invoice, but no hosted invoice link was returned. Open the invoice in Stripe or try again." },
        { status: 500 }
      );
    }

    let emailSent = false;
    let emailWarning = "";

    if (shouldSendEmail) {
      try {
        const result = (await sendFamilyInvoiceEmail({
          to: email,
          customerName,
          requestId,
          invoiceUrl: hostedInvoiceUrl,
          invoicePdf,
          invoiceNumber: finalized.number,
          amountDueCents: finalized.amount_due,
          dueDate: finalized.due_date,
          serviceTitle,
          quoteTitle: getString(breakdown.quoteTitle) || `${serviceTitle} payment breakdown`,
          quoteBreakdownText: [getString(breakdown.customerBreakdownText), discountAlreadyAppliedNote].filter(Boolean).join("\n\n"),
          servicePeriodLabel,
          replyToEmail: emailAliases.billing,
        })) as any;

        if (result?.skipped) {
          emailWarning = "Invoice created, but the NestHelper email was skipped because email settings or the customer email are missing.";
        } else if (result?.error) {
          emailWarning = result.error?.message || "Invoice created, but the NestHelper email could not be sent.";
        } else {
          emailSent = true;
        }
      } catch (emailError: any) {
        console.error("Family invoice NestHelper email failed", emailError);
        emailWarning = emailError?.message || "Invoice created, but the NestHelper email could not be sent.";
      }
    }

    const nextStatus = shouldSendEmail && emailSent ? "Invoice Link Sent" : "Invoice Created";

    await requestRef.update({
      status: nextStatus,
      paymentStatus: nextStatus,
      familyInvoiceId: finalized.id,
      familyInvoiceNumber: finalized.number || "",
      familyInvoiceUrl: hostedInvoiceUrl,
      familyInvoicePdf: invoicePdf,
      familyInvoiceAmountDue: finalized.amount_due ?? null,
      familyInvoiceServicePeriodStart: getString(breakdown.servicePeriodStart),
      familyInvoiceServicePeriodEnd: getString(breakdown.servicePeriodEnd),
      familyInvoiceServicePeriodLabel: servicePeriodLabel,
      familyInvoiceServiceId: serviceId,
      familyInvoiceServiceTitle: serviceTitle,
      familyInvoiceRequestedServiceId: familyCheckoutService.requestedServiceId,
      familyInvoiceRequestedServiceTitle: familyCheckoutService.requestedServiceTitle,
      familyInvoiceServiceOverrideApplied: familyCheckoutService.serviceOverrideApplied,
      familyInvoiceCustomerId: customer.id,
      familyInvoiceDeliveryMethod: shouldSendEmail ? "nesthelper_email" : "manual",
      familyInvoiceEmailSent: emailSent,
      familyInvoiceEmailWarning: emailWarning,
      familyInvoiceCreatedAt: FieldValue.serverTimestamp(),
      familyInvoiceSentAt: shouldSendEmail && emailSent ? FieldValue.serverTimestamp() : null,
      familyInvoiceCreatedBy: decoded.email || "admin",
      familyInvoiceTaxMode: manualSalesTax.enabled ? "Manual sales tax after discount" : "No sales tax",
      familyInvoiceDiscountMethod: preTaxDiscountCents > 0 ? "Stripe coupon before manual tax" : "none",
      familyInvoiceDiscountCouponId: preTaxDiscountCouponId,
      familyInvoiceDiscountCents: preTaxDiscountCents,
      familyInvoiceDiscountAmount: Number((preTaxDiscountCents / 100).toFixed(2)),
      familyInvoiceDiscountType: preTaxDiscountCents > 0 ? savedDiscountKind : "none",
      familyInvoiceDiscountLabel: preTaxDiscountCents > 0 ? savedDiscountLabel : "",
      ...getManualSalesTaxFirestoreFields(manualSalesTax, manualSalesTaxRateId),
      updatedAt: FieldValue.serverTimestamp(),
      updatedBy: decoded.email || "admin",
    });

    const reservedCustomerCredit = await reserveAppliedCustomerReferralCreditsForPayment({
      db,
      requestId,
      requestData: data,
      paymentKind: serviceId === "laundry-rescue" ? "laundry_deposit_checkout" : "family_invoice",
      paymentId: finalized.id,
      adminEmail: decoded.email || "admin",
    });

    return NextResponse.json({
      ok: true,
      invoiceId: finalized.id,
      invoiceNumber: finalized.number,
      customerId: customer.id,
      hostedInvoiceUrl,
      invoicePdf,
      emailSent,
      emailWarning,
      status: nextStatus,
      paymentStatus: nextStatus,
      servicePeriodLabel,
      deliveryMethod: shouldSendEmail ? "nesthelper_email" : "manual",
      amountDueCents: finalized.amount_due ?? 0,
      serviceId,
      serviceTitle,
      discountAmount: Number((preTaxDiscountCents / 100).toFixed(2)),
      discountLabel: preTaxDiscountCents > 0 ? savedDiscountLabel : "",
      createdAtIso: new Date(finalized.created * 1000).toISOString(),
      reservedCustomerCredit,
      manualSalesTaxEnabled: manualSalesTax.enabled,
      manualSalesTaxRate: manualSalesTax.rate,
      preTaxDiscountAmount: preTaxDiscountCents / 100,
      preTaxDiscountCouponId,
    });
  } catch (error: any) {
    console.error("Unable to create family invoice", error);
    return NextResponse.json({ ok: false, error: error?.message || "Unable to create family invoice." }, { status: 500 });
  }
}
