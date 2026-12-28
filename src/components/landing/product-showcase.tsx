"use client";

import { useEffect, useState } from "react";
import { motion } from "framer-motion";
import {
  Check,
  ChevronRight,
  Circle,
  Layers,
  Pause,
  Play,
  RotateCcw,
  Search,
  Sparkles,
} from "lucide-react";

const STREAM_REPLY =
  "Assistant mode responds directly with live streaming Markdown, dynamic date and timezone context, and optional web search citations — running on Cloudflare Workers AI with Qwen 3.8 27B.";

const AGENT_STEPS = [
  {
    id: "analyze",
    index: "01",
    label: "Analyze",
    title: "Clarify objective, scope, and constraints",
    detail: "Identifies requirements, assumptions, and target language before processing.",
    badge: "Scoped",
    output: [
      "mode: Agent (text-only)",
      "goal: Research & structure launch strategy",
      "constraints: verified sources, honest limits",
    ],
  },
  {
    id: "plan",
    index: "02",
    label: "Plan",
    title: "Decompose request into ordered subtasks",
    detail: "Builds a clear sequential plan with verifiable criteria.",
    badge: "3 subtasks",
    output: [
      "1. Gather current market & doc context",
      "2. Synthesize positioning & milestones",
      "3. Review gaps, risks, and open questions",
    ],
  },
  {
    id: "process",
    index: "03",
    label: "Process",
    title: "Work through each step directly in chat",
    detail: "Produces thorough reasoning, structured drafts, and cited synthesis without any sandbox or runtime overhead.",
    badge: "Streaming",
    output: [
      "✓ Drafted executive summary",
      "✓ Structured milestone checklist",
      "✓ Flagged assumptions requiring review",
    ],
  },
  {
    id: "verify",
    index: "04",
    label: "Verify",
    title: "Check completeness and deliver report",
    detail: "Validates against requirements and returns Summary, Deliverables, Verification, and Limitations.",
    badge: "Report ready",
    output: [
      "✓ All requirements addressed",
      "✓ No unsupported execution claims",
      "✓ Final Markdown report delivered in chat",
    ],
  },
];

function AssistantDemo() {
  const [contextOn, setContextOn] = useState(true);
  const [showCitations, setShowCitations] = useState(true);
  const [streamLen, setStreamLen] = useState(STREAM_REPLY.length);
  const [streaming, setStreaming] = useState(false);

  const replayStream = () => {
    setStreamLen(0);
    setStreaming(true);
  };

  useEffect(() => {
    if (!streaming) return;
    const reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    if (reduced) {
      const id = requestAnimationFrame(() => {
        setStreamLen(STREAM_REPLY.length);
        setStreaming(false);
      });
      return () => cancelAnimationFrame(id);
    }
    const timer = window.setInterval(() => {
      setStreamLen((prev) => {
        const next = prev + 6;
        if (next >= STREAM_REPLY.length) {
          window.clearInterval(timer);
          setStreaming(false);
          return STREAM_REPLY.length;
        }
        return next;
      });
    }, 22);
    return () => window.clearInterval(timer);
  }, [streaming]);

  return (
    <div className="orv-showcase-row">
      <motion.div
        className="orv-showcase-copy"
        initial={{ opacity: 0, x: -24 }}
        whileInView={{ opacity: 1, x: 0 }}
        viewport={{ once: true, amount: 0.25 }}
        transition={{ duration: 0.65, ease: [0.22, 1, 0.36, 1] }}
      >
        <div className="orv-chapter-meta">
          <span className="orv-index">01</span>
          <span>ASSISTANT</span>
          <span className="orv-sim-tag">Simulated demonstration</span>
        </div>
        <h3>Reason clearly. Stream without noise.</h3>
        <p>
          A fast, uncluttered online chat workspace for reasoning, writing, research synthesis,
          and everyday questions powered by Qwen 3.8 27B.
        </p>
        <ul className="orv-detail-list">
          <li>Live token streaming with instant cancellation</li>
          <li>Optional context scoping across thread history &amp; attachments</li>
          <li>Grounded web search citations when configured</li>
        </ul>
      </motion.div>

      <motion.div
        className="orv-showcase-stage"
        initial={{ opacity: 0, y: 28, scale: 0.97 }}
        whileInView={{ opacity: 1, y: 0, scale: 1 }}
        viewport={{ once: true, amount: 0.2 }}
        transition={{ duration: 0.72, ease: [0.22, 1, 0.36, 1] }}
      >
        <div className="orv-window">
          <div className="orv-window-bar">
            <span className="orv-window-path">orivelo / assistant</span>
            <div className="orv-window-controls">
              <button
                type="button"
                className={`orv-chip ${contextOn ? "is-active" : ""}`}
                onClick={() => setContextOn((v) => !v)}
              >
                <Layers size={11} aria-hidden="true" />
                Context {contextOn ? "on" : "off"}
              </button>
              <button
                type="button"
                className="orv-chip"
                onClick={replayStream}
                aria-label="Replay streaming demonstration"
              >
                <RotateCcw size={11} aria-hidden="true" />
                Replay
              </button>
            </div>
          </div>

          <div className="orv-chat-body">
            <div className="orv-msg-user">
              How does Assistant mode handle streaming and web search?
            </div>

            <div className="orv-msg-ai">
              <div className="orv-msg-head">
                <Sparkles size={13} aria-hidden="true" />
                <strong>Orivelo</strong>
                <span className="orv-muted-mono">Qwen 3.8 27B</span>
              </div>
              <p className="orv-stream-text">
                {STREAM_REPLY.slice(0, streamLen)}
                {streaming && <span className="orv-caret" aria-hidden="true" />}
              </p>

              <div className="orv-cite-row">
                <button
                  type="button"
                  className="orv-text-toggle"
                  onClick={() => setShowCitations((v) => !v)}
                >
                  <Search size={11} aria-hidden="true" />
                  {showCitations ? "Hide research notes" : "Show research notes"}
                </button>
                {showCitations && (
                  <div className="orv-cite-list">
                    <span>[1] Cloudflare Workers AI · Qwen 3.8 27B</span>
                    <span>[2] Tavily read-only web search · Server-configured</span>
                  </div>
                )}
              </div>
            </div>
          </div>
        </div>
      </motion.div>
    </div>
  );
}

function AgentDemo() {
  const [stepIdx, setStepIdx] = useState(0);
  const [playing, setPlaying] = useState(false);

  useEffect(() => {
    if (!playing) return;
    const reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    if (reduced) {
      const id = requestAnimationFrame(() => setPlaying(false));
      return () => cancelAnimationFrame(id);
    }
    const timer = window.setInterval(() => {
      setStepIdx((prev) => (prev + 1) % AGENT_STEPS.length);
    }, 2400);
    return () => window.clearInterval(timer);
  }, [playing]);

  const active = AGENT_STEPS[stepIdx];

  return (
    <div className="orv-showcase-row is-reversed">
      <motion.div
        className="orv-showcase-copy"
        initial={{ opacity: 0, x: 24 }}
        whileInView={{ opacity: 1, x: 0 }}
        viewport={{ once: true, amount: 0.25 }}
        transition={{ duration: 0.65, ease: [0.22, 1, 0.36, 1] }}
      >
        <div className="orv-chapter-meta">
          <span className="orv-index">02</span>
          <span>AGENT</span>
          <span className="orv-sim-tag">Simulated demonstration</span>
        </div>
        <h3>Sequential planning, directly in chat.</h3>
        <p>
          Break complex research and planning requests into ordered steps, process each part
          carefully, verify completeness, and receive a clear report — with no code execution or
          external runtime clutter.
        </p>
        <ul className="orv-detail-list">
          <li>Ordered analysis, planning, processing, and verification</li>
          <li>Honest reporting of assumptions and limitations</li>
          <li>All results stay inside your conversation history</li>
        </ul>
      </motion.div>

      <motion.div
        className="orv-showcase-stage"
        initial={{ opacity: 0, y: 32, scale: 0.965 }}
        whileInView={{ opacity: 1, y: 0, scale: 1 }}
        viewport={{ once: true, amount: 0.2 }}
        transition={{ duration: 0.72, ease: [0.22, 1, 0.36, 1] }}
      >
        <div className="orv-window">
          <div className="orv-window-bar">
            <span className="orv-window-path">orivelo / agent / workflow</span>
            <button
              type="button"
              className="orv-chip"
              onClick={() => setPlaying((v) => !v)}
              aria-label={playing ? "Pause workflow demonstration" : "Play workflow demonstration"}
            >
              {playing ? <Pause size={11} aria-hidden="true" /> : <Play size={11} aria-hidden="true" />}
              {playing ? "Pause" : "Auto-step"}
            </button>
          </div>

          <div className="orv-agent-grid">
            <div className="orv-agent-steps" role="tablist" aria-label="Agent workflow stages">
              {AGENT_STEPS.map((step, i) => {
                const done = i < stepIdx;
                const current = i === stepIdx;
                return (
                  <button
                    key={step.id}
                    type="button"
                    role="tab"
                    aria-selected={current}
                    className={`orv-agent-step ${current ? "is-active" : ""} ${done ? "is-done" : ""}`}
                    onClick={() => {
                      setPlaying(false);
                      setStepIdx(i);
                    }}
                  >
                    <span className="orv-step-icon" aria-hidden="true">
                      {done ? (
                        <Check size={12} />
                      ) : current ? (
                        <ChevronRight size={13} />
                      ) : (
                        <Circle size={8} />
                      )}
                    </span>
                    <span className="orv-step-num">{step.index}</span>
                    <span className="orv-step-name">{step.label}</span>
                  </button>
                );
              })}
            </div>

            <div className="orv-agent-detail" role="tabpanel">
              <div className="orv-agent-detail-head">
                <span className="orv-badge-mono">{active.badge}</span>
                <span className="orv-muted-mono">Stage {active.index} / 04</span>
              </div>
              <h4>{active.title}</h4>
              <p>{active.detail}</p>
              <pre className="orv-agent-log">
                <code>{active.output.join("\n")}</code>
              </pre>
            </div>
          </div>
        </div>
      </motion.div>
    </div>
  );
}

export function ProductShowcase() {
  return (
    <section className="orv-products" id="products" aria-labelledby="products-heading">
      <div className="orv-container">
        <div className="orv-section-intro">
          <span className="orv-eyebrow">PRODUCT SUITE</span>
          <h2 id="products-heading">
            Two modes.
            <br />
            One focused surface.
          </h2>
          <p>
            No cluttered toolbars, no heavy runtimes. Switch effortlessly between fast conversation
            and sequential planning inside one clean workspace.
          </p>
        </div>

        <div className="orv-showcase-stack">
          <AssistantDemo />
          <AgentDemo />
        </div>
      </div>
    </section>
  );
}
