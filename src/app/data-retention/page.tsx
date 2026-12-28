import type { Metadata } from "next";
import { MarketingPageShell } from "@/components/marketing/page-shell";
import { BRAND } from "@/lib/brand";
import { LAST_UPDATED } from "@/lib/site-content";

export const metadata: Metadata = {
  title: "Data Retention & Deletion Policy",
  description: `How long ${BRAND.name} retains cloud records and how to export or delete your data.`,
};

export default function DataRetentionPage() {
  return (
    <MarketingPageShell
      eyebrow="LEGAL · DATA RETENTION"
      title="Data Retention & Deletion Policy"
      lead="Exact retention behavior across cloud storage and local browser snapshots."
      updatedAt={LAST_UPDATED}
      showCta={false}
    >
      <div className="orv-prose">
        <section>
          <h2>1. Cloud Account &amp; Workspace Data</h2>
          <p>
            Conversations, preferences, uploaded private UTF-8 attachments (up to
            64 KiB each), and agent run records stored in Supabase remain until
            you delete individual items or delete your account in{" "}
            <strong>Settings → Data &amp; Privacy</strong>. Account deletion
            requires typing <code>DELETE</code> to prevent accidental loss.
          </p>
        </section>

        <section>
          <h2>2. Local Offline Snapshots</h2>
          <p>
            Unsynced edits are cached temporarily in <code>localStorage</code>{" "}
            until saved to Supabase, and can be cleared anytime from{" "}
            <strong>Settings → Data Controls</strong>.
          </p>
        </section>

        <section>
          <h2>3. Export &amp; Portability</h2>
          <p>
            You can export cloud conversations and attachment text as JSON from{" "}
            <strong>Settings → Data &amp; Privacy → Export JSON</strong>.
          </p>
        </section>

        <section>
          <h2>4. Usage Quota Records</h2>
          <p>
            Clearing conversations or agent reports never resets server-side AI
            provider usage quotas.
          </p>
        </section>
      </div>
    </MarketingPageShell>
  );
}
