"use client";

import { collection, onSnapshot, orderBy, query } from "firebase/firestore";
import { useEffect, useMemo, useState } from "react";
import { firebaseAuth, firestoreDb } from "@/lib/firebaseClient";
import StatusBadge from "./StatusBadge";
import CommercialQuoteBreakdownBuilder from "./CommercialQuoteBreakdownBuilder";
import FamilyPaymentBreakdownBuilder from "./FamilyPaymentBreakdownBuilder";
import ReviewRequestPanel from "./ReviewRequestPanel";
import { getFamilyDiscountLabel, inferFamilyDiscountKind } from "@/lib/familyDiscounts";

type AdminDoc = { id: string; status?: string; createdAt?: unknown; checkoutUrl?: string; promoCode?: string; [key: string]: any };
type CustomerCredit = { id: string; status?: string; amount?: number; remainingAmount?: number; customerEmail?: string; customerEmailKey?: string; creditCode?: string; [key: string]: any };
type CheckoutMode = "standard" | "custom";
type ApplicationDocument = { id?: string; label?: string; originalName?: string; contentType?: string; size?: number; storagePath?: string; uploadedAtIso?: string };
type OnboardingChecklist = Record<string, boolean>;
type StatusEmailOutcome = {
  delivery: string;
  message: string;
  attemptedAt?: string;
  recipient?: string;
  providerId?: string;
  error?: string;
};

const APPLICATION_CHECKLIST_ITEMS = [
  { key: "applicationReviewed", label: "Application reviewed" },
  { key: "phoneScreenComplete", label: "Phone screen complete" },
  { key: "referencesChecked", label: "References checked" },
  { key: "backgroundCheckStarted", label: "Background check started" },
  { key: "backgroundCheckCleared", label: "Background check cleared" },
  { key: "licenseInsuranceReviewed", label: "License/insurance reviewed" },
  { key: "trialJobComplete", label: "Trial job complete" },
  { key: "approved", label: "Approved" },
  { key: "backupOnly", label: "Backup-only" },
  { key: "notApproved", label: "Not approved" },
  { key: "archived", label: "Archived" },
];

const APPLICATION_STATUS_OPTIONS = [
  "New",
  "Reviewing",
  "Needs Documents",
  "Phone Screen",
  "References",
  "Background Check",
  "Approved",
  "Backup List",
  "Rejected",
  "Archived",
];

const COMMERCIAL_QUOTE_STATUSES = [
  "Not quoted",
  "Quote drafted",
  "Quote sent",
  "Quote approved",
  "Initial paid",
  "Additional sent",
  "Additional paid",
  "Completed",
];

const COMMERCIAL_QUOTE_TYPES = [
  "Flat visit quote",
  "Recurring monthly plan",
  "Reviewed price range",
  "Add-on quote",
  "Short-term rental turnover",
];

function getDateObject(value: unknown) {
  if (!value) return null;
  if (typeof value === "object" && value && "toDate" in value && typeof value.toDate === "function") {
    const next = value.toDate();
    return next instanceof Date && !Number.isNaN(next.getTime()) ? next : null;
  }
  if (typeof value === "string" || typeof value === "number") {
    const next = new Date(value);
    return Number.isNaN(next.getTime()) ? null : next;
  }
  return null;
}

function formatDate(value: unknown) {
  const date = getDateObject(value);
  if (date) return date.toLocaleString();
  if (!value) return "—";
  return String(value);
}

function formatMoney(value: number) {
  if (!Number.isFinite(value)) return "$0.00";
  return new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" }).format(value);
}

function formatValue(key: string, value: unknown) {
  if (isPhotoDataField(key) && Array.isArray(value)) return `${value.length} uploaded photo${value.length === 1 ? "" : "s"}`;
  if (Array.isArray(value)) return value.filter(Boolean).join(", ") || "—";
  if (typeof value === "boolean") return value ? "Yes" : "No";
  if (value === null || value === undefined || value === "") return "—";

  const normalizedKey = key.toLowerCase();
  const stringValue = String(value);
  const isDateOnly = /^\d{4}-\d{2}-\d{2}$/.test(stringValue);
  const looksLikeSavedTimestamp =
    normalizedKey.includes("created") ||
    normalizedKey.includes("updated") ||
    normalizedKey.includes("captured") ||
    normalizedKey.includes("paidat") ||
    normalizedKey.endsWith("at") ||
    normalizedKey.endsWith("atiso") ||
    normalizedKey.includes("timestamp");

  if (looksLikeSavedTimestamp && !isDateOnly) return formatDate(value);
  return stringValue;
}

function toNumber(value: unknown) {
  const next = typeof value === "string" ? Number(value.replace(/[^0-9.-]/g, "")) : Number(value);
  return Number.isFinite(next) ? next : 0;
}

function centsToDollars(value: unknown) {
  const cents = toNumber(value);
  return cents > 0 ? cents / 100 : 0;
}

function cleanEmailKey(value: unknown) {
  return typeof value === "string" ? value.trim().toLowerCase() : "";
}

function getCustomerCreditAmount(credit: CustomerCredit) {
  const amount = toNumber(credit.remainingAmount || credit.amount);
  return amount > 0 ? amount : 0;
}

function getAvailableCustomerCreditsForRequest(item: AdminDoc | null | undefined, credits: CustomerCredit[]) {
  const emailKey = cleanEmailKey(item?.email);
  if (!emailKey || isCommercialRequest(item)) return [];
  return credits.filter((credit) => {
    const status = String(credit.status || "").trim().toLowerCase();
    const creditEmail = cleanEmailKey(credit.customerEmailKey || credit.customerEmail);
    const selectedId = String(item?.id || "");
    const sourceReferrerId = String(credit.sourceReferrerRequestId || "");
    const sourceReferredId = String(credit.sourceReferredRequestId || "");
    if (selectedId && (sourceReferrerId === selectedId || sourceReferredId === selectedId)) return false;
    return status === "available" && creditEmail === emailKey && getCustomerCreditAmount(credit) > 0;
  });
}

function getAvailableCustomerCreditTotal(credits: CustomerCredit[]) {
  return credits.reduce((sum, credit) => sum + getCustomerCreditAmount(credit), 0);
}

function guessCheckoutMode(item: AdminDoc | null): CheckoutMode {
  const paymentMode = String(item?.paymentMode || "").toLowerCase();
  const rawService = String(item?.service || item?.selectedServiceTitle || item?.packageType || item?.requestType || "").toLowerCase();
  if (rawService.includes("commercial") || rawService.includes("move-prep") || rawService.includes("move prep") || rawService.includes("home reset") || rawService.includes("move-out") || rawService.includes("move out") || rawService.includes("move-in") || rawService.includes("move in") || rawService.includes("specific area") || rawService.includes("area reset") || rawService.includes("garage reset")) return "custom";
  if (paymentMode === "custom" || paymentMode === "custom_initial" || item?.customInitialPayment) return "custom";
  return "standard";
}

function getLaundryDefaultDepositCredit(item: AdminDoc | null, mode: CheckoutMode) {
  if (!item || item.service !== "laundry-rescue") return 0;
  if (toNumber(item.laundryDepositCredit) > 0) return toNumber(item.laundryDepositCredit);
  if (toNumber(item.laundryDepositCreditCents) > 0) return centsToDollars(item.laundryDepositCreditCents);
  // Track the pre-tax non-refundable intro minimum that was already paid.
  // The final invoice charges only additional weight above the included minimum plus approved add-ons/bulky items.
  if (toNumber(item.laundryDepositAmountSubtotal) > 0) return centsToDollars(item.laundryDepositAmountSubtotal);
  if (toNumber(item.depositPaidAmountSubtotal) > 0) return centsToDollars(item.depositPaidAmountSubtotal);
  if (toNumber(item.laundryDepositExpectedAmountCents) > 0) return centsToDollars(item.laundryDepositExpectedAmountCents);
  if (toNumber(item.laundryDepositAmountTotal) > 0) return centsToDollars(item.laundryDepositAmountTotal);
  if (toNumber(item.depositPaidAmountTotal) > 0) return centsToDollars(item.depositPaidAmountTotal);
  const paymentStatus = String(item.paymentStatus || item.laundryPaymentStatus || item.status || "");
  if (toNumber(item.amountSubtotal) > 0 && ["Deposit Paid", "Deposit Paid - Final Pending", "Paid"].includes(paymentStatus)) return centsToDollars(item.amountSubtotal);
  if (toNumber(item.amountTotal) > 0 && ["Deposit Paid", "Deposit Paid - Final Pending", "Paid"].includes(paymentStatus)) return centsToDollars(item.amountTotal);
  return 59;
}

function getLaundryDepositTaxCollectedAmount(item: AdminDoc | null) {
  if (!item || item.service !== "laundry-rescue") return 0;

  const directCents = [
    toNumber(item.laundryDepositTaxAmount),
    toNumber(item.depositPaidTaxAmount),
    toNumber(item.laundryDepositSalesTaxCents),
    toNumber(item.depositSalesTaxCents),
  ].find((value) => value > 0);

  if (directCents) return centsToDollars(directCents);

  const pairs = [
    [toNumber(item.laundryDepositAmountTotal), toNumber(item.laundryDepositAmountSubtotal)],
    [toNumber(item.depositPaidAmountTotal), toNumber(item.depositPaidAmountSubtotal)],
    [toNumber(item.amountTotal), toNumber(item.amountSubtotal)],
  ];

  for (const [total, subtotal] of pairs) {
    const diff = total - subtotal;
    if (total > 0 && subtotal > 0 && diff > 0) return centsToDollars(diff);
  }

  return 0;
}

function getLaundrySavedManualTaxRate(item: AdminDoc | null) {
  if (!item || item.service !== "laundry-rescue") return "";
  const candidates = [
    item.laundryFinalManualSalesTaxRate,
    item.laundryDepositManualSalesTaxRate,
    item.manualSalesTaxRate,
    item.familyInvoiceManualSalesTaxRate,
  ];
  const value = candidates.map(toNumber).find((rate) => rate > 0);
  return value ? String(value) : "";
}


function shouldNotifyByDefault(status: string) {
  return ["Quote Sent", "Quote Approved", "Approved", "Scheduled", "Declined", "Follow-Up Needed", "Needs Info", "Canceled", "Cancelled"].includes(status);
}

function getStatusNotePlaceholder(status: string) {
  if (status === "Declined") return "Example: Sorry, we are not servicing that area yet, or this request is outside our current service scope.";
  if (status === "Scheduled") return "Example: You are scheduled for Tuesday between 10am-12pm. Please have parking/access details ready.";
  if (status === "Follow-Up Needed" || status === "Needs Info") return "Example: Can you confirm parking, pets, access instructions, and which rooms/tasks matter most?";
  if (status === "Quote Sent") return "Example: Here is your quote and available appointment time. Please reply to approve before we send the invoice.";
  if (status === "Quote Approved") return "Example: Thank you for approving the quote. We’ll send the secure invoice/payment link next.";
  if (status === "Approved") return "Example: Your request looks like a good fit. We’ll send the secure checkout link next.";
  if (status === "Canceled" || status === "Cancelled") return "Example: This request has been canceled. Reply if this was unexpected.";
  return "Optional note to include in the customer email.";
}

function getStatusEmailDelivery(item: AdminDoc | null | undefined) {
  const explicit = String(item?.lastStatusEmailDelivery || "").trim();
  if (explicit) return explicit;
  if (item?.lastStatusEmailSentAt) return "Sent";
  if (item?.lastStatusEmailError) return "Failed";
  return "";
}

function getStatusEmailDeliveryStyles(delivery: string) {
  const normalized = delivery.toLowerCase();
  if (normalized === "sent") return "border-emerald-200 bg-emerald-50 text-emerald-800";
  if (normalized === "failed") return "border-red-200 bg-red-50 text-red-800";
  if (normalized === "skipped") return "border-amber-200 bg-amber-50 text-amber-800";
  if (normalized === "pending") return "border-blue-200 bg-blue-50 text-blue-800";
  if (normalized === "not requested") return "border-slate-200 bg-slate-50 text-slate-700";
  return "border-slate-200 bg-slate-50 text-slate-700";
}

function getStatusEmailDeliveryLabel(delivery: string) {
  const normalized = delivery.toLowerCase();
  if (normalized === "sent") return "Email sent";
  if (normalized === "failed") return "Email failed";
  if (normalized === "skipped") return "Email skipped";
  if (normalized === "pending") return "Email pending";
  if (normalized === "not requested") return "Email not requested";
  return delivery || "No email logged";
}


const SERVICE_LOOKS: Record<string, { label: string; badge: string; row: string; dot: string }> = {
  "family-reset-3hr": {
    label: "Parent Reset Plan",
    badge: "border-blue-700 bg-blue-600 text-white shadow-sm shadow-blue-900/25",
    row: "border-l-8 border-l-blue-600 bg-blue-50/40 hover:bg-blue-100/80",
    dot: "bg-white ring-2 ring-blue-100",
  },
  "whole-home-reset": {
    label: "Whole Home Cleaning",
    badge: "border-emerald-700 bg-emerald-600 text-white shadow-sm shadow-emerald-900/25",
    row: "border-l-8 border-l-emerald-600 bg-emerald-50/40 hover:bg-emerald-100/80",
    dot: "bg-white ring-2 ring-emerald-100",
  },
  "specific-area-reset": {
    label: "Specific Area(s) Reset",
    badge: "border-lime-800 bg-lime-700 text-white shadow-sm shadow-lime-900/25",
    row: "border-l-8 border-l-lime-700 bg-lime-50/50 hover:bg-lime-100/80",
    dot: "bg-white ring-2 ring-lime-100",
  },
  "move-out-cleaning": {
    label: "Move-In / Move-Out Cleaning",
    badge: "border-cyan-800 bg-cyan-700 text-white shadow-sm shadow-cyan-900/25",
    row: "border-l-8 border-l-cyan-700 bg-cyan-50/50 hover:bg-cyan-100/80",
    dot: "bg-white ring-2 ring-cyan-100",
  },
  "move-prep-home-reset": {
    label: "Move Prep & Home Reset",
    badge: "border-amber-700 bg-amber-500 text-slate-950 shadow-sm shadow-amber-900/20",
    row: "border-l-8 border-l-amber-500 bg-amber-50/60 hover:bg-amber-100/90",
    dot: "bg-slate-950 ring-2 ring-white",
  },
  "errand-helper": {
    label: "Errand Helper",
    badge: "border-amber-600 bg-amber-400 text-slate-950 shadow-sm shadow-amber-900/20",
    row: "border-l-8 border-l-amber-500 bg-amber-50/60 hover:bg-amber-100/90",
    dot: "bg-slate-950 ring-2 ring-white",
  },
  "laundry-rescue": {
    label: "Laundry Rescue",
    badge: "border-rose-700 bg-rose-600 text-white shadow-sm shadow-rose-900/25",
    row: "border-l-8 border-l-rose-600 bg-rose-50/40 hover:bg-rose-100/80",
    dot: "bg-white ring-2 ring-rose-100",
  },
  "commercial-reset": {
    label: "Commercial Reset",
    badge: "border-slate-700 bg-slate-700 text-white shadow-sm shadow-slate-900/25",
    row: "border-l-8 border-l-slate-600 bg-slate-50/60 hover:bg-slate-100/90",
    dot: "bg-white ring-2 ring-slate-100",
  },
};

const DEFAULT_SERVICE_LOOK = {
  label: "Unselected",
  badge: "border-slate-500 bg-slate-600 text-white shadow-sm shadow-slate-900/20",
  row: "border-l-8 border-l-slate-400 bg-slate-50/60 hover:bg-slate-100",
  dot: "bg-white ring-2 ring-slate-100",
};

function getServiceKeyFromRaw(rawValue: unknown) {
  const raw = String(rawValue || "").toLowerCase();
  if (raw.includes("commercial")) return "commercial-reset";
  if (raw.includes("whole-home-reset") || raw.includes("whole home cleaning") || raw.includes("whole home reset") || raw.includes("entire home")) return "whole-home-reset";
  if (raw.includes("family-reset") || raw.includes("family reset") || raw.includes("parent reset plan") || raw.includes("parent-reset") || raw.includes("parent reset") || raw.includes("helper-block") || raw.includes("helper block") || raw.includes("2-hour") || raw.includes("3-hour") || raw.includes("4-hour")) return "family-reset-3hr";
  if (raw.includes("specific-area-reset") || raw.includes("specific area") || raw.includes("area reset") || raw.includes("a la carte") || raw.includes("garage reset")) return "specific-area-reset";
  if (raw.includes("move-prep-home-reset") || raw.includes("move prep") || raw.includes("move-prep") || raw.includes("home reset")) return "move-prep-home-reset";
  if (raw.includes("move-out") || raw.includes("move out") || raw.includes("move-in") || raw.includes("move in")) return "move-out-cleaning";
  if (raw.includes("errand")) return "errand-helper";
  if (raw.includes("laundry")) return "laundry-rescue";
  return "";
}

function getServiceKey(item: AdminDoc | null | undefined) {
  return getServiceKeyFromRaw(item?.service || item?.selectedServiceTitle || item?.packageType || item?.requestType || "");
}

function getAdminDisplayServiceKey(item: AdminDoc | null | undefined) {
  if (!item) return "";
  const breakdown = item.familyPaymentBreakdown && typeof item.familyPaymentBreakdown === "object"
    ? (item.familyPaymentBreakdown as Record<string, unknown>)
    : {};
  const approvedRaw = [
    item.familyInvoiceServiceId,
    item.familyInvoiceServiceTitle,
    item.checkoutServiceId,
    item.checkoutServiceTitle,
    breakdown.checkoutServiceId,
    breakdown.checkoutServiceLabel,
    breakdown.serviceLabel,
  ]
    .filter(Boolean)
    .join(" ");

  return getServiceKeyFromRaw(approvedRaw) || getServiceKey(item);
}

function getApprovedCheckoutServiceKey(item: AdminDoc | null | undefined) {
  if (!item) return "";
  const breakdown = item.familyPaymentBreakdown && typeof item.familyPaymentBreakdown === "object"
    ? (item.familyPaymentBreakdown as Record<string, unknown>)
    : {};
  const checkoutRaw = [
    breakdown.checkoutServiceId,
    breakdown.checkoutServiceLabel,
    breakdown.serviceLabel,
    item.checkoutServiceId,
    item.checkoutServiceTitle,
    item.familyInvoiceServiceId,
    item.familyInvoiceServiceTitle,
  ]
    .filter(Boolean)
    .join(" ");

  return getServiceKeyFromRaw(checkoutRaw) || getServiceKey(item);
}

function getServiceLook(item: AdminDoc | null | undefined) {
  const key = getServiceKey(item);
  return key ? SERVICE_LOOKS[key] || DEFAULT_SERVICE_LOOK : DEFAULT_SERVICE_LOOK;
}

function getAdminDisplayServiceLook(item: AdminDoc | null | undefined) {
  const key = getAdminDisplayServiceKey(item);
  return key ? SERVICE_LOOKS[key] || DEFAULT_SERVICE_LOOK : DEFAULT_SERVICE_LOOK;
}

function isCommercialRequest(item: AdminDoc | null | undefined) {
  return getServiceKey(item) === "commercial-reset";
}

function isFamilyReferralEligibleRequest(item: AdminDoc | null | undefined) {
  return ["family-reset-3hr", "whole-home-reset", "specific-area-reset", "move-prep-home-reset", "move-out-cleaning", "errand-helper", "laundry-rescue"].includes(getServiceKey(item));
}

function getSuggestedFamilyReferralCreditAmount(item: AdminDoc | null | undefined) {
  return getServiceKey(item) === "laundry-rescue" ? 10 : 25;
}

function isCompletedRequest(item: AdminDoc | null | undefined) {
  return String(item?.status || "").trim().toLowerCase() === "completed";
}

function getReferralStatusText(item: AdminDoc | null | undefined) {
  return String(item?.outgoingReferralStatus || item?.incomingReferralStatus || "Not started");
}

function getAdminPaymentText(item: AdminDoc | null | undefined) {
  return String([
    item?.paymentStatus,
    item?.laundryPaymentStatus,
    item?.familyPaymentStatus,
    item?.familyInvoiceStatus,
    item?.invoiceStatus,
    item?.checkoutStatus,
    item?.additionalPaymentStatus,
    item?.commercialInvoiceStatus,
    item?.laundryFinalInvoiceStatus,
    item?.checkoutUrl ? "checkout link ready" : "",
    item?.familyInvoiceUrl ? "family invoice link ready" : "",
    item?.commercialInvoiceUrl ? "commercial invoice link ready" : "",
    item?.additionalPaymentCheckoutUrl ? "additional payment link ready" : "",
    item?.laundryFinalCheckoutUrl ? "laundry final invoice link ready" : "",
  ].filter(Boolean).join(" ")).toLowerCase();
}

function statusTextLooksPaid(value: unknown) {
  const text = String(value || "").trim().toLowerCase().replace(/\s+/g, " ");
  if (!text) return false;
  if (/\b(unpaid|not paid|no payment|payment due|pending payment)\b/.test(text)) return false;
  return /\b(paid|payment received|deposit paid|invoice paid|initial paid|additional paid|fully paid|final balance paid)\b/.test(text);
}

function recordLooksPaid(item: AdminDoc | null | undefined) {
  if (!item) return false;
  const paymentFields = [
    item.paymentStatus,
    item.laundryPaymentStatus,
    item.familyPaymentStatus,
    item.familyInvoiceStatus,
    item.invoiceStatus,
    item.checkoutStatus,
    item.additionalPaymentStatus,
    item.commercialInvoiceStatus,
    item.laundryFinalInvoiceStatus,
    item.status,
  ];
  return paymentFields.some(statusTextLooksPaid) || Boolean(item.paidAt || item.paymentReceivedAt || item.laundryFinalBalancePaidAt || item.depositPaidAt || item.laundryDepositPaidAt);
}

function getAdminStatusText(item: AdminDoc | null | undefined) {
  return String(item?.status || "").trim().toLowerCase().replace(/\s+/g, " ");
}

function isQuoteSentAdminStatus(status: string) {
  return status === "quote sent";
}

function isQuoteDraftAdminStatus(status: string) {
  return status === "quoted" || status === "quote drafted";
}

function isPaymentRequestSentAdminStatus(status: string) {
  return [
    "checkout sent",
    "deposit checkout sent",
    "invoice sent",
    "invoice link sent",
    "final invoice sent",
    "final balance sent",
    "additional payment sent",
    "payment link sent",
  ].includes(status);
}

function isPaymentRequestSentText(paymentText: string) {
  return Boolean(paymentText) && (
    paymentText.includes("checkout sent") ||
    paymentText.includes("deposit checkout sent") ||
    paymentText.includes("invoice sent") ||
    paymentText.includes("invoice link sent") ||
    paymentText.includes("final invoice sent") ||
    paymentText.includes("final balance sent") ||
    paymentText.includes("additional payment sent") ||
    paymentText.includes("payment link sent") ||
    paymentText.includes("checkout link ready") ||
    paymentText.includes("invoice link ready") ||
    paymentText.includes("payment link ready")
  );
}

function isClosedAdminStatus(item: AdminDoc | null | undefined) {
  const status = String(item?.status || "").trim().toLowerCase();
  return ["completed", "canceled", "cancelled", "declined", "not eligible", "archived"].includes(status) || status.startsWith("closed") || status.includes("no response");
}

function getAdminQueueKey(item: AdminDoc | null | undefined) {
  const status = getAdminStatusText(item);
  const paymentText = getAdminPaymentText(item);
  if (status === "completed") return "completed";
  if (["canceled", "cancelled", "declined", "not eligible", "archived"].includes(status) || status.startsWith("closed") || status.includes("no response")) return "closed";
  // Only records with real payment evidence belong in Paid / scheduled.
  if (recordLooksPaid(item)) return "paid-scheduled";
  // If a checkout or invoice has been sent, keep the record in the waiting-for-payment queue.
  if (isPaymentRequestSentAdminStatus(status) || isPaymentRequestSentText(paymentText)) return "payment";
  // Scheduled/assigned work that is still unpaid is ready for its payment step, not paid yet.
  if (status.includes("scheduled") || status.includes("assigned")) return "needs-payment";
  if (!status || ["new", "needs info", "follow-up needed", "pending review", "reviewing", "requested"].includes(status) || status.includes("review") || status.includes("follow")) return "needs-review";
  if (isQuoteSentAdminStatus(status)) return "quote-sent";
  if (status.includes("approved") || status === "final invoice created") return "needs-payment";
  if (isQuoteDraftAdminStatus(status)) return "needs-review";
  return "active";
}

function isActiveQueueItem(item: AdminDoc | null | undefined) {
  return !isClosedAdminStatus(item);
}

const ADMIN_QUEUE_OPTIONS = [
  { key: "all", label: "All records", helper: "Everything", accent: "bg-[#075c58] text-white border-[#075c58]" },
  { key: "active", label: "Active queue", helper: "Open work", accent: "bg-white text-[#075c58] border-[#eadfc8]" },
  { key: "needs-review", label: "Needs review", helper: "New/follow-up", accent: "bg-amber-100 text-amber-900 border-amber-300" },
  { key: "quote-sent", label: "Quote sent", helper: "Waiting approval", accent: "bg-indigo-100 text-indigo-900 border-indigo-300" },
  { key: "needs-payment", label: "Ready to invoice", helper: "Approved / scheduled unpaid", accent: "bg-blue-100 text-blue-900 border-blue-300" },
  { key: "payment", label: "Invoice / checkout sent", helper: "Waiting payment", accent: "bg-violet-100 text-violet-900 border-violet-300" },
  { key: "paid-scheduled", label: "Paid / scheduled", helper: "Ready to serve", accent: "bg-emerald-100 text-emerald-900 border-emerald-300" },
  { key: "completed", label: "Completed", helper: "Done", accent: "bg-slate-100 text-slate-800 border-slate-300" },
  { key: "closed", label: "Closed", helper: "Canceled/archived", accent: "bg-rose-100 text-rose-900 border-rose-300" },
] as const;

function hasOutgoingReferralData(item: AdminDoc | null | undefined) {
  return Boolean(item?.outgoingReferralCode || item?.outgoingReferralLink || item?.outgoingReferralStatus || getOutgoingReferralHistory(item).length);
}

function hasIncomingReferralData(item: AdminDoc | null | undefined) {
  return Boolean(item?.incomingReferralCode || item?.incomingReferralLinkId || item?.incomingReferralStatus || item?.incomingReferralReferrerEmail);
}

function hasReferralData(item: AdminDoc | null | undefined) {
  return hasOutgoingReferralData(item) || hasIncomingReferralData(item) || Boolean(item?.outgoingReferralCreditId || item?.incomingReferralRewardCode);
}

function hasReferralCreditData(item: AdminDoc | null | undefined) {
  const combined = String(`${item?.outgoingReferralCreditStatus || ""} ${item?.incomingReferralStatus || ""} ${item?.incomingReferralRewardCode || ""} ${item?.outgoingReferralRewardCode || ""}`).toLowerCase();
  return combined.includes("credit") || combined.includes("reward") || Boolean(item?.outgoingReferralCreditId || item?.incomingReferralRewardCode);
}

function matchesReferralFilter(item: AdminDoc | null | undefined, referralFilter: string) {
  if (referralFilter === "all") return true;
  if (referralFilter === "any") return hasReferralData(item);
  if (referralFilter === "outgoing") return hasOutgoingReferralData(item);
  if (referralFilter === "incoming") return hasIncomingReferralData(item);
  if (referralFilter === "credit") return hasReferralCreditData(item);
  if (referralFilter === "available-credit") {
    const combined = String(`${item?.outgoingReferralCreditStatus || ""} ${item?.customerCreditStatus || ""} ${item?.availableCustomerCreditTotal || ""}`).toLowerCase();
    return combined.includes("available") || combined.includes("credit available");
  }
  return true;
}

function hasDiscountOrPromoData(item: AdminDoc | null | undefined) {
  const raw = JSON.stringify(item || {}).toLowerCase();
  return raw.includes("promo") || raw.includes("discount") || raw.includes("credit") || raw.includes("founding") || raw.includes("beta");
}

function matchesPromoFilter(item: AdminDoc | null | undefined, promoFilter: string) {
  if (promoFilter === "all") return true;
  const raw = JSON.stringify(item || {}).toLowerCase();
  const promo = String(item?.promoCode || "").toLowerCase();
  const mode = String(item?.paymentMode || "").toLowerCase();
  if (promoFilter === "any") return hasDiscountOrPromoData(item);
  if (promoFilter === "promo-code") return Boolean(promo);
  if (promoFilter === "founding-beta") return promo.includes("founding") || promo.includes("beta") || mode === "founding" || raw.includes("founding") || raw.includes("beta");
  if (promoFilter === "referral-credit") return raw.includes("referral") && raw.includes("credit");
  if (promoFilter === "customer-credit") return raw.includes("customercredit") || raw.includes("customer credit") || raw.includes("saved credit");
  if (promoFilter === "discount") return raw.includes("discount");
  return true;
}

function getPageNumberItems(currentPage: number, totalPages: number) {
  if (totalPages <= 7) return Array.from({ length: totalPages }, (_, index) => index + 1) as Array<number | string>;
  const pages = new Set<number>([1, totalPages, currentPage, currentPage - 1, currentPage + 1]);
  if (currentPage <= 3) {
    pages.add(2);
    pages.add(3);
    pages.add(4);
  }
  if (currentPage >= totalPages - 2) {
    pages.add(totalPages - 1);
    pages.add(totalPages - 2);
    pages.add(totalPages - 3);
  }
  const sorted = Array.from(pages).filter((page) => page >= 1 && page <= totalPages).sort((a, b) => a - b);
  const result: Array<number | string> = [];
  sorted.forEach((page, index) => {
    const previous = sorted[index - 1];
    if (index > 0 && previous && page - previous > 1) result.push(`ellipsis-${previous}-${page}`);
    result.push(page);
  });
  return result;
}

function getOutgoingReferralHistory(item: AdminDoc | null | undefined) {
  const history = item?.outgoingReferralHistory;
  if (!Array.isArray(history)) return [] as Array<Record<string, any>>;
  return history.filter((entry) => entry && typeof entry === "object") as Array<Record<string, any>>;
}

function getDefaultCommercialQuoteType(item: AdminDoc | null | undefined) {
  const combined = String(`${item?.businessType || ""} ${item?.frequency || ""}`).toLowerCase();
  if (combined.includes("rental") || combined.includes("vacation") || combined.includes("turnover")) return "Short-term rental turnover";
  if (combined.includes("weekly") || combined.includes("monthly") || combined.includes("recurring") || combined.includes("twice") || combined.includes("three times") || combined.includes("five times")) return "Recurring monthly plan";
  return "Flat visit quote";
}

function getCommercialQuoteStatus(item: AdminDoc | null | undefined) {
  return String(item?.commercialQuoteStatus || "Not quoted");
}

function getApplicantDisplayName(item: AdminDoc | null | undefined) {
  const raw = String(item?.fullName || item?.ownerName || item?.businessName || item?.name || "").trim();
  return raw || "there";
}

function getApplicantFirstName(item: AdminDoc | null | undefined) {
  const name = getApplicantDisplayName(item);
  if (name.toLowerCase() === "there") return "there";
  return name.split(/\s+/).filter(Boolean)[0] || "there";
}

function getApplicantEmailAddress(item: AdminDoc | null | undefined) {
  const email = String(item?.email || "").trim();
  return email.includes("@") ? email : "";
}

function getApplicantEmailStatusLabel(item: AdminDoc | null | undefined) {
  return String(item?.applicantEmailLastDeliveryStatusLabel || item?.applicantEmailLastDeliveryStatus || "Not sent yet").trim();
}

function getApplicantEmailStatusClass(statusValue: unknown) {
  const status = String(statusValue || "").toLowerCase();
  if (["delivered", "opened", "clicked"].includes(status)) return "bg-emerald-50 text-emerald-800 ring-1 ring-emerald-100";
  if (["accepted", "sent"].includes(status)) return "bg-sky-50 text-sky-800 ring-1 ring-sky-100";
  if (["delayed"].includes(status)) return "bg-amber-50 text-amber-800 ring-1 ring-amber-100";
  if (["bounced", "failed", "complained", "suppressed"].includes(status)) return "bg-red-50 text-red-800 ring-1 ring-red-100";
  return "bg-slate-50 text-slate-700 ring-1 ring-slate-100";
}

function getApplicantEmailStatusHistory(item: AdminDoc | null | undefined) {
  const history = item?.applicantEmailStatusHistory;
  if (!Array.isArray(history)) return [] as Array<Record<string, any>>;
  return history
    .filter((entry) => entry && typeof entry === "object")
    .slice()
    .sort((a, b) => {
      const aDate = getDateObject(a.atIso || a.statusAtIso || a.createdAt);
      const bDate = getDateObject(b.atIso || b.statusAtIso || b.createdAt);
      return (bDate?.getTime() || 0) - (aDate?.getTime() || 0);
    });
}

type ApplicantEmailTemplateKey = "phone-interview" | "needs-documents" | "not-selected" | "custom";

function getApplicantEmailTemplate(collectionName: string, item: AdminDoc | null | undefined, template: ApplicantEmailTemplateKey) {
  const firstName = getApplicantFirstName(item);
  const isPartner = collectionName === "partnerApplications";
  const roleLabel = isPartner ? "Partner / Contractor" : "Helper";
  const roleText = isPartner ? "Partner / Contractor" : "Helper";

  if (template === "needs-documents") {
    return {
      subject: `NestHelper ${roleLabel} Application – More Information Needed`,
      body: `Hi ${firstName},

Thank you for applying with NestHelper. We reviewed your application and would like a little more information before moving to the next step.

Please reply with any missing details, updated availability, and any questions you have about the role.

Please do not email SSNs, ID photos, or sensitive documents unless NestHelper sends you a secure approved method.

Thank you,
Leo & Gen
NestHelper
hello@nesthelperwa.com
(425) 790-1330`,
    };
  }

  if (template === "not-selected") {
    return {
      subject: `Update on your NestHelper ${roleLabel} Application`,
      body: `Hi ${firstName},

Thank you for applying with NestHelper and for your interest in supporting local families.

After reviewing the application, we are not moving forward with next steps at this time. We appreciate the time you took to apply and wish you the best.

Thank you,
Leo & Gen
NestHelper`,
    };
  }

  return {
    subject: `NestHelper ${roleLabel} Position – Phone Interview`,
    body: `Hi ${firstName},

Thank you for applying for the ${roleText} position with NestHelper. We appreciate your interest in joining our team and helping support local families.

We’d like to schedule a short phone interview to learn more about your experience, availability, and whether the role would be a good fit.

Please reply with a few times you’re available over the next few days, and we’ll confirm a time that works.

The call should take about 10–15 minutes.

Thank you,
Leo & Gen
NestHelper
hello@nesthelperwa.com
(425) 790-1330`,
  };
}

function getCompactServicePillLabel(item: AdminDoc) {
  const key = getAdminDisplayServiceKey(item);
  if (key === "family-reset-3hr") return "Parent Reset";
  if (key === "whole-home-reset") return "Whole Home";
  if (key === "specific-area-reset") return "Area Reset";
  if (key === "move-out-cleaning") return "Move In/Out";
  if (key === "errand-helper") return "Errands";
  if (key === "laundry-rescue") return "Laundry";
  if (key === "commercial-reset") return "Commercial";
  return getServiceLook(item).label;
}

function ServicePill({ item }: { item: AdminDoc }) {
  const look = getAdminDisplayServiceLook(item);
  const label = getCompactServicePillLabel(item);
  return (
    <span
      className={`inline-flex w-[118px] max-w-[118px] items-center justify-center gap-1.5 rounded-full border px-2.5 py-1.5 text-[10px] font-black uppercase tracking-wide ${look.badge}`}
      title={look.label}
    >
      <span className={`h-2 w-2 shrink-0 rounded-full ${look.dot}`} />
      <span className="min-w-0 truncate">{label}</span>
    </span>
  );
}

function ModalServiceBadge({ item }: { item: AdminDoc }) {
  const look = getAdminDisplayServiceLook(item);
  const compactLabel = getCompactServicePillLabel(item);
  const fullLabel = look.label;
  return (
    <span
      className={`inline-flex max-w-full items-center gap-2 rounded-full border px-3 py-1.5 text-[10px] font-black uppercase tracking-[0.08em] sm:text-[11px] ${look.badge}`}
      title={fullLabel}
    >
      <span className={`h-2.5 w-2.5 shrink-0 rounded-full ${look.dot}`} />
      <span className="min-w-0 truncate">{compactLabel}</span>
    </span>
  );
}

function getRequestOriginBadges(item: AdminDoc) {
  const badges: { label: string; title: string; className: string }[] = [];
  const statusText = String(item.status || item.requestType || "").toLowerCase();
  const isRecurring = Boolean(item.isRecurringServiceRequest || statusText.includes("recurring scheduled"));
  const isRepeat = !isRecurring && Boolean(
    item.isRepeatRequest ||
    item.repeatLaundry ||
    item.repeatFromRequestId ||
    item.isFollowUpRequest ||
    item.followUpFromRequestId ||
    statusText.includes("repeat scheduled") ||
    statusText.includes("follow-up scheduled")
  );

  if (isRepeat) {
    badges.push({
      label: "Repeat",
      title: "Created from a previous service request.",
      className: "border-sky-200 bg-sky-50 text-sky-800",
    });
  }

  if (isRecurring) {
    badges.push({
      label: "Recurring",
      title: "Created as part of a recurring service plan.",
      className: "border-purple-200 bg-purple-50 text-purple-800",
    });
  }

  const originalServiceKey = getServiceKey(item);
  const approvedServiceKey = getAdminDisplayServiceKey(item);
  if (originalServiceKey && approvedServiceKey && originalServiceKey !== approvedServiceKey) {
    badges.push({
      label: "Service changed",
      title: `Approved/billed as ${SERVICE_LOOKS[approvedServiceKey]?.label || "a different service"}; the original customer request is still preserved.`,
      className: "border-amber-200 bg-amber-50 text-amber-900",
    });
  }

  return badges;
}

function RequestOriginBadges({ item }: { item: AdminDoc }) {
  const badges = getRequestOriginBadges(item);
  if (!badges.length) return null;

  return (
    <div className="flex flex-wrap items-center gap-1.5">
      {badges.map((badge) => (
        <span
          key={badge.label}
          title={badge.title}
          className={`inline-flex items-center rounded-full border px-2 py-0.5 text-[10px] font-black uppercase tracking-wide ${badge.className}`}
        >
          {badge.label}
        </span>
      ))}
    </div>
  );
}


type AdminActionVariant = "primary" | "secondary" | "quiet" | "danger" | "success";

function getAdminActionClass(variant: AdminActionVariant = "primary") {
  const base = "inline-flex min-h-11 items-center justify-center gap-2 rounded-2xl px-5 py-3 text-sm font-black shadow-sm transition-all duration-150 focus:outline-none focus:ring-4 disabled:cursor-not-allowed disabled:opacity-55";
  const variants: Record<AdminActionVariant, string> = {
    primary: "bg-[#075c58] text-white shadow-[#075c58]/15 hover:-translate-y-0.5 hover:bg-[#064b48] focus:ring-[#075c58]/25 active:translate-y-0 active:scale-[0.99]",
    success: "bg-emerald-700 text-white shadow-emerald-900/15 hover:-translate-y-0.5 hover:bg-emerald-800 focus:ring-emerald-700/20 active:translate-y-0 active:scale-[0.99]",
    secondary: "border-2 border-[#075c58] bg-white text-[#075c58] hover:-translate-y-0.5 hover:bg-[#f4ecdc] focus:ring-[#075c58]/20 active:translate-y-0 active:scale-[0.99]",
    quiet: "border border-[#d8c18f] bg-white text-slate-700 hover:-translate-y-0.5 hover:border-[#075c58] hover:text-[#075c58] focus:ring-[#075c58]/15 active:translate-y-0 active:scale-[0.99]",
    danger: "bg-red-700 text-white shadow-red-900/15 hover:-translate-y-0.5 hover:bg-red-800 focus:ring-red-700/20 active:translate-y-0 active:scale-[0.99]",
  };
  return `${base} ${variants[variant]}`;
}

function ActionSpinner() {
  return <span className="h-3.5 w-3.5 animate-spin rounded-full border-2 border-current border-t-transparent" aria-hidden="true" />;
}

function AdminActionFeedback({ busy, activeAction, messages, warnings = [], errors }: { busy: boolean; activeAction: string; messages: string[]; warnings?: string[]; errors: string[] }) {
  const cleanMessages = messages.filter(Boolean);
  const cleanWarnings = warnings.filter(Boolean);
  const cleanErrors = errors.filter(Boolean);
  if (!busy && !cleanMessages.length && !cleanWarnings.length && !cleanErrors.length) return null;

  return (
    <div className="rounded-3xl border border-[#eadfc8] bg-[#fbf6ea] p-4 shadow-sm" role="status" aria-live="polite">
      <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <p className="text-xs font-black uppercase tracking-[0.18em] text-[#b98a2f]">Action feedback</p>
          <p className="mt-1 text-sm font-bold text-slate-700">
            {busy ? activeAction || "Working on the selected action..." : cleanErrors.length ? "Review the error below before continuing." : cleanWarnings.length ? "Review the warning below before continuing." : "Last action completed."}
          </p>
        </div>
        {busy && <span className="inline-flex w-fit items-center gap-2 rounded-full bg-white px-3 py-1 text-xs font-black text-[#075c58] ring-1 ring-[#eadfc8]"><ActionSpinner /> Processing</span>}
      </div>
      {cleanMessages.map((message, index) => (
        <p key={`message-${index}`} className="mt-2 rounded-2xl bg-emerald-50 px-4 py-3 text-sm font-bold text-emerald-800">{message}</p>
      ))}
      {cleanWarnings.map((warning, index) => (
        <p key={`warning-${index}`} className="mt-2 rounded-2xl bg-amber-50 px-4 py-3 text-sm font-bold text-amber-800">{warning}</p>
      ))}
      {cleanErrors.map((error, index) => (
        <p key={`error-${index}`} className="mt-2 rounded-2xl bg-red-50 px-4 py-3 text-sm font-bold text-red-700">{error}</p>
      ))}
    </div>
  );
}


function StatusEmailMiniBadge({ item }: { item: AdminDoc }) {
  const delivery = getStatusEmailDelivery(item);
  if (!delivery) return null;
  return (
    <span className={`inline-flex w-fit items-center rounded-full border px-2.5 py-1 text-[10px] font-black uppercase tracking-wide ${getStatusEmailDeliveryStyles(delivery)}`}>
      {getStatusEmailDeliveryLabel(delivery)}
    </span>
  );
}

function StatusEmailDeliveryCard({ item }: { item: AdminDoc }) {
  const delivery = getStatusEmailDelivery(item);
  const attemptedAt = item.lastStatusEmailAttemptedAt || item.lastStatusEmailSentAt;
  const status = String(item.lastStatusEmailStatus || "").trim();
  const recipient = String(item.lastStatusEmailRecipient || item.email || item.customerEmail || "").trim();
  const providerId = String(item.lastStatusEmailProviderId || "").trim();
  const error = String(item.lastStatusEmailError || "").trim();

  return (
    <div className="mt-4 rounded-2xl border border-[#eadfc8] bg-[#fbf6ea] p-4">
      <div className="flex flex-col gap-2 sm:flex-row sm:items-start sm:justify-between">
        <div>
          <p className="text-xs font-black uppercase tracking-[0.16em] text-[#b98a2f]">Last customer status email</p>
          <p className="mt-1 text-sm font-bold text-slate-700">
            {delivery ? "Saved delivery result for the last customer status email." : "No customer status email is logged yet. Older emails sent before this feature may not show here."}
          </p>
          <p className="mt-1 text-xs font-semibold text-slate-500">
            “Email sent” means Resend accepted the email. It does not prove the customer opened it.
          </p>
        </div>
        <span className={`w-fit rounded-full border px-3 py-1 text-xs font-black ${getStatusEmailDeliveryStyles(delivery)}`}>
          {getStatusEmailDeliveryLabel(delivery)}
        </span>
      </div>
      {(attemptedAt || status || recipient || providerId || error) && (
        <div className="mt-3 grid gap-2 text-xs font-semibold text-slate-600 sm:grid-cols-2 lg:grid-cols-4">
          {attemptedAt && <div><span className="font-black text-slate-700">Attempted:</span> {formatDate(attemptedAt)}</div>}
          {status && <div><span className="font-black text-slate-700">Status:</span> {status}</div>}
          {recipient && <div className="break-all"><span className="font-black text-slate-700">To:</span> {recipient}</div>}
          {providerId && <div className="break-all"><span className="font-black text-slate-700">Resend ID:</span> {providerId}</div>}
          {error && <div className="text-red-700 sm:col-span-2 lg:col-span-4"><span className="font-black">Issue:</span> {error}</div>}
        </div>
      )}
    </div>
  );
}

function StatusEmailOutcomeCard({ outcome }: { outcome: StatusEmailOutcome | null }) {
  if (!outcome) return null;
  const delivery = outcome.delivery || "Not requested";
  const showMeta = outcome.attemptedAt || outcome.recipient || outcome.providerId || outcome.error;

  return (
    <div className={`mt-4 rounded-2xl border p-4 ${getStatusEmailDeliveryStyles(delivery)}`}>
      <div className="flex flex-col gap-2 sm:flex-row sm:items-start sm:justify-between">
        <div>
          <p className="text-xs font-black uppercase tracking-[0.16em]">Email result from this update</p>
          <p className="mt-1 text-sm font-black">{outcome.message}</p>
        </div>
        <span className="w-fit rounded-full border border-current bg-white/60 px-3 py-1 text-xs font-black">
          {getStatusEmailDeliveryLabel(delivery)}
        </span>
      </div>
      {showMeta && (
        <div className="mt-3 grid gap-2 text-xs font-semibold sm:grid-cols-2 lg:grid-cols-4">
          {outcome.attemptedAt && <div><span className="font-black">Attempted:</span> {formatDate(outcome.attemptedAt)}</div>}
          {outcome.recipient && <div className="break-all"><span className="font-black">To:</span> {outcome.recipient}</div>}
          {outcome.providerId && <div className="break-all"><span className="font-black">Resend ID:</span> {outcome.providerId}</div>}
          {outcome.error && <div className="break-words sm:col-span-2 lg:col-span-4"><span className="font-black">Issue:</span> {outcome.error}</div>}
        </div>
      )}
    </div>
  );
}


function AdminCollapsibleSection({
  id,
  eyebrow,
  title,
  children,
  tone = "white",
}: {
  id: string;
  eyebrow: string;
  title?: string;
  children: React.ReactNode;
  tone?: "white" | "cream" | "gold" | "blue" | "gradient";
}) {
  return (
    <details id={id} className="group scroll-mt-28 mb-4 w-full max-w-full overflow-hidden rounded-3xl border border-[#eadfc8] bg-white shadow-sm">
      <summary className="flex cursor-pointer list-none items-center justify-between gap-3 px-4 py-3 outline-none transition hover:bg-[#fbf6ea] focus-visible:ring-4 focus-visible:ring-[#075c58]/15 sm:px-5 sm:py-4 [&::-webkit-details-marker]:hidden">
        <span className="min-w-0">
          <span className="block text-[11px] font-black uppercase tracking-[0.18em] text-[#b98a2f]">{eyebrow}</span>
          {title && <span className="mt-1 block break-words text-[15px] font-black leading-5 text-[#075c58] sm:text-base">{title}</span>}
        </span>
        <span className="inline-flex shrink-0 items-center justify-center rounded-full border border-[#d8c18f] bg-[#fbf6ea] px-3 py-1 text-[11px] font-black uppercase tracking-[0.06em] text-slate-700 shadow-sm">
          <span className="group-open:hidden">Open</span>
          <span className="hidden group-open:inline">Close</span>
        </span>
      </summary>
      <div className="border-t border-[#eadfc8] bg-white px-3 py-4 sm:px-5 sm:py-5">
        {children}
      </div>
    </details>
  );
}

function AdminHelpCard() {
  return (
    <div className="rounded-3xl border border-[#eadfc8] bg-white p-4 shadow-sm">
      <p className="text-xs font-black uppercase tracking-[0.18em] text-[#b98a2f]">Admin guide</p>
      <div className="mt-3 grid gap-3 text-xs leading-5 text-slate-600 md:grid-cols-4">
        <div className="rounded-2xl bg-[#f4ecdc] p-3"><span className="font-black text-[#075c58]">Green filled buttons</span> create, email, save, or update something.</div>
        <div className="rounded-2xl bg-[#f4ecdc] p-3"><span className="font-black text-[#075c58]">Outlined buttons</span> open, copy, fill, or create without emailing.</div>
        <div className="rounded-2xl bg-[#f4ecdc] p-3"><span className="font-black text-[#075c58]">Messages appear clearly</span> after a click so admins know if it worked.</div>
        <div className="rounded-2xl bg-[#f4ecdc] p-3"><span className="font-black text-[#075c58]">Detail windows</span> only close with the Close button to prevent lost work.</div>
      </div>
    </div>
  );
}

function isPhotoDataField(key: string) {
  const normalized = key.trim().toLowerCase().replaceAll("_", "").replaceAll("-", "");
  return ["photouploads", "uploadedphotos", "photodataurls", "imagedataurls"].includes(normalized);
}

type UploadedPhoto = { name?: string; type?: string; size?: number; dataUrl?: string };

function getPhotoUploads(item: AdminDoc | null | undefined): UploadedPhoto[] {
  const value = item?.photoUploads;
  if (!Array.isArray(value)) return [];
  return value.filter((photo) => photo && typeof photo === "object" && typeof photo.dataUrl === "string" && photo.dataUrl.startsWith("data:image/"));
}

function formatPhotoSize(bytes: unknown) {
  const next = Number(bytes);
  if (!Number.isFinite(next) || next <= 0) return "compressed preview";
  if (next < 1024) return `${Math.round(next)} B`;
  return `${Math.round(next / 1024)} KB`;
}

function formatFileSize(bytes: unknown) {
  const next = Number(bytes);
  if (!Number.isFinite(next) || next <= 0) return "file size unavailable";
  if (next < 1024) return `${Math.round(next)} B`;
  if (next < 1024 * 1024) return `${Math.round(next / 1024)} KB`;
  return `${(next / (1024 * 1024)).toFixed(1)} MB`;
}

function getApplicationDocuments(item: AdminDoc | null | undefined): ApplicationDocument[] {
  const value = item?.applicationDocuments;
  if (!Array.isArray(value)) return [];
  return value.filter((document) => document && typeof document === "object" && typeof document.storagePath === "string");
}

function isApplicationDocumentField(key: string) {
  const normalized = key.trim().toLowerCase();
  return [
    "applicationdocuments",
    "applicationdocumentcount",
    "applicationdocumentsummary",
    "applicationdocumentsuploadedat",
  ].includes(normalized);
}

function AdminPhotoUploads({ photos }: { photos: UploadedPhoto[] }) {
  const [previewPhoto, setPreviewPhoto] = useState<{ photo: UploadedPhoto; index: number } | null>(null);

  if (!photos.length) return null;

  return (
    <div className="rounded-2xl border border-[#eadfc8] bg-white p-4 sm:col-span-2">
      <p className="text-xs font-bold uppercase tracking-widest text-[#b98a2f]">Uploaded photos</p>
      <p className="mt-1 text-xs leading-5 text-slate-500">Tap a photo to preview it here. This avoids blank browser tabs from long compressed image links.</p>
      <div className="mt-3 grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        {photos.map((photo, index) => (
          <button
            key={`${photo.name || "photo"}-${index}`}
            type="button"
            onClick={() => setPreviewPhoto({ photo, index })}
            className="group overflow-hidden rounded-2xl border border-[#eadfc8] bg-[#fbf6ea] text-left shadow-sm transition hover:-translate-y-0.5 hover:shadow-md"
          >
            <img src={photo.dataUrl} alt={`Uploaded request photo ${index + 1}`} className="h-32 w-full object-cover" />
            <div className="p-3">
              <p className="truncate text-xs font-black text-[#075c58]" title={photo.name || `Photo ${index + 1}`}>{photo.name || `Photo ${index + 1}`}</p>
              <p className="mt-1 text-xs font-semibold text-slate-500">{formatPhotoSize(photo.size)} · View larger</p>
            </div>
          </button>
        ))}
      </div>

      {previewPhoto && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/75 p-4" role="dialog" aria-modal="true" aria-label="Uploaded photo preview">
          <div className="max-h-[92vh] w-full max-w-5xl overflow-hidden rounded-3xl border border-white/20 bg-white shadow-2xl">
            <div className="flex items-center justify-between gap-3 border-b border-[#eadfc8] bg-[#fbf6ea] px-4 py-3">
              <div className="min-w-0">
                <p className="truncate text-sm font-black text-[#075c58]">{previewPhoto.photo.name || `Uploaded photo ${previewPhoto.index + 1}`}</p>
                <p className="text-xs font-semibold text-slate-500">{formatPhotoSize(previewPhoto.photo.size)}</p>
              </div>
              <div className="flex shrink-0 items-center gap-2">
                <a
                  href={previewPhoto.photo.dataUrl}
                  download={previewPhoto.photo.name || `nesthelper-request-photo-${previewPhoto.index + 1}.jpg`}
                  className="rounded-full border border-[#0b6b66]/20 bg-white px-3 py-2 text-xs font-black text-[#075c58] transition hover:bg-[#eef8f6]"
                >
                  Download
                </a>
                <button
                  type="button"
                  onClick={() => setPreviewPhoto(null)}
                  className="rounded-full bg-[#0b6b66] px-4 py-2 text-xs font-black text-white shadow-sm transition hover:bg-[#075c58]"
                >
                  Close
                </button>
              </div>
            </div>
            <div className="max-h-[78vh] overflow-auto bg-slate-950 p-3">
              <img
                src={previewPhoto.photo.dataUrl}
                alt={`Uploaded request photo ${previewPhoto.index + 1}`}
                className="mx-auto max-h-[74vh] w-auto max-w-full rounded-2xl object-contain"
              />
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

function AdminApplicationDocuments({
  documents,
  collectionName,
  recordId,
  onOpenDocument,
  busyDocumentPath,
}: {
  documents: ApplicationDocument[];
  collectionName: string;
  recordId: string;
  onOpenDocument: (document: ApplicationDocument) => void;
  busyDocumentPath: string;
}) {
  if (!documents.length) return null;

  return (
    <div className="rounded-2xl border border-[#eadfc8] bg-white p-4 sm:col-span-2">
      <p className="text-xs font-bold uppercase tracking-widest text-[#b98a2f]">Uploaded application documents</p>
      <p className="mt-1 text-xs leading-5 text-slate-500">Documents are stored privately. Opening a file creates a short-lived admin-only link.</p>
      <div className="mt-3 grid gap-3 md:grid-cols-2">
        {documents.map((document, index) => (
          <div key={document.storagePath || document.id || index} className="rounded-2xl border border-[#eadfc8] bg-[#fbf6ea] p-4">
            <p className="text-xs font-black uppercase tracking-[0.14em] text-[#b98a2f]">{document.label || "Other"}</p>
            <p className="mt-1 break-words text-sm font-black text-[#075c58]">{document.originalName || `Document ${index + 1}`}</p>
            <p className="mt-1 text-xs font-semibold text-slate-500">{formatFileSize(document.size)} · {document.contentType || "file"}</p>
            <button
              type="button"
              onClick={() => onOpenDocument(document)}
              disabled={!document.storagePath || busyDocumentPath === document.storagePath}
              className="mt-3 rounded-full bg-[#075c58] px-4 py-2 text-xs font-black text-white shadow-sm transition hover:-translate-y-0.5 hover:bg-[#064b48] disabled:opacity-60"
            >
              {busyDocumentPath === document.storagePath ? "Opening..." : "Open document"}
            </button>
          </div>
        ))}
      </div>
    </div>
  );
}


const DETAIL_FIELD_LABELS: Record<string, string> = {
  fullName: "Name",
  businessName: "Business",
  ownerName: "Contact",
  service: "Service",
  phone: "Phone",
  email: "Email",
  address: "Address",
  city: "City",
  state: "State",
  zip: "ZIP",
  zipCode: "ZIP",
  preferredDate: "Requested date",
  preferredTime: "Preferred time",
  roomsOrAreas: "Rooms / areas",
  roomsAreas: "Rooms / areas",
  selectedServiceTitle: "Selected service",
  packageType: "Package type",
  preferredWindow: "Preferred window",
  alternateDate: "Alternate date",
  urgency: "Scheduling preference",
  wholeHomeVisitType: "Whole Home visit type",
  wholeHomeRecurringCadence: "Maintenance cadence",
  wholeHomeCondition: "Whole Home condition",
  wholeHomeAddOns: "Whole Home add-ons",
  wholeHomeAddOnSummary: "Whole Home add-ons",
  wholeHomeOtherAddOn: "Other whole-home add-on",
  areaResetRooms: "Rooms / areas",
  areaResetRoomSummary: "Rooms / areas",
  areaResetOtherRoom: "Other room / area",
  areaResetAddOns: "Cleaning add-ons",
  areaResetAddOnSummary: "Cleaning add-ons",
  areaResetOtherAddOn: "Other cleaning add-on",
  areaResetArea: "Rooms / areas",
  areaResetOtherArea: "Other room / area",
  areaResetAdditionalAreas: "Additional areas",
  areaResetAdditionalAreaSummary: "Additional areas",
  areaResetOtherAdditionalArea: "Other add-on area",
  areaResetCleaningType: "Cleaning / reset type",
  areaResetRepeatSupport: "Repeat area support",
  areaResetBathroomCount: "Bathroom count",
  areaResetSize: "Area size / count",
  areaResetCondition: "Condition",
  areaResetGoals: "Area focus",
  areaResetGoalSummary: "Area focus",
  areaResetHauling: "Trash/donation prep",
  mealPrepRequested: "Meal prep requested",
  mealPrepTasks: "Simple meal prep tasks",
  mealPrepTaskSummary: "Simple meal prep tasks",
  mealPrepNotes: "Meal prep notes",
  mealPrepAck: "Meal prep acknowledgement",
  movePrepPackage: "Move prep package",
  movePrepOptions: "Move prep options",
  movePrepOptionSummary: "Move prep options",
  movePrepNotes: "Move prep notes",
  movePrepAck: "Move prep acknowledgement",
  movePrepDisclaimer: "Move prep disclaimer",
  moveOutCleaningQuotedSeparately: "Move-out cleaning quoted separately",
  requestDetails: "Request details",
  smartLabelSetupInterest: "Smart Label help",
  smartLabelEstimatedCount: "Estimated Smart Labels / spots",
  smartLabelSetupNotes: "Smart Label notes",
  notes: "Notes",
  specialInstructions: "Special instructions",
  promoCode: "Promo",
  incomingReferralCode: "Referral",
  howFoundUs: "Found us",
  howFoundUsDetails: "Source details",
  campaignSource: "Campaign source",
  campaignMedium: "Campaign medium",
  campaignName: "Campaign",
  campaignContent: "Campaign content",
  campaignTerm: "Campaign term",
  campaignLandingPage: "Landing page",
  campaignCapturedAtIso: "Campaign captured",
  campaignCapturedAt: "Campaign captured",
  campaignReferrer: "Campaign referrer",
  requestedAt: "Requested at",
  createdAt: "Created",
  updatedAt: "Updated",
  adminEmailUpdatedAt: "Admin email updated",
  adminEmailStatus: "Admin email status",
  adminEmailError: "Admin email error",
  customerConfirmationStatus: "Customer confirmation",
  customerConfirmationUpdatedAt: "Customer confirmation updated",
  customerConfirmationUpdatedAtIso: "Customer confirmation updated",
  customerConfirmationError: "Customer confirmation error",
  serviceAddress: "Service address",
  serviceAddressLine1: "Service address line 1",
  serviceAddressLine2: "Service address line 2",
  serviceCity: "Service city",
  serviceState: "Service state",
  serviceZip: "Service ZIP",
  address2: "Address line 2",
  bedrooms: "Bedrooms",
  bathrooms: "Bathrooms",
  bathroomCount: "Bathroom count",
  squareFootage: "Square footage",
  homeType: "Home type",
  homeAreas: "Home areas",
  homePriorities: "Home priorities",
  supplyPreference: "Supply preference",
  schedulingPreference: "Scheduling preference",
  maintenanceCadence: "Maintenance cadence",
  photoUploadCount: "Photo upload count",
  photoUploadSummary: "Photo upload summary",
  source: "Source",
  sourceDetails: "Source details",
  availability: "Availability",
  roleFocus: "Primary fit",
  services: "Services",
  serviceType: "Services",
  serviceArea: "Service area",
  transportation: "Transportation",
  travelRadius: "Travel radius",
  experienceLevel: "Experience",
  comfortLevel: "Comfort level",
  workStyle: "Work-style fit",
  notWillingToDo: "Limits",
  insuranceStatus: "Insurance",
  licenseStatus: "License",
  businessStructure: "Business structure",
  applicationDocumentCount: "Docs",
};

const DETAIL_FIELD_ORDER: Record<string, string[]> = {
  serviceRequests: [
    "fullName", "selectedServiceTitle", "service", "packageType", "phone", "email", "howFoundUs", "howFoundUsDetails", "campaignSource", "campaignName", "address", "city", "state", "zip", "zipCode", "preferredDate", "preferredWindow", "preferredTime", "alternateDate", "urgency", "roomsAreas", "roomsOrAreas", "homePriorities", "mealPrepRequested", "mealPrepTaskSummary", "mealPrepTasks", "mealPrepNotes", "mealPrepAck", "movePrepPackage", "movePrepOptionSummary", "movePrepOptions", "movePrepNotes", "movePrepAck", "movePrepDisclaimer", "moveOutCleaningQuotedSeparately", "wholeHomeVisitType", "wholeHomeRecurringCadence", "wholeHomeCondition", "wholeHomeAddOnSummary", "wholeHomeAddOns", "wholeHomeOtherAddOn", "areaResetRoomSummary", "areaResetRooms", "areaResetOtherRoom", "areaResetCleaningType", "areaResetRepeatSupport", "areaResetAddOnSummary", "areaResetAddOns", "areaResetOtherAddOn", "areaResetArea", "areaResetOtherArea", "areaResetAdditionalAreaSummary", "areaResetAdditionalAreas", "areaResetOtherAdditionalArea", "areaResetBathroomCount", "areaResetSize", "areaResetCondition", "areaResetGoalSummary", "areaResetGoals", "areaResetHauling", "requestDetails", "smartLabelSetupInterest", "smartLabelEstimatedCount", "smartLabelSetupNotes", "notes", "specialInstructions", "promoCode", "incomingReferralCode",
  ],
  helperApplications: [
    "fullName", "phone", "email", "city", "roleFocus", "howFoundUs", "howFoundUsDetails", "campaignSource", "campaignName", "state", "zip", "availability", "services", "workStyle", "transportation", "travelRadius", "experienceLevel", "comfortLevel", "notWillingToDo", "applicationDocumentCount",
  ],
  partnerApplications: [
    "businessName", "ownerName", "phone", "email", "howFoundUs", "howFoundUsDetails", "campaignSource", "campaignName", "city", "state", "zip", "serviceType", "serviceArea", "businessStructure", "licenseStatus", "insuranceStatus", "availability", "applicationDocumentCount",
  ],
  contactMessages: ["fullName", "name", "phone", "email", "howFoundUs", "howFoundUsDetails", "campaignSource", "campaignName", "subject", "message", "preferredContactMethod"],
};

const ADVANCED_FIELD_HIDE_KEYS = new Set([
  "id",
  "applicationDocuments",
  "applicationDocumentSummary",
  "photoUploads",
  "uploadedPhotos",
  "photoDataUrls",
  "imageDataUrls",
  "commercialQuoteBreakdown",
  "familyPaymentBreakdown",
  "onboardingChecklist",
]);

function getRecordDisplayName(item: AdminDoc | null | undefined) {
  return String(item?.fullName || item?.businessName || item?.ownerName || item?.name || item?.email || "Submission");
}

function getRecordContactLine(item: AdminDoc | null | undefined) {
  const parts = [item?.phone, item?.email, item?.city].map((value) => String(value || "").trim()).filter(Boolean);
  return parts.length ? parts.join(" · ") : "No contact details saved";
}

function getRecordDetailFields(collectionName: string, item: AdminDoc | null | undefined) {
  if (!item) return [] as Array<{ key: string; label: string; value: unknown }>;
  const order = DETAIL_FIELD_ORDER[collectionName] || Object.keys(item).slice(0, 12);
  return order
    .filter((key) => item[key] !== undefined && item[key] !== null && item[key] !== "")
    .map((key) => ({ key, label: DETAIL_FIELD_LABELS[key] || key, value: item[key] }));
}


type AdminWorkflowNavItem = {
  href: string;
  label: string;
  title: string;
};

function AdminDetailWorkflowNav({
  collectionName,
  item,
  showApplicationOnboardingPanel,
  showCommercialQuotePanel,
  showFamilyPaymentBreakdownPanel,
  showPaymentActions,
  showLaundryFinalBalance,
  showFamilyReferralPanel,
  showReviewRequestPanel,
}: {
  collectionName: string;
  item: AdminDoc;
  showApplicationOnboardingPanel: boolean;
  showCommercialQuotePanel: boolean;
  showFamilyPaymentBreakdownPanel: boolean;
  showPaymentActions: boolean;
  showLaundryFinalBalance: boolean;
  showFamilyReferralPanel: boolean;
  showReviewRequestPanel: boolean;
}) {
  const navItems: AdminWorkflowNavItem[] = [];

  navItems.push({ href: "#admin-section-snapshot", label: "1", title: "Review" });

  if (showApplicationOnboardingPanel) {
    navItems.push({ href: "#admin-section-applicant-email", label: "2", title: "Email" });
    navItems.push({ href: "#admin-section-applicant-onboarding", label: "3", title: "Onboarding" });
  }

  if (collectionName === "serviceRequests") {
    if (showCommercialQuotePanel) navItems.push({ href: "#admin-section-commercial-quote", label: "2", title: "Quote" });
    if (showFamilyPaymentBreakdownPanel) navItems.push({ href: "#admin-section-family-breakdown", label: "2", title: "Build draft" });
    navItems.push({ href: "#admin-section-internal-notes", label: "Note", title: item.service === "laundry-rescue" ? "Bags/notes" : "Admin notes" });
    if (item.service === "laundry-rescue") navItems.push({ href: "#admin-section-repeat-laundry", label: "↻", title: "Repeat" });
    if (item.service !== "laundry-rescue") navItems.push({ href: "#admin-section-recurring-service", label: "↻", title: "Repeat / recurring" });
    if (showPaymentActions) navItems.push({ href: "#admin-section-payment", label: "3", title: item.service === "laundry-rescue" ? "Deposit" : "Payment" });
    if (showLaundryFinalBalance) navItems.push({ href: "#admin-section-laundry-final", label: "4", title: "Laundry final" });
    if (showPaymentActions) navItems.push({ href: "#admin-section-additional-payment", label: "Add", title: "Add'l pay" });
    navItems.push({ href: "#admin-section-status", label: "✓", title: "Status" });
    if (showFamilyReferralPanel) navItems.push({ href: "#admin-section-referrals", label: "+", title: "Referrals" });
    if (showReviewRequestPanel) navItems.push({ href: "#admin-section-review-request", label: "★", title: "Review request" });
  }

  navItems.push({ href: "#admin-section-uploads", label: "Files", title: "Photos/docs" });

  return (
    <div className="mb-4 rounded-3xl border border-[#eadfc8] bg-white p-3 shadow-sm sm:p-4">
      <div className="flex flex-col gap-1 sm:flex-row sm:items-end sm:justify-between">
        <div>
          <p className="text-[11px] font-black uppercase tracking-[0.18em] text-[#b98a2f]">Shortcut map / table of contents</p>
          <h4 className="text-base font-black text-[#075c58] sm:text-lg">Open the section you need</h4>
        </div>
        <p className="hidden text-xs font-semibold leading-5 text-slate-500 sm:block">
          Tap a shortcut to open that section and jump there. No actions run from this map.
        </p>
      </div>
      <div className="mt-3 grid grid-cols-2 gap-2 sm:grid-cols-3 lg:grid-cols-4 xl:grid-cols-5">
        {navItems.map((navItem) => (
          <a
            key={`${navItem.href}-${navItem.title}`}
            href={navItem.href}
            onClick={() => {
              const target = document.querySelector(navItem.href);
              if (target instanceof HTMLDetailsElement) target.open = true;
            }}
            className="flex min-h-14 items-center gap-2 rounded-2xl border border-[#eadfc8] bg-white px-3 py-2 text-left transition hover:border-[#075c58]/35 hover:bg-[#fbf6ea] hover:shadow-sm"
          >
            <span className="inline-flex h-7 min-w-7 shrink-0 items-center justify-center rounded-full border border-[#d8c18f] bg-[#fbf6ea] px-2 text-[10px] font-black uppercase tracking-[0.08em] text-[#b98a2f] shadow-sm">
              {navItem.label}
            </span>
            <span className="text-xs font-black leading-4 text-[#075c58] sm:text-sm">{navItem.title}</span>
          </a>
        ))}
      </div>
    </div>
  );
}


function AdminDetailSnapshot({ collectionName, item }: { collectionName: string; item: AdminDoc }) {
  const fields = getRecordDetailFields(collectionName, item);
  const visibleFields = fields.slice(0, collectionName === "serviceRequests" ? 12 : 10);
  if (!visibleFields.length) return null;

  return (
    <AdminCollapsibleSection id="admin-section-snapshot" eyebrow="Snapshot" title="Review the customer/request basics">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
        <div className="min-w-0">
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            <p className="text-xs font-black uppercase tracking-[0.18em] text-[#b98a2f]">Snapshot</p>
            {collectionName === "serviceRequests" && <ModalServiceBadge item={item} />}
          </div>
          <h4 className="mt-1 min-w-0 break-words text-xl font-black text-[#075c58] sm:truncate">{getRecordDisplayName(item)}</h4>
          <p className="mt-1 min-w-0 break-words text-sm font-semibold text-slate-600">{getRecordContactLine(item)}</p>
        </div>
        <StatusBadge status={item.status} />
      </div>
      <div className="mt-4 grid min-w-0 grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-3">
        {visibleFields.map(({ key, label, value }) => (
          <div key={key} className="min-w-0 max-w-full overflow-hidden rounded-2xl border border-[#eadfc8] bg-white px-4 py-3">
            <p className="min-w-0 break-words text-[11px] font-black uppercase tracking-[0.14em] text-slate-500">{label}</p>
            <p className="mt-1 min-w-0 whitespace-pre-wrap break-words text-sm font-bold text-slate-800">{formatValue(key, value)}</p>
          </div>
        ))}
      </div>
    </AdminCollapsibleSection>
  );
}

function getAdvancedFieldLabel(key: string) {
  return DETAIL_FIELD_LABELS[key] || humanizeKey(key);
}

function isAdvancedTrackingField(key: string) {
  const normalized = normalizedExportKey(key);
  return normalized.includes("campaign") || normalized.includes("utm") || normalized.includes("referrer") || normalized === "source" || normalized.includes("howfound");
}

function isAdvancedSystemField(key: string) {
  const normalized = normalizedExportKey(key);
  return normalized.includes("adminemail") ||
    normalized.includes("customerconfirmation") ||
    normalized.includes("createdat") ||
    normalized.includes("updatedat") ||
    normalized.includes("requestedat") ||
    normalized.includes("submittedat") ||
    normalized.includes("emailstatus") ||
    normalized.includes("emailerror");
}

function sortAdvancedEntries(entries: Array<[string, unknown]>) {
  return entries.sort(([a], [b]) => getAdvancedFieldLabel(a).localeCompare(getAdvancedFieldLabel(b)));
}

function AdvancedFieldCard({ fieldKey, value }: { fieldKey: string; value: unknown }) {
  return (
    <div className="min-w-0 max-w-full overflow-hidden rounded-2xl border border-[#eadfc8] bg-[#fbf6ea] p-4">
      <p className="min-w-0 break-words text-xs font-bold uppercase tracking-widest text-[#b98a2f]">{getAdvancedFieldLabel(fieldKey)}</p>
      <p className="mt-1 min-w-0 whitespace-pre-wrap break-words text-sm text-slate-800">{formatValue(fieldKey, value)}</p>
    </div>
  );
}

function AdminAdvancedRecordDetails({ item }: { item: AdminDoc }) {
  const entries = Object.entries(item).filter(([key, value]) => !ADVANCED_FIELD_HIDE_KEYS.has(key) && !isPhotoDataField(key) && !isApplicationDocumentField(key) && !isEmptyQuotePromptValue(value));
  if (!entries.length) return null;

  const primaryEntries = sortAdvancedEntries(entries.filter(([key]) => !isAdvancedTrackingField(key) && !isAdvancedSystemField(key)));
  const trackingEntries = sortAdvancedEntries(entries.filter(([key]) => isAdvancedTrackingField(key)));
  const systemEntries = sortAdvancedEntries(entries.filter(([key]) => !isAdvancedTrackingField(key) && isAdvancedSystemField(key)));

  return (
    <details id="admin-section-advanced" className="scroll-mt-28 w-full max-w-full overflow-hidden rounded-3xl border border-[#eadfc8] bg-white p-3 shadow-sm sm:p-4">
      <summary className="cursor-pointer list-none rounded-2xl bg-[#fbf6ea] px-4 py-3 text-sm font-black text-[#075c58] [&::-webkit-details-marker]:hidden">Advanced / full saved answers <span className="ml-2 text-xs text-slate-500">tap to open</span></summary>
      <p className="mt-2 text-xs leading-5 text-slate-500">Open this only when you need the complete submitted record for troubleshooting or uncommon fields. Tracking and system fields are grouped at the bottom.</p>

      {primaryEntries.length > 0 && (
        <div className="mt-4">
          <p className="text-[11px] font-black uppercase tracking-[0.18em] text-[#b98a2f]">Request answers</p>
          <div className="mt-2 grid min-w-0 grid-cols-1 gap-3 sm:grid-cols-2">
            {primaryEntries.map(([key, value]) => <AdvancedFieldCard key={key} fieldKey={key} value={value} />)}
          </div>
        </div>
      )}

      {trackingEntries.length > 0 && (
        <details className="mt-4 rounded-2xl border border-[#eadfc8] bg-white p-3">
          <summary className="cursor-pointer text-xs font-black uppercase tracking-[0.16em] text-[#075c58]">Tracking / campaign fields</summary>
          <div className="mt-3 grid min-w-0 grid-cols-1 gap-3 sm:grid-cols-2">
            {trackingEntries.map(([key, value]) => <AdvancedFieldCard key={key} fieldKey={key} value={value} />)}
          </div>
        </details>
      )}

      {systemEntries.length > 0 && (
        <details className="mt-3 rounded-2xl border border-[#eadfc8] bg-white p-3">
          <summary className="cursor-pointer text-xs font-black uppercase tracking-[0.16em] text-[#075c58]">System / email fields</summary>
          <div className="mt-3 grid min-w-0 grid-cols-1 gap-3 sm:grid-cols-2">
            {systemEntries.map(([key, value]) => <AdvancedFieldCard key={key} fieldKey={key} value={value} />)}
          </div>
        </details>
      )}
    </details>
  );
}

function ApplicationQuickRead({ item, documentCount }: { item: AdminDoc; documentCount: number }) {
  const serviceValue = item.services || item.serviceType || item.preferredWorkTypes;
  const availabilityValue = item.availability || item.availabilityStyle;
  const limitsValue = item.notWillingToDo || item.limits;
  const statusCount = Object.values((item.onboardingChecklist || {}) as OnboardingChecklist).filter(Boolean).length;

  return (
    <div id="admin-section-quick-read" className="scroll-mt-28 mb-4 grid gap-3 md:grid-cols-4">
      <div className="rounded-3xl border border-[#eadfc8] bg-white p-4 shadow-sm md:col-span-2">
        <p className="text-xs font-black uppercase tracking-[0.18em] text-[#b98a2f]">Best quick read</p>
        <p className="mt-2 text-sm font-bold leading-6 text-slate-700">{formatValue("services", serviceValue) || "Review services in full answers."}</p>
        {availabilityValue && <p className="mt-2 text-xs font-semibold leading-5 text-slate-500">Availability: {formatValue("availability", availabilityValue)}</p>}
        {limitsValue && <p className="mt-1 text-xs font-semibold leading-5 text-slate-500">Limits: {formatValue("notWillingToDo", limitsValue)}</p>}
      </div>
      <div className="rounded-3xl border border-[#eadfc8] bg-white p-4 shadow-sm">
        <p className="text-xs font-black uppercase tracking-[0.18em] text-[#b98a2f]">Docs</p>
        <p className="mt-2 text-2xl font-black text-[#075c58]">{documentCount}</p>
        <p className="text-xs font-semibold text-slate-500">uploaded file{documentCount === 1 ? "" : "s"}</p>
      </div>
      <div className="rounded-3xl border border-[#eadfc8] bg-white p-4 shadow-sm">
        <p className="text-xs font-black uppercase tracking-[0.18em] text-[#b98a2f]">Onboarding</p>
        <p className="mt-2 text-2xl font-black text-[#075c58]">{statusCount}/{APPLICATION_CHECKLIST_ITEMS.length}</p>
        <p className="text-xs font-semibold text-slate-500">checklist items complete</p>
      </div>
    </div>
  );
}



type AdminExportEntry = { key: string; label: string; value: string };
type AdminExportSection = { title: string; entries: AdminExportEntry[] };

const EXPORT_HIDE_EXACT_KEYS = new Set([
  "id",
  "source",
  "photoUploads",
  "uploadedPhotos",
  "photoDataUrls",
  "imageDataUrls",
  "applicationDocuments",
  "applicationDocumentSummary",
  "commercialQuoteBreakdown",
  "familyPaymentBreakdown",
  "onboardingChecklist",
]);

const EXPORT_HIDE_KEYWORDS = [
  "adminemail",
  "appliedcustomercreditid",
  "checkout",
  "confirmation",
  "createdby",
  "customeremailkey",
  "deliverymethod",
  "firebase",
  "firestore",
  "included",
  "internal",
  "metadata",
  "referral",
  "sessionid",
  "storagepath",
  "stripe",
  "taxmode",
  "updatedby",
  "webhook",
];

const EXPORT_HIDE_SUFFIXES = ["cents", "id", "ids", "key", "keys", "path", "token", "url", "urls"];

const SERVICE_REQUEST_CLEAN_KEYS = [
  "fullName",
  "name",
  "service",
  "selectedServiceTitle",
  "packageType",
  "phone",
  "email",
  "serviceAddress",
  "address",
  "serviceAddressLine1",
  "serviceAddressLine2",
  "address2",
  "city",
  "serviceCity",
  "state",
  "serviceState",
  "zip",
  "serviceZip",
  "zipCode",
  "preferredDate",
  "preferredWindow",
  "preferredTime",
  "alternateDate",
  "urgency",
  "roomsOrAreas",
  "roomsAreas",
  "homeType",
  "pets",
  "petDetails",
  "parkingAccess",
  "supplyPreference",
  "homePriorities",
  "mealPrepRequested",
  "mealPrepTaskSummary",
  "mealPrepTasks",
  "mealPrepNotes",
  "mealPrepAck",
  "movePrepPackage",
  "movePrepOptionSummary",
  "movePrepOptions",
  "movePrepNotes",
  "movePrepAck",
  "movePrepDisclaimer",
  "moveOutCleaningQuotedSeparately",
  "wholeHomeVisitType",
  "wholeHomeRecurringCadence",
  "wholeHomeCondition",
  "wholeHomeAddOnSummary",
  "wholeHomeAddOns",
  "wholeHomeOtherAddOn",
  "areaResetRoomSummary",
  "areaResetRooms",
  "areaResetOtherRoom",
  "areaResetCleaningType",
  "areaResetRepeatSupport",
  "areaResetAddOnSummary",
  "areaResetAddOns",
  "areaResetOtherAddOn",
  "areaResetArea",
  "areaResetOtherArea",
  "areaResetAdditionalAreaSummary",
  "areaResetAdditionalAreas",
  "areaResetOtherAdditionalArea",
  "areaResetBathroomCount",
  "areaResetSize",
  "areaResetCondition",
  "areaResetGoalSummary",
  "areaResetGoals",
  "areaResetHauling",
  "moveCleaningType",
  "occupancyStatus",
  "squareFootage",
  "bedrooms",
  "bathrooms",
  "moveOutCondition",
  "moveOutFocusSummary",
  "moveOutApplianceSummary",
  "requestDetails",
  "smartLabelSetupInterest",
  "smartLabelEstimatedCount",
  "smartLabelSetupNotes",
  "notes",
  "specialInstructions",
  "howFoundUs",
  "howFoundUsDetails",
  "reusableBagAck",
  "laundryBagEstimate",
  "laundryPickupSpot",
  "laundryReturnSpot",
  "laundryTypes",
  "errandType",
  "errandDistance",
  "errandStops",
  "errandStartArea",
  "detergent",
  "dryPreference",
  "laundryAddOns",
];

const HELPER_APPLICATION_CLEAN_KEYS = [
  "fullName",
  "name",
  "phone",
  "email",
  "city",
  "state",
  "zip",
  "howFoundUs",
  "howFoundUsDetails",
  "availability",
  "availabilityStyle",
  "services",
  "preferredWorkTypes",
  "transportation",
  "travelRadius",
  "experienceLevel",
  "comfortLevel",
  "notWillingToDo",
  "workStyleFit",
  "references",
  "notes",
];

const PARTNER_APPLICATION_CLEAN_KEYS = [
  "businessName",
  "ownerName",
  "phone",
  "email",
  "city",
  "state",
  "zip",
  "howFoundUs",
  "howFoundUsDetails",
  "serviceType",
  "services",
  "serviceArea",
  "businessStructure",
  "licenseStatus",
  "insuranceStatus",
  "availability",
  "capacity",
  "proofDocuments",
  "notes",
];

const CONTACT_MESSAGE_CLEAN_KEYS = [
  "fullName",
  "name",
  "phone",
  "email",
  "howFoundUs",
  "howFoundUsDetails",
  "subject",
  "message",
  "preferredContactMethod",
];

function getCollectionDisplayLabel(collectionName: string) {
  const labels: Record<string, string> = {
    serviceRequests: "Service request",
    helperApplications: "Helper application",
    partnerApplications: "Partner / contractor application",
    contactMessages: "Contact message",
  };
  return labels[collectionName] || "Admin record";
}



function safeFilePart(value: string) {
  return value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 80) || "record";
}

function escapeHtml(value: string) {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function humanizeKey(key: string) {
  const known = DETAIL_FIELD_LABELS[key];
  if (known) return known;
  return key
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/[_-]+/g, " ")
    .replace(/\b\w/g, (letter) => letter.toUpperCase())
    .replace(/\bZip\b/g, "ZIP")
    .replace(/\bId\b/g, "ID");
}

function normalizedExportKey(key: string) {
  return key.trim().toLowerCase().replace(/[^a-z0-9]/g, "");
}

function isSensitiveOrNoisyExportKey(key: string) {
  const normalized = normalizedExportKey(key);
  if (EXPORT_HIDE_EXACT_KEYS.has(key) || EXPORT_HIDE_EXACT_KEYS.has(normalized)) return true;
  if (EXPORT_HIDE_KEYWORDS.some((keyword) => normalized.includes(keyword))) return true;
  if (EXPORT_HIDE_SUFFIXES.some((suffix) => normalized.endsWith(suffix))) return true;
  if (normalized.includes("amountcents") || normalized.includes("subtotalcents") || normalized.includes("totalcents")) return true;
  if (normalized.includes("breakdown") || normalized.includes("json")) return true;
  return false;
}

function isProbablyMoneyKey(key: string) {
  const normalized = normalizedExportKey(key);
  return ["amount", "balance", "credit", "deposit", "rate", "refund", "subtotal", "total"].some((part) => normalized.includes(part));
}

function formatExportMoneyValue(key: string, value: unknown) {
  const numeric = toNumber(value);
  if (!Number.isFinite(numeric)) return "";
  if (normalizedExportKey(key).includes("rateperlb")) return `${formatMoney(numeric)} per lb`;
  return formatMoney(numeric);
}

function exportValueToText(key: string, value: unknown): string {
  if (value === null || value === undefined || value === "") return "—";
  if (isPhotoDataField(key)) return Array.isArray(value) ? `${value.length} uploaded photo${value.length === 1 ? "" : "s"}` : "Uploaded photos";
  if (isApplicationDocumentField(key)) return Array.isArray(value) ? `${value.length} uploaded document${value.length === 1 ? "" : "s"}` : formatValue(key, value);
  if (Array.isArray(value)) {
    const simple = value.every((entry) => ["string", "number", "boolean"].includes(typeof entry));
    return simple ? value.map((entry) => exportValueToText(key, entry)).filter((entry) => entry !== "—").join(", ") || "—" : `${value.length} saved item${value.length === 1 ? "" : "s"}`;
  }
  if (typeof value === "object") {
    if ("toDate" in value && typeof value.toDate === "function") return formatDate(value);
    return "Saved in admin dashboard";
  }
  if (typeof value === "boolean") return value ? "Yes" : "No";
  if (isProbablyMoneyKey(key) && (typeof value === "number" || /^\s*\$?\d+(\.\d{1,2})?\s*$/.test(String(value)))) {
    return formatExportMoneyValue(key, value);
  }
  return formatValue(key, value);
}

function makeExportEntry(key: string, value: unknown, label?: string): AdminExportEntry | null {
  if (value === null || value === undefined || value === "") return null;
  if (isSensitiveOrNoisyExportKey(key)) return null;
  const text = exportValueToText(key, value);
  if (!text || text === "—" || text === "Saved in admin dashboard") return null;
  return { key, label: label || humanizeKey(key), value: text };
}

function getFirstPresentValue(item: AdminDoc, keys: string[]) {
  for (const key of keys) {
    const value = item[key];
    if (value !== undefined && value !== null && value !== "") return value;
  }
  return undefined;
}

function getCleanAddress(item: AdminDoc) {
  const full = getFirstPresentValue(item, ["serviceAddress", "address"]);
  if (full) return String(full);
  const line1 = String(getFirstPresentValue(item, ["serviceAddressLine1", "addressLine1"]) || "").trim();
  const line2 = String(getFirstPresentValue(item, ["serviceAddressLine2", "address2", "unit", "apt"]) || "").trim();
  const city = String(getFirstPresentValue(item, ["serviceCity", "city"]) || "").trim();
  const state = String(getFirstPresentValue(item, ["serviceState", "state"]) || "").trim();
  const zip = String(getFirstPresentValue(item, ["serviceZip", "zip", "zipCode"]) || "").trim();
  const street = [line1, line2].filter(Boolean).join(", ");
  const locality = [city, state, zip].filter(Boolean).join(", ");
  return [street, locality].filter(Boolean).join("\n");
}

function getCleanStreetAddressForTaxLookup(item: AdminDoc | null) {
  if (!item) return "";
  const direct = getFirstPresentValue(item, ["serviceAddressLine1", "addressLine1"]);
  if (direct) return String(direct).trim();
  const full = String(getFirstPresentValue(item, ["serviceAddress", "address"]) || "").trim();
  if (!full) return "";
  return full.split("\n")[0].split(",")[0].trim();
}

function buildWaDorAddressRateLookupUrl(item: AdminDoc | null, zipOverride = "") {
  if (!item) return "";
  const addr = getCleanStreetAddressForTaxLookup(item);
  const city = getCleanCity(item);
  const zip = String(zipOverride || getCleanZip(item)).trim();
  if (!addr && !city && !zip) return "";
  const params = new URLSearchParams();
  params.set("output", "text");
  if (addr) params.set("addr", addr);
  if (city) params.set("city", city);
  if (zip) params.set("zip", zip);
  return `https://webgis.dor.wa.gov/webapi/AddressRates.aspx?${params.toString()}`;
}

function buildWaDorTaxLookupCopyText(item: AdminDoc | null, zipOverride = "") {
  if (!item) return "";
  const street = getCleanStreetAddressForTaxLookup(item);
  const city = getCleanCity(item);
  const state = getCleanState(item);
  const zip = String(zipOverride || getCleanZip(item)).trim();
  const locality = [city, state, zip].filter(Boolean).join(", ");
  return [street, locality].filter(Boolean).join("\n");
}

function getCleanPrimarySection(collectionName: string, item: AdminDoc): AdminExportSection {
  const title = collectionName === "contactMessages" ? "Message summary" : "Submission summary";
  const created = makeExportEntry("createdAt", item.createdAt, "Submitted");
  const status = makeExportEntry("status", item.status, "Status");
  const entries = [created, status].filter((entry): entry is AdminExportEntry => Boolean(entry));
  return { title, entries };
}

function getCleanContactSection(collectionName: string, item: AdminDoc): AdminExportSection {
  const entries: Array<AdminExportEntry | null> = [];
  if (collectionName === "partnerApplications") {
    entries.push(makeExportEntry("businessName", item.businessName, "Business"));
    entries.push(makeExportEntry("ownerName", item.ownerName, "Contact person"));
  } else {
    entries.push(makeExportEntry("fullName", item.fullName || item.name, "Name"));
  }
  entries.push(makeExportEntry("phone", item.phone, "Phone"));
  entries.push(makeExportEntry("email", item.email, "Email"));
  const address = getCleanAddress(item);
  if (address) entries.push({ key: "cleanAddress", label: "Address", value: address });
  entries.push(makeExportEntry("howFoundUs", item.howFoundUs, "How they found us"));
  entries.push(makeExportEntry("howFoundUsDetails", item.howFoundUsDetails, "Source details"));
  entries.push(makeExportEntry("campaignSource", item.campaignSource, "Campaign source"));
  entries.push(makeExportEntry("campaignMedium", item.campaignMedium, "Campaign medium"));
  entries.push(makeExportEntry("campaignName", item.campaignName, "Campaign"));
  entries.push(makeExportEntry("campaignLandingPage", item.campaignLandingPage, "Landing page"));
  return { title: "Contact", entries: entries.filter((entry): entry is AdminExportEntry => Boolean(entry)) };
}

function getOriginalRequestedServiceLabel(item: AdminDoc) {
  return String(getFirstPresentValue(item, ["selectedServiceTitle", "packageType", "service"]) || getServiceLook(item).label || "").trim();
}

function getApprovedServiceLabel(item: AdminDoc) {
  const breakdown = getPaymentBreakdown(item);
  const explicitLabel = String(breakdown.checkoutServiceLabel || breakdown.serviceLabel || "").trim();
  if (explicitLabel) return explicitLabel;
  if (breakdown.serviceWasOverridden) return String(item.familyPaymentPlan || breakdown.paymentPlan || "").trim();
  return "";
}

function getFirstCleanEntry(item: AdminDoc, keys: string[], label: string): AdminExportEntry | null {
  for (const key of keys) {
    const value = item[key];
    if (value === undefined || value === null || value === "" || (Array.isArray(value) && value.length === 0)) continue;
    return makeExportEntry(key, value, label);
  }
  return null;
}

function smartLabelHelpWasDeclined(item: AdminDoc) {
  const value = String(item.smartLabelSetupInterest || "").trim().toLowerCase();
  return value === "no" || value.startsWith("no ") || value.includes("no smart label");
}

function getCleanRequestedServiceSection(collectionName: string, item: AdminDoc): AdminExportSection {
  const entries: Array<AdminExportEntry | null> = [];
  if (collectionName === "contactMessages") {
    entries.push(makeExportEntry("subject", item.subject, "Subject"));
    entries.push(makeExportEntry("message", item.message, "Message"));
    entries.push(makeExportEntry("preferredContactMethod", item.preferredContactMethod, "Preferred contact"));
    return { title: "Message", entries: entries.filter((entry): entry is AdminExportEntry => Boolean(entry)) };
  }

  if (collectionName === "helperApplications") {
    ["services", "preferredWorkTypes", "availability", "availabilityStyle", "transportation", "travelRadius", "experienceLevel", "comfortLevel", "notWillingToDo", "workStyleFit", "references", "notes"].forEach((key) => entries.push(makeExportEntry(key, item[key])));
    return { title: "Helper fit", entries: entries.filter((entry): entry is AdminExportEntry => Boolean(entry)) };
  }

  if (collectionName === "partnerApplications") {
    ["serviceType", "services", "serviceArea", "businessStructure", "licenseStatus", "insuranceStatus", "availability", "capacity", "proofDocuments", "notes"].forEach((key) => entries.push(makeExportEntry(key, item[key])));
    return { title: "Business fit", entries: entries.filter((entry): entry is AdminExportEntry => Boolean(entry)) };
  }

  const originallyRequested = getOriginalRequestedServiceLabel(item);
  const approvedService = getApprovedServiceLabel(item);
  const normalizedRequested = originallyRequested.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
  const normalizedApproved = approvedService.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
  const serviceChanged = Boolean(approvedService && normalizedApproved && normalizedApproved !== normalizedRequested);

  if (serviceChanged) {
    entries.push(makeExportEntry("originalRequestedService", originallyRequested, "Originally requested"));
    entries.push(makeExportEntry("approvedService", approvedService, "Approved service"));
  } else {
    entries.push(makeExportEntry("service", approvedService || originallyRequested, "Service"));
  }

  entries.push(makeExportEntry("preferredDate", item.preferredDate, "Requested date"));
  entries.push(makeExportEntry("preferredWindow", item.preferredWindow, "Preferred window"));
  entries.push(makeExportEntry("preferredTime", item.preferredTime, "Preferred time"));
  entries.push(makeExportEntry("alternateDate", item.alternateDate, "Alternate date"));
  entries.push(makeExportEntry("urgency", item.urgency, "Scheduling preference"));

  entries.push(getFirstCleanEntry(item, ["areaResetRoomSummary", "areaResetRooms", "areaResetArea", "roomsOrAreas", "roomsAreas"], "Rooms / areas"));
  entries.push(makeExportEntry("areaResetOtherRoom", item.areaResetOtherRoom || item.areaResetOtherArea, "Other room / area"));
  entries.push(makeExportEntry("homePriorities", item.homePriorities, "Home priorities"));
  entries.push(makeExportEntry("areaResetCleaningType", item.areaResetCleaningType, "Cleaning / reset type"));
  entries.push(makeExportEntry("areaResetRepeatSupport", item.areaResetRepeatSupport, "Repeat area support"));
  entries.push(makeExportEntry("areaResetBathroomCount", item.areaResetBathroomCount, "Bathroom count"));
  entries.push(makeExportEntry("areaResetSize", item.areaResetSize, "Area size / count"));
  entries.push(makeExportEntry("areaResetCondition", item.areaResetCondition, "Condition"));
  entries.push(getFirstCleanEntry(item, ["areaResetGoalSummary", "areaResetGoals", "areaResetAddOnSummary", "areaResetAddOns"], "Area focus / add-ons"));
  entries.push(makeExportEntry("areaResetOtherAddOn", item.areaResetOtherAddOn, "Other add-on / focus"));
  entries.push(makeExportEntry("areaResetHauling", item.areaResetHauling, "Trash / donation prep"));

  entries.push(makeExportEntry("wholeHomeVisitType", item.wholeHomeVisitType, "Whole Home visit type"));
  entries.push(makeExportEntry("wholeHomeRecurringCadence", item.wholeHomeRecurringCadence, "Maintenance cadence"));
  entries.push(makeExportEntry("wholeHomeCondition", item.wholeHomeCondition, "Whole Home condition"));
  entries.push(getFirstCleanEntry(item, ["wholeHomeAddOnSummary", "wholeHomeAddOns"], "Whole Home add-ons"));
  entries.push(makeExportEntry("wholeHomeOtherAddOn", item.wholeHomeOtherAddOn, "Other whole-home add-on"));

  entries.push(makeExportEntry("movePrepPackage", item.movePrepPackage, "Move prep package"));
  entries.push(getFirstCleanEntry(item, ["movePrepOptionSummary", "movePrepOptions"], "Move prep options"));
  entries.push(makeExportEntry("movePrepNotes", item.movePrepNotes, "Move prep notes"));
  entries.push(makeExportEntry("moveCleaningType", item.moveCleaningType, "Move cleaning type"));
  entries.push(makeExportEntry("occupancyStatus", item.occupancyStatus, "Occupancy"));
  entries.push(makeExportEntry("squareFootage", item.squareFootage, "Square footage"));
  entries.push(makeExportEntry("bedrooms", item.bedrooms, "Bedrooms"));
  entries.push(makeExportEntry("bathrooms", item.bathrooms, "Bathrooms"));
  entries.push(makeExportEntry("moveOutCondition", item.moveOutCondition, "Move-out condition"));
  entries.push(makeExportEntry("moveOutFocusSummary", item.moveOutFocusSummary, "Move-out focus"));
  entries.push(makeExportEntry("moveOutApplianceSummary", item.moveOutApplianceSummary, "Appliance scope"));

  entries.push(makeExportEntry("mealPrepTaskSummary", item.mealPrepTaskSummary || item.mealPrepTasks, "Simple meal prep tasks"));
  entries.push(makeExportEntry("mealPrepNotes", item.mealPrepNotes, "Meal prep notes"));
  entries.push(makeExportEntry("errandType", item.errandType, "Errand type"));
  entries.push(makeExportEntry("errandDistance", item.errandDistance, "Errand distance"));
  entries.push(makeExportEntry("errandStops", item.errandStops, "Stops / route"));
  entries.push(makeExportEntry("errandStartArea", item.errandStartArea, "Starting area"));
  entries.push(makeExportEntry("requestDetails", item.requestDetails, "Customer priorities / request details"));

  entries.push(makeExportEntry("smartLabelSetupInterest", item.smartLabelSetupInterest, "Smart Label help"));
  if (!smartLabelHelpWasDeclined(item)) {
    entries.push(makeExportEntry("smartLabelEstimatedCount", item.smartLabelEstimatedCount, "Estimated Smart Labels / spots"));
    entries.push(makeExportEntry("smartLabelSetupNotes", item.smartLabelSetupNotes, "Smart Label notes"));
  }
  entries.push(makeExportEntry("notes", item.notes, "Notes"));
  entries.push(makeExportEntry("specialInstructions", item.specialInstructions, "Special instructions"));
  return { title: "Job / service details", entries: entries.filter((entry): entry is AdminExportEntry => Boolean(entry)) };
}

function getCleanHomeAccessSection(item: AdminDoc): AdminExportSection {
  const serviceKey = getServiceKey(item);
  const title = serviceKey === "laundry-rescue"
    ? "Pickup, return & access"
    : serviceKey === "errand-helper"
      ? "Pickup / access notes"
      : "Home, pets & access";
  const entries: Array<AdminExportEntry | null> = [
    makeExportEntry("homeType", item.homeType, "Home type"),
    makeExportEntry("pets", item.pets, "Pets"),
    makeExportEntry("petDetails", item.petDetails, "Pet details"),
    makeExportEntry("parkingAccess", item.parkingAccess, "Parking / access notes"),
    makeExportEntry("supplyPreference", item.supplyPreference, "Supply preference"),
  ];
  return { title, entries: entries.filter((entry): entry is AdminExportEntry => Boolean(entry)) };
}

function getCleanLaundrySection(item: AdminDoc): AdminExportSection {
  const entries = [
    makeExportEntry("laundryBagEstimate", item.laundryBagEstimate, "Estimated bags / hampers"),
    makeExportEntry("laundryPickupSpot", item.laundryPickupSpot, "Pickup spot"),
    makeExportEntry("laundryReturnSpot", item.laundryReturnSpot, "Return spot"),
    makeExportEntry("laundryTypes", item.laundryTypes, "Laundry types"),
    makeExportEntry("detergent", item.detergent, "Detergent"),
    makeExportEntry("dryPreference", item.dryPreference, "Dry preference"),
    makeExportEntry("laundryAddOns", item.laundryAddOns, "Add-ons"),
    makeExportEntry("reusableBagAck", item.reusableBagAck, "Reusable bag agreement"),
    makeExportEntry("laundryDryWeightLbs", item.laundryDryWeightLbs, "Final dry weight"),
    makeExportEntry("laundryRatePerLb", item.laundryRatePerLb, "Additional lb rate"),
  ].filter((entry): entry is AdminExportEntry => Boolean(entry));
  return { title: "Laundry details", entries };
}


const QUOTE_PROMPT_FIELD_KEYS = [
  "fullName",
  "name",
  "phone",
  "email",
  "createdAt",
  "submittedAt",
  "howFoundUs",
  "howFoundUsDetails",
  "campaignSource",
  "campaignMedium",
  "campaignName",
  "campaignContent",
  "campaignTerm",
  "campaignLandingPage",
  "campaignReferrer",
  "campaignCapturedAtIso",
  "incomingReferralProgram",
  "incomingReferralLandingPage",
  "service",
  "selectedService",
  "selectedServiceTitle",
  "packageType",
  "serviceType",
  "requestedService",
  "preferredDate",
  "requestedDate",
  "preferredWindow",
  "preferredTime",
  "alternateDate",
  "schedulingPreference",
  "urgency",
  "requestDetails",
  "notes",
  "specialInstructions",
  "address",
  "serviceAddress",
  "serviceAddressLine1",
  "addressLine1",
  "serviceAddressLine2",
  "addressLine2",
  "unit",
  "apt",
  "city",
  "serviceCity",
  "state",
  "serviceState",
  "zip",
  "serviceZip",
  "zipCode",
  "homeType",
  "pets",
  "petDetails",
  "parkingAccess",
  "supplyPreference",
  "parkingNotes",
  "parkingInstructions",
  "accessNotes",
  "accessInstructions",
  "entryInstructions",
  "gateCode",
  "pickupSpot",
  "dropoffSpot",
  "dropOffSpot",
  "returnSpot",
  "garageNotes",
  "garageAccessNotes",
  "remoteAccessNotes",
  "squareFootage",
  "bedrooms",
  "bathrooms",
  "bathroomCount",
  "roomsAreas",
  "roomsOrAreas",
  "homeAreas",
  "homePriorities",
  "priorities",
  "addOns",
  "addons",
  "ecoFriendly",
  "ecoFriendlyProducts",
  "nonToxicProducts",
  "petSafeProducts",
  "productPreferences",
  "pets",
  "allergies",
  "odorNotes",
  "mealPrepRequested",
  "mealPrepTaskSummary",
  "mealPrepTasks",
  "mealPrepNotes",
  "mealPrepAck",
  "wholeHomeVisitType",
  "wholeHomeRecurringCadence",
  "wholeHomeCondition",
  "wholeHomeAddOnSummary",
  "wholeHomeAddOns",
  "wholeHomeOtherAddOn",
  "areaResetRoomSummary",
  "areaResetRooms",
  "areaResetOtherRoom",
  "areaResetCleaningType",
  "areaResetRepeatSupport",
  "areaResetBathroomCount",
  "areaResetSize",
  "areaResetCondition",
  "areaResetAddOnSummary",
  "areaResetAddOns",
  "areaResetOtherAddOn",
  "areaResetHauling",
  "areaResetGoals",
  "areaResetGoalSummary",
  "areaResetNotes",
  "moveCleaningType",
  "occupancyStatus",
  "moveOutCondition",
  "moveOutFocusSummary",
  "moveOutFocus",
  "moveOutApplianceSummary",
  "moveOutAppliances", "moveOutNotes",
  "moveOutNotes",
  "errandType",
  "errandDistance",
  "errandStops",
  "errandStartArea",
  "errandMileageAck",
  "laundryBagEstimate",
  "laundryHamperEstimate",
  "laundryPickupSpot",
  "laundryReturnSpot",
  "laundryDropoffSpot",
  "laundryDropOffSpot",
  "laundryTypes",
  "detergent",
  "detergentSelection",
  "customerProvidedDetergent",
  "customerProvidedDetergentSelected",
  "dryPreference",
  "laundryAddOns",
  "foldingPreference",
  "sortingPreference",
  "comfortersBedding",
  "heavyItems",
  "hangDryItems",
  "delicates",
  "laundryAccessNotes",
  "parkingAccess",
  "movePrepPackage",
  "movePrepOptionSummary",
  "movePrepOptions",
  "movePrepNotes",
  "movePrepAck",
  "movePrepDisclaimer",
  "moveOutCleaningQuotedSeparately",
  "businessType",
  "commercialBusinessType",
  "propertyType",
  "turnoverTiming",
  "checkInTime",
  "checkOutTime",
  "smartLabelSetupInterest",
  "smartLabelEstimatedCount",
  "smartLabelSetupNotes",
  "supplyKit",
  "supplyKitSelection",
  "supplyKitNotes",
  "promoCode",
  "incomingReferralCode",
] as const;

const QUOTE_PROMPT_SECTION_KEYS: Record<string, string[]> = {
  "Customer / contact": [
    "fullName", "name", "phone", "email", "createdAt", "submittedAt", "howFoundUs", "howFoundUsDetails", "campaignSource", "campaignMedium", "campaignName", "campaignContent", "campaignTerm", "campaignLandingPage", "campaignReferrer", "incomingReferralProgram", "incomingReferralLandingPage",
  ],
  "Service / request": [
    "service", "selectedService", "selectedServiceTitle", "packageType", "serviceType", "requestedService", "preferredDate", "requestedDate", "preferredWindow", "preferredTime", "alternateDate", "schedulingPreference", "urgency", "requestDetails", "notes", "specialInstructions",
  ],
  "Address / access": [
    "serviceAddress", "address", "serviceAddressLine1", "addressLine1", "serviceAddressLine2", "addressLine2", "unit", "apt", "serviceCity", "city", "serviceState", "state", "serviceZip", "zip", "zipCode", "homeType", "parkingAccess", "supplyPreference", "parkingNotes", "parkingInstructions", "accessNotes", "accessInstructions", "entryInstructions", "gateCode", "pickupSpot", "dropoffSpot", "dropOffSpot", "returnSpot", "garageNotes", "garageAccessNotes", "remoteAccessNotes",
  ],
  "Home cleaning / parent reset fields": [
    "homeType", "pets", "petDetails", "supplyPreference", "squareFootage", "bedrooms", "bathrooms", "bathroomCount", "roomsAreas", "roomsOrAreas", "homeAreas", "homePriorities", "priorities", "addOns", "addons", "ecoFriendly", "ecoFriendlyProducts", "nonToxicProducts", "petSafeProducts", "productPreferences", "pets", "allergies", "odorNotes", "mealPrepRequested", "mealPrepTaskSummary", "mealPrepTasks", "mealPrepNotes", "mealPrepAck", "wholeHomeVisitType", "wholeHomeRecurringCadence", "wholeHomeCondition", "wholeHomeAddOnSummary", "wholeHomeAddOns", "wholeHomeOtherAddOn", "areaResetRoomSummary", "areaResetRooms", "areaResetOtherRoom", "areaResetCleaningType", "areaResetRepeatSupport", "areaResetBathroomCount", "areaResetSize", "areaResetCondition", "areaResetAddOnSummary", "areaResetAddOns", "areaResetOtherAddOn", "areaResetHauling", "areaResetGoals", "areaResetGoalSummary", "areaResetNotes", "moveCleaningType", "occupancyStatus", "moveOutCondition", "moveOutFocusSummary", "moveOutFocus", "moveOutApplianceSummary", "moveOutAppliances", "moveOutNotes",
  ],
  "Laundry Rescue fields": [
    "laundryBagEstimate", "laundryHamperEstimate", "laundryPickupSpot", "laundryReturnSpot", "laundryDropoffSpot", "laundryDropOffSpot", "pickupSpot", "returnSpot", "dropoffSpot", "dropOffSpot", "laundryTypes", "detergent", "detergentSelection", "customerProvidedDetergent", "customerProvidedDetergentSelected", "dryPreference", "laundryAddOns", "foldingPreference", "sortingPreference", "comfortersBedding", "heavyItems", "hangDryItems", "delicates", "laundryAccessNotes", "parkingAccess", "garageNotes", "garageAccessNotes", "remoteAccessNotes", "accessNotes", "accessInstructions", "specialInstructions",
  ],
  "Move / organizing / commercial fields": [
    "movePrepPackage", "movePrepOptionSummary", "movePrepOptions", "movePrepNotes", "movePrepAck", "movePrepDisclaimer", "moveOutCleaningQuotedSeparately", "businessType", "commercialBusinessType", "propertyType", "turnoverTiming", "checkInTime", "checkOutTime", "smartLabelSetupInterest", "smartLabelEstimatedCount", "smartLabelSetupNotes", "supplyKit", "supplyKitSelection", "supplyKitNotes",
  ],
};

const QUOTE_PROMPT_LABEL_OVERRIDES: Record<string, string> = {
  createdAt: "Submitted date/time",
  submittedAt: "Submitted date/time",
  campaignReferrer: "Campaign referrer",
  incomingReferralProgram: "Referral program",
  incomingReferralLandingPage: "Referral landing page",
  selectedService: "Selected service",
  requestedService: "Requested service",
  requestedDate: "Requested date",
  schedulingPreference: "Scheduling preference",
  serviceAddressLine1: "Address line 1",
  addressLine1: "Address line 1",
  serviceAddressLine2: "Address line 2",
  addressLine2: "Address line 2",
  serviceCity: "City",
  serviceState: "State",
  serviceZip: "ZIP",
  parkingAccess: "Parking/access notes",
  supplyPreference: "Supply/product preference",
  accessNotes: "Access notes",
  accessInstructions: "Access instructions",
  entryInstructions: "Entry/access instructions",
  pickupSpot: "Pickup spot",
  dropoffSpot: "Drop-off spot",
  dropOffSpot: "Drop-off spot",
  returnSpot: "Return/drop-off spot",
  garageNotes: "Garage notes",
  garageAccessNotes: "Garage/access notes",
  remoteAccessNotes: "Remote access notes",
  petDetails: "Pet details",
  addOns: "Add-ons",
  addons: "Add-ons",
  ecoFriendly: "Eco-friendly preference",
  ecoFriendlyProducts: "Eco-friendly products",
  nonToxicProducts: "Non-toxic products",
  petSafeProducts: "Pet-safe products",
  productPreferences: "Product preferences",
  odorNotes: "Odor notes",
  areaResetGoals: "Area focus",
  areaResetGoalSummary: "Area focus",
  areaResetNotes: "Area reset notes",
  moveOutNotes: "Move cleaning notes",
  errandType: "Errand type",
  errandDistance: "Errand distance",
  errandStops: "Errand stops / task list",
  errandStartArea: "Starting area / route",
  errandMileageAck: "Errand mileage acknowledgement",
  laundryHamperEstimate: "Estimated bags / hampers",
  laundryReturnSpot: "Return/drop-off spot",
  laundryDropoffSpot: "Return/drop-off spot",
  laundryDropOffSpot: "Return/drop-off spot",
  detergentSelection: "Detergent selection",
  customerProvidedDetergent: "Customer-provided detergent",
  customerProvidedDetergentSelected: "Customer-provided detergent selected",
  foldingPreference: "Folding preference",
  sortingPreference: "Sorting preference",
  comfortersBedding: "Comforters / bedding / heavy items",
  heavyItems: "Heavy items",
  hangDryItems: "Hang-dry items",
  delicates: "Delicates",
  laundryAccessNotes: "Laundry access notes",
  commercialBusinessType: "Business type",
  turnoverTiming: "Turnover timing",
  checkInTime: "Check-in time",
  checkOutTime: "Check-out time",
  supplyKit: "Supply kit",
  supplyKitSelection: "Supply kit selection",
  supplyKitNotes: "Supply kit notes",
};

function getQuotePromptLabel(key: string) {
  return QUOTE_PROMPT_LABEL_OVERRIDES[key] || DETAIL_FIELD_LABELS[key] || humanizeKey(key);
}

function isEmptyQuotePromptValue(value: unknown): boolean {
  if (value === null || value === undefined) return true;
  if (typeof value === "string") return value.trim() === "";
  if (Array.isArray(value)) return value.length === 0 || value.every((entry) => isEmptyQuotePromptValue(entry));
  if (typeof value === "object") {
    if ("toDate" in value && typeof value.toDate === "function") return false;
    return Object.values(value as Record<string, unknown>).every((entry) => isEmptyQuotePromptValue(entry));
  }
  return false;
}

function isLongEncodedValue(value: string) {
  const trimmed = value.trim();
  return trimmed.startsWith("data:") || trimmed.length > 2000;
}

function formatPromptScalar(key: string, value: unknown): string {
  if (value === null || value === undefined || value === "") return "";
  if (typeof value === "object" && value && "toDate" in value && typeof value.toDate === "function") return formatDate(value);
  if (typeof value === "boolean") return value ? "Yes" : "No";
  if (typeof value === "number") {
    if (isProbablyMoneyKey(key)) return formatExportMoneyValue(key, value);
    return String(value);
  }
  const text = String(value).trim();
  if (!text) return "";
  if (isLongEncodedValue(text)) {
    if (text.startsWith("data:image/")) return "[uploaded image data saved in admin dashboard]";
    if (text.startsWith("data:")) return "[uploaded file data saved in admin dashboard]";
    return `${text.slice(0, 500)}... [truncated]`;
  }
  return formatValue(key, value);
}

function formatObjectInline(value: Record<string, unknown>, parentKey = ""): string {
  const parts = Object.entries(value)
    .filter(([, entry]) => !isEmptyQuotePromptValue(entry))
    .map(([key, entry]) => {
      if (Array.isArray(entry)) return `${humanizeKey(key)}: ${formatPromptValue(key, entry)}`;
      if (entry && typeof entry === "object" && !("toDate" in entry && typeof entry.toDate === "function")) {
        return `${humanizeKey(key)}: ${formatObjectInline(entry as Record<string, unknown>, key)}`;
      }
      return `${humanizeKey(key)}: ${formatPromptScalar(parentKey ? `${parentKey}.${key}` : key, entry)}`;
    })
    .filter(Boolean);
  return parts.join("; ");
}

function formatPromptValue(key: string, value: unknown): string {
  if (isEmptyQuotePromptValue(value)) return "";
  if (isPhotoDataField(key)) return formatPhotoFieldSummary(value);
  if (Array.isArray(value)) {
    const simple = value.every((entry) => ["string", "number", "boolean"].includes(typeof entry));
    if (simple) return value.map((entry) => formatPromptScalar(key, entry)).filter(Boolean).join(", ");
    return value
      .map((entry, index) => {
        if (isEmptyQuotePromptValue(entry)) return "";
        if (entry && typeof entry === "object") return `${index + 1}. ${formatObjectInline(entry as Record<string, unknown>, key)}`;
        return `${index + 1}. ${formatPromptScalar(key, entry)}`;
      })
      .filter(Boolean)
      .join(" | ");
  }
  if (value && typeof value === "object" && !("toDate" in value && typeof value.toDate === "function")) {
    return formatObjectInline(value as Record<string, unknown>, key) || "Saved in admin dashboard";
  }
  return formatPromptScalar(key, value);
}

function formatPhotoFieldSummary(value: unknown) {
  if (Array.isArray(value)) {
    const count = value.length;
    if (!count) return "No photos uploaded";
    const details = value
      .map((entry, index) => {
        if (typeof entry === "string") {
          if (entry.startsWith("data:image/")) return `Photo ${index + 1}: image saved in admin dashboard`;
          return `Photo ${index + 1}: ${formatPromptScalar("photo", entry)}`;
        }
        if (entry && typeof entry === "object") {
          const photo = entry as Record<string, unknown>;
          const name = String(photo.name || photo.originalName || photo.filename || `Photo ${index + 1}`).trim();
          const size = photo.size ? `, ${formatPhotoSize(photo.size)}` : "";
          const url = String(photo.url || photo.downloadUrl || photo.publicUrl || photo.storageUrl || "").trim();
          const hasData = typeof photo.dataUrl === "string" && photo.dataUrl.startsWith("data:image/");
          return `${name}${size}${url ? `, link: ${url}` : hasData ? ", image saved in admin dashboard" : ""}`;
        }
        return "";
      })
      .filter(Boolean);
    return `${count} uploaded photo${count === 1 ? "" : "s"}${details.length ? ` (${details.join("; ")})` : ""}`;
  }
  return formatPromptValue("photo", value);
}

function getPromptLinesForKeys(item: AdminDoc, keys: readonly string[], seen?: Set<string>) {
  const lines: string[] = [];
  keys.forEach((key) => {
    if (seen?.has(key)) return;
    const value = item[key];
    if (isEmptyQuotePromptValue(value)) return;
    const formatted = formatPromptValue(key, value);
    if (!formatted || formatted === "—" || formatted === "Saved in admin dashboard") return;
    seen?.add(key);
    lines.push(`${getQuotePromptLabel(key)}: ${formatted}`);
  });
  return lines;
}

function getQuotePromptFieldLines(item: AdminDoc) {
  return getPromptLinesForKeys(item, QUOTE_PROMPT_FIELD_KEYS);
}

function getPhotoPromptLines(item: AdminDoc) {
  const photoKeys = ["photoUploads", "uploadedPhotos", "photos", "photoFiles", "photoUrls", "photoDataUrls", "imageDataUrls"];
  const lines = getPromptLinesForKeys(item, photoKeys);
  if (lines.length) return lines;
  const photos = getPhotoUploads(item);
  return [`Uploaded photos: ${photos.length ? `${photos.length} photo${photos.length === 1 ? "" : "s"} available in the dashboard` : "No photos uploaded / not shown"}`];
}

function rawFieldLabel(path: string) {
  return path;
}

function flattenRawSubmittedFields(value: unknown, path: string, lines: string[], depth = 0) {
  if (isEmptyQuotePromptValue(value)) return;
  if (depth > 5) {
    lines.push(`${rawFieldLabel(path)}: [nested data saved in admin dashboard]`);
    return;
  }
  if (Array.isArray(value)) {
    const simple = value.every((entry) => ["string", "number", "boolean"].includes(typeof entry));
    if (simple || isPhotoDataField(path)) {
      const formatted = formatPromptValue(path, value);
      if (formatted) lines.push(`${rawFieldLabel(path)}: ${formatted}`);
      return;
    }
    value.forEach((entry, index) => flattenRawSubmittedFields(entry, `${path}[${index + 1}]`, lines, depth + 1));
    return;
  }
  if (value && typeof value === "object" && !("toDate" in value && typeof value.toDate === "function")) {
    Object.entries(value as Record<string, unknown>)
      .sort(([a], [b]) => a.localeCompare(b))
      .forEach(([key, entry]) => flattenRawSubmittedFields(entry, path ? `${path}.${key}` : key, lines, depth + 1));
    return;
  }
  const formatted = formatPromptScalar(path, value);
  if (formatted) lines.push(`${rawFieldLabel(path)}: ${formatted}`);
}

function getRawSubmittedFieldLines(item: AdminDoc) {
  const lines: string[] = [];
  Object.entries(item)
    .sort(([a], [b]) => a.localeCompare(b))
    .forEach(([key, value]) => flattenRawSubmittedFields(value, key, lines));
  return lines;
}


function normalizeOriginalAnswerFieldKey(key: string) {
  return key.toLowerCase().replace(/[^a-z0-9]/g, "");
}

function originalAnswerValueToText(value: unknown): string {
  if (value === undefined || value === null || value === "") return "";
  if (typeof value === "string") return value.trim();
  if (typeof value === "number") return Number.isFinite(value) ? String(value) : "";
  if (typeof value === "boolean") return value ? "Yes" : "No";
  if (Array.isArray(value)) {
    return value
      .map((entry) => originalAnswerValueToText(entry))
      .filter(Boolean)
      .join(", ");
  }
  if (value && typeof value === "object" && "toDate" in value && typeof (value as { toDate?: unknown }).toDate === "function") return "";
  if (value && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .map(([key, entry]) => {
        const text = originalAnswerValueToText(entry);
        return text ? `${key}: ${text}` : "";
      })
      .filter(Boolean);
    return entries.join("; ");
  }
  return "";
}

function findOriginalAnswerValueInObject(value: unknown, wantedKeys: string[], depth = 0): string {
  if (!value || typeof value !== "object" || depth > 4) return "";
  if (Array.isArray(value)) {
    for (const entry of value) {
      const nested = findOriginalAnswerValueInObject(entry, wantedKeys, depth + 1);
      if (nested) return nested;
    }
    return "";
  }

  const record = value as Record<string, unknown>;
  const normalizedWanted = new Set(wantedKeys.map(normalizeOriginalAnswerFieldKey));

  for (const [key, entry] of Object.entries(record)) {
    if (normalizedWanted.has(normalizeOriginalAnswerFieldKey(key))) {
      const text = originalAnswerValueToText(entry);
      if (text) return text;
    }
  }

  const likelyContainers = [
    "rawSubmittedFields",
    "submittedFields",
    "rawFields",
    "formData",
    "formFields",
    "requestData",
    "requestFields",
    "answers",
    "fields",
    "payload",
  ];

  for (const containerKey of likelyContainers) {
    const nested = record[containerKey];
    if (!nested) continue;
    const text = findOriginalAnswerValueInObject(nested, wantedKeys, depth + 1);
    if (text) return text;
  }

  if (depth < 2) {
    for (const [key, entry] of Object.entries(record)) {
      if (["photo", "image", "upload", "file", "url", "stripe", "invoice", "checkout", "payment"].some((part) => key.toLowerCase().includes(part))) continue;
      const text = findOriginalAnswerValueInObject(entry, wantedKeys, depth + 1);
      if (text) return text;
    }
  }

  return "";
}

function getOriginalRequestAnswer(item: AdminDoc | null, keys: string[]) {
  if (!item) return "";
  return findOriginalAnswerValueInObject(item, keys);
}

function joinOriginalRequestAnswers(item: AdminDoc | null, keyGroups: string[][], separator = "\n") {
  const parts: string[] = [];
  const seen = new Set<string>();

  keyGroups.forEach((keys) => {
    const value = getOriginalRequestAnswer(item, keys);
    if (!value) return;
    const normalized = value.trim().toLowerCase();
    if (!normalized || normalized === "—" || seen.has(normalized)) return;
    seen.add(normalized);
    parts.push(value.trim());
  });

  return parts.join(separator);
}

function normalizeFollowUpCadence(value: string) {
  const text = value.trim();
  if (!text) return "One-time repeat";
  const normalized = text.toLowerCase().replace(/[^a-z0-9]+/g, "");
  if (["onetimefollowup", "onetimerepeat", "onetime", "oneoff"].includes(normalized)) return "One-time repeat";
  if (["biweekly", "everyotherweek", "every2weeks", "twiceamonth"].includes(normalized)) return "Biweekly";
  if (normalized.includes("weekly")) return "Weekly";
  if (normalized.includes("monthly")) return "Monthly";
  if (normalized.includes("asneeded") || normalized.includes("asrequest")) return "As needed";
  if (normalized.includes("recurring") || normalized.includes("maintenance")) return "Biweekly";
  return text;
}

function buildFollowUpIncludedRooms(item: AdminDoc | null) {
  const summary = getOriginalRequestAnswer(item, ["roomsAreas", "roomsOrAreas", "areaResetRoomSummary", "areaResetRooms", "movePrepOptionSummary", "homeDetails"]);
  if (summary) return summary;

  const parts: string[] = [];
  const homeType = getOriginalRequestAnswer(item, ["homeType", "propertyType"]);
  const squareFootage = getOriginalRequestAnswer(item, ["squareFootage", "sqft", "homeSize"]);
  const bedrooms = getOriginalRequestAnswer(item, ["bedrooms", "bedroomCount"]);
  const bathrooms = getOriginalRequestAnswer(item, ["bathrooms", "bathroomCount"]);
  const homeAreas = getOriginalRequestAnswer(item, ["homeAreas", "wholeHomeAreas", "selectedAreas"]);

  if (homeType) parts.push(homeType);
  if (squareFootage) parts.push(`${squareFootage} sq ft`);
  if (bedrooms) parts.push(bedrooms);
  if (bathrooms) parts.push(bathrooms);
  if (homeAreas) parts.push(homeAreas);

  return parts.join(", ");
}

function buildFollowUpFocusAreas(item: AdminDoc | null) {
  return joinOriginalRequestAnswers(item, [
    ["homePriorities", "priorities", "mainPriorities"],
    ["wholeHomeAddOnSummary", "wholeHomeAddOns", "addOns", "addons"],
    ["wholeHomeCondition", "condition", "homeCondition"],
    ["wholeHomeVisitType", "visitType", "cleaningType"],
    ["areaResetGoalSummary", "areaResetGoals", "focusAreas", "priorityAreas", "requestedAreas"],
    ["requestDetails", "notes", "specialInstructions"],
  ]);
}

function buildFollowUpPetNotes(item: AdminDoc | null) {
  return joinOriginalRequestAnswers(item, [
    ["pets", "petInfo", "animals"],
    ["petDetails", "petNotes", "petHair"],
  ], " — ");
}

function buildFollowUpSpecialInstructions(item: AdminDoc | null) {
  return joinOriginalRequestAnswers(item, [
    ["specialInstructions", "requestDetails", "additionalDetails", "anythingElse", "notes"],
    ["parkingAccess", "accessNotes", "entryInstructions", "gateCode"],
  ]);
}


function getQuotePromptServiceGuidance(item: AdminDoc) {
  const key = getServiceKey(item);
  if (key === "family-reset-3hr") return "Parent Reset Plan = flat 3-hour busy-parent room reset for organizing selected family spaces, light cleaning, child-safe disinfecting, and optional simple in-home meal prep support. It is not childcare and not a full-home cleaning.";
  if (key === "whole-home-reset") return "Whole Home Cleaning = entire home cleaning, first-time deep cleans, and weekly/bi-weekly/monthly full-home maintenance.";
  if (key === "specific-area-reset") return "Specific Area(s) Reset = selected rooms or focused areas only, with optional repeat area support. Not intended as full-home maintenance.";
  if (key === "move-out-cleaning") return "Move-In / Move-Out Cleaning = empty or mostly empty homes before moving in, after moving out, before listing/renting, or turnover-style cleaning.";
  if (key === "move-prep-home-reset") return "Move Prep & Home Reset = in-home move prep, sorting, open-first boxes, QR Smart Labels, supply kits, unpacking, and reset support. NestHelper does not transport household goods or operate as a moving company. Move-out cleaning is quoted separately.";
  if (key === "laundry-rescue") return "Laundry Rescue = pickup, wash, dry, fold, and return support for household laundry. The $59 minimum includes pickup/return and up to about 26.2 lbs; additional laundry is $2.25/lb.";
  if (key === "errand-helper") return "Errand Helper = simple local errands, approved pickups/drop-offs, and family support tasks.";
  if (key === "commercial-reset") return "Commercial Reset = small office, studio, church, salon, daycare common area, real estate, rental, or other non-family service request.";
  return "Use the submitted request details to choose the best NestHelper service fit.";
}

function getQuotePromptSections(item: AdminDoc) {
  const seen = new Set<string>();
  return Object.entries(QUOTE_PROMPT_SECTION_KEYS)
    .map(([title, keys]) => ({ title, lines: getPromptLinesForKeys(item, keys, seen) }))
    .filter((section) => section.lines.length);
}

function buildPromptSection(title: string, lines: string[]) {
  return [title, lines.length ? lines.join("\n") : "No details found."].join("\n");
}

function getLaundryRescuePromptProcess(item: AdminDoc) {
  if (getServiceKey(item) !== "laundry-rescue") return [];
  return [
    "Laundry Rescue reply/payment process:",
    "- Confirm pickup time first.",
    "- Return as soon as possible; if needed, state the latest return time.",
    "- $59 minimum includes pickup, wash, dry, fold, return, and up to about 26 lbs.",
    "- Anything over the included weight is $2.25/lb.",
    "- After the customer confirms pickup, send the secure payment link for the $59 minimum.",
    "- The payment link can allow optional auto-pay for the final balance if final dry weight is over the included amount.",
    "- If auto-pay is not selected, send the final payment link after final dry weight is confirmed.",
    "- If customer-provided detergent was selected, ask them to leave it with the laundry. If it is not there, use NestHelper eco-friendly standard detergent.",
    "- Acknowledge porch, garage, remote access, pickup, and return notes.",
    "",
  ];
}

function buildQuotePrompt(item: AdminDoc) {
  const serviceLabel = getServiceLook(item).label;
  const serviceKey = getServiceKey(item);
  const submittedAt = formatDate(item.createdAt);
  const sections = getQuotePromptSections(item);
  const photoLines = getPhotoPromptLines(item);
  const rawLines = getRawSubmittedFieldLines(item);

  return [
    "Create a NestHelper quote recommendation from this service request.",
    "",
    "NestHelper quote rules:",
    "- Do not auto-send anything. Draft for Leo/Gen to review.",
    "- Carefully review all fields, including raw submitted fields, before giving the quote recommendation.",
    "- Do not ignore access notes, customer-provided supplies, add-ons, photos, or special instructions.",
    "- If any field conflicts, flag the conflict and ask for clarification.",
    "- Identify the best service fit and whether the customer selected the right service.",
    "- Suggest an estimated time/helper plan and a fair quote or quote range.",
    "- Flag anything that needs clarification before quoting.",
    "- Include a short customer reply message that is warm, simple, and professional.",
    "- Do not promise availability, exact final price, or completion of unlimited scope.",
    "- Keep the customer-facing wording simple and avoid cleaning-industry jargon.",
    "",
    "Current service/pricing guidance:",
    "- Parent Reset Plan starts at $199 for a flat 3-hour parent reset.",
    "- Whole Home Cleaning, Specific Area(s) Reset, and Move-In / Move-Out Cleaning are quoted after review based on size, condition, scope, add-ons, and photos.",
    "- Errand Helper starts at $119.",
    "- Laundry Rescue intro launch pricing: $59 minimum includes pickup, wash, dry, fold, return, and up to about 26.2 lbs. Additional laundry is $2.25/lb.",
    "- Smart Label setup pricing: Starter setup up to 10 labels is $49, Standard setup up to 20 labels is $79, Full setup up to 30 labels is $109. Larger setups or detailed inventory can be quoted after review.",
    "",
    ...getLaundryRescuePromptProcess(item),
    "Selected service guidance:",
    getQuotePromptServiceGuidance(item),
    "",
    "Requested service summary:",
    `Service shown in dashboard: ${serviceLabel}`,
    `Submitted service key: ${serviceKey}`,
    `Submitted date/time: ${submittedAt}`,
    "",
    ...sections.flatMap((section) => [buildPromptSection(section.title, section.lines), ""]),
    buildPromptSection("Photos / uploads", photoLines),
    "",
    "Raw submitted fields / full request data:",
    rawLines.length ? rawLines.join("\n") : "No raw submitted fields were found.",
    "",
    "Please return:",
    "1. Best service fit",
    "2. Suggested quote/range and why",
    "3. Estimated time/helper count",
    "4. Add-ons or exclusions to mention",
    "5. Questions to clarify before final quote, if any",
    "6. Short message I can send the customer",
  ].join("\n");
}

async function copyPlainTextToClipboard(text: string) {
  if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
    await navigator.clipboard.writeText(text);
    return;
  }
  if (typeof document === "undefined") throw new Error("Clipboard is not available in this browser.");
  const textarea = document.createElement("textarea");
  textarea.value = text;
  textarea.setAttribute("readonly", "true");
  textarea.style.position = "fixed";
  textarea.style.left = "-9999px";
  textarea.style.top = "0";
  document.body.appendChild(textarea);
  textarea.focus();
  textarea.select();
  const copied = document.execCommand("copy");
  document.body.removeChild(textarea);
  if (!copied) throw new Error("Clipboard copy was blocked by the browser.");
}

function getPaymentBreakdown(item: AdminDoc) {
  const raw = item.familyPaymentBreakdown;
  if (raw && typeof raw === "object" && !Array.isArray(raw)) return raw as Record<string, any>;
  return {} as Record<string, any>;
}

function getPaymentLineItemsText(item: AdminDoc) {
  const breakdown = getPaymentBreakdown(item);
  const lineItems = Array.isArray(breakdown.lineItems) ? breakdown.lineItems : [];
  if (!lineItems.length) return "";
  return lineItems
    .map((line, index) => {
      const rawLabel = String(line?.label || line?.description || `Item ${index + 1}`).trim();
      const quantity = String(line?.quantity || "1").trim();
      const amount = toNumber(line?.amount);
      const label = rawLabel.replace(/\s+[—-]\s*\$\s*[0-9,.]+(?:\.[0-9]{1,2})?\s*$/, "").trim() || rawLabel;
      const note = String(line?.note || "").trim();
      return [`${label} — ${formatMoney(amount)}${quantity && quantity !== "1" ? ` x ${quantity}` : ""}`, note].filter(Boolean).join("\n  ");
    })
    .join("\n");
}

function getCleanPaymentSection(item: AdminDoc): AdminExportSection {
  const breakdown = getPaymentBreakdown(item);
  const refund = item.familyRefundTracking && typeof item.familyRefundTracking === "object" ? item.familyRefundTracking as Record<string, any> : {};
  const paymentStatus = item.laundryPaymentStatus || item.paymentStatus || item.familyPaymentStatus;
  const isLaundry = getServiceKey(item) === "laundry-rescue";
  const subtotal = isLaundry
    ? item.laundrySubtotal ?? item.laundryBaseAmount ?? breakdown.subtotal
    : breakdown.subtotal;
  const amountDueNow = breakdown.amountDueNow ?? item.familyInitialAmount;
  const explicitDiscountAmount = Math.max(0, toNumber(breakdown.discountCredit));
  const subtotalNumber = Math.max(0, toNumber(subtotal));
  const amountDueNowNumber = Math.max(0, toNumber(amountDueNow));
  const subtotalDifference = !isLaundry && subtotalNumber > amountDueNowNumber ? subtotalNumber - amountDueNowNumber : 0;
  const discountAmount = explicitDiscountAmount > 0 ? explicitDiscountAmount : subtotalDifference;
  const breakdownForDiscount = discountAmount > 0 && explicitDiscountAmount <= 0
    ? { ...breakdown, discountCredit: discountAmount }
    : breakdown;
  const appliedReferralCredit = Math.max(0, toNumber(breakdown.incomingReferralCreditAmount)) + Math.max(0, toNumber(breakdown.appliedCustomerCreditAmount));
  const effectiveRequestData = {
    ...item,
    service: breakdown.checkoutServiceId || item.service,
    selectedServiceTitle: breakdown.checkoutServiceLabel || breakdown.serviceLabel || item.selectedServiceTitle,
    packageType: breakdown.checkoutServiceLabel || item.packageType,
  };
  const discountKind = inferFamilyDiscountKind({
    breakdown: breakdownForDiscount,
    requestData: effectiveRequestData,
    requiredReferralCreditAmount: appliedReferralCredit,
  });
  const discountLabel = String(breakdown.discountLabel || getFamilyDiscountLabel(discountKind)).trim();
  const refundStatus = String(refund.refundStatus || "").trim();
  const showRefundStatus = Boolean(refundStatus && !["no refund due", "none", "no refund"].includes(refundStatus.toLowerCase()));

  const entries: Array<AdminExportEntry | null> = [
    makeExportEntry("paymentStatus", paymentStatus, "Payment status"),
    makeExportEntry("familyPaymentPlan", item.familyPaymentPlan || breakdown.paymentPlan, "Payment plan"),
    makeExportEntry(
      isLaundry ? "laundrySubtotal" : "serviceSubtotal",
      subtotal,
      isLaundry ? "Laundry subtotal" : discountAmount > 0 ? "Service subtotal before adjustment" : "Service subtotal"
    ),
    discountAmount > 0 ? { key: "discountAdjustment", label: discountLabel, value: `-${formatMoney(discountAmount)}` } : null,
    makeExportEntry("amountDueNow", amountDueNow, recordLooksPaid(item) ? "Amount paid" : "Amount requested"),
    isLaundry ? makeExportEntry("laundryDepositCredit", item.laundryDepositCredit, "Minimum already paid") : null,
    isLaundry ? makeExportEntry("laundryBalanceDue", item.laundryBalanceDue, "Final balance due") : null,
    isLaundry ? makeExportEntry("laundryFinalPaymentOptions", item.laundryFinalPaymentOptions, "Final payment option") : null,
    showRefundStatus ? makeExportEntry("refundStatus", refundStatus, "Refund status") : null,
    toNumber(refund.refundAmount) > 0 ? makeExportEntry("refundAmount", refund.refundAmount, "Refund amount") : null,
  ];
  const lineItemsText = getPaymentLineItemsText(item);
  if (lineItemsText) entries.push({ key: "paymentItems", label: "Payment items", value: lineItemsText });
  const note = item.familyCustomerPaymentNote || breakdown.customerNote;
  if (note) entries.push(makeExportEntry("paymentNote", note, "Payment note"));
  return { title: "Payment summary", entries: entries.filter((entry): entry is AdminExportEntry => Boolean(entry)) };
}

function getCleanAdminNotesSection(item: AdminDoc): AdminExportSection {
  const entries = [
    makeExportEntry("applicationStatus", item.applicationStatus, "Application status"),
    makeExportEntry("bestFitServices", item.bestFitServices, "Best-fit services"),
    makeExportEntry("reliabilityRating", item.reliabilityRating, "Reliability / fit"),
    makeExportEntry("strengths", item.strengths, "Strengths"),
    makeExportEntry("concerns", item.concerns, "Concerns"),
    makeExportEntry("adminNotes", item.adminNotes, "Admin notes"),
    makeExportEntry("approvedBio", item.approvedBio, "Approved bio draft"),
  ].filter((entry): entry is AdminExportEntry => Boolean(entry));
  return { title: "Admin notes", entries };
}

function getAdditionalCleanEntries(collectionName: string, item: AdminDoc, usedKeys: Set<string>): AdminExportEntry[] {
  const cleanKeyList = collectionName === "helperApplications"
    ? HELPER_APPLICATION_CLEAN_KEYS
    : collectionName === "partnerApplications"
      ? PARTNER_APPLICATION_CLEAN_KEYS
      : collectionName === "contactMessages"
        ? CONTACT_MESSAGE_CLEAN_KEYS
        : SERVICE_REQUEST_CLEAN_KEYS;
  const allowed = new Set(cleanKeyList);
  return Object.entries(item)
    .filter(([key]) => !usedKeys.has(key) && allowed.has(key))
    .map(([key, value]) => makeExportEntry(key, value))
    .filter((entry): entry is AdminExportEntry => Boolean(entry));
}

function getAdminRecordExportSections(collectionName: string, item: AdminDoc): AdminExportSection[] {
  const sections = [
    getCleanPrimarySection(collectionName, item),
    getCleanContactSection(collectionName, item),
    getCleanRequestedServiceSection(collectionName, item),
  ];

  if (collectionName === "serviceRequests") sections.push(getCleanHomeAccessSection(item));
  if (collectionName === "serviceRequests" && getServiceKey(item) === "laundry-rescue") sections.push(getCleanLaundrySection(item));
  if (collectionName === "serviceRequests") sections.push(getCleanPaymentSection(item));
  if (collectionName === "helperApplications" || collectionName === "partnerApplications") sections.push(getCleanAdminNotesSection(item));

  const usedKeys = new Set(sections.flatMap((section) => section.entries.map((entry) => entry.key)));
  if (collectionName === "serviceRequests") {
    [
      "service", "selectedServiceTitle", "packageType",
      "address", "serviceAddress", "serviceAddressLine1", "serviceAddressLine2", "address2",
      "city", "serviceCity", "state", "serviceState", "zip", "serviceZip", "zipCode",
      "roomsOrAreas", "roomsAreas", "areaResetRoomSummary", "areaResetRooms", "areaResetArea", "areaResetOtherRoom", "areaResetOtherArea",
      "areaResetGoalSummary", "areaResetGoals", "areaResetAddOnSummary", "areaResetAddOns",
      "wholeHomeAddOnSummary", "wholeHomeAddOns", "movePrepOptionSummary", "movePrepOptions",
      "mealPrepTaskSummary", "mealPrepTasks",
      "homeType", "pets", "petDetails", "parkingAccess", "supplyPreference",
    ].forEach((key) => usedKeys.add(key));
    if (smartLabelHelpWasDeclined(item)) {
      usedKeys.add("smartLabelEstimatedCount");
      usedKeys.add("smartLabelSetupNotes");
    }
  }
  const additionalEntries = getAdditionalCleanEntries(collectionName, item, usedKeys);
  if (additionalEntries.length) sections.push({ title: "Additional submitted details", entries: additionalEntries });

  const photos = getPhotoUploads(item);
  const photoEntries = photos.map((photo, index) => ({
    key: `photo-${index + 1}`,
    label: `Photo ${index + 1}`,
    value: [photo.name || "Uploaded photo", photo.type || "image", formatPhotoSize(photo.size)].filter(Boolean).join(" · "),
  }));

  const documents = getApplicationDocuments(item);
  const documentEntries = documents.map((document, index) => ({
    key: document.storagePath || document.id || `document-${index + 1}`,
    label: document.label || `Document ${index + 1}`,
    value: [document.originalName || `Document ${index + 1}`, document.contentType || "file", formatFileSize(document.size)].filter(Boolean).join(" · "),
  }));

  sections.push({ title: "Uploaded photos", entries: photoEntries });
  sections.push({ title: "Uploaded application documents", entries: documentEntries });

  return sections.filter((section) => section.entries.length);
}

function getAdminRecordExportFilename(collectionName: string, item: AdminDoc, extension: string) {
  const label = safeFilePart(getCollectionDisplayLabel(collectionName));
  const name = safeFilePart(getRecordDisplayName(item));
  const createdDate = getDateObject(item.createdAt)?.toISOString().slice(0, 10) || new Date().toISOString().slice(0, 10);
  return `nesthelper-${label}-${name}-${createdDate}.${extension}`;
}

function getAdminRecordPlainText(collectionName: string, item: AdminDoc) {
  const title = `${getCollectionDisplayLabel(collectionName)} — ${getRecordDisplayName(item)}`;
  const lines = [title, `Exported: ${new Date().toLocaleString()}`, ""];
  getAdminRecordExportSections(collectionName, item).forEach((section) => {
    lines.push(section.title.toUpperCase());
    section.entries.forEach((entry) => {
      lines.push(`${entry.label}: ${entry.value}`);
    });
    lines.push("");
  });
  return lines.join("\n");
}

function getAdminRecordPrintableHtml(collectionName: string, item: AdminDoc) {
  const title = `${getCollectionDisplayLabel(collectionName)} — ${getRecordDisplayName(item)}`;
  const sections = getAdminRecordExportSections(collectionName, item);
  const isServiceRequest = collectionName === "serviceRequests";
  const headerEyebrow = isServiceRequest ? "NestHelper job sheet" : "NestHelper clean admin export";
  const requestedDate = isServiceRequest && item.preferredDate ? formatValue("preferredDate", item.preferredDate) : "";
  const approvedService = isServiceRequest ? getApprovedServiceLabel(item) || getOriginalRequestedServiceLabel(item) : "";
  const headerMetaParts = [
    `Submitted: ${formatDate(item.createdAt)}`,
    isServiceRequest && requestedDate ? `Requested date: ${requestedDate}` : "",
    isServiceRequest && approvedService ? `Service: ${approvedService}` : "",
    `Status: ${formatValue("status", item.status)}`,
    `Printed: ${new Date().toLocaleString()}`,
  ].filter(Boolean);
  const sectionsHtml = sections.map((section) => `
    <section>
      <h2>${escapeHtml(section.title)}</h2>
      <dl>
        ${section.entries.map((entry) => `
          <div class="row">
            <dt>${escapeHtml(entry.label)}</dt>
            <dd>${escapeHtml(entry.value).replace(/\n/g, "<br />")}</dd>
          </div>
        `).join("")}
      </dl>
    </section>
  `).join("");

  return `<!doctype html>
<html>
<head>
  <meta charset="utf-8" />
  <title>${escapeHtml(title)}</title>
  <style>
    * { box-sizing: border-box; }
    body { margin: 0; padding: 32px; color: #1f2937; font-family: Arial, sans-serif; line-height: 1.45; }
    .header { border-bottom: 3px solid #075c58; margin-bottom: 22px; padding-bottom: 16px; }
    .eyebrow { color: #b98a2f; font-size: 12px; font-weight: 800; letter-spacing: .16em; text-transform: uppercase; }
    h1 { color: #075c58; font-size: 28px; margin: 6px 0; }
    .meta { color: #64748b; font-size: 13px; font-weight: 700; }
    section { break-inside: avoid; margin-top: 22px; }
    h2 { color: #075c58; font-size: 16px; margin: 0 0 10px; text-transform: uppercase; letter-spacing: .08em; }
    dl { border: 1px solid #eadfc8; border-radius: 14px; overflow: hidden; margin: 0; }
    .row { display: grid; grid-template-columns: 180px 1fr; border-top: 1px solid #eadfc8; }
    .row:first-child { border-top: 0; }
    dt { background: #fbf6ea; color: #475569; font-size: 12px; font-weight: 800; padding: 10px 12px; text-transform: uppercase; letter-spacing: .06em; }
    dd { margin: 0; padding: 10px 12px; white-space: pre-wrap; word-break: break-word; }
    .note { margin-top: 24px; color: #64748b; font-size: 12px; }
    @page { margin: 0.45in; }
    @media print { body { padding: 0; font-size: 11pt; } .header { margin-bottom: 14px; padding-bottom: 10px; } section { margin-top: 14px; } h1 { font-size: 22px; } h2 { font-size: 13px; } dt { padding: 7px 9px; } dd { padding: 7px 9px; } .note { margin-top: 14px; } .no-print { display: none; } }
    @media (max-width: 720px) { body { padding: 18px; } .row { grid-template-columns: 1fr; } }
  </style>
</head>
<body>
  <div class="header">
    <div class="eyebrow">${escapeHtml(headerEyebrow)}</div>
    <h1>${escapeHtml(title)}</h1>
    <div class="meta">${headerMetaParts.map((part) => escapeHtml(part)).join(" · ")}</div>
  </div>
  ${sectionsHtml}
  <p class="note">${isServiceRequest ? "Job-day print sheet. Review any schedule, access, pet, priority, or scope changes with the customer before starting. " : "Clean admin export. "}Internal IDs, Stripe/payment links, tax codes, backend tracking fields, and raw JSON are intentionally hidden. Uploaded photos/documents are listed by metadata; open private files from the admin dashboard when needed.</p>
</body>
</html>`;
}

function downloadTextFile(filename: string, contents: string, mimeType = "text/plain;charset=utf-8") {
  const blob = new Blob([contents], { type: mimeType });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  link.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 2000);
}

function printAdminRecord(collectionName: string, item: AdminDoc) {
  const printWindow = window.open("", "_blank", "width=900,height=900");
  if (!printWindow) {
    window.alert("Your browser blocked the print window. Allow pop-ups for this admin page, then try again.");
    return;
  }
  printWindow.document.open();
  printWindow.document.write(getAdminRecordPrintableHtml(collectionName, item));
  printWindow.document.close();
  printWindow.focus();
  window.setTimeout(() => printWindow.print(), 300);
}

function getAdminRecordsPrintableHtml(collectionName: string, title: string, records: AdminDoc[]) {
  const sectionsHtml = records.map((record, recordIndex) => {
    const recordTitle = `${getCollectionDisplayLabel(collectionName)} — ${getRecordDisplayName(record)}`;
    const recordSections = getAdminRecordExportSections(collectionName, record).map((section) => `
      <section>
        <h2>${escapeHtml(section.title)}</h2>
        <dl>
          ${section.entries.map((entry) => `
            <div class="row">
              <dt>${escapeHtml(entry.label)}</dt>
              <dd>${escapeHtml(entry.value).replace(/\n/g, "<br />")}</dd>
            </div>
          `).join("")}
        </dl>
      </section>
    `).join("");

    return `
      <article class="record">
        <div class="record-header">
          <div class="eyebrow">NestHelper clean admin export</div>
          <h1>${escapeHtml(recordTitle)}</h1>
          <div class="meta">Submitted: ${escapeHtml(formatDate(record.createdAt))} · Status: ${escapeHtml(formatValue("status", record.status))} · Exported: ${escapeHtml(new Date().toLocaleString())}</div>
        </div>
        ${recordSections}
      </article>
      ${recordIndex < records.length - 1 ? '<div class="page-break"></div>' : ''}
    `;
  }).join("");

  return `<!doctype html>
<html>
<head>
  <meta charset="utf-8" />
  <title>${escapeHtml(title)}</title>
  <style>
    * { box-sizing: border-box; }
    body { margin: 0; padding: 32px; color: #1f2937; font-family: Arial, sans-serif; line-height: 1.45; }
    .record { margin-bottom: 36px; }
    .record-header { border-bottom: 3px solid #075c58; margin-bottom: 22px; padding-bottom: 16px; }
    .eyebrow { color: #b98a2f; font-size: 12px; font-weight: 800; letter-spacing: .16em; text-transform: uppercase; }
    h1 { color: #075c58; font-size: 26px; margin: 6px 0; }
    .meta { color: #64748b; font-size: 13px; font-weight: 700; }
    section { break-inside: avoid; margin-top: 22px; }
    h2 { color: #075c58; font-size: 16px; margin: 0 0 10px; text-transform: uppercase; letter-spacing: .08em; }
    dl { border: 1px solid #eadfc8; border-radius: 14px; overflow: hidden; margin: 0; }
    .row { display: grid; grid-template-columns: 190px 1fr; border-top: 1px solid #eadfc8; }
    .row:first-child { border-top: 0; }
    dt { background: #fbf6ea; color: #475569; font-size: 12px; font-weight: 800; padding: 10px 12px; text-transform: uppercase; letter-spacing: .06em; }
    dd { margin: 0; padding: 10px 12px; white-space: pre-wrap; word-break: break-word; }
    .page-break { break-after: page; page-break-after: always; }
    .note { margin-top: 24px; color: #64748b; font-size: 12px; }
    @media print { body { padding: 18px; } }
    @media (max-width: 720px) { body { padding: 18px; } .row { grid-template-columns: 1fr; } }
  </style>
</head>
<body>
  ${sectionsHtml || `<p>No records selected.</p>`}
  <p class="note">Clean admin export. Internal IDs, Stripe/payment links, tax codes, backend tracking fields, and raw JSON are intentionally hidden. Uploaded photos/documents are listed by metadata; open private files from the admin dashboard when needed.</p>
</body>
</html>`;
}

function printAdminRecords(collectionName: string, title: string, records: AdminDoc[]) {
  if (!records.length) return;
  const printWindow = window.open("", "_blank", "width=900,height=900");
  if (!printWindow) {
    window.alert("Your browser blocked the print window. Allow pop-ups for this admin page, then try again.");
    return;
  }
  printWindow.document.open();
  printWindow.document.write(getAdminRecordsPrintableHtml(collectionName, title, records));
  printWindow.document.close();
  printWindow.focus();
  window.setTimeout(() => printWindow.print(), 300);
}

function downloadAdminRecord(collectionName: string, item: AdminDoc) {
  downloadTextFile(
    getAdminRecordExportFilename(collectionName, item, "txt"),
    getAdminRecordPlainText(collectionName, item)
  );
}

function csvEscape(value: string) {
  return `"${value.replace(/"/g, '""')}"`;
}

function getFilteredCsvFilename(title: string) {
  return `nesthelper-${safeFilePart(title)}-${new Date().toISOString().slice(0, 10)}.csv`;
}

function getFlattenedCleanExportEntries(collectionName: string, record: AdminDoc) {
  return getAdminRecordExportSections(collectionName, record).flatMap((section) =>
    section.entries.map((entry) => ({
      key: `${section.title} — ${entry.label}`,
      value: entry.value,
    }))
  );
}

function getAdminCsvExport(collectionName: string, records: AdminDoc[]) {
  const flattenedRecords = records.map((record) => getFlattenedCleanExportEntries(collectionName, record));
  const keys = Array.from(new Set(flattenedRecords.flatMap((entries) => entries.map((entry) => entry.key))));
  const header = keys.map((key) => csvEscape(key)).join(",");
  const rows = flattenedRecords.map((entries) => {
    const lookup = new Map(entries.map((entry) => [entry.key, entry.value]));
    return keys.map((key) => csvEscape(lookup.get(key) || "")).join(",");
  });
  return [header, ...rows].join("\n");
}


function csvFromRows(headers: string[], rows: string[][]) {
  return [headers.map((header) => csvEscape(header)).join(","), ...rows.map((row) => headers.map((_, index) => csvEscape(row[index] || "")).join(","))].join("\n");
}

function getBookkeepingExportFilename(title: string, reportName: string) {
  return `nesthelper-${safeFilePart(title)}-${safeFilePart(reportName)}-${new Date().toISOString().slice(0, 10)}.csv`;
}

function getCleanServiceLabel(item: AdminDoc) {
  const key = getServiceKey(item);
  if (key && SERVICE_LOOKS[key]) return SERVICE_LOOKS[key].label;
  return String(item.selectedServiceTitle || item.packageType || item.service || getServiceLook(item).label || "Service");
}

function getCleanCity(item: AdminDoc) {
  return String(getFirstPresentValue(item, ["serviceCity", "city"]) || "").trim();
}

function getCleanState(item: AdminDoc) {
  return String(getFirstPresentValue(item, ["serviceState", "state"]) || "").trim();
}

function getCleanZip(item: AdminDoc) {
  return String(getFirstPresentValue(item, ["serviceZip", "zip", "zipCode"]) || "").trim();
}

function getBookkeepingValue(item: AdminDoc, keys: string[]) {
  for (const key of keys) {
    const value = item[key];
    if (value !== undefined && value !== null && value !== "") return value;
  }
  return undefined;
}

function getDollarsFromAny(value: unknown) {
  const next = toNumber(value);
  return Number.isFinite(next) ? next : 0;
}

function getDollarsFromCents(value: unknown) {
  const next = toNumber(value);
  return next > 0 ? next / 100 : 0;
}

function getBookkeepingDollarAmount(item: AdminDoc, dollarKeys: string[], centKeys: string[] = []) {
  const direct = getBookkeepingValue(item, dollarKeys);
  const directAmount = getDollarsFromAny(direct);
  if (directAmount) return directAmount;
  const cents = getBookkeepingValue(item, centKeys);
  return getDollarsFromCents(cents);
}

function getBookkeepingBreakdownAmount(item: AdminDoc, key: string) {
  const breakdown = getPaymentBreakdown(item);
  return getDollarsFromAny(breakdown[key]);
}

function getGrossCustomerCharge(item: AdminDoc) {
  return getBookkeepingDollarAmount(
    item,
    ["amountTotal", "totalPaid", "totalAmount", "familyInitialAmount", "customInitialAmount", "commercialInitialAmount", "amountDueNow"],
    ["amountTotalCents", "totalPaidCents", "totalAmountCents", "familyInitialAmountCents", "customInitialAmountCents", "commercialInitialAmountCents"]
  ) || getBookkeepingBreakdownAmount(item, "amountDueNow") || getBookkeepingBreakdownAmount(item, "subtotal");
}

function getSubtotalBeforeTax(item: AdminDoc) {
  return getBookkeepingDollarAmount(
    item,
    ["amountSubtotal", "subtotal", "familyInitialSubtotal", "laundrySubtotal", "laundryBaseAmount", "customInitialAmount", "commercialInitialAmount"],
    ["amountSubtotalCents", "subtotalCents", "familyInitialSubtotalCents", "laundrySubtotalCents", "laundryBaseAmountCents"]
  ) || getBookkeepingBreakdownAmount(item, "subtotal") || getGrossCustomerCharge(item);
}

function getSalesTaxCollected(item: AdminDoc) {
  return getBookkeepingDollarAmount(
    item,
    ["amountTax", "salesTax", "taxCollected", "taxAmount", "stripeTaxAmount"],
    ["amountTaxCents", "salesTaxCents", "taxCollectedCents", "taxAmountCents", "stripeTaxAmountCents"]
  );
}

function getDiscountOrCreditAmount(item: AdminDoc) {
  const breakdown = getPaymentBreakdown(item);
  return getBookkeepingDollarAmount(
    item,
    ["discountCredit", "appliedCustomerCreditAmount", "laundryDepositCredit", "incomingReferralCreditAmount", "totalSuggestedCreditAmount"],
    ["discountCreditCents", "appliedCustomerCreditAmountCents", "laundryDepositCreditCents", "incomingReferralCreditAmountCents", "totalSuggestedCreditAmountCents"]
  ) || getDollarsFromAny(breakdown.discountCredit) || getDollarsFromAny(breakdown.appliedCustomerCreditAmount) || getDollarsFromAny(breakdown.incomingReferralCreditAmount);
}

function getRefundAmount(item: AdminDoc) {
  const refund = item.familyRefundTracking && typeof item.familyRefundTracking === "object" ? item.familyRefundTracking as Record<string, any> : {};
  return getBookkeepingDollarAmount(item, ["refundAmount", "refundedAmount"], ["refundAmountCents", "refundedAmountCents"]) || getDollarsFromAny(refund.refundAmount);
}

function getNetCustomerCharge(item: AdminDoc) {
  const gross = getGrossCustomerCharge(item);
  const refund = getRefundAmount(item);
  return Math.max(0, gross - refund);
}

function getPaymentShortReference(item: AdminDoc) {
  const candidates = [item.paymentIntentId, item.invoiceId, item.checkoutSessionId, item.laundryDepositCheckoutSessionId, item.familyInvoiceId]
    .map((value) => String(value || "").trim())
    .filter(Boolean);
  if (!candidates.length) return "";
  const value = candidates[0];
  return value.length > 12 ? `${value.slice(0, 8)}…${value.slice(-4)}` : value;
}

function getPaymentStatusForBookkeeping(item: AdminDoc) {
  return String(item.laundryPaymentStatus || item.paymentStatus || item.familyPaymentStatus || item.status || "").trim();
}

function isPaidForBookkeeping(item: AdminDoc) {
  const text = getPaymentStatusForBookkeeping(item).toLowerCase();
  return statusTextLooksPaid(text) || text.includes("completed") || Boolean(item.paidAt || item.paymentReceivedAt || item.laundryFinalBalancePaidAt);
}

function getPaidDateForBookkeeping(item: AdminDoc) {
  return formatDate(getBookkeepingValue(item, ["paidAt", "paymentReceivedAt", "laundryFinalBalancePaidAt", "laundryFinalBalanceCreatedAt", "checkoutPaidAt", "updatedAt", "createdAt"]));
}

function getTaxableLabel(item: AdminDoc) {
  const serviceKey = getServiceKey(item);
  if (serviceKey === "laundry-rescue" || serviceKey === "commercial-reset" || serviceKey === "move-out-cleaning" || serviceKey === "specific-area-reset") return "Taxable / verify in Stripe + WA DOR";
  if (getSalesTaxCollected(item) > 0) return "Tax collected";
  return "Likely non-taxable / verify";
}

function getBoCategoryNote(item: AdminDoc) {
  const serviceKey = getServiceKey(item);
  if (serviceKey === "commercial-reset") return "Commercial cleaning / verify WA B&O classification";
  if (serviceKey === "laundry-rescue") return "Laundry service / verify WA B&O classification";
  if (serviceKey === "move-out-cleaning") return "Residential cleaning / verify WA B&O classification";
  if (serviceKey === "specific-area-reset") return "Residential organizing/cleaning / verify WA B&O classification";
  return "Household/family service / verify WA B&O classification";
}

function getRevenueSummaryCsv(records: AdminDoc[]) {
  const paidRecords = records.filter(isPaidForBookkeeping);
  const headers = [
    "Date paid",
    "Customer name",
    "Service type",
    "Customer city",
    "Customer state",
    "Customer ZIP",
    "Invoice/payment title",
    "Subtotal before tax",
    "Sales tax collected",
    "Discount/credit",
    "Refund amount",
    "Net customer charge",
    "Payment status",
    "Payment reference",
  ];
  const rows = paidRecords.map((item) => {
    const breakdown = getPaymentBreakdown(item);
    return [
      getPaidDateForBookkeeping(item),
      getRecordDisplayName(item),
      getCleanServiceLabel(item),
      getCleanCity(item),
      getCleanState(item),
      getCleanZip(item),
      String(item.familyPaymentTitle || item.quoteTitle || breakdown.quoteTitle || breakdown.paymentPlan || getCleanServiceLabel(item)),
      formatMoney(getSubtotalBeforeTax(item)),
      formatMoney(getSalesTaxCollected(item)),
      formatMoney(getDiscountOrCreditAmount(item)),
      formatMoney(getRefundAmount(item)),
      formatMoney(getNetCustomerCharge(item)),
      getPaymentStatusForBookkeeping(item),
      getPaymentShortReference(item),
    ];
  });
  return csvFromRows(headers, rows);
}

function getWashingtonTaxSummaryCsv(records: AdminDoc[]) {
  const paidRecords = records.filter(isPaidForBookkeeping);
  const headers = [
    "Payment date",
    "Service category",
    "Taxable / non-taxable note",
    "Gross amount",
    "Sales tax collected",
    "Customer city",
    "Customer ZIP",
    "Refunds",
    "Net after refunds",
    "B&O category note",
  ];
  const rows = paidRecords.map((item) => [
    getPaidDateForBookkeeping(item),
    getCleanServiceLabel(item),
    getTaxableLabel(item),
    formatMoney(getGrossCustomerCharge(item)),
    formatMoney(getSalesTaxCollected(item)),
    getCleanCity(item),
    getCleanZip(item),
    formatMoney(getRefundAmount(item)),
    formatMoney(getNetCustomerCharge(item)),
    getBoCategoryNote(item),
  ]);
  return csvFromRows(headers, rows);
}

function getRefundCreditsCsv(records: AdminDoc[]) {
  const refundRecords = records.filter((item) => getRefundAmount(item) > 0 || String(item.familyRefundTracking?.refundStatus || item.refundStatus || "").trim());
  const headers = [
    "Date",
    "Customer",
    "Service",
    "Original amount",
    "Refund amount",
    "Reason",
    "Customer notified",
    "Final net amount",
    "Refund status",
  ];
  const rows = refundRecords.map((item) => {
    const refund = item.familyRefundTracking && typeof item.familyRefundTracking === "object" ? item.familyRefundTracking as Record<string, any> : {};
    return [
      formatDate(getBookkeepingValue(item, ["refundCreatedAt", "updatedAt", "createdAt"])),
      getRecordDisplayName(item),
      getCleanServiceLabel(item),
      formatMoney(getGrossCustomerCharge(item)),
      formatMoney(getRefundAmount(item)),
      String(refund.refundReason || item.refundReason || ""),
      typeof refund.customerNotified === "boolean" ? (refund.customerNotified ? "Yes" : "No") : formatValue("customerNotified", item.customerNotified),
      formatMoney(getNetCustomerCharge(item)),
      String(refund.refundStatus || item.refundStatus || ""),
    ];
  });
  return csvFromRows(headers, rows);
}

function getLaundryPaymentsCsv(records: AdminDoc[]) {
  const laundryRecords = records.filter((item) => getServiceKey(item) === "laundry-rescue");
  const headers = [
    "Customer",
    "Pickup date",
    "Minimum paid",
    "Final dry weight lbs",
    "Additional lb rate",
    "Add-ons amount",
    "Laundry subtotal",
    "Final balance",
    "Total paid / net charge",
    "Refund/credit",
    "Payment status",
  ];
  const rows = laundryRecords.map((item) => [
    getRecordDisplayName(item),
    String(item.preferredDate || item.pickupDate || ""),
    formatMoney(getBookkeepingDollarAmount(item, ["laundryDepositCredit", "laundryDepositExpectedAmount", "familyInitialAmount"], ["laundryDepositCreditCents", "laundryDepositExpectedAmountCents", "familyInitialAmountCents"])),
    String(item.laundryDryWeightLbs || ""),
    item.laundryRatePerLb ? `${formatMoney(toNumber(item.laundryRatePerLb))}/additional lb` : "",
    formatMoney(getBookkeepingDollarAmount(item, ["laundryAddOnsAmount"], ["laundryAddOnsAmountCents"])),
    formatMoney(getBookkeepingDollarAmount(item, ["laundrySubtotal", "laundryBaseAmount"], ["laundrySubtotalCents", "laundryBaseAmountCents"])),
    formatMoney(getBookkeepingDollarAmount(item, ["laundryBalanceDue"], ["laundryBalanceDueCents"])),
    formatMoney(getNetCustomerCharge(item)),
    formatMoney(getDiscountOrCreditAmount(item) + getRefundAmount(item)),
    getPaymentStatusForBookkeeping(item),
  ]);
  return csvFromRows(headers, rows);
}

function getOnboardingCsv(collectionName: string, records: AdminDoc[]) {
  const headers = [
    "Applicant / business",
    "Applicant type",
    "Email",
    "Phone",
    "City",
    "State",
    "ZIP",
    "Services offered",
    "Application status",
    "Onboarding completed",
    "Approved date",
    "Insurance reviewed",
    "Business license reviewed",
    "W-9 requested",
    "W-9 received",
    "1099 eligible",
    "Docs uploaded",
    "Internal notes",
  ];
  const rows = records.map((item) => {
    const checklist = item.onboardingChecklist && typeof item.onboardingChecklist === "object" ? item.onboardingChecklist as OnboardingChecklist : {};
    const completed = APPLICATION_CHECKLIST_ITEMS.filter((entry) => checklist[entry.key]).length;
    return [
      getRecordDisplayName(item),
      collectionName === "partnerApplications" ? "Business / partner" : "Individual helper",
      String(item.email || ""),
      String(item.phone || ""),
      String(item.city || ""),
      String(item.state || ""),
      String(item.zip || ""),
      exportValueToText("services", item.services || item.serviceType || item.preferredWorkTypes),
      String(item.applicationStatus || item.status || ""),
      `${completed}/${APPLICATION_CHECKLIST_ITEMS.length}`,
      formatDate(getBookkeepingValue(item, ["approvedAt", "updatedAt"])),
      checklist.licenseInsuranceReviewed || String(item.insuranceStatus || "").toLowerCase().includes("yes") ? "Yes" : "No / not marked",
      checklist.licenseInsuranceReviewed || String(item.licenseStatus || "").toLowerCase().includes("yes") ? "Yes" : "No / not marked",
      formatValue("w9Requested", item.w9Requested),
      formatValue("w9Received", item.w9Received),
      formatValue("is1099Eligible", item.is1099Eligible),
      String(getApplicationDocuments(item).length),
      String(item.adminNotes || item.internalNotes || ""),
    ];
  });
  return csvFromRows(headers, rows);
}

function getMarketingSourceCsv(collectionName: string, records: AdminDoc[]) {
  const headers = [
    "Date",
    "Form type",
    "Name / business",
    "Service requested / offered",
    "How they found us",
    "Source details",
    "Campaign source",
    "Campaign medium",
    "Campaign",
    "Campaign content",
    "Landing page",
    "Captured at",
    "Converted to paid customer",
    "Amount paid",
    "Status",
  ];
  const rows = records.map((item) => [
    formatDate(item.createdAt),
    getCollectionDisplayLabel(collectionName),
    getRecordDisplayName(item),
    collectionName === "serviceRequests" ? getCleanServiceLabel(item) : exportValueToText("services", item.services || item.serviceType || item.subject),
    String(item.howFoundUs || ""),
    String(item.howFoundUsDetails || ""),
    String(item.campaignSource || ""),
    String(item.campaignMedium || ""),
    String(item.campaignName || ""),
    String(item.campaignContent || ""),
    String(item.campaignLandingPage || ""),
    String(item.campaignCapturedAtIso || ""),
    collectionName === "serviceRequests" && isPaidForBookkeeping(item) ? "Yes" : "No",
    collectionName === "serviceRequests" ? formatMoney(getNetCustomerCharge(item)) : "",
    String(item.status || item.applicationStatus || ""),
  ]);
  return csvFromRows(headers, rows);
}

function ServiceLegend({ activeServiceFilter, onToggleServiceFilter, counts }: { activeServiceFilter: string; onToggleServiceFilter: (key: string) => void; counts: Record<string, number> }) {
  return (
    <div className="mt-3 flex flex-wrap gap-2" aria-label="Filter service requests by service type">
      {Object.entries(SERVICE_LOOKS).map(([key, look]) => {
        const active = activeServiceFilter === key;
        const count = counts[key] || 0;
        return (
          <button
            key={key}
            type="button"
            onClick={() => onToggleServiceFilter(key)}
            aria-pressed={active}
            className={`inline-flex min-h-10 w-full items-center justify-center gap-2 rounded-full border px-3 py-2 text-[10px] font-black uppercase tracking-wide shadow-sm transition-all focus:outline-none focus:ring-4 focus:ring-[#075c58]/20 sm:w-[13.25rem] sm:text-[10.5px] ${active ? "scale-[1.02] ring-2 ring-[#075c58]" : "hover:-translate-y-0.5"} ${look.badge}`}
            title={active ? `Showing ${look.label}. Click again to clear.` : `Show only ${look.label}.`}
          >
            <span className={`h-2 w-2 shrink-0 rounded-full ${look.dot}`} />
            <span className="min-w-0 flex-1 truncate text-center">{look.label}</span>
            <span className="shrink-0 rounded-full bg-white/20 px-2 py-0.5 text-[10px]">{count}</span>
          </button>
        );
      })}
    </div>
  );
}


function getRecordDeleteBlockReason(collectionName: string, item: AdminDoc | null | undefined) {
  if (!item) return "Open a record first.";
  if (!["serviceRequests", "helperApplications", "partnerApplications", "contactMessages"].includes(collectionName)) return "This admin list does not support deleting records.";
  if (collectionName !== "serviceRequests") return "";

  const paymentText = getAdminPaymentText(item);
  const statusText = String(item.status || "").toLowerCase();
  if (recordLooksPaid(item) || statusText.includes("completed") || statusText.includes("scheduled")) {
    return "This request looks paid, completed, or scheduled. Keep it for customer/payment records and mark it Canceled or Archived instead.";
  }

  const protectedKeys = [
    "checkoutUrl",
    "checkoutSessionId",
    "paymentIntentId",
    "stripeCustomerId",
    "commercialInvoiceId",
    "commercialInvoiceUrl",
    "commercialInvoicePdf",
    "familyInvoiceId",
    "familyInvoiceUrl",
    "familyInvoicePdf",
    "laundryFinalInvoiceId",
    "laundryFinalInvoiceUrl",
    "laundryFinalCheckoutUrl",
    "additionalCheckoutUrl",
    "additionalCheckoutSessionId",
    "outgoingReferralCode",
    "outgoingReferralLink",
    "incomingReferralCode",
    "outgoingReferralCreditId",
    "incomingReferralRewardCode",
  ];
  const hasProtectedData = protectedKeys.some((key) => {
    const value = item[key];
    if (value === null || value === undefined || value === "") return false;
    if (typeof value === "number") return Number.isFinite(value) && value !== 0;
    if (typeof value === "boolean") return value;
    if (Array.isArray(value)) return value.length > 0;
    return true;
  });

  if (hasProtectedData) {
    return "This request already has payment, invoice, checkout, or referral data attached. Keep it for audit history and mark it Canceled or Archived instead.";
  }

  return "";
}

function renderAdminCell(key: string, item: AdminDoc) {
  if (key === "service" || key === "selectedServiceTitle" || key === "packageType") return <ServicePill item={item} />;
  return formatValue(key, item[key]);
}

export default function AdminTable({
  collectionName,
  title,
  columns,
  statuses,
  enablePaymentActions = false,
  initialFilter = "",
}: {
  collectionName: string;
  title: string;
  columns: { key: string; label: string }[];
  statuses: string[];
  enablePaymentActions?: boolean;
  initialFilter?: string;
}) {
  const [items, setItems] = useState<AdminDoc[]>([]);
  const [customerCredits, setCustomerCredits] = useState<CustomerCredit[]>([]);
  const [selected, setSelected] = useState<AdminDoc | null>(null);
  const [filter, setFilter] = useState(initialFilter);
  const [serviceFilter, setServiceFilter] = useState("");
  const [statusFilter, setStatusFilter] = useState("all");
  const [paymentFilter, setPaymentFilter] = useState("all");
  const [referralFilter, setReferralFilter] = useState("all");
  const [promoFilter, setPromoFilter] = useState("all");
  const [dateFilter, setDateFilter] = useState("all");
  const [queueFilter, setQueueFilter] = useState(collectionName === "serviceRequests" ? "active" : "all");
  const [currentPage, setCurrentPage] = useState(1);
  const [pageSize, setPageSize] = useState<"25" | "all">("25");
  const [filtersOpen, setFiltersOpen] = useState(false);
  const [checkoutMode, setCheckoutMode] = useState<CheckoutMode>("standard");
  const [customInitialAmount, setCustomInitialAmount] = useState("");
  const [customInitialTitle, setCustomInitialTitle] = useState("");
  const [customInitialNote, setCustomInitialNote] = useState("");
  const [checkoutBusy, setCheckoutBusy] = useState(false);
  const [checkoutMessage, setCheckoutMessage] = useState("");
  const [checkoutError, setCheckoutError] = useState("");
  const [checkoutSnapshotBusy, setCheckoutSnapshotBusy] = useState(false);
  const [checkoutSnapshotMessage, setCheckoutSnapshotMessage] = useState("");
  const [checkoutSnapshotError, setCheckoutSnapshotError] = useState("");
  const [includeCommercialQuoteBreakdown, setIncludeCommercialQuoteBreakdown] = useState(true);
  const [includeFamilyPaymentBreakdown, setIncludeFamilyPaymentBreakdown] = useState(true);
  const [commercialInvoiceBusy, setCommercialInvoiceBusy] = useState(false);
  const [commercialInvoiceMessage, setCommercialInvoiceMessage] = useState("");
  const [commercialInvoiceError, setCommercialInvoiceError] = useState("");
  const [commercialQuoteEmailBusy, setCommercialQuoteEmailBusy] = useState(false);
  const [commercialQuoteEmailMessage, setCommercialQuoteEmailMessage] = useState("");
  const [commercialQuoteEmailError, setCommercialQuoteEmailError] = useState("");
  const [familyInvoiceBusy, setFamilyInvoiceBusy] = useState(false);
  const [familyInvoiceMessage, setFamilyInvoiceMessage] = useState("");
  const [familyInvoiceError, setFamilyInvoiceError] = useState("");
  const [statusValue, setStatusValue] = useState("New");
  const [statusNote, setStatusNote] = useState("");
  const [notifyCustomer, setNotifyCustomer] = useState(false);
  const [statusBusy, setStatusBusy] = useState(false);
  const [statusMessage, setStatusMessage] = useState("");
  const [statusWarning, setStatusWarning] = useState("");
  const [statusError, setStatusError] = useState("");
  const [statusEmailOutcome, setStatusEmailOutcome] = useState<StatusEmailOutcome | null>(null);
  const [laundryDryWeightLbs, setLaundryDryWeightLbs] = useState("");
  const [laundryRatePerLb, setLaundryRatePerLb] = useState("2.25");
  const [laundryAddOnsAmount, setLaundryAddOnsAmount] = useState("0");
  const [laundryDepositCredit, setLaundryDepositCredit] = useState("59");
  const [laundryManualSalesTax, setLaundryManualSalesTax] = useState(false);
  const [laundryManualSalesTaxRate, setLaundryManualSalesTaxRate] = useState("");
  const [laundryTaxLookupZip, setLaundryTaxLookupZip] = useState("");
  const [laundryTaxLookupBusy, setLaundryTaxLookupBusy] = useState(false);
  const [laundryFinalNote, setLaundryFinalNote] = useState("");
  const [laundryFinalBusy, setLaundryFinalBusy] = useState(false);
  const [laundryFinalMessage, setLaundryFinalMessage] = useState("");
  const [laundryFinalError, setLaundryFinalError] = useState("");
  const [additionalPaymentAmount, setAdditionalPaymentAmount] = useState("");
  const [additionalPaymentReason, setAdditionalPaymentReason] = useState("Additional hours");
  const [additionalPaymentNote, setAdditionalPaymentNote] = useState("");
  const [additionalPaymentBusy, setAdditionalPaymentBusy] = useState(false);
  const [additionalPaymentMessage, setAdditionalPaymentMessage] = useState("");
  const [additionalPaymentError, setAdditionalPaymentError] = useState("");
  const [commercialQuoteStatus, setCommercialQuoteStatus] = useState("Not quoted");
  const [commercialQuoteType, setCommercialQuoteType] = useState("Flat visit quote");
  const [commercialInitialAmount, setCommercialInitialAmount] = useState("");
  const [commercialAdditionalAmount, setCommercialAdditionalAmount] = useState("");
  const [commercialCustomerQuoteNote, setCommercialCustomerQuoteNote] = useState("");
  const [commercialInternalQuoteNotes, setCommercialInternalQuoteNotes] = useState("");
  const [commercialQuoteBusy, setCommercialQuoteBusy] = useState(false);
  const [commercialQuoteMessage, setCommercialQuoteMessage] = useState("");
  const [commercialQuoteError, setCommercialQuoteError] = useState("");
  const [referralBusy, setReferralBusy] = useState(false);
  const [referralMessage, setReferralMessage] = useState("");
  const [referralError, setReferralError] = useState("");
  const [applicationStatus, setApplicationStatus] = useState("New");
  const [onboardingChecklist, setOnboardingChecklist] = useState<OnboardingChecklist>({});
  const [internalNotes, setInternalNotes] = useState("");
  const [bestFitServices, setBestFitServices] = useState("");
  const [strengths, setStrengths] = useState("");
  const [concerns, setConcerns] = useState("");
  const [approvedBio, setApprovedBio] = useState("");
  const [doNotAssignNotes, setDoNotAssignNotes] = useState("");
  const [reliabilityRating, setReliabilityRating] = useState("");
  const [applicationOnboardingBusy, setApplicationOnboardingBusy] = useState(false);
  const [applicationOnboardingMessage, setApplicationOnboardingMessage] = useState("");
  const [applicationOnboardingError, setApplicationOnboardingError] = useState("");
  const [requestAdminNotes, setRequestAdminNotes] = useState("");
  const [laundryBagsUsed, setLaundryBagsUsed] = useState("");
  const [laundryBagsReturned, setLaundryBagsReturned] = useState("");
  const [laundryBagTrackingNotes, setLaundryBagTrackingNotes] = useState("");
  const [requestNotesBusy, setRequestNotesBusy] = useState(false);
  const [requestNotesMessage, setRequestNotesMessage] = useState("");
  const [requestNotesError, setRequestNotesError] = useState("");
  const [repeatLaundryDate, setRepeatLaundryDate] = useState("");
  const [repeatLaundryWindow, setRepeatLaundryWindow] = useState("");
  const [repeatLaundryPickupSpot, setRepeatLaundryPickupSpot] = useState("");
  const [repeatLaundryReturnSpot, setRepeatLaundryReturnSpot] = useState("");
  const [repeatLaundryDetergent, setRepeatLaundryDetergent] = useState("");
  const [repeatLaundryDryerPreference, setRepeatLaundryDryerPreference] = useState("");
  const [repeatLaundryFoldPreference, setRepeatLaundryFoldPreference] = useState("");
  const [repeatLaundryAmount, setRepeatLaundryAmount] = useState("");
  const [repeatLaundrySpecialInstructions, setRepeatLaundrySpecialInstructions] = useState("");
  const [repeatLaundryAddOnNote, setRepeatLaundryAddOnNote] = useState("");
  const [repeatLaundryNote, setRepeatLaundryNote] = useState("");
  const [repeatLaundryBusy, setRepeatLaundryBusy] = useState(false);
  const [repeatLaundryMessage, setRepeatLaundryMessage] = useState("");
  const [repeatLaundryError, setRepeatLaundryError] = useState("");
  const [repeatLaundryCreatedRequestId, setRepeatLaundryCreatedRequestId] = useState("");
  const [followUpDate, setFollowUpDate] = useState("");
  const [followUpWindow, setFollowUpWindow] = useState("");
  const [followUpCadence, setFollowUpCadence] = useState("");
  const [followUpCreateAs, setFollowUpCreateAs] = useState<"one-time" | "recurring">("one-time");
  const [followUpServiceTitle, setFollowUpServiceTitle] = useState("");
  const [followUpAgreedPrice, setFollowUpAgreedPrice] = useState("");
  const [followUpEstimatedHours, setFollowUpEstimatedHours] = useState("");
  const [followUpFocusAreas, setFollowUpFocusAreas] = useState("");
  const [followUpIncludedRooms, setFollowUpIncludedRooms] = useState("");
  const [followUpSuppliesPreference, setFollowUpSuppliesPreference] = useState("");
  const [followUpPetNotes, setFollowUpPetNotes] = useState("");
  const [followUpSpecialInstructions, setFollowUpSpecialInstructions] = useState("");
  const [followUpInternalNote, setFollowUpInternalNote] = useState("");
  const [followUpBusy, setFollowUpBusy] = useState(false);
  const [followUpMessage, setFollowUpMessage] = useState("");
  const [followUpError, setFollowUpError] = useState("");
  const [followUpCreatedRequestId, setFollowUpCreatedRequestId] = useState("");
  const [applicantEmailTemplate, setApplicantEmailTemplate] = useState<ApplicantEmailTemplateKey>("phone-interview");
  const [applicantEmailSubject, setApplicantEmailSubject] = useState("");
  const [applicantEmailBody, setApplicantEmailBody] = useState("");
  const [applicantEmailBusy, setApplicantEmailBusy] = useState(false);
  const [applicantEmailMessage, setApplicantEmailMessage] = useState("");
  const [applicantEmailError, setApplicantEmailError] = useState("");
  const [busyDocumentPath, setBusyDocumentPath] = useState("");
  const [documentOpenError, setDocumentOpenError] = useState("");
  const [quotePromptMessage, setQuotePromptMessage] = useState("");
  const [quotePromptError, setQuotePromptError] = useState("");
  const [activeAction, setActiveAction] = useState("");

  useEffect(() => {
    const q = query(collection(firestoreDb, collectionName), orderBy("createdAt", "desc"));
    const unsub = onSnapshot(q, (snap) => setItems(snap.docs.map((doc) => ({ id: doc.id, ...doc.data() }))));
    return () => unsub();
  }, [collectionName]);


  useEffect(() => {
    if (!enablePaymentActions || collectionName !== "serviceRequests") {
      setCustomerCredits([]);
      return;
    }
    const q = query(collection(firestoreDb, "customerCredits"));
    const unsub = onSnapshot(q, (snap) => setCustomerCredits(snap.docs.map((doc) => ({ id: doc.id, ...doc.data() }))));
    return () => unsub();
  }, [collectionName, enablePaymentActions]);
  useEffect(() => {
    const nextStatus = selected?.status || "New";
    const nextServiceKey = selected ? getApprovedCheckoutServiceKey(selected) : "";
    const nextRequiresReviewedCheckoutAmount = ["whole-home-reset", "specific-area-reset", "move-out-cleaning", "move-prep-home-reset"].includes(nextServiceKey);
    const nextMode = nextRequiresReviewedCheckoutAmount ? "custom" : guessCheckoutMode(selected);
    setCheckoutMode(nextMode);
    setCheckoutMessage("");
    setCheckoutError("");
    setCheckoutSnapshotMessage("");
    setCheckoutSnapshotError("");
    setCommercialInvoiceMessage("");
    setCommercialInvoiceError("");
    setCommercialQuoteEmailMessage("");
    setCommercialQuoteEmailError("");
    setFamilyInvoiceMessage("");
    setFamilyInvoiceError("");
    setCustomInitialAmount(selected?.customInitialAmount ? String(selected.customInitialAmount) : "");
    setCustomInitialTitle(selected?.customInitialTitle ? String(selected.customInitialTitle) : "");
    setCustomInitialNote(selected?.customInitialNote ? String(selected.customInitialNote) : "");
    setIncludeCommercialQuoteBreakdown(Boolean(selected?.commercialQuoteBreakdown?.customerBreakdownText));
    setIncludeFamilyPaymentBreakdown(Boolean(selected?.familyPaymentBreakdown?.customerBreakdownText));
    setStatusValue(nextStatus);
    setStatusNote("");
    setNotifyCustomer(shouldNotifyByDefault(nextStatus));
    setStatusMessage("");
    setStatusWarning("");
    setStatusError("");
    setStatusEmailOutcome(null);
    setLaundryDryWeightLbs(selected?.laundryDryWeightLbs ? String(selected.laundryDryWeightLbs) : "");
    setLaundryRatePerLb(selected?.laundryRatePerLb ? String(selected.laundryRatePerLb) : "2.25");
    setLaundryAddOnsAmount(selected?.laundryAddOnsAmount ? String(selected.laundryAddOnsAmount) : "0");
    setLaundryDepositCredit(String(getLaundryDefaultDepositCredit(selected, nextMode) || 0));
    const savedLaundryTaxRate = getLaundrySavedManualTaxRate(selected);
    setLaundryManualSalesTax(selected?.service === "laundry-rescue" ? true : Boolean(savedLaundryTaxRate));
    setLaundryManualSalesTaxRate(savedLaundryTaxRate);
    setLaundryTaxLookupZip(selected?.service === "laundry-rescue" ? getCleanZip(selected) : "");
    setLaundryFinalNote("");
    setLaundryFinalMessage("");
    setLaundryFinalError("");
    setAdditionalPaymentAmount(selected?.additionalPaymentAmount ? String(selected.additionalPaymentAmount) : "");
    setAdditionalPaymentReason(selected?.additionalPaymentReason ? String(selected.additionalPaymentReason) : isCommercialRequest(selected) ? "Commercial approved add-on / additional scope" : "Additional hours");
    setAdditionalPaymentNote("");
    setAdditionalPaymentMessage("");
    setAdditionalPaymentError("");
    setCommercialQuoteStatus(selected?.commercialQuoteStatus ? String(selected.commercialQuoteStatus) : "Not quoted");
    setCommercialQuoteType(selected?.commercialQuoteType ? String(selected.commercialQuoteType) : getDefaultCommercialQuoteType(selected));
    setCommercialInitialAmount(selected?.commercialInitialAmount ? String(selected.commercialInitialAmount) : selected?.customInitialAmount ? String(selected.customInitialAmount) : "");
    setCommercialAdditionalAmount(selected?.commercialAdditionalAmount ? String(selected.commercialAdditionalAmount) : selected?.additionalPaymentAmount ? String(selected.additionalPaymentAmount) : "");
    setCommercialCustomerQuoteNote(selected?.commercialCustomerQuoteNote ? String(selected.commercialCustomerQuoteNote) : selected?.customInitialNote ? String(selected.customInitialNote) : "");
    setCommercialInternalQuoteNotes(selected?.commercialInternalQuoteNotes ? String(selected.commercialInternalQuoteNotes) : "");
    setCommercialQuoteMessage("");
    setCommercialQuoteError("");
    setReferralMessage("");
    setReferralError("");
    setApplicationStatus(selected?.status ? String(selected.status) : "New");
    setOnboardingChecklist(selected?.onboardingChecklist && typeof selected.onboardingChecklist === "object" ? selected.onboardingChecklist : {});
    setInternalNotes(selected?.internalNotes ? String(selected.internalNotes) : selected?.adminNotes ? String(selected.adminNotes) : "");
    setBestFitServices(selected?.bestFitServices ? String(selected.bestFitServices) : "");
    setStrengths(selected?.strengths ? String(selected.strengths) : "");
    setConcerns(selected?.concerns ? String(selected.concerns) : "");
    setApprovedBio(selected?.approvedBio ? String(selected.approvedBio) : "");
    setDoNotAssignNotes(selected?.doNotAssignNotes ? String(selected.doNotAssignNotes) : "");
    setReliabilityRating(selected?.reliabilityRating ? String(selected.reliabilityRating) : "");
    setApplicationOnboardingMessage("");
    setApplicationOnboardingError("");
    setRequestAdminNotes(selected?.adminNotes ? String(selected.adminNotes) : "");
    setLaundryBagsUsed(selected?.laundryBagsUsed !== undefined && selected?.laundryBagsUsed !== null ? String(selected.laundryBagsUsed) : "");
    setLaundryBagsReturned(selected?.laundryBagsReturned !== undefined && selected?.laundryBagsReturned !== null ? String(selected.laundryBagsReturned) : "");
    setLaundryBagTrackingNotes(selected?.laundryBagTrackingNotes ? String(selected.laundryBagTrackingNotes) : "");
    setRequestNotesMessage("");
    setRequestNotesError("");
    setRepeatLaundryDate("");
    setRepeatLaundryWindow(getOriginalRequestAnswer(selected, ["preferredWindow", "laundryPickupWindow", "preferredTime", "pickupWindow", "pickupTime", "requestedTime", "schedulingPreference"]));
    setRepeatLaundryPickupSpot(getOriginalRequestAnswer(selected, ["laundryPickupSpot", "pickupSpot", "pickupLocation", "laundryPickupLocation", "pickupInstructions"]));
    setRepeatLaundryReturnSpot(getOriginalRequestAnswer(selected, ["laundryReturnSpot", "laundryDropoffSpot", "laundryDropOffSpot", "returnSpot", "dropoffSpot", "dropOffSpot", "returnLocation", "laundryReturnLocation"]));
    setRepeatLaundryDetergent(getOriginalRequestAnswer(selected, ["laundryDetergentPreference", "laundryDetergent", "detergent", "detergentSelection", "customerProvidedDetergent", "customerProvidedDetergentSelected", "productPreference", "soapPreference"]));
    setRepeatLaundryDryerPreference(getOriginalRequestAnswer(selected, ["laundryDryerPreference", "dryPreference", "dryingPreference", "dryerPreference", "hangDryItems", "delicates"]));
    setRepeatLaundryFoldPreference(getOriginalRequestAnswer(selected, ["laundryFoldPreference", "foldingPreference", "sortingPreference", "foldPreference"]));
    setRepeatLaundryAmount(getOriginalRequestAnswer(selected, ["laundryAmount", "laundryBagEstimate", "laundryHamperEstimate", "bagEstimate", "hamperEstimate", "estimatedLaundry", "laundryTypes"]));
    setRepeatLaundrySpecialInstructions(getOriginalRequestAnswer(selected, ["laundrySpecialInstructions", "laundryNotes", "specialInstructions", "notes", "requestDetails", "laundryAccessNotes", "parkingAccess", "accessNotes"]));
    setRepeatLaundryAddOnNote(getOriginalRequestAnswer(selected, ["laundryAddOns", "addOns", "addons", "comfortersBedding", "heavyItems", "bulkyItems"]));
    setRepeatLaundryNote("");
    setRepeatLaundryMessage("");
    setRepeatLaundryError("");
    setRepeatLaundryCreatedRequestId("");
    setFollowUpDate("");
    setFollowUpCreateAs("one-time");
    setFollowUpWindow(getOriginalRequestAnswer(selected, ["preferredWindow", "preferredTime", "requestedWindow", "requestedTime", "schedulingPreference", "availability", "availableTimes"]));
    setFollowUpCadence(normalizeFollowUpCadence(
      getOriginalRequestAnswer(selected, ["maintenanceCadence", "wholeHomeRecurringCadence", "recurringCadence", "recurringResetInterest", "frequency", "cadence"]) ||
      (selected?.recurringCadence ? String(selected.recurringCadence) : "")
    ));
    setFollowUpServiceTitle(
      getOriginalRequestAnswer(selected, ["selectedServiceTitle", "serviceTitle", "packageType", "requestType", "service"]) ||
      (selected ? getCleanServiceLabel(selected) : "")
    );
    setFollowUpAgreedPrice(
      selected?.recurringPrice ? String(selected.recurringPrice) :
      selected?.customInitialAmount ? String(selected.customInitialAmount) :
      selected?.commercialInitialAmount ? String(selected.commercialInitialAmount) :
      ""
    );
    setFollowUpEstimatedHours(getOriginalRequestAnswer(selected, ["estimatedHours", "helperHours", "hours", "serviceLength", "visitLength", "timeEstimate"]));
    setFollowUpFocusAreas(buildFollowUpFocusAreas(selected));
    setFollowUpIncludedRooms(buildFollowUpIncludedRooms(selected));
    setFollowUpSuppliesPreference(getOriginalRequestAnswer(selected, ["supplyPreference", "suppliesPreference", "customerSupplies", "cleaningSupplies", "supplies", "productsPreference", "productPreference"]));
    setFollowUpPetNotes(buildFollowUpPetNotes(selected));
    setFollowUpSpecialInstructions(buildFollowUpSpecialInstructions(selected));
    setFollowUpInternalNote("");
    setFollowUpMessage("");
    setFollowUpError("");
    setFollowUpCreatedRequestId("");
    setBusyDocumentPath("");
    const defaultApplicantTemplate = getApplicantEmailTemplate(collectionName, selected, "phone-interview");
    setApplicantEmailTemplate("phone-interview");
    setApplicantEmailSubject(["helperApplications", "partnerApplications"].includes(collectionName) ? defaultApplicantTemplate.subject : "");
    setApplicantEmailBody(["helperApplications", "partnerApplications"].includes(collectionName) ? defaultApplicantTemplate.body : "");
    setApplicantEmailMessage("");
    setApplicantEmailError("");
    setDocumentOpenError("");
    setQuotePromptMessage("");
    setQuotePromptError("");
    setActiveAction("");
  }, [selected?.id]);

  const serviceCounts = useMemo(() => {
    return items.reduce<Record<string, number>>((acc, item) => {
      const key = getAdminDisplayServiceKey(item) || "unknown";
      acc[key] = (acc[key] || 0) + 1;
      return acc;
    }, {});
  }, [items]);

  const availableStatuses = useMemo(() => {
    const merged = new Set<string>([...statuses]);
    items.forEach((item) => {
      const status = String(item.status || "").trim();
      if (status) merged.add(status);
    });
    return Array.from(merged).filter(Boolean).sort((a, b) => a.localeCompare(b));
  }, [items, statuses]);

  const dropdownStatuses = collectionName === "serviceRequests"
    ? Array.from(new Set([
        ...availableStatuses,
        "Archived",
        "Closed - No Response",
        "Closed - Canceled",
        "Closed - Not a Fit",
        "Closed - Duplicate",
      ]))
    : availableStatuses;

  const queueCounts = useMemo(() => {
    const counts: Record<string, number> = { active: 0, "needs-review": 0, "quote-sent": 0, "needs-payment": 0, payment: 0, "paid-scheduled": 0, completed: 0, closed: 0, all: items.length };
    items.forEach((item) => {
      const key = getAdminQueueKey(item);
      counts[key] = (counts[key] || 0) + 1;
      if (isActiveQueueItem(item)) counts.active = (counts.active || 0) + 1;
    });
    return counts;
  }, [items]);

  const filtered = useMemo(() => {
    const term = filter.toLowerCase().trim();
    const now = new Date();
    const todayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
    const cutoff7 = now.getTime() - 7 * 24 * 60 * 60 * 1000;
    const cutoff30 = now.getTime() - 30 * 24 * 60 * 60 * 1000;

    return items.filter((item) => {
      if (term && !JSON.stringify(item).toLowerCase().includes(term)) return false;
      if (serviceFilter && getAdminDisplayServiceKey(item) !== serviceFilter) return false;
      if (statusFilter !== "all" && String(item.status || "") !== statusFilter) return false;
      if (collectionName === "serviceRequests" && queueFilter !== "all") {
        if (queueFilter === "active") {
          if (!isActiveQueueItem(item)) return false;
        } else if (getAdminQueueKey(item) !== queueFilter) {
          return false;
        }
      }

      const paymentStatus = String(item.paymentStatus || item.laundryPaymentStatus || item.additionalPaymentStatus || "").toLowerCase();
      const itemLooksPaid = recordLooksPaid(item);
      if (paymentFilter === "paid" && !itemLooksPaid) return false;
      if (paymentFilter === "sent" && !(paymentStatus.includes("sent") || paymentStatus.includes("checkout") || paymentStatus.includes("invoice"))) return false;
      if (paymentFilter === "unpaid" && (itemLooksPaid || paymentStatus.includes("sent") || paymentStatus.includes("checkout") || paymentStatus.includes("invoice"))) return false;
      if (paymentFilter === "refund" && !JSON.stringify(item).toLowerCase().includes("refund")) return false;
      if (referralFilter === "available-credit") {
        if (!matchesReferralFilter(item, referralFilter) && !getAvailableCustomerCreditsForRequest(item, customerCredits).length) return false;
      } else if (!matchesReferralFilter(item, referralFilter)) {
        return false;
      }
      if (promoFilter === "customer-credit") {
        if (!matchesPromoFilter(item, promoFilter) && !getAvailableCustomerCreditsForRequest(item, customerCredits).length) return false;
      } else if (!matchesPromoFilter(item, promoFilter)) {
        return false;
      }

      if (dateFilter !== "all") {
        const created = getDateObject(item.createdAt)?.getTime();
        if (!created) return false;
        if (dateFilter === "today" && created < todayStart) return false;
        if (dateFilter === "7d" && created < cutoff7) return false;
        if (dateFilter === "30d" && created < cutoff30) return false;
      }

      return true;
    });
  }, [items, customerCredits, filter, serviceFilter, statusFilter, paymentFilter, referralFilter, promoFilter, dateFilter, queueFilter, collectionName]);

  const pageLimit = pageSize === "all" ? filtered.length || 1 : 25;
  const totalPages = pageSize === "all" ? 1 : Math.max(1, Math.ceil(filtered.length / pageLimit));
  const safeCurrentPage = Math.min(currentPage, totalPages);
  const pageStartIndex = pageSize === "all" ? 0 : (safeCurrentPage - 1) * pageLimit;
  const pagedItems = pageSize === "all" ? filtered : filtered.slice(pageStartIndex, pageStartIndex + pageLimit);
  const pageFirstRecord = filtered.length ? pageStartIndex + 1 : 0;
  const pageLastRecord = filtered.length ? Math.min(pageStartIndex + pagedItems.length, filtered.length) : 0;

  useEffect(() => {
    setCurrentPage(1);
  }, [filter, serviceFilter, statusFilter, paymentFilter, referralFilter, promoFilter, dateFilter, queueFilter, collectionName, pageSize]);

  useEffect(() => {
    if (currentPage > totalPages) setCurrentPage(totalPages);
  }, [currentPage, totalPages]);

  const activeFilterCount = [filter.trim(), serviceFilter, statusFilter !== "all" ? statusFilter : "", paymentFilter !== "all" ? paymentFilter : "", referralFilter !== "all" ? referralFilter : "", promoFilter !== "all" ? promoFilter : "", dateFilter !== "all" ? dateFilter : "", collectionName === "serviceRequests" && queueFilter !== "all" ? queueFilter : ""].filter(Boolean).length;
  const pageNumberItems = useMemo(() => getPageNumberItems(safeCurrentPage, totalPages), [safeCurrentPage, totalPages]);
  function clearAllFilters() {
    setFilter("");
    setServiceFilter("");
    setStatusFilter("all");
    setPaymentFilter("all");
    setReferralFilter("all");
    setPromoFilter("all");
    setDateFilter("all");
    setQueueFilter("all");
  }

  const laundryIncludedWeightLbs = toNumber(laundryRatePerLb) > 0 ? Math.max(0, toNumber(laundryDepositCredit) / toNumber(laundryRatePerLb)) : 26.2;
  const laundryAdditionalWeightLbs = Math.max(0, toNumber(laundryDryWeightLbs) - laundryIncludedWeightLbs);
  const laundrySubtotal = Math.max(0, laundryAdditionalWeightLbs * toNumber(laundryRatePerLb) + toNumber(laundryAddOnsAmount));
  const laundryTaxLookupAddress = selected ? getCleanAddress(selected).replace(/\n/g, ", ") : "";
  const laundryDorLookupUrl = selected ? buildWaDorAddressRateLookupUrl(selected, laundryTaxLookupZip) : "";
  const laundryTaxLookupCopyText = selected ? buildWaDorTaxLookupCopyText(selected, laundryTaxLookupZip) : "";
  const laundryTaxRateNumber = toNumber(laundryManualSalesTaxRate);
  const laundryDepositTaxCollectedAmount = getLaundryDepositTaxCollectedAmount(selected);

  async function lookupLaundryTaxRateFromDor() {
    if (!selected) return;
    const token = await firebaseAuth.currentUser?.getIdToken();
    if (!token) {
      setCheckoutError("Admin session expired. Please sign in again before looking up tax.");
      return;
    }

    setLaundryTaxLookupBusy(true);
    setCheckoutMessage("");
    setCheckoutError("");

    try {
      const res = await fetch("/api/admin/lookup-wa-tax-rate", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
        body: JSON.stringify({
          address: getCleanStreetAddressForTaxLookup(selected),
          city: getCleanCity(selected),
          state: getCleanState(selected) || "WA",
          zip: laundryTaxLookupZip || getCleanZip(selected),
        }),
      });
      const data = await res.json().catch(() => ({}));

      if (!res.ok || !data.ok) {
        throw new Error(data.error || "Unable to look up WA DOR tax rate.");
      }

      const nextRate = String(data.ratePercent || "").trim();
      if (!nextRate) throw new Error("WA DOR did not return a usable tax rate.");

      setLaundryManualSalesTax(true);
      setLaundryManualSalesTaxRate(nextRate);
      setCheckoutMessage(`WA DOR tax rate filled: ${nextRate}%${data.locationCode ? ` (location ${data.locationCode})` : ""}. Review before sending.`);
    } catch (err) {
      setCheckoutError(err instanceof Error ? err.message : "Unable to look up WA DOR tax rate.");
    } finally {
      setLaundryTaxLookupBusy(false);
    }
  }
  const laundryDepositTaxAlreadyCollected = laundryDepositTaxCollectedAmount > 0;
  const laundryDepositTaxCatchUpAmount = laundryManualSalesTax && laundryTaxRateNumber > 0 && !laundryDepositTaxAlreadyCollected
    ? Math.max(0, toNumber(laundryDepositCredit) * (laundryTaxRateNumber / 100))
    : 0;
  const laundryEstimatedAdditionalTaxAmount = laundryManualSalesTax && laundryTaxRateNumber > 0 ? Math.max(0, laundrySubtotal * (laundryTaxRateNumber / 100)) : 0;
  const laundryBalanceDue = laundrySubtotal + laundryDepositTaxCatchUpAmount;
  const laundryEstimatedFinalTotalWithTax = laundryBalanceDue + laundryEstimatedAdditionalTaxAmount;
  const laundryBagsStillOut = Math.max(0, Math.round(toNumber(laundryBagsUsed)) - Math.round(toNumber(laundryBagsReturned)));

  async function updateStatus(item: AdminDoc, status: string, options?: { notifyCustomer?: boolean; customerNote?: string }) {
    const token = await firebaseAuth.currentUser?.getIdToken();
    const res = await fetch("/api/admin/update-status", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
      body: JSON.stringify({
        collection: collectionName,
        id: item.id,
        status,
        notifyCustomer: Boolean(options?.notifyCustomer),
        customerNote: options?.customerNote || "",
      }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data.ok) throw new Error(data.error || "Unable to update status.");
    return data as {
      ok: boolean;
      emailSent?: boolean;
      emailSkipped?: boolean;
      emailError?: string;
      emailDelivery?: string;
      emailMessage?: string;
      emailProviderId?: string;
      emailAttemptedAt?: string;
      emailRecipient?: string;
      referralRewardEmailSent?: boolean;
      referralRewardEmailError?: string;
    };
  }

  async function submitStatusUpdate() {
    if (!selected) return;
    setStatusBusy(true);
    setActiveAction(`Updating status to ${statusValue}...`);
    setStatusMessage("");
    setStatusWarning("");
    setStatusError("");
    setStatusEmailOutcome(null);

    try {
      const data = await updateStatus(selected, statusValue, { notifyCustomer, customerNote: statusNote });
      const attemptedAtIso = data.emailAttemptedAt || new Date().toISOString();
      const emailDelivery = data.emailDelivery || (data.emailSent ? "Sent" : data.emailSkipped ? "Skipped" : data.emailError ? "Failed" : notifyCustomer ? "Failed" : "Not requested");
      const emailRecipient = data.emailRecipient || selected.email || selected.customerEmail || "";
      const emailMessage =
        data.emailMessage ||
        (emailDelivery === "Sent"
          ? "Customer email was accepted by Resend and logged on the request."
          : emailDelivery === "Skipped"
            ? data.emailError || "Customer email was skipped. Check the customer email address and Resend setup."
            : emailDelivery === "Failed"
              ? data.emailError || "Customer email failed to send."
              : "No customer email was requested because the notification box was not checked.");

      const emailFieldUpdates = notifyCustomer
        ? {
            lastStatusEmailAttemptedAt: attemptedAtIso,
            lastStatusEmailDelivery: emailDelivery,
            lastStatusEmailStatus: statusValue,
            lastStatusEmailNote: statusNote,
            lastStatusEmailRecipient: emailRecipient,
            lastStatusEmailProviderId: data.emailProviderId || "",
            lastStatusEmailSentAt: data.emailSent ? attemptedAtIso : selected.lastStatusEmailSentAt,
            lastStatusEmailError: emailDelivery === "Sent" ? "" : data.emailError || emailMessage,
          }
        : {};

      setStatusEmailOutcome({
        delivery: emailDelivery,
        message: emailMessage,
        attemptedAt: notifyCustomer ? attemptedAtIso : undefined,
        recipient: notifyCustomer ? emailRecipient : undefined,
        providerId: data.emailProviderId || undefined,
        error: data.emailError || undefined,
      });

      setSelected((prev) => (prev ? { ...prev, status: statusValue, ...emailFieldUpdates } : prev));
      setItems((prev) => prev.map((item) => (item.id === selected.id ? { ...item, status: statusValue, ...emailFieldUpdates } : item)));

      if (data.referralRewardEmailSent) {
        setReferralMessage("Referral reward/credit email was automatically sent to the original referring family.");
      } else if (data.referralRewardEmailError) {
        setReferralError(data.referralRewardEmailError);
      }

      if (notifyCustomer && emailDelivery === "Sent") {
        setStatusMessage(`Status updated. ✅ ${emailMessage}`);
      } else if (notifyCustomer && emailDelivery === "Skipped") {
        setStatusWarning(`Status updated, but no customer email was sent. ${emailMessage}`);
      } else if (notifyCustomer && emailDelivery === "Failed") {
        setStatusError(emailMessage);
      } else {
        setStatusMessage("Status updated only. Customer email was not requested because the notification box was not checked.");
      }
    } catch (error) {
      setStatusError(error instanceof Error ? error.message : "Unable to update status.");
    } finally {
      setStatusBusy(false);
      setActiveAction("");
    }
  }

  async function archiveSelectedServiceRequest() {
    if (!selected || collectionName !== "serviceRequests") return;

    const confirmed = window.confirm("Archive this request? It will move out of the active work queue, stay saved in admin, and the customer will not be emailed.");
    if (!confirmed) return;

    setStatusBusy(true);
    setActiveAction("Archiving request...");
    setStatusMessage("");
    setStatusWarning("");
    setStatusError("");
    setStatusEmailOutcome(null);

    try {
      await updateStatus(selected, "Archived", { notifyCustomer: false, customerNote: "" });
      const archiveUpdates = {
        status: "Archived",
        lastStatusEmailDelivery: selected.lastStatusEmailDelivery,
        lastStatusEmailStatus: selected.lastStatusEmailStatus,
      };

      setStatusValue("Archived");
      setNotifyCustomer(false);
      setSelected((prev) => (prev ? { ...prev, ...archiveUpdates } : prev));
      setItems((prev) => prev.map((item) => (item.id === selected.id ? { ...item, ...archiveUpdates } : item)));
      setStatusMessage("Request archived. Customer was not emailed. You can find it under Closed or All.");
    } catch (error) {
      setStatusError(error instanceof Error ? error.message : "Unable to archive request.");
    } finally {
      setStatusBusy(false);
      setActiveAction("");
    }
  }

  async function deleteSelectedServiceRequest() {
    if (!selected || collectionName !== "serviceRequests") return;

    const blockedReason = getRecordDeleteBlockReason(collectionName, selected);
    if (blockedReason) {
      setStatusError(blockedReason);
      return;
    }

    const requestName = String(selected.fullName || selected.name || selected.email || selected.phone || selected.id || "").trim();
    const requestLabel = [getCleanServiceLabel(selected), requestName].filter(Boolean).join(" — ");
    const confirmed = window.confirm(
      `Permanently delete this request?\n\n${requestLabel || selected.id}\n\nThis cannot be undone. Delete should only be used for test, spam, duplicate, or accidental unpaid requests. For real customer records, use Archive instead.\n\nPress OK to delete permanently, or Cancel to keep it.`
    );
    if (!confirmed) return;

    setStatusBusy(true);
    setActiveAction("Deleting request...");
    setStatusMessage("");
    setStatusWarning("");
    setStatusError("");
    setStatusEmailOutcome(null);

    try {
      const token = await firebaseAuth.currentUser?.getIdToken();
      const res = await fetch("/api/admin/delete-record", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
        body: JSON.stringify({
          collection: collectionName,
          id: selected.id,
          confirmDeleteTestRecord: true,
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.ok) throw new Error(data.error || "Unable to delete request.");

      const deletedId = selected.id;
      setItems((prev) => prev.filter((item) => item.id !== deletedId));
      setSelected(null);
      setStatusMessage("Request permanently deleted. Archive remains the safer option for real customer records.");
    } catch (error) {
      setStatusError(error instanceof Error ? error.message : "Unable to delete request.");
    } finally {
      setStatusBusy(false);
      setActiveAction("");
    }
  }

  function openCreatedServiceRequest(requestId: string, kind: "repeat" | "follow-up") {
    const nextRequest = items.find((item) => item.id === requestId);
    if (nextRequest) {
      setSelected(nextRequest);
      setQuotePromptMessage("");
      setQuotePromptError("");
      setActiveAction("");
      return;
    }

    const waitMessage = "The new request was created. If it does not open yet, wait a few seconds for the dashboard list to refresh, then click Open new request again.";
    if (kind === "repeat") setRepeatLaundryMessage(waitMessage);
    if (kind === "follow-up") setFollowUpMessage(waitMessage);
  }

  async function createRepeatLaundryRequest() {
    if (!selected || collectionName !== "serviceRequests" || selected.service !== "laundry-rescue") return;

    const confirmed = window.confirm("Create a new repeat Laundry Rescue request? The current completed request will stay unchanged. The new request will start unpaid.");
    if (!confirmed) return;

    setRepeatLaundryBusy(true);
    setActiveAction("Creating repeat laundry request...");
    setRepeatLaundryMessage("");
    setRepeatLaundryError("");
    setRepeatLaundryCreatedRequestId("");

    try {
      const token = await firebaseAuth.currentUser?.getIdToken();
      const res = await fetch("/api/admin/create-repeat-laundry-request", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
        body: JSON.stringify({
          requestId: selected.id,
          preferredDate: repeatLaundryDate,
          preferredWindow: repeatLaundryWindow,
          laundryPickupSpot: repeatLaundryPickupSpot,
          laundryReturnSpot: repeatLaundryReturnSpot,
          laundryDetergentPreference: repeatLaundryDetergent,
          laundryDryerPreference: repeatLaundryDryerPreference,
          laundryFoldPreference: repeatLaundryFoldPreference,
          laundryAmount: repeatLaundryAmount,
          laundrySpecialInstructions: repeatLaundrySpecialInstructions,
          laundryAddOnNote: repeatLaundryAddOnNote,
          internalNote: repeatLaundryNote,
        }),
      });

      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.ok) {
        if (data.duplicateRequestId) {
          setRepeatLaundryCreatedRequestId(String(data.duplicateRequestId));
          setRepeatLaundryMessage(data.error || "A repeat request already exists for that source request and pickup date. Open the existing request instead.");
          return;
        }
        throw new Error(data.error || "Unable to create repeat laundry request.");
      }

      if (data.newRequestId) setRepeatLaundryCreatedRequestId(String(data.newRequestId));
      setRepeatLaundryMessage(`Repeat laundry request created${data.newRequestId ? `: ${data.newRequestId}` : ""}. It will appear as a new request in the dashboard.`);
      if (data.sourceUpdates) {
        setSelected((prev) => (prev ? { ...prev, ...data.sourceUpdates } : prev));
        setItems((prev) => prev.map((item) => item.id === selected.id ? { ...item, ...data.sourceUpdates } : item));
      }
    } catch (error) {
      setRepeatLaundryError(error instanceof Error ? error.message : "Unable to create repeat laundry request.");
    } finally {
      setRepeatLaundryBusy(false);
      setActiveAction("");
    }
  }

  async function createFollowUpServiceRequest() {
    if (!selected || collectionName !== "serviceRequests" || selected.service === "laundry-rescue") return;

    const confirmed = window.confirm(`Create a new ${followUpCreateAs === "recurring" ? "recurring" : "repeat"} service request? The current request will stay unchanged. The new request will start unpaid.`);
    if (!confirmed) return;

    setFollowUpBusy(true);
    setActiveAction(`Creating ${followUpCreateAs === "recurring" ? "recurring" : "repeat"} service request...`);
    setFollowUpMessage("");
    setFollowUpError("");
    setFollowUpCreatedRequestId("");

    try {
      const token = await firebaseAuth.currentUser?.getIdToken();
      const res = await fetch("/api/admin/create-recurring-service-request", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
        body: JSON.stringify({
          requestId: selected.id,
          followUpDate,
          followUpWindow,
          cadence: followUpCadence,
          followUpCreateAs,
          serviceTitle: followUpServiceTitle,
          agreedPrice: followUpAgreedPrice,
          estimatedHours: followUpEstimatedHours,
          focusAreas: followUpFocusAreas,
          includedRooms: followUpIncludedRooms,
          suppliesPreference: followUpSuppliesPreference,
          petNotes: followUpPetNotes,
          specialInstructions: followUpSpecialInstructions,
          internalNote: followUpInternalNote,
        }),
      });

      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.ok) {
        if (data.duplicateRequestId) {
          setFollowUpCreatedRequestId(String(data.duplicateRequestId));
          setFollowUpMessage(data.error || "A repeat / recurring request already exists for that source request and visit date. Open the existing request instead.");
          return;
        }
        throw new Error(data.error || "Unable to create repeat / recurring service request.");
      }

      if (data.newRequestId) setFollowUpCreatedRequestId(String(data.newRequestId));
      setFollowUpMessage(`${followUpCreateAs === "recurring" ? "Recurring" : "Repeat"} request created${data.newRequestId ? `: ${data.newRequestId}` : ""}. It will appear as a new request in the dashboard.`);
      if (data.sourceUpdates) {
        setSelected((prev) => (prev ? { ...prev, ...data.sourceUpdates } : prev));
        setItems((prev) => prev.map((item) => item.id === selected.id ? { ...item, ...data.sourceUpdates } : item));
      }
    } catch (error) {
      setFollowUpError(error instanceof Error ? error.message : "Unable to create repeat / recurring service request.");
    } finally {
      setFollowUpBusy(false);
      setActiveAction("");
    }
  }

  async function saveRequestInternalNotes() {
    if (!selected || collectionName !== "serviceRequests") return;

    setRequestNotesBusy(true);
    setActiveAction("Saving internal request notes...");
    setRequestNotesMessage("");
    setRequestNotesError("");

    try {
      const token = await firebaseAuth.currentUser?.getIdToken();
      const res = await fetch("/api/admin/update-request-notes", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
        body: JSON.stringify({
          requestId: selected.id,
          adminNotes: requestAdminNotes,
          laundryBagsUsed: selected.service === "laundry-rescue" ? laundryBagsUsed : undefined,
          laundryBagsReturned: selected.service === "laundry-rescue" ? laundryBagsReturned : undefined,
          laundryBagTrackingNotes: selected.service === "laundry-rescue" ? laundryBagTrackingNotes : undefined,
        }),
      });

      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.ok) throw new Error(data.error || "Unable to save internal notes.");

      const updates = data.updates || {};
      setSelected((prev) => (prev ? { ...prev, ...updates } : prev));
      setItems((prev) => prev.map((item) => item.id === selected.id ? { ...item, ...updates } : item));
      setRequestNotesMessage("Internal notes saved.");
    } catch (error) {
      setRequestNotesError(error instanceof Error ? error.message : "Unable to save internal notes.");
    } finally {
      setRequestNotesBusy(false);
      setActiveAction("");
    }
  }

  function toggleOnboardingChecklist(key: string, checked: boolean) {
    setOnboardingChecklist((prev) => ({ ...prev, [key]: checked }));
  }

  async function saveApplicationOnboarding() {
    if (!selected || !["helperApplications", "partnerApplications"].includes(collectionName)) return;
    setApplicationOnboardingBusy(true);
    setActiveAction("Saving application onboarding details...");
    setApplicationOnboardingMessage("");
    setApplicationOnboardingError("");

    try {
      const token = await firebaseAuth.currentUser?.getIdToken();
      const res = await fetch("/api/admin/update-application-onboarding", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
        body: JSON.stringify({
          collection: collectionName,
          id: selected.id,
          status: applicationStatus,
          onboardingChecklist,
          internalNotes,
          bestFitServices,
          strengths,
          concerns,
          approvedBio,
          doNotAssignNotes,
          reliabilityRating,
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.ok) throw new Error(data.error || "Unable to save onboarding details.");

      const updates = {
        status: applicationStatus,
        onboardingChecklist,
        internalNotes,
        bestFitServices,
        strengths,
        concerns,
        approvedBio,
        doNotAssignNotes,
        reliabilityRating,
      };
      setSelected((prev) => (prev ? { ...prev, ...updates } : prev));
      setItems((prev) => prev.map((item) => item.id === selected.id ? { ...item, ...updates } : item));
      setApplicationOnboardingMessage("Application onboarding details saved.");
    } catch (error) {
      setApplicationOnboardingError(error instanceof Error ? error.message : "Unable to save onboarding details.");
    } finally {
      setApplicationOnboardingBusy(false);
      setActiveAction("");
    }
  }

  function applyApplicantEmailTemplate(template: ApplicantEmailTemplateKey) {
    setApplicantEmailTemplate(template);
    if (template === "custom") return;
    const next = getApplicantEmailTemplate(collectionName, selected, template);
    setApplicantEmailSubject(next.subject);
    setApplicantEmailBody(next.body);
  }

  async function sendApplicantEmail() {
    if (!selected || !["helperApplications", "partnerApplications"].includes(collectionName)) return;
    setApplicantEmailBusy(true);
    setActiveAction("Sending applicant email...");
    setApplicantEmailMessage("");
    setApplicantEmailError("");

    try {
      const token = await firebaseAuth.currentUser?.getIdToken();
      const res = await fetch("/api/admin/send-applicant-email", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
        body: JSON.stringify({
          collection: collectionName,
          id: selected.id,
          subject: applicantEmailSubject,
          message: applicantEmailBody,
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.ok) throw new Error(data.error || "Unable to send applicant email.");

      const sentAtIso = data.sentAtIso || new Date().toISOString();
      const statusEntry = {
        status: data.status || "accepted",
        statusLabel: data.statusLabel || "Accepted by Resend",
        type: "applicant.email.accepted",
        atIso: sentAtIso,
        resendId: data.resendId || "",
        to: data.to || getApplicantEmailAddress(selected),
        subject: applicantEmailSubject.trim(),
      };
      const updates = {
        applicantEmailLastSentAt: sentAtIso,
        applicantEmailLastSentAtIso: sentAtIso,
        applicantEmailLastSubject: applicantEmailSubject.trim(),
        applicantEmailLastBodyPreview: applicantEmailBody.trim().slice(0, 300),
        applicantEmailLastResendId: data.resendId || "",
        applicantEmailLastDeliveryStatus: data.status || "accepted",
        applicantEmailLastDeliveryStatusLabel: data.statusLabel || "Accepted by Resend",
        applicantEmailLastStatusAtIso: sentAtIso,
        applicantEmailLastStatusType: "applicant.email.accepted",
        applicantEmailCount: toNumber(selected.applicantEmailCount) + 1,
        applicantEmailStatusHistory: [statusEntry, ...getApplicantEmailStatusHistory(selected)].slice(0, 20),
      };
      setSelected((prev) => (prev ? { ...prev, ...updates } : prev));
      setItems((prev) => prev.map((item) => item.id === selected.id ? { ...item, ...updates } : item));
      setApplicantEmailMessage(`Email sent to ${data.to || getApplicantEmailAddress(selected)}.`);
    } catch (error) {
      setApplicantEmailError(error instanceof Error ? error.message : "Unable to send applicant email.");
    } finally {
      setApplicantEmailBusy(false);
      setActiveAction("");
    }
  }

  async function openApplicationDocument(document: ApplicationDocument) {
    if (!selected || !document.storagePath) return;
    setBusyDocumentPath(document.storagePath);
    setDocumentOpenError("");

    try {
      const token = await firebaseAuth.currentUser?.getIdToken();
      const res = await fetch("/api/admin/application-document-url", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
        body: JSON.stringify({ collection: collectionName, id: selected.id, storagePath: document.storagePath }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.ok || !data.url) throw new Error(data.error || "Unable to open this document.");
      window.open(data.url, "_blank", "noopener,noreferrer");
    } catch (error) {
      setDocumentOpenError(error instanceof Error ? error.message : "Unable to open this document.");
    } finally {
      setBusyDocumentPath("");
    }
  }

  async function copyToClipboard(text: string) {
    await navigator.clipboard.writeText(text);
    setCheckoutMessage("Checkout link copied.");
  }

  async function copyLaundryLink(text: string) {
    await navigator.clipboard.writeText(text);
    setLaundryFinalMessage("Final balance checkout link copied.");
  }

  async function copyAdditionalPaymentLink(text: string) {
    await navigator.clipboard.writeText(text);
    setAdditionalPaymentMessage("Additional payment checkout link copied.");
  }

  async function copyReferralLink(text: string) {
    await navigator.clipboard.writeText(text);
    setReferralMessage("Referral link copied.");
  }

  async function copyQuotePromptForSelected() {
    if (!selected) return;
    setQuotePromptMessage("");
    setQuotePromptError("");
    try {
      await copyPlainTextToClipboard(buildQuotePrompt(selected));
      setQuotePromptMessage("Quote prompt copied. Paste it into ChatGPT to generate the quote recommendation.");
    } catch (error) {
      setQuotePromptError(error instanceof Error ? error.message : "Unable to copy the quote prompt.");
    }
  }

  async function createReferralLink(sendEmail = true, forceNew = false) {
    if (!selected) return;
    setReferralBusy(true);
    setActiveAction(forceNew ? "Creating another one-time family referral link..." : sendEmail ? "Creating and emailing family referral link..." : "Creating family referral link...");
    setReferralMessage("");
    setReferralError("");

    try {
      const token = await firebaseAuth.currentUser?.getIdToken();
      const res = await fetch("/api/admin/create-referral-link", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
        body: JSON.stringify({ requestId: selected.id, sendEmail, forceNew }),
      });
      const data = await res.json().catch(() => ({}));

      if (!res.ok || !data.ok) {
        throw new Error(data.error || "Unable to create referral link.");
      }

      setSelected((prev) => {
        if (!prev) return prev;
        const currentHistory = getOutgoingReferralHistory(prev);
        const nextHistoryEntry = data.historyEntry || {
          code: data.code,
          url: data.url,
          status: data.status || "Active",
          generatedAtIso: new Date().toISOString(),
        };
        const hasHistoryEntry = currentHistory.some((entry) => String(entry.code || "") === String(data.code || ""));
        const nextHistory = hasHistoryEntry ? currentHistory : [...currentHistory, nextHistoryEntry];
        return {
          ...prev,
          outgoingReferralCode: data.code,
          outgoingReferralLink: data.url,
          outgoingReferralStatus: data.status || prev.outgoingReferralStatus || "Active",
          outgoingReferralEmailSent: data.emailSent || prev.outgoingReferralEmailSent,
          outgoingReferralEmailError: data.emailWarning || "",
          outgoingReferralHistory: nextHistory,
          outgoingReferralLinkCount: nextHistory.length,
        };
      });

      setReferralMessage(data.emailWarning
        ? `Referral link ready, but email warning: ${data.emailWarning}`
        : data.emailSent
          ? forceNew
            ? "Another one-time family referral link was created and emailed to the customer."
            : "Family referral link created and emailed to the customer."
          : data.reused
            ? "Existing family referral link loaded. Copy or resend it as needed."
            : forceNew
              ? "Another one-time family referral link was created. Copy it or email it when ready."
              : "Family referral link created. Copy it or email it when ready.");
    } catch (error) {
      setReferralError(error instanceof Error ? error.message : "Unable to create referral link.");
    } finally {
      setReferralBusy(false);
      setActiveAction("");
    }
  }




  async function emailCommercialQuoteOnly() {
    if (!selected) return;
    setCommercialQuoteEmailBusy(true);
    setActiveAction("Emailing commercial quote for customer review...");
    setCommercialQuoteEmailMessage("");
    setCommercialQuoteEmailError("");

    try {
      const token = await firebaseAuth.currentUser?.getIdToken();
      const res = await fetch("/api/admin/send-commercial-quote", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
        body: JSON.stringify({ requestId: selected.id }),
      });
      const data = await res.json().catch(() => ({}));

      if (!res.ok || !data.ok) throw new Error(data.error || "Unable to email commercial quote.");

      setSelected((prev) => prev ? {
        ...prev,
        status: data.status || "Quote Sent",
        commercialQuoteStatus: data.commercialQuoteStatus || "Quote sent",
        commercialQuoteEmailSent: data.emailSent,
        commercialQuoteEmailWarning: data.emailWarning,
        commercialQuoteEmailSentAt: data.emailSent ? new Date().toISOString() : prev.commercialQuoteEmailSentAt,
      } : prev);
      setStatusValue(data.status || "Quote Sent");
      setCommercialQuoteStatus(data.commercialQuoteStatus || "Quote sent");
      setCommercialQuoteEmailMessage(data.emailWarning ? `Quote saved, but email warning: ${data.emailWarning}` : "Commercial quote emailed to the customer for review. No payment link was sent.");
    } catch (error) {
      setCommercialQuoteEmailError(error instanceof Error ? error.message : "Unable to email commercial quote.");
    } finally {
      setCommercialQuoteEmailBusy(false);
      setActiveAction("");
    }
  }

  function confirmStripeInvoiceCreation(kind: "commercial" | "family", sendEmail: boolean) {
    const action = sendEmail ? "create and email" : "create";
    const label = kind === "commercial" ? "Commercial Reset invoice" : "family invoice";
    return window.confirm(
      `Confirm ${action} ${label}?\n\nThis creates a formal Stripe invoice/PDF. Stripe invoices may cost more than a simple quick checkout link, so use this only when you intentionally need an itemized invoice record.\n\nUse Cancel if this was clicked by accident.`
    );
  }

  async function createCommercialInvoice(sendEmail: boolean) {
    if (!selected) return;
    if (!confirmStripeInvoiceCreation("commercial", sendEmail)) return;
    setCommercialInvoiceBusy(true);
    setActiveAction(sendEmail ? "Creating invoice and sending NestHelper email..." : "Creating Stripe invoice...");
    setCommercialInvoiceMessage("");
    setCommercialInvoiceError("");
    setCommercialQuoteEmailMessage("");
    setCommercialQuoteEmailError("");
    setFamilyInvoiceMessage("");
    setFamilyInvoiceError("");

    try {
      const token = await firebaseAuth.currentUser?.getIdToken();
      const res = await fetch("/api/admin/create-commercial-invoice", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
        body: JSON.stringify({
          requestId: selected.id,
          sendEmail,
          manualSalesTax: selected.service === "laundry-rescue" ? laundryManualSalesTax : undefined,
          manualSalesTaxRate: selected.service === "laundry-rescue" ? laundryManualSalesTaxRate : undefined,
          manualSalesTaxLookupZip: selected.service === "laundry-rescue" ? laundryTaxLookupZip : undefined,
        }),
      });
      const data = await res.json().catch(() => ({}));

      if (!res.ok || !data.ok) throw new Error(data.error || "Unable to create commercial invoice.");

      const nextInvoiceStatus = data.status || (sendEmail && data.emailSent ? "Invoice Link Sent" : "Invoice Created");
      setSelected((prev) => prev ? {
        ...prev,
        status: nextInvoiceStatus,
        paymentStatus: data.paymentStatus || nextInvoiceStatus,
        commercialInvoiceId: data.invoiceId,
        commercialInvoiceNumber: data.invoiceNumber,
        commercialInvoiceUrl: data.hostedInvoiceUrl,
        commercialInvoicePdf: data.invoicePdf,
        commercialInvoiceEmailSent: data.emailSent,
        commercialInvoiceEmailWarning: data.emailWarning,
        commercialInvoiceDeliveryMethod: data.deliveryMethod,
        commercialInvoiceSentAt: sendEmail && data.emailSent ? new Date().toISOString() : prev.commercialInvoiceSentAt,
      } : prev);
      setStatusValue(nextInvoiceStatus);
      if (sendEmail && data.emailSent) {
        setCommercialInvoiceMessage("Stripe invoice created and sent to the customer by NestHelper email.");
      } else if (sendEmail && data.emailWarning) {
        setCommercialInvoiceMessage(`Stripe invoice created, but customer email was not sent. ${data.emailWarning} Open or copy the invoice link below.`);
      } else {
        setCommercialInvoiceMessage("Stripe invoice created. Open or copy the hosted invoice link below.");
      }
    } catch (error) {
      setCommercialInvoiceError(error instanceof Error ? error.message : "Unable to create commercial invoice.");
    } finally {
      setCommercialInvoiceBusy(false);
      setActiveAction("");
    }
  }

  async function createFamilyInvoice(sendEmail: boolean) {
    if (!selected) return;
    if (selected.service !== "laundry-rescue" && !confirmStripeInvoiceCreation("family", sendEmail)) return;
    setFamilyInvoiceBusy(true);
    setActiveAction(
      selected.service === "laundry-rescue"
        ? sendEmail
          ? "Creating Laundry Rescue deposit checkout and sending NestHelper email..."
          : "Creating Laundry Rescue deposit checkout..."
        : sendEmail
          ? "Creating family invoice and sending NestHelper email..."
          : "Creating family Stripe invoice..."
    );
    setFamilyInvoiceMessage("");
    setFamilyInvoiceError("");

    try {
      const token = await firebaseAuth.currentUser?.getIdToken();
      const res = await fetch("/api/admin/create-family-invoice", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
        body: JSON.stringify({
          requestId: selected.id,
          sendEmail,
          manualSalesTax: selected.service === "laundry-rescue" ? laundryManualSalesTax : undefined,
          manualSalesTaxRate: selected.service === "laundry-rescue" ? laundryManualSalesTaxRate : undefined,
          manualSalesTaxLookupZip: selected.service === "laundry-rescue" ? laundryTaxLookupZip : undefined,
        }),
      });
      const data = await res.json().catch(() => ({}));

      if (!res.ok || !data.ok) throw new Error(data.error || "Unable to create family invoice.");

      const isLaundryDepositCheckout = Boolean(data.isLaundryDepositCheckout);
      const nextInvoiceStatus = data.status || (sendEmail && data.emailSent ? "Invoice Link Sent" : "Invoice Created");
      setSelected((prev) => prev ? {
        ...prev,
        status: nextInvoiceStatus,
        paymentStatus: data.paymentStatus || nextInvoiceStatus,
        laundryPaymentStatus: isLaundryDepositCheckout ? (data.paymentStatus || nextInvoiceStatus) : prev.laundryPaymentStatus,
        checkoutUrl: isLaundryDepositCheckout ? data.hostedInvoiceUrl : prev.checkoutUrl,
        checkoutSessionId: isLaundryDepositCheckout ? data.invoiceId : prev.checkoutSessionId,
        familyInvoiceId: data.invoiceId,
        familyInvoiceNumber: data.invoiceNumber,
        familyInvoiceUrl: data.hostedInvoiceUrl,
        familyInvoicePdf: data.invoicePdf,
        familyInvoiceEmailSent: data.emailSent,
        familyInvoiceEmailWarning: data.emailWarning,
        familyInvoiceDeliveryMethod: data.deliveryMethod,
        familyInvoiceAmountDue: data.amountDueCents ?? prev.familyInvoiceAmountDue,
        familyInvoiceServiceId: data.serviceId ?? prev.familyInvoiceServiceId,
        familyInvoiceServiceTitle: data.serviceTitle ?? prev.familyInvoiceServiceTitle,
        familyInvoiceDiscountAmount: data.discountAmount ?? prev.familyInvoiceDiscountAmount,
        familyInvoiceDiscountLabel: data.discountLabel ?? prev.familyInvoiceDiscountLabel,
        familyInvoiceCreatedAt: data.createdAtIso ?? prev.familyInvoiceCreatedAt,
        familyInvoiceServicePeriodLabel: data.servicePeriodLabel || prev.familyInvoiceServicePeriodLabel,
        familyInvoiceSentAt: sendEmail && data.emailSent ? new Date().toISOString() : prev.familyInvoiceSentAt,
      } : prev);
      setStatusValue(nextInvoiceStatus);
      if (isLaundryDepositCheckout && sendEmail && data.emailSent) {
        setFamilyInvoiceMessage("Laundry Rescue deposit checkout created and sent to the customer. Stripe will collect the final-balance choice: auto-charge or a final payment link before delivery.");
      } else if (isLaundryDepositCheckout && sendEmail && data.emailWarning) {
        setFamilyInvoiceMessage(`Laundry deposit checkout created, but customer email was not sent. ${data.emailWarning} Open or copy the checkout link below.`);
      } else if (isLaundryDepositCheckout) {
        setFamilyInvoiceMessage("Laundry Rescue deposit checkout created. Open or copy the checkout link below. Customer will choose auto-charge or a final payment link before delivery in Stripe.");
      } else if (sendEmail && data.emailSent) {
        setFamilyInvoiceMessage("Family Stripe invoice created and sent to the customer by NestHelper email.");
      } else if (sendEmail && data.emailWarning) {
        setFamilyInvoiceMessage(`Family invoice created, but customer email was not sent. ${data.emailWarning} Open or copy the invoice link below.`);
      } else {
        setFamilyInvoiceMessage("Family Stripe invoice created. Open or copy the hosted invoice link below.");
      }
    } catch (error) {
      setFamilyInvoiceError(error instanceof Error ? error.message : "Unable to create family invoice.");
    } finally {
      setFamilyInvoiceBusy(false);
      setActiveAction("");
    }
  }

  async function createPaymentLink(sendEmail: boolean) {
    if (!selected) return;
    const useCustomInitial = checkoutMode === "custom";
    const checkoutServiceKey = getApprovedCheckoutServiceKey(selected);
    setCheckoutBusy(true);
    setActiveAction(sendEmail ? "Creating and emailing smart checkout link..." : "Creating smart checkout link only...");
    setCheckoutMessage("");
    setCheckoutError("");
    setCommercialInvoiceMessage("");
    setCommercialInvoiceError("");
    setCommercialQuoteEmailMessage("");
    setCommercialQuoteEmailError("");
    setFamilyInvoiceMessage("");
    setFamilyInvoiceError("");

    try {
      const token = await firebaseAuth.currentUser?.getIdToken();
      const res = await fetch("/api/admin/create-payment-link", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
        body: JSON.stringify({
          requestId: selected.id,
          mode: useCustomInitial ? "standard" : checkoutMode,
          sendEmail,
          customInitial: useCustomInitial,
          customAmount: useCustomInitial ? toNumber(customInitialAmount) : undefined,
          customTitle: useCustomInitial ? customInitialTitle : undefined,
          customNote: useCustomInitial ? customInitialNote : undefined,
          includeQuoteBreakdown: checkoutServiceKey === "commercial-reset" && useCustomInitial ? includeCommercialQuoteBreakdown : undefined,
          includeFamilyBreakdown: checkoutServiceKey !== "commercial-reset" ? includeFamilyPaymentBreakdown : undefined,
          manualSalesTax: checkoutServiceKey === "laundry-rescue" ? laundryManualSalesTax : undefined,
          manualSalesTaxRate: checkoutServiceKey === "laundry-rescue" ? laundryManualSalesTaxRate : undefined,
          manualSalesTaxLookupZip: checkoutServiceKey === "laundry-rescue" ? laundryTaxLookupZip : undefined,
        }),
      });
      const data = await res.json().catch(() => ({}));

      if (!res.ok || !data.ok) {
        throw new Error(data.error || "Unable to create smart checkout link.");
      }

      setSelected((prev) => prev ? {
        ...prev,
        checkoutUrl: data.url,
        smartCheckoutUrl: data.smartCheckoutUrl || data.url,
        stripeCheckoutUrl: data.stripeCheckoutUrl || prev.stripeCheckoutUrl,
        checkoutSessionId: data.sessionId,
        status: checkoutServiceKey === "laundry-rescue" ? "Deposit Checkout Sent" : "Checkout Sent",
        paymentStatus: checkoutServiceKey === "laundry-rescue" ? "Deposit Checkout Sent" : "Checkout Sent",
        checkoutIncludedQuoteBreakdown: data.includedQuoteBreakdown ?? prev.checkoutIncludedQuoteBreakdown,
        checkoutIncludedFamilyBreakdown: data.includedFamilyBreakdown ?? prev.checkoutIncludedFamilyBreakdown,
        checkoutAmountSubtotal: data.checkoutSnapshot?.amountSubtotal ?? prev.checkoutAmountSubtotal,
        checkoutAmountSubtotalCents: data.checkoutSnapshot?.amountSubtotalCents ?? prev.checkoutAmountSubtotalCents,
        checkoutTaxAmount: data.checkoutSnapshot?.taxAmount ?? prev.checkoutTaxAmount,
        checkoutTaxAmountCents: data.checkoutSnapshot?.taxAmountCents ?? prev.checkoutTaxAmountCents,
        checkoutAmountTotal: data.checkoutSnapshot?.amountTotal ?? prev.checkoutAmountTotal,
        checkoutAmountTotalCents: data.checkoutSnapshot?.amountTotalCents ?? prev.checkoutAmountTotalCents,
        checkoutServiceId: data.checkoutSnapshot?.serviceId ?? prev.checkoutServiceId,
        checkoutServiceTitle: data.checkoutSnapshot?.serviceTitle ?? prev.checkoutServiceTitle,
        checkoutDiscountAmount: data.checkoutSnapshot?.discountAmount ?? prev.checkoutDiscountAmount,
        checkoutDiscountLabel: data.checkoutSnapshot?.discountLabel ?? prev.checkoutDiscountLabel,
        checkoutCreatedAt: data.checkoutSnapshot?.createdAtIso ?? prev.checkoutCreatedAt,
        checkoutEmailSent: data.emailSent ?? prev.checkoutEmailSent,
      } : prev);
      setStatusValue(checkoutServiceKey === "laundry-rescue" ? "Deposit Checkout Sent" : "Checkout Sent");
      const commercialBreakdownNotice = checkoutServiceKey === "commercial-reset" && useCustomInitial && sendEmail
        ? data.includedQuoteBreakdown
          ? " Saved quote summary was included in the customer email."
          : includeCommercialQuoteBreakdown
            ? " No saved commercial quote summary was found, so the email only includes the payment link and notes. Save the quote builder draft first if you want the breakdown included."
            : " Quote summary was not included because the checkbox was off."
        : "";
      const familyBreakdownNotice = checkoutServiceKey !== "commercial-reset" && sendEmail
        ? data.includedFamilyBreakdown
          ? " Saved customer payment summary was included in the customer email."
          : includeFamilyPaymentBreakdown
            ? " No saved customer payment summary was found, so the email only includes the payment link and notes. Save the Draft Estimate Builder first if you want it included."
            : " Customer payment summary was not included because the checkbox was off."
        : "";
      const laundryDepositNotice = checkoutServiceKey === "laundry-rescue"
        ? laundryManualSalesTax && laundryTaxRateNumber > 0 ? ` Stripe checkout will add manual WA sales tax at ${laundryManualSalesTaxRate}% to the non-refundable intro minimum and ask the customer to choose auto-charge or a final payment link before delivery for the final laundry balance.` : " Stripe checkout will collect the non-refundable intro minimum without sales tax. If sales tax is missed here, the final-balance tool can add a one-time tax catch-up when manual tax is turned on."
        : "";
      setCheckoutMessage(data.emailError || (data.emailSent ? `Smart checkout link created and emailed to the customer.${commercialBreakdownNotice}${familyBreakdownNotice}${laundryDepositNotice}` : `Smart checkout link created. Copy it and send it manually.${commercialBreakdownNotice}${familyBreakdownNotice}${laundryDepositNotice}`));
    } catch (error) {
      setCheckoutError(error instanceof Error ? error.message : "Unable to create smart checkout link.");
    } finally {
      setCheckoutBusy(false);
      setActiveAction("");
    }
  }

  async function recoverCheckoutSnapshot() {
    if (!selected) return;
    if (!selected.checkoutSessionId) {
      setCheckoutSnapshotError("This older checkout does not have a saved Stripe session ID to recover.");
      return;
    }

    setCheckoutSnapshotBusy(true);
    setActiveAction("Recovering checkout amount from Stripe...");
    setCheckoutSnapshotMessage("");
    setCheckoutSnapshotError("");

    try {
      const token = await firebaseAuth.currentUser?.getIdToken();
      if (!token) throw new Error("Admin session expired. Please sign in again.");

      const res = await fetch("/api/admin/recover-checkout-snapshot", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
        body: JSON.stringify({ requestId: selected.id }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.ok) {
        throw new Error(data.error || "Unable to recover the checkout amount from Stripe.");
      }

      const snapshot = data.checkoutSnapshot || {};
      const updates: Partial<AdminDoc> = {
        checkoutAmountSubtotal: snapshot.amountSubtotal,
        checkoutAmountSubtotalCents: snapshot.amountSubtotalCents,
        checkoutTaxAmount: snapshot.taxAmount,
        checkoutTaxAmountCents: snapshot.taxAmountCents,
        checkoutAmountTotal: snapshot.amountTotal,
        checkoutAmountTotalCents: snapshot.amountTotalCents,
        checkoutServiceId: snapshot.serviceId,
        checkoutServiceTitle: snapshot.serviceTitle,
        checkoutDiscountAmount: snapshot.discountAmount,
        checkoutDiscountLabel: snapshot.discountLabel,
        checkoutAmountSnapshotSessionId: snapshot.sessionId,
        checkoutAmountSnapshotVersion: 1,
      };

      setSelected((prev) => prev ? { ...prev, ...updates } : prev);
      setItems((prev) => prev.map((item) => item.id === selected.id ? { ...item, ...updates } : item));
      setCheckoutSnapshotMessage(`Recovered ${formatMoney(toNumber(snapshot.amountTotal))} from the saved Stripe checkout session.`);
    } catch (error) {
      setCheckoutSnapshotError(error instanceof Error ? error.message : "Unable to recover the checkout amount from Stripe.");
    } finally {
      setCheckoutSnapshotBusy(false);
      setActiveAction("");
    }
  }

  async function createLaundryFinalBalance(sendEmail: boolean) {
    if (!selected) return;
    const useAutoCharge = Boolean(selected.laundryAutoChargeAuthorized && selected.laundryFinalPaymentCollectionMethod === "auto_charge");
    setLaundryFinalBusy(true);
    setActiveAction(useAutoCharge ? "Creating itemized laundry invoice and auto-charging saved card..." : sendEmail ? "Creating and emailing the stable Laundry Rescue final payment link..." : "Creating the stable Laundry Rescue final payment link...");
    setLaundryFinalMessage("");
    setLaundryFinalError("");

    try {
      const token = await firebaseAuth.currentUser?.getIdToken();
      const res = await fetch("/api/admin/create-laundry-final-balance", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
        body: JSON.stringify({
          requestId: selected.id,
          dryWeightLbs: toNumber(laundryDryWeightLbs),
          ratePerLb: toNumber(laundryRatePerLb),
          addOnsAmount: toNumber(laundryAddOnsAmount),
          depositCredit: toNumber(laundryDepositCredit),
          finalBalanceNote: laundryFinalNote,
          sendEmail,
          manualSalesTax: laundryManualSalesTax,
          manualSalesTaxRate: laundryManualSalesTaxRate,
          manualSalesTaxLookupZip: laundryTaxLookupZip,
        }),
      });
      const data = await res.json().catch(() => ({}));

      if (!res.ok || !data.ok) {
        throw new Error(data.error || "Unable to create the Laundry Rescue final balance payment.");
      }

      setSelected((prev) => prev ? {
        ...prev,
        status: data.noBalanceDue ? "Fully Paid" : (data.status || (useAutoCharge ? "Final Invoice Sent" : "Final Payment Link Sent")),
        paymentStatus: data.noBalanceDue ? "Final Balance Paid" : (data.paymentStatus || (useAutoCharge ? "Final Invoice Sent" : "Final Payment Link Sent")),
        laundryPaymentStatus: data.noBalanceDue ? "Final Balance Paid" : (data.paymentStatus || (useAutoCharge ? "Final Invoice Sent" : "Final Payment Link Sent")),
        laundryFinalInvoiceUrl: data.invoiceUrl || prev.laundryFinalInvoiceUrl,
        laundryFinalInvoicePdf: data.invoicePdf || prev.laundryFinalInvoicePdf,
        laundryFinalInvoiceId: data.invoiceId || prev.laundryFinalInvoiceId,
        laundryFinalInvoiceNumber: data.invoiceNumber || prev.laundryFinalInvoiceNumber,
        laundryDepositTaxAlreadyCollected: data.depositTaxAlreadyCollected ?? prev.laundryDepositTaxAlreadyCollected,
        laundryDepositTaxCollectedAmount: data.depositTaxCollectedAmount ?? prev.laundryDepositTaxCollectedAmount,
        laundryDepositTaxCatchUpAmount: data.depositTaxCatchUpAmount ?? prev.laundryDepositTaxCatchUpAmount,
        laundryDepositTaxCatchUpRequired: data.depositTaxCatchUpRequired ?? prev.laundryDepositTaxCatchUpRequired,
        laundryFinalCheckoutUrl: data.url || data.invoiceUrl || prev.laundryFinalCheckoutUrl,
        laundryFinalCheckoutSessionId: data.checkoutSessionId || data.sessionId || prev.laundryFinalCheckoutSessionId,
        laundryFinalInvoiceStatus: data.autoChargeSucceeded ? "paid" : prev.laundryFinalInvoiceStatus,
        laundryFinalInvoiceAmountDue: typeof data.balanceDue === "number" ? Math.round(data.balanceDue * 100) : prev.laundryFinalInvoiceAmountDue,
        laundryFinalInvoiceAmountPaid: typeof data.amountPaid === "number" ? Math.round(data.amountPaid * 100) : prev.laundryFinalInvoiceAmountPaid,
        laundryDryWeightLbs: toNumber(laundryDryWeightLbs),
        laundryRatePerLb: toNumber(laundryRatePerLb),
        laundryAddOnsAmount: toNumber(laundryAddOnsAmount),
        laundryDepositCredit: toNumber(laundryDepositCredit),
        laundrySubtotal,
        laundryBalanceDue,
      } : prev);
      setStatusValue(data.noBalanceDue ? "Fully Paid" : (data.status || (useAutoCharge ? "Final Invoice Sent" : "Final Payment Link Sent")));
      setLaundryFinalMessage(
        data.emailError ||
        data.message ||
        (data.autoChargeSucceeded
          ? "Final balance invoice created and the saved payment method was charged. The request is now final-balance paid."
          : data.autoCharge
            ? "Final balance invoice was created and sent to Stripe for auto-charge. Check the invoice status before delivery."
            : data.emailSent
              ? "The stable NestHelper final balance link was created and emailed to the customer."
              : "The stable NestHelper final balance link was created. Copy it and send it manually.")
      );
    } catch (error) {
      setLaundryFinalError(error instanceof Error ? error.message : "Unable to create the Laundry Rescue final balance payment.");
    } finally {
      setLaundryFinalBusy(false);
      setActiveAction("");
    }
  }

  async function createAdditionalPayment(sendEmail: boolean) {
    if (!selected) return;
    setAdditionalPaymentBusy(true);
    setActiveAction(sendEmail ? "Creating and emailing additional payment link..." : "Creating additional payment link only...");
    setAdditionalPaymentMessage("");
    setAdditionalPaymentError("");

    try {
      const token = await firebaseAuth.currentUser?.getIdToken();
      const res = await fetch("/api/admin/create-additional-payment-link", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
        body: JSON.stringify({
          requestId: selected.id,
          amount: toNumber(additionalPaymentAmount),
          reason: additionalPaymentReason,
          note: additionalPaymentNote,
          sendEmail,
        }),
      });
      const data = await res.json().catch(() => ({}));

      if (!res.ok || !data.ok) {
        throw new Error(data.error || "Unable to create additional payment link.");
      }

      setSelected((prev) => prev ? {
        ...prev,
        status: "Additional Payment Sent",
        paymentStatus: "Additional Payment Sent",
        additionalPaymentStatus: "Additional Payment Sent",
        additionalPaymentAmount: toNumber(additionalPaymentAmount),
        additionalPaymentReason,
        additionalPaymentNote,
        additionalPaymentCheckoutUrl: data.url || prev.additionalPaymentCheckoutUrl,
        additionalPaymentCheckoutSessionId: data.sessionId || prev.additionalPaymentCheckoutSessionId,
      } : prev);
      setStatusValue("Additional Payment Sent");
      setAdditionalPaymentMessage(data.emailError || (data.emailSent ? "Additional payment link created and emailed to the customer." : "Additional payment link created. Copy it and send it manually."));
    } catch (error) {
      setAdditionalPaymentError(error instanceof Error ? error.message : "Unable to create additional payment link.");
    } finally {
      setAdditionalPaymentBusy(false);
      setActiveAction("");
    }
  }

  async function saveCommercialQuote() {
    if (!selected) return;
    setCommercialQuoteBusy(true);
    setActiveAction("Saving commercial quote details...");
    setCommercialQuoteMessage("");
    setCommercialQuoteError("");

    try {
      const token = await firebaseAuth.currentUser?.getIdToken();
      const res = await fetch("/api/admin/update-commercial-quote", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
        body: JSON.stringify({
          requestId: selected.id,
          quoteStatus: commercialQuoteStatus,
          quoteType: commercialQuoteType,
          initialAmount: toNumber(commercialInitialAmount),
          additionalAmount: toNumber(commercialAdditionalAmount),
          customerQuoteNote: commercialCustomerQuoteNote,
          internalQuoteNotes: commercialInternalQuoteNotes,
        }),
      });
      const data = await res.json().catch(() => ({}));

      if (!res.ok || !data.ok) {
        throw new Error(data.error || "Unable to save commercial quote details.");
      }

      setSelected((prev) => prev ? {
        ...prev,
        status: data.mappedStatus || prev.status,
        commercialQuoteStatus,
        commercialQuoteType,
        commercialInitialAmount: toNumber(commercialInitialAmount),
        commercialAdditionalAmount: toNumber(commercialAdditionalAmount),
        commercialCustomerQuoteNote,
        commercialInternalQuoteNotes,
      } : prev);
      if (data.mappedStatus) setStatusValue(data.mappedStatus);
      setCommercialQuoteMessage("Saved. Next: use the amount buttons to fill the payment section, then create/email the Stripe link.");
    } catch (error) {
      setCommercialQuoteError(error instanceof Error ? error.message : "Unable to save commercial quote details.");
    } finally {
      setCommercialQuoteBusy(false);
      setActiveAction("");
    }
  }

  function applyCommercialInitialToCheckout() {
    setCheckoutMode("custom");
    setCustomInitialAmount(commercialInitialAmount);
    setCustomInitialTitle(commercialQuoteType === "Short-term rental turnover" ? "Short-Term Rental Turnover approved quote" : commercialQuoteType === "Recurring monthly plan" ? "Commercial Reset recurring plan" : "Commercial Reset approved quote");
    setCustomInitialNote(commercialCustomerQuoteNote || "Approved Commercial Reset quote. Any added scope or specialty add-ons will be reviewed before an additional payment is requested.");
    setCheckoutMessage("Commercial amount copied below. Next: review the first payment link section and create/email the Stripe link.");
  }

  function applyCommercialQuoteBuilderFirstPayment(amount: number, title: string, note: string) {
    setCheckoutMode("custom");
    setCustomInitialAmount(String(amount || 0));
    setCustomInitialTitle(title || "Commercial Reset approved quote");
    setCustomInitialNote(note || "Approved Commercial Reset quote. Any added scope or specialty add-ons will be reviewed before an additional payment is requested.");
    setCommercialInitialAmount(String(amount || 0));
    setCheckoutMessage("Quote builder amount copied below. Next: create/email the Stripe first payment link.");
  }

  function applyCommercialAdditionalToPayment() {
    setAdditionalPaymentAmount(commercialAdditionalAmount);
    setAdditionalPaymentReason("Commercial approved add-on / additional scope");
    setAdditionalPaymentNote(commercialCustomerQuoteNote || "Approved commercial add-on or additional scope reviewed with the customer.");
    setAdditionalPaymentMessage("Commercial later/add-on amount copied below. Use it only after the customer approves the extra scope.");
  }

  function applyCommercialQuoteBuilderAdditionalPayment(amount: number, note: string) {
    setAdditionalPaymentAmount(String(amount || 0));
    setCommercialAdditionalAmount(String(amount || 0));
    setAdditionalPaymentReason("Commercial approved add-on / additional scope");
    setAdditionalPaymentNote(note || "Approved commercial add-on or additional scope reviewed with the customer.");
    setAdditionalPaymentMessage("Quote builder later/add-on amount copied below. Use it only after the customer approves the extra scope.");
  }

  const showPaymentActions = enablePaymentActions && collectionName === "serviceRequests" && selected;
  const showCustomerStatusActions = collectionName === "serviceRequests" && selected;
  const showApplicationOnboardingPanel = Boolean(selected && ["helperApplications", "partnerApplications"].includes(collectionName));
  const selectedApplicationDocuments = getApplicationDocuments(selected);
  const selectedLaundryFinalPaymentStatus = String(selected?.laundryPaymentStatus || selected?.paymentStatus || selected?.status || "");
  const laundryAutoChargeAuthorized = Boolean(
    selected?.service === "laundry-rescue" &&
    selected?.laundryAutoChargeAuthorized &&
    selected?.laundryFinalPaymentCollectionMethod === "auto_charge"
  );
  const laundryAutoChargeReady = Boolean(
    laundryAutoChargeAuthorized &&
    (selected?.laundryAutoChargeReady || selected?.laundryAutoChargePaymentMethodId)
  );
  const laundryFinalAlreadyPaid = Boolean(
    selected?.service === "laundry-rescue" &&
    (
      selectedLaundryFinalPaymentStatus.includes("Final Balance Paid") ||
      selectedLaundryFinalPaymentStatus.includes("Fully Paid") ||
      String(selected?.laundryFinalInvoiceStatus || "").toLowerCase() === "paid"
    )
  );
  const showLaundryFinalBalance = showPaymentActions && selected?.service === "laundry-rescue";
  const selectedIsCommercial = isCommercialRequest(selected);
  const selectedServiceKey = selected ? getApprovedCheckoutServiceKey(selected) : "";
  const selectedRequiresReviewedCheckoutAmount = ["whole-home-reset", "specific-area-reset", "move-out-cleaning", "move-prep-home-reset"].includes(selectedServiceKey);
  const isCustomCheckoutMode = checkoutMode === "custom";
  const hasSavedCommercialQuoteBreakdown = Boolean(selected?.commercialQuoteBreakdown?.customerBreakdownText);
  const hasSavedFamilyPaymentBreakdown = Boolean(selected?.familyPaymentBreakdown?.customerBreakdownText);
  const showCommercialQuotePanel = showPaymentActions && selectedIsCommercial;
  const showFamilyPaymentBreakdownPanel = showPaymentActions && !selectedIsCommercial;
  const showFamilyReferralPanel = showPaymentActions && !selectedIsCommercial;
  const showReviewRequestPanel = Boolean(showPaymentActions);
  const selectedIsFamilyReferralEligible = isFamilyReferralEligibleRequest(selected);
  const selectedCanGenerateReferral = Boolean(selectedIsFamilyReferralEligible && isCompletedRequest(selected));
  const selectedAvailableCustomerCredits = getAvailableCustomerCreditsForRequest(selected, customerCredits);
  const selectedAvailableCustomerCreditTotal = getAvailableCustomerCreditTotal(selectedAvailableCustomerCredits);
  const selectedOutgoingReferralHistory = getOutgoingReferralHistory(selected);
  const selectedCheckoutSubtotal = selected
    ? toNumber(selected.checkoutAmountSubtotalCents) > 0
      ? centsToDollars(selected.checkoutAmountSubtotalCents)
      : toNumber(selected.checkoutAmountSubtotal)
    : 0;
  const selectedCheckoutTaxAmount = selected
    ? toNumber(selected.checkoutTaxAmountCents) > 0
      ? centsToDollars(selected.checkoutTaxAmountCents)
      : toNumber(selected.checkoutTaxAmount)
    : 0;
  const selectedCheckoutTotal = selected
    ? toNumber(selected.checkoutAmountTotalCents) > 0
      ? centsToDollars(selected.checkoutAmountTotalCents)
      : toNumber(selected.checkoutAmountTotal)
    : 0;
  const selectedCheckoutLegacyAmount = selectedCheckoutTotal <= 0 && selected
    ? selectedServiceKey === "laundry-rescue"
      ? toNumber(selected.laundryDepositExpectedAmountCents) > 0
        ? centsToDollars(selected.laundryDepositExpectedAmountCents)
        : toNumber(selected.laundryDepositExpectedAmount)
      : toNumber(selected.customInitialAmountCents) > 0
        ? centsToDollars(selected.customInitialAmountCents)
        : toNumber(selected.customInitialAmount)
    : 0;
  const selectedCheckoutServiceTitle = selected
    ? String(selected.checkoutServiceTitle || selected.customInitialTitle || getAdminDisplayServiceLook(selected).label || "NestHelper service")
    : "";
  const selectedCheckoutDiscountAmount = toNumber(selected?.checkoutDiscountAmount);
  const selectedCheckoutDiscountLabel = String(selected?.checkoutDiscountLabel || "Discount / credit");
  const anyActionBusy = checkoutBusy || checkoutSnapshotBusy || commercialInvoiceBusy || commercialQuoteEmailBusy || familyInvoiceBusy || statusBusy || laundryFinalBusy || additionalPaymentBusy || commercialQuoteBusy || referralBusy || applicationOnboardingBusy || requestNotesBusy || repeatLaundryBusy || followUpBusy || applicantEmailBusy || Boolean(busyDocumentPath);

  return (
    <section className="space-y-5">
      <div className="rounded-3xl border border-[#eadfc8] bg-white p-4 shadow-sm sm:p-5">
        <div className="flex flex-col gap-4 lg:flex-row lg:items-end lg:justify-between">
          <div>
            <p className="text-sm font-bold uppercase tracking-[0.2em] text-[#b98a2f]">Admin</p>
            <h2 className="text-3xl font-bold text-[#075c58]">{title}</h2>
            <p className="mt-1 text-slate-600">
              Showing <span className="font-black text-[#075c58]">{pageFirstRecord}-{pageLastRecord}</span> of <span className="font-black text-[#075c58]">{filtered.length}</span> matching records · <span className="font-black">{items.length}</span> total
              {activeFilterCount > 0 ? ` · ${activeFilterCount} filter${activeFilterCount === 1 ? "" : "s"} on` : ""}
            </p>
          </div>
          <div className="flex w-full flex-col gap-2 lg:max-w-xl">
            <div className="flex flex-col gap-2 sm:flex-row">
              <input
                value={filter}
                onChange={(e) => setFilter(e.target.value)}
                placeholder="Search name, phone, city, notes..."
                className="min-h-12 w-full rounded-2xl border border-[#eadfc8] bg-white px-4 py-3 shadow-sm outline-none focus:border-[#075c58] focus:ring-4 focus:ring-[#075c58]/15"
              />
              <button
                type="button"
                onClick={() => setFiltersOpen((prev) => !prev)}
                className={getAdminActionClass(activeFilterCount ? "secondary" : "quiet")}
              >
                Filters{activeFilterCount ? ` (${activeFilterCount})` : ""}
              </button>
              {activeFilterCount > 0 && (
                <button type="button" onClick={clearAllFilters} className={getAdminActionClass("quiet")}>Clear</button>
              )}
            </div>
          </div>
        </div>

        {collectionName === "serviceRequests" && (
          <div className="mt-4 rounded-3xl border border-[#eadfc8] bg-[#fbf6ea] p-3 sm:p-4">
            <div className="flex flex-col gap-1 sm:flex-row sm:items-end sm:justify-between">
              <div>
                <p className="text-xs font-black uppercase tracking-[0.16em] text-slate-500">Work queue</p>
                <p className="mt-1 text-sm font-semibold text-slate-600">Showing active records by default. Archived and canceled leads stay saved under Closed or All.</p>
              </div>
              {queueFilter !== "all" && (
                <button type="button" onClick={() => setQueueFilter("all")} className={getAdminActionClass("quiet")}>Show all records</button>
              )}
            </div>
            <div className="mt-3 grid grid-cols-2 gap-2 sm:grid-cols-3 lg:grid-cols-5 xl:grid-cols-9">
              {ADMIN_QUEUE_OPTIONS.map((option) => {
                const active = queueFilter === option.key;
                return (
                  <button
                    key={option.key}
                    type="button"
                    onClick={() => setQueueFilter(option.key)}
                    className={`rounded-2xl border px-3 py-3 text-left shadow-sm transition hover:-translate-y-0.5 focus:outline-none focus:ring-4 focus:ring-[#075c58]/15 ${active ? option.accent + " ring-2 ring-[#075c58]/25" : "border-[#eadfc8] bg-white text-slate-700"}`}
                    title={`Show ${option.label}`}
                  >
                    <span className="block text-lg font-black leading-none">{queueCounts[option.key] || 0}</span>
                    <span className="mt-1 block text-[11px] font-black uppercase tracking-wide">{option.label}</span>
                    <span className="mt-1 block text-[10px] font-semibold opacity-80">{option.helper}</span>
                  </button>
                );
              })}
            </div>
          </div>
        )}

        {collectionName === "serviceRequests" && (
          <div className="mt-4">
            <p className="text-xs font-black uppercase tracking-[0.16em] text-slate-500">Quick service filter</p>
            <ServiceLegend
              activeServiceFilter={serviceFilter}
              onToggleServiceFilter={(key) => setServiceFilter((prev) => prev === key ? "" : key)}
              counts={serviceCounts}
            />
          </div>
        )}

        {filtersOpen && (
          <div className="mt-4 grid gap-3 rounded-3xl border border-[#eadfc8] bg-[#fbf6ea] p-4 md:grid-cols-2 xl:grid-cols-5">
            <label className="grid gap-2 text-sm font-bold text-slate-700">
              Status
              <select value={statusFilter} onChange={(e) => setStatusFilter(e.target.value)} className="min-h-12 rounded-2xl border border-[#eadfc8] bg-white px-4 py-3 font-bold text-[#075c58] outline-none focus:border-[#075c58]">
                <option value="all">All statuses</option>
                {availableStatuses.map((status) => <option key={status} value={status}>{status}</option>)}
              </select>
            </label>
            {collectionName === "serviceRequests" && (
              <label className="grid gap-2 text-sm font-bold text-slate-700">
                Payment
                <select value={paymentFilter} onChange={(e) => setPaymentFilter(e.target.value)} className="min-h-12 rounded-2xl border border-[#eadfc8] bg-white px-4 py-3 font-bold text-[#075c58] outline-none focus:border-[#075c58]">
                  <option value="all">All payment states</option>
                  <option value="unpaid">No payment sent/paid yet</option>
                  <option value="sent">Checkout or invoice sent</option>
                  <option value="paid">Paid</option>
                  <option value="refund">Refund / credit mentioned</option>
                </select>
              </label>
            )}
            {collectionName === "serviceRequests" && (
              <label className="grid gap-2 text-sm font-bold text-slate-700">
                Referrals
                <select value={referralFilter} onChange={(e) => setReferralFilter(e.target.value)} className="min-h-12 rounded-2xl border border-[#eadfc8] bg-white px-4 py-3 font-bold text-[#075c58] outline-none focus:border-[#075c58]">
                  <option value="all">All referral states</option>
                  <option value="any">Has referral activity</option>
                  <option value="outgoing">Outgoing share links</option>
                  <option value="incoming">Referred-family requests</option>
                  <option value="credit">Reward / credit activity</option>
                  <option value="available-credit">Available credit noted</option>
                </select>
              </label>
            )}
            {collectionName === "serviceRequests" && (
              <label className="grid gap-2 text-sm font-bold text-slate-700">
                Promo / credits
                <select value={promoFilter} onChange={(e) => setPromoFilter(e.target.value)} className="min-h-12 rounded-2xl border border-[#eadfc8] bg-white px-4 py-3 font-bold text-[#075c58] outline-none focus:border-[#075c58]">
                  <option value="all">All promo states</option>
                  <option value="any">Any promo / discount / credit</option>
                  <option value="promo-code">Has promo code</option>
                  <option value="founding-beta">Internal discount / promo</option>
                  <option value="referral-credit">Referral credit</option>
                  <option value="customer-credit">Saved customer credit</option>
                  <option value="discount">Discount line</option>
                </select>
              </label>
            )}
            <label className="grid gap-2 text-sm font-bold text-slate-700">
              Date created
              <select value={dateFilter} onChange={(e) => setDateFilter(e.target.value)} className="min-h-12 rounded-2xl border border-[#eadfc8] bg-white px-4 py-3 font-bold text-[#075c58] outline-none focus:border-[#075c58]">
                <option value="all">Any time</option>
                <option value="today">Today</option>
                <option value="7d">Last 7 days</option>
                <option value="30d">Last 30 days</option>
              </select>
            </label>
          </div>
        )}
      </div>

      <AdminActionFeedback
        busy={anyActionBusy}
        activeAction={activeAction}
        messages={[statusMessage, checkoutMessage, commercialInvoiceMessage, commercialQuoteEmailMessage, familyInvoiceMessage, laundryFinalMessage, additionalPaymentMessage, commercialQuoteMessage, referralMessage, requestNotesMessage, repeatLaundryMessage, followUpMessage, applicantEmailMessage]}
        warnings={[statusWarning]}
        errors={[statusError, checkoutError, commercialInvoiceError, commercialQuoteEmailError, familyInvoiceError, laundryFinalError, additionalPaymentError, commercialQuoteError, referralError, requestNotesError, repeatLaundryError, followUpError, applicantEmailError]}
      />

      <div className="flex flex-col gap-3 rounded-3xl border border-[#eadfc8] bg-white p-4 shadow-sm sm:flex-row sm:items-center sm:justify-between">
        <div>
          <p className="text-xs font-black uppercase tracking-[0.16em] text-slate-500">List view</p>
          <p className="mt-1 text-sm font-semibold text-slate-600">
            {pageSize === "all" ? `Showing all ${filtered.length} matching records.` : `Showing ${pageFirstRecord}-${pageLastRecord} of ${filtered.length} matching records.`}
          </p>
        </div>
        <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-end">
          <details className="rounded-2xl border border-[#eadfc8] bg-white px-3 py-2 text-sm font-bold text-slate-700 shadow-sm">
            <summary className="cursor-pointer list-none text-[#075c58]">Export list</summary>
            <div className="mt-3 grid gap-2 sm:min-w-[220px]">
              <button
                type="button"
                onClick={() => printAdminRecords(collectionName, title, filtered)}
                disabled={!filtered.length}
                className={getAdminActionClass("quiet")}
                title="Print the full details for every record currently matching your filters."
              >
                Print filtered
              </button>
              <button
                type="button"
                onClick={() => downloadTextFile(getFilteredCsvFilename(title), getAdminCsvExport(collectionName, filtered), "text/csv;charset=utf-8")}
                disabled={!filtered.length}
                className={getAdminActionClass("quiet")}
                title="Download the currently filtered list as a spreadsheet-friendly CSV."
              >
                Download filtered CSV
              </button>

              {collectionName === "serviceRequests" && (
                <div className="mt-2 grid gap-2 border-t border-[#eadfc8] pt-3">
                  <p className="text-[11px] font-black uppercase tracking-[0.16em] text-slate-500">Tax / bookkeeping</p>
                  <button
                    type="button"
                    onClick={() => downloadTextFile(getBookkeepingExportFilename(title, "paid-revenue-summary"), getRevenueSummaryCsv(filtered), "text/csv;charset=utf-8")}
                    disabled={!filtered.some(isPaidForBookkeeping)}
                    className={getAdminActionClass("quiet")}
                    title="Paid records only. Clean revenue report for bookkeeping and tax prep."
                  >
                    Paid revenue CSV
                  </button>
                  <button
                    type="button"
                    onClick={() => downloadTextFile(getBookkeepingExportFilename(title, "washington-tax-summary"), getWashingtonTaxSummaryCsv(filtered), "text/csv;charset=utf-8")}
                    disabled={!filtered.some(isPaidForBookkeeping)}
                    className={getAdminActionClass("quiet")}
                    title="Paid records only. Includes gross amounts, sales tax collected, location, refunds, and WA B&O notes."
                  >
                    WA tax summary CSV
                  </button>
                  <button
                    type="button"
                    onClick={() => downloadTextFile(getBookkeepingExportFilename(title, "refunds-credits"), getRefundCreditsCsv(filtered), "text/csv;charset=utf-8")}
                    disabled={!filtered.some((item) => getRefundAmount(item) > 0 || String(item.familyRefundTracking?.refundStatus || item.refundStatus || "").trim())}
                    className={getAdminActionClass("quiet")}
                    title="Refunds and credit notes for matching requests."
                  >
                    Refunds / credits CSV
                  </button>
                  <button
                    type="button"
                    onClick={() => downloadTextFile(getBookkeepingExportFilename(title, "laundry-payments"), getLaundryPaymentsCsv(filtered), "text/csv;charset=utf-8")}
                    disabled={!filtered.some((item) => getServiceKey(item) === "laundry-rescue")}
                    className={getAdminActionClass("quiet")}
                    title="Laundry-specific deposit, final dry-weight, add-on, balance, and payment summary."
                  >
                    Laundry payments CSV
                  </button>
                </div>
              )}

              {(collectionName === "helperApplications" || collectionName === "partnerApplications") && (
                <div className="mt-2 grid gap-2 border-t border-[#eadfc8] pt-3">
                  <p className="text-[11px] font-black uppercase tracking-[0.16em] text-slate-500">Onboarding / contractor records</p>
                  <button
                    type="button"
                    onClick={() => downloadTextFile(getBookkeepingExportFilename(title, "onboarding-records"), getOnboardingCsv(collectionName, filtered), "text/csv;charset=utf-8")}
                    disabled={!filtered.length}
                    className={getAdminActionClass("quiet")}
                    title="Applicant/vendor onboarding tracking. Useful for contractor paperwork follow-up."
                  >
                    Onboarding CSV
                  </button>
                </div>
              )}

              <div className="mt-2 grid gap-2 border-t border-[#eadfc8] pt-3">
                <p className="text-[11px] font-black uppercase tracking-[0.16em] text-slate-500">Marketing</p>
                <button
                  type="button"
                  onClick={() => downloadTextFile(getBookkeepingExportFilename(title, "marketing-source-report"), getMarketingSourceCsv(collectionName, filtered), "text/csv;charset=utf-8")}
                  disabled={!filtered.length}
                  className={getAdminActionClass("quiet")}
                  title="How people found NestHelper, source details, and paid conversion where applicable."
                >
                  Marketing source CSV
                </button>
              </div>
            </div>
          </details>
          <label className="flex items-center gap-2 text-sm font-bold text-slate-700">
            Per page
            <select
              value={pageSize}
              onChange={(e) => setPageSize(e.target.value === "all" ? "all" : "25")}
              className="min-h-10 rounded-2xl border border-[#eadfc8] bg-white px-3 py-2 font-bold text-[#075c58] outline-none focus:border-[#075c58] focus:ring-4 focus:ring-[#075c58]/15"
            >
              <option value="25">25</option>
              <option value="all">Show all</option>
            </select>
          </label>
          {pageSize !== "all" && (
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => setCurrentPage((prev) => Math.max(1, prev - 1))}
                disabled={safeCurrentPage <= 1}
                className={getAdminActionClass("quiet")}
              >
                Previous
              </button>
              <div className="flex max-w-full flex-wrap items-center justify-center gap-1">
                {pageNumberItems.map((page) =>
                  typeof page === "number" ? (
                    <button
                      key={`page-${page}`}
                      type="button"
                      onClick={() => setCurrentPage(page)}
                      aria-current={page === safeCurrentPage ? "page" : undefined}
                      className={`min-h-10 min-w-10 rounded-full px-3 text-xs font-black transition focus:outline-none focus:ring-4 focus:ring-[#075c58]/15 ${page === safeCurrentPage ? "bg-[#075c58] text-white" : "bg-[#fbf6ea] text-[#075c58] ring-1 ring-[#eadfc8] hover:bg-[#f4ecdc]"}`}
                    >
                      {page}
                    </button>
                  ) : (
                    <span key={page} className="px-1 text-xs font-black text-slate-400">…</span>
                  )
                )}
              </div>
              <button
                type="button"
                onClick={() => setCurrentPage((prev) => Math.min(totalPages, prev + 1))}
                disabled={safeCurrentPage >= totalPages}
                className={getAdminActionClass("quiet")}
              >
                Next
              </button>
            </div>
          )}
        </div>
      </div>



      <div className="grid gap-3 md:hidden">
        {pagedItems.map((item) => (
          <div key={`mobile-${item.id}`} className={`rounded-3xl border border-[#eadfc8] p-4 shadow-sm ${getAdminDisplayServiceLook(item).row}`}>
            <div className="flex items-start justify-between gap-3">
              <div className="flex min-w-0 items-start gap-3">
                <div className="min-w-0">
                  <p className="truncate text-base font-black text-[#075c58]">{getRecordDisplayName(item)}</p>
                  <p className="mt-1 text-xs font-bold text-slate-600">{getRecordContactLine(item)}</p>
                </div>
              </div>
              <div className="flex shrink-0 flex-col items-end gap-2">
                <StatusBadge status={item.status} />
                <RequestOriginBadges item={item} />
                <StatusEmailMiniBadge item={item} />
              </div>
            </div>
            <div className="mt-3 grid gap-2 text-xs font-bold text-slate-700">
              {columns.slice(0, 4).map((col) => (
                <div key={`${item.id}-${col.key}`} className="rounded-2xl bg-white/80 px-3 py-2 ring-1 ring-[#eadfc8]">
                  <span className="mr-1 uppercase tracking-wide text-slate-400">{col.label}:</span>
                  <span>{renderAdminCell(col.key, item)}</span>
                </div>
              ))}
              <div className="rounded-2xl bg-white/80 px-3 py-2 ring-1 ring-[#eadfc8]">
                <span className="mr-1 uppercase tracking-wide text-slate-400">Created:</span>
                <span>{formatDate(item.createdAt)}</span>
              </div>
            </div>
            <div className="mt-3 grid gap-2">
              <button onClick={() => setSelected(item)} className="w-full rounded-full bg-[#075c58] px-4 py-3 text-xs font-black text-white shadow-sm transition hover:bg-[#064b48]">Open details</button>
              <select
                value={item.status || "New"}
                onChange={async (e) => {
                  const next = e.target.value;
                  setStatusBusy(true);
                  setActiveAction(`Updating ${getRecordDisplayName(item)} to ${next}...`);
                  setStatusMessage("");
                  setStatusWarning("");
                  setStatusError("");
                  try {
                    await updateStatus(item, next);
                    setItems((prev) => prev.map((existing) => existing.id === item.id ? { ...existing, status: next } : existing));
                    setStatusMessage(`Status updated to ${next}.`);
                  } catch (error) {
                    setStatusError(error instanceof Error ? error.message : "Unable to update status.");
                  } finally {
                    setStatusBusy(false);
                    setActiveAction("");
                  }
                }}
                className="w-full rounded-full border border-[#d8c18f] bg-white px-4 py-3 text-xs font-bold text-slate-700 shadow-sm outline-none focus:border-[#075c58]"
              >
                {dropdownStatuses.map((status) => <option key={status}>{status}</option>)}
              </select>
            </div>
          </div>
        ))}
        {!filtered.length && <div className="rounded-3xl border border-[#eadfc8] bg-white p-8 text-center text-sm font-semibold text-slate-500">No records match the current filters.</div>}
      </div>

      <div className="hidden max-w-full overflow-hidden rounded-3xl border border-[#eadfc8] bg-white shadow-xl shadow-[#075c58]/5 md:block">
        <div className="overflow-x-auto [scrollbar-gutter:stable]">
          <table className="w-full min-w-[1240px] divide-y divide-[#eadfc8] text-sm">
            <thead className="bg-[#f4ecdc] text-left text-xs uppercase tracking-wider text-[#075c58]">
              <tr>
                <th className="px-4 py-4">Status</th>
                {columns.map((col) => (
                  <th key={col.key} className="px-4 py-4">{col.label}</th>
                ))}
                <th className="px-4 py-4">Created</th>
                <th className="sticky right-0 z-20 min-w-[190px] bg-[#f4ecdc] px-4 py-4 shadow-[-10px_0_18px_rgba(0,0,0,0.04)]">Actions</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[#f0e7d7]">
              {pagedItems.map((item) => (
                <tr key={item.id} className={`transition-colors ${getAdminDisplayServiceLook(item).row}`}>
                  <td className="px-4 py-4">
                    <div className="flex flex-col items-start gap-2">
                      <StatusBadge status={item.status} />
                      <RequestOriginBadges item={item} />
                    </div>
                  </td>
                  {columns.map((col) => (
                    <td key={col.key} className="max-w-[220px] truncate px-4 py-4 text-slate-700">{renderAdminCell(col.key, item)}</td>
                  ))}
                  <td className="px-4 py-4 text-slate-500">{formatDate(item.createdAt)}</td>
                  <td className="sticky right-0 z-10 min-w-[190px] bg-white/95 px-3 py-4 align-top shadow-[-10px_0_18px_rgba(0,0,0,0.04)] backdrop-blur">
                    <div className="grid min-w-[170px] gap-2">
                      <button onClick={() => setSelected(item)} className="w-full whitespace-nowrap rounded-full bg-[#075c58] px-3 py-2 text-xs font-black text-white shadow-sm transition hover:-translate-y-0.5 hover:bg-[#064b48] focus:outline-none focus:ring-4 focus:ring-[#075c58]/20">Open details</button>
                      <StatusEmailMiniBadge item={item} />
                      <select
                        value={item.status || "New"}
                        onChange={async (e) => {
                          const next = e.target.value;
                          setStatusBusy(true);
                          setActiveAction(`Updating ${getAdminDisplayServiceLook(item).label} status to ${next}...`);
                          setStatusMessage("");
                          setStatusWarning("");
                          setStatusError("");
                          try {
                            await updateStatus(item, next);
                            setItems((prev) => prev.map((existing) => existing.id === item.id ? { ...existing, status: next } : existing));
                            setStatusMessage(`Status updated to ${next}.`);
                          } catch (error) {
                            setStatusError(error instanceof Error ? error.message : "Unable to update status.");
                          } finally {
                            setStatusBusy(false);
                            setActiveAction("");
                          }
                        }}
                        className="w-full min-w-0 rounded-full border border-[#d8c18f] bg-white px-3 py-2 text-xs font-bold text-slate-700 shadow-sm outline-none transition hover:border-[#075c58] focus:border-[#075c58] focus:ring-4 focus:ring-[#075c58]/15"
                        title="Quick internal status update. Open View to send a customer email."
                      >
                        {dropdownStatuses.map((status) => <option key={status}>{status}</option>)}
                      </select>
                    </div>
                  </td>
                </tr>
              ))}
              {!filtered.length && (
                <tr><td colSpan={columns.length + 3} className="px-4 py-12 text-center text-slate-500">No records match the current filters.</td></tr>
              )}
            </tbody>
          </table>
        </div>
      </div>

      {pageSize !== "all" && filtered.length > 25 && (
        <div className="flex flex-col gap-2 rounded-3xl border border-[#eadfc8] bg-white p-4 shadow-sm sm:flex-row sm:items-center sm:justify-between">
          <p className="text-sm font-semibold text-slate-600">Showing {pageFirstRecord}-{pageLastRecord} of {filtered.length} matching records.</p>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => setCurrentPage((prev) => Math.max(1, prev - 1))}
              disabled={safeCurrentPage <= 1}
              className={getAdminActionClass("quiet")}
            >
              Previous
            </button>
              <div className="flex max-w-full flex-wrap items-center justify-center gap-1">
                {pageNumberItems.map((page) =>
                  typeof page === "number" ? (
                    <button
                      key={`page-${page}`}
                      type="button"
                      onClick={() => setCurrentPage(page)}
                      aria-current={page === safeCurrentPage ? "page" : undefined}
                      className={`min-h-10 min-w-10 rounded-full px-3 text-xs font-black transition focus:outline-none focus:ring-4 focus:ring-[#075c58]/15 ${page === safeCurrentPage ? "bg-[#075c58] text-white" : "bg-[#fbf6ea] text-[#075c58] ring-1 ring-[#eadfc8] hover:bg-[#f4ecdc]"}`}
                    >
                      {page}
                    </button>
                  ) : (
                    <span key={page} className="px-1 text-xs font-black text-slate-400">…</span>
                  )
                )}
              </div>
            <button
              type="button"
              onClick={() => setCurrentPage((prev) => Math.min(totalPages, prev + 1))}
              disabled={safeCurrentPage >= totalPages}
              className={getAdminActionClass("quiet")}
            >
              Next
            </button>
          </div>
        </div>
      )}

      {selected && (
        <div className="fixed inset-0 z-[300] overflow-y-auto overflow-x-hidden bg-black/50 px-2 pb-4 pt-2 sm:px-4 sm:py-4">
          <div className="mx-auto min-h-[calc(100dvh-1rem)] w-full max-w-6xl overflow-hidden rounded-3xl bg-white p-3 shadow-2xl sm:min-h-0 sm:max-h-[92dvh] sm:overflow-auto sm:p-6">
            <div className="sticky top-0 z-30 -mx-3 -mt-3 mb-3 flex items-center justify-between gap-3 rounded-t-3xl border-b border-[#eadfc8] bg-white/95 px-3 py-3 backdrop-blur sm:-mx-6 sm:-mt-6 sm:mb-4 sm:px-6 sm:py-4">
              <div className="min-w-0 flex-1">
                <div className="flex min-w-0 flex-wrap items-center gap-2">
                  <p className="text-[11px] font-bold uppercase tracking-[0.18em] text-[#b98a2f]">Admin details</p>
                  {collectionName === "serviceRequests" && <ModalServiceBadge item={selected} />}
                </div>
                <h3 className="mt-1 truncate text-xl font-bold text-[#075c58] sm:text-2xl">{getRecordDisplayName(selected)}</h3>
                <p className="mt-1 truncate text-xs font-semibold leading-5 text-slate-500">
                  {collectionName === "serviceRequests" ? getCleanServiceLabel(selected) : title} · {getRecordContactLine(selected)}
                </p>
              </div>
              <div className="flex shrink-0 flex-wrap items-center justify-end gap-2">
                <button onClick={() => setSelected(null)} className={`${getAdminActionClass("quiet")} !min-h-10 !px-4 !py-2 text-xs sm:text-sm`}>Close</button>
              </div>
            </div>

            <div className="mb-5 space-y-3">
              <AdminActionFeedback
                busy={anyActionBusy}
                activeAction={activeAction}
                messages={[quotePromptMessage, statusMessage, checkoutMessage, commercialInvoiceMessage, commercialQuoteEmailMessage, familyInvoiceMessage, laundryFinalMessage, additionalPaymentMessage, commercialQuoteMessage, referralMessage, applicationOnboardingMessage, requestNotesMessage, repeatLaundryMessage, followUpMessage, applicantEmailMessage]}
                warnings={[statusWarning]}
                errors={[quotePromptError, statusError, checkoutError, commercialInvoiceError, commercialQuoteEmailError, familyInvoiceError, laundryFinalError, additionalPaymentError, commercialQuoteError, referralError, applicationOnboardingError, requestNotesError, repeatLaundryError, followUpError, applicantEmailError, documentOpenError]}
              />
              {collectionName === "serviceRequests" && (
                <div className="rounded-3xl border border-[#eadfc8] bg-[#fbf6ea] p-4 shadow-sm">
                  <div className="flex flex-col gap-3 lg:flex-row lg:items-center lg:justify-between">
                    <div>
                      <p className="text-xs font-black uppercase tracking-[0.18em] text-[#b98a2f]">Quote helper</p>
                      <p className="mt-1 text-sm font-bold leading-6 text-slate-700">
                        Copies this request into a ChatGPT-ready prompt so you can paste it into another tab and get a quote recommendation without retyping the details.
                      </p>
                    </div>
                    <button type="button" onClick={copyQuotePromptForSelected} className={getAdminActionClass("secondary")}>Copy quote prompt</button>
                  </div>
                </div>
              )}
              <details className="rounded-3xl border border-[#eadfc8] bg-white p-4 shadow-sm">
                <summary className="cursor-pointer text-sm font-black text-[#075c58]">{collectionName === "serviceRequests" ? "Print / download job sheet" : "Print / download this record"}</summary>
                <div className="mt-3 flex flex-col gap-2 sm:flex-row">
                  <button type="button" onClick={() => printAdminRecord(collectionName, selected)} className={getAdminActionClass("quiet")}>{collectionName === "serviceRequests" ? "Print job sheet" : "Print clean summary"}</button>
                  <button type="button" onClick={() => downloadAdminRecord(collectionName, selected)} className={getAdminActionClass("quiet")}>{collectionName === "serviceRequests" ? "Download job summary" : "Download clean summary"}</button>
                </div>
              </details>
            </div>

            <AdminDetailWorkflowNav
              collectionName={collectionName}
              item={selected}
              showApplicationOnboardingPanel={showApplicationOnboardingPanel}
              showCommercialQuotePanel={Boolean(showCommercialQuotePanel)}
              showFamilyPaymentBreakdownPanel={Boolean(showFamilyPaymentBreakdownPanel)}
              showPaymentActions={Boolean(showPaymentActions)}
              showLaundryFinalBalance={Boolean(showLaundryFinalBalance)}
              showFamilyReferralPanel={Boolean(showFamilyReferralPanel)}
              showReviewRequestPanel={Boolean(showReviewRequestPanel)}
            />

            <AdminDetailSnapshot collectionName={collectionName} item={selected} />

            {showApplicationOnboardingPanel && <ApplicationQuickRead item={selected} documentCount={selectedApplicationDocuments.length} />}

            {showApplicationOnboardingPanel && (
              <AdminCollapsibleSection id="admin-section-applicant-email" eyebrow="Applicant email" title="Send applicant communication">
                <div className="flex flex-col gap-3 lg:flex-row lg:items-start lg:justify-between">
                  <div className="max-w-3xl">
                    <p className="text-xs font-black uppercase tracking-[0.2em] text-[#b98a2f]">Applicant email</p>
                    <h4 className="mt-1 text-xl font-black text-[#075c58]">Write and send an email from the dashboard</h4>
                    <p className="mt-2 text-sm leading-6 text-slate-700">
                      Sends to <span className="font-black text-[#075c58]">{getApplicantEmailAddress(selected) || "no email on file"}</span>. Use the template, edit the message, then send. Replies should go back to the NestHelper inbox.
                    </p>
                  </div>
                  {selected.applicantEmailLastSentAt && (
                    <div className="rounded-2xl bg-[#fbf6ea] px-4 py-3 text-xs font-bold text-slate-700">
                      Last sent: {formatDate(selected.applicantEmailLastSentAt)}
                      {selected.applicantEmailLastSubject && <span className="mt-1 block text-[#075c58]">{String(selected.applicantEmailLastSubject)}</span>}
                      <span className={`mt-2 inline-flex rounded-full px-3 py-1 text-[11px] font-black ${getApplicantEmailStatusClass(selected.applicantEmailLastDeliveryStatus)}`}>
                        {getApplicantEmailStatusLabel(selected)}
                      </span>
                      {selected.applicantEmailLastStatusAtIso && <span className="mt-1 block text-[11px] text-slate-500">Updated: {formatDate(selected.applicantEmailLastStatusAtIso)}</span>}
                    </div>
                  )}
                </div>

                <div className="mt-4 grid gap-3 md:grid-cols-[240px_1fr]">
                  <label className="grid gap-2 text-sm font-bold text-slate-700">
                    Template
                    <select
                      value={applicantEmailTemplate}
                      onChange={(e) => applyApplicantEmailTemplate(e.target.value as ApplicantEmailTemplateKey)}
                      className="rounded-2xl border border-[#eadfc8] bg-white px-4 py-3 text-sm font-bold text-[#075c58] outline-none focus:border-[#075c58]"
                    >
                      <option value="phone-interview">Phone interview request</option>
                      <option value="needs-documents">Request more info/docs</option>
                      <option value="not-selected">Not moving forward</option>
                      <option value="custom">Custom / keep my edits</option>
                    </select>
                  </label>
                  <label className="grid gap-2 text-sm font-bold text-slate-700">
                    Subject
                    <input
                      value={applicantEmailSubject}
                      onChange={(e) => {
                        setApplicantEmailTemplate("custom");
                        setApplicantEmailSubject(e.target.value);
                      }}
                      placeholder="Email subject"
                      className="rounded-2xl border border-[#eadfc8] bg-white px-4 py-3 text-sm font-normal text-slate-800 outline-none focus:border-[#075c58]"
                    />
                  </label>
                </div>

                <label className="mt-3 grid gap-2 text-sm font-bold text-slate-700">
                  Message
                  <textarea
                    value={applicantEmailBody}
                    onChange={(e) => {
                      setApplicantEmailTemplate("custom");
                      setApplicantEmailBody(e.target.value);
                    }}
                    rows={11}
                    placeholder="Write the email message here."
                    className="rounded-2xl border border-[#eadfc8] bg-white px-4 py-3 text-sm font-normal leading-6 text-slate-800 outline-none focus:border-[#075c58]"
                  />
                </label>

                <div className="mt-4 flex flex-wrap items-center gap-3">
                  <button type="button" disabled={applicantEmailBusy || !getApplicantEmailAddress(selected) || !applicantEmailSubject.trim() || !applicantEmailBody.trim()} onClick={sendApplicantEmail} className={getAdminActionClass("primary")}>
                    {applicantEmailBusy ? <><ActionSpinner /> Sending...</> : "Send applicant email"}
                  </button>
                  <button type="button" disabled={applicantEmailBusy} onClick={() => applyApplicantEmailTemplate("phone-interview")} className={getAdminActionClass("quiet")}>
                    Reset phone interview template
                  </button>
                  <p className="text-xs font-semibold text-slate-500">Review before sending. This sends a real email through Resend.</p>
                </div>

                {applicantEmailMessage && <p className="mt-3 rounded-2xl bg-emerald-50 px-4 py-3 text-sm font-bold text-emerald-800">{applicantEmailMessage}</p>}
                {applicantEmailError && <p className="mt-3 rounded-2xl bg-red-50 px-4 py-3 text-sm font-bold text-red-700">{applicantEmailError}</p>}

                {getApplicantEmailStatusHistory(selected).length > 0 && (
                  <div className="mt-4 rounded-2xl border border-[#eadfc8] bg-[#fbf6ea] p-4">
                    <div className="flex flex-col gap-1 sm:flex-row sm:items-center sm:justify-between">
                      <p className="text-xs font-black uppercase tracking-[0.18em] text-[#b98a2f]">Email status log</p>
                      <p className="text-xs font-semibold text-slate-500">Auto-updates after Resend webhook events.</p>
                    </div>
                    <div className="mt-3 grid gap-2">
                      {getApplicantEmailStatusHistory(selected).slice(0, 6).map((entry, index) => (
                        <div key={`${entry.resendId || "email"}-${entry.type || entry.status || index}-${entry.atIso || index}`} className="rounded-2xl bg-white px-4 py-3 text-xs text-slate-700 shadow-sm">
                          <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
                            <span className={`inline-flex w-fit rounded-full px-3 py-1 text-[11px] font-black ${getApplicantEmailStatusClass(entry.status)}`}>{entry.statusLabel || entry.status || "Email event"}</span>
                            <span className="font-semibold text-slate-500">{formatDate(entry.atIso || entry.statusAtIso)}</span>
                          </div>
                          {entry.subject && <p className="mt-2 font-bold text-[#075c58]">{String(entry.subject)}</p>}
                          {entry.reason && <p className="mt-1 font-semibold text-red-700">Reason: {String(entry.reason)}</p>}
                        </div>
                      ))}
                    </div>
                  </div>
                )}
              </AdminCollapsibleSection>
            )}

            {showApplicationOnboardingPanel && (
              <AdminCollapsibleSection id="admin-section-applicant-onboarding" eyebrow="Applicant onboarding" title="Track helper/partner onboarding">
                <div className="flex flex-col gap-3 lg:flex-row lg:items-start lg:justify-between">
                  <div className="max-w-3xl">
                    <p className="text-xs font-black uppercase tracking-[0.2em] text-[#b98a2f]">Applicant onboarding</p>
                    <h4 className="mt-1 text-xl font-black text-[#075c58]">Track documents, screening, fit, and approval notes</h4>
                    <p className="mt-2 text-sm leading-6 text-slate-700">
                      This is admin-only. Use it to move helpers/partners from application to phone screen, documents, background check, approved, backup list, rejected, or archived.
                    </p>
                  </div>
                  <StatusBadge status={applicationStatus} />
                </div>

                <div className="mt-4 grid gap-3 md:grid-cols-2">
                  <label className="grid gap-2 text-sm font-bold text-slate-700">
                    Application status
                    <select
                      value={applicationStatus}
                      onChange={(e) => setApplicationStatus(e.target.value)}
                      className="rounded-2xl border border-[#eadfc8] bg-white px-4 py-3 text-sm font-bold text-[#075c58] outline-none focus:border-[#075c58]"
                    >
                      {Array.from(new Set([...APPLICATION_STATUS_OPTIONS, ...dropdownStatuses])).map((status) => <option key={status}>{status}</option>)}
                    </select>
                  </label>

                  <label className="grid gap-2 text-sm font-bold text-slate-700">
                    Reliability / fit rating
                    <select
                      value={reliabilityRating}
                      onChange={(e) => setReliabilityRating(e.target.value)}
                      className="rounded-2xl border border-[#eadfc8] bg-white px-4 py-3 text-sm font-bold text-[#075c58] outline-none focus:border-[#075c58]"
                    >
                      <option value="">Not rated yet</option>
                      <option>Excellent fit</option>
                      <option>Good fit</option>
                      <option>Backup / limited fit</option>
                      <option>Needs more review</option>
                      <option>Do not assign</option>
                    </select>
                  </label>
                </div>

                <div className="mt-4 grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
                  {APPLICATION_CHECKLIST_ITEMS.map((item) => (
                    <label key={item.key} className={`flex items-center gap-3 rounded-2xl border p-3 text-sm font-bold transition ${onboardingChecklist[item.key] ? "border-emerald-200 bg-emerald-50 text-emerald-900" : "border-[#eadfc8] bg-white text-slate-700"}`}>
                      <input
                        type="checkbox"
                        checked={Boolean(onboardingChecklist[item.key])}
                        onChange={(e) => toggleOnboardingChecklist(item.key, e.target.checked)}
                        className="h-5 w-5 rounded border-[#075c58] accent-[#075c58]"
                      />
                      {item.label}
                    </label>
                  ))}
                </div>

                <details className="mt-4 rounded-3xl border border-[#eadfc8] bg-white p-4">
                  <summary className="cursor-pointer text-sm font-black text-[#075c58]">Notes, fit, concerns, and approved bio</summary>
                  <div className="mt-4 grid gap-3 md:grid-cols-2">
                    <label className="grid gap-2 text-sm font-bold text-slate-700">
                      Best-fit services
                      <textarea value={bestFitServices} onChange={(e) => setBestFitServices(e.target.value)} rows={3} placeholder="Example: Laundry, organizing, family reset, backup errand helper." className="rounded-2xl border border-[#eadfc8] bg-white px-4 py-3 text-sm font-normal text-slate-800 outline-none focus:border-[#075c58]" />
                    </label>
                    <label className="grid gap-2 text-sm font-bold text-slate-700">
                      Strengths
                      <textarea value={strengths} onChange={(e) => setStrengths(e.target.value)} rows={3} placeholder="What seems strong about this applicant?" className="rounded-2xl border border-[#eadfc8] bg-white px-4 py-3 text-sm font-normal text-slate-800 outline-none focus:border-[#075c58]" />
                    </label>
                    <label className="grid gap-2 text-sm font-bold text-slate-700">
                      Concerns / follow-up needed
                      <textarea value={concerns} onChange={(e) => setConcerns(e.target.value)} rows={3} placeholder="Questions, gaps, schedule limits, or documents still needed." className="rounded-2xl border border-[#eadfc8] bg-white px-4 py-3 text-sm font-normal text-slate-800 outline-none focus:border-[#075c58]" />
                    </label>
                    <label className="grid gap-2 text-sm font-bold text-slate-700">
                      Do-not-assign notes
                      <textarea value={doNotAssignNotes} onChange={(e) => setDoNotAssignNotes(e.target.value)} rows={3} placeholder="Only use for important internal restrictions." className="rounded-2xl border border-[#eadfc8] bg-white px-4 py-3 text-sm font-normal text-slate-800 outline-none focus:border-[#075c58]" />
                    </label>
                    <label className="grid gap-2 text-sm font-bold text-slate-700 md:col-span-2">
                      Internal notes
                      <textarea value={internalNotes} onChange={(e) => setInternalNotes(e.target.value)} rows={4} placeholder="Phone screen notes, references, document review notes, assignment preferences, etc." className="rounded-2xl border border-[#eadfc8] bg-white px-4 py-3 text-sm font-normal text-slate-800 outline-none focus:border-[#075c58]" />
                    </label>
                    <label className="grid gap-2 text-sm font-bold text-slate-700 md:col-span-2">
                      Customer-facing approved bio draft
                      <textarea value={approvedBio} onChange={(e) => setApprovedBio(e.target.value)} rows={3} placeholder="Optional bio if this helper/partner is approved later." className="rounded-2xl border border-[#eadfc8] bg-white px-4 py-3 text-sm font-normal text-slate-800 outline-none focus:border-[#075c58]" />
                    </label>
                  </div>
                </details>

                <div className="mt-4 flex flex-wrap items-center gap-3">
                  <button type="button" disabled={applicationOnboardingBusy} onClick={saveApplicationOnboarding} className={getAdminActionClass("primary")}>
                    {applicationOnboardingBusy ? <><ActionSpinner /> Saving...</> : "Save onboarding details"}
                  </button>
                  <p className="text-xs font-semibold text-slate-500">This only updates the admin record. Use the applicant email box above to send a real email.</p>
                </div>

                {applicationOnboardingMessage && <p className="mt-3 rounded-2xl bg-emerald-50 px-4 py-3 text-sm font-bold text-emerald-800">{applicationOnboardingMessage}</p>}
                {applicationOnboardingError && <p className="mt-3 rounded-2xl bg-red-50 px-4 py-3 text-sm font-bold text-red-700">{applicationOnboardingError}</p>}
              </AdminCollapsibleSection>
            )}

            {showCommercialQuotePanel && (
              <AdminCollapsibleSection id="admin-section-commercial-quote" eyebrow="Commercial quote" title="Build and send commercial quote details">
                <div className="flex flex-col gap-3 lg:flex-row lg:items-start lg:justify-between">
                  <div className="max-w-3xl">
                    <p className="text-xs font-black uppercase tracking-[0.2em] text-[#b98a2f]">Commercial quote workflow</p>
                    <h4 className="mt-1 text-xl font-black text-[#075c58]">Review, quote, then invoice when approved</h4>
                    <p className="mt-2 text-sm leading-6 text-slate-700">
                      This section is for Commercial Reset only. Review the request, build and save a customer-ready quote, email the quote by itself if the customer needs to approve first, then create the Stripe invoice once they are ready to pay.
                    </p>
                  </div>
                  <StatusBadge status={getCommercialQuoteStatus(selected)} />
                </div>

                <div className="mt-4 grid gap-3 md:grid-cols-4">
                  <div className="rounded-2xl border border-cyan-200 bg-white p-4">
                    <p className="text-xs font-black uppercase tracking-[0.16em] text-[#b98a2f]">Step 1</p>
                    <p className="mt-1 text-sm font-black text-[#075c58]">Review the request</p>
                    <p className="mt-1 text-xs leading-5 text-slate-600">Check the space type, size, bathrooms, photos, timing, and requested priorities.</p>
                  </div>
                  <div className="rounded-2xl border border-cyan-200 bg-white p-4">
                    <p className="text-xs font-black uppercase tracking-[0.16em] text-[#b98a2f]">Step 2</p>
                    <p className="mt-1 text-sm font-black text-[#075c58]">Prepare the quote</p>
                    <p className="mt-1 text-xs leading-5 text-slate-600">Use sq-ft pricing when possible, then add recurring, turnover, or reviewed add-on lines as needed.</p>
                  </div>
                  <div className="rounded-2xl border border-cyan-200 bg-white p-4">
                    <p className="text-xs font-black uppercase tracking-[0.16em] text-[#b98a2f]">Step 3</p>
                    <p className="mt-1 text-sm font-black text-[#075c58]">Email quote or invoice</p>
                    <p className="mt-1 text-xs leading-5 text-slate-600">Send the quote only for approval, or create a Stripe invoice when the customer is ready to pay.</p>
                  </div>
                  <div className="rounded-2xl border border-cyan-200 bg-white p-4">
                    <p className="text-xs font-black uppercase tracking-[0.16em] text-[#b98a2f]">Optional</p>
                    <p className="mt-1 text-sm font-black text-[#075c58]">Add-on balance</p>
                    <p className="mt-1 text-xs leading-5 text-slate-600">Use only for customer-approved extras, floor work, linen handling, or added scope.</p>
                  </div>
                </div>

                <div className="mt-4 rounded-3xl border border-cyan-200 bg-white p-4">
                  <div className="flex flex-col gap-3 lg:flex-row lg:items-start lg:justify-between">
                    <div>
                      <p className="text-xs font-black uppercase tracking-[0.16em] text-[#b98a2f]">Request snapshot</p>
                      <h5 className="mt-1 text-base font-black text-[#075c58]">Key details to check before quoting</h5>
                    </div>
                    <p className="rounded-full bg-cyan-50 px-3 py-1 text-xs font-black uppercase tracking-[0.14em] text-cyan-800">Commercial</p>
                  </div>
                  <div className="mt-3 grid gap-3 md:grid-cols-2 xl:grid-cols-4">
                    <div className="rounded-2xl border border-cyan-100 bg-cyan-50/40 p-4">
                      <p className="text-xs font-black uppercase tracking-[0.16em] text-[#b98a2f]">Space type</p>
                      <p className="mt-1 text-sm font-bold text-[#075c58]">{formatValue("businessType", selected.businessType)}</p>
                      <p className="mt-1 text-xs font-semibold text-slate-600">Frequency: {formatValue("frequency", selected.frequency)}</p>
                    </div>
                    <div className="rounded-2xl border border-cyan-100 bg-cyan-50/40 p-4">
                      <p className="text-xs font-black uppercase tracking-[0.16em] text-[#b98a2f]">Size + layout</p>
                      <p className="mt-1 text-sm font-bold text-[#075c58]">{formatValue("squareFootage", selected.squareFootage)}</p>
                      <p className="mt-1 text-xs font-semibold text-slate-600">Restrooms: {formatValue("bathrooms", selected.bathrooms)} · Kitchens/breakrooms: {formatValue("kitchens", selected.kitchens)} · Showers: {formatValue("showers", selected.showers)}</p>
                    </div>
                    <div className="rounded-2xl border border-cyan-100 bg-cyan-50/40 p-4">
                      <p className="text-xs font-black uppercase tracking-[0.16em] text-[#b98a2f]">Condition</p>
                      <p className="mt-1 text-sm font-bold text-[#075c58]">{formatValue("spaceCondition", selected.spaceCondition)}</p>
                      <p className="mt-1 text-xs font-semibold text-slate-600">Traffic: {formatValue("trafficLevel", selected.trafficLevel)}</p>
                    </div>
                    <div className="rounded-2xl border border-cyan-100 bg-cyan-50/40 p-4">
                      <p className="text-xs font-black uppercase tracking-[0.16em] text-[#b98a2f]">Customer estimate</p>
                      <p className="mt-1 text-sm font-bold text-[#075c58]">{formatValue("customerEstimatePrimaryRange", selected.customerEstimatePrimaryRange)}</p>
                      <p className="mt-1 text-xs font-semibold text-slate-600">
                        {selected.customerEstimateMonthlyRange ? `Monthly: ${formatValue("customerEstimateMonthlyRange", selected.customerEstimateMonthlyRange)}` : "Planning range shown on request form when enough details were entered."}
                      </p>
                      {selected.customerEstimateAddOnRange && (
                        <p className="mt-1 text-xs font-semibold text-slate-600">Add-ons: {formatValue("customerEstimateAddOnRange", selected.customerEstimateAddOnRange)}</p>
                      )}
                    </div>
                  </div>

                  {(selected.carpetArea || selected.carpetAreaClearance || selected.hardFloorArea || selected.hardFloorAreaClearance || selected.spotTreatmentCount || selected.upholsteryScope || selected.upholsteryCondition || selected.glassScope || selected.glassAccess) && (
                    <div className="mt-4 rounded-3xl border border-cyan-200 bg-white p-4">
                      <p className="text-xs font-black uppercase tracking-[0.16em] text-[#b98a2f]">Add-on estimate details</p>
                      <div className="mt-3 grid gap-3 md:grid-cols-2">
                        {selected.carpetArea && (
                          <div className="rounded-2xl border border-cyan-100 bg-cyan-50/40 p-4 text-xs font-semibold leading-5 text-slate-600">
                            <span className="font-black text-[#075c58]">Carpet:</span> {formatValue("carpetArea", selected.carpetArea)}{selected.carpetCondition ? ` · ${formatValue("carpetCondition", selected.carpetCondition)}` : ""}{selected.carpetAreaClearance ? ` · Clearance: ${formatValue("carpetAreaClearance", selected.carpetAreaClearance)}` : ""}
                          </div>
                        )}
                        {selected.spotTreatmentCount && (
                          <div className="rounded-2xl border border-cyan-100 bg-cyan-50/40 p-4 text-xs font-semibold leading-5 text-slate-600">
                            <span className="font-black text-[#075c58]">Spot treatment:</span> {formatValue("spotTreatmentCount", selected.spotTreatmentCount)}
                          </div>
                        )}
                        {selected.hardFloorArea && (
                          <div className="rounded-2xl border border-cyan-100 bg-cyan-50/40 p-4 text-xs font-semibold leading-5 text-slate-600">
                            <span className="font-black text-[#075c58]">Hard floors:</span> {formatValue("hardFloorArea", selected.hardFloorArea)}{selected.hardFloorMaterial ? ` · ${formatValue("hardFloorMaterial", selected.hardFloorMaterial)}` : ""}{selected.hardFloorCondition ? ` · ${formatValue("hardFloorCondition", selected.hardFloorCondition)}` : ""}{selected.hardFloorAreaClearance ? ` · Clearance: ${formatValue("hardFloorAreaClearance", selected.hardFloorAreaClearance)}` : ""}
                          </div>
                        )}
                        {selected.upholsteryScope && (
                          <div className="rounded-2xl border border-cyan-100 bg-cyan-50/40 p-4 text-xs font-semibold leading-5 text-slate-600">
                            <span className="font-black text-[#075c58]">Upholstery:</span> {formatValue("upholsteryScope", selected.upholsteryScope)}{selected.upholsteryCondition ? ` · ${formatValue("upholsteryCondition", selected.upholsteryCondition)}` : ""}
                          </div>
                        )}
                        {selected.glassScope && (
                          <div className="rounded-2xl border border-cyan-100 bg-cyan-50/40 p-4 text-xs font-semibold leading-5 text-slate-600">
                            <span className="font-black text-[#075c58]">Interior glass:</span> {formatValue("glassScope", selected.glassScope)}{selected.glassAccess ? ` · Access: ${formatValue("glassAccess", selected.glassAccess)}` : ""}
                          </div>
                        )}
                      </div>
                    </div>
                  )}
                </div>

                <div className="mt-4">
                  <CommercialQuoteBreakdownBuilder
                    item={selected}
                    formatMoney={formatMoney}
                    onSaved={(updates) => {
                      const savedBreakdown = updates.commercialQuoteBreakdown as { customerBreakdownText?: string } | undefined;
                      setSelected((prev) => (prev ? { ...prev, ...updates } : prev));
                      if (updates.commercialInitialAmount !== undefined) setCommercialInitialAmount(String(updates.commercialInitialAmount));
                      if (updates.commercialAdditionalAmount !== undefined) setCommercialAdditionalAmount(String(updates.commercialAdditionalAmount));
                      if (updates.commercialQuoteStatus) setCommercialQuoteStatus(String(updates.commercialQuoteStatus));
                      if (updates.commercialQuoteType) setCommercialQuoteType(String(updates.commercialQuoteType));
                      if (updates.commercialCustomerQuoteNote) setCommercialCustomerQuoteNote(String(updates.commercialCustomerQuoteNote));
                      if (updates.commercialInternalQuoteNotes) setCommercialInternalQuoteNotes(String(updates.commercialInternalQuoteNotes));
                      if (savedBreakdown?.customerBreakdownText) setIncludeCommercialQuoteBreakdown(true);
                      if (updates.status) setStatusValue(String(updates.status));
                    }}
                    onApplyFirstPayment={applyCommercialQuoteBuilderFirstPayment}
                    onApplyAdditionalPayment={applyCommercialQuoteBuilderAdditionalPayment}
                  />
                </div>

                <div className="mt-4 rounded-3xl border border-cyan-200 bg-white p-4">
                  <p className="text-xs font-black uppercase tracking-[0.16em] text-[#b98a2f]">Step 2 — Prepare quote</p>
                  <h5 className="mt-1 text-base font-black text-[#075c58]">What are you offering the customer?</h5>
                  <p className="mt-1 text-sm leading-6 text-slate-700">
                    Enter the amount you want to collect before work is scheduled. Add a later amount only if there is an approved add-on or balance.
                  </p>

                  <div className="mt-4 grid gap-3 md:grid-cols-2">
                    <label className="grid gap-2 text-sm font-bold text-slate-700">
                      Quote progress
                      <select
                        value={commercialQuoteStatus}
                        onChange={(e) => setCommercialQuoteStatus(e.target.value)}
                        className="rounded-2xl border border-cyan-200 bg-white px-4 py-3 text-sm font-bold text-[#075c58] outline-none focus:border-[#075c58]"
                      >
                        {COMMERCIAL_QUOTE_STATUSES.map((status) => <option key={status}>{status}</option>)}
                      </select>
                    </label>
                    <label className="grid gap-2 text-sm font-bold text-slate-700">
                      Pricing style
                      <select
                        value={commercialQuoteType}
                        onChange={(e) => setCommercialQuoteType(e.target.value)}
                        className="rounded-2xl border border-cyan-200 bg-white px-4 py-3 text-sm font-bold text-[#075c58] outline-none focus:border-[#075c58]"
                      >
                        {COMMERCIAL_QUOTE_TYPES.map((type) => <option key={type}>{type}</option>)}
                      </select>
                    </label>
                  </div>

                  <div className="mt-4 grid gap-3 md:grid-cols-2">
                    <label className="grid gap-2 text-sm font-bold text-slate-700">
                      Amount to collect now
                      <input
                        value={commercialInitialAmount}
                        onChange={(e) => setCommercialInitialAmount(e.target.value)}
                        inputMode="decimal"
                        placeholder="199"
                        className="rounded-2xl border border-cyan-200 bg-white px-4 py-3 text-sm outline-none focus:border-[#075c58]"
                      />
                      <span className="text-xs font-semibold leading-5 text-slate-500">Use this for the first approved visit, first turnover, deposit, or first recurring-plan payment.</span>
                    </label>
                    <label className="grid gap-2 text-sm font-bold text-slate-700">
                      Later/add-on amount, optional
                      <input
                        value={commercialAdditionalAmount}
                        onChange={(e) => setCommercialAdditionalAmount(e.target.value)}
                        inputMode="decimal"
                        placeholder="0"
                        className="rounded-2xl border border-cyan-200 bg-white px-4 py-3 text-sm outline-none focus:border-[#075c58]"
                      />
                      <span className="text-xs font-semibold leading-5 text-slate-500">Leave blank/0 unless the customer approved extra add-ons, specialty floor work, linens, or added scope.</span>
                    </label>
                  </div>

                  <label className="mt-4 grid gap-2 text-sm font-bold text-slate-700">
                    Customer quote message
                    <textarea
                      value={commercialCustomerQuoteNote}
                      onChange={(e) => setCommercialCustomerQuoteNote(e.target.value)}
                      rows={3}
                      placeholder="Example: Approved Commercial Reset quote based on the submitted square footage range, restrooms, breakroom, and listed priorities. Specialty add-ons are reviewed before any additional charge."
                      className="rounded-2xl border border-cyan-200 bg-white px-4 py-3 text-sm font-normal text-slate-800 outline-none focus:border-[#075c58]"
                    />
                    <span className="text-xs font-semibold leading-5 text-slate-500">This can be copied into the Stripe checkout note so the customer understands what the payment is for.</span>
                  </label>

                  <label className="mt-4 grid gap-2 text-sm font-bold text-slate-700">
                    Private admin notes
                    <textarea
                      value={commercialInternalQuoteNotes}
                      onChange={(e) => setCommercialInternalQuoteNotes(e.target.value)}
                      rows={3}
                      placeholder="Private notes: walkthrough needed, Eastside/Northshore assignment, supply considerations, floor add-ons, tight turnover window, or pricing logic."
                      className="rounded-2xl border border-cyan-200 bg-white px-4 py-3 text-sm font-normal text-slate-800 outline-none focus:border-[#075c58]"
                    />
                  </label>

                  <div className="mt-4 grid gap-3 lg:grid-cols-4">
                    <button
                      type="button"
                      disabled={commercialQuoteBusy}
                      onClick={saveCommercialQuote}
                      className={getAdminActionClass("primary")}
                    >
                      {commercialQuoteBusy ? <><ActionSpinner /> Saving...</> : "1. Save quote details"}
                    </button>
                    <button
                      type="button"
                      disabled={commercialQuoteEmailBusy || !hasSavedCommercialQuoteBreakdown}
                      onClick={emailCommercialQuoteOnly}
                      className={getAdminActionClass("success")}
                    >
                      {commercialQuoteEmailBusy ? <><ActionSpinner /> Emailing...</> : "Email quote only"}
                    </button>
                    <button
                      type="button"
                      onClick={applyCommercialInitialToCheckout}
                      className={getAdminActionClass("secondary")}
                    >
                      2. Fill first payment link
                    </button>
                    <button
                      type="button"
                      onClick={applyCommercialAdditionalToPayment}
                      className={getAdminActionClass("quiet")}
                    >
                      Fill optional add-on link
                    </button>
                  </div>

                  {commercialQuoteMessage && <p className="mt-3 rounded-2xl bg-emerald-50 px-4 py-3 text-sm font-bold text-emerald-800">{commercialQuoteMessage}</p>}
                  {commercialQuoteError && <p className="mt-3 rounded-2xl bg-red-50 px-4 py-3 text-sm font-bold text-red-700">{commercialQuoteError}</p>}
                  {commercialQuoteEmailMessage && <p className="mt-3 rounded-2xl bg-emerald-50 px-4 py-3 text-sm font-bold text-emerald-800">{commercialQuoteEmailMessage}</p>}
                  {commercialQuoteEmailError && <p className="mt-3 rounded-2xl bg-red-50 px-4 py-3 text-sm font-bold text-red-700">{commercialQuoteEmailError}</p>}
                </div>
              </AdminCollapsibleSection>
            )}

            {showFamilyPaymentBreakdownPanel && (
              <AdminCollapsibleSection id="admin-section-family-breakdown" eyebrow="Draft estimate builder" title="Build the customer payment summary">
                <FamilyPaymentBreakdownBuilder
                  item={selected}
                  availableCustomerCredits={selectedAvailableCustomerCredits}
                  formatMoney={formatMoney}
                  onSaved={(updates) => {
                    const savedBreakdown = updates.familyPaymentBreakdown as { customerBreakdownText?: string } | undefined;
                    setSelected((prev) => (prev ? { ...prev, ...updates } : prev));
                    if (savedBreakdown?.customerBreakdownText) setIncludeFamilyPaymentBreakdown(true);
                  }}
                  onApplyCheckout={({ amount, title, note }) => {
                    setCheckoutMode("custom");
                    setCustomInitialAmount(String(amount));
                    setCustomInitialTitle(title);
                    setCustomInitialNote(note);
                  }}
                  onApplyAdditionalPayment={({ amount, reason, note }) => {
                    setAdditionalPaymentAmount(String(amount));
                    setAdditionalPaymentReason(reason);
                    setAdditionalPaymentNote(note);
                  }}
                />
              </AdminCollapsibleSection>
            )}

            {collectionName === "serviceRequests" && (
              <AdminCollapsibleSection id="admin-section-internal-notes" eyebrow="Internal notes" title="Private request tracking">
                <div className="flex flex-col gap-2 sm:flex-row sm:items-start sm:justify-between">
                  <div>
                    <p className="text-xs font-black uppercase tracking-[0.18em] text-[#b98a2f]">Internal notes</p>
                    <h4 className="mt-1 text-lg font-black text-[#075c58]">Private request tracking</h4>
                    <p className="mt-1 text-xs font-semibold leading-5 text-slate-500">
                      Admin-only notes. Customers do not see this section.
                    </p>
                  </div>
                  {selected.service === "laundry-rescue" && (
                    <div className={`rounded-2xl px-4 py-3 text-xs font-black ${laundryBagsStillOut > 0 ? "bg-amber-50 text-amber-800" : "bg-emerald-50 text-emerald-800"}`}>
                      Bags still out: {laundryBagsStillOut}
                    </div>
                  )}
                </div>

                {selected.service === "laundry-rescue" && (
                  <div className="mt-4 grid gap-3 sm:grid-cols-3">
                    <label className="grid gap-2 text-sm font-bold text-slate-700">
                      Laundry bags used
                      <input
                        value={laundryBagsUsed}
                        onChange={(e) => setLaundryBagsUsed(e.target.value.replace(/[^0-9]/g, "").slice(0, 3))}
                        inputMode="numeric"
                        placeholder="Example: 3"
                        className="rounded-2xl border border-[#eadfc8] bg-white px-4 py-3 text-sm font-normal text-slate-800 outline-none focus:border-[#075c58]"
                      />
                    </label>
                    <label className="grid gap-2 text-sm font-bold text-slate-700">
                      Bags returned
                      <input
                        value={laundryBagsReturned}
                        onChange={(e) => setLaundryBagsReturned(e.target.value.replace(/[^0-9]/g, "").slice(0, 3))}
                        inputMode="numeric"
                        placeholder="Example: 1"
                        className="rounded-2xl border border-[#eadfc8] bg-white px-4 py-3 text-sm font-normal text-slate-800 outline-none focus:border-[#075c58]"
                      />
                    </label>
                    <label className="grid gap-2 text-sm font-bold text-slate-700">
                      Bag note
                      <input
                        value={laundryBagTrackingNotes}
                        onChange={(e) => setLaundryBagTrackingNotes(e.target.value.slice(0, 240))}
                        placeholder="Example: Need 2 bags back"
                        className="rounded-2xl border border-[#eadfc8] bg-white px-4 py-3 text-sm font-normal text-slate-800 outline-none focus:border-[#075c58]"
                      />
                    </label>
                  </div>
                )}

                <label className="mt-4 grid gap-2 text-sm font-bold text-slate-700">
                  Admin notes
                  <textarea
                    value={requestAdminNotes}
                    onChange={(e) => setRequestAdminNotes(e.target.value)}
                    rows={4}
                    placeholder={selected.service === "laundry-rescue" ? "Example: Used 3 NestHelper bags. Customer returned 1. Need 2 bags back at delivery." : "Private notes about the request, quote, scheduling, customer preferences, access, or follow-up."}
                    className="rounded-2xl border border-[#eadfc8] bg-white px-4 py-3 text-sm font-normal text-slate-800 outline-none focus:border-[#075c58]"
                  />
                </label>

                <div className="mt-4 flex flex-wrap items-center gap-3">
                  <button type="button" disabled={requestNotesBusy} onClick={saveRequestInternalNotes} className={getAdminActionClass("primary")}>
                    {requestNotesBusy ? <><ActionSpinner /> Saving...</> : "Save internal notes"}
                  </button>
                  <p className="text-xs font-semibold text-slate-500">This saves to the admin record only. It does not email the customer.</p>
                </div>
              </AdminCollapsibleSection>
            )}

            {collectionName === "serviceRequests" && selected.service === "laundry-rescue" && (
              <AdminCollapsibleSection id="admin-section-repeat-laundry" eyebrow="Repeat laundry" title="Create the next Laundry Rescue pickup">
                <div className="flex flex-col gap-2 sm:flex-row sm:items-start sm:justify-between">
                  <div>
                    <p className="text-xs font-black uppercase tracking-[0.18em] text-[#b98a2f]">Repeat laundry</p>
                    <h4 className="mt-1 text-lg font-black text-[#075c58]">Create a new request for the next pickup</h4>
                    <p className="mt-1 text-xs font-semibold leading-5 text-slate-600">
                      Loads the original laundry answers into editable fields, then creates a fresh Laundry Rescue request. The old request stays as-is.
                    </p>
                  </div>
                  {selected.latestRepeatRequestId && (
                    <div className="rounded-2xl bg-white px-4 py-3 text-xs font-bold text-slate-600">
                      Last repeat: <span className="font-black text-[#075c58]">{String(selected.latestRepeatRequestId)}</span>
                    </div>
                  )}
                </div>

                <div className="mt-4 rounded-2xl border border-[#eadfc8] bg-white/80 p-3 sm:p-4">
                  <p className="text-xs font-black uppercase tracking-[0.18em] text-[#b98a2f]">Repeat details</p>
                  <p className="mt-1 text-xs font-semibold leading-5 text-slate-600">
                    These fields should show the original answers when available, including raw submitted fields. Update anything that changed for this pickup before creating the new request.
                  </p>

                  <div className="mt-4 grid gap-3 md:grid-cols-2">
                    <label className="grid gap-2 text-sm font-bold text-slate-700">
                      Next pickup date
                      <input
                        type="date"
                        value={repeatLaundryDate}
                        onChange={(e) => setRepeatLaundryDate(e.target.value)}
                        className="rounded-2xl border border-[#eadfc8] bg-white px-4 py-3 text-sm font-normal text-slate-800 outline-none focus:border-[#075c58]"
                      />
                    </label>
                    <label className="grid gap-2 text-sm font-bold text-slate-700">
                      Pickup window
                      <input
                        value={repeatLaundryWindow}
                        onChange={(e) => setRepeatLaundryWindow(e.target.value.slice(0, 120))}
                        placeholder="Example: same as last week"
                        className="rounded-2xl border border-[#eadfc8] bg-white px-4 py-3 text-sm font-normal text-slate-800 outline-none focus:border-[#075c58]"
                      />
                    </label>
                    <label className="grid gap-2 text-sm font-bold text-slate-700">
                      Pickup spot
                      <input
                        value={repeatLaundryPickupSpot}
                        onChange={(e) => setRepeatLaundryPickupSpot(e.target.value.slice(0, 160))}
                        placeholder="Example: front door"
                        className="rounded-2xl border border-[#eadfc8] bg-white px-4 py-3 text-sm font-normal text-slate-800 outline-none focus:border-[#075c58]"
                      />
                    </label>
                    <label className="grid gap-2 text-sm font-bold text-slate-700">
                      Return spot
                      <input
                        value={repeatLaundryReturnSpot}
                        onChange={(e) => setRepeatLaundryReturnSpot(e.target.value.slice(0, 160))}
                        placeholder="Example: front door"
                        className="rounded-2xl border border-[#eadfc8] bg-white px-4 py-3 text-sm font-normal text-slate-800 outline-none focus:border-[#075c58]"
                      />
                    </label>
                    <label className="grid gap-2 text-sm font-bold text-slate-700">
                      Detergent preference
                      <input
                        value={repeatLaundryDetergent}
                        onChange={(e) => setRepeatLaundryDetergent(e.target.value.slice(0, 160))}
                        placeholder="Example: child-safe detergent"
                        className="rounded-2xl border border-[#eadfc8] bg-white px-4 py-3 text-sm font-normal text-slate-800 outline-none focus:border-[#075c58]"
                      />
                    </label>
                    <label className="grid gap-2 text-sm font-bold text-slate-700">
                      Laundry amount
                      <input
                        value={repeatLaundryAmount}
                        onChange={(e) => setRepeatLaundryAmount(e.target.value.slice(0, 160))}
                        placeholder="Example: 2 bags"
                        className="rounded-2xl border border-[#eadfc8] bg-white px-4 py-3 text-sm font-normal text-slate-800 outline-none focus:border-[#075c58]"
                      />
                    </label>
                    <label className="grid gap-2 text-sm font-bold text-slate-700">
                      Drying instructions
                      <input
                        value={repeatLaundryDryerPreference}
                        onChange={(e) => setRepeatLaundryDryerPreference(e.target.value.slice(0, 200))}
                        placeholder="Example: low heat / hang dry baby clothes"
                        className="rounded-2xl border border-[#eadfc8] bg-white px-4 py-3 text-sm font-normal text-slate-800 outline-none focus:border-[#075c58]"
                      />
                    </label>
                    <label className="grid gap-2 text-sm font-bold text-slate-700">
                      Folding instructions
                      <input
                        value={repeatLaundryFoldPreference}
                        onChange={(e) => setRepeatLaundryFoldPreference(e.target.value.slice(0, 200))}
                        placeholder="Example: fold everything"
                        className="rounded-2xl border border-[#eadfc8] bg-white px-4 py-3 text-sm font-normal text-slate-800 outline-none focus:border-[#075c58]"
                      />
                    </label>
                  </div>

                  <label className="mt-3 grid gap-2 text-sm font-bold text-slate-700">
                    Special instructions for this pickup
                    <textarea
                      value={repeatLaundrySpecialInstructions}
                      onChange={(e) => setRepeatLaundrySpecialInstructions(e.target.value.slice(0, 500))}
                      rows={3}
                      placeholder="Example: use child-safe detergent; keep baby clothes separate; no dryer sheets"
                      className="rounded-2xl border border-[#eadfc8] bg-white px-4 py-3 text-sm font-normal text-slate-800 outline-none focus:border-[#075c58]"
                    />
                  </label>

                  <div className="mt-3 grid gap-3 md:grid-cols-2">
                    <label className="grid gap-2 text-sm font-bold text-slate-700">
                      Add-on / extra item note
                      <input
                        value={repeatLaundryAddOnNote}
                        onChange={(e) => setRepeatLaundryAddOnNote(e.target.value.slice(0, 240))}
                        placeholder="Optional: comforter, bulky item, extra bags"
                        className="rounded-2xl border border-[#eadfc8] bg-white px-4 py-3 text-sm font-normal text-slate-800 outline-none focus:border-[#075c58]"
                      />
                    </label>
                    <label className="grid gap-2 text-sm font-bold text-slate-700">
                      Internal repeat note
                      <input
                        value={repeatLaundryNote}
                        onChange={(e) => setRepeatLaundryNote(e.target.value.slice(0, 240))}
                        placeholder="Optional: customer confirmed by text"
                        className="rounded-2xl border border-[#eadfc8] bg-white px-4 py-3 text-sm font-normal text-slate-800 outline-none focus:border-[#075c58]"
                      />
                    </label>
                  </div>
                </div>

                <div className="mt-4 flex flex-wrap items-center gap-3">
                  <button type="button" disabled={repeatLaundryBusy} onClick={createRepeatLaundryRequest} className={getAdminActionClass("primary")}>
                    {repeatLaundryBusy ? <><ActionSpinner /> Creating...</> : "Create repeat request"}
                  </button>
                  {repeatLaundryCreatedRequestId && (
                    <button type="button" onClick={() => openCreatedServiceRequest(repeatLaundryCreatedRequestId, "repeat")} className={getAdminActionClass("secondary")}>
                      Open new request
                    </button>
                  )}
                  <p className="text-xs font-semibold text-slate-600">
                    The new request starts unpaid with final dry weight, bag tracking, payment links, and final invoice fields blank.
                  </p>
                </div>
              </AdminCollapsibleSection>
            )}

            {collectionName === "serviceRequests" && selected.service !== "laundry-rescue" && (
              <AdminCollapsibleSection id="admin-section-recurring-service" eyebrow="Repeat / recurring" title="Create a repeat or recurring request">
                <div className="flex flex-col gap-2 sm:flex-row sm:items-start sm:justify-between">
                  <div>
                    <p className="text-xs font-black uppercase tracking-[0.18em] text-[#b98a2f]">Repeat / recurring visit</p>
                    <h4 className="mt-1 text-lg font-black text-[#075c58]">Create a new request for the next visit</h4>
                    <p className="mt-1 text-xs font-semibold leading-5 text-slate-600">
                      Loads the original service details into editable fields, then creates a fresh request. The old request stays unchanged and customers are not emailed automatically.
                    </p>
                  </div>
                  {selected.latestFollowUpRequestId && (
                    <div className="rounded-2xl bg-white px-4 py-3 text-xs font-bold text-slate-600">
                      Last repeat / recurring: <span className="font-black text-[#075c58]">{String(selected.latestFollowUpRequestId)}</span>
                    </div>
                  )}
                </div>

                <div className="mt-4 rounded-2xl border border-[#eadfc8] bg-white/80 p-3 sm:p-4">
                  <p className="text-xs font-black uppercase tracking-[0.18em] text-[#b98a2f]">Next visit details</p>
                  <p className="mt-1 text-xs font-semibold leading-5 text-slate-600">
                    Use this for Whole Home Cleaning, Parent Reset, Specific Area Reset, Move-In/Move-Out, Move Prep, Errand Helper, or Commercial repeat and recurring visits.
                  </p>

                  <div className="mt-4 grid gap-3 md:grid-cols-2">
                    <label className="grid gap-2 text-sm font-bold text-slate-700">
                      Next visit date
                      <input
                        type="date"
                        value={followUpDate}
                        onChange={(e) => setFollowUpDate(e.target.value)}
                        className="rounded-2xl border border-[#eadfc8] bg-white px-4 py-3 text-sm font-normal text-slate-800 outline-none focus:border-[#075c58]"
                      />
                    </label>
                    <label className="grid gap-2 text-sm font-bold text-slate-700">
                      Preferred window
                      <input
                        value={followUpWindow}
                        onChange={(e) => setFollowUpWindow(e.target.value.slice(0, 140))}
                        placeholder="Example: Tuesdays around 10 AM"
                        className="rounded-2xl border border-[#eadfc8] bg-white px-4 py-3 text-sm font-normal text-slate-800 outline-none focus:border-[#075c58]"
                      />
                    </label>
                    <label className="grid gap-2 text-sm font-bold text-slate-700">
                      Service / plan
                      <input
                        value={followUpServiceTitle}
                        onChange={(e) => setFollowUpServiceTitle(e.target.value.slice(0, 180))}
                        placeholder="Example: Whole Home Cleaning"
                        className="rounded-2xl border border-[#eadfc8] bg-white px-4 py-3 text-sm font-normal text-slate-800 outline-none focus:border-[#075c58]"
                      />
                    </label>
                    <label className="grid gap-2 text-sm font-bold text-slate-700">
                      Create as
                      <select
                        value={followUpCreateAs}
                        onChange={(e) => setFollowUpCreateAs(e.target.value === "recurring" ? "recurring" : "one-time")}
                        className="rounded-2xl border border-[#eadfc8] bg-white px-4 py-3 text-sm font-bold text-[#075c58] outline-none focus:border-[#075c58]"
                      >
                        <option value="one-time">One-time repeat</option>
                        <option value="recurring">Recurring visit</option>
                      </select>
                      <span className="text-xs font-semibold leading-5 text-slate-500">Customer cadence can prefill below, but the new request only becomes recurring when you choose Recurring visit here.</span>
                    </label>
                    <label className="grid gap-2 text-sm font-bold text-slate-700">
                      Planned cadence
                      <select
                        value={followUpCadence}
                        onChange={(e) => setFollowUpCadence(e.target.value)}
                        className="rounded-2xl border border-[#eadfc8] bg-white px-4 py-3 text-sm font-bold text-[#075c58] outline-none focus:border-[#075c58]"
                      >
                        <option value="One-time repeat">One-time repeat</option>
                        <option value="Weekly">Weekly</option>
                        <option value="Biweekly">Biweekly</option>
                        <option value="Monthly">Monthly</option>
                        <option value="As needed">As needed</option>
                      </select>
                    </label>
                    <label className="grid gap-2 text-sm font-bold text-slate-700">
                      Agreed price
                      <input
                        value={followUpAgreedPrice}
                        onChange={(e) => setFollowUpAgreedPrice(e.target.value.replace(/[^0-9.]/g, "").slice(0, 10))}
                        inputMode="decimal"
                        placeholder="Optional"
                        className="rounded-2xl border border-[#eadfc8] bg-white px-4 py-3 text-sm font-normal text-slate-800 outline-none focus:border-[#075c58]"
                      />
                    </label>
                    <label className="grid gap-2 text-sm font-bold text-slate-700">
                      Estimated helper hours
                      <input
                        value={followUpEstimatedHours}
                        onChange={(e) => setFollowUpEstimatedHours(e.target.value.slice(0, 80))}
                        placeholder="Example: 3 helper-hours"
                        className="rounded-2xl border border-[#eadfc8] bg-white px-4 py-3 text-sm font-normal text-slate-800 outline-none focus:border-[#075c58]"
                      />
                    </label>
                  </div>

                  <div className="mt-3 grid gap-3 md:grid-cols-2">
                    <label className="grid gap-2 text-sm font-bold text-slate-700">
                      Focus areas
                      <textarea
                        value={followUpFocusAreas}
                        onChange={(e) => setFollowUpFocusAreas(e.target.value.slice(0, 500))}
                        rows={3}
                        placeholder="Example: kitchen, bathrooms, floors, baseboards"
                        className="rounded-2xl border border-[#eadfc8] bg-white px-4 py-3 text-sm font-normal text-slate-800 outline-none focus:border-[#075c58]"
                      />
                    </label>
                    <label className="grid gap-2 text-sm font-bold text-slate-700">
                      Rooms / scope included
                      <textarea
                        value={followUpIncludedRooms}
                        onChange={(e) => setFollowUpIncludedRooms(e.target.value.slice(0, 500))}
                        rows={3}
                        placeholder="Example: 3 bed / 2 bath, kitchen, living room"
                        className="rounded-2xl border border-[#eadfc8] bg-white px-4 py-3 text-sm font-normal text-slate-800 outline-none focus:border-[#075c58]"
                      />
                    </label>
                    <label className="grid gap-2 text-sm font-bold text-slate-700">
                      Supplies preference
                      <input
                        value={followUpSuppliesPreference}
                        onChange={(e) => setFollowUpSuppliesPreference(e.target.value.slice(0, 220))}
                        placeholder="Example: NestHelper supplies / customer supplies"
                        className="rounded-2xl border border-[#eadfc8] bg-white px-4 py-3 text-sm font-normal text-slate-800 outline-none focus:border-[#075c58]"
                      />
                    </label>
                    <label className="grid gap-2 text-sm font-bold text-slate-700">
                      Pet notes
                      <input
                        value={followUpPetNotes}
                        onChange={(e) => setFollowUpPetNotes(e.target.value.slice(0, 220))}
                        placeholder="Example: dog in crate, pet hair focus"
                        className="rounded-2xl border border-[#eadfc8] bg-white px-4 py-3 text-sm font-normal text-slate-800 outline-none focus:border-[#075c58]"
                      />
                    </label>
                  </div>

                  <label className="mt-3 grid gap-2 text-sm font-bold text-slate-700">
                    Special instructions for this visit
                    <textarea
                      value={followUpSpecialInstructions}
                      onChange={(e) => setFollowUpSpecialInstructions(e.target.value.slice(0, 700))}
                      rows={3}
                      placeholder="Example: same as last time, but skip the office this week"
                      className="rounded-2xl border border-[#eadfc8] bg-white px-4 py-3 text-sm font-normal text-slate-800 outline-none focus:border-[#075c58]"
                    />
                  </label>

                  <label className="mt-3 grid gap-2 text-sm font-bold text-slate-700">
                    Internal note
                    <input
                      value={followUpInternalNote}
                      onChange={(e) => setFollowUpInternalNote(e.target.value.slice(0, 300))}
                      placeholder="Optional: customer confirmed repeat / recurring visit by text"
                      className="rounded-2xl border border-[#eadfc8] bg-white px-4 py-3 text-sm font-normal text-slate-800 outline-none focus:border-[#075c58]"
                    />
                  </label>
                </div>

                <div className="mt-4 flex flex-wrap items-center gap-3">
                  <button type="button" disabled={followUpBusy} onClick={createFollowUpServiceRequest} className={getAdminActionClass("primary")}>
                    {followUpBusy ? <><ActionSpinner /> Creating...</> : followUpCreateAs === "recurring" ? "Create recurring request" : "Create repeat request"}
                  </button>
                  {followUpCreatedRequestId && (
                    <button type="button" onClick={() => openCreatedServiceRequest(followUpCreatedRequestId, "follow-up")} className={getAdminActionClass("secondary")}>
                      Open new request
                    </button>
                  )}
                  <p className="text-xs font-semibold text-slate-600">
                    The new request starts unpaid with payment links, invoice links, and completion history blank. Choose One-time repeat for another standalone visit, or Recurring visit for an ongoing service plan.
                  </p>
                </div>
              </AdminCollapsibleSection>
            )}

            {showPaymentActions && (
              <AdminCollapsibleSection id="admin-section-payment" eyebrow="Payment / smart checkout" title="Create invoice or smart checkout">
                <div className="flex flex-col gap-4 lg:flex-row lg:items-start lg:justify-between">
                  <div className="max-w-2xl">
                    <p className="text-xs font-black uppercase tracking-[0.2em] text-[#b98a2f]">{selectedIsCommercial ? "Step 3 — payment" : "Approval + payment"}</p>
                    <h4 className="mt-1 text-xl font-black text-[#075c58]">Choose invoice or quick checkout</h4>
                    <p className="mt-2 text-sm leading-6 text-slate-700">
                      {selectedIsCommercial
                        ? "For Commercial Reset, the itemized Stripe invoice from the saved commercial quote summary is usually the best option. Use quick checkout only for a simple deposit or first payment that does not need a formal invoice PDF."
                        : "Use a Stripe invoice when you want the customer to receive an itemized invoice/PDF from the saved customer payment summary. Use quick checkout for a simple package payment or deposit."}
                    </p>
                    {selected.service === "laundry-rescue" && (
                      <p className="mt-2 rounded-2xl bg-white px-4 py-3 text-sm font-bold text-[#075c58]">
                        For Laundry Rescue, both the saved payment summary amount and quick checkout create a deposit checkout so Stripe can ask the customer to choose auto-charge or a final payment link before delivery. After final dry weight is confirmed, use the final balance section below.
                      </p>
                    )}
                  </div>
                  <div className="rounded-2xl border border-[#d8c18f] bg-white px-4 py-3 text-sm font-bold text-[#075c58] lg:max-w-sm">
                    Invoices use saved builder line items. Quick checkout uses the price mode/custom amount in the quick checkout box.
                  </div>
                </div>

                {selectedIsCommercial && (
                  <div className="mt-4 rounded-3xl border border-cyan-200 bg-white p-4">
                    <div className="flex flex-col gap-3 lg:flex-row lg:items-start lg:justify-between">
                      <div className="max-w-2xl">
                        <p className="text-xs font-black uppercase tracking-[0.16em] text-[#b98a2f]">Recommended for commercial</p>
                        <h5 className="mt-1 text-base font-black text-[#075c58]">Create a Stripe invoice from the saved summary</h5>
                        <p className="mt-1 text-sm leading-6 text-slate-700">
                          Best for commercial customers who expect an itemized invoice/PDF. Save the Commercial Quote Builder first, then create the Stripe invoice. When emailing, NestHelper sends the hosted invoice link in a branded email. A confirmation popup appears before creating because Stripe invoices may cost more than quick checkout.
                        </p>
                      </div>
                      <div className="flex flex-col gap-2 sm:flex-row lg:flex-col">
                        <button type="button" disabled={commercialInvoiceBusy || !hasSavedCommercialQuoteBreakdown} onClick={() => createCommercialInvoice(true)} className={getAdminActionClass("primary")}>
                          {commercialInvoiceBusy ? <><ActionSpinner /> Creating...</> : "Create + email invoice link"}
                        </button>
                        <button type="button" disabled={commercialInvoiceBusy || !hasSavedCommercialQuoteBreakdown} onClick={() => createCommercialInvoice(false)} className={getAdminActionClass("secondary")}>
                          Create invoice only
                        </button>
                      </div>
                    </div>
                    {!hasSavedCommercialQuoteBreakdown && (
                      <p className="mt-3 rounded-2xl bg-amber-50 px-4 py-3 text-xs font-bold leading-5 text-amber-800">Save the Commercial Quote Builder draft first. The invoice uses those saved line items.</p>
                    )}
                    {(selected.commercialInvoiceUrl || selected.commercialInvoicePdf) && (
                      <div className="mt-4 rounded-2xl border border-cyan-100 bg-cyan-50/50 p-4">
                        <p className="text-xs font-black uppercase tracking-[0.16em] text-[#b98a2f]">Current commercial invoice</p>
                        {selected.commercialInvoiceEmailWarning && <p className="mt-2 rounded-2xl bg-amber-50 px-3 py-2 text-xs font-bold text-amber-800">{selected.commercialInvoiceEmailWarning}</p>}
                        {selected.commercialInvoiceServicePeriodLabel && <p className="mt-2 text-xs font-bold text-slate-600">Service period: {selected.commercialInvoiceServicePeriodLabel}</p>}
                        {selected.commercialInvoiceUrl && <p className="mt-2 break-all text-sm text-[#075c58]">{selected.commercialInvoiceUrl}</p>}
                        <div className="mt-3 flex flex-wrap gap-2">
                          {selected.commercialInvoiceUrl && <a href={selected.commercialInvoiceUrl} target="_blank" rel="noreferrer" className="rounded-full bg-[#075c58] px-4 py-2 text-xs font-black text-white shadow-sm transition hover:-translate-y-0.5 hover:bg-[#064b48]">Open invoice</a>}
                          {selected.commercialInvoicePdf && <a href={selected.commercialInvoicePdf} target="_blank" rel="noreferrer" className="rounded-full border border-[#075c58] bg-white px-4 py-2 text-xs font-black text-[#075c58] transition hover:bg-[#f4ecdc]">Open PDF</a>}
                          {selected.commercialInvoiceUrl && <button type="button" onClick={() => copyToClipboard(selected.commercialInvoiceUrl || "")} className="rounded-full border border-[#075c58] bg-white px-4 py-2 text-xs font-black text-[#075c58] transition hover:bg-[#f4ecdc]">Copy invoice link</button>}
                        </div>
                      </div>
                    )}
                    {commercialInvoiceMessage && <p className="mt-3 rounded-2xl bg-emerald-50 px-4 py-3 text-sm font-bold text-emerald-800">{commercialInvoiceMessage}</p>}
                    {commercialInvoiceError && <p className="mt-3 rounded-2xl bg-red-50 px-4 py-3 text-sm font-bold text-red-700">{commercialInvoiceError}</p>}
                  </div>
                )}

                {!selectedIsCommercial && (
                  <div className="mt-4 rounded-3xl border border-cyan-200 bg-white p-4">
                    <div className="flex flex-col gap-3 lg:flex-row lg:items-start lg:justify-between">
                      <div className="max-w-2xl">
                        <p className="text-xs font-black uppercase tracking-[0.16em] text-[#b98a2f]">{selected.service === "laundry-rescue" ? "Laundry deposit approval" : "Optional family invoice"}</p>
                        <h5 className="mt-1 text-base font-black text-[#075c58]">{selected.service === "laundry-rescue" ? "Create a deposit checkout from the saved laundry payment summary" : "Create a Stripe invoice from the saved customer payment summary"}</h5>
                        <p className="mt-1 text-sm leading-6 text-slate-700">
                          {selected.service === "laundry-rescue"
                            ? "This uses the saved payment summary amount to create a taxable, non-refundable Laundry Rescue deposit checkout. Stripe asks the customer to choose auto-charge for the final balance or a final payment link before delivery."
                            : "Use this when you want a formal invoice/PDF instead of only a checkout receipt: Errand Helper, custom family quotes, recurring family help, approved add-ons, or refund/credit documentation. A confirmation popup appears before creating because Stripe invoices may cost more than quick checkout."}
                        </p>
                      </div>
                      <div className="flex flex-col gap-2 sm:flex-row lg:flex-col">
                        <button type="button" disabled={familyInvoiceBusy || !hasSavedFamilyPaymentBreakdown} onClick={() => createFamilyInvoice(true)} className={getAdminActionClass("primary")}>
                          {familyInvoiceBusy ? <><ActionSpinner /> Creating...</> : selected.service === "laundry-rescue" ? "Create + email laundry deposit checkout" : "Create + email family invoice"}
                        </button>
                        <button type="button" disabled={familyInvoiceBusy || !hasSavedFamilyPaymentBreakdown} onClick={() => createFamilyInvoice(false)} className={getAdminActionClass("secondary")}>
                          {selected.service === "laundry-rescue" ? "Create laundry deposit checkout only" : "Create family invoice only"}
                        </button>
                      </div>
                    </div>
                    {!hasSavedFamilyPaymentBreakdown && (
                      <p className="mt-3 rounded-2xl bg-amber-50 px-4 py-3 text-xs font-bold leading-5 text-amber-800">Save the Draft Estimate Builder draft first. For Laundry Rescue, the saved amount becomes the deposit checkout amount; for other services, the invoice uses the saved line items.</p>
                    )}
                    {(selected.familyInvoiceUrl || selected.familyInvoicePdf) && (
                      <div className="mt-4 rounded-2xl border border-cyan-100 bg-cyan-50/50 p-4">
                        <p className="text-xs font-black uppercase tracking-[0.16em] text-[#b98a2f]">{selected.service === "laundry-rescue" ? "Current laundry deposit checkout" : "Current family invoice"}</p>
                        {selected.familyInvoiceEmailWarning && <p className="mt-2 rounded-2xl bg-amber-50 px-3 py-2 text-xs font-bold text-amber-800">{selected.familyInvoiceEmailWarning}</p>}
                        <div className="mt-3 grid gap-2 sm:grid-cols-2 lg:grid-cols-4">
                          <div className="rounded-2xl bg-[#fbf6ea] px-3 py-3">
                            <p className="text-[10px] font-black uppercase tracking-[0.15em] text-[#b98a2f]">Amount sent</p>
                            <p className="mt-1 text-lg font-black text-[#075c58]">{toNumber(selected.familyInvoiceAmountDue) > 0 ? formatMoney(centsToDollars(selected.familyInvoiceAmountDue)) : "Not saved"}</p>
                          </div>
                          <div className="rounded-2xl bg-white px-3 py-3 ring-1 ring-[#eadfc8]">
                            <p className="text-[10px] font-black uppercase tracking-[0.15em] text-slate-500">Service</p>
                            <p className="mt-1 text-sm font-black leading-5 text-[#075c58]">{String(selected.familyInvoiceServiceTitle || selected.checkoutServiceTitle || getAdminDisplayServiceLook(selected).label)}</p>
                          </div>
                          <div className="rounded-2xl bg-white px-3 py-3 ring-1 ring-[#eadfc8]">
                            <p className="text-[10px] font-black uppercase tracking-[0.15em] text-slate-500">Discount / credit</p>
                            <p className="mt-1 text-sm font-black leading-5 text-slate-700">{toNumber(selected.familyInvoiceDiscountAmount) > 0 ? `-${formatMoney(toNumber(selected.familyInvoiceDiscountAmount))}` : "None"}</p>
                            {toNumber(selected.familyInvoiceDiscountAmount) > 0 && <p className="mt-1 text-[11px] font-semibold leading-4 text-slate-500">{String(selected.familyInvoiceDiscountLabel || "Discount / credit")}</p>}
                          </div>
                          <div className="rounded-2xl bg-white px-3 py-3 ring-1 ring-[#eadfc8]">
                            <p className="text-[10px] font-black uppercase tracking-[0.15em] text-slate-500">Created</p>
                            <p className="mt-1 text-xs font-bold leading-5 text-slate-700">{formatDate(selected.familyInvoiceCreatedAt)}</p>
                            <p className="mt-1 text-[11px] font-semibold leading-4 text-slate-500">{selected.familyInvoiceEmailSent ? "NestHelper email sent" : "Invoice created; email send not confirmed"}</p>
                          </div>
                        </div>
                        {selected.familyInvoiceServicePeriodLabel && <p className="mt-2 text-xs font-bold text-slate-600">Service period: {selected.familyInvoiceServicePeriodLabel}</p>}
                        {selected.familyInvoiceUrl && <p className="mt-2 break-all text-sm text-[#075c58]">{selected.familyInvoiceUrl}</p>}
                        <div className="mt-3 flex flex-wrap gap-2">
                          {selected.familyInvoiceUrl && <a href={selected.familyInvoiceUrl} target="_blank" rel="noreferrer" className="rounded-full bg-[#075c58] px-4 py-2 text-xs font-black text-white shadow-sm transition hover:-translate-y-0.5 hover:bg-[#064b48]">{selected.service === "laundry-rescue" ? "Open checkout" : "Open invoice"}</a>}
                          {selected.familyInvoicePdf && <a href={selected.familyInvoicePdf} target="_blank" rel="noreferrer" className="rounded-full border border-[#075c58] bg-white px-4 py-2 text-xs font-black text-[#075c58] transition hover:bg-[#f4ecdc]">Open PDF</a>}
                          {selected.familyInvoiceUrl && <button type="button" onClick={() => copyToClipboard(selected.familyInvoiceUrl || "")} className="rounded-full border border-[#075c58] bg-white px-4 py-2 text-xs font-black text-[#075c58] transition hover:bg-[#f4ecdc]">{selected.service === "laundry-rescue" ? "Copy checkout link" : "Copy invoice link"}</button>}
                        </div>
                      </div>
                    )}
                    {familyInvoiceMessage && <p className="mt-3 rounded-2xl bg-emerald-50 px-4 py-3 text-sm font-bold text-emerald-800">{familyInvoiceMessage}</p>}
                    {familyInvoiceError && <p className="mt-3 rounded-2xl bg-red-50 px-4 py-3 text-sm font-bold text-red-700">{familyInvoiceError}</p>}
                  </div>
                )}

                <div className="mt-4 rounded-3xl border border-[#d8c18f] bg-white p-4">
                  <div className="flex flex-col gap-3 lg:flex-row lg:items-start lg:justify-between">
                    <div className="max-w-2xl">
                      <p className="text-xs font-black uppercase tracking-[0.16em] text-[#b98a2f]">Quick checkout</p>
                      <h5 className="mt-1 text-base font-black text-[#075c58]">Create a smart non-invoice checkout link</h5>
                      <p className="mt-1 text-sm leading-6 text-slate-700">
                        Smart checkout is best for simple package payments, deposits, or small custom payments. The customer receives a NestHelper link that opens Stripe securely and can refresh the Stripe checkout if it expires.
                      </p>
                    </div>
                    <div className="rounded-2xl bg-[#fbf6ea] px-4 py-3 text-xs font-bold leading-5 text-slate-700 lg:max-w-sm">
                      {selectedIsCommercial
                        ? "Commercial smart checkout uses the custom first-payment amount below. Use the invoice option for formal itemized records."
                        : selectedServiceKey === "laundry-rescue"
                          ? "Laundry Rescue smart checkout uses the standard $59 intro minimum by default. Use Advanced only if you intentionally approved a different deposit amount."
                          : "Smart checkout uses the standard package price unless you choose a custom reviewed amount. Invoices use the saved customer payment summary instead."}
                    </div>
                  </div>

                  {!selectedIsCommercial && selectedServiceKey !== "laundry-rescue" && (
                    <div className="mt-4 grid gap-2 sm:max-w-sm">
                      <label className="text-xs font-black uppercase tracking-[0.16em] text-slate-500">Smart checkout amount</label>
                      <select
                        value={checkoutMode}
                        onChange={(e) => setCheckoutMode(e.target.value as CheckoutMode)}
                        className="rounded-2xl border border-[#d8c18f] bg-white px-4 py-3 text-sm font-bold text-[#075c58] outline-none focus:border-[#075c58]"
                      >
                        {!selectedRequiresReviewedCheckoutAmount && <option value="standard">Standard package price</option>}
                        <option value="custom">{selectedRequiresReviewedCheckoutAmount ? "Reviewed/custom amount" : "Custom reviewed amount"}</option>
                      </select>
                    </div>
                  )}

                  {!selectedIsCommercial && selectedServiceKey === "laundry-rescue" && (
                    <div className="mt-4 rounded-3xl border border-[#eadfc8] bg-[#fbf6ea] p-4">
                      <p className="text-xs font-black uppercase tracking-[0.16em] text-[#b98a2f]">Laundry smart checkout amount</p>
                      <h5 className="mt-1 text-base font-black text-[#075c58]">
                        {isCustomCheckoutMode ? "Advanced custom deposit selected" : "Standard $59 intro minimum selected"}
                      </h5>
                      <p className="mt-1 text-sm font-semibold leading-6 text-slate-700">
                        {isCustomCheckoutMode
                          ? "Use this only when Leo/Gen intentionally approved a different Laundry Rescue deposit amount. The final balance is still handled after final dry weight is confirmed."
                          : "This is the normal Laundry Rescue flow: collect the standard intro minimum now, then handle any final balance after final dry weight is confirmed."}
                      </p>
                      <div className="mt-3 flex flex-wrap gap-2">
                        {isCustomCheckoutMode ? (
                          <button
                            type="button"
                            onClick={() => setCheckoutMode("standard")}
                            className="rounded-full border border-[#075c58] bg-white px-4 py-2 text-xs font-black text-[#075c58] transition hover:bg-[#f4ecdc]"
                          >
                            Use standard $59 intro minimum
                          </button>
                        ) : (
                          <button
                            type="button"
                            onClick={() => setCheckoutMode("custom")}
                            className="rounded-full border border-[#d8c18f] bg-white px-4 py-2 text-xs font-black text-slate-700 transition hover:border-[#075c58] hover:text-[#075c58]"
                          >
                            Advanced: use custom deposit amount
                          </button>
                        )}
                      </div>
                    </div>
                  )}

                  {selectedIsCommercial && (
                    <input type="hidden" value={checkoutMode} readOnly aria-hidden="true" />
                  )}

                  {isCustomCheckoutMode && (
                    <div className="mt-4 rounded-3xl border border-[#eadfc8] bg-[#fbf6ea] p-4">
                      <div>
                        <p className="text-xs font-black uppercase tracking-[0.16em] text-[#b98a2f]">{selectedIsCommercial ? "Smart first-payment checkout" : selectedServiceKey === "laundry-rescue" ? "Advanced custom laundry deposit" : selectedRequiresReviewedCheckoutAmount ? "Reviewed smart checkout" : "Custom smart checkout"}</p>
                        <h5 className="mt-1 text-base font-black text-[#075c58]">{selectedIsCommercial ? "Amount the customer pays before scheduling" : selectedServiceKey === "laundry-rescue" ? "Custom deposit amount" : selectedRequiresReviewedCheckoutAmount ? "Reviewed/custom starting amount" : "Reviewed custom starting amount"}</h5>
                        <p className="mt-1 text-sm leading-6 text-slate-700">
                          {selectedIsCommercial
                            ? "Use this only when you want a simple checkout link instead of a formal invoice. It should match the approved first-payment amount."
                            : selectedServiceKey === "laundry-rescue"
                              ? "Advanced only: use this if you intentionally approved a Laundry Rescue deposit other than the standard $59 intro minimum. Final balance still happens after final dry weight is confirmed."
                              : selectedRequiresReviewedCheckoutAmount
                                ? "This service depends on the property, condition, scope, photos, pets, and add-ons, so smart checkout uses a reviewed/custom amount instead of a standard package price."
                                : "Use this when the first smart checkout should not match the standard package price, such as a custom approved scope, special deposit, extra starting time, or service-area adjustment."}
                        </p>
                      </div>
                      <div className="mt-4 grid gap-3 md:grid-cols-[0.7fr_1.3fr]">
                        <label className="grid gap-2 text-sm font-bold text-slate-700">
                          {selectedIsCommercial ? "Amount to collect now" : selectedServiceKey === "laundry-rescue" ? "Custom deposit amount" : "Amount"}
                          <input
                            value={customInitialAmount}
                            onChange={(e) => setCustomInitialAmount(e.target.value)}
                            inputMode="decimal"
                            placeholder={selectedServiceKey === "laundry-rescue" ? "59" : "199"}
                            className="rounded-2xl border border-[#eadfc8] bg-white px-4 py-3 text-sm outline-none focus:border-[#075c58]"
                          />
                        </label>
                        <label className="grid gap-2 text-sm font-bold text-slate-700">
                          Checkout title
                          <input
                            value={customInitialTitle}
                            onChange={(e) => setCustomInitialTitle(e.target.value)}
                            placeholder={selectedServiceKey === "laundry-rescue" ? "Laundry Rescue custom deposit" : selectedServiceKey === "commercial-reset" ? "Commercial Reset approved quote" : selectedServiceKey === "move-out-cleaning" ? "Move-In / Move-Out Cleaning reviewed checkout" : selectedServiceKey === "specific-area-reset" ? "Specific Area(s) Reset reviewed checkout" : selectedServiceKey === "whole-home-reset" ? "Whole Home Cleaning reviewed checkout" : selectedServiceKey === "family-reset-3hr" ? "Parent Reset Plan checkout" : "Custom checkout"}
                            className="rounded-2xl border border-[#eadfc8] bg-white px-4 py-3 text-sm outline-none focus:border-[#075c58]"
                          />
                        </label>
                      </div>
                      <label className="mt-3 grid gap-2 text-sm font-bold text-slate-700">
                        Optional customer note
                        <textarea
                          value={customInitialNote}
                          onChange={(e) => setCustomInitialNote(e.target.value)}
                          rows={3}
                          placeholder={selectedIsCommercial ? "Example: Approved Commercial Reset first payment. Add-ons or scope changes are reviewed before any additional charge." : "Example: Custom approved starting amount for 3.5 hours after request review. Any additional approved time or mileage would be billed separately."}
                          className="rounded-2xl border border-[#eadfc8] bg-white px-4 py-3 text-sm font-normal text-slate-800 outline-none focus:border-[#075c58]"
                        />
                      </label>
                    </div>
                  )}

                  {selectedIsCommercial && isCustomCheckoutMode && (
                    <div className="mt-4 rounded-3xl border border-[#d8c18f] bg-[#fbf6ea] p-4">
                      <label className="flex gap-3 text-sm font-bold text-slate-700">
                        <input
                          type="checkbox"
                          checked={includeCommercialQuoteBreakdown}
                          onChange={(e) => setIncludeCommercialQuoteBreakdown(e.target.checked)}
                          disabled={!hasSavedCommercialQuoteBreakdown}
                          className="mt-1 h-4 w-4 rounded border-[#d8c18f] accent-[#075c58]"
                        />
                        <span>
                          <span className="block text-[#075c58]">Include saved commercial quote summary in the quick checkout email</span>
                          <span className="mt-1 block text-xs font-semibold leading-5 text-slate-600">
                            This only affects the smart checkout email. For a true itemized customer record, use the Stripe invoice option above instead.
                          </span>
                        </span>
                      </label>
                      {!hasSavedCommercialQuoteBreakdown && (
                        <p className="mt-3 rounded-2xl bg-amber-50 px-4 py-3 text-xs font-bold leading-5 text-amber-800">
                          No saved commercial quote summary is available yet. Save the Commercial Quote Builder draft first, then this checkbox will be available.
                        </p>
                      )}
                    </div>
                  )}

                  {!selectedIsCommercial && (
                    <div className="mt-4 rounded-3xl border border-[#d8c18f] bg-[#fbf6ea] p-4">
                      <label className="flex gap-3 text-sm font-bold text-slate-700">
                        <input
                          type="checkbox"
                          checked={includeFamilyPaymentBreakdown}
                          onChange={(e) => setIncludeFamilyPaymentBreakdown(e.target.checked)}
                          disabled={!hasSavedFamilyPaymentBreakdown}
                          className="mt-1 h-4 w-4 rounded border-[#d8c18f] accent-[#075c58]"
                        />
                        <span>
                          <span className="block text-[#075c58]">Include saved customer payment summary in the quick checkout email</span>
                          <span className="mt-1 block text-xs font-semibold leading-5 text-slate-600">
                            Use this when you want the customer to see the package, custom amount, recurring plan, laundry note, discount, or credit details before paying by smart checkout.
                          </span>
                        </span>
                      </label>
                      {!hasSavedFamilyPaymentBreakdown && (
                        <p className="mt-3 rounded-2xl bg-amber-50 px-4 py-3 text-xs font-bold leading-5 text-amber-800">
                          No saved customer payment summary is available yet. Save the Draft Estimate Builder draft first, then this checkbox will be available.
                        </p>
                      )}
                    </div>
                  )}

                  {selectedServiceKey === "laundry-rescue" && (
                    <div className="mt-4 rounded-3xl border border-rose-100 bg-rose-50 px-4 py-3 text-sm leading-6 text-rose-900">
                      <p className="font-black text-rose-950">Laundry deposit checkout note</p>
                      <p className="mt-1 font-semibold">
                        This creates the non-refundable, taxable Laundry Rescue intro minimum checkout. The $59 minimum includes pickup, wash, dry, fold, return, and up to about 26.2 lbs. Stripe will ask the customer to choose auto-charge or a final payment link before delivery for any additional weight/add-ons.
                      </p>
                    </div>
                  )}

                  {selectedServiceKey === "laundry-rescue" && (
                    <div className="mt-4 rounded-3xl border border-[#eadfc8] bg-white px-4 py-3 text-sm leading-6 text-slate-700">
                      <label className="flex items-start gap-3 font-bold text-slate-800">
                        <input
                          type="checkbox"
                          checked={laundryManualSalesTax}
                          onChange={(e) => setLaundryManualSalesTax(e.target.checked)}
                          className="mt-1 h-4 w-4 accent-[#075c58]"
                        />
                        <span>
                          Apply manual WA sales tax
                          <span className="mt-1 block text-xs font-semibold leading-5 text-slate-600">
                            Use this for Laundry Rescue checkout and final balance. Verify the local tax rate before sending.
                          </span>
                        </span>
                      </label>
                      {laundryManualSalesTax && (
                        <div className="mt-3 space-y-3">
                          <div className="grid gap-3 sm:grid-cols-2">
                            <label className="grid gap-2 text-sm font-bold text-slate-700">
                              Tax lookup ZIP
                              <input
                                value={laundryTaxLookupZip}
                                onChange={(e) => setLaundryTaxLookupZip(e.target.value.replace(/[^0-9-]/g, "").slice(0, 10))}
                                inputMode="numeric"
                                placeholder="From request"
                                className="rounded-2xl border border-[#eadfc8] bg-white px-4 py-3 text-sm outline-none focus:border-[#075c58]"
                              />
                              <span className="text-[11px] font-bold leading-4 text-slate-500">
                                Auto-filled from the request. Edit only if the service ZIP is wrong.
                              </span>
                            </label>
                            <label className="grid gap-2 text-sm font-bold text-slate-700">
                              Sales tax rate %
                              <input
                                value={laundryManualSalesTaxRate}
                                onChange={(e) => setLaundryManualSalesTaxRate(e.target.value)}
                                inputMode="decimal"
                                placeholder="Example: 10.3"
                                className="rounded-2xl border border-[#eadfc8] bg-white px-4 py-3 text-sm outline-none focus:border-[#075c58]"
                              />
                              <span className="text-[11px] font-bold leading-4 text-slate-500">
                                The lookup can fill this for you. Review before sending.
                              </span>
                            </label>
                          </div>

                          <div className="rounded-2xl bg-[#fbf6ea] px-4 py-3 text-xs font-bold leading-5 text-slate-600">
                            <p>
                              Use “Lookup + fill rate” to pull the WA DOR rate from the request address/ZIP. If the lookup cannot match cleanly, use the DOR page or copy the address and enter the rate manually.
                            </p>
                            {laundryTaxLookupAddress && (
                              <p className="mt-2 text-slate-700">
                                Request address: <span className="font-black text-[#075c58]">{laundryTaxLookupAddress}</span>
                              </p>
                            )}
                            <div className="mt-3 grid gap-2 sm:grid-cols-3">
                              <button
                                type="button"
                                onClick={lookupLaundryTaxRateFromDor}
                                disabled={laundryTaxLookupBusy || !laundryTaxLookupZip}
                                className="inline-flex min-h-10 items-center justify-center rounded-2xl bg-[#075c58] px-4 py-2 text-xs font-black text-white shadow-sm transition hover:bg-[#064b48] disabled:cursor-not-allowed disabled:opacity-50"
                              >
                                {laundryTaxLookupBusy ? <><ActionSpinner /> Looking up...</> : "Lookup + fill rate"}
                              </button>
                              <button
                                type="button"
                                onClick={() => {
                                  if (laundryDorLookupUrl) window.open(laundryDorLookupUrl, "_blank", "noopener,noreferrer");
                                }}
                                disabled={!laundryDorLookupUrl}
                                className="inline-flex min-h-10 items-center justify-center rounded-2xl border border-[#d8c18f] bg-white px-4 py-2 text-xs font-black text-slate-700 shadow-sm transition hover:border-[#075c58] hover:text-[#075c58] disabled:cursor-not-allowed disabled:opacity-50"
                              >
                                Open DOR page
                              </button>
                              <button
                                type="button"
                                onClick={async () => {
                                  if (!laundryTaxLookupCopyText) return;
                                  await copyPlainTextToClipboard(laundryTaxLookupCopyText);
                                  setCheckoutMessage("WA DOR tax lookup address copied.");
                                }}
                                disabled={!laundryTaxLookupCopyText}
                                className="inline-flex min-h-10 items-center justify-center rounded-2xl border border-[#d8c18f] bg-white px-4 py-2 text-xs font-black text-slate-700 shadow-sm transition hover:border-[#075c58] hover:text-[#075c58] disabled:cursor-not-allowed disabled:opacity-50"
                              >
                                Copy address
                              </button>
                            </div>
                            <p className="mt-3">
                              Failsafe: if the $59 intro minimum is taxed now, the final invoice taxes only additional weight/add-ons. If the intro minimum was paid without tax, the final invoice can add a one-time catch-up for the missed $59 tax without charging the $59 again.
                            </p>
                          </div>
                        </div>
                      )}
                    </div>
                  )}

                  <div className="mt-4 grid gap-3 md:grid-cols-2">
                    <button
                      type="button"
                      disabled={checkoutBusy}
                      onClick={() => createPaymentLink(true)}
                      className={getAdminActionClass("primary")}
                    >
                      {checkoutBusy
                        ? <><ActionSpinner /> Creating...</>
                        : selectedIsCommercial
                          ? "Create + email smart first-payment checkout link"
                          : selectedServiceKey === "laundry-rescue"
                            ? "Create + email smart intro minimum checkout link"
                            : "Create + email smart checkout link"}
                    </button>
                    <button
                      type="button"
                      disabled={checkoutBusy}
                      onClick={() => createPaymentLink(false)}
                      className={getAdminActionClass("secondary")}
                    >
                      {selectedIsCommercial
                        ? "Create smart first-payment checkout link only"
                        : selectedServiceKey === "laundry-rescue"
                          ? "Create smart intro minimum checkout link only"
                          : "Create smart checkout link only"}
                    </button>
                  </div>
                </div>

                {selected.checkoutUrl && (
                  <div className="mt-4 rounded-2xl border border-[#eadfc8] bg-white p-4">
                    <p className="text-xs font-black uppercase tracking-[0.16em] text-[#b98a2f]">Current customer checkout link</p>
                    <p className="mt-1 text-xs font-bold leading-5 text-slate-600">Send the NestHelper customer checkout link when possible. It opens Stripe securely and can refresh the Stripe checkout session if it expires.</p>
                    <div className="mt-3 grid gap-2 sm:grid-cols-2 lg:grid-cols-4">
                      <div className="rounded-2xl bg-[#fbf6ea] px-3 py-3">
                        <p className="text-[10px] font-black uppercase tracking-[0.15em] text-[#b98a2f]">Amount sent</p>
                        <p className="mt-1 text-lg font-black text-[#075c58]">
                          {selectedCheckoutTotal > 0
                            ? formatMoney(selectedCheckoutTotal)
                            : selectedCheckoutLegacyAmount > 0
                              ? formatMoney(selectedCheckoutLegacyAmount)
                              : "Not saved"}
                        </p>
                        {selectedCheckoutTotal <= 0 && selectedCheckoutLegacyAmount > 0 && (
                          <p className="mt-1 text-[11px] font-semibold leading-4 text-slate-500">Older checkout: saved pre-tax/custom amount.</p>
                        )}
                      </div>
                      <div className="rounded-2xl bg-slate-50 px-3 py-3">
                        <p className="text-[10px] font-black uppercase tracking-[0.15em] text-slate-500">Service</p>
                        <p className="mt-1 text-sm font-black leading-5 text-[#075c58]">{selectedCheckoutServiceTitle}</p>
                      </div>
                      <div className="rounded-2xl bg-slate-50 px-3 py-3">
                        <p className="text-[10px] font-black uppercase tracking-[0.15em] text-slate-500">Discount / credit</p>
                        <p className="mt-1 text-sm font-black leading-5 text-slate-700">
                          {selectedCheckoutDiscountAmount > 0 ? `-${formatMoney(selectedCheckoutDiscountAmount)}` : "None"}
                        </p>
                        {selectedCheckoutDiscountAmount > 0 && <p className="mt-1 text-[11px] font-semibold leading-4 text-slate-500">{selectedCheckoutDiscountLabel}</p>}
                      </div>
                      <div className="rounded-2xl bg-slate-50 px-3 py-3">
                        <p className="text-[10px] font-black uppercase tracking-[0.15em] text-slate-500">Created</p>
                        <p className="mt-1 text-xs font-bold leading-5 text-slate-700">{formatDate(selected.checkoutCreatedAt)}</p>
                        <p className="mt-1 text-[11px] font-semibold leading-4 text-slate-500">{selected.checkoutEmailSent ? "NestHelper email sent" : "Link created; email send not confirmed"}</p>
                      </div>
                    </div>
                    {selectedCheckoutTotal > 0 && (selectedCheckoutSubtotal > 0 || selectedCheckoutTaxAmount > 0) && (
                      <p className="mt-2 text-xs font-semibold leading-5 text-slate-500">
                        Checkout snapshot: {formatMoney(selectedCheckoutSubtotal || selectedCheckoutTotal)} before tax
                        {selectedCheckoutTaxAmount > 0 ? ` + ${formatMoney(selectedCheckoutTaxAmount)} sales tax` : ""}.
                      </p>
                    )}
                    {selectedCheckoutTotal <= 0 && selectedCheckoutLegacyAmount <= 0 && (
                      <div className="mt-2 rounded-xl bg-amber-50 px-3 py-3 text-xs font-bold leading-5 text-amber-800">
                        <p>This older checkout was created before exact checkout totals were saved. New checkout links keep an amount snapshot automatically.</p>
                        {selected.checkoutSessionId ? (
                          <button
                            type="button"
                            onClick={recoverCheckoutSnapshot}
                            disabled={checkoutSnapshotBusy}
                            className="mt-2 rounded-full border border-amber-300 bg-white px-3 py-1.5 text-xs font-black text-amber-900 transition hover:border-amber-500 disabled:cursor-not-allowed disabled:opacity-60"
                          >
                            {checkoutSnapshotBusy ? "Recovering from Stripe..." : "Recover amount from Stripe"}
                          </button>
                        ) : (
                          <p className="mt-1 text-[11px] font-semibold">No saved Stripe session ID is available for this older link, so its exact historical amount cannot be recovered automatically.</p>
                        )}
                      </div>
                    )}
                    {checkoutSnapshotMessage && <p className="mt-2 rounded-xl bg-emerald-50 px-3 py-2 text-xs font-bold leading-5 text-emerald-800">{checkoutSnapshotMessage}</p>}
                    {checkoutSnapshotError && <p className="mt-2 rounded-xl bg-red-50 px-3 py-2 text-xs font-bold leading-5 text-red-700">{checkoutSnapshotError}</p>}
                    <p className="mt-2 break-all text-sm text-[#075c58]">{selected.checkoutUrl}</p>
                    <div className="mt-3 flex flex-wrap gap-2">
                      <a href={selected.checkoutUrl} target="_blank" rel="noreferrer" className="rounded-full bg-[#075c58] px-4 py-2 text-xs font-black text-white shadow-sm transition hover:-translate-y-0.5 hover:bg-[#064b48]">Open customer checkout link</a>
                      <button type="button" onClick={() => copyToClipboard(selected.checkoutUrl || "")} className="rounded-full border border-[#075c58] bg-white px-4 py-2 text-xs font-black text-[#075c58] transition hover:bg-[#f4ecdc]">Copy customer checkout link</button>
                    </div>
                    {selected.stripeCheckoutUrl && selected.stripeCheckoutUrl !== selected.checkoutUrl && (
                      <div className="mt-4 rounded-2xl bg-slate-50 px-4 py-3">
                        <p className="text-xs font-black uppercase tracking-[0.16em] text-slate-500">Backup raw Stripe URL</p>
                        <p className="mt-1 text-xs font-semibold leading-5 text-slate-600">Backup only. This raw Stripe session still expires; the customer checkout link above is the better link to send.</p>
                        <p className="mt-2 break-all text-xs text-slate-600">{selected.stripeCheckoutUrl}</p>
                        <div className="mt-3 flex flex-wrap gap-2">
                          <a href={selected.stripeCheckoutUrl} target="_blank" rel="noreferrer" className="rounded-full border border-[#075c58] bg-white px-4 py-2 text-xs font-black text-[#075c58] transition hover:bg-[#f4ecdc]">Open raw Stripe link</a>
                          <button type="button" onClick={() => copyToClipboard(selected.stripeCheckoutUrl || "")} className="rounded-full border border-[#d8c18f] bg-white px-4 py-2 text-xs font-black text-slate-700 transition hover:border-[#075c58] hover:text-[#075c58]">Copy raw Stripe link</button>
                        </div>
                      </div>
                    )}
                  </div>
                )}

                {checkoutMessage && <p className="mt-3 rounded-2xl bg-emerald-50 px-4 py-3 text-sm font-bold text-emerald-800">{checkoutMessage}</p>}
                {checkoutError && <p className="mt-3 rounded-2xl bg-red-50 px-4 py-3 text-sm font-bold text-red-700">{checkoutError}</p>}
              </AdminCollapsibleSection>
            )}

            {showLaundryFinalBalance && (
              <AdminCollapsibleSection id="admin-section-laundry-final" eyebrow="Laundry final balance" title="Handle final laundry payment or auto-charge">
                <div className="flex flex-col gap-3 lg:flex-row lg:items-start lg:justify-between">
                  <div className="max-w-2xl">
                    <p className="text-xs font-black uppercase tracking-[0.2em] text-[#b98a2f]">
                      {laundryAutoChargeAuthorized ? "Laundry auto-charge final balance" : "Laundry final balance"}
                    </p>
                    <h4 className="mt-1 text-xl font-black text-[#075c58]">
                      {laundryAutoChargeAuthorized ? "Create invoice + auto-charge saved card" : "Send a stable final payment link before delivery"}
                    </h4>
                    <p className="mt-2 text-sm leading-6 text-slate-700">
                      {laundryAutoChargeAuthorized
                        ? "The customer chose auto-charge during intro-minimum checkout. Enter the final dry weight, additional lb rate, add-ons, and minimum already paid; NestHelper creates an itemized Stripe invoice for additional weight/add-ons and charges the saved payment method instead of showing a manual sender section."
                        : "The customer chose a final payment link before delivery, or no auto-charge authorization is saved. Enter the final dry weight, additional lb rate, add-ons, and minimum already paid; NestHelper creates a stable nesthelperwa.com payment link that opens a secure itemized Stripe checkout and refreshes if the Stripe session expires."}
                    </p>
                  </div>
                  <StatusBadge status={String(selected.laundryPaymentStatus || selected.paymentStatus || selected.status || "New")} />
                </div>

                <div className="mt-4 grid gap-3 md:grid-cols-2">
                  <div className="rounded-2xl border border-[#eadfc8] bg-[#fbf6ea] p-4 text-sm leading-6 text-slate-700">
                    <p className="text-xs font-black uppercase tracking-[0.16em] text-[#b98a2f]">Customer final-payment choice</p>
                    <p className="mt-1 font-black text-[#075c58]">{selected.laundryFinalPaymentPreferenceLabel || "Not captured yet"}</p>
                    <p className="mt-1 text-xs font-semibold text-slate-600">
                      The intro minimum is non-refundable and taxable. The final payment charges additional laundry/add-ons. If manual tax is on and the intro minimum was not taxed, it adds a one-time tax catch-up without charging the $59 again.
                    </p>
                  </div>
                  {laundryAutoChargeAuthorized ? (
                    <div className={`rounded-2xl border p-4 text-sm leading-6 ${laundryAutoChargeReady ? "border-emerald-100 bg-emerald-50 text-emerald-900" : "border-amber-200 bg-amber-50 text-amber-900"}`}>
                      <p className="text-xs font-black uppercase tracking-[0.16em]">Auto-charge status</p>
                      <p className="mt-1 font-black">{laundryAutoChargeReady ? "Saved Stripe payment method ready" : "Auto-charge was selected, but the saved card is missing"}</p>
                      <p className="mt-1 text-xs font-semibold">
                        {laundryAutoChargeReady
                          ? "The final action below will create the invoice and charge the saved card. Do not send a separate final payment request unless auto-charge fails."
                          : selected.laundryAutoChargeError || "Use a manual final payment link or have the customer re-authorize the laundry deposit checkout before auto-charging."}
                      </p>
                    </div>
                  ) : (
                    <div className="rounded-2xl border border-amber-200 bg-amber-50 p-4 text-sm leading-6 text-amber-900">
                      <p className="text-xs font-black uppercase tracking-[0.16em]">Hold until paid</p>
                      <p className="mt-1 font-black">Send the stable final payment link before delivery</p>
                      <p className="mt-1 text-xs font-semibold">Use the final payment-link buttons below. Laundry should not be released until the balance is fully paid.</p>
                    </div>
                  )}
                </div>

                {laundryFinalAlreadyPaid && (
                  <p className="mt-4 rounded-2xl bg-emerald-50 px-4 py-3 text-sm font-bold text-emerald-800">
                    This request already shows the final laundry balance as paid. Do not create another final payment link, invoice, or auto-charge unless you intentionally need a correction.
                  </p>
                )}

                <div className="mt-4 grid gap-3 md:grid-cols-4">
                  <label className="grid gap-2 text-sm font-bold text-slate-700">
                    Final dry weight lbs
                    <input
                      value={laundryDryWeightLbs}
                      onChange={(e) => setLaundryDryWeightLbs(e.target.value)}
                      inputMode="decimal"
                      placeholder="24"
                      className="rounded-2xl border border-[#eadfc8] bg-white px-4 py-3 text-sm outline-none focus:border-[#075c58]"
                    />
                  </label>
                  <label className="grid gap-2 text-sm font-bold text-slate-700">
                    Additional lb rate
                    <input
                      value={laundryRatePerLb}
                      onChange={(e) => setLaundryRatePerLb(e.target.value)}
                      inputMode="decimal"
                      className="rounded-2xl border border-[#eadfc8] bg-white px-4 py-3 text-sm outline-none focus:border-[#075c58]"
                    />
                  </label>
                  <label className="grid gap-2 text-sm font-bold text-slate-700">
                    Add-ons / bulky
                    <input
                      value={laundryAddOnsAmount}
                      onChange={(e) => setLaundryAddOnsAmount(e.target.value)}
                      inputMode="decimal"
                      placeholder="0"
                      className="rounded-2xl border border-[#eadfc8] bg-white px-4 py-3 text-sm outline-none focus:border-[#075c58]"
                    />
                  </label>
                  <label className="grid gap-2 text-sm font-bold text-slate-700">
                    Minimum already paid
                    <input
                      value={laundryDepositCredit}
                      onChange={(e) => setLaundryDepositCredit(e.target.value)}
                      inputMode="decimal"
                      className="rounded-2xl border border-[#eadfc8] bg-white px-4 py-3 text-sm outline-none focus:border-[#075c58]"
                    />
                  </label>
                </div>

                <p className="mt-3 rounded-2xl border border-[#eadfc8] bg-white px-4 py-3 text-xs font-bold leading-5 text-slate-600">
                  The $59 Laundry Rescue intro minimum already includes pickup, wash, dry, fold, return, and up to about 26.2 lbs. This final-balance tool charges only additional laundry above the included weight, plus approved add-ons or bulky items. If manual tax is on and the intro minimum was not taxed, it adds a one-time tax catch-up without charging the $59 again.
                </p>

                <div className="mt-3 rounded-2xl border border-[#eadfc8] bg-white px-4 py-3 text-xs font-bold leading-5 text-slate-600">
                  <p className="font-black uppercase tracking-[0.14em] text-[#b98a2f]">Laundry tax failsafe</p>
                  <p className="mt-1">
                    {laundryManualSalesTax && laundryTaxRateNumber > 0
                      ? laundryDepositTaxAlreadyCollected
                        ? `Intro minimum tax already appears collected (${formatMoney(laundryDepositTaxCollectedAmount)}). Final invoice will tax only additional weight/add-ons.`
                        : `Intro minimum tax does not appear collected. Final invoice will add about ${formatMoney(laundryDepositTaxCatchUpAmount)} tax catch-up for the $59 minimum, plus estimated tax on additional items.`
                      : "Manual sales tax is off or no rate is entered. No tax catch-up or final sales tax will be added."}
                  </p>
                </div>

                <div className="mt-4 grid gap-3 rounded-2xl bg-[#fbf6ea] p-4 text-sm md:grid-cols-4">
                  <div>
                    <p className="font-black uppercase tracking-[0.14em] text-[#b98a2f]">Additional total before tax</p>
                    <p className="mt-1 text-xl font-black text-[#075c58]">{formatMoney(laundrySubtotal)}</p>
                  </div>
                  <div>
                    <p className="font-black uppercase tracking-[0.14em] text-[#b98a2f]">Included weight</p>
                    <p className="mt-1 text-xl font-black text-[#075c58]">{laundryIncludedWeightLbs.toFixed(1)} lb</p>
                  </div>
                  <div>
                    <p className="font-black uppercase tracking-[0.14em] text-[#b98a2f]">Final taxable balance</p>
                    <p className="mt-1 text-xl font-black text-[#075c58]">{formatMoney(laundryBalanceDue)}</p>
                  </div>
                  <div>
                    <p className="font-black uppercase tracking-[0.14em] text-[#b98a2f]">Estimated total w/ tax</p>
                    <p className="mt-1 text-xl font-black text-[#075c58]">{formatMoney(laundryEstimatedFinalTotalWithTax)}</p>
                  </div>
                </div>

                <label className="mt-4 grid gap-2 text-sm font-bold text-slate-700">
                  Optional final balance note
                  <textarea
                    value={laundryFinalNote}
                    onChange={(e) => setLaundryFinalNote(e.target.value)}
                    placeholder="Example: 32 lbs final dry weight, fragrance-free detergent, low heat dry. $59 minimum already includes up to about 26.2 lbs."
                    rows={3}
                    className="rounded-2xl border border-[#eadfc8] bg-white px-4 py-3 text-sm font-normal text-slate-800 outline-none focus:border-[#075c58]"
                  />
                </label>

                {laundryAutoChargeAuthorized ? (
                  <div className="mt-4">
                    <button
                      type="button"
                      disabled={laundryFinalBusy || laundryFinalAlreadyPaid || !laundryAutoChargeReady}
                      onClick={() => createLaundryFinalBalance(false)}
                      className={getAdminActionClass("primary")}
                    >
                      {laundryFinalBusy ? <><ActionSpinner /> Charging...</> : "Create invoice + auto-charge saved card"}
                    </button>
                    {!laundryAutoChargeReady && (
                      <p className="mt-2 text-xs font-bold text-amber-800">Auto-charge is not ready, so the charge button is disabled to avoid a failed or duplicate billing attempt.</p>
                    )}
                  </div>
                ) : (
                  <div className="mt-4 grid gap-3 md:grid-cols-2">
                    <button
                      type="button"
                      disabled={laundryFinalBusy || laundryFinalAlreadyPaid}
                      onClick={() => createLaundryFinalBalance(true)}
                      className={getAdminActionClass("primary")}
                    >
                      {laundryFinalBusy ? <><ActionSpinner /> Creating...</> : "Create + email final payment link"}
                    </button>
                    <button
                      type="button"
                      disabled={laundryFinalBusy || laundryFinalAlreadyPaid}
                      onClick={() => createLaundryFinalBalance(false)}
                      className={getAdminActionClass("secondary")}
                    >
                      Create final payment link only
                    </button>
                  </div>
                )}

                {selected.laundryFinalCheckoutUrl && (
                  <div className="mt-4 rounded-2xl border border-[#eadfc8] bg-[#fbf6ea] p-4">
                    <p className="text-xs font-black uppercase tracking-[0.16em] text-[#b98a2f]">Current stable final balance payment link</p>
                    <p className="mt-2 break-all text-sm text-[#075c58]">{selected.laundryFinalCheckoutUrl}</p>
                    <div className="mt-3 flex flex-wrap gap-2">
                      <a href={selected.laundryFinalCheckoutUrl} target="_blank" rel="noreferrer" className="rounded-full bg-[#075c58] px-4 py-2 text-xs font-black text-white shadow-sm transition hover:-translate-y-0.5 hover:bg-[#064b48]">Open final payment</a>
                      <button type="button" onClick={() => copyLaundryLink(selected.laundryFinalCheckoutUrl || "")} className="rounded-full border border-[#075c58] bg-white px-4 py-2 text-xs font-black text-[#075c58] transition hover:bg-[#f4ecdc]">Copy link</button>
                      {selected.laundryFinalInvoicePdf && (
                        <a href={selected.laundryFinalInvoicePdf} target="_blank" rel="noreferrer" className="rounded-full border border-[#075c58] bg-white px-4 py-2 text-xs font-black text-[#075c58] transition hover:bg-[#f4ecdc]">Open PDF</a>
                      )}
                    </div>
                  </div>
                )}

                {laundryFinalMessage && <p className="mt-3 rounded-2xl bg-emerald-50 px-4 py-3 text-sm font-bold text-emerald-800">{laundryFinalMessage}</p>}
                {laundryFinalError && <p className="mt-3 rounded-2xl bg-red-50 px-4 py-3 text-sm font-bold text-red-700">{laundryFinalError}</p>}
              </AdminCollapsibleSection>
            )}

            {showPaymentActions && (
              <AdminCollapsibleSection id="admin-section-additional-payment" eyebrow="Additional payment" title="Create add-on or balance payment">
                <div className="flex flex-col gap-3 lg:flex-row lg:items-start lg:justify-between">
                  <div className="max-w-2xl">
                    <p className="text-xs font-black uppercase tracking-[0.2em] text-[#b98a2f]">{selectedIsCommercial ? "Optional later/add-on payment" : "Additional payment"}</p>
                    <h4 className="mt-1 text-xl font-black text-[#075c58]">{selectedIsCommercial ? "Send only if the customer approves extra commercial scope" : "Send an extra Stripe link for approved add-ons"}</h4>
                    <p className="mt-2 text-sm leading-6 text-slate-700">
                      {selectedIsCommercial
                        ? "Use this after the first payment only for approved add-ons, floor/carpet work, linen/restock handling, recurring-plan changes, or added scope. Do not use it as an open-ended hourly charge."
                        : "Use this after the first payment if the job needs approved extra hours, extra miles, route changes, or another added balance. This creates a separate Stripe Checkout link tied to the same request."}
                    </p>
                  </div>
                  <StatusBadge status={String(selected.additionalPaymentStatus || "Optional")} />
                </div>

                <div className="mt-4 grid gap-3 md:grid-cols-2">
                  <label className="grid gap-2 text-sm font-bold text-slate-700">
                    Additional amount
                    <input
                      value={additionalPaymentAmount}
                      onChange={(e) => setAdditionalPaymentAmount(e.target.value)}
                      inputMode="decimal"
                      placeholder="35"
                      className="rounded-2xl border border-[#eadfc8] bg-white px-4 py-3 text-sm outline-none focus:border-[#075c58]"
                    />
                  </label>
                  <label className="grid gap-2 text-sm font-bold text-slate-700">
                    Reason
                    <select
                      value={additionalPaymentReason}
                      onChange={(e) => setAdditionalPaymentReason(e.target.value)}
                      className="rounded-2xl border border-[#eadfc8] bg-white px-4 py-3 text-sm font-bold text-[#075c58] outline-none focus:border-[#075c58]"
                    >
                      {isCommercialRequest(selected) ? (
                        <>
                          <option>Commercial approved add-on / additional scope</option>
                          <option>Specialty floor or carpet add-on</option>
                          <option>Short-term rental linen / restock add-on</option>
                          <option>Recurring plan adjustment</option>
                          <option>Other approved commercial balance</option>
                        </>
                      ) : (
                        <>
                          <option>Additional hours</option>
                          <option>Extra miles / route time</option>
                          <option>Additional approved task / add-on</option>
                          <option>Other approved balance</option>
                        </>
                      )}
                    </select>
                  </label>
                </div>

                <label className="mt-4 grid gap-2 text-sm font-bold text-slate-700">
                  Optional customer note
                  <textarea
                    value={additionalPaymentNote}
                    onChange={(e) => setAdditionalPaymentNote(e.target.value)}
                    placeholder="Example: Additional 30 minutes approved by text for extra folding and toy reset. Original payment has already been credited."
                    rows={3}
                    className="rounded-2xl border border-[#eadfc8] bg-white px-4 py-3 text-sm font-normal text-slate-800 outline-none focus:border-[#075c58]"
                  />
                </label>

                <div className="mt-4 grid gap-3 md:grid-cols-2">
                  <button
                    type="button"
                    disabled={additionalPaymentBusy}
                    onClick={() => createAdditionalPayment(true)}
                    className={getAdminActionClass("primary")}
                  >
                    {additionalPaymentBusy ? <><ActionSpinner /> Creating...</> : "Create + email additional payment link"}
                  </button>
                  <button
                    type="button"
                    disabled={additionalPaymentBusy}
                    onClick={() => createAdditionalPayment(false)}
                    className={getAdminActionClass("secondary")}
                  >
                    Create additional link only
                  </button>
                </div>

                {selected.additionalPaymentCheckoutUrl && (
                  <div className="mt-4 rounded-2xl border border-[#eadfc8] bg-white p-4">
                    <p className="text-xs font-black uppercase tracking-[0.16em] text-[#b98a2f]">Current additional payment link</p>
                    <p className="mt-2 break-all text-sm text-[#075c58]">{selected.additionalPaymentCheckoutUrl}</p>
                    <div className="mt-3 flex flex-wrap gap-2">
                      <a href={selected.additionalPaymentCheckoutUrl} target="_blank" rel="noreferrer" className="rounded-full bg-[#075c58] px-4 py-2 text-xs font-black text-white shadow-sm transition hover:-translate-y-0.5 hover:bg-[#064b48]">Open additional checkout</a>
                      <button type="button" onClick={() => copyAdditionalPaymentLink(selected.additionalPaymentCheckoutUrl || "")} className="rounded-full border border-[#075c58] bg-white px-4 py-2 text-xs font-black text-[#075c58] transition hover:bg-[#f4ecdc]">Copy link</button>
                    </div>
                  </div>
                )}

                {additionalPaymentMessage && <p className="mt-3 rounded-2xl bg-emerald-50 px-4 py-3 text-sm font-bold text-emerald-800">{additionalPaymentMessage}</p>}
                {additionalPaymentError && <p className="mt-3 rounded-2xl bg-red-50 px-4 py-3 text-sm font-bold text-red-700">{additionalPaymentError}</p>}
              </AdminCollapsibleSection>
            )}

            {showCustomerStatusActions && (
              <AdminCollapsibleSection id="admin-section-status" eyebrow="Status + customer update" title="Update status or notify customer">
                <div className="flex flex-col gap-3 lg:flex-row lg:items-start lg:justify-between">
                  <div className="max-w-2xl">
                    <p className="text-xs font-black uppercase tracking-[0.2em] text-[#b98a2f]">Status + customer update</p>
                    <h4 className="mt-1 text-xl font-black text-[#075c58]">Update the request and choose whether to notify the customer</h4>
                    <p className="mt-2 text-sm leading-6 text-slate-700">
                      Use <span className="font-black text-[#075c58]">Quote Sent</span> for quote emails. Use checkout/invoice statuses only after a real Stripe payment link or invoice is created.
                    </p>
                  </div>
                  <StatusBadge status={statusValue} />
                </div>

                <div className="mt-4 grid gap-3 md:grid-cols-2">
                  <label className="grid gap-2 text-sm font-bold text-slate-700">
                    Customer-facing status
                    <select
                      value={statusValue}
                      onChange={(e) => {
                        const next = e.target.value;
                        setStatusValue(next);
                        setNotifyCustomer(shouldNotifyByDefault(next));
                      }}
                      className="rounded-2xl border border-[#eadfc8] bg-white px-4 py-3 text-sm font-bold text-[#075c58] outline-none focus:border-[#075c58]"
                    >
                      {dropdownStatuses.map((status) => <option key={status}>{status}</option>)}
                    </select>
                  </label>

                  <label className="flex items-center gap-3 rounded-2xl border border-[#eadfc8] bg-[#fbf6ea] px-4 py-3 text-sm font-bold text-slate-700">
                    <input
                      type="checkbox"
                      checked={notifyCustomer}
                      onChange={(e) => setNotifyCustomer(e.target.checked)}
                      className="h-5 w-5 rounded border-[#075c58] accent-[#075c58]"
                    />
                    <span className="grid gap-1">
                      <span>Send customer email notification</span>
                      <span className="text-xs font-semibold text-slate-500">Shows Sent / Failed / Skipped after you save.</span>
                    </span>
                  </label>
                </div>

                <label className="mt-4 grid gap-2 text-sm font-bold text-slate-700">
                  Optional customer note
                  <textarea
                    value={statusNote}
                    onChange={(e) => setStatusNote(e.target.value)}
                    placeholder={getStatusNotePlaceholder(statusValue)}
                    rows={4}
                    className="rounded-2xl border border-[#eadfc8] bg-white px-4 py-3 text-sm font-normal text-slate-800 outline-none focus:border-[#075c58]"
                  />
                </label>

                <StatusEmailDeliveryCard item={selected} />
                <StatusEmailOutcomeCard outcome={statusEmailOutcome} />

                <div className="mt-4 flex flex-wrap gap-3">
                  <button
                    type="button"
                    disabled={statusBusy}
                    onClick={submitStatusUpdate}
                    className={getAdminActionClass("primary")}
                  >
                    {statusBusy ? <><ActionSpinner /> Updating...</> : notifyCustomer ? "Update status + notify customer" : "Update status only"}
                  </button>
                  {collectionName === "serviceRequests" && statusValue !== "Archived" && (
                    <button
                      type="button"
                      disabled={statusBusy}
                      onClick={archiveSelectedServiceRequest}
                      className={getAdminActionClass("quiet")}
                    >
                      Archive / hide from active
                    </button>
                  )}
                  {collectionName === "serviceRequests" && (
                    <button
                      type="button"
                      disabled={statusBusy}
                      onClick={deleteSelectedServiceRequest}
                      className={getAdminActionClass("danger")}
                      title="Permanently delete this request after a warning confirmation."
                    >
                      Delete request permanently
                    </button>
                  )}
                  <p className="max-w-xl text-xs leading-5 text-slate-500">
                    Quote emails can be sent here by choosing Quote Sent. Payment link, invoice, and payment received emails are handled separately by the payment/invoice buttons. Archive keeps the record but removes it from the active work queue. Delete is only for test, spam, duplicate, or accidental unpaid requests.
                  </p>
                </div>

                {statusMessage && <p className="mt-3 rounded-2xl bg-emerald-50 px-4 py-3 text-sm font-bold text-emerald-800">{statusMessage}</p>}
                {statusWarning && <p className="mt-3 rounded-2xl bg-amber-50 px-4 py-3 text-sm font-bold text-amber-800">{statusWarning}</p>}
                {statusError && <p className="mt-3 rounded-2xl bg-red-50 px-4 py-3 text-sm font-bold text-red-700">{statusError}</p>}
              </AdminCollapsibleSection>
            )}

            {showFamilyReferralPanel && (
              <AdminCollapsibleSection id="admin-section-referrals" eyebrow="Family referrals" title="Generate and track referral links">
                <div className="flex flex-col gap-3 lg:flex-row lg:items-start lg:justify-between">
                  <div className="max-w-3xl">
                    <p className="text-xs font-black uppercase tracking-[0.2em] text-[#b98a2f]">Family referrals</p>
                    <h4 className="mt-1 text-xl font-black text-[#075c58]">Generate and track one-time family referral links</h4>
                    <p className="mt-2 text-sm leading-6 text-slate-700">
                      Family referral links are only for completed eligible family-service customers. Each link is one-time use, and you can generate another one-time link for the same happy family when needed. Commercial Reset is intentionally excluded.
                    </p>
                  </div>
                  <StatusBadge status={getReferralStatusText(selected)} />
                </div>

                <div className="mt-4 grid gap-3 md:grid-cols-2">
                  <div className="rounded-2xl border border-[#eadfc8] bg-white p-4">
                    <p className="text-xs font-black uppercase tracking-[0.16em] text-[#b98a2f]">Outgoing share link for this customer</p>
                    <p className="mt-2 text-sm font-bold leading-6 text-slate-700">
                      {selected.outgoingReferralCode
                        ? `Latest one-time code: ${selected.outgoingReferralCode}`
                        : selectedIsFamilyReferralEligible
                          ? selectedCanGenerateReferral
                            ? "Ready to generate after you choose this completed customer."
                            : "Mark this eligible family request Completed before generating the customer’s referral link."
                          : "This service is not eligible for a family referral share link."}
                    </p>
                    {selected.outgoingReferralLink && (
                      <div className="mt-3 rounded-2xl bg-[#fbf6ea] p-3">
                        <p className="break-all text-sm font-bold text-[#075c58]">{selected.outgoingReferralLink}</p>
                        <p className="mt-2 text-xs font-semibold text-slate-600">Status: {selected.outgoingReferralStatus || "Active"}</p>
                        {selected.outgoingReferralEmailError && <p className="mt-2 text-xs font-bold text-amber-800">Email note: {selected.outgoingReferralEmailError}</p>}
                      </div>
                    )}
                    {selectedOutgoingReferralHistory.length > 0 && (
                      <div className="mt-3 rounded-2xl border border-[#eadfc8] bg-white px-3 py-2 text-xs font-bold leading-5 text-slate-600">
                        {selectedOutgoingReferralHistory.length} one-time referral link{selectedOutgoingReferralHistory.length === 1 ? "" : "s"} generated for this family. The latest link is shown above; each link can be used by one referred family only.
                      </div>
                    )}
                    <div className="mt-4 flex flex-wrap gap-2">
                      <button
                        type="button"
                        disabled={referralBusy || (!selected.outgoingReferralLink && !selectedCanGenerateReferral)}
                        onClick={() => createReferralLink(true)}
                        className={getAdminActionClass("primary")}
                      >
                        {referralBusy ? <><ActionSpinner /> Working...</> : selected.outgoingReferralLink ? "Resend latest link email" : "Create + email referral link"}
                      </button>
                      {selected.outgoingReferralLink && selectedCanGenerateReferral && (
                        <button
                          type="button"
                          disabled={referralBusy}
                          onClick={() => createReferralLink(true, true)}
                          className={getAdminActionClass("secondary")}
                          title="Creates a brand-new one-time link for this same family to share with another family."
                        >
                          Create + email another one-time link
                        </button>
                      )}
                      {selected.outgoingReferralLink && (
                        <button type="button" onClick={() => copyReferralLink(selected.outgoingReferralLink || "")} className={getAdminActionClass("secondary")}>Copy latest link</button>
                      )}
                    </div>
                  </div>

                  <div className="rounded-2xl border border-[#eadfc8] bg-white p-4">
                    <p className="text-xs font-black uppercase tracking-[0.16em] text-[#b98a2f]">Incoming referred-family tracking</p>
                    {selected.incomingReferralCode ? (
                      <div className="mt-2 text-sm font-bold leading-6 text-slate-700">
                        <p>Incoming code: <span className="text-[#075c58]">{selected.incomingReferralCode}</span></p>
                        <p>Status: <span className="text-[#075c58]">{selected.incomingReferralStatus || "Pending referred family completion"}</span></p>
                        {selected.incomingReferralReferrerName && <p>Referring family: {selected.incomingReferralReferrerName}</p>}
                        {selected.incomingReferralRewardCode && <p>Reward code: {selected.incomingReferralRewardCode}</p>}
                        {selected.incomingReferralRewardEmailError && <p className="mt-2 text-amber-800">Reward email note: {selected.incomingReferralRewardEmailError}</p>}
                      </div>
                    ) : (
                      <p className="mt-2 text-sm font-bold leading-6 text-slate-700">This request was not submitted through a family referral link.</p>
                    )}
                    <p className="mt-3 rounded-2xl bg-[#fbf6ea] px-4 py-3 text-xs font-bold leading-5 text-slate-600">
                      When a referred eligible family reset is marked Completed, NestHelper automatically emails the original referring family about their reward/credit and updates both records.
                    </p>
                  </div>
                </div>

                {selectedAvailableCustomerCreditTotal > 0 && (
                  <div className="mt-3 rounded-2xl border border-emerald-100 bg-emerald-50 px-4 py-3 text-sm font-bold leading-6 text-emerald-900">
                    Available saved credit for this customer email: {formatMoney(selectedAvailableCustomerCreditTotal)}. Open the Draft Estimate Builder to apply it before sending checkout or invoice.
                  </div>
                )}

                {referralMessage && <p className="mt-3 rounded-2xl bg-emerald-50 px-4 py-3 text-sm font-bold text-emerald-800">{referralMessage}</p>}
                {referralError && <p className="mt-3 rounded-2xl bg-red-50 px-4 py-3 text-sm font-bold text-red-700">{referralError}</p>}
              </AdminCollapsibleSection>
            )}

            {showReviewRequestPanel && (
              <AdminCollapsibleSection id="admin-section-review-request" eyebrow="Review request" title="Ask for a customer review">
                <ReviewRequestPanel
                  selected={selected}
                  onRecordUpdate={(updates) => {
                    setSelected((prev) => (prev ? { ...prev, ...updates } : prev));
                    setItems((prev) => prev.map((item) => item.id === selected.id ? { ...item, ...updates } : item));
                  }}
                />
              </AdminCollapsibleSection>
            )}

            <AdminCollapsibleSection id="admin-section-uploads" eyebrow="Photos, docs + full answers" title="Review uploads and advanced saved answers">
              <div className="grid gap-3 sm:grid-cols-2">
                <AdminPhotoUploads photos={getPhotoUploads(selected)} />
                <AdminApplicationDocuments documents={selectedApplicationDocuments} collectionName={collectionName} recordId={selected.id} onOpenDocument={openApplicationDocument} busyDocumentPath={busyDocumentPath} />
                {documentOpenError && <div className="rounded-2xl border border-red-100 bg-red-50 p-4 text-sm font-bold text-red-700 sm:col-span-2">{documentOpenError}</div>}
              </div>
              <AdminAdvancedRecordDetails item={selected} />
            </AdminCollapsibleSection>
          </div>
        </div>
      )}
    </section>
  );
}