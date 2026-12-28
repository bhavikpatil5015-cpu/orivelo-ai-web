import { z } from "zod";
import { Problem } from "./security.ts";
import { planSchema } from "../lib/planning.ts";

const unsupportedBase =
  /\b(?:i|we)(?:['’]ve| have)?\s+(?:successfully\s+)?(?:ran|executed|tested|deployed|edited|created|modified|updated|deleted|installed|browsed|pushed|committed|changed)\b|\b(?:tests?|build|checks?)\s+(?:all\s+)?passed\b|\b(?:files?|website|site|commands?)\s+(?:(?:has|have) been |were |was )?(?:modified|deployed|executed|updated)\b|मैंने.{0,50}(?:कर दिया|चलाया|बदला)|maine.{0,50}(?:kar diya|chalaya)|<\/?(?:think|tool_call)>/iu;

const unsupportedWithSearch =
  /\b(?:i|we)(?:['’]ve| have)?\s+(?:successfully\s+)?searched\b/iu;

export function verify(
  text: string,
  structured = false,
  plan?: z.infer<typeof planSchema>,
  options?: { allowSearchMentions?: boolean },
) {
  const reject = () =>
    new Problem(
      502,
      "Could not validate the generated response. Retry with a narrower request.",
    );
  const forbidden = (s: string) =>
    unsupportedBase.test(s) ||
    (!options?.allowSearchMentions && unsupportedWithSearch.test(s));

  if (!text.trim() || forbidden(text)) throw reject();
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
    for (const m of text.matchAll(/```json\s*([\s\S]*?)```/gi))
      JSON.parse(m[1]);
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
