import type { Metadata } from "next";
import { MarketingPageShell } from "@/components/marketing/page-shell";
import { BRAND } from "@/lib/brand";
import { LAST_UPDATED } from "@/lib/site-content";

export const metadata: Metadata = {
  title: "Acceptable Use Policy",
  description: `Rules for safe, responsible use of ${BRAND.name}, Assistant and Agent modes, and web research.`,
};

export default function AcceptableUsePage() {
  return (
    <MarketingPageShell
      eyebrow="LEGAL · ACCEPTABLE USE"
      title="Acceptable Use Policy"
      lead="Standards that keep Orivelo AI safe, fast, and reliable for everyone."
      updatedAt={LAST_UPDATED}
      showCta={false}
    >
      <div className="orv-prose">
        <section>
          <h2>1. Prohibited Activities</h2>
          <ul>
            <li>
              Do not use {BRAND.name} to generate malware, facilitate attacks, or
              attempt unauthorized access to third-party systems.
            </li>
            <li>
              Do not bypass authentication, Row-Level Security (RLS), origin
              checks, or rate limits.
            </li>
            <li>
              Do not upload illegal content, stolen credentials, private keys, or
              regulated personal data without authorization.
            </li>
          </ul>
        </section>

        <section>
          <h2>2. Resource &amp; Quota Responsibility</h2>
          <p>
            Free-tier AI inference and web search quotas are shared responsibly
            and enforced server-side. Automated scraping or abuse of API endpoints
            is not permitted.
          </p>
        </section>

        <section>
          <h2>3. Enforcement</h2>
          <p>
            Requests violating payload limits or rate limits are automatically
            rejected. Repeated abuse may result in temporary throttling or account
            suspension.
          </p>
        </section>
      </div>
    </MarketingPageShell>
  );
}
