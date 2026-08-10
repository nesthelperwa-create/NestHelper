import { NextResponse } from "next/server";
import Stripe from "stripe";
import { siteConfig } from "@/lib/siteConfig";

export const runtime = "nodejs";

const stripe = process.env.STRIPE_SECRET_KEY ? new Stripe(process.env.STRIPE_SECRET_KEY) : null;

export async function POST(request: Request) {
  try {
    if (!stripe) return NextResponse.json({ error: "Smart Label checkout is temporarily unavailable." }, { status: 503 });

    const body = (await request.json().catch(() => null)) as { kitQuantity?: number | string } | null;
    const kitQuantity = Number(body?.kitQuantity || 1);
    const maxKits = siteConfig.smartLabels.maxDirectCheckoutKits;

    if (!Number.isInteger(kitQuantity) || kitQuantity < 1 || kitQuantity > maxKits) {
      return NextResponse.json({ error: `Choose between 1 and ${maxKits} Smart Label kits.` }, { status: 400 });
    }

    const labelCount = kitQuantity * siteConfig.smartLabels.retailPackSize;
    const baseUrl = process.env.NEXT_PUBLIC_SITE_URL || "http://localhost:3000";

    const session = await stripe.checkout.sessions.create({
      mode: "payment",
      payment_method_types: ["card"],
      line_items: [
        {
          quantity: kitQuantity,
          price_data: {
            currency: "usd",
            unit_amount: siteConfig.smartLabels.retailPackPriceCents,
            tax_behavior: "exclusive",
            product_data: {
              name: `NestHelper Smart Labels — ${siteConfig.smartLabels.retailPackSize}-label kit`,
              description: "Two sheets of 12 weather-resistant QR Smart Labels with access to the NestHelper Smart Labels web dashboard.",
              tax_code: "txcd_99999999",
            },
          },
        },
      ],
      automatic_tax: { enabled: true },
      shipping_address_collection: { allowed_countries: ["US"] },
      shipping_options: [
        {
          shipping_rate_data: {
            type: "fixed_amount",
            fixed_amount: { amount: 0, currency: "usd" },
            display_name: "Free standard shipping",
            tax_behavior: "exclusive",
            tax_code: "txcd_92010001",
          },
        },
      ],
      phone_number_collection: { enabled: true },
      customer_creation: "always",
      success_url: `${baseUrl}/checkout?success=true&payment_type=smart_labels&kits=${kitQuantity}&labels=${labelCount}&session_id={CHECKOUT_SESSION_ID}`,
      cancel_url: `${baseUrl}/checkout?cancelled=true&payment_type=smart_labels&kits=${kitQuantity}&labels=${labelCount}`,
      metadata: {
        purchaseType: "smart_labels",
        kitQuantity: String(kitQuantity),
        labelCount: String(labelCount),
        labelsPerKit: String(siteConfig.smartLabels.retailPackSize),
        unitPriceCents: String(siteConfig.smartLabels.retailPackPriceCents),
        orderSource: "nesthelper_website",
      },
    });

    if (!session.url) return NextResponse.json({ error: "Stripe did not return a checkout URL." }, { status: 502 });
    return NextResponse.json({ url: session.url });
  } catch (error) {
    console.error("Smart Label checkout failed", error);
    const message = error instanceof Error && /tax/i.test(error.message)
      ? "Smart Label checkout tax settings need attention in Stripe before checkout can open."
      : "Unable to start Smart Label checkout right now. Please try again or contact NestHelper.";
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
