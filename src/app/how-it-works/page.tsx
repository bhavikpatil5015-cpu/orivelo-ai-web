import type { Metadata } from "next";
import { MarketingPageShell } from "@/components/marketing/page-shell";

export const metadata: Metadata = {
  title: "How It Works",
  description:
    "See how Orivelo AI routes requests between Assistant and Agent modes with Qwen 3.8 27B and optional web research.",
};

const PIPELINE = [
  {
    step: "01",
    title: "Understand Intent & Language",
    body: "Requests are analyzed deterministically across English, Hindi, Hinglish, and Gujarati with zero extra inference overhead.",
  },
  {
    step: "02",
    title: "Apply Live Context",
    body: "Each turn includes current date, time, weekday, timezone, optional conversation history, and private TXT/MD/CSV attachments.",
  },
  {
    step: "03",
    title: "Research When Needed",
    body: "When Tavily web search is configured, research queries fetch and deduplicate public sources for cited Markdown excerpts.",
  },
  {
    step: "04",
    title: "Process in Assistant or Agent Mode",
    body: "Assistant answers directly with live streaming. Agent performs sequential analysis, planning, task processing, and verification directly in chat — with no code execution.",
  },
];

export default function HowItWorksPage() {
  return (
    <MarketingPageShell
      eyebrow="HOW IT WORKS"
      title="Complexity stays inside. Clarity stays with you."
      lead="A fast, minimal online pipeline built for clarity, reliability, and mobile performance."
    >
      <div className="orv-card-grid-2">
        {PIPELINE.map((item) => (
          <article key={item.step} className="orv-info-card">
            <span className="orv-eco-cat">Step {item.step}</span>
            <h3>{item.title}</h3>
            <p>{item.body}</p>
          </article>
        ))}
      </div>
    </MarketingPageShell>
  );
}
