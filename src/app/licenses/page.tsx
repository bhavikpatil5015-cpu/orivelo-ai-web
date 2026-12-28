import type { Metadata } from "next";
import { MarketingPageShell } from "@/components/marketing/page-shell";
import { BRAND } from "@/lib/brand";
import { LAST_UPDATED } from "@/lib/site-content";

export const metadata: Metadata = {
  title: "Third-Party Services & Open-Source Licenses",
  description: `Third-party infrastructure and core open-source libraries used by ${BRAND.name}.`,
};

export default function LicensesPage() {
  return (
    <MarketingPageShell
      eyebrow="LEGAL · LICENSES & SUBPROCESSORS"
      title="Third-Party Services & Licenses"
      lead="Transparent list of infrastructure providers and core open-source libraries powering Orivelo AI."
      updatedAt={LAST_UPDATED}
      showCta={false}
    >
      <div className="orv-prose">
        <section>
          <h2>1. Infrastructure &amp; Service Providers</h2>
          <ul>
            <li>
              <strong>Cloudflare Workers:</strong> Web hosting, edge routing, and
              static asset delivery (including optional Browser Run when enabled).
            </li>
            <li>
              <strong>Supabase:</strong> Authentication, PostgreSQL database with
              Row-Level Security, and private attachment storage.
            </li>
            <li>
              <strong>Cloudflare Workers AI:</strong> Sole AI inference provider
              (<code>@cf/qwen/qwen3.8-27b</code>).
            </li>
            <li>
              <strong>Tavily (optional, server-configured):</strong> Read-only web
              search when <code>TAVILY_API_KEY</code> is configured.
            </li>
          </ul>
        </section>

        <section>
          <h2>2. Key Open-Source Software</h2>
          <ul>
            <li>
              <strong>Next.js &amp; React</strong> — Application framework and UI
              rendering (MIT License).
            </li>
            <li>
              <strong>Zod, Lucide Icons, Framer Motion, Tailwind CSS</strong> —
              Validation, iconography, motion, and styling (MIT / ISC licenses).
            </li>
            <li>
              <strong>react-markdown &amp; remark-gfm</strong> — Safe Markdown
              rendering in chat (MIT License).
            </li>
          </ul>
        </section>

        <section>
          <h2>3. Attribution</h2>
          <p>
            Full transitive license texts remain in each package&apos;s upstream
            distribution.
          </p>
        </section>
      </div>
    </MarketingPageShell>
  );
}
