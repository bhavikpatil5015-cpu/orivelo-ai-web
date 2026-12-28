import type { Metadata } from "next";
import { MarketingPageShell } from "@/components/marketing/page-shell";
import { BRAND } from "@/lib/brand";
import { LAST_UPDATED } from "@/lib/site-content";

export const metadata: Metadata = {
  title: "Privacy Policy",
  description: `How ${BRAND.name} handles account data, AI inference requests, web search, and retention.`,
};

export default function PrivacyPage() {
  return (
    <MarketingPageShell
      eyebrow="LEGAL · PRIVACY"
      title="Privacy Policy"
      lead="Clear, accurate information about what data Orivelo AI stores, which third-party services process requests, and how you control your data."
      updatedAt={LAST_UPDATED}
      showCta={false}
    >
      <div className="orv-prose">
        <section>
          <h2>1. Information Stored</h2>
          <ul>
            <li>
              <strong>Account &amp; authentication data:</strong> Email address,
              user ID, and session tokens managed through Supabase Auth.
            </li>
            <li>
              <strong>Workspace data:</strong> Conversations, preferences, agent
              run reports, and uploaded private attachments stored in Supabase
              PostgreSQL/Storage scoped to your user ID via Row-Level Security (RLS).
            </li>
            <li>
              <strong>Operational telemetry:</strong> Aggregated route model
              success/latency counters (no raw prompts or personal identifiers are
              stored in route telemetry).
            </li>
          </ul>
        </section>

        <section>
          <h2>2. AI Inference &amp; Third-Party Services</h2>
          <ul>
            <li>
              <strong>Cloudflare Workers AI:</strong> Prompts and bounded
              conversation context are processed by Qwen 3.8 27B via the
              server-side AI binding.
            </li>
            <li>
              <strong>Tavily / Browser Run (when configured):</strong> Only explicit
              public research queries are sent for read-only web lookup. Queries
              containing sensitive credential patterns are blocked beforehand.
            </li>
            <li>
              <strong>Cloudflare Workers:</strong> Hosts the web application and
              API endpoints with private, non-cacheable headers on authenticated
              responses.
            </li>
          </ul>
        </section>

        <section>
          <h2>3. Retention, Export &amp; Deletion</h2>
          <p>
            Cloud workspace data persists until you delete individual
            conversations, clear agent reports, or delete your entire account
            inside Settings. See our Data Retention &amp; Deletion Policy for
            details.
          </p>
        </section>

        <section>
          <h2>4. What We Do Not Do</h2>
          <p>
            Orivelo AI does not sell personal data, run third-party advertising
            trackers, or silently route prompts to unauthorized AI providers.
          </p>
        </section>
      </div>
    </MarketingPageShell>
  );
}
