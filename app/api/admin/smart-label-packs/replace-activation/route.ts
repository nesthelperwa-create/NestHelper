import { NextResponse } from "next/server";
import { FieldValue } from "firebase-admin/firestore";
import { getApps } from "firebase-admin/app";
import { getAuth } from "firebase-admin/auth";
import { isAllowedAdminEmail } from "@/lib/adminAuth";
import { getFirebaseAdminDb } from "@/lib/firebaseAdmin";
import { cleanOptionalEmail, cleanSmartLabelText } from "@/lib/smartLabels";
import { getActivationCodeLastFour, hashSmartLabelActivationCode, makeSmartLabelActivationCode } from "@/lib/smartLabelCustomer";
import { sendSmartLabelActivationEmail } from "@/lib/sendSmartLabelOrderEmail";

export const runtime = "nodejs";

type Body = {
  id?: string;
  emailCustomer?: boolean;
  resumeAfterReplace?: boolean;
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
    const id = cleanSmartLabelText(body.id, 120);
    if (!id) return NextResponse.json({ ok: false, error: "Missing pack id." }, { status: 400 });

    const db = getFirebaseAdminDb();
    const ref = db.collection("smartLabelPacks").doc(id);
    const activationCode = makeSmartLabelActivationCode().toUpperCase();
    const activationCodeHash = hashSmartLabelActivationCode(activationCode);
    const activationCodeLastFour = getActivationCodeLastFour(activationCode);
    let buyerEmail = "";
    let packId = id;
    let orderNumber = id;
    let labelCount = 0;
    let status = "";

    await db.runTransaction(async (transaction) => {
      const snap = await transaction.get(ref);
      if (!snap.exists) throw new Error("Pack not found.");
      const data = (snap.data() || {}) as Record<string, unknown>;
      const claimedQuantity = Math.max(0, Number(data.claimedQuantity || 0));
      const ownerUid = cleanSmartLabelText(data.ownerUid, 200);
      if (claimedQuantity > 0) throw new Error("This pack already has claimed labels. Do not replace its activation code.");
      if (ownerUid) throw new Error("This pack is already attached to a customer account, so an activation code is no longer needed.");

      packId = cleanSmartLabelText(data.packId, 120) || id;
      buyerEmail = cleanOptionalEmail(data.buyerEmail);
      orderNumber = cleanSmartLabelText(data.websiteOrderNumber, 120) || cleanSmartLabelText(data.etsyOrderNumber, 120) || packId;
      labelCount = Math.max(0, Number(data.purchasedQuantity || 0));
      status = cleanSmartLabelText(data.status, 60) || "shipped_unclaimed";
      const replacementUpdates: Record<string, unknown> = {
        activationCodeHash,
        activationCodeLastFour,
        activationCodeReplacedAt: FieldValue.serverTimestamp(),
        activationCodeReplacedByEmail: adminEmail,
        activationCodeVersion: FieldValue.increment(1),
        updatedAt: FieldValue.serverTimestamp(),
        lastEditedByEmail: adminEmail,
      };

      if (status === "support_hold" && body.resumeAfterReplace) {
        const previousStatus = cleanSmartLabelText(data.supportHoldPreviousStatus, 60);
        if (["draft", "paid_unshipped", "shipped_unclaimed"].includes(previousStatus)) {
          status = previousStatus;
        } else if (data.shippedAt) {
          status = "shipped_unclaimed";
        } else if (cleanSmartLabelText(data.smartLabelOrderId, 200) || cleanSmartLabelText(data.websiteOrderNumber, 120)) {
          status = "paid_unshipped";
        } else {
          status = "shipped_unclaimed";
        }
        replacementUpdates.status = status;
        replacementUpdates.supportHoldReleasedAt = FieldValue.serverTimestamp();
        replacementUpdates.supportHoldReleasedByEmail = adminEmail;
        replacementUpdates.supportHoldAt = FieldValue.delete();
        replacementUpdates.supportHoldPreviousStatus = FieldValue.delete();
      }

      transaction.set(ref, replacementUpdates, { merge: true });
    });

    let emailSent = false;
    let emailError = "";
    if (body.emailCustomer) {
      if (!buyerEmail) {
        emailError = "No buyer email is saved on this pack. Copy the new code and send it manually.";
      } else {
        try {
          const result = await sendSmartLabelActivationEmail({
            to: buyerEmail,
            orderNumber,
            activationCode,
            labelCount,
          });
          emailSent = deliverySucceeded(result);
          if (!emailSent) emailError = "The new code was created, but the activation email was skipped or rejected.";
        } catch (error) {
          console.error("Replacement Smart Label activation email failed", error);
          emailError = "The new code was created, but the activation email failed. Copy and send the code manually.";
        }
      }
    }

    return NextResponse.json({
      ok: true,
      activationCode,
      activationCodeLastFour,
      emailSent,
      emailError,
      status,
      message: emailSent
        ? `New activation code created for ${packId}. The previous code is invalid, the new code was emailed to ${buyerEmail}${body.resumeAfterReplace ? ", and the support hold was removed" : ""}.`
        : `New activation code created for ${packId}. The previous code is invalid.${body.resumeAfterReplace ? " The support hold was removed." : ""} Copy the new code now.`,
    });
  } catch (error) {
    console.error("Replace Smart Label activation code failed", error);
    const message = error instanceof Error ? error.message : "Unable to replace the activation code.";
    const status = message.includes("not found") ? 404 : message.includes("already") ? 409 : 400;
    return NextResponse.json({ ok: false, error: message }, { status });
  }
}
