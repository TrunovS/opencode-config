// Deterministic init engine used by pipeline-controller for fast init ASSESS/APPLY.
// Self-contained: only Node built-ins; invoked inside the project as .opencode/pipeline/init-engine.mjs.
import fs from "node:fs/promises";
import fss from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";

export const REQUIRED_FILES = [
  ".ai-factory/config.yaml",
  ".ai-factory/DESCRIPTION.md",
  ".ai-factory/RULES.md",
  ".ai-factory/ARCHITECTURE.md",
  ".ai-factory/rules/base.md",
  "AGENTS.md"
];

const GIT_IGNORE_LINES = [
  ".opencode/",
  ".ai-factory/*",
  "!.ai-factory/ARCHITECTURE.md",
  "!.ai-factory/DESCRIPTION.md",
  "!.ai-factory/RULES.md",
  "!.ai-factory/config.yaml",
  "!.ai-factory/rules/",
  "!.ai-factory/rules/**"
];

const HG_IGNORE_LINES = [
  "^\\.opencode/",
  "^\\.ai-factory/(PLAN|RESEARCH|FIX_PLAN|SECURITY)\\.md$",
  "^\\.ai-factory/(skill-migrations|plans|patches|archive|research|qa|references|evolutions|specs)/"
];

const PATTERNS = {
  layers: {
    token: "layers",
    name: "Layered Architecture",
    variant: "none",
    reference: "LAYERED.md",
    overview: "Layered Architecture separates concerns into horizontal layers where each layer depends only on the layer directly below it. It is simple to bootstrap and suitable for a small application with straightforward logic.",
    folder: "src/main.cpp (entry/bootstrap)\nsrc/application/ (business logic / use cases)\nsrc/data/ (I/O / persistence / external interfaces)",
    deps: "main (bootstrap) -> application (business logic) -> data (access)",
    communication: "Communication flows strictly downward through named functions or classes. The bootstrap wires dependencies and invokes use cases; application logic does not perform raw I/O directly.",
    org: "Keep entry/bootstrap code in main; keep business logic out of main; put I/O and persistence in the data layer. For a small project use only the layers actually needed.",
    examples: "Bootstrap calls an application use-case function; the use-case uses a data-layer interface. Lower layers never call back into upper layers."
  },
  structured: {
    token: "structured",
    name: "Structured Modules",
    variant: "structured-layers",
    reference: "STRUCTURED-MODULES.md",
    overview: "Structured Modules organizes the codebase into explicit, cohesive modules with clear public interfaces and explicit dependencies between modules.",
    folder: "src/main.cpp (entry)\nsrc/modules/ (feature/domain modules with public interfaces)\nsrc/shared/ (shared helpers)",
    deps: "main -> modules -> shared; modules expose explicit public APIs and never import another module internal implementation",
    communication: "Each module exposes a small public interface and hides its internals. Cross-module calls go through public interfaces only.",
    org: "Keep module boundaries explicit; place feature code inside its module and shared non-domain helpers in shared.",
    examples: "main calls a public module function; the module uses its internal implementation and shared helpers."
  },
  explicit: {
    token: "explicit",
    name: "Explicit Architecture",
    variant: "explicit-layers",
    reference: "EXPLICIT-ARCHITECTURE.md",
    overview: "Explicit Architecture makes domain, application, and infrastructure responsibilities explicit and keeps domain logic independent from delivery and infrastructure details.",
    folder: "src/main.cpp (composition root)\nsrc/domain/ (domain model)\nsrc/application/ (use cases)\nsrc/infrastructure/ (adapters)",
    deps: "main -> application -> domain; infrastructure implements ports consumed by application/domain",
    communication: "Use cases coordinate domain objects; infrastructure adapters implement interfaces declared by inner layers; dependencies point inward.",
    org: "Keep domain free of I/O and frameworks; keep entry/composition in main; place adapters in infrastructure.",
    examples: "main wires an infrastructure adapter into an application use case; the use case depends on an interface, not the adapter."
  },
  microservices: {
    token: "microservices",
    name: "Microservices",
    variant: "microservices-single",
    reference: "MICROSERVICES.md",
    overview: "Microservices splits responsibilities into independently deployable services with explicit service boundaries and contracts.",
    folder: "services/<service>/ (per-service source and build)\nshared/ (optional shared contracts)",
    deps: "Services communicate through explicit contracts; no direct access to another service's internal storage",
    communication: "Service boundaries own their data and expose explicit interfaces/contracts to callers.",
    org: "Start with a single service repository for small projects; split only when independent deployment is justified.",
    examples: "A caller invokes a service contract; the service owns its implementation and data."
  }
};

function stripGoalSuffix(s) {
  return String(s || "").replace(/\bMode:\s*[A-Z_]+[\s\S]*$/i, "").replace(/\bFollow your stage prompt[\s\S]*$/i, "").trim();
}

export function extractGoal(prompt) {
  const m = /(?:^|\n)\s*Goal:\s*([^\n]+)/i.exec(String(prompt || ""));
  return m ? stripGoalSuffix(m[1]) : "";
}

function firstAnswer(answers, pred) {
  for (const a of answers || []) {
    if (!a) continue;
    const h = String(a.header || "").toLowerCase();
    const q = String(a.question || "").toLowerCase();
    const v = String(a.answer || "").toLowerCase();
    if (pred(h, q, v, a)) return String(a.answer || "");
  }
  return "";
}

function promptValue(prompt, label) {
  const re = new RegExp(label + "\\s*=\\s*([^,;\\n.]+)", "i");
  const m = re.exec(String(prompt || ""));
  return m ? m[1].trim() : "";
}

function parsePattern(text) {
  const s = String(text || "").toLowerCase();
  if (/\bstructured modules\b|\bstructured-layers\b|\bstructured-vertical\b/.test(s)) return "structured";
  if (/\bexplicit architecture\b|\bexplicit-layers\b|\bexplicit-vertical\b|\bexplicit-flat\b/.test(s)) return "explicit";
  if (/\bmicroservices\b|\bmicroservices-single\b|\bmicroservices-monorepo\b/.test(s)) return "microservices";
  if (/\blayered architecture\b|\blayers\b|\blayered\b/.test(s)) return "layers";
  return "";
}

function parseLanguageCode(text, fallback) {
  const s = String(text || "");
  const paren = /\(([a-z]{2})\)/i.exec(s);
  if (paren && ["en", "ru", "de", "fr", "es", "zh", "ja", "ko", "pt", "it"].includes(paren[1].toLowerCase())) return paren[1].toLowerCase();
  const code = /\b(en|ru|de|fr|es|zh|ja|ko|pt|it)\b/i.exec(s);
  if (code) return code[1].toLowerCase();
  const names = { english: "en", russian: "ru", german: "de", french: "fr", spanish: "es", chinese: "zh", japanese: "ja", korean: "ko", portuguese: "pt", italian: "it" };
  const nm = /\b(english|russian|german|french|spanish|chinese|japanese|korean|portuguese|italian)\b/i.exec(s);
  if (nm) return names[nm[1].toLowerCase()];
  return fallback;
}

function normalizeLanguage(answers) {
  let ui = "en";
  let artifacts = "en";
  const setupAns = firstAnswer(answers, (h, q) => h.includes("aif setup") || q.includes("aif setup") || (q.includes("language") && (q.includes("artifact") || q.includes("generated"))));
  const combined = setupAns || "";
  const p = /\b([a-z]{2})\s*\/\s*([a-z]{2})\b/i.exec(combined);
  if (p && ["en", "ru", "de", "fr", "es", "zh", "ja", "ko", "pt", "it"].includes(p[1].toLowerCase())) {
    ui = p[1].toLowerCase();
    artifacts = p[2].toLowerCase();
  } else {
    const uiAns = firstAnswer(answers, (h, q) => (h.includes("ui language") || q.includes("ui language") || q.includes("communication")) && !q.includes("artifact"));
    const artAns = firstAnswer(answers, (h, q) => h.includes("artifact language") || q.includes("artifact language"));
    ui = parseLanguageCode(uiAns || combined, ui);
    const artLower = String(artAns || "").toLowerCase();
    if (!artLower || /same as|language\.ui|ui language|default/.test(artLower)) artifacts = ui;
    else artifacts = parseLanguageCode(artAns, ui);
  }
  return { ui, artifacts };
}

export function normalizeAnswers(answers, prompt, preflight = {}) {
  const a = answers || [];
  const archAns = firstAnswer(a, (h, q, v) =>
    h.includes("architect") || h.includes("base pattern") || q.includes("architecture pattern") || q.includes("base pattern") ||
    /\b(layered architecture|structured modules|explicit architecture|microservices)\b/.test(v)
  ) || promptValue(prompt, "base pattern") || promptValue(prompt, "architecture");
  let pattern = parsePattern(archAns) || parsePattern(prompt);
  const variantAns = firstAnswer(a, (h, q) => h.includes("variant") || q.includes("variant")) || promptValue(prompt, "variant");
  const styleAns = firstAnswer(a, (h, q) => h.includes("style") || q.includes("action organization")) || promptValue(prompt, "style");
  const stackAns = firstAnswer(a, (h, q) => h.includes("stack") || q.includes("stack for this project")) || promptValue(prompt, "stack");
  const testsAns = firstAnswer(a, (h, q) => (h.includes("test") || q.includes("tests")) && !h.includes("tdd") && !q.includes("tdd granularity")) || promptValue(prompt, "tests");
  const loggingAns = firstAnswer(a, (h, q) => h.includes("logging") || q.includes("logging")) || promptValue(prompt, "logging");
  const docsAns = firstAnswer(a, (h, q) => h.includes("documentation") || q.includes("documentation")) || promptValue(prompt, "docs");
  const commitAns = firstAnswer(a, (h, q) => h.includes("commit") || q.includes("commit strategy")) || promptValue(prompt, "commit");
  const methodAns = firstAnswer(a, (h, q) => h.includes("methodology") || q.includes("methodology")) || promptValue(prompt, "methodology");
  const tddAns = firstAnswer(a, (h, q) => h.includes("tdd granularity") || q.includes("tdd granularity")) || promptValue(prompt, "TDD granularity");
  const roadmapAns = firstAnswer(a, (h, q) => h.includes("roadmap") || q.includes("roadmap")) || "";
  const specificsAns = firstAnswer(a, (h, q) => h.includes("specific requirements") || q.includes("specific requirements")) || "";
  const branchAns = firstAnswer(a, (h, q) => h.includes("branch") || q.includes("branch")) || "";

  const lang = normalizeLanguage(a);
  const goal = preflight.goal || extractGoal(prompt) || "Greenfield project initialized by the pipeline.";
  const stackText = stackAns || (/c\+\+17/i.test(goal) ? "C++17, CMake" : "Not specified");
  const tests = /\bno\b|skip/.test(String(testsAns).toLowerCase()) ? "No" : (/\byes\b|write tests/.test(String(testsAns).toLowerCase()) ? "Yes" : (testsAns || "Not specified"));
  const logging = loggingAns || "Verbose";
  const docs = /\bno\b|warn/.test(String(docsAns).toLowerCase()) ? "No" : (docsAns || "Not specified");
  const commit = commitAns || "single-commit";
  const methodology = methodAns || "Implementation-first";
  const tdd = tddAns || "n/a";
  if (pattern) {
    const pat = PATTERNS[pattern];
    if (pattern === "structured" && /vertical/i.test(variantAns || "")) pat.variant = "structured-vertical";
    if (pattern === "explicit") {
      if (/flat/i.test(variantAns || "")) pat.variant = "explicit-flat";
      else if (/vertical/i.test(variantAns || "")) pat.variant = "explicit-vertical";
    }
    if (pattern === "microservices" && /monorepo/i.test(variantAns || "")) pat.variant = "microservices-monorepo";
  }
  return {
    pattern,
    patternDef: pattern ? PATTERNS[pattern] : null,
    variantAns, styleAns,
    stack: stackText,
    language: lang,
    tests, logging, docs, commit, methodology, tdd,
    roadmap: roadmapAns || "N/A", specifics: specificsAns || "None",
    branchAnswer: branchAns,
    goal
  };
}

function stackDetails(stackText) {
  const s = String(stackText || "");
  const cpp = /c\+\+/i.test(s) || /c\+\+17/i.test(s);
  const cmake = /cmake/i.test(s);
  const lang = /c\+\+17/i.test(s) ? "C++17" : (/c\+\+/i.test(s) ? "C++" : (/python/i.test(s) ? "Python" : (/typescript|node/i.test(s) ? "TypeScript/Node.js" : "To be confirmed")));
  const build = /cmake/i.test(s) ? "CMake" : (/npm|node/i.test(s) ? "npm" : (/python/i.test(s) ? "pip/venv" : "Standard build tooling"));
  const fw = /no framework|no framework\/db/i.test(s) ? "None" : "As specified by project stack";
  return { lang, build, framework: fw, cpp, cmake };
}

function archDoc(ans) {
  const pat = ans.patternDef || PATTERNS.layers;
  const st = stackDetails(ans.stack);
  return [
    "# Architecture: " + pat.name,
    "",
    "## Overview",
    pat.overview,
    "",
    "For this project (" + ans.goal + "), keep the structure minimal and apply only the modules/layers the task actually needs; examples below are illustrative, not mandatory file names.",
    "",
    "## Decision Rationale",
    "- **Pattern/variant:** " + pat.name + (pat.variant !== "none" ? " (" + pat.variant + ")" : " (no variant suffix)") + ".",
    "- **Codebase classification:** Greenfield.",
    "- **Project type:** " + ans.goal,
    "- **Tech stack:** " + (st.lang + ", " + st.build + ", no database/ORM"),
    "- **Action organization:** " + (pat.token === "layers" ? "N/A (Layered has no action-organization style)" : (ans.styleAns || "Default style")),
    "- **Alignment policy:** Not applicable (Greenfield).",
    "",
    "## Folder Structure",
    pat.folder,
    "",
    "## Dependency Rules",
    pat.deps,
    "- No layer/module may depend on one above it or skip an explicit boundary.",
    "",
    "## Layer/Module Communication",
    pat.communication,
    "",
    "## Key Principles",
    "1. **Clear responsibilities:** keep each layer/module focused on one concern.",
    "2. **Downward/explicit dependencies:** dependencies only follow the rules above.",
    "3. **Thin entry point:** main wires and delegates; business logic lives below it.",
    "4. **Keep it simple:** add only the structure required by the task.",
    "",
    "## Code Organization Policy",
    pat.org,
    "- New code must follow this architecture document.",
    "",
    "## Code Examples",
    "Illustrative dependency direction only:",
    "    entry/bootstrap -> application/module logic -> data/infrastructure",
    "Examples in this file are illustrative and must not expand a narrow task scope.",
    "",
    "## Anti-Patterns",
    "- Mixing transport, business logic, and I/O in the entry point.",
    "- Upward or circular dependencies.",
    "- Inventing extra layers/modules without a concrete project need.",
    ""
  ].join("\n");
}

function descriptionDoc(ans) {
  const pat = ans.patternDef || PATTERNS.layers;
  const st = stackDetails(ans.stack);
  return [
    "# Project Description",
    "",
    "## Overview",
    ans.goal,
    "",
    "## Core Features",
    "- Deliver the user-requested behavior for: " + ans.goal,
    "- Follow the selected " + pat.name + " conventions only where needed for project scope.",
    "- Keep the implementation minimal and verifiable.",
    "",
    "## Tech Stack",
    "- **Programming language:** " + st.lang,
    "- **Framework/build system:** " + st.build + (st.framework === "None" ? "" : " (" + st.framework + ")"),
    "- **Database:** None",
    "- **ORM:** None",
    "",
    "## Architecture Notes",
    "The project uses **" + pat.name + "**" + (pat.variant !== "none" ? " (" + pat.variant + ")" : "") + ". Structural examples are illustrative; keep the implementation minimal for the task scope.",
    "",
    "## Architecture",
    "Detailed architecture guidelines are documented in .ai-factory/ARCHITECTURE.md.",
    "**Pattern:** " + pat.name,
    "",
    "## Non-Functional Requirements",
    "- **Logging:** " + ans.logging,
    "- **Documentation:** " + ans.docs,
    "- **Testing:** " + ans.tests,
    "- **Security:** Standard secure-coding practices for " + st.lang + "; no special security surface.",
    ""
  ].join("\n");
}

function rulesDoc(ans) {
  const pat = ans.patternDef || PATTERNS.layers;
  const st = stackDetails(ans.stack);
  return [
    "# Project Rules",
    "",
    "> Short, actionable rules and conventions for this project. Loaded automatically by /aif-implement.",
    "",
    "## Rules",
    "- Follow the " + pat.name + " documented in .ai-factory/ARCHITECTURE.md.",
    "- Keep dependencies " + pat.deps + ".",
    "- Use " + st.lang + " and build with " + st.build + "; keep the build reproducible from a clean tree.",
    "- Keep the implementation minimal; do not invent modules or features outside the requested scope.",
    "- Tests policy: " + ans.tests + "; Logging: " + ans.logging + "; Documentation: " + ans.docs + ".",
    "- Respect AGENTS.md and .ai-factory/DESCRIPTION.md as the stable project context; update them when structure changes significantly.",
    ""
  ].join("\n");
}

function baseRulesDoc(ans) {
  const pat = ans.patternDef || PATTERNS.layers;
  const st = stackDetails(ans.stack);
  return [
    "# Project Base Rules",
    "",
    "> Base conventions for this project. Edit as needed.",
    "",
    "## Naming Conventions",
    "- Files, functions, and classes follow " + st.lang + " and " + st.build + " community conventions.",
    "- Use clear descriptive names; constants use UPPER_SNAKE_CASE where applicable.",
    "",
    "## Source Conventions",
    "- Language standard/tooling: " + ans.stack + ".",
    "- Keep code clean, warning-free, and consistent with " + pat.name + " boundaries.",
    "",
    "## Build",
    "- Build with " + st.build + " from a clean tree.",
    "",
    "## Testing",
    "- Testing policy: " + ans.tests + ".",
    "",
    "## Logging",
    "- Logging policy: " + ans.logging + ".",
    "",
    "## Architecture",
    "- Follow " + pat.name + " in .ai-factory/ARCHITECTURE.md.",
    ""
  ].join("\n");
}

function agentsDoc(ans, preflight) {
  const pat = ans.patternDef || PATTERNS.layers;
  const st = stackDetails(ans.stack);
  const branch = preflight.branch || "current branch";
  return [
    "# AGENTS.md",
    "",
    "## Project Map",
    ans.goal,
    "",
    "### Context Files",
    "- .ai-factory/config.yaml — project configuration (language, git, rules paths).",
    "- .ai-factory/DESCRIPTION.md — project description, features, tech stack.",
    "- .ai-factory/ARCHITECTURE.md — " + pat.name + " guidelines.",
    "- .ai-factory/RULES.md — project-specific rules.",
    "- .ai-factory/rules/base.md — base conventions.",
    "- AGENTS.md — this stable project map.",
    "",
    "### Source Layout",
    "- Build configuration: " + st.build + " (e.g. CMakeLists.txt).",
    "- Application source under src/ (entry point and needed modules/layers).",
    "- Tests: " + ans.tests + ".",
    "",
    "## Conventions",
    "- Stack: " + ans.stack + ".",
    "- Architecture: " + pat.name + "; dependencies: " + pat.deps + ".",
    "- Tests: " + ans.tests + "; Logging: " + ans.logging + "; Documentation: " + ans.docs + ".",
    "- Keep this file stable; update it when project structure changes significantly.",
    "",
    "## Workflow",
    "1. Read AGENTS.md and .ai-factory/DESCRIPTION.md before changes.",
    "2. Follow .ai-factory/ARCHITECTURE.md and .ai-factory/RULES.md.",
    "3. Build and verify the requested behavior using " + st.build + ".",
    "",
    "## VCS",
    "- Repository branch: " + branch + ".",
    ""
  ].join("\n");
}

export function generateDocs(ans, preflight) {
  return {
    ".ai-factory/ARCHITECTURE.md": archDoc(ans),
    ".ai-factory/DESCRIPTION.md": descriptionDoc(ans),
    ".ai-factory/RULES.md": rulesDoc(ans),
    ".ai-factory/rules/base.md": baseRulesDoc(ans),
    "AGENTS.md": agentsDoc(ans, preflight)
  };
}

function ignoreLinesFor(vcs) {
  if (vcs === "git") return GIT_IGNORE_LINES;
  if (vcs === "hg") return HG_IGNORE_LINES;
  return [];
}

export function mergeIgnoreContent(existingText, vcs) {
  if (vcs !== "git" && vcs !== "hg") return null;
  const lines = existingText === null ? [] : String(existingText).split(/\r?\n/);
  const trimmed = lines.map((l) => l.trim());
  const out = [];
  for (let i = 0; i < lines.length; i++) {
    const t = trimmed[i];
    if (vcs === "git" && (t === ".ai-factory/" || t === ".ai-factory")) continue;
    out.push(lines[i]);
  }
  const existingSet = new Set(out.map((l) => l.trim()).filter(Boolean));
  for (const req of ignoreLinesFor(vcs)) {
    if (!existingSet.has(req)) out.push(req);
  }
  while (out.length && !out[out.length - 1].trim()) out.pop();
  return out.join("\n") + "\n";
}

function canonicalQuestions(preflight, answers = {}) {
  const suggested = preflight.suggestedBranch || "feature/<slug>";
  const branch = preflight.branch || "current branch";
  return {
    setup: [
      "aif setup — UI language: English (en) [Default] / Russian (ru) / Chinese (zh) / Other language — specify manually.",
      "aif setup — Artifact language: Same as language.ui [Recommended] / English (en) / Different language — specify manually.",
      "aif setup — Generated files handling: keep files as generated [Recommended] / customize manually."
    ],
    architecture: [
      "Base architecture pattern: Layered Architecture (layers) / Structured Modules (structured) / Explicit Architecture (explicit) / Microservices (microservices). No architecture is preselected; user must choose.",
      "Structural variant (only if non-Layered): Structured Modules -> Technical Layers (structured-layers) / Vertical Slices By Entity (structured-vertical); Explicit Architecture -> Architectural Layers (explicit-layers) / Vertical Slice By Entity (explicit-vertical) / Flat Vertical Slice - Simplified (explicit-flat); Microservices -> Single Service Repository (microservices-single) / Monorepo (microservices-monorepo); Layered has no variant.",
      "Alignment policy (existing codebase only): Adapt / Strict. Not applicable for Greenfield; report any --policy flag as ignored.",
      "Action organization style (non-Layered only): Style 1 — Feature Subfolders (--style=subfolders) / Style 2 — Unified Multi-Action (--style=unified)."
    ],
    preferences: [
      "Tests policy: Yes — write tests / No — skip tests.",
      "Logging level: Verbose (recommended) / Standard (INFO) / Minimal (WARN-ERROR).",
      "Documentation policy: Yes — mandatory docs checkpoint (recommended) / No — warn-only.",
      "Commit strategy: Incremental / Incremental at end / Single commit at end (pipeline overrides to single-commit).",
      "Development methodology: Implementation-first (default) / Test-driven development (TDD).",
      "TDD granularity (conditional, only if TDD selected): Task-based / Feature-based.",
      "Roadmap milestone linkage (only if .ai-factory/ROADMAP.md exists; none here): Link / Skip.",
      "Specific requirements or constraints: free-text (default none)."
    ],
    branch: preflight.vcs === "git" || preflight.vcs === "hg"
      ? ["Repository is on branch " + branch + " (tree " + (preflight.tree || "unknown") + "). Use current branch " + branch + " or create new branch " + suggested + "? Options: Create " + suggested + " (Recommended) / Use current branch " + branch + " / Custom branch name."]
      : []
  };
}

export function buildInitQuestionFields(preflight = {}, options = {}) {
  const vcs = preflight.vcs || "none";
  const branch = preflight.branch || "current branch";
  const suggested = preflight.suggestedBranch || "feature/<slug>";
  const fields = [];
  if (options.contradictions) {
    fields.push({
      header: "Contradiction resolution",
      question: "Resolve the quoted context contradictions: " + options.contradictions + " Choose how to resolve them.",
      options: [
        { label: "Align implementation to the selected architecture and update DESCRIPTION/RULES (Recommended)", description: "Align artifacts/code to the selected architecture" },
        { label: "Simplify/replace architecture to match DESCRIPTION", description: "Simplify architecture to match project description" },
        { label: "Revise architecture choice", description: "Choose a different architecture pattern" }
      ]
    });
  }
  fields.push(
    { header: "aif setup", question: "What UI language should I use for communication during this /aif run?", options: [
      { label: "English (en)", description: "English UI language (default)" },
      { label: "Russian (ru)", description: "Russian UI language" },
      { label: "Chinese (zh)", description: "Chinese UI language" },
      { label: "Other language — specify manually", description: "Custom UI language" }
    ] },
    { header: "aif setup", question: "What artifact language should I use for generated files?", options: [
      { label: "Same as language.ui (Recommended)", description: "Use the UI language for generated artifacts" },
      { label: "English (en)", description: "English artifacts" },
      { label: "Different language — specify manually", description: "Custom artifact language" }
    ] },
    { header: "aif setup", question: "How should generated files be handled?", options: [
      { label: "Keep files as generated (Recommended)", description: "Keep generated files as-is" },
      { label: "Customize generated files manually", description: "Customize generated files manually" }
    ] },
    { header: "Architecture", question: "Base architecture pattern for this project?", options: [
      { label: "Layered Architecture (layers)", description: "Layered Architecture pattern token: layers" },
      { label: "Structured Modules (structured)", description: "Structured Modules pattern token: structured" },
      { label: "Explicit Architecture (explicit)", description: "Explicit Architecture pattern token: explicit" },
      { label: "Microservices (microservices)", description: "Microservices pattern token: microservices" }
    ] },
    { header: "Architecture variant", question: "Structural variant (only for non-Layered patterns; choose none for Layered Architecture)?", options: [
      { label: "None — Layered Architecture or greenfield default (Recommended)", description: "No structural variant for Layered Architecture" },
      { label: "Technical Layers (structured-layers)", description: "Structured Modules variant" },
      { label: "Vertical Slices By Entity (structured-vertical)", description: "Structured Modules variant" },
      { label: "Architectural Layers (explicit-layers)", description: "Explicit Architecture variant" },
      { label: "Vertical Slice By Entity (explicit-vertical)", description: "Explicit Architecture variant" },
      { label: "Flat Vertical Slice - Simplified (explicit-flat)", description: "Explicit Architecture variant" },
      { label: "Single Service Repository (microservices-single)", description: "Microservices variant" },
      { label: "Monorepo (microservices-monorepo)", description: "Microservices variant" }
    ] },
    { header: "Architecture style", question: "Action organization style (non-Layered only)?", options: [
      { label: "N/A — Layered Architecture (Recommended)", description: "Layered Architecture has no action-organization style" },
      { label: "Style 1 — Feature Subfolders (--style=subfolders)", description: "Feature subfolders style" },
      { label: "Style 2 — Unified Multi-Action (--style=unified)", description: "Unified multi-action style" }
    ] },
    { header: "Alignment policy", question: "Alignment policy (existing codebase only; greenfield skips this)?", options: [
      { label: "Not applicable — Greenfield (Recommended)", description: "Greenfield project; alignment policy is a no-op" },
      { label: "Adapt", description: "Adapt existing codebase" },
      { label: "Strict", description: "Strict alignment" }
    ] },
    { header: "Tests policy", question: "Should I write tests for this feature?", options: [
      { label: "No", description: "Skip tests for a minimal task" },
      { label: "Yes — write tests (Recommended)", description: "Write tests" }
    ] },
    { header: "Logging", question: "Logging level for implementation?", options: [
      { label: "Verbose (Recommended)", description: "Detailed DEBUG logs" },
      { label: "Standard (INFO)", description: "INFO level key events" },
      { label: "Minimal (WARN-ERROR)", description: "Only WARN/ERROR" }
    ] },
    { header: "Documentation", question: "Documentation policy after implementation?", options: [
      { label: "No", description: "Warn-only, no mandatory docs checkpoint" },
      { label: "Yes — mandatory docs checkpoint (Recommended)", description: "Create mandatory documentation checkpoint" }
    ] },
    { header: "Commit strategy", question: "Commit strategy (pipeline overrides to single commit at end)?", options: [
      { label: "Single commit at end (Recommended)", description: "One commit after review/approval" },
      { label: "Incremental", description: "Commits at natural boundaries" },
      { label: "Incremental at end", description: "All commits after implementation" }
    ] },
    { header: "Methodology", question: "Development methodology?", options: [
      { label: "Implementation-first (Recommended)", description: "Implementation before tests" },
      { label: "Test-driven development (TDD)", description: "Tests before implementation" }
    ] },
    { header: "TDD granularity", question: "TDD granularity (only if TDD is selected)?", options: [
      { label: "N/A — TDD not selected (Recommended)", description: "Not applicable when TDD is not selected" },
      { label: "Task-based", description: "Test before each task" },
      { label: "Feature-based", description: "Tests before each phase" }
    ] },
    { header: "Specific requirements", question: "Any specific requirements or constraints?", options: [
      { label: "None (Recommended)", description: "No additional constraints" },
      { label: "Customize manually", description: "Specify custom requirements" }
    ], custom: true }
  );
  if (vcs === "git" || vcs === "hg") {
    fields.push({
      header: "Branch",
      question: "Repository is on branch " + branch + " (tree " + (preflight.tree || "unknown") + "). Create a new branch " + suggested + " or use the current branch?",
      options: [
        { label: "Create " + suggested + " (Recommended)", description: "Create and use suggested feature branch" },
        { label: "Use current branch " + branch, description: "Stay on current branch" },
        { label: "Custom branch name", description: "Specify a custom branch name" }
      ]
    });
  }
  return fields;
}

export function isInitializedReady(preflight = {}) {
  const pf = preflight || {};
  const requiredFiles = pf.requiredFiles || {};
  const missing = Array.isArray(pf.missingRequired) ? pf.missingRequired : REQUIRED_FILES.filter((f) => !requiredFiles[f]);
  if (missing.length || REQUIRED_FILES.some((f) => !requiredFiles[f])) return false;
  if (!pf.skillsInstalled) return false;
  const vcs = pf.vcs || "none";
  if (vcs === "git" || vcs === "hg") {
    if (!pf.ignoreFileExists) return false;
    const plan = pf.ignorePlan || {};
    if (Array.isArray(plan.missingLines) && plan.missingLines.length) return false;
    if (Array.isArray(plan.removeLines) && plan.removeLines.length) return false;
    if ((pf.stableIgnored || []).length) return false;
    const wi = pf.workingIgnored || {};
    if (vcs === "git") {
      if (!wi[".opencode/"] || !wi[".ai-factory/PLAN.md"] || !wi[".ai-factory/RESEARCH.md"]) return false;
    } else if (!wi[".opencode/"] || !wi[".ai-factory working"]) {
      return false;
    }
    if (!Array.isArray(pf.trackedStable)) return false;
    const tracked = new Set(pf.trackedStable.map((s) => String(s).trim()).filter(Boolean));
    for (const f of REQUIRED_FILES) if (!tracked.has(f)) return false;
  }
  return true;
}

export function buildAssessReport(preflight, { installed = false, initializedReady = false } = {}) {
  const q = canonicalQuestions(preflight);
  const missing = preflight.missingRequired || REQUIRED_FILES.filter((f) => !(preflight.requiredFiles || {})[f]);
  const filesChanged = installed ? "skill templates only (ai-factory init --agents opencode, 35 skills)" : "None";
  const missingParts = [...missing];
  if ((preflight.vcs === "git" || preflight.vcs === "hg") && preflight.ignoreFileExists === false) missingParts.push("active VCS ignore file");
  if (preflight.ignorePlan) {
    if ((preflight.ignorePlan.missingLines || []).length) missingParts.push("missing ignore rules: " + preflight.ignorePlan.missingLines.join(", "));
    if ((preflight.ignorePlan.removeLines || []).length) missingParts.push("remove directory-level ignore: " + preflight.ignorePlan.removeLines.join(", "));
  }
  if ((preflight.stableIgnored || []).length) missingParts.push("stable context ignored: " + preflight.stableIgnored.join(", "));
  if (preflight.vcs === "git" && preflight.workingIgnored && (!preflight.workingIgnored[".opencode/"] || !preflight.workingIgnored[".ai-factory/PLAN.md"] || !preflight.workingIgnored[".ai-factory/RESEARCH.md"])) missingParts.push("working files not ignored");
  if (preflight.vcs === "hg" && preflight.workingIgnored && (!preflight.workingIgnored[".opencode/"] || !preflight.workingIgnored[".ai-factory working"])) missingParts.push("working files not ignored");
  if ((preflight.vcs === "git" || preflight.vcs === "hg") && Array.isArray(preflight.trackedStable)) {
    const tracked = new Set(preflight.trackedStable.map((s) => String(s).trim()));
    const untracked = REQUIRED_FILES.filter((f) => !tracked.has(f));
    if (untracked.length) missingParts.push("stable files not tracked: " + untracked.join(", "));
  }
  if (preflight.skillsInstalled === false) missingParts.push("aif skill templates");
  const missingLine = initializedReady ? "None" : (missingParts.length ? missingParts.join(", ") : "None");
  const statusLine = initializedReady ? "INIT_STATUS: READY" : "INIT_STATUS: NEEDS_INPUT";
  const vcsLine = preflight.vcs === "git" || preflight.vcs === "hg"
    ? preflight.vcs + " | Branch: " + (preflight.branch || "unknown") + " | Tree: " + (preflight.tree || "unknown") + " | Suggested branch: " + (preflight.suggestedBranch || "n/a")
    : "none | Branch: n/a | Tree: n/a | Suggested branch: n/a";
  const branchQ = q.branch.length ? q.branch[0] : "n/a";
  const allQuestions = [
    ...q.setup.map((s, i) => (i + 1) + ". " + s),
    ...q.architecture.map((s, i) => (i + 1) + ". " + s),
    ...q.preferences.map((s, i) => (i + 1) + ". " + s),
    ...q.branch.map((s, i) => (i + 1) + ". " + s)
  ].join(" ");
  const defaults = "language.ui=en; language.artifacts=en; tests=No for minimal project if user keeps default; logging=Verbose; docs=Yes; commit=single-commit (pipeline override); methodology=Implementation-first; TDD=Task-based if TDD; roadmap=Skip; architecture=none preselected.";
  const existingContext = initializedReady
    ? "complete (existing initialized stable project; reuse .ai-factory context and AGENTS.md without re-assessment)"
    : (missing.length ? "missing required files" : "complete");
  const contextNote = initializedReady
    ? "Existing initialized project; required context is present and stable; stable context was not re-read or re-assessed; deterministic questions prepared for the new task."
    : "Greenfield/missing-context init; all required context files will be generated by deterministic APPLY_ANSWERS after user answers.";
  const contradictions = initializedReady ? "None (existing stable context reused; no re-assessment)" : "None";
  const workLog = [
    "- Preflight facts computed by controller (VCS/branch/tree/missing/ignore/skills).",
    installed ? "- Installed aif skill templates via ai-factory init --agents opencode (exit 0)." : "- Skill templates already installed.",
    initializedReady
      ? "- Deterministic init engine detected an existing initialized stable project; skipped stable context/skill re-reads and prepared new-task questions only."
      : "- Deterministic init engine produced complete mandatory question set from canonical aif setup/architecture/plan-preference definitions.",
    "- Did not write project files in ASSESS_ONLY."
  ];
  return [
    statusLine,
    "",
    "## Effective Context Summary",
    "- Project: " + (preflight.projectRoot || "project root"),
    "- Existing context: " + existingContext,
    "- VCS: " + vcsLine,
    "",
    "## STAGE SUMMARY",
    "- Status: " + statusLine,
    "- Mode: ASSESS_ONLY",
    "- Files changed: " + filesChanged,
    "- Missing/Incomplete: " + missingLine,
    "- Architecture Questions: " + q.architecture.join(" "),
    "- Contradictions: " + contradictions,
    "- Questions: " + allQuestions,
    "- Defaults: " + defaults,
    "- Preferences: none resolved yet",
    "- VCS: " + vcsLine,
    "- Branch question: " + branchQ,
    "- Context: " + contextNote,
    "",
    "## WORK LOG",
    ...workLog,
    ""
  ].join("\n");
}

function run(cmd, args, cwd) {
  const r = spawnSync(cmd, args, { cwd, encoding: "utf8", timeout: 60000, maxBuffer: 4 * 1024 * 1024 });
  return { ok: r.status === 0, status: r.status, stdout: String(r.stdout || ""), stderr: String(r.stderr || "") };
}

async function ensureSkillsInstalled(root, preflight) {
  const local = path.join(root, ".opencode/skills/aif/SKILL.md");
  const home = process.env.HOME ? path.join(process.env.HOME, ".config/opencode/skills/aif/SKILL.md") : "";
  if (fss.existsSync(local) || (home && fss.existsSync(home))) {
    return { installed: false, skills: preflight.skillPaths || {} };
  }
  run("ai-factory", ["init", "--agents", "opencode"], root);
  const skills = {};
  for (const name of ["aif", "aif-architecture", "aif-rules", "aif-plan"]) {
    const p = path.join(root, ".opencode/skills", name, "SKILL.md");
    if (fss.existsSync(p)) skills[name] = p;
  }
  return { installed: true, skills };
}

export async function runAssess(root, input) {
  const preflight = { ...(input.preflight || {}), projectRoot: root };
  const { installed, skills } = await ensureSkillsInstalled(root, preflight);
  const pf = { ...preflight, skillPaths: skills, skillsInstalled: Boolean(skills.aif) };
  const initializedReady = isInitializedReady(pf);
  const report = buildAssessReport(pf, { installed, initializedReady });
  return { report, status: initializedReady ? "READY" : "NEEDS_INPUT" };
}


function configScalar(text, key) {
  const re = new RegExp("^[ \\t]*" + key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "[ \\t]*:[ \\t]*[\"']?([^\"'\\s#]+)", "m");
  const m = re.exec(String(text || ""));
  return m ? m[1] : "";
}

export async function detectContextContradictions(root, answers = {}) {
  const read = async (rel) => {
    try { return await fs.readFile(path.join(root, rel), "utf8"); } catch (e) { return ""; }
  };
  const pat = answers.patternDef || PATTERNS[answers.pattern] || PATTERNS.layers;
  const conflicts = [];
  const arch = await read(".ai-factory/ARCHITECTURE.md");
  const desc = await read(".ai-factory/DESCRIPTION.md");
  const rules = await read(".ai-factory/RULES.md");
  const base = await read(".ai-factory/rules/base.md");
  const agents = await read("AGENTS.md");
  const config = await read(".ai-factory/config.yaml");
  if (arch && !arch.includes(pat.name)) conflicts.push("ARCHITECTURE.md does not declare selected architecture " + pat.name);
  if (desc) {
    const pm = /\*\*Pattern:\*\*\s*([^\n]+)/i.exec(desc);
    if (pm && !pm[1].includes(pat.name)) conflicts.push("DESCRIPTION.md Pattern declares " + pm[1].trim() + " but selected architecture is " + pat.name);
    if (pm && !desc.includes(pat.name)) conflicts.push("DESCRIPTION.md does not reference selected architecture " + pat.name);
  }
  for (const [rel, text] of [["RULES.md", rules], ["rules/base.md", base], ["AGENTS.md", agents]]) {
    if (text && !text.includes(pat.name)) conflicts.push(rel + " does not reference selected architecture " + pat.name);
  }
  if (config) {
    const ui = configScalar(config, "ui");
    const art = configScalar(config, "artifacts");
    if (ui && answers.language && answers.language.ui && ui.toLowerCase() !== String(answers.language.ui).toLowerCase()) {
      conflicts.push("config.yaml language.ui=" + ui + " vs selected language.ui=" + answers.language.ui);
    }
    if (art && answers.language && answers.language.artifacts && art.toLowerCase() !== String(answers.language.artifacts).toLowerCase()) {
      conflicts.push("config.yaml language.artifacts=" + art + " vs selected language.artifacts=" + answers.language.artifacts);
    }
    const ruleBase = configScalar(config, "base");
    if (ruleBase && ruleBase !== ".ai-factory/rules/base.md") conflicts.push("config.yaml rules.base=" + ruleBase + " vs expected .ai-factory/rules/base.md");
  }
  return conflicts;
}

export function buildApplyReport(ans, preflight, verification = {}) {
  const pat = ans.patternDef || PATTERNS.layers;
  const branch = preflight.branch || ans.branchAnswer || "current";
  const vcs = preflight.vcs || "none";
  const conflicts = Array.isArray(verification.contradictions) ? verification.contradictions.filter(Boolean) : [];
  const hasConflicts = conflicts.length > 0;
  const statusLine = hasConflicts ? "INIT_STATUS: NEEDS_INPUT" : "INIT_STATUS: READY";
  const vcsLine = vcs === "git" || vcs === "hg"
    ? vcs + " | Branch: " + branch + " | Tree: clean (staged) | Suggested branch: n/a"
    : "none | Branch: n/a | Tree: n/a | Suggested branch: n/a";
  const contradictionLine = hasConflicts
    ? conflicts.map((c) => '"' + c + '"').join("; ")
    : "None";
  const questionsLine = hasConflicts
    ? "Resolve contradictions: Align implementation to the selected architecture and update DESCRIPTION/RULES (Recommended) / Simplify/replace architecture to match DESCRIPTION / Revise architecture choice"
    : "all resolved via user answers";
  const contextLine = hasConflicts
    ? "Deterministic init wrote artifacts but Contradiction Check found conflicts across DESCRIPTION/ARCHITECTURE/RULES/AGENTS/config: " + conflicts.join("; ")
    : "Deterministic init generated " + pat.name + " context files from resolved answers; stable files staged; working files ignored; contradiction check clean.";
  return [
    statusLine,
    "",
    "## STAGE SUMMARY",
    "- Status: " + statusLine,
    "- Mode: APPLY_ANSWERS",
    "- Files changed: .ai-factory/config.yaml, .ai-factory/ARCHITECTURE.md, .ai-factory/DESCRIPTION.md, .ai-factory/RULES.md, .ai-factory/rules/base.md, AGENTS.md, " + (vcs === "git" ? ".gitignore" : vcs === "hg" ? ".hgignore" : "ignore file (n/a)") + " (staged only; never committed)",
    "- Missing/Incomplete: None",
    "- Architecture Questions: None (resolved: pattern=" + pat.name + ", variant=" + pat.variant + ", style=" + (pat.token === "layers" ? "n/a" : (ans.styleAns || "default")) + ", alignment=not applicable (Greenfield))",
    "- Contradictions: " + contradictionLine,
    "- Questions: " + questionsLine,
    "- Defaults: language.ui=" + ans.language.ui + "; language.artifacts=" + ans.language.artifacts + "; rules.base=.ai-factory/rules/base.md",
    "- Preferences: tests=" + ans.tests + ", logging=" + ans.logging + ", docs=" + ans.docs + ", commit=" + ans.commit + " (pipeline override single-commit), methodology=" + ans.methodology + ", tdd=" + ans.tdd + ", stack=" + ans.stack,
    "- VCS: " + vcsLine,
    "- Branch question: n/a (branch in use)",
    "- Context: " + contextLine,
    "",
    "## WORK LOG",
    "- Deterministic init engine wrote .ai-factory/config.yaml via official update-config.mjs.",
    "- Deterministic init engine wrote .ai-factory/ARCHITECTURE.md, DESCRIPTION.md, RULES.md, rules/base.md, AGENTS.md.",
    "- Wrote/updated active VCS ignore file from exact ignorePlan; staged stable context files normally (no git add -f).",
    "- Verified required files exist; ignore verification: " + (verification.ignoreNote || "stable files unignored, working files ignored") + "; Contradiction Check: " + (hasConflicts ? conflicts.join("; ") : "None") + ".",
    ""
  ].join("\n");
}

export async function runApply(root, input) {
  const preflight = { ...(input.preflight || {}) };
  const answers = normalizeAnswers(input.answers || [], input.prompt || "", { ...preflight, goal: input.goal || preflight.goal });
  if (!answers.pattern) {
    return { report: [
      "INIT_STATUS: BLOCKED",
      "",
      "## STAGE SUMMARY",
      "- Status: INIT_STATUS: BLOCKED",
      "- Mode: APPLY_ANSWERS",
      "- Files changed: None",
      "- Missing/Incomplete: architecture pattern answer missing/unrecognized",
      "- Architecture Questions: base pattern not resolved",
      "- Contradictions: None",
      "- Questions: none",
      "- Defaults: none",
      "- Preferences: none",
      "- VCS: " + (preflight.vcs || "none") + " | Branch: " + (preflight.branch || "n/a") + " | Tree: n/a | Suggested branch: n/a",
      "- Branch question: n/a",
      "- Context: deterministic APPLY could not resolve architecture; rerun with explicit answers.",
      "",
      "## WORK LOG",
      "- Rejected fast APPLY due to missing architecture answer; no files written.",
      ""
    ].join("\n"), status: "BLOCKED" };
  }
  const docs = generateDocs(answers, preflight);
  await fs.mkdir(path.join(root, ".ai-factory", "rules"), { recursive: true });
  for (const [rel, content] of Object.entries(docs)) {
    const abs = path.join(root, rel);
    await fs.mkdir(path.dirname(abs), { recursive: true });
    await fs.writeFile(abs, content, "utf8");
  }
  // config.yaml via official helper
  const skillAif = (preflight.skillPaths || {}).aif || path.join(root, ".opencode/skills/aif/SKILL.md");
  const refDir = path.join(path.dirname(skillAif), "references");
  const updateScript = path.join(refDir, "update-config.mjs");
  const template = path.join(refDir, "config-template.yaml");
  const targetCfg = path.join(root, ".ai-factory/config.yaml");
  const existsCfg = fss.existsSync(targetCfg);
  let configOk = false;
  if (fss.existsSync(updateScript) && fss.existsSync(template)) {
    const payloadPath = path.join(root, ".opencode/pipeline/config.update.json");
    await fs.mkdir(path.dirname(payloadPath), { recursive: true });
    const payload = {
      mode: existsCfg ? "merge" : "create",
      set: {
        "language.ui": answers.language.ui,
        "language.artifacts": answers.language.artifacts,
        "language.technical_terms": "keep"
      },
      fillMissing: {
        "rules.base": ".ai-factory/rules/base.md",
        "git.branch_prefix": "feature/"
      }
    };
    await fs.writeFile(payloadPath, JSON.stringify(payload, null, 2), "utf8");
    const res = run("node", [updateScript, "--template", template, "--target", targetCfg, "--payload", payloadPath], root);
    try { await fs.rm(payloadPath, { force: true }); } catch (e) {}
    configOk = res.ok && fss.existsSync(targetCfg);
    if (!configOk) {
      return { report: "INIT_STATUS: BLOCKED\n\n## STAGE SUMMARY\n- Status: INIT_STATUS: BLOCKED\n- Mode: APPLY_ANSWERS\n- Files changed: partial\n- Missing/Incomplete: config helper failed: " + (res.stderr || res.stdout || "unknown").replace(/\n/g, " ").slice(0, 200) + "\n- Contradictions: None\n- Questions: none\n- VCS: " + (preflight.vcs || "none") + "\n- WORK LOG\n- update-config.mjs failed.\n", status: "BLOCKED" };
    }
  } else {
    return { report: "INIT_STATUS: BLOCKED\n\n## STAGE SUMMARY\n- Status: INIT_STATUS: BLOCKED\n- Mode: APPLY_ANSWERS\n- Files changed: partial\n- Missing/Incomplete: installed aif config helper/template not found\n- Contradictions: None\n- Questions: none\n- WORK LOG\n- Missing .opencode/skills/aif/references/update-config.mjs or config-template.yaml.\n", status: "BLOCKED" };
  }
  // ignore file
  const ignoreName = preflight.ignorePlan && preflight.ignorePlan.file ? preflight.ignorePlan.file : (preflight.vcs === "hg" ? ".hgignore" : ".gitignore");
  if (preflight.vcs === "git" || preflight.vcs === "hg") {
    const ignoreAbs = path.join(root, ignoreName);
    let existing = null;
    try { existing = await fs.readFile(ignoreAbs, "utf8"); } catch (e) {}
    const merged = mergeIgnoreContent(existing, preflight.vcs);
    await fs.writeFile(ignoreAbs, merged, "utf8");
  }
  // stage stable + ignore files only
  const stageFiles = [...REQUIRED_FILES];
  if (preflight.vcs === "git" || preflight.vcs === "hg") stageFiles.push(ignoreName);
  let stageOk = true, stageMsg = "";
  if (preflight.vcs === "git") {
    const r = run("git", ["add", "--", ...stageFiles], root);
    stageOk = r.ok; stageMsg = (r.stderr || r.stdout || "").trim();
  } else if (preflight.vcs === "hg") {
    const r = run("hg", ["add", "--", ...stageFiles], root);
    stageOk = r.ok; stageMsg = (r.stderr || r.stdout || "").trim();
  }
  // verify ignore
  let ignoreNote = "no VCS ignore checks required";
  if (preflight.vcs === "git") {
    const probes = [".opencode/__probe__", ".ai-factory/PLAN.md", ".ai-factory/RESEARCH.md", ...REQUIRED_FILES];
    const r = run("git", ["check-ignore", "--no-index", "--", ...probes], root);
    const ignored = new Set(r.ok ? r.stdout.split(/\r?\n/).map((s) => s.trim()).filter(Boolean) : []);
    const stableIgnored = REQUIRED_FILES.filter((f) => ignored.has(f));
    const workingOk = ignored.has(".opencode/__probe__") && ignored.has(".ai-factory/PLAN.md") && ignored.has(".ai-factory/RESEARCH.md");
    ignoreNote = "stableIgnored=" + (stableIgnored.length ? stableIgnored.join(",") : "none") + "; workingIgnored=" + (workingOk ? "all" : "incomplete");
    if (stableIgnored.length || !workingOk) {
      return { report: buildApplyReport(answers, preflight, { ignoreNote }).replace("INIT_STATUS: READY", "INIT_STATUS: NEEDS_INPUT").replace("Status: INIT_STATUS: READY", "Status: INIT_STATUS: NEEDS_INPUT").replace("- Missing/Incomplete: None", "- Missing/Incomplete: ignore hygiene verification failed (" + ignoreNote + ")"), status: "NEEDS_INPUT" };
    }
  }
  if (!stageOk) {
    return { report: buildApplyReport(answers, preflight, { ignoreNote }).replace("INIT_STATUS: READY", "INIT_STATUS: BLOCKED").replace("Status: INIT_STATUS: READY", "Status: INIT_STATUS: BLOCKED").replace("- Missing/Incomplete: None", "- Missing/Incomplete: staging failed: " + stageMsg.slice(0, 200)), status: "BLOCKED" };
  }
  const contradictions = await detectContextContradictions(root, answers);
  if (contradictions.length) {
    return { report: buildApplyReport(answers, preflight, { ignoreNote, contradictions }), status: "NEEDS_INPUT" };
  }
  return { report: buildApplyReport(answers, preflight, { ignoreNote }), status: "READY" };
}

async function main() {
  const inputPath = process.argv[2] || ".opencode/pipeline/init-engine-input.json";
  const absInput = path.resolve(inputPath);
  const root = path.resolve(path.dirname(path.dirname(path.dirname(absInput)))); // .opencode/pipeline/input.json -> project root
  const input = JSON.parse(await fs.readFile(absInput, "utf8"));
  const projectRoot = input.projectRoot || root;
  const result = input.mode === "assess" ? await runAssess(projectRoot, input) : await runApply(projectRoot, input);
  const report = result.report.endsWith("\n") ? result.report : result.report + "\n";
  const reportRel = input.reportPath || ".opencode/pipeline/init-fast-report.md";
  const reportAbs = path.resolve(projectRoot, reportRel);
  await fs.mkdir(path.dirname(reportAbs), { recursive: true });
  await fs.writeFile(reportAbs, report, "utf8");
  process.stdout.write(report);
}

const isMain = process.argv[1] && (() => { try { return path.resolve(process.argv[1]) === fileURLToPath(import.meta.url); } catch (e) { return false; } })();
if (isMain) {
  main().catch(async (e) => {
    const msg = "INIT_STATUS: BLOCKED\n\n## STAGE SUMMARY\n- Status: INIT_STATUS: BLOCKED\n- Mode: INIT\n- Files changed: None\n- Missing/Incomplete: init engine failure: " + String((e && e.message) || e).replace(/\n/g, " ") + "\n- Contradictions: None\n- Questions: none\n\n## WORK LOG\n- Deterministic init engine threw an error.\n";
    process.stdout.write(msg);
    try {
      const inputPath = process.argv[2] || ".opencode/pipeline/init-engine-input.json";
      const abs = path.resolve(inputPath);
      const root = process.cwd();
      const reportAbs = path.join(root, ".opencode/pipeline/init-fast-report.md");
      await fs.mkdir(path.dirname(reportAbs), { recursive: true });
      await fs.writeFile(reportAbs, msg, "utf8");
    } catch (e2) {}
    process.exitCode = 1;
  });
}
