// Deterministic helpers for non-init pipeline stages: briefs, verification runner, review facts.
import crypto from "node:crypto";

export function extractResearchActive(researchText) {
  if (!researchText) return null;
  const markers = /<!-- aif:active-summary:start -->([\s\S]*?)<!-- aif:active-summary:end -->/.exec(researchText);
  if (!markers) return null;
  const normalized = markers[1].replace(/<!--[\s\S]*?-->/g, "").split(/\r?\n/).map((line) => line.replace(/[ \t]+$/, "")).join("\n").replace(/\n+$/, "") + "\n";
  const sha256 = crypto.createHash("sha256").update(normalized, "utf8").digest("hex");
  const updated = ((researchText.match(/^Updated:\s*(.*)$/m) || [])[1] || "").trim();
  return { updated, sha256, summary: normalized };
}

export function compactConfig(yamlText) {
  if (!yamlText) return "";
  const lines = String(yamlText).split(/\r?\n/).filter((line) => {
    const t = line.trim();
    return Boolean(t) && !t.startsWith("#");
  });
  return lines.join("\n").slice(0, 4000);
}

export function parseVerificationCommands(planText) {
  const text = String(planText || "");
  const commands = [];
  const headingRe = /^#{2,4}\s*Verification Commands\b[^\n]*$/im;
  const m = headingRe.exec(text);
  if (m) {
    const rest = text.slice(m.index + m[0].length);
    const fenceRe = new RegExp(String.fromCharCode(96, 96, 96) + "[a-zA-Z0-9_-]*\\r?\\n([\\s\\S]*?)" + String.fromCharCode(96, 96, 96));
    const fence = fenceRe.exec(rest);
    if (fence) {
      for (let line of fence[1].split(/\r?\n/)) {
        line = line.trim();
        if (!line) continue;
        if (line.startsWith("$ ")) line = line.slice(2).trim();
        if (line.startsWith("#")) continue;
        if (line) commands.push(line);
      }
    }
  }
  return Array.from(new Set(commands));
}

export function stripTestCommands(commands) {
  return Array.from(new Set((commands || []).map((c) => String(c || "").trim()).filter(Boolean)));
}

export function buildVerifyScript(commands) {
  const cmds = stripTestCommands(commands);
  if (!cmds.length) return "";
  return [
    "// Auto-generated deterministic verification runner for implementer/reviewer.",
    "import { spawnSync } from 'node:child_process';",
    "import fs from 'node:fs';",
    "const commands = " + JSON.stringify(cmds, null, 2) + ";",
    "const results = [];",
    "for (const command of commands) {",
    "  const r = spawnSync('bash', ['-lc', command], { cwd: process.cwd(), encoding: 'utf8', timeout: 240000, maxBuffer: 6 * 1024 * 1024 });",
    "  results.push({ command, exitCode: r.status === null ? 1 : r.status, stdout: String(r.stdout || ''), stderr: String(r.stderr || '') });",
    "}",
    "const ok = results.every((r) => r.exitCode === 0);",
    "const report = { ok, results };",
    "try {",
    "  fs.mkdirSync('.opencode/pipeline', { recursive: true });",
    "  fs.writeFileSync('.opencode/pipeline/verify-report.json', JSON.stringify(report, null, 2), 'utf8');",
    "  const lines = ['# Verification Report', '', 'Overall: ' + (ok ? 'PASS' : 'FAIL')];",
    "  for (const r of results) { lines.push('', '## Command: ' + r.command, 'Exit code: ' + r.exitCode); if (r.stdout) lines.push('Stdout:\\n' + r.stdout); if (r.stderr) lines.push('Stderr:\\n' + r.stderr); }",
    "  fs.writeFileSync('.opencode/pipeline/verify-report.md', lines.join('\\n') + '\\n', 'utf8');",
    "} catch (e) {}",
    "const compact = { ok, results: results.map((r) => ({ command: r.command, exitCode: r.exitCode, stdout: r.stdout.slice(0, 4000), stderr: r.stderr.slice(0, 2000) })) };",
    "process.stdout.write(JSON.stringify(compact, null, 2) + '\\n');",
    "process.exitCode = ok ? 0 : 1;",
    ""
  ].join("\n");
}

export function buildResearcherBrief({ goal, contextFiles, skillPath, policyHints }) {
  const caps = {
    ".ai-factory/DESCRIPTION.md": 700,
    ".ai-factory/ARCHITECTURE.md": 500,
    ".ai-factory/RULES.md": 450,
    ".ai-factory/rules/base.md": 350,
    "AGENTS.md": 350
  };
  const parts = [];
  parts.push("# RESEARCHER BRIEF (inline authoritative; do NOT read this file, AGENTS.md, config, or context files)");
  parts.push("Goal: " + (goal || "See task prompt."));
  if (policyHints) parts.push("Policy hints:\n" + policyHints);
  parts.push("HARD WORKFLOW (max 3 model calls): Call 1 = ONE execute call that batches all local read-only probes (e.g. tool versions) plus all 1-2 tools.websearch calls in parallel; no file reads. Call 2 = write .ai-factory/RESEARCH.md ONCE with the final correct timestamp (never rewrite/edit timestamp). Call 3 = final compact STAGE SUMMARY + WORK LOG only. Do not load or dump skill docs.");
  parts.push("LIGHTWEIGHT TIER for simple/greenfield/low-uncertainty tasks: RESEARCH.md <= 350-450 words (~650-750 output tokens max); 2-3 one-line options only, no code examples/tutorials; no doc fetch unless snippets are insufficient; final report <= 120-150 tokens. Write concise bullets, not essays.");
  if (skillPath) parts.push("Skill source path if absolutely needed: " + skillPath);
  for (const [rel, content] of Object.entries(contextFiles || {})) {
    if (!content || !String(content).trim()) continue;
    if (rel === ".gitignore" || rel === ".hgignore") continue;
    const cap = caps[rel] || 400;
    parts.push("## " + rel + "\n" + String(content).trim().slice(0, cap));
  }
  return parts.join("\n\n") + "\n";
}

export function buildPlannerBrief({ goal, contextFiles, configYaml, researchText, researchMetadata, policyHints }) {
  const parts = [];
  parts.push("# PLANNER BRIEF (controller-generated, read ONCE)");
  parts.push("Goal: " + (goal || "See task prompt."));
  if (policyHints) parts.push("Policy hints:\n" + policyHints);
  parts.push("Follow the planner contract: write .ai-factory/PLAN.md only; contract sections 1-5, compact STAGE SUMMARY, exactly one WORK LOG, final PLAN_READY: PROCEED_TO_IMPLEMENT. Do NOT re-read project context/research files; use the excerpts below. Scope fidelity wins: ARCHITECTURE.md examples are illustrative; for simple minimal tasks plan the minimal hello-world layout. If an existing .gitignore/.hgignore is included below, list it as Modify (append build/ or needed patterns), never Create/overwrite existing ignore rules. Mercurial .hgignore uses regex syntax by default: never plan bare glob patterns like *.o or *.a unless syntax: glob is already declared; use valid regex such as (^|/)build/, \.o$, \.a$.");
  if (researchMetadata) {
    parts.push("## Research Metadata\nSource: .ai-factory/RESEARCH.md (Active Summary, Updated: " + researchMetadata.updated + ", SHA256: " + researchMetadata.sha256 + ")");
  }
  if (researchText) {
    const active = extractResearchActive(researchText);
    parts.push("## Research Active Summary\n" + (active ? active.summary : String(researchText).slice(0, 6000)));
  }
  if (configYaml) parts.push("## Active Config Keys\n" + compactConfig(configYaml));
  for (const [rel, content] of Object.entries(contextFiles || {})) {
    if (!content || !String(content).trim()) continue;
    parts.push("## " + rel + "\n" + String(content).trim().slice(0, 8000));
  }
  parts.push("## Required Verification Commands block\nIn .ai-factory/PLAN.md under Acceptance Criteria, include a heading '## Verification Commands' followed by one fenced sh code block containing the exact build + concrete run-check commands, one command per line, no placeholders.");
  return parts.join("\n\n") + "\n";
}

export function summarizeReviewFacts({ statusLines, changedFiles, planFiles, ignore, verifyScript, branch, vcsStatusError = "" }) {
  return {
    branch: branch || null,
    statusLines: (statusLines || []).slice(0, 40),
    changedFiles: (changedFiles || []).slice(0, 60),
    planFiles: (planFiles || []).slice(0, 60),
    unplannedFiles: (changedFiles || []).filter((f) => !(planFiles || []).some((p) => f === p || f.endsWith("/" + p) || p.endsWith("/" + f))).slice(0, 40),
    ignore: ignore || null,
    vcsStatusError: vcsStatusError || null,
    verifyScript: verifyScript || null
  };
}

export function extractPlanFileList(planText) {
  const out = [];
  const text = String(planText || "");
  const m = /^#{2,4}\s*(?:\d+[.)]\s*)?Files to Create\/Modify\b[^\n]*$/im.exec(text);
  let scope = text;
  if (m) {
    const rest = text.slice(m.index + m[0].length);
    const next = /\n#{2,4}\s/.exec(rest);
    scope = next ? rest.slice(0, next.index) : rest;
  }
  const tick = String.fromCharCode(96);
  const re = new RegExp(tick + "([A-Za-z0-9_.\\-\\/]+\\.[A-Za-z0-9]+)" + tick, "g");
  let mm;
  while ((mm = re.exec(scope)) !== null) out.push(mm[1]);
  return Array.from(new Set(out));
}

const CLARIFICATION_STOPWORDS = new Set([
  "option", "options", "recommended", "recommend", "recommendation", "candidate", "candidates",
  "the", "and", "for", "with", "from", "using", "use", "into", "over", "via", "that", "this",
  "vs", "versus", "either", "other", "another", "alternatives", "alternative", "technical",
  "question", "questions", "open", "user", "decision", "should", "could", "would", "which",
  "what", "when", "where", "whether", "choose", "chosen", "please", "above", "below", "none",
  "not", "but", "also", "only", "than", "then", "there", "their", "its", "your", "you",
  "can", "may", "must", "will", "about", "between", "based", "such", "all", "any", "each",
  "prefer", "preferred", "default", "defaults", "one", "two", "three"
]);

function normalizeClarificationText(text) {
  return String(text || "").toLowerCase().replace(/c\+\+/g, " cpp ").replace(/\s+/g, " ").trim();
}

function clarificationTokens(text) {
  const norm = normalizeClarificationText(text).replace(/[^a-z0-9+#._/ -]+/g, " ");
  return Array.from(new Set(norm.match(/[a-z0-9][a-z0-9+#._/-]*/g) || []))
    .filter((t) => t.length >= 3 && !/^\d+$/.test(t) && !CLARIFICATION_STOPWORDS.has(t));
}

function parseClarificationItems(value) {
  let v = String(value || "").replace(/\*\*|__/g, "").trim();
  if (!v) return [];
  if (/^(?:none|n\/a|no)(?:\b|[.)])/i.test(v)) return [];
  if (/^0(?:\b|\s|[,;:—-])/.test(v)) return [];
  v = v.replace(/^\d+\s*(?:[—–-]|:|\))\s*/, "").trim();
  let parts = [];
  if (v.includes(";")) parts = v.split(/\s*;\s*/);
  else if (v.includes(" | ")) parts = v.split(/\s*\|\s*/);
  else if (/,\s*\(?\d+[.)]\s/.test(v)) parts = v.split(/,\s*(?=\(?\d+[.)]\s)/);
  else if (/[.;]\s*\(?\d+\)/i.test(v) || /\s\d+[.)]\s/.test(v)) parts = v.split(/[.;]\s*(?=\(?\d+\)|\d+[.)])/);
  else parts = [v];
  return parts
    .map((x) => x.replace(/^\s*\(?\d+[.)]?\)?\s*/, "").replace(/\*\*|__/g, "").trim())
    .filter((x) => x && !/^(?:none|n\/a|no)$/i.test(x));
}

function clarificationSummaryValue(summaryText, labelPattern) {
  const text = String(summaryText || "").replace(/\*\*|__/g, "");
  const re = new RegExp("(?:^|\\n)[ \\t]*(?:[-*+][ \\t]+)?(?:" + labelPattern + ")[ \\t]*:[ \\t]*([^\\n]*)", "i");
  const m = re.exec(text);
  return m ? m[1].trim() : "";
}

function parseResearchClarificationSection(researchText, headingRe) {
  const text = String(researchText || "");
  const m = headingRe.exec(text);
  if (!m) return [];
  const rest = text.slice(m.index + m[0].length);
  const next = /\n#{1,6}[ \t]+/.exec(rest);
  const body = next ? rest.slice(0, next.index) : rest;
  const lines = body.split(/\r?\n/);
  const numbered = [];
  for (const line of lines) {
    const mm = /^\s*(?:\d+[.)]|[-*+])\s+(.+)$/.exec(line);
    if (mm) numbered.push(mm[1].replace(/\*\*|__/g, "").trim());
  }
  return numbered.filter((x) => x && !/^(?:none|n\/a)$/i.test(x));
}

export function extractResearchClarification(summaryText, researchText) {
  const summaryOptions = parseClarificationItems(clarificationSummaryValue(summaryText, "Options?"));
  const summaryOpen = parseClarificationItems(clarificationSummaryValue(summaryText, "Open(?:[ \\t]+Technical)?[ \\t]+Questions?"));
  const artifactOptions = parseResearchClarificationSection(researchText, /^#{1,6}[ \t]*Options for User Decision\b[^\n]*$/im);
  const artifactOpen = parseResearchClarificationSection(researchText, /^#{1,6}[ \t]*Open(?:[ \t]+Technical)?[ \t]+Questions\b[^\n]*$/im);
  const options = summaryOptions.length ? summaryOptions : (artifactOptions.length ? artifactOptions : []);
  const openQuestions = summaryOpen.length ? summaryOpen : (artifactOpen.length ? artifactOpen : []);
  return {
    options,
    openQuestions,
    needsClarification: options.length >= 2 || openQuestions.length > 0
  };
}

function missingClarificationItems(questionText, items) {
  const normalizedQuestion = normalizeClarificationText(questionText);
  const qTokens = new Set(clarificationTokens(questionText));
  const allTokens = (items || []).map((item) => clarificationTokens(item));
  const missing = [];
  (items || []).forEach((item, idx) => {
    const normItem = normalizeClarificationText(item);
    if (normItem && normalizedQuestion.includes(normItem)) return;
    const others = new Set();
    allTokens.forEach((tokens, j) => {
      if (j !== idx) tokens.forEach((t) => others.add(t));
    });
    const unique = allTokens[idx].filter((t) => !others.has(t));
    const required = unique.length ? unique : allTokens[idx];
    if (required.length && required.some((t) => qTokens.has(t))) return;
    missing.push(item);
  });
  return missing;
}

export function validateResearchClarificationQuestion(questions, clarification) {
  const clar = clarification || {};
  const options = Array.isArray(clar.options) ? clar.options : [];
  const openQuestions = Array.isArray(clar.openQuestions) ? clar.openQuestions : [];
  const summary = JSON.stringify(questions || []);
  const missing = [];
  if (options.length >= 2) missing.push(...missingClarificationItems(summary, options));
  if (openQuestions.length) missing.push(...missingClarificationItems(summary, openQuestions));
  return { ok: missing.length === 0, missing };
}

export function describeResearchClarification(clarification) {
  const clar = clarification || {};
  const parts = [];
  if ((clar.options || []).length) parts.push("Options: " + clar.options.join(" | "));
  if ((clar.openQuestions || []).length) parts.push("Open Questions: " + clar.openQuestions.join(" | "));
  return parts.join("; ");
}
