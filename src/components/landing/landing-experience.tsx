"use client";

import Link from "next/link";
import { useRef, useState } from "react";
import {
  AnimatePresence,
  MotionConfig,
  motion,
  useScroll,
  useTransform,
} from "framer-motion";
import { ArrowUpRight, Plus } from "lucide-react";
import { LandingHeader } from "@/components/landing-header";
import { RibbonHero } from "@/components/landing/ribbon-hero";
import { MagneticButton } from "@/components/landing/magnetic-button";
import { ProductShowcase } from "@/components/landing/product-showcase";
import { ArchitectureSection } from "@/components/landing/architecture-section";
import { SiteFooter } from "@/components/marketing/site-footer";
import { ECOSYSTEM_MODULES, FAQ_ITEMS } from "@/lib/site-content";
import { BRAND } from "@/lib/brand";

const PRINCIPLES = [
  {
    index: "01",
    title: "Truth over theater.",
    body: "Work with actual conversations, research and project files. Review AI-generated changes before accepting them.",
  },
  {
    index: "02",
    title: "Focus on the work.",
    body: "Precision typography, focused conversations and a dedicated coding surface keep your work front and center.",
  },
  {
    index: "03",
    title: "Connected by design.",
    body: "Move between Assistant, Agent and Code Editor with streaming responses and private cloud sync.",
  },
];

const LANDING_MODULES = ECOSYSTEM_MODULES.filter((mod) => mod.id !== "route").map((mod) => mod.id === "agent" ? {
  ...mod,
  summary: "Plan, research and verify complex tasks with sequential progress directly in chat.",
  highlights: ["Step-by-step planning", "Research and verification", "Clear limitations"],
} : mod);

const FAQS = [
  { q: "What can I do with Orivelo?", a: "Use Assistant for conversation and writing, Agent for research and structured tasks, or the AI Code Editor for project-aware coding and file changes." },
  { q: "Can Orivelo edit a project?", a: "The dedicated Code Editor supports project files, CodeGraph context, multi-file proposals, diff review and checkpoints. A terminal or live code runtime is not included." },
  { q: "Can I use my own language?", a: "Ask in the language you prefer. Responses are generated in context, including mixed-language conversations." },
  ...FAQ_ITEMS.filter((item) => item.q.startsWith("How does web search") || item.q.startsWith("Where is my data")),
];

export function LandingExperience() {
  const ctaRef = useRef<HTMLElement>(null);
  const [openFaq, setOpenFaq] = useState<number | null>(0);

  const { scrollYProgress: ctaProgress } = useScroll({
    target: ctaRef,
    offset: ["start end", "center center"],
  });
  const ctaScale = useTransform(ctaProgress, [0, 1], [0.92, 1]);
  const ctaLineX = useTransform(ctaProgress, [0, 1], ["-12%", "0%"]);

  return (
    <MotionConfig reducedMotion="user">
      <div className="orv-page">
        <LandingHeader />

        <main id="main-content">
          <RibbonHero />

          {/* ─── EDITORIAL STATEMENT ─── */}
          <section className="orv-statement" aria-label="Philosophy">
            <div className="orv-container">
              <motion.p
                className="orv-statement-text"
                initial={{ opacity: 0.16, y: 26 }}
                whileInView={{ opacity: 1, y: 0 }}
                viewport={{ once: true, amount: 0.45 }}
                transition={{ duration: 0.85, ease: [0.22, 1, 0.36, 1] }}
              >
                Designed for people who build seriously — not a maze of AI tabs,
                but a single disciplined instrument where reasoning and code share
                the same surface.
              </motion.p>
            </div>
          </section>

          {/* ─── PRODUCT SHOWCASE ─── */}
          <ProductShowcase />

          {/* ─── CONNECTED ECOSYSTEM ─── */}
          <section
            className="orv-ecosystem"
            id="ecosystem"
            aria-labelledby="ecosystem-heading"
          >
            <div className="orv-container">
              <div className="orv-section-intro">
                <span className="orv-eyebrow">CONNECTED ECOSYSTEM</span>
                <h2 id="ecosystem-heading">
                  A connected workspace.
                  <br />
                  Built around your work.
                </h2>
              </div>

              <div className="orv-eco-grid">
                {LANDING_MODULES.map((mod, i) => (
                  <motion.article
                    key={mod.id}
                    className="orv-eco-card"
                    initial={{ opacity: 0, y: 20 }}
                    whileInView={{ opacity: 1, y: 0 }}
                    viewport={{ once: true, amount: 0.25 }}
                    transition={{
                      duration: 0.5,
                      delay: Math.min(i * 0.04, 0.24),
                      ease: [0.22, 1, 0.36, 1],
                    }}
                  >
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
                  </motion.article>
                ))}
              </div>
            </div>
          </section>

          {/* ─── SEAMLESS BLACK → WHITE ARCHITECTURE ─── */}
          <ArchitectureSection />

          {/* ─── ABOUT & PRINCIPLES (WHITE → BLACK) ─── */}
          <section
            className="orv-principles"
            id="principles"
            aria-labelledby="principles-heading"
          >
            <div className="orv-container">
              <div className="orv-section-intro">
                <span className="orv-eyebrow">ABOUT ORIVELO</span>
                <h2 id="principles-heading">
                  Built with precision.
                  <br />
                  Honest about its limits.
                </h2>
              </div>

              <div className="orv-principles-list">
                {PRINCIPLES.map((item, i) => (
                  <motion.article
                    key={item.index}
                    className="orv-principle-row"
                    initial={{ opacity: 0, y: 24 }}
                    whileInView={{ opacity: 1, y: 0 }}
                    viewport={{ once: true, amount: 0.35 }}
                    transition={{
                      duration: 0.6,
                      delay: i * 0.08,
                      ease: [0.22, 1, 0.36, 1],
                    }}
                  >
                    <span className="orv-index">{item.index}</span>
                    <h3>{item.title}</h3>
                    <p>{item.body}</p>
                  </motion.article>
                ))}
              </div>
            </div>
          </section>

          {/* ─── QUESTIONS & LIMITS ─── */}
          <section className="orv-faq" id="faq" aria-labelledby="faq-heading">
            <div className="orv-container orv-faq-layout">
              <div>
                <span className="orv-eyebrow">QUESTIONS &amp; LIMITS</span>
                <h2 id="faq-heading">Clear answers before you sign in.</h2>
              </div>

              <div className="orv-faq-items">
                {FAQS.map((item, i) => {
                  const isOpen = openFaq === i;
                  return (
                    <div
                      key={item.q}
                      className={`orv-faq-item ${isOpen ? "is-open" : ""}`}
                    >
                      <button
                        type="button"
                        className="orv-faq-trigger"
                        aria-expanded={isOpen}
                        onClick={() => setOpenFaq(isOpen ? null : i)}
                      >
                        <span>{item.q}</span>
                        <motion.span
                          className="orv-faq-icon"
                          animate={{ rotate: isOpen ? 45 : 0 }}
                          transition={{ duration: 0.24, ease: [0.22, 1, 0.36, 1] }}
                          aria-hidden="true"
                        >
                          <Plus size={18} strokeWidth={1.6} />
                        </motion.span>
                      </button>
                      <AnimatePresence initial={false}>
                        {isOpen && (
                          <motion.div
                            className="orv-faq-panel"
                            initial={{ height: 0, opacity: 0 }}
                            animate={{ height: "auto", opacity: 1 }}
                            exit={{ height: 0, opacity: 0 }}
                            transition={{ duration: 0.28, ease: [0.22, 1, 0.36, 1] }}
                          >
                            <p>{item.a}</p>
                          </motion.div>
                        )}
                      </AnimatePresence>
                    </div>
                  );
                })}
              </div>
            </div>
          </section>

          {/* ─── LEGAL SUMMARY ─── */}
          <section className="orv-legal" id="legal" aria-label="Privacy and terms">
            <div className="orv-container orv-legal-grid">
              <div>
                <h3>Privacy</h3>
                <p>
                  Conversations, preferences, and attachments are scoped by per-user
                  row-level security. Export data or delete your account anytime inside Settings.{" "}
                  <Link href="/privacy">Privacy Policy</Link> ·{" "}
                  <Link href="/cookies">Cookie Policy</Link>.
                </p>
              </div>
              <div>
                <h3>Terms &amp; Security</h3>
                <p>
                  {BRAND.name} uses server-side usage safeguards and row-level-secured persistence.
                  Review AI output independently and never upload secrets.{" "}
                  <Link href="/terms">Terms of Service</Link> ·{" "}
                  <Link href="/security">Security</Link>.
                </p>
              </div>
            </div>
          </section>

          {/* ─── FINAL CINEMATIC CTA ─── */}
          <section ref={ctaRef} className="orv-cta" aria-labelledby="cta-heading">
            <div className="orv-cta-ambient" aria-hidden="true" />
            <motion.div
              className="orv-container orv-cta-inner"
              style={{ scale: ctaScale }}
            >
              <motion.div
                className="orv-cta-rule"
                style={{ x: ctaLineX }}
                aria-hidden="true"
              />
              <span className="orv-eyebrow">BEGIN</span>
              <h2 id="cta-heading">
                The next way to think.
                <br />
                <span>The next way to build.</span>
              </h2>
              <div className="orv-cta-actions">
                <MagneticButton>
                  <Link
                    href="/auth?mode=register"
                    className="orv-btn orv-btn-primary orv-btn-lg"
                  >
                    <span>Experience Orivelo</span>
                    <ArrowUpRight size={16} strokeWidth={2} aria-hidden="true" />
                  </Link>
                </MagneticButton>
                <Link href="/auth" className="orv-btn-link">
                  Sign in to existing workspace
                </Link>
              </div>
            </motion.div>
          </section>
        </main>

        {/* ─── FULL FOOTER ─── */}
        <SiteFooter />
      </div>
    </MotionConfig>
  );
}
