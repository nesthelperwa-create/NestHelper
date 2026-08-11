"use client";

import { Loader2, Minus, Plus, ShoppingBag } from "lucide-react";
import { useState } from "react";
import { siteConfig } from "@/lib/siteConfig";

function formatMoney(cents: number) {
  return new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" }).format(cents / 100);
}

export default function SmartLabelShop() {
  const [kitQuantity, setKitQuantity] = useState(1);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  const labels = kitQuantity * siteConfig.smartLabels.retailPackSize;
  const subtotalCents = kitQuantity * siteConfig.smartLabels.retailPackPriceCents;
  const maxKits = siteConfig.smartLabels.maxDirectCheckoutKits;

  async function startCheckout() {
    setBusy(true);
    setError("");
    try {
      const response = await fetch("/api/smart-labels/checkout", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ kitQuantity }),
      });
      const result = (await response.json().catch(() => null)) as { url?: string; error?: string } | null;
      if (!response.ok || !result?.url) throw new Error(result?.error || "Unable to start checkout.");
      window.location.assign(result.url);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Unable to start checkout.");
      setBusy(false);
    }
  }

  return (
    <div className="rounded-[2rem] border border-nest-gold/20 bg-white p-5 shadow-soft sm:p-6">
      <div className="flex items-start justify-between gap-4">
        <div>
          <p className="text-xs font-black uppercase tracking-[0.2em] text-nest-gold">Buy direct from NestHelper</p>
          <h2 className="mt-2 text-2xl font-black text-nest-teal">{siteConfig.smartLabels.retailPackSize} labels per kit</h2>
          <p className="mt-2 text-sm font-semibold leading-6 text-nest-ink/65">
            Two sheets of 12 weather-resistant QR labels. Free standard shipping in the U.S.
          </p>
        </div>
        <div className="grid h-12 w-12 shrink-0 place-items-center rounded-2xl bg-nest-mint/45 text-nest-teal">
          <ShoppingBag size={23} />
        </div>
      </div>

      <div className="mt-5 rounded-[1.5rem] bg-nest-cream p-4">
        <div className="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
          <div>
            <p className="text-xs font-black uppercase tracking-[0.16em] text-nest-ink/45">Quantity</p>
            <p className="mt-1 text-sm font-bold text-nest-ink/70" aria-live="polite">{kitQuantity} kit{kitQuantity === 1 ? "" : "s"} · {labels} labels</p>
          </div>
          <div className="flex items-center gap-3">
            <button
              type="button"
              aria-label="Decrease kit quantity"
              onClick={() => setKitQuantity((value) => Math.max(1, value - 1))}
              disabled={busy || kitQuantity <= 1}
              className="focus-ring grid h-11 w-11 place-items-center rounded-full border border-nest-teal/15 bg-white text-nest-teal shadow-sm transition hover:-translate-y-0.5 disabled:cursor-not-allowed disabled:opacity-40 disabled:hover:translate-y-0"
            >
              <Minus size={18} />
            </button>
            <span className="min-w-10 text-center text-2xl font-black text-nest-teal">{kitQuantity}</span>
            <button
              type="button"
              aria-label="Increase kit quantity"
              onClick={() => setKitQuantity((value) => Math.min(maxKits, value + 1))}
              disabled={busy || kitQuantity >= maxKits}
              className="focus-ring grid h-11 w-11 place-items-center rounded-full border border-nest-teal/15 bg-white text-nest-teal shadow-sm transition hover:-translate-y-0.5 disabled:cursor-not-allowed disabled:opacity-40 disabled:hover:translate-y-0"
            >
              <Plus size={18} />
            </button>
          </div>
        </div>
      </div>

      <div className="mt-5 flex items-end justify-between gap-4">
        <div>
          <p className="text-xs font-black uppercase tracking-[0.16em] text-nest-ink/45">Subtotal</p>
          <p className="mt-1 text-3xl font-black text-nest-teal" aria-live="polite">{formatMoney(subtotalCents)}</p>
        </div>
        <p className="max-w-48 text-right text-xs font-semibold leading-5 text-nest-ink/55">Applicable sales tax is calculated by Stripe at checkout.</p>
      </div>

      <button
        type="button"
        onClick={startCheckout}
        disabled={busy}
        className="focus-ring mt-5 inline-flex w-full items-center justify-center gap-2 rounded-full bg-nest-teal px-6 py-3.5 text-base font-black text-white shadow-soft transition hover:-translate-y-0.5 hover:bg-nest-teal2 hover:shadow-lift disabled:cursor-not-allowed disabled:opacity-60 disabled:hover:translate-y-0"
      >
        {busy ? <Loader2 className="animate-spin" size={19} /> : <ShoppingBag size={19} />}
        {busy ? "Opening secure checkout…" : `Buy ${labels} Labels — ${formatMoney(subtotalCents)}`}
      </button>

      {error ? <div className="mt-3 rounded-2xl bg-rose-50 p-3 text-sm font-semibold text-rose-700">{error}</div> : null}

      <p className="mt-4 text-center text-xs font-semibold leading-5 text-nest-ink/50">
        Secure payment, shipping address, and applicable tax are handled through Stripe. Up to {maxKits} kits per online order.
      </p>
    </div>
  );
}
