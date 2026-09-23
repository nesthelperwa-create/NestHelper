import { NextRequest, NextResponse } from "next/server";
import { getApps } from "firebase-admin/app";
import { getAuth } from "firebase-admin/auth";
import { FieldValue } from "firebase-admin/firestore";
import { isAllowedAdminEmail } from "@/lib/adminAuth";
import { getFirebaseAdminDb } from "@/lib/firebaseAdmin";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const SETTINGS_COLLECTION = "siteSettings";
const HOMEPAGE_DOCUMENT = "homepage";

function jsonNoStore(payload: Record<string, unknown>, status = 200) {
  return NextResponse.json(payload, {
    status,
    headers: {
      "Cache-Control": "no-store, max-age=0",
    },
  });
}

export async function GET() {
  try {
    const db = getFirebaseAdminDb();
    const snapshot = await db.collection(SETTINGS_COLLECTION).doc(HOMEPAGE_DOCUMENT).get();
    const enabled = snapshot.exists && snapshot.data()?.showLaunchRewardsTicker === true;
    return jsonNoStore({ ok: true, enabled });
  } catch (error) {
    console.error("Unable to load homepage Launch Rewards visibility", error);
    // Fail closed so a settings outage never forces a promotional banner onto the homepage.
    return jsonNoStore({ ok: true, enabled: false });
  }
}

export async function POST(request: NextRequest) {
  try {
    const db = getFirebaseAdminDb();
    const token = request.headers.get("authorization")?.replace("Bearer ", "").trim() || "";
    if (!token || !getApps().length) return jsonNoStore({ ok: false, error: "Unauthorized." }, 401);

    const decoded = await getAuth().verifyIdToken(token, true);
    if (!isAllowedAdminEmail(decoded.email)) return jsonNoStore({ ok: false, error: "Forbidden." }, 403);

    const body = (await request.json().catch(() => ({}))) as Record<string, unknown>;
    if (typeof body.enabled !== "boolean") {
      return jsonNoStore({ ok: false, error: "Choose whether the homepage promotion should be shown." }, 400);
    }

    await db.collection(SETTINGS_COLLECTION).doc(HOMEPAGE_DOCUMENT).set({
      showLaunchRewardsTicker: body.enabled,
      launchRewardsTickerUpdatedAt: FieldValue.serverTimestamp(),
      launchRewardsTickerUpdatedBy: decoded.email || "admin",
    }, { merge: true });

    return jsonNoStore({ ok: true, enabled: body.enabled });
  } catch (error) {
    console.error("Unable to update homepage Launch Rewards visibility", error);
    return jsonNoStore({ ok: false, error: error instanceof Error ? error.message : "Unable to update homepage visibility." }, 400);
  }
}
