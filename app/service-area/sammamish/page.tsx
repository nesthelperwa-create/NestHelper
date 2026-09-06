import type { Metadata } from "next";
import { CheckCircle2, Home, MapPin, ShieldCheck, Shirt, Sparkles, Truck } from "lucide-react";
import { ButtonLink } from "@/components/ui/ButtonLink";
import { PageHero } from "@/components/PageHero";
import { siteConfig } from "@/lib/siteConfig";

export const metadata: Metadata = {
  title: "Home Organizing & Household Help in Sammamish, WA",
  description:
    "NestHelper serves Sammamish, WA families with Parent Reset visits, home organizing and focused area resets, whole-home cleaning, Laundry Rescue, errands, and move-related home support.",
  alternates: {
    canonical: `${siteConfig.url}/service-area/sammamish`,
  },
  openGraph: {
    title: "Home Organizing & Household Help in Sammamish, WA | NestHelper",
    description:
      "Parent Reset visits, home organizing, cleaning, Laundry Rescue, errands, and move-related household help for Sammamish families, with every request reviewed before payment.",
    url: `${siteConfig.url}/service-area/sammamish`,
    images: [siteConfig.assets.og],
  },
};

const services = [
  {
    title: "Parent Reset & home organizing",
    text: "Focused help for playrooms, family spaces, pantries, entries, laundry areas, and other parts of the home that need a practical reset.",
    icon: <Sparkles size={20} />,
  },
  {
    title: "Whole-home & focused cleaning",
    text: "Whole Home Cleaning and Specific Area(s) Reset requests are reviewed by scope, condition, timing, and the areas you want prioritized.",
    icon: <Home size={20} />,
  },
  {
    title: "Laundry Rescue & local errands",
    text: "Laundry pickup, wash, dry, fold, and return can be requested in Sammamish, along with approved local errands when route timing works.",
    icon: <Shirt size={20} />,
  },
  {
    title: "Move prep & home reset",
    text: "Sorting, open-first boxes, Smart Label setup, light unpacking, and after-move home reset support can be added when you are getting ready to move or settle in.",
    icon: <Truck size={20} />,
  },
];

const steps = [
  "Tell us the service, address, preferred timing, and the areas that need attention.",
  "NestHelper reviews the Sammamish location, scope, helper coverage, schedule, and pricing before payment.",
  "If the request is a fit, we send the confirmed plan and a secure checkout link before the visit.",
];

export default function SammamishServiceAreaPage() {
  return (
    <>
      <PageHero
        eyebrow="Sammamish service area"
        title="Household help for busy Sammamish families."
        text="NestHelper now serves Sammamish as part of our Eastside service area, with Parent Reset visits, home organizing, cleaning, Laundry Rescue, errands, and move-related home support reviewed before payment."
        ctaLabel="Request Help"
      />

      <section className="mx-auto max-w-7xl px-4 py-10 sm:px-6 lg:px-8 lg:py-14">
        <div className="grid gap-6 lg:grid-cols-[0.95fr_1.05fr] lg:items-start">
          <div className="rounded-[2rem] border border-nest-gold/18 bg-white p-6 shadow-soft sm:p-8">
            <div className="pill-label mb-4 w-fit">
              <MapPin size={15} /> Serving Sammamish, WA
            </div>
            <h2 className="text-3xl font-black tracking-tight text-nest-teal sm:text-4xl">
              Practical help without adding another complicated booking process.
            </h2>
            <p className="mt-4 text-base font-medium leading-7 text-nest-ink/72">
              NestHelper is built for families who need extra hands around the home but want the scope, timing, and price reviewed before anyone is charged. Sammamish requests follow the same process as our other Eastside service areas.
            </p>

            <div className="mt-6 rounded-[1.5rem] border border-nest-teal/10 bg-nest-cream p-5">
              <div className="flex items-start gap-3">
                <span className="inline-flex h-10 w-10 shrink-0 items-center justify-center rounded-2xl bg-white text-nest-teal shadow-sm">
                  <ShieldCheck size={19} />
                </span>
                <div>
                  <h3 className="font-black text-nest-teal">No payment when you submit a request</h3>
                  <p className="mt-2 text-sm font-semibold leading-6 text-nest-ink/68">
                    We confirm the address, service fit, scope, and availability first. A secure payment link is only sent after the request has been reviewed.
                  </p>
                </div>
              </div>
            </div>
          </div>

          <div className="grid gap-4 sm:grid-cols-2">
            {services.map((service) => (
              <div key={service.title} className="rounded-[1.75rem] border border-nest-gold/18 bg-white/88 p-5 shadow-sm">
                <span className="inline-flex h-11 w-11 items-center justify-center rounded-2xl bg-nest-mint text-nest-teal">
                  {service.icon}
                </span>
                <h3 className="mt-4 text-lg font-black text-nest-teal">{service.title}</h3>
                <p className="mt-2 text-sm font-semibold leading-6 text-nest-ink/68">{service.text}</p>
              </div>
            ))}
          </div>
        </div>

        <div className="mt-8 rounded-[2rem] border border-nest-gold/18 bg-nest-cream p-6 shadow-sm sm:p-8">
          <div className="mx-auto max-w-4xl text-center">
            <p className="pill-label mx-auto w-fit"><CheckCircle2 size={15} /> How it works</p>
            <h2 className="mt-4 text-2xl font-black tracking-tight text-nest-teal sm:text-3xl">A reviewed request first. Checkout second.</h2>
          </div>
          <div className="mt-6 grid gap-4 md:grid-cols-3">
            {steps.map((step, index) => (
              <div key={step} className="rounded-[1.5rem] border border-nest-gold/14 bg-white p-5">
                <div className="flex h-9 w-9 items-center justify-center rounded-full bg-nest-teal text-sm font-black text-white">{index + 1}</div>
                <p className="mt-4 text-sm font-semibold leading-6 text-nest-ink/70">{step}</p>
              </div>
            ))}
          </div>
        </div>

        <div className="mt-8 overflow-hidden rounded-[2.25rem] border border-nest-teal/10 bg-nest-teal p-6 text-white shadow-soft sm:p-8">
          <div className="grid gap-5 lg:grid-cols-[1fr_auto] lg:items-center">
            <div>
              <h2 className="text-2xl font-black tracking-tight sm:text-3xl">Need help at a Sammamish home?</h2>
              <p className="mt-3 max-w-3xl text-sm font-semibold leading-7 text-white/78">
                Send the address, preferred date, and the areas you want help with. We will review the request and confirm the next step before payment.
              </p>
            </div>
            <div className="flex flex-col gap-3 sm:flex-row lg:flex-col">
              <ButtonLink href="/request">Request Help</ButtonLink>
              <ButtonLink href="/services" variant="secondary">View Services</ButtonLink>
            </div>
          </div>
        </div>
      </section>
    </>
  );
}
