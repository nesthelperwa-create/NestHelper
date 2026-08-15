import { NextResponse } from "next/server";
import { FieldValue } from "firebase-admin/firestore";
import { getApps } from "firebase-admin/app";
import { getAuth } from "firebase-admin/auth";
import { isAllowedAdminEmail } from "@/lib/adminAuth";
import { getFirebaseAdminDb } from "@/lib/firebaseAdmin";
import { cleanOptionalEmail, cleanSmartLabelText } from "@/lib/smartLabels";
import { cleanActivationNotes, cleanEtsyOrderNumber, cleanSheetNumbers, cleanTrackingNumber } from "@/lib/smartLabelCustomer";

export const runtime = "nodejs";

type Body = {
  id?: string;
  status?: string;
  trackingNumber?: string;
  buyerEmail?: string;
  etsyOrderNumber?: string;
  sheetNumbers?: string;
  notes?: string;
};

async function verifyAdmin(request: Request) {
  getFirebaseAdminDb();
  const token = request.headers.get("authorization")?.replace("Bearer ", "").trim();
  if (!token || !getApps().length) return null;
  const decoded = await getAuth().verifyIdToken(token);
  if (!isAllowedAdminEmail(decoded.email)) return null;
  return decoded.email || "";
}

function getResumeStatus(data: Record<string, unknown>) {
  const previousStatus = cleanSmartLabelText(data.supportHoldPreviousStatus, 60);
  const ownerUid = cleanSmartLabelText(data.ownerUid, 200);
  const claimedQuantity = Math.max(0, Number(data.claimedQuantity || 0));
  const remainingQuantity = Math.max(0, Number(data.remainingQuantity || 0));

  if (ownerUid) {
    if (remainingQuantity <= 0) return "claimed_full";
    return claimedQuantity > 0 ? "claimed_partial" : "claimed_open";
  }

  if (["draft", "paid_unshipped", "shipped_unclaimed"].includes(previousStatus)) return previousStatus;
  if (data.shippedAt) return "shipped_unclaimed";
  if (cleanSmartLabelText(data.smartLabelOrderId, 200) || cleanSmartLabelText(data.websiteOrderNumber, 120)) return "paid_unshipped";
  return "shipped_unclaimed";
}

export async function POST(request: Request) {
  try {
    const adminEmail = await verifyAdmin(request);
    if (!adminEmail) return NextResponse.json({ ok: false, error: "Admin access required." }, { status: 401 });
    const body = (await request.json().catch(() => ({}))) as Body;
    const id = cleanSmartLabelText(body.id, 120);
    if (!id) return NextResponse.json({ ok: false, error: "Missing pack id." }, { status: 400 });
    const ref = getFirebaseAdminDb().collection("smartLabelPacks").doc(id);
    const snap = await ref.get();
    if (!snap.exists) return NextResponse.json({ ok: false, error: "Pack not found." }, { status: 404 });
    const data = (snap.data() || {}) as Record<string, unknown>;
    const currentStatus = cleanSmartLabelText(data.status, 60) || "draft";

    const updates: Record<string, unknown> = {
      updatedAt: FieldValue.serverTimestamp(),
      lastEditedByEmail: adminEmail,
    };
    if (body.trackingNumber !== undefined) updates.trackingNumber = cleanTrackingNumber(body.trackingNumber);
    if (body.buyerEmail !== undefined) updates.buyerEmail = cleanOptionalEmail(body.buyerEmail);
    if (body.etsyOrderNumber !== undefined) updates.etsyOrderNumber = cleanEtsyOrderNumber(body.etsyOrderNumber);
    if (body.sheetNumbers !== undefined) updates.sheetNumbers = cleanSheetNumbers(body.sheetNumbers);
    if (body.notes !== undefined) updates.notes = cleanActivationNotes(body.notes);

    let nextStatus = currentStatus;
    let message = "Pack updated.";
    const requestedStatus = cleanSmartLabelText(body.status, 60);

    if (requestedStatus === "support_hold") {
      if (currentStatus !== "support_hold") {
        updates.supportHoldPreviousStatus = currentStatus;
        updates.supportHoldAt = FieldValue.serverTimestamp();
      }
      updates.status = "support_hold";
      nextStatus = "support_hold";
      message = "Support hold is active. Activation and new label claims are blocked until you resume this pack.";
    } else if (requestedStatus === "resume") {
      if (currentStatus !== "support_hold") {
        return NextResponse.json({ ok: false, error: "This pack is not on support hold." }, { status: 409 });
      }
      nextStatus = getResumeStatus(data);
      updates.status = nextStatus;
      updates.supportHoldReleasedAt = FieldValue.serverTimestamp();
      updates.supportHoldReleasedByEmail = adminEmail;
      updates.supportHoldAt = FieldValue.delete();
      updates.supportHoldPreviousStatus = FieldValue.delete();
      message = "Support hold removed. This pack can be activated or used for new label claims again.";
    } else if (requestedStatus) {
      if (currentStatus === "support_hold") {
        return NextResponse.json({ ok: false, error: "Resume this pack before changing its status." }, { status: 409 });
      }
      nextStatus = requestedStatus;
      updates.status = requestedStatus;
      if (requestedStatus.startsWith("shipped")) updates.shippedAt = FieldValue.serverTimestamp();
    }

    await ref.set(updates, { merge: true });
    return NextResponse.json({ ok: true, message, status: nextStatus });
  } catch (error) {
    console.error("Update smart label pack failed", error);
    return NextResponse.json({ ok: false, error: error instanceof Error ? error.message : "Unable to update this pack." }, { status: 500 });
  }
}
