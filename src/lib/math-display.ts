/**
 * Zero-dependency, XSS-safe LaTeX math formatter for Markdown responses.
 * Converts common LaTeX commands in display (`$$...$$`, `\[...\]`) and inline
 * (`\(...\)`) expressions into crisp Unicode text rendered inside styled React
 * nodes (never uses `dangerouslySetInnerHTML`).
 */

const LATEX_SYMBOLS: Record<string, string> = {
  "\\alpha": "α",
  "\\beta": "β",
  "\\gamma": "γ",
  "\\delta": "δ",
  "\\epsilon": "ε",
  "\\varepsilon": "ε",
  "\\zeta": "ζ",
  "\\eta": "η",
  "\\theta": "θ",
  "\\lambda": "λ",
  "\\mu": "μ",
  "\\nu": "ν",
  "\\xi": "ξ",
  "\\pi": "π",
  "\\rho": "ρ",
  "\\sigma": "σ",
  "\\tau": "τ",
  "\\phi": "φ",
  "\\varphi": "φ",
  "\\chi": "χ",
  "\\psi": "ψ",
  "\\omega": "ω",
  "\\Gamma": "Γ",
  "\\Delta": "Δ",
  "\\Theta": "Θ",
  "\\Lambda": "Λ",
  "\\Pi": "Π",
  "\\Sigma": "Σ",
  "\\Phi": "Φ",
  "\\Omega": "Ω",
  "\\infty": "∞",
  "\\sum": "∑",
  "\\prod": "∏",
  "\\int": "∫",
  "\\partial": "∂",
  "\\nabla": "∇",
  "\\pm": "±",
  "\\mp": "∓",
  "\\times": "×",
  "\\div": "÷",
  "\\cdot": "·",
  "\\leq": "≤",
  "\\le": "≤",
  "\\geq": "≥",
  "\\ge": "≥",
  "\\neq": "≠",
  "\\ne": "≠",
  "\\approx": "≈",
  "\\equiv": "≡",
  "\\propto": "∝",
  "\\in": "∈",
  "\\notin": "∉",
  "\\subset": "⊂",
  "\\subseteq": "⊆",
  "\\cup": "∪",
  "\\cap": "∩",
  "\\emptyset": "∅",
  "\\forall": "∀",
  "\\exists": "∃",
  "\\Rightarrow": "⇒",
  "\\Leftarrow": "⇐",
  "\\Leftrightarrow": "⇔",
  "\\rightarrow": "→",
  "\\to": "→",
  "\\leftarrow": "←",
  "\\leftrightarrow": "↔",
  "\\dots": "…",
  "\\ldots": "…",
  "\\cdots": "⋯",
  "\\degree": "°",
};

const SUPERSCRIPTS: Record<string, string> = {
  "0": "⁰", "1": "¹", "2": "²", "3": "³", "4": "⁴",
  "5": "⁵", "6": "⁶", "7": "⁷", "8": "⁸", "9": "⁹",
  "+": "⁺", "-": "⁻", "=": "⁼", "(": "⁽", ")": "⁾",
  n: "ⁿ", i: "ⁱ",
};

const SUBSCRIPTS: Record<string, string> = {
  "0": "₀", "1": "₁", "2": "₂", "3": "₃", "4": "₄",
  "5": "₅", "6": "₆", "7": "₇", "8": "₈", "9": "₉",
  "+": "₊", "-": "₋", "=": "₌", "(": "₍", ")": "₎",
};

function mapChars(text: string, table: Record<string, string>, fallback: string): string {
  const mapped = [...text].map((ch) => table[ch]).join("");
  return mapped.length === text.length ? mapped : fallback + text;
}

export function formatLatexExpr(raw: string): string {
  let out = raw.trim();
  // Unwrap \text{...}, \mathrm{...}, \mathbf{...}
  out = out.replace(/\\(?:text|mathrm|mathbf|mathit|operatorname)\{([^{}]*)\}/g, "$1");
  // Convert \frac{a}{b} -> (a) / (b)
  for (let i = 0; i < 3; i++) {
    out = out.replace(/\\frac\{([^{}]*)\}\{([^{}]*)\}/g, (_, a: string, b: string) => {
      const left = a.trim().length > 1 ? `(${a.trim()})` : a.trim();
      const right = b.trim().length > 1 ? `(${b.trim()})` : b.trim();
      return `${left} / ${right}`;
    });
    out = out.replace(/\\sqrt\{([^{}]*)\}/g, (_, a: string) => `√(${a.trim()})`);
  }
  out = out.replace(/\\left|\\right/g, "");
  // Replace known LaTeX symbol commands (longest first via word boundary)
  out = out.replace(/\\[A-Za-z]+/g, (cmd) => LATEX_SYMBOLS[cmd] ?? cmd);
  // Superscripts & subscripts
  out = out.replace(/\^\{([^{}]+)\}/g, (_, s: string) => mapChars(s, SUPERSCRIPTS, "^(") + (mapChars(s, SUPERSCRIPTS, "^(").startsWith("^(") ? ")" : ""));
  out = out.replace(/\^([0-9+\-ni])/g, (_, s: string) => SUPERSCRIPTS[s] ?? `^${s}`);
  out = out.replace(/_\{([^{}]+)\}/g, (_, s: string) => mapChars(s, SUBSCRIPTS, "_(") + (mapChars(s, SUBSCRIPTS, "_(").startsWith("_(") ? ")" : ""));
  out = out.replace(/_([0-9+\-])/g, (_, s: string) => SUBSCRIPTS[s] ?? `_${s}`);
  return out.replace(/\s{2,}/g, " ").trim();
}

export type MathSegment =
  | { kind: "text"; value: string }
  | { kind: "block"; value: string };

/**
 * Splits markdown content around fenced code blocks so math delimiters inside
 * code blocks are never altered, and extracts display math blocks (`$$...$$`
 * and `\[...\]`) plus converts inline `\(...\)` expressions safely.
 */
export function splitDisplayMath(markdown: string): MathSegment[] {
  if (!markdown.includes("$$") && !markdown.includes("\\[") && !markdown.includes("\\(")) {
    return [{ kind: "text", value: markdown }];
  }

  const segments: MathSegment[] = [];
  const lines = markdown.split("\n");
  let inFence = false;
  let fenceMarker = "";
  let buf: string[] = [];

  const flushText = () => {
    if (!buf.length) return;
    const text = buf.join("\n").replace(/\\\(([^()\n]{1,200}(?:\([^()\n]*\)[^()\n]*)*)\\\)/g, (_m, inner: string) =>
      formatLatexExpr(inner),
    );
    segments.push({ kind: "text", value: text });
    buf = [];
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const fenceMatch = line.match(/^\s*(```|~~~)/);
    if (fenceMatch) {
      if (!inFence) {
        inFence = true;
        fenceMarker = fenceMatch[1];
      } else if (line.trimStart().startsWith(fenceMarker)) {
        inFence = false;
        fenceMarker = "";
      }
      buf.push(line);
      continue;
    }

    if (inFence) {
      buf.push(line);
      continue;
    }

    const trimmed = line.trim();
    // Single-line display math: $$ ... $$ or \[ ... \]
    const singleDollar = trimmed.match(/^\$\$(.+)\$\$$/);
    const singleBracket = trimmed.match(/^\\\[(.+)\\\]$/);
    if (singleDollar || singleBracket) {
      flushText();
      segments.push({
        kind: "block",
        value: formatLatexExpr((singleDollar ?? singleBracket)![1]),
      });
      continue;
    }

    // Multi-line display math block
    if (trimmed === "$$" || trimmed === "\\[") {
      const endToken = trimmed === "$$" ? "$$" : "\\]";
      let endIdx = -1;
      for (let j = i + 1; j < lines.length; j++) {
        if (lines[j].trim() === endToken) {
          endIdx = j;
          break;
        }
      }
      if (endIdx > i) {
        flushText();
        const expr = lines.slice(i + 1, endIdx).join(" ");
        segments.push({ kind: "block", value: formatLatexExpr(expr) });
        i = endIdx;
        continue;
      }
    }

    buf.push(line);
  }
  flushText();
  return segments;
}
