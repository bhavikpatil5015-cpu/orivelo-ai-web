import type { Metadata } from "next";
import { MarketingPageShell } from "@/components/marketing/page-shell";
import { BRAND } from "@/lib/brand";
import { LAST_UPDATED } from "@/lib/site-content";

export const metadata: Metadata = {
  title: "Cookie Policy",
  description: `How ${BRAND.name} uses essential authentication cookies and minimal browser storage.`,
};

export default function CookiesPage() {
  return (
    <MarketingPageShell
      eyebrow="LEGAL · COOKIES"
      title="Cookie Policy"
      lead="Orivelo AI uses strictly functional storage required for sign-in sessions and offline resilience — zero ad trackers or cross-site marketing cookies."
      updatedAt={LAST_UPDATED}
      showCta={false}
    >
      <div className="orv-prose">
        <section>
          <h2>1. Essential Authentication Cookies</h2>
          <p>
            When you sign in through Supabase Auth, strictly necessary HTTP
            cookies maintain your authenticated session across page loads and API
            requests. Blocking these cookies will prevent sign-in from working.
          </p>
        </section>

        <section>
          <h2>2. Minimal Browser-Local Storage</h2>
          <p>
            To keep chat fast and offline-resilient, Orivelo uses{" "}
            <code>localStorage</code> and <code>sessionStorage</code> for:
          </p>
          <ul>
            <li>Active mode and conversation restoration metadata</li>
            <li>Temporary offline edit snapshots until cloud sync reconnects</li>
            <li>Deletion tombstones so deleted threads do not reappear on sync</li>
          </ul>
        </section>

        <section>
          <h2>3. No Advertising or Tracking Cookies</h2>
          <p>
            We do not embed third-party ad networks, behavioral profiling pixels,
            or cross-site tracking cookies.
          </p>
        </section>

        <section>
          <h2>4. Managing Storage</h2>
          <p>
            You can clear browser storage and cookies anytime via your browser
            settings or use Settings → Data Controls inside the app.
          </p>
        </section>
      </div>
    </MarketingPageShell>
  );
}
