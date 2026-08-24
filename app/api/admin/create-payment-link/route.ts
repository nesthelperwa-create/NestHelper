import { NextResponse } from "next/server";
import { FieldValue } from "firebase-admin/firestore";
import { randomBytes } from "crypto";
import { getAuth } from "firebase-admin/auth";
import { getApps } from "firebase-admin/app";
import Stripe from "stripe";
import { isAllowedAdminEmail } from "@/lib/adminAuth";
import { emailAliases } from "@/lib/emailRouting";
import { getFirebaseAdminDb } from "@/lib/firebaseAdmin";
import { services } from "@/lib/services";
import { getStripePriceId } from "@/lib/stripePriceMap";
import { sendPaymentLinkEmail } from "@/lib/sendPaymentLinkEmail";
import { getAvailableCustomerReferralCreditsForEmail, getTotalCustomerCreditAmount, reserveAppliedCustomerReferralCreditsForPayment } from "@/lib/referrals";
import { buildFamilyDiscountAppliedNote, getFamilyDiscountLabel, inferFamilyDiscountKind } from "@/lib/familyDiscounts";
import { getManualSalesTaxFirestoreFields, getManualSalesTaxMetadata, getOrCreateManualSalesTaxRate, manualTaxRatesParam, resolveManualSalesTaxConfig } from "@/lib/stripeManualTax";

export const runtime = "nodejs";

const stripe = process.env.STRIPE_SECRET_KEY ? new Stripe(process.env.STRIPE_SECRET_KEY) : null;
const laundryProductTaxCode = (process.env.STRIPE_LAUNDRY_TAX_CODE || "txcd_20090012").trim();
const nontaxableProductTaxCode = (process.env.STRIPE_NONTAXABLE_TAX_CODE || "txcd_00000000").trim();
const commercialCleaningTaxCode = (process.env.STRIPE_COMMERCIAL_CLEANING_TAX_CODE || "txcd_20010004").trim();

type CreatePaymentLinkBody = {
  requestId?: string;
  mode?: "standard" | "founding"; // legacy values are accepted but always treated as standard
  sendEmail?: boolean;
  customInitial?: boolean;
  customAmount?: number | string;
  customTitle?: string;
  customNote?: string;
  includeQuoteBreakdown?: boolean;
  includeFamilyBreakdown?: boolean;
  manualSalesTax?: boolean | string;
  manualSalesTaxRate?: number | string;
};


function getString(value: unknown) {
  return typeof value === "string" ? value.trim() : "";
}

function cleanNumber(value: unknown) {
  const num = typeof value === "string" ? Number(value.replace(/[^0-9.-]/g, "")) : Number(value);
  return Number.isFinite(num) ? num : 0;
}

function moneyToCents(value: number) {
  return Math.round(Math.max(0, value) * 100);
}

function formatMoney(value: number) {
  return new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" }).format(Number.isFinite(value) ? value : 0);
}

function createCheckoutAccessToken() {
  return randomBytes(24).toString("hex");
}


function makeCustomerSafePaymentSummaryText(value: string) {
  return value
    .replace(/Customer-facing draft estimate/gi, "Customer-facing payment summary")
    .replace(/customer-facing draft estimate/gi, "customer-facing payment summary")
    .replace(/draft estimate/gi, "payment summary")
    .replace(/draft total/gi, "amount summary")
    .replace(/payment breakdown/gi, "payment summary")
    .replace(/quote breakdown/gi, "payment summary")
    .replace(/selected roor\b/gi, "selected rooms")
    .replace(/Reviewed amount for selected rooms or focused areas such as kitchen, bathroom\(s\), pantry, closet, playroom, laundry area, garage, fridge, oven, or a few rooms\.?/gi, "Reviewed amount for selected rooms or focused areas.")
    .replace(/\s*Review(?:ed)? before sending\.?/gi, "")
    .trim();
}

function getStripeServiceAddress(data: Record<string, unknown>): Stripe.AddressParam | undefined {
  const line1 = getString(data.serviceAddressLine1) || getString(data.address) || getString(data.serviceAddress) || getString(data.streetAddress);
  const line2 = getString(data.serviceAddressLine2) || getString(data.address2) || getString(data.unit) || getString(data.apartment);
  const city = getString(data.serviceCity) || getString(data.city);
  const state = getString(data.serviceState) || getString(data.state) || "WA";
  const postal_code = getString(data.serviceZip) || getString(data.zip) || getString(data.zipCode) || getString(data.postalCode);

  if (!line1 || !city || !postal_code) return undefined;
  return {
    line1,
    line2: line2 || undefined,
    city,
    state,
    postal_code,
    country: "US",
  };
}

async function createStripeCustomerFromRequestAddress({
  data,
  requestId,
  serviceId,
  serviceTitle,
}: {
  data: Record<string, unknown>;
  requestId: string;
  serviceId: string;
  serviceTitle: string;
}) {
  if (!stripe) return null;
  const address = getStripeServiceAddress(data);
  if (!address) return null;

  return stripe.customers.create({
    email: getString(data.email) || undefined,
    name: getString(data.fullName) || getString(data.contactName) || undefined,
    phone: getString(data.phone) || undefined,
    address,
    metadata: {
      requestId,
      serviceId,
      serviceTitle,
      addressSource: "nesthelper_service_request",
    },
  });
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
  return raw.includes("laundry") ? 15 : 25;
}

function getLaundryDepositAmount(customAmount: number, useCustomInitial: boolean) {
  if (useCustomInitial && customAmount > 0) return customAmount;
  return 59;
}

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

function formatServicePeriodLabel(start: unknown, end: unknown) {
  const cleanStart = getString(start);
  const cleanEnd = getString(end);
  if (cleanStart && cleanEnd) return `${cleanStart} to ${cleanEnd}`;
  if (cleanStart) return `Starts ${cleanStart}`;
  if (cleanEnd) return `Through ${cleanEnd}`;
  return "";
}

function getServicePriceLabel(serviceId: string) {
  const service = services.find((item) => item.id === serviceId);
  if (!service) return "";
  return service.standardPrice;
}

function getDefaultCustomTitle(serviceTitle: string, isLaundryRescue: boolean) {
  return isLaundryRescue ? "Laundry Rescue custom intro minimum" : `${serviceTitle} custom checkout`;
}

function statusTextLooksPaid(value: unknown) {
  const text = getString(value).toLowerCase().replace(/\s+/g, " ");
  if (!text) return false;
  if (/\b(unpaid|not paid|no payment|payment due|pending payment)\b/.test(text)) return false;
  return /\b(paid|payment received|deposit paid|invoice paid|initial paid|additional paid|fully paid|final balance paid)\b/.test(text);
}

function requestLooksAlreadyPaid(data: Record<string, unknown>) {
  return [
    data.status,
    data.paymentStatus,
    data.checkoutStatus,
    data.laundryPaymentStatus,
    data.familyInvoiceStatus,
    data.invoiceStatus,
    data.additionalPaymentStatus,
    data.commercialInvoiceStatus,
    data.laundryFinalInvoiceStatus,
  ].some(statusTextLooksPaid) || Boolean(data.paidAt || data.paymentReceivedAt || data.laundryFinalBalancePaidAt || data.depositPaidAt || data.laundryDepositPaidAt);
}

function requestLooksClosedOrInactive(data: Record<string, unknown>) {
  const status = getString(data.status).toLowerCase().replace(/\s+/g, " ");
  return Boolean(status) && (
    status === "archived" ||
    status === "canceled" ||
    status === "cancelled" ||
    status === "declined" ||
    status === "rejected" ||
    status === "not eligible" ||
    status.startsWith("closed") ||
    status.includes("no response")
  );
}


const COMMERCIAL_TAXABLE_PRESETS = new Set([
  "firstTimeReset",
  "carpetDeepCleaning",
  "spotTreatment",
  "floorScrub",
  "buffShine",
  "waxFinish",
  "stripWax",
  "turnover",
  "linenRestock",
]);

const COMMERCIAL_NONTAXABLE_PRESETS = new Set([
  "routineVisit",
  "recurringMonthly",
  "laborHours",
]);

function getCommercialLineTaxMode(line: Record<string, unknown>) {
  const preset = getString(line.preset);
  const explicitTaxMode = getString(line.taxMode || line.taxStatus || line.taxable).toLowerCase();
  const searchable = [line.label, line.description, line.note]
    .map((value) => getString(value).toLowerCase())
    .filter(Boolean)
    .join(" ");

  if (["taxable", "sales_tax", "sales tax", "true", "yes"].includes(explicitTaxMode)) return "taxable";
  if (["nontaxable", "non_taxable", "no_tax", "no tax", "false", "no"].includes(explicitTaxMode)) return "nontaxable";
  if (COMMERCIAL_TAXABLE_PRESETS.has(preset)) return "taxable";
  if (COMMERCIAL_NONTAXABLE_PRESETS.has(preset)) return "nontaxable";
  if (/\b(carpet|deep clean|deep-clean|first[-\s]?time|floor scrub|buff|shine|wax|strip|turnover|linen|restock|specialty|specialized|non[-\s]?repetitive)\b/.test(searchable)) return "taxable";
  return "nontaxable";
}

function commercialBreakdownHasTaxableLines(breakdown: Record<string, unknown>) {
  const lines = Array.isArray(breakdown.lineItems) ? (breakdown.lineItems as Record<string, unknown>[]) : [];
  return lines.some((line) => getCommercialLineTaxMode(line) === "taxable");
}

export async function POST(request: Request) {
  try {
    getFirebaseAdminDb(); // initializes Firebase Admin app
    const token = request.headers.get("authorization")?.replace("Bearer ", "");
    if (!token || !getApps().length) return NextResponse.json({ ok: false }, { status: 401 });

    const decoded = await getAuth().verifyIdToken(token);
    if (!isAllowedAdminEmail(decoded.email)) return NextResponse.json({ ok: false }, { status: 403 });

    if (!stripe) {
      return NextResponse.json({ ok: false, error: "Stripe is not configured. Add STRIPE_SECRET_KEY in Vercel." }, { status: 500 });
    }

    const body = (await request.json().catch(() => null)) as CreatePaymentLinkBody | null;
    const requestId = getString(body?.requestId);
    const mode = "standard" as const;
    const shouldSendEmail = body?.sendEmail !== false;
    const useCustomInitial = Boolean(body?.customInitial);
    const shouldIncludeQuoteBreakdown = body?.includeQuoteBreakdown !== false;
    const shouldIncludeFamilyBreakdown = body?.includeFamilyBreakdown !== false;
    const manualSalesTax = resolveManualSalesTaxConfig({ enabled: body?.manualSalesTax, rate: body?.manualSalesTaxRate });

    if (!requestId) {
      return NextResponse.json({ ok: false, error: "Missing request ID." }, { status: 400 });
    }

    const db = getFirebaseAdminDb();
    const requestRef = db.collection("serviceRequests").doc(requestId);
    const requestSnap = await requestRef.get();

    if (!requestSnap.exists) {
      return NextResponse.json({ ok: false, error: "Service request not found." }, { status: 404 });
    }

    const data = requestSnap.data() || {};
    const requestedServiceId = getString(data.service);
    const requestedServiceTitle = getString(data.selectedServiceTitle) || services.find((item) => item.id === requestedServiceId)?.title || requestedServiceId || "NestHelper service";
    const savedFamilyBreakdown = (data.familyPaymentBreakdown || {}) as Record<string, unknown>;
    const checkoutServiceOverrideId = getString(savedFamilyBreakdown.checkoutServiceId);
    const checkoutServiceOverrideTitle = getString(savedFamilyBreakdown.checkoutServiceLabel || savedFamilyBreakdown.serviceLabel);
    const hasFamilyServiceOverride = requestedServiceId !== "commercial-reset" && Boolean(checkoutServiceOverrideId);
    const serviceId = hasFamilyServiceOverride ? checkoutServiceOverrideId : requestedServiceId;
    const serviceTitle = hasFamilyServiceOverride
      ? checkoutServiceOverrideTitle || services.find((item) => item.id === serviceId)?.title || serviceId || "NestHelper service"
      : requestedServiceTitle;

    if (requestLooksAlreadyPaid(data)) {
      return NextResponse.json(
        { ok: false, error: "This request already looks paid or completed. Do not create another checkout link unless you intentionally create a separate additional-payment request." },
        { status: 409 }
      );
    }

    if (requestLooksClosedOrInactive(data)) {
      return NextResponse.json(
        { ok: false, error: "This request is closed, canceled, archived, or inactive. Reopen/create a new request before sending a checkout link." },
        { status: 409 }
      );
    }

    const isLaundryRescue = serviceId === "laundry-rescue";
    const isCommercialReset = requestedServiceId === "commercial-reset";
    const savedCommercialBreakdown = (data.commercialQuoteBreakdown || {}) as Record<string, unknown>;
    const savedCommercialBreakdownText = isCommercialReset ? getString(savedCommercialBreakdown.customerBreakdownText) : "";
    const savedFamilyBreakdownText = !isCommercialReset ? getString(savedFamilyBreakdown.customerBreakdownText) : "";
    const customerSafeFamilyBreakdownText = makeCustomerSafePaymentSummaryText(savedFamilyBreakdownText);
    const servicePeriodLabel = isCommercialReset
      ? getString(savedCommercialBreakdown.servicePeriodLabel) || formatServicePeriodLabel(savedCommercialBreakdown.servicePeriodStart, savedCommercialBreakdown.servicePeriodEnd)
      : getString(savedFamilyBreakdown.servicePeriodLabel) || formatServicePeriodLabel(savedFamilyBreakdown.servicePeriodStart, savedFamilyBreakdown.servicePeriodEnd);

    if (!serviceId) {
      return NextResponse.json({ ok: false, error: "Missing service selection for this request." }, { status: 400 });
    }

    const customAmount = cleanNumber(body?.customAmount);
    const customAmountCents = moneyToCents(customAmount);
    const customTitle = getString(body?.customTitle) || getDefaultCustomTitle(serviceTitle, isLaundryRescue);
    const customNote = getString(body?.customNote);
    const priceId = useCustomInitial || isLaundryRescue ? "" : getStripePriceId(serviceId, mode);

    if (useCustomInitial && customAmountCents <= 0) {
      return NextResponse.json({ ok: false, error: "Enter a custom initial amount greater than $0." }, { status: 400 });
    }

    if (!isLaundryRescue && !useCustomInitial && !priceId) {
      return NextResponse.json(
        { ok: false, error: `Missing Stripe ${mode} price ID for this service. Check the service selection and Vercel Stripe price env vars.` },
        { status: 400 }
      );
    }

    const expectedReferralCredit = !isCommercialReset ? getExpectedReferralCreditAmount(data) : 0;
    const availableCustomerCredits = !isCommercialReset ? await getAvailableCustomerReferralCreditsForEmail(db, data.email, requestId) : [];
    const availableCustomerCreditAmount = getTotalCustomerCreditAmount(availableCustomerCredits);
    const totalRequiredCredit = expectedReferralCredit + availableCustomerCreditAmount;
    const savedDiscountCredit = cleanNumber(savedFamilyBreakdown.discountCredit);
    const savedDiscountKind = inferFamilyDiscountKind({
      breakdown: savedFamilyBreakdown,
      requestData: data,
      requiredReferralCreditAmount: totalRequiredCredit,
    });
    const savedDiscountLabel = getFamilyDiscountLabel(savedDiscountKind);
    const discountAlreadyAppliedNote = !isCommercialReset
      ? buildFamilyDiscountAppliedNote({
          kind: savedDiscountKind,
          discountAmount: savedDiscountCredit,
          amountDueNow: useCustomInitial ? customAmount : cleanNumber(savedFamilyBreakdown.amountDueNow),
          existingText: [customNote, customerSafeFamilyBreakdownText].filter(Boolean).join(" "),
          formatMoney,
        })
      : "";
    const verifiedReferralCreditApplied = totalRequiredCredit > 0 && savedDiscountCredit > 0;
    if (totalRequiredCredit > 0 && (!useCustomInitial || savedDiscountCredit < totalRequiredCredit)) {
      return NextResponse.json(
        {
          ok: false,
          error: `This request has a referral/customer credit. Open the Family Payment Breakdown, apply/save the $${totalRequiredCredit} credit, then use Fill checkout with credit price or create a family invoice.`,
        },
        { status: 400 }
      );
    }
    if (!isCommercialReset && !isLaundryRescue && savedDiscountCredit > 0 && !useCustomInitial) {
      return NextResponse.json(
        {
          ok: false,
          error: `The saved payment summary includes a ${savedDiscountLabel.toLowerCase()} of ${formatMoney(savedDiscountCredit)}. Use Fill checkout amount from the Family Payment Breakdown so the checkout charge matches the saved amount due.`,
        },
        { status: 400 }
      );
    }

    const email = getString(data.email);
    const fullName = getString(data.fullName);
    const phone = getString(data.phone);
    const siteUrl = process.env.NEXT_PUBLIC_SITE_URL || "http://localhost:3000";
    const existingCheckoutAccessToken = getString(data.checkoutAccessToken);
    const checkoutAccessToken = existingCheckoutAccessToken || createCheckoutAccessToken();
    const smartCheckoutUrl = `${siteUrl}/pay/${checkoutAccessToken}`;
    const laundryDepositAmount = getLaundryDepositAmount(customAmount, useCustomInitial);
    const laundryDepositAmountCents = moneyToCents(laundryDepositAmount);
    const manualSalesTaxRateId = await getOrCreateManualSalesTaxRate(stripe, manualSalesTax, { requestId, serviceId, paymentType: isLaundryRescue ? "laundry_deposit" : "quick_checkout" });

    const lineItems = isLaundryRescue
      ? [
          {
            price_data: {
              currency: "usd",
              unit_amount: laundryDepositAmountCents,
              tax_behavior: "exclusive" as const,
              product_data: {
                tax_code: laundryProductTaxCode,
                name: useCustomInitial ? customTitle : "Laundry Rescue non-refundable intro minimum",
                description: [
                  customNote || "Non-refundable Laundry Rescue intro minimum. The $59 minimum includes pickup, wash, dry, fold, return, and up to about 26.2 lbs. Additional laundry, add-ons, bulky items, or approved changes are reviewed separately.",
                  discountAlreadyAppliedNote,
                  "Final balance is handled after final dry weight is confirmed. The customer chooses auto-charge or a final payment link before delivery during checkout.",
                ].filter(Boolean).join("\n"),
              },
            },
            quantity: 1,
          },
        ]
      : useCustomInitial
        ? [
            {
              price_data: {
                currency: "usd",
                unit_amount: customAmountCents,
                tax_behavior: "exclusive" as const,
                product_data: {
                  tax_code: isCommercialReset && commercialBreakdownHasTaxableLines(savedCommercialBreakdown) ? commercialCleaningTaxCode : nontaxableProductTaxCode,
                  name: customTitle,
                  description: [customNote || `${serviceTitle} — ${formatMoney(customAmount)}`, discountAlreadyAppliedNote, servicePeriodLabel ? `Service period: ${servicePeriodLabel}` : ""].filter(Boolean).join("\n"),
                },
              },
              quantity: 1,
            },
          ]
        : [{ price: priceId, quantity: 1 }];

    const checkoutLineItems = manualSalesTaxRateId
      ? lineItems.map((item) => ({ ...item, ...manualTaxRatesParam(manualSalesTaxRateId) }))
      : lineItems;

    const successPaymentType = isLaundryRescue ? "laundry_deposit" : useCustomInitial ? "custom_initial" : "service_payment";
    const checkoutParams: any = {
      mode: "payment",
      line_items: checkoutLineItems,
      automatic_tax: { enabled: false },
      billing_address_collection: "required",
      phone_number_collection: { enabled: true },
      allow_promotion_codes: !useCustomInitial && !isLaundryRescue,
      customer_email: email || undefined,
      client_reference_id: requestId,
      success_url: `${siteUrl}/checkout?success=true&payment_type=${successPaymentType}&service_id=${encodeURIComponent(serviceId)}&session_id={CHECKOUT_SESSION_ID}`,
      cancel_url: `${siteUrl}/checkout?cancelled=true&payment_type=${successPaymentType}&service_id=${encodeURIComponent(serviceId)}&request_id=${requestId}`,
      metadata: {
        requestId,
        serviceId,
        serviceTitle,
        requestedServiceId,
        requestedServiceTitle,
        serviceOverrideApplied: hasFamilyServiceOverride ? "true" : "false",
        paymentMode: useCustomInitial ? "custom" : mode,
        paymentType: isLaundryRescue ? "laundry_deposit" : "service_payment",
        customInitialPayment: useCustomInitial ? "true" : "false",
        customInitialTitle: useCustomInitial ? customTitle : "",
        customInitialNote: useCustomInitial ? customNote : "",
        customInitialAmount: useCustomInitial ? String(Number(customAmount.toFixed(2))) : "",
        laundryDepositNonRefundable: isLaundryRescue ? "true" : "",
        laundryDepositAmount: isLaundryRescue ? String(Number(laundryDepositAmount.toFixed(2))) : "",
        laundryFinalPaymentOptions: isLaundryRescue ? "auto_charge_or_invoice_before_delivery" : "",
        taxHandling: manualSalesTax.enabled
          ? "manual_sales_tax"
          : "no_sales_tax",
        ...getManualSalesTaxMetadata(manualSalesTax, manualSalesTaxRateId),
        servicePeriodLabel,
        servicePeriodStart: isCommercialReset ? getString(savedCommercialBreakdown.servicePeriodStart) : getString(savedFamilyBreakdown.servicePeriodStart),
        servicePeriodEnd: isCommercialReset ? getString(savedCommercialBreakdown.servicePeriodEnd) : getString(savedFamilyBreakdown.servicePeriodEnd),
        checkoutAccessToken,
        customerName: fullName,
        customerEmail: email,
        customerPhone: phone,
        discountAppliedAmount: savedDiscountCredit > 0 ? String(Number(savedDiscountCredit.toFixed(2))) : "",
        discountType: savedDiscountCredit > 0 ? savedDiscountKind : "none",
        discountLabel: savedDiscountCredit > 0 ? savedDiscountLabel : "",
        referralCreditDeductedAmount: verifiedReferralCreditApplied ? String(Number(savedDiscountCredit.toFixed(2))) : "",
      },
    };

    if (isLaundryRescue) {
      const customerWithServiceAddress = await createStripeCustomerFromRequestAddress({ data, requestId, serviceId, serviceTitle });
      if (customerWithServiceAddress) {
        checkoutParams.customer = customerWithServiceAddress.id;
        delete checkoutParams.customer_email;
        checkoutParams.customer_update = { address: "auto", name: "auto", shipping: "auto" };
        checkoutParams.metadata.serviceAddressProvidedToStripe = "true";
      } else {
        checkoutParams.customer_creation = "always";
      }
      checkoutParams.payment_method_types = ["card"];
      checkoutParams.payment_intent_data = { setup_future_usage: "off_session" };
      checkoutParams.custom_fields = buildLaundryFinalPaymentCustomFields();
      checkoutParams.custom_text = {
        submit: {
          message:
            "Laundry Rescue intro minimum is non-refundable and includes pickup, wash, dry, fold, return, and up to about 26.2 lbs of final dry-weight laundry. If you choose auto-charge, NestHelper may charge your saved payment method for any additional laundry, approved add-ons, or bulky items after dry weight is confirmed. If you choose the final-payment-link option, laundry is held until the final balance is fully paid.",
        },
      };
    }

    const session = await stripe.checkout.sessions.create(checkoutParams as any);

    // Snapshot the exact Stripe totals when this checkout session is created.
    // These values are intentionally saved separately from the editable estimate builder
    // so Admin can always show what the current customer checkout was created for.
    const checkoutAmountSubtotalCents = Math.max(0, Number(session.amount_subtotal ?? 0));
    const checkoutAmountTotalCents = Math.max(0, Number(session.amount_total ?? checkoutAmountSubtotalCents));
    const checkoutTaxAmountCents = Math.max(0, Number(session.total_details?.amount_tax ?? 0));
    const checkoutUrl = session.url || "";
    const replyToEmail = isLaundryRescue ? emailAliases.laundry : isCommercialReset ? emailAliases.commercial : emailAliases.billing;
    const servicePrice = isLaundryRescue
      ? `${formatMoney(laundryDepositAmount)} non-refundable intro minimum + tax; includes pickup, wash, dry, fold, return, and up to about 26.2 lbs`
      : useCustomInitial
        ? savedDiscountCredit > 0
          ? savedDiscountKind === "launch_pricing"
            ? `${formatMoney(customAmount)} launch pricing`
            : `${formatMoney(customAmount)} custom checkout after ${formatMoney(savedDiscountCredit)} ${savedDiscountLabel.toLowerCase()}`
          : `${formatMoney(customAmount)} custom initial checkout`
        : getServicePriceLabel(serviceId);
    let emailSent = false;
    let emailError = "";

    if (shouldSendEmail && email && checkoutUrl) {
      try {
        await sendPaymentLinkEmail({
          to: email,
          customerName: fullName,
          requestId,
          serviceTitle: useCustomInitial ? customTitle : serviceTitle,
          servicePrice,
          paymentUrl: smartCheckoutUrl,
          preferredDate: getString(data.preferredDate),
          preferredWindow: getString(data.preferredWindow),
          city: getString(data.city),
          replyToEmail,
          quoteBreakdownText: isLaundryRescue
            ? [
                discountAlreadyAppliedNote,
                "This intro minimum is non-refundable and includes pickup, wash, dry, fold, return, and up to about 26.2 lbs of final dry-weight laundry. During Stripe checkout, the customer chooses either auto-charge for any additional weight/add-ons after final dry weight is confirmed or a final payment link before delivery. Laundry is not released until any final balance is fully paid."
              ].filter(Boolean).join("\n\n")
            : isCommercialReset && useCustomInitial && shouldIncludeQuoteBreakdown
              ? savedCommercialBreakdownText
              : !isCommercialReset && shouldIncludeFamilyBreakdown
                ? [customerSafeFamilyBreakdownText, discountAlreadyAppliedNote].filter(Boolean).join("\n\n")
                : "",
          quoteBreakdownTitle: isLaundryRescue
            ? "Laundry Rescue deposit and final-balance choice"
            : isCommercialReset
              ? "Commercial Reset quote summary"
              : customerSafeFamilyBreakdownText
                ? "NestHelper payment summary"
                : undefined,
        });
        emailSent = true;
      } catch (error) {
        console.error("Payment link email failed", error);
        emailError = "Checkout link was created, but the email failed. Copy and send the link manually.";
      }
    }

    const updatePayload: Record<string, unknown> = {
      status: isLaundryRescue ? "Deposit Checkout Sent" : "Checkout Sent",
      paymentStatus: isLaundryRescue ? "Deposit Checkout Sent" : "Checkout Sent",
      laundryPaymentStatus: isLaundryRescue ? "Deposit Checkout Sent" : data.laundryPaymentStatus || null,
      paymentMode: useCustomInitial ? "custom" : mode,
      checkoutUrl: smartCheckoutUrl,
      smartCheckoutUrl,
      stripeCheckoutUrl: checkoutUrl,
      checkoutSessionId: session.id,
      checkoutAccessToken,
      checkoutAccessTokenCreatedAt: existingCheckoutAccessToken ? data.checkoutAccessTokenCreatedAt || null : FieldValue.serverTimestamp(),
      checkoutLinkType: "smart_checkout",
      stripePriceId: priceId || null,
      checkoutCreatedAt: FieldValue.serverTimestamp(),
      checkoutSentAt: emailSent ? FieldValue.serverTimestamp() : null,
      checkoutEmailSent: emailSent,
      checkoutEmailError: emailError,
      checkoutIncludedQuoteBreakdown: Boolean(isCommercialReset && useCustomInitial && shouldIncludeQuoteBreakdown && savedCommercialBreakdownText),
      checkoutIncludedFamilyBreakdown: Boolean(!isCommercialReset && shouldIncludeFamilyBreakdown && savedFamilyBreakdownText),
      laundryDepositNonRefundable: isLaundryRescue ? true : data.laundryDepositNonRefundable || null,
      laundryDepositExpectedAmount: isLaundryRescue ? Number(laundryDepositAmount.toFixed(2)) : data.laundryDepositExpectedAmount || null,
      laundryDepositExpectedAmountCents: isLaundryRescue ? laundryDepositAmountCents : data.laundryDepositExpectedAmountCents || null,
      laundryFinalPaymentPreferenceRequired: isLaundryRescue ? true : data.laundryFinalPaymentPreferenceRequired || null,
      checkoutServicePeriodLabel: servicePeriodLabel,
      checkoutServicePeriodStart: isCommercialReset ? getString(savedCommercialBreakdown.servicePeriodStart) : getString(savedFamilyBreakdown.servicePeriodStart),
      checkoutServicePeriodEnd: isCommercialReset ? getString(savedCommercialBreakdown.servicePeriodEnd) : getString(savedFamilyBreakdown.servicePeriodEnd),
      checkoutServiceId: serviceId,
      checkoutServiceTitle: serviceTitle,
      checkoutRequestedServiceId: requestedServiceId,
      checkoutRequestedServiceTitle: requestedServiceTitle,
      checkoutServiceOverrideApplied: hasFamilyServiceOverride,
      checkoutCreatedBy: decoded.email || "admin",
      checkoutTaxMode: manualSalesTax.enabled ? "Manual sales tax" : "No sales tax",
      checkoutDiscountAmount: savedDiscountCredit > 0 ? Number(savedDiscountCredit.toFixed(2)) : 0,
      checkoutDiscountType: savedDiscountCredit > 0 ? savedDiscountKind : "none",
      checkoutDiscountLabel: savedDiscountCredit > 0 ? savedDiscountLabel : "",
      checkoutAmountSubtotal: Number((checkoutAmountSubtotalCents / 100).toFixed(2)),
      checkoutAmountSubtotalCents,
      checkoutTaxAmount: Number((checkoutTaxAmountCents / 100).toFixed(2)),
      checkoutTaxAmountCents,
      checkoutAmountTotal: Number((checkoutAmountTotalCents / 100).toFixed(2)),
      checkoutAmountTotalCents,
      checkoutAmountSnapshotSessionId: session.id,
      checkoutAmountSnapshotVersion: 1,
      ...getManualSalesTaxFirestoreFields(manualSalesTax, manualSalesTaxRateId),
      updatedAt: FieldValue.serverTimestamp(),
      updatedBy: decoded.email || "admin",
    };

    if (useCustomInitial) {
      updatePayload.customInitialPayment = true;
      updatePayload.customInitialAmount = Number(customAmount.toFixed(2));
      updatePayload.customInitialAmountCents = customAmountCents;
      updatePayload.customInitialTitle = customTitle;
      updatePayload.customInitialNote = customNote;
      updatePayload.customInitialCheckoutUrl = smartCheckoutUrl;
      updatePayload.customInitialStripeCheckoutUrl = checkoutUrl;
      updatePayload.customInitialCheckoutSessionId = session.id;
    }

    await requestRef.update(updatePayload);

    let reservedCustomerCredit: Awaited<ReturnType<typeof reserveAppliedCustomerReferralCreditsForPayment>> | null = null;
    if (!isCommercialReset && useCustomInitial) {
      reservedCustomerCredit = await reserveAppliedCustomerReferralCreditsForPayment({
        db,
        requestId,
        requestData: data,
        paymentKind: "checkout",
        paymentId: session.id,
        adminEmail: decoded.email || "admin",
      });
    }

    return NextResponse.json({
      ok: true,
      url: smartCheckoutUrl,
      smartCheckoutUrl,
      stripeCheckoutUrl: checkoutUrl,
      sessionId: session.id,
      emailSent,
      emailError,
      customInitial: useCustomInitial,
      includedQuoteBreakdown: Boolean(isCommercialReset && useCustomInitial && shouldIncludeQuoteBreakdown && savedCommercialBreakdownText),
      includedFamilyBreakdown: Boolean(!isCommercialReset && shouldIncludeFamilyBreakdown && customerSafeFamilyBreakdownText),
      reservedCustomerCredit,
      checkoutSnapshot: {
        amountSubtotal: Number((checkoutAmountSubtotalCents / 100).toFixed(2)),
        amountSubtotalCents: checkoutAmountSubtotalCents,
        taxAmount: Number((checkoutTaxAmountCents / 100).toFixed(2)),
        taxAmountCents: checkoutTaxAmountCents,
        amountTotal: Number((checkoutAmountTotalCents / 100).toFixed(2)),
        amountTotalCents: checkoutAmountTotalCents,
        serviceId,
        serviceTitle,
        discountAmount: savedDiscountCredit > 0 ? Number(savedDiscountCredit.toFixed(2)) : 0,
        discountLabel: savedDiscountCredit > 0 ? savedDiscountLabel : "",
        createdAtIso: new Date(session.created * 1000).toISOString(),
      },
      manualSalesTaxEnabled: manualSalesTax.enabled,
      manualSalesTaxRate: manualSalesTax.rate,
    });
  } catch (error) {
    const message = error instanceof Error && error.message ? error.message : "Unable to create payment link.";
    console.error("Create payment link failed", error);
    return NextResponse.json({ ok: false, error: message }, { status: 500 });
  }
}
