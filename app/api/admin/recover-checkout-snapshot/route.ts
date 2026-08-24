import { NextResponse } from "next/server";
import { FieldValue } from "firebase-admin/firestore";
import { getAuth } from "firebase-admin/auth";
import { getApps } from "firebase-admin/app";
import Stripe from "stripe";
import { isAllowedAdminEmail } from "@/lib/adminAuth";
import { getFirebaseAdminDb } from "@/lib/firebaseAdmin";
import { services } from "@/lib/services";

export const runtime = "nodejs";

const stripe = process.env.STRIPE_SECRET_KEY ? new Stripe(process.env.STRIPE_SECRET_KEY) : null;

type RecoverCheckoutSnapshotBody = {
  requestId?: string;
};

function getString(value: unknown) {
  return typeof value === "string" ? value.trim() : "";
}

function cleanNumber(value: unknown) {
  const num = typeof value === "string" ? Number(value.replace(/[^0-9.-]/g, "")) : Number(value);
  return Number.isFinite(num) ? num : 0;
}

function resolveHistoricalCheckoutService(data: Record<string, unknown>, session: Stripe.Checkout.Session) {
  const requestedServiceId = getString(data.service);
  const requestedServiceTitle =
    getString(data.selectedServiceTitle) ||
    services.find((item) => item.id === requestedServiceId)?.title ||
    requestedServiceId ||
    "NestHelper service";
  const familyBreakdown = (data.familyPaymentBreakdown || {}) as Record<string, unknown>;
  const breakdownServiceId = requestedServiceId !== "commercial-reset" ? getString(familyBreakdown.checkoutServiceId) : "";
  const serviceId =
    getString(session.metadata?.serviceId) ||
    getString(data.checkoutServiceId) ||
    breakdownServiceId ||
    requestedServiceId;
  const serviceTitle =
    getString(session.metadata?.serviceTitle) ||
    getString(data.checkoutServiceTitle) ||
    (serviceId === breakdownServiceId ? getString(familyBreakdown.checkoutServiceLabel || familyBreakdown.serviceLabel) : "") ||
    (serviceId === requestedServiceId ? requestedServiceTitle : "") ||
    services.find((item) => item.id === serviceId)?.title ||
    serviceId ||
    "NestHelper service";

  return {
    requestedServiceId,
    requestedServiceTitle,
    serviceId,
    serviceTitle,
    serviceOverrideApplied: Boolean(requestedServiceId && serviceId && requestedServiceId !== serviceId),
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
      return NextResponse.json({ ok: false, error: "Stripe is not configured." }, { status: 500 });
    }

    const body = (await request.json().catch(() => null)) as RecoverCheckoutSnapshotBody | null;
    const requestId = getString(body?.requestId);
    if (!requestId) {
      return NextResponse.json({ ok: false, error: "Missing request ID." }, { status: 400 });
    }

    const db = getFirebaseAdminDb();
    const requestRef = db.collection("serviceRequests").doc(requestId);
    const requestSnap = await requestRef.get();
    if (!requestSnap.exists) {
      return NextResponse.json({ ok: false, error: "Service request not found." }, { status: 404 });
    }

    const data = (requestSnap.data() || {}) as Record<string, unknown>;
    const checkoutSessionId = getString(data.checkoutSessionId);
    if (!checkoutSessionId) {
      return NextResponse.json({ ok: false, error: "This checkout does not have a saved Stripe session ID to recover." }, { status: 409 });
    }

    const session = await stripe.checkout.sessions.retrieve(checkoutSessionId);
    const amountSubtotalCents = Math.max(0, Number(session.amount_subtotal ?? 0));
    const amountTotalCents = Math.max(0, Number(session.amount_total ?? amountSubtotalCents));
    const taxAmountCents = Math.max(0, Number(session.total_details?.amount_tax ?? 0));
    const service = resolveHistoricalCheckoutService(data, session);
    const sessionDiscountAmount = cleanNumber(session.metadata?.discountAppliedAmount);
    const savedDiscountAmount = cleanNumber(data.checkoutDiscountAmount);
    const discountAmount = sessionDiscountAmount > 0 ? sessionDiscountAmount : savedDiscountAmount;
    const discountLabel = getString(session.metadata?.discountLabel) || getString(data.checkoutDiscountLabel);

    const snapshot = {
      amountSubtotal: Number((amountSubtotalCents / 100).toFixed(2)),
      amountSubtotalCents,
      taxAmount: Number((taxAmountCents / 100).toFixed(2)),
      taxAmountCents,
      amountTotal: Number((amountTotalCents / 100).toFixed(2)),
      amountTotalCents,
      serviceId: service.serviceId,
      serviceTitle: service.serviceTitle,
      discountAmount: Number(discountAmount.toFixed(2)),
      discountLabel,
      sessionId: session.id,
    };

    await requestRef.update({
      checkoutAmountSubtotal: snapshot.amountSubtotal,
      checkoutAmountSubtotalCents: snapshot.amountSubtotalCents,
      checkoutTaxAmount: snapshot.taxAmount,
      checkoutTaxAmountCents: snapshot.taxAmountCents,
      checkoutAmountTotal: snapshot.amountTotal,
      checkoutAmountTotalCents: snapshot.amountTotalCents,
      checkoutAmountSnapshotSessionId: session.id,
      checkoutAmountSnapshotVersion: 1,
      checkoutAmountSnapshotRecoveredAt: FieldValue.serverTimestamp(),
      checkoutServiceId: service.serviceId,
      checkoutServiceTitle: service.serviceTitle,
      checkoutRequestedServiceId: service.requestedServiceId,
      checkoutRequestedServiceTitle: service.requestedServiceTitle,
      checkoutServiceOverrideApplied: service.serviceOverrideApplied,
      checkoutDiscountAmount: snapshot.discountAmount,
      checkoutDiscountLabel: snapshot.discountLabel,
      updatedAt: FieldValue.serverTimestamp(),
      updatedBy: decoded.email || "admin",
    });

    return NextResponse.json({ ok: true, checkoutSnapshot: snapshot });
  } catch (error) {
    console.error("Checkout snapshot recovery failed", error);
    return NextResponse.json(
      { ok: false, error: error instanceof Error ? error.message : "Unable to recover checkout amount from Stripe." },
      { status: 500 }
    );
  }
}
