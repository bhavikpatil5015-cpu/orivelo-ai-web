import type { Metadata } from "next";
import { MarketingPageShell } from "@/components/marketing/page-shell";
import { BRAND } from "@/lib/brand";
import { LAST_UPDATED } from "@/lib/site-content";

export const metadata: Metadata = {
  title: "Security & Data Protection",
  description: `Technical security controls implemented in ${BRAND.name} — RLS, quota guards, secret redaction, and safe Markdown rendering.`,
};

export default function SecurityPage() {
  return (
    <MarketingPageShell
      eyebrow="SECURITY & DATA PROTECTION"
      title="Engineered with explicit boundaries."
      lead="An honest overview of the technical safeguards implemented in this codebase — with no fabricated compliance certifications."
      updatedAt={LAST_UPDATED}
      showCta={false}
    >
      <div className="orv-prose">
        <section>
          <h2>1. Authentication &amp; Row-Level Security</h2>
          <p>
            Every user record, conversation, and uploaded file in Supabase is
            protected by PostgreSQL Row-Level Security (RLS) scoped to the
            authenticated <code>auth.uid()</code>. Privileged server coordination
            RPCs are restricted to <code>service_role</code> only and revoked from{" "}
            <code>public</code>, <code>anon</code>, and <code>authenticated</code>{" "}
            roles.
          </p>
        </section>

        <section>
          <h2>2. Server-Only Secrets &amp; Redaction</h2>
          <ul>
            <li>
              <code>SUPABASE_SECRET_KEY</code> and <code>TAVILY_API_KEY</code> remain
              strictly server-side and are never exposed to browser bundles or API
              responses.
            </li>
            <li>
              Inference uses the server-side Cloudflare AI binding without attaching
              raw account identifiers.
            </li>
            <li>
              Error logs pass through regex redaction to mask common bearer tokens
              and API key patterns.
            </li>
          </ul>
        </section>

        <section>
          <h2>3. Minimal Attack Surface</h2>
          <p>
            Orivelo AI runs no code execution engine, shell, terminal, IDE, or
            remote container sandbox. Attachments, conversation history, and web
            search excerpts are treated strictly as untrusted data.
          </p>
        </section>

        <section>
          <h2>4. Responsible Disclosure &amp; Certifications</h2>
          <p>
            Report security vulnerabilities privately to the repository maintainers
            via GitHub Security Advisories.
          </p>
          <p>
            Orivelo AI does <strong>not</strong> hold SOC 2, ISO 27001, HIPAA, or
            other formal third-party compliance certifications.
          </p>
        </section>
      </div>
    </MarketingPageShell>
  );
}
