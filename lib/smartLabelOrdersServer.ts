import type Stripe from "stripe";
import { FieldValue } from "firebase-admin/firestore";
import { getFirebaseAdminDb } from "@/lib/firebaseAdmin";
import { getPrimaryAdminNotificationRecipients } from "@/lib/emailRouting";
import { sendAdminEmail } from "@/lib/sendAdminEmail";
import { sendSmartLabelOrderConfirmationEmail } from "@/lib/sendSmartLabelOrderEmail";
import { cleanOptionalEmail, cleanSmartLabelText } from "@/lib/smartLabels";
import { SMART_LABELS_PER_KIT } from "@/lib/smartLabelCustomer";

function getString(value: unknown) {
  return typeof value === "string" ? value.trim() : "";
}

function getPositiveInt(value: unknown, fallback = 0) {
  const number = Number(value);
  return Number.isInteger(number) && number > 0 ? number : fallback;
}

function formatMoney(amount: number | null | undefined, currency: string | null | undefined) {
  if (typeof amount !== "number" || !Number.isFinite(amount)) return "";
  try {
    return new Intl.NumberFormat("en-US", { style: "currency", currency: (currency || "usd").toUpperCase() }).format(amount / 100);
  } catch {
    return `$${(amount / 100).toFixed(2)}`;
  }
}

function formatAddress(address: Stripe.Address | null | undefined) {
  if (!address) return "";
  return [address.line1, address.line2, [address.city, address.state, address.postal_code].filter(Boolean).join(" "), address.country]
    .filter(Boolean)
    .join(", ");
}

function deliverySucceeded(result: unknown) {
  if (!result || typeof result !== "object") return false;
  const record = result as Record<string, unknown>;
  if (record.skipped) return false;
  return !record.error;
}

export function isSmartLabelCheckoutSession(session: Stripe.Checkout.Session) {
  return getString(session.metadata?.purchaseType) === "smart_labels";
}

export async function recordPaidSmartLabelOrder(session: Stripe.Checkout.Session) {
  if (!isSmartLabelCheckoutSession(session)) return { handled: false };
  if (session.payment_status !== "paid") return { handled: true, paid: false };

  const kitQuantity = getPositiveInt(session.metadata?.kitQuantity);
  const labelCount = getPositiveInt(session.metadata?.labelCount, kitQuantity * SMART_LABELS_PER_KIT);
  if (!kitQuantity || !labelCount) throw new Error("Smart Label checkout metadata is incomplete.");

  const shipping = session.collected_information?.shipping_details || null;
  const customerEmail = cleanOptionalEmail(session.customer_details?.email || session.customer_email);
  const customerName = cleanSmartLabelText(shipping?.name || session.customer_details?.name, 120);
  const customerPhone = cleanSmartLabelText(session.customer_details?.phone, 60);
  const address = shipping?.address || null;
  const orderNumber = `NH-SL-${session.id.slice(-8).toUpperCase()}`;
  const amountTax = session.total_details?.amount_tax ?? Math.max(0, (session.amount_total ?? 0) - (session.amount_subtotal ?? 0));
  const db = getFirebaseAdminDb();
  const orderRef = db.collection("smartLabelOrders").doc(session.id);

  await db.runTransaction(async (transaction) => {
    const existing = await transaction.get(orderRef);
    if (existing.exists) return;
    transaction.set(orderRef, {
      orderNumber,
      source: "website",
      status: "paid_needs_fulfillment",
      kitQuantity,
      labelsPerKit: SMART_LABELS_PER_KIT,
      labelCount,
      unitPriceCents: getPositiveInt(session.metadata?.unitPriceCents, 1999),
      customerEmail,
      customerName,
      customerPhone,
      shippingName: cleanSmartLabelText(shipping?.name, 120),
      shippingAddress: {
        line1: cleanSmartLabelText(address?.line1, 160),
        line2: cleanSmartLabelText(address?.line2, 160),
        city: cleanSmartLabelText(address?.city, 100),
        state: cleanSmartLabelText(address?.state, 60),
        postalCode: cleanSmartLabelText(address?.postal_code, 30),
        country: cleanSmartLabelText(address?.country, 10),
      },
      amountSubtotal: session.amount_subtotal ?? null,
      amountTax,
      amountShipping: session.total_details?.amount_shipping ?? 0,
      amountTotal: session.amount_total ?? null,
      currency: session.currency || "usd",
      stripeCheckoutSessionId: session.id,
      stripePaymentIntentId: typeof session.payment_intent === "string" ? session.payment_intent : "",
      stripeCustomerId: typeof session.customer === "string" ? session.customer : "",
      paymentStatus: session.payment_status,
      activationPackDocId: "",
      activationPackId: "",
      activationCodeLastFour: "",
      activationEmailSent: false,
      trackingNumber: "",
      customerConfirmationEmailSent: false,
      adminOrderEmailSent: false,
      createdAt: FieldValue.serverTimestamp(),
      paidAt: FieldValue.serverTimestamp(),
      updatedAt: FieldValue.serverTimestamp(),
      updatedBy: "stripe-webhook",
    });
  });

  const snap = await orderRef.get();
  const data = snap.data() || {};

  if (customerEmail && !data.customerConfirmationEmailSent) {
    try {
      const result = await sendSmartLabelOrderConfirmationEmail({
        to: customerEmail,
        customerName,
        orderNumber,
        kitQuantity,
        labelCount,
        amountSubtotal: session.amount_subtotal,
        amountTax,
        amountTotal: session.amount_total,
        currency: session.currency,
      });
      if (!deliverySucceeded(result)) throw new Error("Customer Smart Label order email was skipped or rejected.");
      await orderRef.set({
        customerConfirmationEmailSent: true,
        customerConfirmationEmailSentAt: FieldValue.serverTimestamp(),
        customerConfirmationEmailError: "",
      }, { merge: true });
    } catch (error) {
      console.error("Smart Label customer order confirmation failed", error);
      await orderRef.set({ customerConfirmationEmailError: "Payment was recorded, but the customer order confirmation email failed." }, { merge: true });
    }
  }

  if (!data.adminOrderEmailSent) {
    try {
      const routedTo = getPrimaryAdminNotificationRecipients();
      const result = await sendAdminEmail({
        subject: `Smart Labels website order paid: ${orderNumber}`,
        title: "Smart Labels order paid — needs fulfillment",
        intro: "A customer purchased Smart Labels directly from the NestHelper website. Payment is complete. Prepare the physical sheets, create the activation pack in Label Packs, and ship the order.",
        adminPath: "/admin/smart-label-packs",
        to: routedTo,
        routeLabel: "Smart Labels",
        routedToText: routedTo.join(", "),
        rows: {
          "Order #": orderNumber,
          Customer: customerName,
          Email: customerEmail,
          Phone: customerPhone,
          Kits: kitQuantity,
          Labels: labelCount,
          Subtotal: formatMoney(session.amount_subtotal, session.currency),
          "Sales tax": formatMoney(amountTax, session.currency),
          "Amount paid": formatMoney(session.amount_total, session.currency),
          "Ship to": formatAddress(address),
          "Stripe checkout session": session.id,
        },
      });
      if (!deliverySucceeded(result)) throw new Error("Admin Smart Label order email was skipped or rejected.");
      await orderRef.set({
        adminOrderEmailSent: true,
        adminOrderEmailSentAt: FieldValue.serverTimestamp(),
        adminOrderEmailError: "",
      }, { merge: true });
    } catch (error) {
      console.error("Smart Label admin order alert failed", error);
      await orderRef.set({ adminOrderEmailError: "Order was recorded, but the admin fulfillment alert failed." }, { merge: true });
    }
  }

  return { handled: true, paid: true, orderNumber };
}
