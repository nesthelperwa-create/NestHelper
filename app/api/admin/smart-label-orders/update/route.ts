import { NextResponse } from "next/server";
import { FieldValue } from "firebase-admin/firestore";
import { getApps } from "firebase-admin/app";
import { getAuth } from "firebase-admin/auth";
import { isAllowedAdminEmail } from "@/lib/adminAuth";
import { getFirebaseAdminDb } from "@/lib/firebaseAdmin";
import { cleanOptionalEmail, cleanSmartLabelText } from "@/lib/smartLabels";
import { cleanTrackingNumber } from "@/lib/smartLabelCustomer";
import { sendSmartLabelShippingEmail } from "@/lib/sendSmartLabelOrderEmail";

export const runtime = "nodejs";

type Body = {
  orderId?: string;
  trackingNumber?: string;
  markShipped?: boolean;
};

async function verifyAdmin(request: Request) {
  getFirebaseAdminDb();
  const token = request.headers.get("authorization")?.replace("Bearer ", "").trim();
  if (!token || !getApps().length) return null;
  const decoded = await getAuth().verifyIdToken(token);
  if (!isAllowedAdminEmail(decoded.email)) return null;
  return decoded.email || "";
}

function deliverySucceeded(result: unknown) {
  if (!result || typeof result !== "object") return false;
  const record = result as Record<string, unknown>;
  if (record.skipped) return false;
  return !record.error;
}

export async function POST(request: Request) {
  try {
    const adminEmail = await verifyAdmin(request);
    if (!adminEmail) return NextResponse.json({ ok: false, error: "Admin access required." }, { status: 401 });

    const body = (await request.json().catch(() => ({}))) as Body;
    const orderId = cleanSmartLabelText(body.orderId, 200);
    if (!orderId) return NextResponse.json({ ok: false, error: "Missing Smart Label order id." }, { status: 400 });

    const db = getFirebaseAdminDb();
    const orderRef = db.collection("smartLabelOrders").doc(orderId);
    const orderSnap = await orderRef.get();
    if (!orderSnap.exists) return NextResponse.json({ ok: false, error: "Website Smart Label order not found." }, { status: 404 });

    const data = orderSnap.data() || {};
    const trackingNumber = cleanTrackingNumber(body.trackingNumber);
    const packDocId = cleanSmartLabelText(data.activationPackDocId, 200);
    const markShipped = body.markShipped === true;

    if (markShipped && !packDocId) {
      return NextResponse.json({ ok: false, error: "Create the activation pack before marking this order shipped." }, { status: 400 });
    }

    const now = FieldValue.serverTimestamp();
    const orderUpdates: Record<string, unknown> = {
      trackingNumber,
      updatedAt: now,
      updatedBy: adminEmail,
    };

    if (markShipped) {
      orderUpdates.status = "shipped";
      orderUpdates.shippedAt = now;
    }

    await orderRef.set(orderUpdates, { merge: true });

    if (packDocId) {
      const packRef = db.collection("smartLabelPacks").doc(packDocId);
      const packSnap = await packRef.get();
      if (packSnap.exists) {
        const packData = packSnap.data() || {};
        const remainingQuantity = Math.max(0, Number(packData.remainingQuantity || 0));
        const ownerUid = cleanSmartLabelText(packData.ownerUid, 200);
        const nextPackStatus = ownerUid ? (remainingQuantity > 0 ? "claimed_open" : "claimed_full") : markShipped ? "shipped_unclaimed" : cleanSmartLabelText(packData.status, 60) || "paid_unshipped";
        await packRef.set({
          trackingNumber,
          status: nextPackStatus,
          ...(markShipped ? { shippedAt: now } : {}),
          updatedAt: now,
          lastEditedByEmail: adminEmail,
        }, { merge: true });
      }
    }

    let shippingEmailSent = false;
    let shippingEmailError = "";
    if (markShipped) {
      const customerEmail = cleanOptionalEmail(data.customerEmail);
      if (customerEmail) {
        try {
          const result = await sendSmartLabelShippingEmail({
            to: customerEmail,
            customerName: cleanSmartLabelText(data.customerName, 120),
            orderNumber: cleanSmartLabelText(data.orderNumber, 80) || orderId,
            trackingNumber,
          });
          shippingEmailSent = deliverySucceeded(result);
          if (!shippingEmailSent) shippingEmailError = "Shipping email was skipped or rejected.";
        } catch (error) {
          console.error("Smart Label shipping email failed", error);
          shippingEmailError = "Order was marked shipped, but the shipping email failed.";
        }
      } else {
        shippingEmailError = "Order was marked shipped, but no customer email was available.";
      }

      await orderRef.set({
        shippingEmailSent,
        shippingEmailSentAt: shippingEmailSent ? FieldValue.serverTimestamp() : null,
        shippingEmailError,
        updatedAt: FieldValue.serverTimestamp(),
      }, { merge: true });
    }

    return NextResponse.json({
      ok: true,
      shippingEmailSent,
      message: markShipped
        ? shippingEmailSent
          ? "Order marked shipped and the customer was emailed."
          : "Order marked shipped. The customer shipping email was not confirmed sent."
        : "Tracking information updated.",
    });
  } catch (error) {
    console.error("Update website Smart Label order failed", error);
    return NextResponse.json({ ok: false, error: error instanceof Error ? error.message : "Unable to update this Smart Label order." }, { status: 500 });
  }
}
