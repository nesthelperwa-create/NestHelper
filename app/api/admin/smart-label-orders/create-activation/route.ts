import { NextResponse } from "next/server";
import { FieldValue } from "firebase-admin/firestore";
import { getApps } from "firebase-admin/app";
import { getAuth } from "firebase-admin/auth";
import { isAllowedAdminEmail } from "@/lib/adminAuth";
import { getFirebaseAdminDb } from "@/lib/firebaseAdmin";
import { cleanOptionalEmail, cleanSmartLabelText } from "@/lib/smartLabels";
import { getActivationCodeLastFour, hashSmartLabelActivationCode, makeSmartLabelActivationCode, makeSmartLabelPackId, SMART_LABELS_PER_KIT } from "@/lib/smartLabelCustomer";
import { sendSmartLabelActivationEmail } from "@/lib/sendSmartLabelOrderEmail";
import { siteConfig } from "@/lib/siteConfig";

export const runtime = "nodejs";

type Body = { orderId?: string };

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
    const activationCode = makeSmartLabelActivationCode().toUpperCase();
    const activationCodeHash = hashSmartLabelActivationCode(activationCode);
    const activationCodeLastFour = getActivationCodeLastFour(activationCode);
    let packRef = db.collection("smartLabelPacks").doc();
    let packId = makeSmartLabelPackId();
    let orderNumber = "";
    let customerEmail = "";
    let customerName = "";
    let labelCount = 0;
    let regenerated = false;

    await db.runTransaction(async (transaction) => {
      const orderSnap = await transaction.get(orderRef);
      if (!orderSnap.exists) throw new Error("Website Smart Label order not found.");
      const data = orderSnap.data() || {};
      if (cleanSmartLabelText(data.paymentStatus, 40) !== "paid") throw new Error("This Smart Label order is not marked paid.");

      const kitQuantity = Number(data.kitQuantity || 0);
      if (!Number.isInteger(kitQuantity) || kitQuantity < 1 || kitQuantity > siteConfig.smartLabels.maxDirectCheckoutKits) {
        throw new Error("This order has an invalid kit quantity.");
      }

      labelCount = kitQuantity * SMART_LABELS_PER_KIT;
      orderNumber = cleanSmartLabelText(data.orderNumber, 80) || orderId;
      customerEmail = cleanOptionalEmail(data.customerEmail);
      customerName = cleanSmartLabelText(data.customerName, 120);
      const existingPackDocId = cleanSmartLabelText(data.activationPackDocId, 200);
      const now = FieldValue.serverTimestamp();

      if (existingPackDocId) {
        if (data.activationEmailSent === true) throw new Error("This order already has an activation code that was emailed successfully.");
        packRef = db.collection("smartLabelPacks").doc(existingPackDocId);
        const packSnap = await transaction.get(packRef);
        if (!packSnap.exists) throw new Error("The linked activation pack could not be found.");
        packId = cleanSmartLabelText(packSnap.get("packId"), 100) || existingPackDocId;
        regenerated = true;

        transaction.set(packRef, {
          activationCodeHash,
          activationCodeLastFour,
          updatedAt: now,
          lastEditedByEmail: adminEmail,
        }, { merge: true });
      } else {
        transaction.set(packRef, {
          packId,
          buyerEmail: customerEmail,
          ownerUid: "",
          ownerEmail: "",
          etsyOrderNumber: "",
          websiteOrderNumber: orderNumber,
          smartLabelOrderId: orderId,
          orderSource: "website",
          stripeCheckoutSessionId: cleanSmartLabelText(data.stripeCheckoutSessionId, 200),
          sheetNumbers: "",
          trackingNumber: cleanSmartLabelText(data.trackingNumber, 120),
          notes: `Direct website order ${orderNumber}`,
          activationCodeHash,
          activationCodeLastFour,
          packType: "retail",
          complimentaryQuantity: 0,
          labelsPerKit: SMART_LABELS_PER_KIT,
          kitQuantity,
          purchasedQuantity: labelCount,
          claimedQuantity: 0,
          remainingQuantity: labelCount,
          status: "paid_unshipped",
          createdByEmail: adminEmail,
          createdAt: now,
          updatedAt: now,
          shippedAt: null,
        });
      }

      transaction.set(orderRef, {
        status: "activation_ready",
        activationPackDocId: packRef.id,
        activationPackId: packId,
        activationCodeLastFour,
        activationCreatedAt: now,
        activationCreatedByEmail: adminEmail,
        activationEmailSent: false,
        activationEmailError: "",
        updatedAt: now,
        updatedBy: adminEmail,
      }, { merge: true });
    });

    let activationEmailSent = false;
    let activationEmailError = "";
    if (customerEmail) {
      try {
        const result = await sendSmartLabelActivationEmail({
          to: customerEmail,
          customerName,
          orderNumber,
          activationCode,
          labelCount,
        });
        activationEmailSent = deliverySucceeded(result);
        if (!activationEmailSent) activationEmailError = "Activation email was skipped or rejected.";
      } catch (error) {
        console.error("Smart Label activation email failed", error);
        activationEmailError = "Activation pack is ready, but the activation email failed. You can retry from the order card.";
      }
    } else {
      activationEmailError = "No customer email was available. Copy the activation code and send it manually.";
    }

    await orderRef.set({
      activationEmailSent,
      activationEmailSentAt: activationEmailSent ? FieldValue.serverTimestamp() : null,
      activationEmailError,
      updatedAt: FieldValue.serverTimestamp(),
    }, { merge: true });

    return NextResponse.json({
      ok: true,
      activationCode,
      activationEmailSent,
      message: activationEmailSent
        ? `${regenerated ? "Replacement activation" : `Activation pack ${packId}`} for ${labelCount} labels was emailed to the buyer.`
        : `${regenerated ? "Replacement activation" : `Activation pack ${packId}`} is ready for ${labelCount} labels. Copy the activation code now; you can retry the email from this order if needed.`,
    });
  } catch (error) {
    console.error("Create website Smart Label activation failed", error);
    const message = error instanceof Error ? error.message : "Unable to create the activation pack.";
    const status = message.includes("already has") ? 409 : message.includes("not found") ? 404 : 400;
    return NextResponse.json({ ok: false, error: message }, { status });
  }
}
