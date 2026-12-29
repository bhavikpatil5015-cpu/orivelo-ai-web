"use client";

import { useRef, useState } from "react";
import { motion, useScroll, useTransform } from "framer-motion";

const STAGES = [
  {
    index: "01",
    name: "User Intent",
    summary: "Understand requests in English, Hindi, Hinglish, and Gujarati.",
    detail: "Deterministic routing keeps simple questions fast and activates planning or research only when needed.",
  },
  {
    index: "02",
    name: "Mode Routing",
    summary: "Choose Assistant, Agent, or a dedicated coding workspace with server-side usage safeguards.",
    detail: "Account-wide daily neuron limits and per-user quotas are enforced server-side before inference begins.",
  },
  {
    index: "03",
    name: "Context & Research",
    summary: "Include relevant conversation history, attachments, or web search results.",
    detail: "Read-only web search and approved-domain page inspection ground responses when configured.",
  },
  {
    index: "04",
    name: "Sequential Processing",
    summary: "Agent mode analyzes, plans, works through subtasks, and checks completeness.",
    detail: "Work through tasks in chat or review proposed project changes in the Code Editor. No terminal or live runtime is included.",
  },
  {
    index: "05",
    name: "Verified Streaming Output",
    summary: "Stream concise Markdown responses with clear limitations.",
    detail: "Outputs are checked to avoid unsupported execution claims and saved securely with per-user RLS.",
  },
];

export function ArchitectureSection() {
  const sectionRef = useRef<HTMLElement>(null);
  const [activeIndex, setActiveIndex] = useState(0);

  const { scrollYProgress } = useScroll({
    target: sectionRef,
    offset: ["start 0.8", "end 0.45"],
  });

  const lineScale = useTransform(scrollYProgress, [0, 1], [0.08, 1]);

  return (
    <section
      ref={sectionRef}
      className="orv-arch-band"
      id="architecture"
      aria-labelledby="architecture-heading"
    >
      <div className="orv-container">
        <div className="orv-arch-header">
          <span className="orv-eyebrow is-dark">HOW IT WORKS</span>
          <h2 id="architecture-heading">
            Complexity stays inside.
            <br />
            Clarity stays with you.
          </h2>
          <p>
            Every prompt moves through a fast, transparent online pipeline connecting intent,
            context, research, and verified streaming output.
          </p>
        </div>

        <div className="orv-arch-layout">
          <div className="orv-arch-rail" aria-hidden="true">
            <motion.div className="orv-arch-rail-fill" style={{ scaleY: lineScale }} />
          </div>

          <ol className="orv-arch-list">
            {STAGES.map((stage, i) => {
              const isActive = i === activeIndex;
              return (
                <motion.li
                  key={stage.index}
                  className={`orv-arch-item ${isActive ? "is-active" : ""}`}
                  initial={{ opacity: 0, y: 22 }}
                  whileInView={{ opacity: 1, y: 0 }}
                  viewport={{ once: true, amount: 0.3 }}
                  transition={{
                    duration: 0.55,
                    delay: Math.min(i * 0.05, 0.25),
                    ease: [0.22, 1, 0.36, 1],
                  }}
                >
                  <button
                    type="button"
                    className="orv-arch-trigger"
                    onClick={() => setActiveIndex(i)}
                    onFocus={() => setActiveIndex(i)}
                    aria-expanded={isActive}
                  >
                    <span className="orv-arch-num">{stage.index}</span>
                    <div className="orv-arch-main">
                      <h3>{stage.name}</h3>
                      <p className="orv-arch-summary">{stage.summary}</p>
                      <p className="orv-arch-detail">{stage.detail}</p>
                    </div>
                    <span className="orv-arch-dot" aria-hidden="true" />
                  </button>
                </motion.li>
              );
            })}
          </ol>
        </div>
      </div>
    </section>
  );
}
