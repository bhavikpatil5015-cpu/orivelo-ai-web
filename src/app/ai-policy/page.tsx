import type { Metadata } from "next";
import { MarketingPageShell } from "@/components/marketing/page-shell";
import { BRAND } from "@/lib/brand";
import { LAST_UPDATED } from "@/lib/site-content";

export const metadata: Metadata = {
  title: "AI Usage & Limitations Policy",
  description: `How ${BRAND.name} uses Qwen 3.8 27B via Cloudflare Workers AI and limitations of generated responses.`,
};

export default function AiPolicyPage() {
  return (
    <MarketingPageShell
      eyebrow="LEGAL · AI POLICY"
      title="AI Usage & Limitations Policy"
      lead="Plain-language disclosures on how AI-generated responses and research summaries behave inside Orivelo AI."
      updatedAt={LAST_UPDATED}
      showCta={false}
    >
      <div className="orv-prose">
        <section>
          <h2>1. AI Provider</h2>
          <p>
            {BRAND.name} runs inference exclusively through{" "}
            <strong>Cloudflare Workers AI</strong> (<code>@cf/qwen/qwen3.8-27b</code>).
            We do not silently fall back to undisclosed paid providers.
          </p>
        </section>

        <section>
          <h2>2. Limitations &amp; Accuracy</h2>
          <ul>
            <li>
              AI-generated answers, plans, and research summaries can be
              incomplete, outdated, or factually wrong.
            </li>
            <li>
              Orivelo AI does not execute code, access private filesystems, or
              deploy software.
            </li>
            <li>
              {BRAND.name} does not provide legal, medical, or financial advice.
            </li>
          </ul>
        </section>

        <section>
          <h2>3. Human Oversight &amp; Untrusted Content</h2>
          <p>
            Untrusted external text (attachments and web search results) is framed
            as data to reduce prompt-injection risk, but no automated defense is
            infallible. Always verify critical facts and suggestions independently.
          </p>
        </section>

        <section>
          <h2>4. Free Allocation</h2>
          <p>
            Inference stops when the free daily allocation is unavailable. No paid
            provider is selected.
          </p>
        </section>
      </div>
    </MarketingPageShell>
  );
}
