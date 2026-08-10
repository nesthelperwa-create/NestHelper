import { Resend } from "resend";
import { getPublicReplyEmail } from "@/lib/emailRouting";

function escapeHtml(value: unknown) {
  return String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#039;");
}

function formatMoney(cents: number | null | undefined, currency = "usd") {
  if (typeof cents !== "number" || !Number.isFinite(cents)) return "";
  try {
    return new Intl.NumberFormat("en-US", { style: "currency", currency: currency.toUpperCase() }).format(cents / 100);
  } catch {
    return `$${(cents / 100).toFixed(2)}`;
  }
}

function getMailer() {
  const apiKey = process.env.RESEND_API_KEY;
  if (!apiKey) return null;
  return new Resend(apiKey);
}

function getFrom() {
  return process.env.NOTIFICATION_FROM_EMAIL || "NestHelper <onboarding@resend.dev>";
}

function getSiteUrl() {
  return process.env.NEXT_PUBLIC_SITE_URL || "http://localhost:3000";
}

function emailFrame(title: string, eyebrow: string, bodyHtml: string) {
  return `
    <div style="font-family:Arial,sans-serif;background:#faf7ef;padding:14px;margin:0;width:100%;max-width:100%;box-sizing:border-box;">
      <div style="width:100%;max-width:680px;margin:0 auto;background:#fff;border-radius:18px;border:1px solid #eadfc8;overflow:hidden;box-sizing:border-box;">
        <div style="background:#075c58;color:#fff;padding:22px 18px;box-sizing:border-box;">
          <div style="font-size:13px;letter-spacing:.12em;text-transform:uppercase;color:#f1c96b;">${escapeHtml(eyebrow)}</div>
          <h1 style="margin:8px 0 0;font-size:22px;line-height:1.25;">${escapeHtml(title)}</h1>
        </div>
        <div style="padding:22px 18px;color:#233;line-height:1.6;box-sizing:border-box;overflow-wrap:anywhere;word-break:break-word;">
          ${bodyHtml}
        </div>
      </div>
    </div>`;
}

export type SmartLabelOrderEmailInput = {
  to: string;
  customerName?: string;
  orderNumber: string;
  kitQuantity: number;
  labelCount: number;
  amountSubtotal?: number | null;
  amountTax?: number | null;
  amountTotal?: number | null;
  currency?: string | null;
};

export async function sendSmartLabelOrderConfirmationEmail(input: SmartLabelOrderEmailInput) {
  const resend = getMailer();
  if (!resend || !input.to || !input.to.includes("@")) {
    console.warn("Skipping Smart Label order confirmation email. Missing RESEND_API_KEY or customer email.");
    return { skipped: true };
  }

  const replyTo = getPublicReplyEmail();
  const greeting = input.customerName?.trim() ? `Hi ${input.customerName.trim()},` : "Hi,";
  const rows = [
    ["Order", input.orderNumber],
    ["Smart Label kits", String(input.kitQuantity)],
    ["Total labels", String(input.labelCount)],
    ["Subtotal", formatMoney(input.amountSubtotal, input.currency || "usd")],
    ["Sales tax", formatMoney(input.amountTax, input.currency || "usd")],
    ["Total paid", formatMoney(input.amountTotal, input.currency || "usd")],
  ].map(([key, value]) => `<div style="padding:10px 12px;border-bottom:1px solid #eee;"><strong style="color:#075c58;">${escapeHtml(key)}:</strong> ${escapeHtml(value)}</div>`).join("");

  const html = emailFrame(
    "We received your Smart Labels order.",
    "Smart Labels order received",
    `<p style="margin:0 0 16px;">${escapeHtml(greeting)}</p>
     <p style="margin:0 0 18px;">Thank you — your NestHelper Smart Labels payment was received. We’ll prepare your physical labels for shipment to the address entered in Stripe Checkout.</p>
     <div style="border:1px solid #eee;border-radius:14px;overflow:hidden;margin:0 0 20px;">${rows}</div>
     <h2 style="font-size:18px;margin:0 0 10px;color:#075c58;">What happens next</h2>
     <ol style="margin:0 0 18px 20px;padding:0;">
       <li style="margin-bottom:8px;">NestHelper prepares your label sheets and activation allowance.</li>
       <li style="margin-bottom:8px;">Your activation code is emailed when the order is prepared.</li>
       <li style="margin-bottom:8px;">After your labels arrive, sign in to My Labels, redeem the activation code, and scan labels as you use them.</li>
     </ol>
     <p style="margin:0 0 18px;">Questions? Reply to this email or contact ${escapeHtml(replyTo)}.</p>
     <p style="margin:0;"><a href="${escapeHtml(getSiteUrl())}/my-labels" style="display:inline-block;background:#075c58;color:#fff;text-decoration:none;padding:12px 18px;border-radius:999px;font-weight:700;">Open My Labels</a></p>`
  );

  const text = `We received your Smart Labels order.\n\n${greeting}\n\nOrder: ${input.orderNumber}\nKits: ${input.kitQuantity}\nLabels: ${input.labelCount}\nSubtotal: ${formatMoney(input.amountSubtotal, input.currency || "usd")}\nSales tax: ${formatMoney(input.amountTax, input.currency || "usd")}\nTotal paid: ${formatMoney(input.amountTotal, input.currency || "usd")}\n\nNestHelper will prepare your label sheets and email your activation code when the order is prepared. After your labels arrive, redeem the code at ${getSiteUrl()}/my-labels.\n\nQuestions? Reply to this email or contact ${replyTo}.`;

  return resend.emails.send({ from: getFrom(), to: input.to, subject: `NestHelper Smart Labels order ${input.orderNumber} received`, html, text, replyTo });
}

export async function sendSmartLabelActivationEmail(input: {
  to: string;
  customerName?: string;
  orderNumber: string;
  activationCode: string;
  labelCount: number;
}) {
  const resend = getMailer();
  if (!resend || !input.to || !input.to.includes("@")) {
    console.warn("Skipping Smart Label activation email. Missing RESEND_API_KEY or customer email.");
    return { skipped: true };
  }

  const replyTo = getPublicReplyEmail();
  const greeting = input.customerName?.trim() ? `Hi ${input.customerName.trim()},` : "Hi,";
  const html = emailFrame(
    "Your Smart Labels activation code is ready.",
    "Activation ready",
    `<p style="margin:0 0 16px;">${escapeHtml(greeting)}</p>
     <p style="margin:0 0 16px;">Your NestHelper Smart Labels order ${escapeHtml(input.orderNumber)} is being prepared. This code activates up to ${escapeHtml(input.labelCount)} label claims in your account.</p>
     <div style="margin:20px 0;padding:18px;border-radius:14px;background:#fbf6ea;border:1px solid #eadfc8;text-align:center;">
       <div style="font-size:12px;text-transform:uppercase;letter-spacing:.14em;color:#b98a2f;font-weight:700;">Activation code</div>
       <div style="margin-top:8px;font-family:monospace;font-size:28px;font-weight:800;color:#075c58;letter-spacing:.08em;">${escapeHtml(input.activationCode)}</div>
     </div>
     <ol style="margin:0 0 18px 20px;padding:0;">
       <li style="margin-bottom:8px;">Open My Labels and sign in.</li>
       <li style="margin-bottom:8px;">Enter this activation code once.</li>
       <li style="margin-bottom:8px;">Scan your physical NestHelper labels as you use them. Scanning alone does not use an allowance; a label is counted when you successfully add it to your account.</li>
     </ol>
     <p style="margin:0 0 18px;">Keep this code private. Questions? Reply to this email or contact ${escapeHtml(replyTo)}.</p>
     <p style="margin:0;"><a href="${escapeHtml(getSiteUrl())}/my-labels" style="display:inline-block;background:#075c58;color:#fff;text-decoration:none;padding:12px 18px;border-radius:999px;font-weight:700;">Activate My Labels</a></p>`
  );

  const text = `Your Smart Labels activation code is ready.\n\n${greeting}\n\nOrder: ${input.orderNumber}\nLabel allowance: ${input.labelCount}\nActivation code: ${input.activationCode}\n\nOpen ${getSiteUrl()}/my-labels, sign in, and enter the code. Keep this code private. Questions? Reply to this email or contact ${replyTo}.`;

  return resend.emails.send({ from: getFrom(), to: input.to, subject: `Your NestHelper Smart Labels activation code — ${input.orderNumber}`, html, text, replyTo });
}

export async function sendSmartLabelShippingEmail(input: {
  to: string;
  customerName?: string;
  orderNumber: string;
  trackingNumber?: string;
}) {
  const resend = getMailer();
  if (!resend || !input.to || !input.to.includes("@")) {
    console.warn("Skipping Smart Label shipping email. Missing RESEND_API_KEY or customer email.");
    return { skipped: true };
  }

  const replyTo = getPublicReplyEmail();
  const greeting = input.customerName?.trim() ? `Hi ${input.customerName.trim()},` : "Hi,";
  const trackingText = input.trackingNumber?.trim() ? `Tracking number: ${input.trackingNumber.trim()}` : "Tracking information was not entered yet.";
  const html = emailFrame(
    "Your Smart Labels order has shipped.",
    "On the way",
    `<p style="margin:0 0 16px;">${escapeHtml(greeting)}</p>
     <p style="margin:0 0 16px;">Your NestHelper Smart Labels order ${escapeHtml(input.orderNumber)} has been marked shipped.</p>
     <p style="margin:0 0 18px;padding:14px;border-radius:12px;background:#fbf6ea;"><strong>${escapeHtml(trackingText)}</strong></p>
     <p style="margin:0 0 18px;">When your labels arrive, use the activation code we emailed you, then scan labels as you put them into use.</p>
     <p style="margin:0;">Questions? Reply to this email or contact ${escapeHtml(replyTo)}.</p>`
  );
  const text = `Your Smart Labels order has shipped.\n\n${greeting}\n\nOrder: ${input.orderNumber}\n${trackingText}\n\nWhen your labels arrive, use the activation code we emailed you. Questions? Reply to this email or contact ${replyTo}.`;

  return resend.emails.send({ from: getFrom(), to: input.to, subject: `NestHelper Smart Labels order ${input.orderNumber} shipped`, html, text, replyTo });
}
