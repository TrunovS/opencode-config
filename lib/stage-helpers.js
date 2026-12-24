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
  parts.push("Follow the planner contract: write .ai-factory/PLAN.md only; contract sections 1-5, compact STAGE SUMMARY, exactly one WORK LOG, final PLAN_READY: PROCEED_TO_IMPLEMENT. Do NOT re-read project context/research files; use the excerpts below. Scope fidelity wins: ARCHITECTURE.md examples are illustrative; for simple minimal tasks plan the minimal hello-world layout. If an existing .gitignore/.hgignore is included below, list it as Modify (append build/ or needed patterns), never Create/overwrite existing ignore rules.");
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

export function summarizeReviewFacts({ statusLines, changedFiles, planFiles, ignore, verifyScript, branch }) {
  return {
    branch: branch || null,
    statusLines: (statusLines || []).slice(0, 40),
    changedFiles: (changedFiles || []).slice(0, 60),
    planFiles: (planFiles || []).slice(0, 60),
    unplannedFiles: (changedFiles || []).filter((f) => !(planFiles || []).some((p) => f === p || f.endsWith("/" + p) || p.endsWith("/" + f))).slice(0, 40),
    ignore: ignore || null,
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
