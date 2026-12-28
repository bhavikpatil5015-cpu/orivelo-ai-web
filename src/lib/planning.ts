import { z } from "zod";
import { routeIntent } from "./router.ts";

const line = z.string().trim().min(1).max(512);
const list = z.array(line).max(12);
export const planSchema = z.strictObject({
  requirements: list.min(1),
  questions: list,
  files: list,
  dependencies: list,
  risks: list,
  steps: list.min(1),
  acceptance: list.min(1),
  verification: list.min(1),
  complexity: z.enum(["focused", "multi-step", "multi-file"]),
});

const domains: [RegExp, string, string][] = [
  [
    /debug|fix|error|crash|bug|ठीक|त्रुटि|बग|theek/i,
    "Isolate the root cause and outline targeted corrections",
    "Verify the proposed fix against the reported symptoms and edge cases",
  ],
  [
    /research|compare|analyze|audit|review/i,
    "Gather verified facts and separate assumptions from evidence",
    "Confirm all key claims are supported and limitations are stated",
  ],
  [
    /api\b|backend|server|service|database|sql|schema/i,
    "Specify data flow, validation, and authorization boundaries",
    "Review success, malformed input, and denied-access cases",
  ],
  [
    /plan|roadmap|strategy|launch|workflow/i,
    "Break the objective into ordered milestones with dependencies",
    "Check every milestone has clear acceptance criteria",
  ],
];

export function understand(prompt: string, previous = "", hasFiles = false) {
  const follow =
    /^(continue|also|and |now |it\b|that |add |ise |isme|aur |फिर|इसे|इसमें|आगे)/i.test(
      prompt.trim(),
    );
  const request =
    follow && previous ? previous.slice(-500) + "\n" + prompt : prompt;
  const route = routeIntent(request.replaceAll("\n", " "), { hasFiles });
  const parts = [
    ...new Set(
      request
        .split(/\n|[;।]|\s+(?:and|और|aur)\s+/i)
        .map((s) => s.trim())
        .filter(Boolean),
    ),
  ];
  return { route, request, parts };
}

export function preparePlan(request: string, notes: string[] = []) {
  const { parts } = understand(request);
  const requirements = parts.slice(0, 8).map((s) => s.slice(0, 500));
  if (!requirements.length) requirements.push("Clarify the requested task");
  const matches = domains.filter(([pattern]) => pattern.test(request));
  const questions: string[] = [];
  if (request.length < 18 && parts.length === 1)
    questions.push("What specific outcome or format would be most helpful?");
  if (parts.length > 8 || parts.some((s) => s.length > 500))
    questions.push(
      "Confirm remaining details from the full request before finalizing.",
    );
  const checks = matches.map((m) => m[2]);
  const tasks = requirements
    .slice(0, Math.max(1, 9 - matches.length - notes.slice(0, 2).length))
    .map((r) => "Address: " + r.slice(0, 260));

  return planSchema.parse({
    requirements,
    questions,
    files: [],
    dependencies: [],
    risks: [
      "Note assumptions and uncertainties clearly",
      ...(/auth|login|database|sql|security/i.test(request)
        ? ["Flag access control and privacy considerations"]
        : []),
    ],
    steps: [
      "Confirm scope, audience, and constraints",
      ...matches.map((m) => m[1]),
      ...notes.slice(0, 2).map((n) => "Apply constraint · " + n),
      ...tasks,
      "Review final response against acceptance criteria",
    ],
    acceptance: requirements.map((r) => "Address " + r.slice(0, 495)),
    verification: [
      ...checks,
      "Verify each requirement is answered clearly and honestly",
    ],
    complexity:
      requirements.length > 1 || matches.length > 1 || request.length > 220
        ? "multi-step"
        : "focused",
  });
}
