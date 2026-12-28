/**
 * Orivelo AI — Centralized Product, Documentation, FAQ & Legal Metadata
 *
 * Strictly grounded in actual repository capabilities:
 * Assistant mode, Agent mode (text-only), Qwen Workers AI, web search, and Supabase sync.
 */

import { BRAND } from "./brand";

export type CapabilityStatus = "available" | "configured" | "upcoming";

export interface EcosystemModule {
  id: string;
  name: string;
  category: string;
  status: CapabilityStatus;
  statusLabel: string;
  summary: string;
  highlights: string[];
}

export const ECOSYSTEM_MODULES: EcosystemModule[] = [
  {
    id: "assistant",
    name: "Assistant",
    category: "Online AI Chat & Reasoning",
    status: "available",
    statusLabel: "Available",
    summary:
      "Fast, streaming conversational AI for reasoning, writing, analysis, research synthesis, and everyday assistance.",
    highlights: [
      "Live streaming Markdown responses",
      "Dynamic date, time, and timezone context",
      "Natural English, Hindi, Hinglish, and Gujarati support",
    ],
  },
  {
    id: "agent",
    name: "Agent",
    category: "Sequential Planning & Research",
    status: "available",
    statusLabel: "Available",
    summary:
      "Structured multi-step agent mode that plans, researches, processes tasks sequentially, verifies results, and delivers final reports directly in chat.",
    highlights: [
      "No code execution, terminal, or sandbox overhead",
      "Clear stage-by-stage progress inside the conversation",
      "Bounded text-only outputs with honest limitation reporting",
    ],
  },
  {
    id: "research",
    name: "Web Research",
    category: "Search & Source Citations",
    status: "configured",
    statusLabel: "Server-Configured",
    summary:
      "Read-only online web search via Tavily and optional approved-domain page inspection for grounded citations without exposing credentials.",
    highlights: [
      "Strict URL allowlist and read-only guardrails",
      "Explicit unavailable status when keys are unset",
      "Cited Markdown summaries and comparisons",
    ],
  },
  {
    id: "route",
    name: "Qwen Inference",
    category: "Cloudflare Workers AI",
    status: "available",
    statusLabel: "Available",
    summary:
      "Powered solely by Qwen 3.8 27B through Cloudflare Workers AI with free-tier quota enforcement and zero third-party model fallbacks.",
    highlights: [
      "Account-wide daily neuron ceiling enforced fail-closed",
      "Adaptive output budgets tailored to task complexity",
      "No external provider keys exposed to the browser",
    ],
  },
  {
    id: "sync",
    name: "Cloud Persistence",
    category: "Supabase Auth & Sync",
    status: "available",
    statusLabel: "Available",
    summary:
      "User accounts, conversation history, preferences, and private TXT/MD/CSV attachments protected by per-user Row-Level Security.",
    highlights: [
      "Email/password and Google OAuth sign-in",
      "Offline snapshot recovery and deletion tombstones",
      "Export and account deletion controls in Settings",
    ],
  },
  {
    id: "security",
    name: "Security & Controls",
    category: "Privacy & Guardrails",
    status: "available",
    statusLabel: "Available",
    summary:
      "Minimal attack surface with strict security headers, server-side quota checks, prompt-injection framing, and sanitized error handling.",
    highlights: [
      "Attachments and web sources treated as untrusted data",
      "Per-user request, upload, and search quotas",
      "Clear separation between chat cleanup and quota records",
    ],
  },
];

export const SITE_ROUTES = [
  { href: "/", label: "Home" },
  { href: "/about", label: "About" },
  { href: "/features", label: "Features" },
  { href: "/how-it-works", label: "How It Works" },
  { href: "/roadmap", label: "Roadmap" },
  { href: "/docs", label: "Documentation" },
  { href: "/faq", label: "FAQ" },
  { href: "/contact", label: "Contact" },
  { href: "/privacy", label: "Privacy Policy" },
  { href: "/terms", label: "Terms of Service" },
  { href: "/acceptable-use", label: "Acceptable Use" },
  { href: "/ai-policy", label: "AI Policy" },
  { href: "/data-retention", label: "Data Retention" },
  { href: "/cookies", label: "Cookie Policy" },
  { href: "/security", label: "Security" },
  { href: "/licenses", label: "Licenses" },
] as const;

export const FOOTER_COLUMNS = [
  {
    heading: "Product",
    links: [
      { href: "/features", label: "Features" },
      { href: "/how-it-works", label: "How It Works" },
      { href: "/roadmap", label: "Roadmap" },
      { href: "/workspace", label: "Launch Workspace" },
    ],
  },
  {
    heading: "Resources",
    links: [
      { href: "/docs", label: "Documentation" },
      { href: "/faq", label: "FAQ" },
      { href: "/about", label: "About Orivelo AI" },
      { href: "/contact", label: "Contact & Support" },
    ],
  },
  {
    heading: "Legal & Trust",
    links: [
      { href: "/privacy", label: "Privacy Policy" },
      { href: "/terms", label: "Terms of Service" },
      { href: "/acceptable-use", label: "Acceptable Use" },
      { href: "/ai-policy", label: "AI Usage Policy" },
      { href: "/data-retention", label: "Data Retention" },
      { href: "/cookies", label: "Cookie Policy" },
      { href: "/security", label: "Security & Data" },
      { href: "/licenses", label: "Open-Source Licenses" },
    ],
  },
] as const;

export const ROADMAP_PHASES = [
  {
    phase: "Core",
    status: "available" as CapabilityStatus,
    label: "Live",
    title: "Fast, Minimal Assistant & Agent Platform",
    items: [
      "Assistant mode with live streaming Markdown and reasoning",
      "Agent mode with sequential planning, research, and task reports in chat",
      "Qwen 3.8 27B inference via Cloudflare Workers AI with free-only safeguards",
      "Supabase Auth, RLS-isolated conversation history, and private file attachments",
    ],
  },
  {
    phase: "Research",
    status: "configured" as CapabilityStatus,
    label: "Configured",
    title: "Grounded Web Search & Citations",
    items: [
      "Read-only Tavily web search with rate limits and caching",
      "Optional approved-domain page inspection for documentation queries",
      "Citation deduplication and source authority scoring",
    ],
  },
  {
    phase: "Next",
    status: "upcoming" as CapabilityStatus,
    label: "Planned",
    title: "Quality, Speed & Reliability Improvements",
    items: [
      "Lower streaming latency and mobile responsiveness refinements",
      "Expanded research synthesis and multi-turn memory compaction",
      "Continued security hardening and accessibility polish",
    ],
  },
];

export const FAQ_ITEMS = [
  {
    q: "What modes does Orivelo AI offer?",
    a: "Orivelo AI has two focused online modes: Assistant for fast chat, reasoning, writing, and web search, and Agent for sequential planning, research synthesis, and structured task reports directly inside chat.",
  },
  {
    q: "Does Orivelo AI include an IDE, terminal, or code execution?",
    a: "No. Orivelo AI is intentionally minimal — there is no IDE, terminal, shell, sandbox, or code execution engine. All AI responses are delivered directly as text and Markdown inside chat.",
  },
  {
    q: "Which AI provider powers Orivelo AI?",
    a: "Qwen 3.8 27B via Cloudflare Workers AI is the sole AI inference provider, with strict free-tier quota safeguards and no fallback to paid providers or third-party AI vendors.",
  },
  {
    q: "Does Orivelo AI understand Hindi, Hinglish, and Gujarati?",
    a: "Yes. System context detects English, Hindi (Devanagari), Hinglish (Roman Hindi), and Gujarati and instructs the model to reply naturally and concisely in your language.",
  },
  {
    q: "How does web search work?",
    a: "When TAVILY_API_KEY is configured on the server, research queries run read-only web search and return cited Markdown excerpts. Queries containing credentials or sensitive terms are rejected before leaving the server.",
  },
  {
    q: "Where is my data stored and how can I delete it?",
    a: "Conversations, preferences, and private TXT/MD/CSV attachments are stored in Supabase scoped by per-user Row-Level Security (RLS). You can export data, clear conversations, or delete your account from Settings.",
  },
  {
    q: "Are there any compliance certifications like SOC 2 or ISO 27001?",
    a: "No. Orivelo AI does not claim SOC 2, ISO 27001, HIPAA, or similar third-party certifications. See our Security & Data Protection page for exact technical controls implemented in the codebase.",
  },
];

export const DOCS_SECTIONS = [
  {
    id: "quickstart",
    title: "Quickstart",
    body: "Sign in or create an account via /auth, then open /workspace. Use Assistant for direct questions, reasoning, and web search, or switch to Agent for sequential planning and structured task reports.",
    code: `# Local development (pnpm)\npnpm install\npnpm dev        # Next.js webpack dev server\npnpm typecheck  # TypeScript check\npnpm lint       # ESLint check\npnpm test       # Automated unit & integration tests\npnpm build      # Production webpack build`,
  },
  {
    id: "modes",
    title: "Assistant & Agent Modes",
    body: "Assistant handles everyday chat, writing, analysis, and quick research in one fast streaming turn. Agent runs structured planning and task processing (analysis, ordered steps, verification, and limitations) and returns everything directly inside chat with zero code execution.",
  },
  {
    id: "research",
    title: "Web Research",
    body: "Web search uses Tavily (when TAVILY_API_KEY is configured) and optional read-only Browser Run (when ORIVELO_BROWSER_FREE=1). Queries containing sensitive keywords, credentials, or non-allowlisted URLs are rejected before leaving the server.",
  },
  {
    id: "security-model",
    title: "Security & Data Controls",
    body: "All user data in Supabase is isolated via RLS. Attachments, history, and web excerpts are treated as untrusted data. Clearing conversations never resets AI provider usage quotas.",
  },
];

export const LAST_UPDATED = "December 28, 2026";
export const BRAND_PRODUCTION_URL = BRAND.productionUrl;
