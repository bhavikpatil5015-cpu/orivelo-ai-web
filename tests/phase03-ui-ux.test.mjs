import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { formatConversationTitle, formatWelcomeGreeting, initialState } from "../src/lib/workspace.ts";
import { DEFAULT_PREFERENCES } from "../src/lib/data-controls.ts";

test("formatConversationTitle strips markdown, collapses whitespace, and preserves word boundaries", () => {
  assert.equal(formatConversationTitle("   \n\n  "), "New conversation");
  assert.equal(formatConversationTitle("## Hello **world**"), "Hello world");
  assert.equal(
    formatConversationTitle("Explain quantum computing simply\nwith examples"),
    "Explain quantum computing simply with examples",
  );
  const long = "Build a complete multi-language onboarding guide for new developers joining the team";
  const titled = formatConversationTitle(long, 56);
  assert.ok(titled.endsWith("…"));
  assert.ok(titled.length <= 57);
  // Multilingual titles remain intact
  assert.equal(formatConversationTitle("नमस्ते दुनिया कैसे हैं"), "नमस्ते दुनिया कैसे हैं");
});

test("DEFAULT_PREFERENCES.theme matches initialState.theme (dark)", () => {
  assert.equal(DEFAULT_PREFERENCES.theme, initialState.theme);
  assert.equal(DEFAULT_PREFERENCES.theme, "dark");
});

test("no native window.prompt, window.confirm, or window.alert dialogs remain in src/", () => {
  const files = [
    "src/components/workspace/account.tsx",
    "src/components/workspace/projects.tsx",
    "src/components/workspace/use-conversations.ts",
    "src/components/workspace/messages.tsx",
    "src/components/workspace/sidebar.tsx",
  ];
  for (const file of files) {
    const src = fs.readFileSync(file, "utf8");
    assert.doesNotMatch(src, /window\.(prompt|confirm|alert)\s*\(/, file);
  }
});

test("composer wires Assistant/Agent mode switcher, IME fallback, RTL, and attachment validation", () => {
  const src = fs.readFileSync("src/components/workspace/composer.tsx", "utf8");
  assert.match(src, /onModeChange\("assistant"\)/);
  assert.match(src, /onModeChange\("agent"\)/);
  assert.match(src, /keyCode !== 229/);
  assert.match(src, /dir="auto"/);
  assert.match(src, /handleFileSelection/);
  assert.match(src, /formatFileSize/);
  assert.match(src, /cmp-char-count/);
});

test("messages support inline editing, Copy check feedback, RTL/LTR isolation, keyboard tables, and deferred rendering", () => {
  const src = fs.readFileSync("src/components/workspace/messages.tsx", "utf8");
  assert.match(src, /msg-edit-box/);
  assert.match(src, /copied \? <Check/);
  assert.match(src, /dir="auto"/);
  assert.match(src, /className="code-shell" dir="ltr"/);
  assert.match(src, /tabIndex=\{0\}/);
  assert.match(src, /role="region"/);
  assert.match(src, /msg-deferred/);
  assert.match(src, /touchmove/);
  assert.match(src, /ConfirmDialog/);
});

test("settings and layout handle offline state honestly, avoid hangs, and polish appearance/privacy", () => {
  const account = fs.readFileSync("src/components/workspace/account.tsx", "utf8");
  const layout = fs.readFileSync("src/components/workspace/layout.tsx", "utf8");
  const intel = fs.readFileSync("src/components/workspace/settings/intelligence-section.tsx", "utf8");
  const about = fs.readFileSync("src/components/workspace/settings/about-section.tsx", "utf8");
  const usage = fs.readFileSync("src/components/workspace/settings/usage-section.tsx", "utf8");

  assert.match(account, /syncState === "offline"/);
  assert.match(account, /orivelo-language-options/);
  assert.match(account, /theme-card/);
  assert.match(account, /setTimeout\(\(\) => URL\.revokeObjectURL\(url\), 1000\)/);
  assert.match(layout, /syncState === "offline"/);
  assert.match(intel, /role="switch"/);
  assert.match(intel, /loadFailed/);
  assert.match(about, /offlineFallback/);
  assert.match(usage, /quota-meter/);
  assert.match(usage, /loadError/);
});

test("globals.css removes undefined --panel, defines Phase 03/admin styles, and respects Unicode & mobile viewport", () => {
  const css = fs.readFileSync("src/app/globals.css", "utf8");
  assert.equal(css.includes("var(--panel)"), false);
  assert.equal(css.includes("--color-surface"), false);
  assert.match(css, /\.chart-bars\s*\{/);
  assert.match(css, /\.toggle-switch\s*\{/);
  assert.match(css, /\.confirm-dialog\s*\{/);
  assert.match(css, /\.msg-deferred\s*\{/);
  assert.match(css, /var\(--vvh,\s*100dvh\)/);
  assert.match(css, /Noto Sans Devanagari/);
  assert.match(css, /Noto Sans Arabic/);
  assert.match(css, /border-inline-start:/);
});

test("workspace navigation separates chat history from full-width modules and closes the drawer", () => {
  const layout = fs.readFileSync("src/components/workspace/layout.tsx", "utf8");
  const sidebar = fs.readFileSync("src/components/workspace/sidebar.tsx", "utf8");
  const css = fs.readFileSync("src/app/globals.css", "utf8");
  assert.match(layout, /const isChat = view === "assistant" \|\| view === "agent"/);
  assert.match(layout, /\{isChat && !isCoding && \(\s*<Sidebar/);
  assert.match(layout, /setView\(v\);\s*if \(mobile\) closeMenu\(\)/);
  assert.match(layout, /setView\(nextView\);\s*if \(mobile\) closeMenu\(\)/);
  assert.match(layout, /inert=\{mobile\}/);
  assert.match(layout, /aria-controls="workspace-navigation"/);
  assert.match(sidebar, /const isCollapsed = collapsed && !mobile/);
  assert.doesNotMatch(sidebar, /navigate\("(automations|settings|profile)"\)/);
  assert.match(css, /width: min\(336px, calc\(100vw - 32px\)\)/);
  assert.match(css, /\.workspace-nav-shell\.mobile-open \{ transform: none; visibility: visible; pointer-events: auto; \}/);
  assert.match(css, /\.auto-page \{ grid-template-columns: minmax\(0, 1fr\); \}/);
});


test("welcome greeting respects local daypart and does not display guest names or email addresses", () => {
  assert.equal(formatWelcomeGreeting("Bhavik Patil", 9), "Good morning, Bhavik.");
  assert.equal(formatWelcomeGreeting("  ભાવીક પટેલ ", 14), "Good afternoon, ભાવીક.");
  assert.equal(formatWelcomeGreeting("Guest", 19), "Good evening.");
  assert.equal(formatWelcomeGreeting("user@example.com", 2), "Hello.");
  assert.equal(formatWelcomeGreeting(undefined, 12), "Good afternoon.");
});

test("welcome artwork is empty-chat only and suggestions prefill without sending", () => {
  const chat = fs.readFileSync("src/components/workspace/chat-workspace.tsx", "utf8");
  const composer = fs.readFileSync("src/components/workspace/composer.tsx", "utf8");
  const layout = fs.readFileSync("src/components/workspace/layout.tsx", "utf8");
  const css = fs.readFileSync("src/app/globals.css", "utf8");
  assert.match(chat, /if \(isEmpty\) \{[\s\S]*?\{welcome\}[\s\S]*?className="welcome-suggestions"/);
  assert.match(chat, /chat\.edit\(\{ text: prompt \}\)/);
  assert.match(chat, /if \(chat\.draft\.text\.trim\(\)\) return/);
  assert.match(chat, /disabled=\{hasDraft\}/);
  assert.doesNotMatch(chat, /handleSend/);
  assert.match(composer, /const textareaRef = inputRef \?\? localTextareaRef/);
  assert.match(layout, /displayName=\{state\.name\}/);
  assert.match(css, /@keyframes welcome-orbit-in/);
  assert.match(css, /\.welcome-intro, \.welcome-suggestions, \.welcome-orbit, \.welcome-symbol-core \{ animation: none; \}/);
  assert.match(css, /\.kb-open \.welcome-symbol/);
});
