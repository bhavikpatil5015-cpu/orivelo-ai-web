import type { Metadata } from "next";
import { MarketingPageShell } from "@/components/marketing/page-shell";
import { ECOSYSTEM_MODULES } from "@/lib/site-content";

export const metadata: Metadata = {
  title: "Features",
  description:
    "Explore Orivelo AI's Assistant mode, Agent mode, web search, Qwen 3.8 27B inference, cloud sync, and security controls.",
};

export default function FeaturesPage() {
  return (
    <MarketingPageShell
      eyebrow="FEATURES & CAPABILITIES"
      title="Everything you need. Nothing you don’t."
      lead="A lightweight online AI platform built around Assistant and Agent modes with transparent capabilities."
    >
      <div className="orv-eco-grid" style={{ marginTop: 0 }}>
        {ECOSYSTEM_MODULES.map((mod) => (
          <article key={mod.id} className="orv-eco-card">
            <div className="orv-eco-top">
              <span className="orv-eco-cat">{mod.category}</span>
              <span className={`orv-status-badge is-${mod.status}`}>
                {mod.statusLabel}
              </span>
            </div>
            <h3>{mod.name}</h3>
            <p>{mod.summary}</p>
            <ul className="orv-eco-list">
              {mod.highlights.map((h) => (
                <li key={h}>{h}</li>
              ))}
            </ul>
          </article>
        ))}
      </div>
    </MarketingPageShell>
  );
}
