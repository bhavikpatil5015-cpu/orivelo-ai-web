import { z } from "zod";
import { Problem } from "./security.ts";
import { planSchema } from "../lib/planning.ts";

const unsupportedInfraOnly =
  /\b(?:i|we)(?:['’]ve| have)\s+(?:successfully\s+)?(?:deployed|installed|pushed|committed)\b|\b(?:i|we)\s+(?:successfully\s+)?(?:deployed|installed|pushed|committed)\s+(?:the\s+|your\s+|this\s+|all\s+|my\s+|it\b|changes?\b|code\b|updates?\b|app\b|site\b|website\b|branch\b|repo\b|package\b)|\b(?:i|we)\s+successfully\s+(?:deployed|installed|pushed|committed)\b|\b(?:i|we)\b[^.!?\n]{0,60}\band\s+(?:successfully\s+)?(?:deployed|installed|pushed|committed)\s+(?:the\s+|your\s+|this\s+|all\s+|my\s+|it\b|changes?\b|code\b|updates?\b|app\b|site\b|website\b|branch\b|repo\b|package\b|build\b|script\b|commands?\b)|\b(?:i|we)\s+ran\s+(?:the\s+|your\s+|this\s+|all\s+)?(?:build|commands?|migration|server|linter|lint|typecheck|pnpm|npm|node|python|git)\b|\b(?:your|the)\s+commands?\s+(?:(?:has|have) been |were |was )?(?:executed|deployed)\b|मैंने.{0,50}(?:कोड|स्क्रिप्ट|कमांड|बिल्ड|टेस्ट|सर्वर|डेटाबेस|डिप्लॉय).{0,30}(?:चलाया|चला दी|डिप्लॉय)|maine.{0,50}(?:code|script|command|build|test|server|db|deploy).{0,30}(?:chalaya|deploy)|<\/?(?:think|tool_call)>/iu;

const unsupportedTestRunOnly =
  /\b(?:i|we)(?:['’]ve| have)\s+(?:successfully\s+)?(?:ran|executed)\b|\b(?:i|we)\s+(?:successfully\s+)?(?:executed)\s+(?:the\s+|your\s+|this\s+|all\s+|my\s+|it\b|changes?\b|code\b|updates?\b|app\b|site\b|website\b|script\b|tests?\b)|\b(?:i|we)\s+successfully\s+(?:ran|executed)\b|\b(?:i|we)\b[^.!?\n]{0,60}\band\s+(?:successfully\s+)?(?:ran|executed|tested)\s+(?:the\s+|your\s+|this\s+|all\s+|my\s+|it\b|changes?\b|code\b|updates?\b|app\b|site\b|website\b|tests?\b|script\b)|\b(?:i|we)(?:['’]ve| have)?\s+(?:successfully\s+)?tested\s+(?:the\s+|your\s+|this\s+|all\s+|my\s+)?(?:files?|codebase|repo(?:sitory)?|src\/\S*|server|database|db|migration|production|website|site|app|endpoint|api|route|script|command|build|tests?|branch|commit|pr|pull\s+request|package|dependencies|env)\b|\b(?:i|we)\s+ran\s+(?:the\s+|your\s+|this\s+|all\s+)?(?:tests?|script|code|app|checks?)\b|(?<!(?:if|once|when|after|until|whether|assuming|ensure)\s+(?:the\s+|your\s+|all\s+)?)\b(?:tests?|build|checks?)\s+(?:have\s+)?(?:all\s+)?passed\b/iu;

const unsupportedFileEdits =
  /\b(?:i|we)(?:['’]ve| have)?\s+(?:successfully\s+)?(?:edited|created|modified|updated|deleted|changed)\s+(?:the\s+|your\s+|this\s+|all\s+|my\s+)?(?:files?|codebase|repo(?:sitory)?|src\/\S*|server|database|db|migration|production|website|site|app|endpoint|api|route|script|command|build|tests?|branch|commit|pr|pull\s+request|package|dependencies|env)\b|\b(?:i|we)\b[^.!?\n]{0,80}\band\s+(?:successfully\s+)?(?:edited|modified|updated|deleted|changed)\s+(?:the\s+|your\s+|this\s+|all\s+|my\s+)?(?:files?|codebase|repo(?:sitory)?|src\/\S*|server|database|db|migration|production|website|site|app|endpoint|api|route|script|command|build|tests?|branch|commit|pr|pull\s+request|package|dependencies|env)\b|\b(?:your|the)\s+files?\s+(?:(?:has|have) been |were |was )?(?:modified|deployed|executed|updated)\b|मैंने.{0,50}(?:कोड|स्क्रिप्ट|कमांड|बिल्ड|टेस्ट|फाइल|फ़ाइल|सर्वर|डेटाबेस|डिप्लॉय).{0,30}(?:कर दिया|कर दी|चलाया|चला दी|बदला|बदल दी)|maine.{0,50}(?:code|script|command|build|test|file|server|db|deploy).{0,30}(?:kar diya|chalaya|badal)/iu;

const unsupportedBrowser =
  /\b(?:i|we)(?:['’]ve| have)\s+(?:successfully\s+)?browsed\b|\b(?:i|we)\s+(?:successfully\s+)?browsed\s+(?:the\s+|your\s+|this\s+|all\s+|my\s+|it\b|changes?\b|code\b|updates?\b|app\b|site\b|website\b|branch\b|repo\b|package\b)|\b(?:i|we)\s+successfully\s+browsed\b/iu;

const unsupportedWithSearch =
  /\b(?:i|we)(?:['’]ve| have)?\s+(?:successfully\s+)?searched\b/iu;

const unsupportedArtifactFileOnly =
  /\b(i|we)(?:['’]ve| have)?\s+(?:successfully\s+)?(?:created|generated)\s+(?:the\s+|your\s+|this\s+|a\s+|an\s+|all\s+|my\s+)?(?:downloadable\s+)?files?\b/iu;

export function verify(
  text: string,
  structured = false,
  plan?: z.infer<typeof planSchema>,
  options?: {
    allowSearchMentions?: boolean;
    allowBrowserMentions?: boolean;
    verifiedTools?: string[];
  },
) {
  const reject = () =>
    new Problem(
      502,
      "Could not validate the generated response. Retry with a narrower request.",
    );
  const hasVerifiedExternalTool = Boolean(
    options?.verifiedTools?.some((t) => t.startsWith("mcp.") || t.startsWith("plugin.")),
  );
  const hasVerifiedDocGen = Boolean(options?.verifiedTools?.includes("document.generate"));
  // Creating a downloadable artifact (`document.generate`) only permits stating that
  // a downloadable file was created — never claiming repo/database/server/code edits.
  const isBlockedFileEdit = (s: string) => {
    if (hasVerifiedExternalTool) return false;
    if (!unsupportedFileEdits.test(s)) return false;
    if (hasVerifiedDocGen) {
      const stripped = s.replace(new RegExp(unsupportedArtifactFileOnly.source, "giu"), "$1");
      return unsupportedFileEdits.test(stripped);
    }
    return true;
  };
  const forbidden = (s: string) =>
    unsupportedInfraOnly.test(s) ||
    unsupportedTestRunOnly.test(s) ||
    isBlockedFileEdit(s) ||
    (!options?.allowBrowserMentions && unsupportedBrowser.test(s)) ||
    (!options?.allowSearchMentions && unsupportedWithSearch.test(s));

  // Reserved research blocks are produced only by the server after synthesis.
  if (!text.trim() || forbidden(text) || /(?:`{3,}|~{3,})\s*orivelo-sources\b/i.test(text)) throw reject();
  try {
    if (structured) {
      const value = JSON.parse(text);
      if (forbidden(JSON.stringify(value))) throw reject();
      if (plan) {
        const parsed = planSchema.parse(value);
        if (
          JSON.stringify(parsed.requirements) !==
            JSON.stringify(plan.requirements) ||
          parsed.files.length
        )
          throw reject();
      } else z.record(z.string(), z.unknown()).parse(value);
    }
  } catch {
    throw reject();
  }
  const gaps =
    plan?.requirements.filter((r) => {
      const terms = r.toLowerCase().match(/[\p{L}\p{M}\d]{3,}/gu) ?? [];
      return terms.length && !terms.some((t) => text.toLowerCase().includes(t));
    }) ?? [];
  return gaps.length && !structured
    ? text +
        "\n\n*Coverage note: review " +
        gaps.length +
        " requirement(s) against the original request.*"
    : text;
}
