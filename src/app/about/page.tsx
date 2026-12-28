import type { Metadata } from "next";
import { MarketingPageShell } from "@/components/marketing/page-shell";
import { BRAND } from "@/lib/brand";

export const metadata: Metadata = {
  title: "About",
  description: `Learn about ${BRAND.name}, its mission, and commitment to fast, honest online AI.`,
};

export default function AboutPage() {
  return (
    <MarketingPageShell
      eyebrow="ABOUT ORIVELO AI"
      title="A fast, minimal platform for thinking and research."
      lead="Orivelo AI brings two focused online modes — Assistant and Agent — together behind one calm, monochrome interface."
    >
      <div className="orv-prose">
        <section>
          <h2>Our Mission</h2>
          <p>
            Most AI tools pile on noisy dashboards, unstable runtimes, and unnecessary
            complexity. Orivelo AI stays focused on what matters: fast streaming answers,
            grounded web research, and sequential planning directly inside chat.
          </p>
        </section>

        <section>
          <h2>Brand Identity</h2>
          <p>
            <strong>{BRAND.tagline}</strong> We pair monochrome restraint with honest
            engineering — no fake execution, no hidden sandboxes, and clear boundaries
            around every capability.
          </p>
        </section>

        <section>
          <h2>Core Principles</h2>
          <ul>
            <li>
              <strong>Truth over theater:</strong> No IDE, shell, or fake execution.
              Every response accurately reflects what was analyzed or searched.
            </li>
            <li>
              <strong>Two focused modes:</strong> Assistant for fast chat, reasoning,
              and web search; Agent for sequential planning and structured task reports.
            </li>
            <li>
              <strong>One AI provider:</strong> Qwen 3.8 27B via Cloudflare Workers AI
              with strict free-tier quota safeguards.
            </li>
            <li>
              <strong>Multilingual by default:</strong> Natural English, Hindi,
              Hinglish, and Gujarati support.
            </li>
          </ul>
        </section>
      </div>
    </MarketingPageShell>
  );
}
