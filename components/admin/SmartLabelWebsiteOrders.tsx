"use client";

import { collection, limit, onSnapshot, orderBy, query } from "firebase/firestore";
import { getIdToken } from "firebase/auth";
import { Copy, CreditCard, Loader2, PackageCheck, Truck } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { firebaseAuth, firestoreDb } from "@/lib/firebaseClient";

type ShippingAddress = {
  line1?: string;
  line2?: string;
  city?: string;
  state?: string;
  postalCode?: string;
  country?: string;
};

type SmartLabelOrder = {
  id: string;
  orderNumber?: string;
  status?: string;
  kitQuantity?: number;
  labelCount?: number;
  customerEmail?: string;
  customerName?: string;
  customerPhone?: string;
  shippingName?: string;
  shippingAddress?: ShippingAddress;
  amountSubtotal?: number;
  amountTax?: number;
  amountShipping?: number;
  amountTotal?: number;
  currency?: string;
  activationPackDocId?: string;
  activationPackId?: string;
  activationCodeLastFour?: string;
  activationEmailSent?: boolean;
  activationEmailError?: string;
  trackingNumber?: string;
  shippingEmailSent?: boolean;
  shippingEmailError?: string;
};

function formatMoney(cents?: number, currency = "usd") {
  if (typeof cents !== "number" || !Number.isFinite(cents)) return "—";
  try {
    return new Intl.NumberFormat("en-US", { style: "currency", currency: currency.toUpperCase() }).format(cents / 100);
  } catch {
    return `$${(cents / 100).toFixed(2)}`;
  }
}

function formatAddress(address?: ShippingAddress) {
  if (!address) return "—";
  return [address.line1, address.line2, [address.city, address.state, address.postalCode].filter(Boolean).join(" "), address.country]
    .filter(Boolean)
    .join(", ") || "—";
}

async function copyText(value: string) {
  try {
    await navigator.clipboard.writeText(value);
    return true;
  } catch {
    return false;
  }
}

function statusLabel(status?: string) {
  if (status === "paid_needs_fulfillment") return "Paid — needs fulfillment";
  if (status === "activation_ready") return "Activation ready — needs shipping";
  if (status === "shipped") return "Shipped";
  return status || "Paid";
}

export default function SmartLabelWebsiteOrders() {
  const [orders, setOrders] = useState<SmartLabelOrder[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [message, setMessage] = useState("");
  const [busyOrderId, setBusyOrderId] = useState("");
  const [activationCode, setActivationCode] = useState("");
  const [activationOrder, setActivationOrder] = useState("");
  const [trackingByOrder, setTrackingByOrder] = useState<Record<string, string>>({});

  useEffect(() => {
    const q = query(collection(firestoreDb, "smartLabelOrders"), orderBy("paidAt", "desc"), limit(40));
    const unsub = onSnapshot(
      q,
      (snapshot) => {
        const next = snapshot.docs.map((doc) => ({ id: doc.id, ...(doc.data() as Omit<SmartLabelOrder, "id">) }));
        setOrders(next);
        setTrackingByOrder((current) => {
          const copy = { ...current };
          for (const order of next) {
            if (copy[order.id] === undefined) copy[order.id] = order.trackingNumber || "";
          }
          return copy;
        });
        setLoading(false);
      },
      (err) => {
        console.error(err);
        setError("Unable to load website Smart Label orders. Deploy the included Firestore rules with this update.");
        setLoading(false);
      }
    );
    return () => unsub();
  }, []);

  const openOrders = useMemo(() => orders.filter((order) => order.status !== "shipped"), [orders]);
  const shippedOrders = useMemo(() => orders.filter((order) => order.status === "shipped"), [orders]);

  async function getAdminToken() {
    const user = firebaseAuth.currentUser;
    if (!user) throw new Error("Sign back in to admin first.");
    return getIdToken(user, true);
  }

  async function createActivation(order: SmartLabelOrder) {
    setBusyOrderId(order.id);
    setError("");
    setMessage("");
    setActivationCode("");
    setActivationOrder("");
    try {
      const token = await getAdminToken();
      const response = await fetch("/api/admin/smart-label-orders/create-activation", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
        body: JSON.stringify({ orderId: order.id }),
      });
      const result = (await response.json().catch(() => null)) as { ok?: boolean; error?: string; message?: string; activationCode?: string; activationEmailSent?: boolean } | null;
      if (!response.ok || !result?.ok) throw new Error(result?.error || "Unable to create this activation pack.");
      setMessage(result.message || "Activation pack created.");
      setActivationCode(result.activationCode || "");
      setActivationOrder(order.orderNumber || order.id);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Unable to create this activation pack.");
    } finally {
      setBusyOrderId("");
    }
  }

  async function updateOrder(order: SmartLabelOrder, markShipped: boolean) {
    setBusyOrderId(order.id);
    setError("");
    setMessage("");
    try {
      const token = await getAdminToken();
      const response = await fetch("/api/admin/smart-label-orders/update", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
        body: JSON.stringify({ orderId: order.id, trackingNumber: trackingByOrder[order.id] || "", markShipped }),
      });
      const result = (await response.json().catch(() => null)) as { ok?: boolean; error?: string; message?: string } | null;
      if (!response.ok || !result?.ok) throw new Error(result?.error || "Unable to update this website order.");
      setMessage(result.message || "Website order updated.");
    } catch (err) {
      setError(err instanceof Error ? err.message : "Unable to update this website order.");
    } finally {
      setBusyOrderId("");
    }
  }

  return (
    <section className="mb-6 rounded-[2rem] border border-[#eadfc8] bg-white p-5 shadow-sm sm:p-6">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
        <div>
          <p className="text-sm font-bold uppercase tracking-[0.25em] text-[#b98a2f]">Direct website sales</p>
          <h2 className="mt-2 text-3xl font-bold text-[#075c58]">Smart Label orders</h2>
          <p className="mt-2 max-w-3xl text-sm font-semibold leading-6 text-slate-600">
            Paid Stripe orders appear here automatically. Create the buyer&apos;s activation pack, prepare the physical sheets, enter tracking if available, then mark the order shipped.
          </p>
        </div>
        <div className="rounded-2xl bg-[#e9f4f1] px-4 py-3 text-center text-[#075c58]">
          <p className="text-xs font-bold uppercase tracking-[0.15em]">Needs action</p>
          <p className="mt-1 text-2xl font-black">{openOrders.length}</p>
        </div>
      </div>

      {(error || message || activationCode) ? (
        <div className="mt-5 grid gap-3">
          {error ? <div className="rounded-2xl bg-rose-50 p-3 text-sm font-semibold text-rose-700">{error}</div> : null}
          {message ? <div className="rounded-2xl bg-emerald-50 p-3 text-sm font-semibold text-emerald-700">{message}</div> : null}
          {activationCode ? (
            <div className="rounded-[1.4rem] border border-[#eadfc8] bg-[#fbf6ea] p-4">
              <p className="text-xs font-bold uppercase tracking-[0.2em] text-[#b98a2f]">Activation code for {activationOrder} — copy this now</p>
              <div className="mt-2 flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
                <p className="break-all font-mono text-2xl font-bold text-[#075c58]">{activationCode}</p>
                <button
                  type="button"
                  onClick={async () => setMessage((await copyText(activationCode)) ? "Activation code copied." : "Could not copy. Select and copy it manually.")}
                  className="inline-flex cursor-pointer items-center justify-center gap-2 rounded-full border border-[#075c58]/20 bg-white px-4 py-2 text-sm font-semibold text-[#075c58] shadow-sm transition hover:-translate-y-0.5 hover:bg-[#e9f4f1]"
                >
                  <Copy size={16} /> Copy code
                </button>
              </div>
            </div>
          ) : null}
        </div>
      ) : null}

      <div className="mt-5 grid gap-4">
        {loading ? <div className="rounded-2xl bg-[#fbf6ea] p-4 text-[#075c58]">Loading website orders…</div> : null}
        {!loading && openOrders.length === 0 ? <div className="rounded-2xl bg-[#fbf6ea] p-4 text-sm font-semibold text-slate-600">No paid website Smart Label orders currently need fulfillment.</div> : null}
        {openOrders.map((order) => {
          const busy = busyOrderId === order.id;
          const activationReady = Boolean(order.activationPackDocId);
          return (
            <article key={order.id} className="rounded-[1.5rem] border border-[#eadfc8] bg-[#fbf6ea] p-4 sm:p-5">
              <div className="flex flex-col gap-3 lg:flex-row lg:items-start lg:justify-between">
                <div>
                  <p className="text-xs font-bold uppercase tracking-[0.18em] text-[#b98a2f]">{statusLabel(order.status)}</p>
                  <h3 className="mt-1 text-xl font-black text-[#075c58]">{order.orderNumber || order.id}</h3>
                  <p className="mt-1 text-sm font-semibold text-slate-600">{order.kitQuantity || 0} kit{order.kitQuantity === 1 ? "" : "s"} · {order.labelCount || 0} labels · {formatMoney(order.amountTotal, order.currency)}</p>
                </div>
                <div className="inline-flex items-center gap-2 self-start rounded-full bg-white px-3 py-2 text-xs font-bold text-[#075c58] shadow-sm">
                  <CreditCard size={15} /> Paid in Stripe
                </div>
              </div>

              <div className="mt-4 grid gap-4 lg:grid-cols-2">
                <div className="rounded-2xl bg-white p-4 text-sm leading-6 text-slate-600">
                  <p><span className="font-bold text-slate-800">Customer:</span> {order.customerName || order.shippingName || "—"}</p>
                  <p><span className="font-bold text-slate-800">Email:</span> {order.customerEmail || "—"}</p>
                  <p><span className="font-bold text-slate-800">Phone:</span> {order.customerPhone || "—"}</p>
                  <p className="mt-2"><span className="font-bold text-slate-800">Ship to:</span> {formatAddress(order.shippingAddress)}</p>
                </div>
                <div className="rounded-2xl bg-white p-4 text-sm leading-6 text-slate-600">
                  <p><span className="font-bold text-slate-800">Subtotal:</span> {formatMoney(order.amountSubtotal, order.currency)}</p>
                  <p><span className="font-bold text-slate-800">Sales tax:</span> {formatMoney(order.amountTax, order.currency)}</p>
                  <p><span className="font-bold text-slate-800">Shipping charged:</span> {formatMoney(order.amountShipping, order.currency)}</p>
                  <p><span className="font-bold text-slate-800">Total paid:</span> {formatMoney(order.amountTotal, order.currency)}</p>
                  {activationReady ? <p className="mt-2"><span className="font-bold text-slate-800">Activation:</span> {order.activationPackId || "Created"} · ending {order.activationCodeLastFour || "—"}</p> : null}
                  {order.activationEmailError ? <p className="mt-2 font-semibold text-amber-700">Activation email: {order.activationEmailError}</p> : null}
                </div>
              </div>

              <div className="mt-4 grid gap-3 lg:grid-cols-[1fr_auto_auto] lg:items-end">
                <label className="block">
                  <span className="text-xs font-bold uppercase tracking-[0.14em] text-slate-500">Tracking number</span>
                  <input
                    value={trackingByOrder[order.id] || ""}
                    onChange={(event) => setTrackingByOrder((current) => ({ ...current, [order.id]: event.target.value }))}
                    className="mt-1 w-full rounded-2xl border border-[#eadfc8] bg-white px-4 py-3 outline-none focus:border-[#075c58]"
                    placeholder="optional until shipped"
                  />
                </label>

                {!activationReady || !order.activationEmailSent ? (
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => createActivation(order)}
                    className="inline-flex cursor-pointer items-center justify-center gap-2 rounded-full bg-[#075c58] px-5 py-3 font-bold text-white shadow-lg shadow-[#075c58]/15 transition hover:-translate-y-0.5 disabled:cursor-not-allowed disabled:opacity-60"
                  >
                    {busy ? <Loader2 className="animate-spin" size={17} /> : <PackageCheck size={17} />}
                    {activationReady ? "Regenerate & email activation" : "Create & email activation"}
                  </button>
                ) : (
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => updateOrder(order, false)}
                    className="inline-flex cursor-pointer items-center justify-center rounded-full border border-[#075c58]/20 bg-white px-5 py-3 font-bold text-[#075c58] transition hover:-translate-y-0.5 disabled:cursor-not-allowed disabled:opacity-60"
                  >
                    {busy ? <Loader2 className="animate-spin" size={17} /> : "Save tracking"}
                  </button>
                )}

                <button
                  type="button"
                  disabled={busy || !activationReady}
                  onClick={() => updateOrder(order, true)}
                  className="inline-flex cursor-pointer items-center justify-center gap-2 rounded-full bg-[#075c58] px-5 py-3 font-bold text-white shadow-lg shadow-[#075c58]/15 transition hover:-translate-y-0.5 disabled:cursor-not-allowed disabled:opacity-40 disabled:hover:translate-y-0"
                >
                  {busy ? <Loader2 className="animate-spin" size={17} /> : <Truck size={17} />}
                  Mark shipped
                </button>
              </div>
            </article>
          );
        })}
      </div>

      {shippedOrders.length ? (
        <details className="mt-5 rounded-2xl border border-[#eadfc8] bg-white p-4">
          <summary className="cursor-pointer font-bold text-[#075c58]">Recently shipped website orders ({shippedOrders.length})</summary>
          <div className="mt-3 grid gap-2">
            {shippedOrders.slice(0, 12).map((order) => (
              <div key={order.id} className="rounded-xl bg-[#fbf6ea] px-4 py-3 text-sm text-slate-600">
                <span className="font-bold text-[#075c58]">{order.orderNumber || order.id}</span> · {order.labelCount || 0} labels · {formatMoney(order.amountTotal, order.currency)}{order.trackingNumber ? ` · Tracking ${order.trackingNumber}` : ""}
              </div>
            ))}
          </div>
        </details>
      ) : null}
    </section>
  );
}
