# Orivelo AI

**Live App:** https://orivelo-ai-web.forgeai08.workers.dev/

Fast, lightweight online AI platform powered by **Qwen 3.8 27B** on Cloudflare Workers AI with **Supabase** authentication and persistence.

## Modes

1. **Assistant** — Online AI chat, reasoning, writing, analysis, and web search with live streaming Markdown responses.
2. **Agent** — Sequential planning, research synthesis, multi-step task processing, and verified final reports delivered directly inside chat (no code execution).

## What Is Included

- Live SSE streaming chat interface (monochrome dual-mode UI)
- Conversation history, pinning, search, rename, delete, and cloud sync
- Private UTF-8 TXT, MD, and CSV attachments (max 64 KiB)
- Optional read-only web search (Tavily) and approved-domain browser research
- Supabase Auth (email/password and Google OAuth) with per-user Row-Level Security
- Account settings, profile, usage quota visibility, and data controls
- Admin console (`/admin`) for authorized administrators
- Cloudflare Workers deployment via OpenNext

## Commands

```bash
pnpm dev        # Local development server
pnpm typecheck  # TypeScript check
pnpm lint       # ESLint check
pnpm test       # Automated test suite
pnpm build      # Production Next.js build
pnpm deploy     # Build and deploy to Cloudflare Workers
```

## Environment Variables

Copy `.env.example` to `.env.local` for local development. Key variables:

- `APP_ORIGIN` — Public application origin
- `NEXT_PUBLIC_SUPABASE_URL` — Supabase project URL
- `NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY` — Supabase publishable key
- `SUPABASE_SECRET_KEY` — Server-only key for admin & usage metering
- `ORIVELO_ADMIN_IDS` — Comma-separated admin Supabase user UUIDs
- `ORIVELO_CF_AI_MAX_DAILY_NEURONS` — Daily Workers AI neuron ceiling (clamped <= 10,000)
- `ORIVELO_CF_AI_MAX_DAILY_REQUESTS` — Daily Workers AI request cap (clamped <= 500)
- `TAVILY_API_KEY` — Optional server-only key for web search
- `ORIVELO_BROWSER_FREE` — Set to `1` to enable approved-domain Browser Run
