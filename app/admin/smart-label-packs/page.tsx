"use client";

import { collection, limit, onSnapshot, orderBy, query } from "firebase/firestore";
import { getIdToken } from "firebase/auth";
import { FormEvent, useEffect, useMemo, useState } from "react";
import { Copy, Loader2, Mail, RotateCcw, Search, ShieldAlert } from "lucide-react";
import AdminShell from "@/components/admin/AdminShell";
import SmartLabelWebsiteOrders from "@/components/admin/SmartLabelWebsiteOrders";
import { firebaseAuth, firestoreDb } from "@/lib/firebaseClient";

type SmartLabelPack = {
  id: string;
  packId?: string;
  buyerEmail?: string;
  ownerEmail?: string;
  ownerUid?: string;
  etsyOrderNumber?: string;
  websiteOrderNumber?: string;
  sheetNumbers?: string;
  trackingNumber?: string;
  packType?: string;
  complimentaryQuantity?: number;
  labelsPerKit?: number;
  kitQuantity?: number;
  purchasedQuantity?: number;
  claimedQuantity?: number;
  remainingQuantity?: number;
  status?: string;
  activationCodeLastFour?: string;
};

type CreateResponse = {
  ok?: boolean;
  error?: string;
  message?: string;
  activationCode?: string;
};

type UpdateResponse = {
  ok?: boolean;
  error?: string;
  message?: string;
  status?: string;
};

type ReplaceResponse = {
  ok?: boolean;
  error?: string;
  message?: string;
  activationCode?: string;
  activationCodeLastFour?: string;
  emailSent?: boolean;
  emailError?: string;
  status?: string;
};

async function copyText(value: string) {
  try {
    await navigator.clipboard.writeText(value);
    return true;
  } catch {
    return false;
  }
}

export default function AdminSmartLabelPacksPage() {
  const [packs, setPacks] = useState<SmartLabelPack[]>([]);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [packActionId, setPackActionId] = useState("");
  const [error, setError] = useState("");
  const [message, setMessage] = useState("");
  const [createdActivationCode, setCreatedActivationCode] = useState("");
  const [replacementCodes, setReplacementCodes] = useState<Record<string, string>>({});
  const [packMessages, setPackMessages] = useState<Record<string, string>>({});
  const [queryText, setQueryText] = useState("");
  const [searchResults, setSearchResults] = useState<SmartLabelPack[]>([]);
  const [buyerEmail, setBuyerEmail] = useState("");
  const [etsyOrderNumber, setEtsyOrderNumber] = useState("");
  const [sheetNumbers, setSheetNumbers] = useState("");
  const [trackingNumber, setTrackingNumber] = useState("");
  const [notes, setNotes] = useState("");
  const [packType, setPackType] = useState<"retail" | "complimentary">("retail");
  const [kitQuantity, setKitQuantity] = useState("1");
  const [complimentaryQuantity, setComplimentaryQuantity] = useState("1");

  useEffect(() => {
    const q = query(collection(firestoreDb, "smartLabelPacks"), orderBy("createdAt", "desc"), limit(50));
    const unsub = onSnapshot(
      q,
      (snapshot) => {
        setPacks(snapshot.docs.map((doc) => ({ id: doc.id, ...(doc.data() as Omit<SmartLabelPack, "id">) })));
        setLoading(false);
      },
      (err) => {
        console.error(err);
        setError("Unable to load label packs. Check Firestore rules after deploy.");
        setLoading(false);
      }
    );
    return () => unsub();
  }, []);

  const displayed = useMemo(() => (searchResults.length ? searchResults : packs), [packs, searchResults]);

  function patchPack(id: string, updates: Partial<SmartLabelPack>) {
    setPacks((current) => current.map((pack) => (pack.id === id ? { ...pack, ...updates } : pack)));
    setSearchResults((current) => current.map((pack) => (pack.id === id ? { ...pack, ...updates } : pack)));
  }

  async function getAdminToken() {
    const user = firebaseAuth.currentUser;
    if (!user) throw new Error("Sign back in to admin first.");
    return getIdToken(user, true);
  }

  async function createPack(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setBusy(true);
    setError("");
    setMessage("");
    setCreatedActivationCode("");
    try {
      const token = await getAdminToken();
      const response = await fetch("/api/admin/smart-label-packs/create", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
        body: JSON.stringify({ buyerEmail, etsyOrderNumber, sheetNumbers, trackingNumber, notes, packType, kitQuantity, complimentaryQuantity, status: "shipped_unclaimed" }),
      });
      const result = (await response.json().catch(() => null)) as CreateResponse | null;
      if (!response.ok || !result?.ok) throw new Error(result?.error || "Unable to create this label pack.");
      setMessage(result.message || "Pack created.");
      setCreatedActivationCode(result.activationCode || "");
      setBuyerEmail("");
      setEtsyOrderNumber("");
      setSheetNumbers("");
      setTrackingNumber("");
      setNotes("");
      setPackType("retail");
      setKitQuantity("1");
      setComplimentaryQuantity("1");
    } catch (err) {
      setError(err instanceof Error ? err.message : "Unable to create this label pack.");
    } finally {
      setBusy(false);
    }
  }

  async function runSearch(event?: FormEvent) {
    event?.preventDefault();
    if (!queryText.trim()) {
      setSearchResults([]);
      return;
    }
    setBusy(true);
    setError("");
    try {
      const token = await getAdminToken();
      const response = await fetch("/api/admin/smart-label-packs/lookup", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
        body: JSON.stringify({ query: queryText }),
      });
      const result = (await response.json().catch(() => null)) as { ok?: boolean; error?: string; packs?: SmartLabelPack[] } | null;
      if (!response.ok || !result?.ok) throw new Error(result?.error || "Unable to search packs.");
      setSearchResults(result.packs || []);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Unable to search packs.");
    } finally {
      setBusy(false);
    }
  }

  async function updatePackStatus(pack: SmartLabelPack, nextStatus: string) {
    const isHold = nextStatus === "support_hold";
    const isResume = nextStatus === "resume";
    const prompt = isHold
      ? "Place this pack on support hold? Its activation code and all new label claims will be blocked until you resume it."
      : isResume
        ? "Remove the support hold? Activation and new label claims will work again."
        : "";
    if (prompt && !window.confirm(prompt)) return;

    setPackActionId(pack.id);
    setError("");
    setMessage("");
    setPackMessages((current) => ({ ...current, [pack.id]: "" }));
    try {
      const token = await getAdminToken();
      const response = await fetch("/api/admin/smart-label-packs/update", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
        body: JSON.stringify({ id: pack.id, status: nextStatus }),
      });
      const result = (await response.json().catch(() => null)) as UpdateResponse | null;
      if (!response.ok || !result?.ok) throw new Error(result?.error || "Unable to update pack.");
      if (result.status) patchPack(pack.id, { status: result.status });
      setPackMessages((current) => ({ ...current, [pack.id]: result.message || "Pack updated." }));
    } catch (err) {
      setPackMessages((current) => ({ ...current, [pack.id]: err instanceof Error ? err.message : "Unable to update pack." }));
    } finally {
      setPackActionId("");
    }
  }

  async function replaceActivationCode(pack: SmartLabelPack, emailCustomer: boolean) {
    const destination = emailCustomer && pack.buyerEmail ? ` and email it to ${pack.buyerEmail}` : "";
    const holdNote = pack.status === "support_hold"
      ? emailCustomer
        ? " The support hold will be removed after the code is replaced."
        : " The pack will remain locked until you click Resume pack."
      : "";
    if (!window.confirm(`Replace the activation code for ${pack.packId || pack.id}? The previous code will stop working immediately${destination}.${holdNote}`)) return;

    setPackActionId(pack.id);
    setError("");
    setMessage("");
    setPackMessages((current) => ({ ...current, [pack.id]: "" }));
    try {
      const token = await getAdminToken();
      const response = await fetch("/api/admin/smart-label-packs/replace-activation", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
        body: JSON.stringify({ id: pack.id, emailCustomer, resumeAfterReplace: emailCustomer && pack.status === "support_hold" }),
      });
      const result = (await response.json().catch(() => null)) as ReplaceResponse | null;
      if (!response.ok || !result?.ok || !result.activationCode) throw new Error(result?.error || "Unable to replace the activation code.");
      setReplacementCodes((current) => ({ ...current, [pack.id]: result.activationCode || "" }));
      patchPack(pack.id, {
        activationCodeLastFour: result.activationCodeLastFour || pack.activationCodeLastFour,
        status: result.status || pack.status,
      });
      setPackMessages((current) => ({
        ...current,
        [pack.id]: [result.message, result.emailError].filter(Boolean).join(" "),
      }));
    } catch (err) {
      setPackMessages((current) => ({ ...current, [pack.id]: err instanceof Error ? err.message : "Unable to replace the activation code." }));
    } finally {
      setPackActionId("");
    }
  }

  return (
    <AdminShell>
      <SmartLabelWebsiteOrders />
      <div className="grid gap-6 xl:grid-cols-[1.05fr,0.95fr]">
        <section className="rounded-[2rem] border border-[#eadfc8] bg-white p-6 shadow-sm">
          <p className="text-sm font-bold uppercase tracking-[0.25em] text-[#b98a2f]">Smart Label Packs</p>
          <h2 className="mt-2 text-3xl font-bold text-[#075c58]">Create activation packs</h2>
          <p className="mt-2 text-slate-600">Create website or Etsy retail kits with 24 labels each, or issue a complimentary activation code for 1–12 free labels.</p>

          <form onSubmit={createPack} className="mt-6 grid gap-4">
            <label className="block"><span className="text-sm font-semibold text-slate-700">Buyer email</span><input value={buyerEmail} onChange={(event) => setBuyerEmail(event.target.value)} className="mt-1 w-full rounded-2xl border border-[#eadfc8] px-4 py-3 outline-none focus:border-[#075c58]" placeholder="optional" /></label>
            <div className="grid gap-4 sm:grid-cols-2">
              <label className="block"><span className="text-sm font-semibold text-slate-700">Order / reference #</span><input value={etsyOrderNumber} onChange={(event) => setEtsyOrderNumber(event.target.value)} className="mt-1 w-full rounded-2xl border border-[#eadfc8] px-4 py-3 outline-none focus:border-[#075c58]" placeholder={packType === "complimentary" ? "optional — usually blank for freebies" : "optional"} /></label>
              <label className="block"><span className="text-sm font-semibold text-slate-700">Activation type</span><select value={packType} onChange={(event) => setPackType(event.target.value === "complimentary" ? "complimentary" : "retail")} className="mt-1 w-full cursor-pointer rounded-2xl border border-[#eadfc8] px-4 py-3 outline-none focus:border-[#075c58]"><option value="retail">Retail kit — 24 labels each</option><option value="complimentary">Complimentary / free — 1–12 labels</option></select></label>
            </div>
            <div className="grid gap-4 sm:grid-cols-2">
              {packType === "complimentary" ? (
                <label className="block"><span className="text-sm font-semibold text-slate-700">Free label quantity</span><select value={complimentaryQuantity} onChange={(event) => setComplimentaryQuantity(event.target.value)} className="mt-1 w-full cursor-pointer rounded-2xl border border-[#eadfc8] px-4 py-3 outline-none focus:border-[#075c58]">{Array.from({ length: 12 }, (_, index) => index + 1).map((count) => <option key={count} value={count}>{count} free label{count === 1 ? "" : "s"}</option>)}</select><span className="mt-1 block text-xs text-slate-500">Grants exactly {complimentaryQuantity} complimentary label claim{complimentaryQuantity === "1" ? "" : "s"}. This does not change the 24-label retail kit.</span></label>
              ) : (
                <label className="block"><span className="text-sm font-semibold text-slate-700">Kit quantity</span><select value={kitQuantity} onChange={(event) => setKitQuantity(event.target.value)} className="mt-1 w-full cursor-pointer rounded-2xl border border-[#eadfc8] px-4 py-3 outline-none focus:border-[#075c58]">{Array.from({ length: 10 }, (_, index) => index + 1).map((count) => <option key={count} value={count}>{count} kit{count === 1 ? "" : "s"} ({count * 24} labels)</option>)}</select></label>
              )}
              <label className="block"><span className="text-sm font-semibold text-slate-700">Sheet numbers</span><input value={sheetNumbers} onChange={(event) => setSheetNumbers(event.target.value)} className="mt-1 w-full rounded-2xl border border-[#eadfc8] px-4 py-3 outline-none focus:border-[#075c58]" placeholder="optional" /></label>
            </div>
            <label className="block"><span className="text-sm font-semibold text-slate-700">Tracking number</span><input value={trackingNumber} onChange={(event) => setTrackingNumber(event.target.value)} className="mt-1 w-full rounded-2xl border border-[#eadfc8] px-4 py-3 outline-none focus:border-[#075c58]" placeholder="optional" /></label>
            <label className="block"><span className="text-sm font-semibold text-slate-700">Notes</span><textarea value={notes} onChange={(event) => setNotes(event.target.value)} className="mt-1 min-h-24 w-full rounded-2xl border border-[#eadfc8] px-4 py-3 outline-none focus:border-[#075c58]" placeholder="optional order notes" /></label>
            <button disabled={busy} className="inline-flex cursor-pointer items-center justify-center rounded-full bg-[#075c58] px-5 py-3 font-bold text-white shadow-lg shadow-[#075c58]/20 transition-all hover:-translate-y-0.5 hover:bg-[#043f3c] hover:shadow-xl active:translate-y-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#b98a2f]/60 disabled:cursor-not-allowed disabled:opacity-60 disabled:hover:translate-y-0">{busy ? <Loader2 className="animate-spin" size={18} /> : "Create activation pack"}</button>
          </form>

          {(error || message || createdActivationCode) && <div className="mt-4 grid gap-3">{error && <div className="rounded-2xl bg-rose-50 p-3 text-sm text-rose-700">{error}</div>}{message && <div className="rounded-2xl bg-emerald-50 p-3 text-sm text-emerald-700">{message}</div>}{createdActivationCode && <div className="rounded-[1.4rem] border border-[#eadfc8] bg-[#fbf6ea] p-4"><p className="text-xs font-bold uppercase tracking-[0.2em] text-[#b98a2f]">Activation code — copy this now</p><div className="mt-2 flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between"><p className="font-mono text-2xl font-bold text-[#075c58]">{createdActivationCode}</p><button type="button" onClick={async () => { const copied = await copyText(createdActivationCode); setMessage(copied ? "Activation code copied." : "Could not copy. Please select and copy manually."); }} className="inline-flex cursor-pointer items-center gap-2 rounded-full border border-[#075c58]/20 bg-white px-4 py-2 text-sm font-semibold text-[#075c58]"><Copy size={16} /> Copy code</button></div></div>}</div>}
        </section>

        <section className="rounded-[2rem] border border-[#eadfc8] bg-white p-6 shadow-sm">
          <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
            <div><p className="text-sm font-bold uppercase tracking-[0.25em] text-[#b98a2f]">Recent packs</p><h2 className="mt-2 text-3xl font-bold text-[#075c58]">Track claimed vs remaining</h2></div>
            <form onSubmit={runSearch} className="flex w-full max-w-md items-center gap-2 rounded-full border border-[#eadfc8] px-3 py-2"><Search size={16} className="text-[#075c58]" /><input value={queryText} onChange={(event) => setQueryText(event.target.value)} className="w-full bg-transparent text-sm outline-none" placeholder="Search pack id, order reference, buyer email" /></form>
          </div>

          <div className="mt-5 grid gap-3">
            {loading ? <div className="rounded-2xl bg-[#fbf6ea] p-4 text-[#075c58]">Loading packs...</div> : displayed.length ? displayed.map((pack) => {
              const held = pack.status === "support_hold";
              const actionBusy = packActionId === pack.id;
              const canReplaceCode = Number(pack.claimedQuantity || 0) === 0 && !pack.ownerUid && !pack.ownerEmail;
              const replacementCode = replacementCodes[pack.id] || "";
              return (
                <div key={pack.id} className={`rounded-[1.4rem] border p-4 ${held ? "border-amber-300 bg-amber-50" : "border-[#eadfc8] bg-[#fbf6ea]"}`}>
                  <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
                    <div>
                      <p className={`text-xs font-bold uppercase tracking-[0.2em] ${held ? "text-amber-700" : "text-[#b98a2f]"}`}>{pack.status || "draft"}</p>
                      <h3 className="mt-1 text-xl font-bold text-[#075c58]">{pack.packId || pack.id}</h3>
                      {held && <div className="mt-2 inline-flex items-center gap-2 rounded-full bg-amber-100 px-3 py-1 text-xs font-bold text-amber-800"><ShieldAlert size={14} /> On hold — activation & new claims blocked</div>}
                    </div>
                    <div className="flex flex-wrap gap-2">
                      {!held && <button type="button" disabled={actionBusy} onClick={() => updatePackStatus(pack, "shipped_unclaimed")} className="cursor-pointer rounded-full border border-[#075c58]/20 bg-white px-3 py-1.5 text-xs font-semibold text-[#075c58] disabled:cursor-not-allowed disabled:opacity-50">Mark shipped</button>}
                      {held ? (
                        <button type="button" disabled={actionBusy} onClick={() => updatePackStatus(pack, "resume")} className="inline-flex cursor-pointer items-center gap-1.5 rounded-full border border-emerald-300 bg-white px-3 py-1.5 text-xs font-semibold text-emerald-700 disabled:cursor-not-allowed disabled:opacity-50"><RotateCcw size={13} /> Resume pack</button>
                      ) : (
                        <button type="button" disabled={actionBusy} onClick={() => updatePackStatus(pack, "support_hold")} className="inline-flex cursor-pointer items-center gap-1.5 rounded-full border border-amber-300 bg-white px-3 py-1.5 text-xs font-semibold text-amber-800 disabled:cursor-not-allowed disabled:opacity-50"><ShieldAlert size={13} /> Support hold</button>
                      )}
                    </div>
                  </div>

                  <div className="mt-3 grid gap-1 text-sm text-slate-600">
                    <p><span className="font-semibold text-slate-800">Type:</span> {pack.packType === "complimentary" ? "Complimentary / free" : "Retail"}</p>
                    <p><span className="font-semibold text-slate-800">Order reference:</span> {pack.websiteOrderNumber || pack.etsyOrderNumber || "—"}</p>
                    <p><span className="font-semibold text-slate-800">Buyer:</span> {pack.buyerEmail || "—"}</p>
                    <p><span className="font-semibold text-slate-800">Owner:</span> {pack.ownerEmail || "Unclaimed"}</p>
                    <p><span className="font-semibold text-slate-800">Claimed:</span> {pack.claimedQuantity || 0} / {pack.purchasedQuantity || 0} &nbsp; <span className="font-semibold text-slate-800">Remaining:</span> {pack.remainingQuantity || 0}</p>
                    <p><span className="font-semibold text-slate-800">Activation code ending:</span> {pack.activationCodeLastFour || "—"}</p>
                    {pack.sheetNumbers ? <p><span className="font-semibold text-slate-800">Sheet numbers:</span> {pack.sheetNumbers}</p> : null}
                    {pack.trackingNumber ? <p><span className="font-semibold text-slate-800">Tracking:</span> {pack.trackingNumber}</p> : null}
                  </div>

                  {canReplaceCode && (
                    <div className="mt-4 rounded-2xl border border-[#eadfc8] bg-white/80 p-3">
                      <p className="text-sm font-bold text-[#075c58]">Activation code recovery</p>
                      <p className="mt-1 text-xs leading-5 text-slate-600">If the customer lost the code, replace it on this same pack. The old code becomes invalid immediately. No extra label allowance is created.</p>
                      <div className="mt-3 flex flex-wrap gap-2">
                        <button type="button" disabled={actionBusy} onClick={() => replaceActivationCode(pack, false)} className="inline-flex cursor-pointer items-center gap-1.5 rounded-full border border-[#075c58]/20 bg-white px-3 py-1.5 text-xs font-semibold text-[#075c58] disabled:cursor-not-allowed disabled:opacity-50"><RotateCcw size={13} /> Replace code</button>
                        {pack.buyerEmail && <button type="button" disabled={actionBusy} onClick={() => replaceActivationCode(pack, true)} className="inline-flex cursor-pointer items-center gap-1.5 rounded-full bg-[#075c58] px-3 py-1.5 text-xs font-semibold text-white disabled:cursor-not-allowed disabled:opacity-50"><Mail size={13} /> {held ? "Replace + email + resume" : "Replace + email"}</button>}
                      </div>
                    </div>
                  )}

                  {replacementCode && (
                    <div className="mt-3 rounded-2xl border border-emerald-200 bg-emerald-50 p-3">
                      <p className="text-xs font-bold uppercase tracking-[0.16em] text-emerald-700">New activation code — copy this now</p>
                      <div className="mt-2 flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
                        <p className="font-mono text-xl font-black text-[#075c58]">{replacementCode}</p>
                        <button type="button" onClick={async () => { const copied = await copyText(replacementCode); setPackMessages((current) => ({ ...current, [pack.id]: copied ? "New activation code copied." : "Could not copy. Select and copy the code manually." })); }} className="inline-flex cursor-pointer items-center justify-center gap-2 rounded-full border border-[#075c58]/20 bg-white px-3 py-1.5 text-xs font-semibold text-[#075c58]"><Copy size={14} /> Copy code</button>
                      </div>
                      {held && <p className="mt-2 text-xs font-semibold text-amber-800">This pack is still on support hold. Click Resume pack when you are ready for the customer to use the new code.</p>}
                    </div>
                  )}

                  {packMessages[pack.id] && <div className="mt-3 rounded-2xl bg-slate-100 p-3 text-xs leading-5 text-slate-700">{packMessages[pack.id]}</div>}
                  {actionBusy && <div className="mt-3 inline-flex items-center gap-2 text-xs font-semibold text-[#075c58]"><Loader2 size={14} className="animate-spin" /> Updating pack…</div>}
                </div>
              );
            }) : <div className="rounded-2xl bg-[#fbf6ea] p-4 text-slate-600">No packs found.</div>}
          </div>
        </section>
      </div>
    </AdminShell>
  );
}
