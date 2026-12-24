// Deterministic pipeline controller: runs stages via subagent sessions, composes
// Stage Summaries/artifacts itself, and enforces stage/research/init/preferences/commit gates.
import fsp from "node:fs/promises";
import pathmod from "node:path";
import crypto from "node:crypto";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { extractResearchActive, parseVerificationCommands, buildVerifyScript, buildResearcherBrief, buildPlannerBrief, summarizeReviewFacts, extractPlanFileList } from "../lib/stage-helpers.js";
import { buildInitQuestionFields } from "../lib/init-engine.js";

const STAGES = ["init", "researcher", "planner", "implementer", "reviewer"];
const states = new Map();
const summaryStart = /(?:^|\n)[ \t]*(?:[-*+][ \t]+)?(?:#{1,6}[ \t]*)?(?:\*\*|__)?(?:\d+[.)][ \t]*)?STAGE SUMMARY\b(?:\*\*|__)?[ \t]*:?[ \t]*(?:\*\*|__)?[ \t]*:?[ \t]*(?:\n|$)/i;
const workLogStart = /(?:^|\n)[ \t]*(?:[-*+][ \t]+)?(?:#{1,6}[ \t]*)?(?:\*\*|__)?(?:\d+[.)][ \t]*)?WORK\s+LOG\b[^\n]*(?:\n|$)/i;

function getState(sessionID) {
  let s = states.get(sessionID);
  if (!s) {
    s = {
      initSeen: false,
      initStatus: "",
      initNeedsApply: false,
      initApplyDone: false,
      initApplyAttempted: false,
      initArchitecturePending: false,
      initArchitectureAsked: false,
      initContradictionPending: false,
      initContradictionAsked: false,
      initPreferencesPending: false,
      initPreferencesAsked: false,
      researchDecision: "",
      researchCompleted: false,
      planReady: false,
      implementCompleted: false,
      reviewCompleted: false,
      reviewApproved: false,
      reviewFixPending: false,
      reviewRereviewPending: false,
      commitApproved: false,
      initAnswers: [],
      initGoal: "",
      initPreflight: null,
      initContradictions: "",
      initInjectedQuestions: null
    };
    states.set(sessionID, s);
  }
  return s;
}

function contentText(value) {
  if (typeof value === "string") return value;
  if (!value || typeof value !== "object") return "";
  if (Array.isArray(value)) return value.map(contentText).filter(Boolean).join("\n");
  if (typeof value.text === "string") return value.text;
  if (typeof value.value === "string") return value.value;
  if (Array.isArray(value.content)) return contentText(value.content);
  return "";
}

function resultText(result) {
  if (!result || typeof result !== "object") return "";
  if (Array.isArray(result.content)) return contentText(result.content);
  if (Array.isArray(result.output?.content)) return contentText(result.output.content);
  if (typeof result.output?.output === "string") return result.output.output;
  return contentText(result);
}

function extractMessages(raw) {
  if (Array.isArray(raw)) return raw;
  if (raw && Array.isArray(raw.data)) return raw.data;
  return [];
}

function lastAssistantText(messages) {
  const list = Array.isArray(messages) ? messages : [];
  for (let i = list.length - 1; i >= 0; i--) {
    const m = list[i];
    if (!m || typeof m !== "object") continue;
    const role = String(m.type || m.role || "").toLowerCase();
    if (role !== "assistant") continue;
    const content = m.content;
    if (typeof content === "string" && content.trim()) return content;
    if (Array.isArray(content)) {
      const texts = content.filter(p => p && p.type === "text" && typeof p.text === "string").map(p => p.text);
      const joined = texts.join("\n").trim();
      if (joined) return joined;
    }
  }
  return "";
}

function parseSummaryParts(text) {
  let summaryBody = "";
  let workLogBody = "";
  const summaryMatch = summaryStart.exec(text);
  if (summaryMatch) {
    const rest = text.slice(summaryMatch.index + summaryMatch[0].length);
    const work = workLogStart.exec(rest);
    summaryBody = (work ? rest.slice(0, work.index) : rest).trim();
    if (work) workLogBody = rest.slice(work.index + work[0].length).trim();
  } else {
    summaryBody = "(STAGE SUMMARY missing from stage result; see full report)";
    const work = workLogStart.exec(text);
    if (work) workLogBody = text.slice(work.index + work[0].length).trim();
  }
  if (!summaryBody) summaryBody = "(STAGE SUMMARY missing from stage result; see full report)";
  workLogBody = workLogBody.replace(/<system-conclusion>[\s\S]*$/i, "").trim();
  return { summaryBody, workLogBody, hasSummary: Boolean(summaryMatch) };
}

function summaryStatus(summary) {
  const m = /^[ \t-]*Status\s*:\s*([^\n]+)/im.exec(summary || "");
  return m ? m[1].trim() : "";
}

function isNoneValue(value) {
  return /^(?:none|n\/a|no|no contradictions|resolved|none\.?)\b/i.test(String(value || "").trim());
}

function unresolvedContradictions(summary) {
  const text = String(summary || "");
  const line = /(?:^|\n)[ \t-]*(?:\*\*)?Contradictions?(?:\*\*)?\s*:\s*([^\n]*)/i.exec(text);
  if (line) {
    const val = line[1].trim();
    return val && !isNoneValue(val) ? val : "";
  }
  const heading = /(?:^|\n)[ \t]*(?:#{1,6}[ \t]*)?(?:\*\*)?Contradictions?(?:\*\*)?[ \t]*:?[ \t]*(?:\n|$)([\s\S]*?)(?=\n[ \t]*(?:#{1,6}[ \t]*)?(?:\*\*)?(?:STAGE SUMMARY|WORK LOG|Questions|Defaults)\b|$)/i.exec(text);
  if (heading) {
    const val = heading[1].trim();
    return val && !isNoneValue(val) ? val : "";
  }
  return "";
}

async function exists(p) {
  try { await fsp.access(p); return true; } catch (e) { return false; }
}

async function readIfExists(p) {
  try { return await fsp.readFile(p, "utf8"); } catch (e) { return null; }
}

async function removeIfExists(p) {
  try { await fsp.rm(p, { force: true }); } catch (e) {}
}

const INIT_REQUIRED_FILES = [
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

function buildIgnorePlan(vcs, existingText) {
  if (vcs !== "git" && vcs !== "hg") return null;
  const file = vcs === "git" ? ".gitignore" : ".hgignore";
  const requiredLines = vcs === "git" ? GIT_IGNORE_LINES : HG_IGNORE_LINES;
  const rawLines = String(existingText || "").split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
  const existing = new Set(rawLines);
  const missingLines = requiredLines.filter((l) => !existing.has(l));
  const removeLines = vcs === "git"
    ? Array.from(new Set(rawLines.filter((l) => l === ".ai-factory/" || l === ".ai-factory")))
    : [];
  return {
    file,
    exists: existingText !== null,
    mustNotUse: vcs === "git" ? ".ai-factory/" : null,
    requiredLines,
    missingLines,
    appendLines: missingLines,
    removeLines,
    verify: {
      stableMustBeUnignored: INIT_REQUIRED_FILES,
      workingMustBeIgnored: [".opencode/", ".ai-factory/PLAN.md", ".ai-factory/RESEARCH.md"]
    }
  };
}

function runVcsCommand(cmd, args, cwd, timeout = 3000) {
  try {
    const r = spawnSync(cmd, args, { cwd, encoding: "utf8", timeout, maxBuffer: 1024 * 1024 });
    return { ok: r.status === 0, status: r.status, stdout: String(r.stdout || ""), stderr: String(r.stderr || "") };
  } catch (e) {
    return { ok: false, status: null, stdout: "", stderr: String((e && e.message) || e) };
  }
}

async function detectVcsRoot(root) {
  let cur = root;
  for (let i = 0; i < 40; i++) {
    if (await exists(pathmod.join(cur, ".git"))) return { vcs: "git", vcsRoot: cur };
    if (await exists(pathmod.join(cur, ".hg", "store"))) return { vcs: "hg", vcsRoot: cur };
    const parent = pathmod.dirname(cur);
    if (!parent || parent === cur) break;
    cur = parent;
  }
  return { vcs: "none", vcsRoot: null };
}

function slugifyGoal(prompt) {
  const raw = String(prompt || "");
  const m = /(?:^|\n)\s*Goal:\s*([^\n]+)/i.exec(raw);
  let goal = m ? m[1] : "";
  goal = goal.replace(/\bMode:\s*[A-Z_]+[\s\S]*$/i, "").replace(/\bFollow your stage prompt[\s\S]*$/i, "").trim();
  const slug = goal.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").replace(/-+/g, "-").slice(0, 50).replace(/-+$/g, "");
  return slug;
}

async function findInstalledSkillPaths(root) {
  const homes = [];
  if (process.env.HOME) homes.push(pathmod.join(process.env.HOME, ".config", "opencode", "skills"));
  const bases = [pathmod.join(root, ".opencode", "skills"), ...homes];
  const paths = {};
  for (const name of ["aif", "aif-architecture", "aif-rules", "aif-plan"]) {
    for (const base of bases) {
      const p = pathmod.join(base, name, "SKILL.md");
      if (await exists(p)) { paths[name] = p; break; }
    }
  }
  return paths;
}

async function buildInitPreflight(root, prompt) {
  const requiredEntries = await Promise.all(INIT_REQUIRED_FILES.map(async (f) => [f, await exists(pathmod.join(root, f))]));
  const requiredFiles = Object.fromEntries(requiredEntries);
  const missingRequired = INIT_REQUIRED_FILES.filter((f) => !requiredFiles[f]);
  const detected = await detectVcsRoot(root);
  const skillPaths = await findInstalledSkillPaths(root);
  const out = {
    projectRoot: root,
    vcs: detected.vcs,
    vcsRoot: detected.vcsRoot,
    branch: null,
    tree: "n/a",
    treeStatus: [],
    suggestedBranch: null,
    requiredFiles,
    missingRequired,
    skillsInstalled: Boolean(skillPaths.aif),
    skillPaths,
    ignoreFileExists: false,
    ignoreFile: detected.vcs === "git" ? ".gitignore" : detected.vcs === "hg" ? ".hgignore" : null
  };
  const cfg = await readIfExists(pathmod.join(root, ".ai-factory", "config.yaml"));
  let prefix = "feature/";
  if (cfg) {
    const pm = /^\s*branch_prefix:\s*["']?([^"'\s#]+)/m.exec(cfg);
    if (pm) prefix = pm[1];
  }
  const slug = slugifyGoal(prompt);
  let suggested = slug ? prefix + slug : null;
  if (detected.vcs === "git") {
    const top = runVcsCommand("git", ["rev-parse", "--show-toplevel"], root);
    if (top.ok && top.stdout.trim()) out.vcsRoot = top.stdout.trim();
    const br = runVcsCommand("git", ["branch", "--show-current"], root);
    out.branch = br.ok ? (br.stdout.trim() || "detached") : null;
    const st = runVcsCommand("git", ["status", "--short"], root);
    const lines = st.ok ? st.stdout.split(/\r?\n/).filter(Boolean) : [];
    out.tree = st.ok ? (lines.length ? "dirty" : "clean") : "unknown";
    out.treeStatus = lines.slice(0, 12);
    if (suggested) {
      const namesRes = runVcsCommand("git", ["branch", "--format=%(refname:short)"], root);
      const names = namesRes.ok ? namesRes.stdout.split(/\r?\n/).map((s) => s.trim()).filter(Boolean) : [];
      if (names.includes(suggested)) {
        for (let n = 2; n <= 5; n++) {
          if (!names.includes(suggested + "-" + n)) { suggested = suggested + "-" + n; break; }
        }
      }
    }
    const tracked = runVcsCommand("git", ["ls-files", "--", ...INIT_REQUIRED_FILES, ".gitignore"], root);
    out.trackedStable = tracked.ok ? tracked.stdout.split(/\r?\n/).filter(Boolean) : [];
    const stableStatus = runVcsCommand("git", ["status", "--short", "--", ...INIT_REQUIRED_FILES, ".gitignore"], root);
    out.stableStatus = stableStatus.ok ? stableStatus.stdout.split(/\r?\n/).filter(Boolean).slice(0, 20) : [];
    const ignoreFile = await readIfExists(pathmod.join(root, ".gitignore"));
    out.ignoreFileExists = ignoreFile !== null;
    out.ignorePlan = buildIgnorePlan("git", ignoreFile);
    const probes = [".opencode/__probe__", ".ai-factory/PLAN.md", ".ai-factory/RESEARCH.md", ...INIT_REQUIRED_FILES];
    const ignored = runVcsCommand("git", ["check-ignore", "--no-index", "--", ...probes], root);
    const ignoredSet = new Set(ignored.ok ? ignored.stdout.split(/\r?\n/).map((s) => s.trim()).filter(Boolean) : []);
    out.workingIgnored = {
      ".opencode/": ignoredSet.has(".opencode/__probe__"),
      ".ai-factory/PLAN.md": ignoredSet.has(".ai-factory/PLAN.md"),
      ".ai-factory/RESEARCH.md": ignoredSet.has(".ai-factory/RESEARCH.md")
    };
    out.stableIgnored = INIT_REQUIRED_FILES.filter((f) => ignoredSet.has(f));
  } else if (detected.vcs === "hg") {
    const br = runVcsCommand("hg", ["branch"], root);
    out.branch = br.ok ? br.stdout.trim() : null;
    const st = runVcsCommand("hg", ["status", "-mard"], root);
    const lines = st.ok ? st.stdout.split(/\r?\n/).filter(Boolean) : [];
    out.tree = st.ok ? (lines.length ? "dirty" : "clean") : "unknown";
    out.treeStatus = lines.slice(0, 12);
    if (suggested) {
      const namesRes = runVcsCommand("hg", ["branches"], root);
      const names = namesRes.ok ? namesRes.stdout.split(/\r?\n/).map((s) => s.trim().split(/\s+/)[0]).filter(Boolean) : [];
      if (names.includes(suggested)) {
        for (let n = 2; n <= 5; n++) {
          if (!names.includes(suggested + "-" + n)) { suggested = suggested + "-" + n; break; }
        }
      }
    }
    const hgIgnore = await readIfExists(pathmod.join(root, ".hgignore"));
    out.ignoreFileExists = hgIgnore !== null;
    out.ignorePlan = buildIgnorePlan("hg", hgIgnore);
    out.workingIgnored = hgIgnore !== null ? {
      ".opencode/": /^\s*\^?\\?\.opencode\//m.test(hgIgnore),
      ".ai-factory working": /PLAN\|RESEARCH/.test(hgIgnore) || /\.ai-factory\/PLAN\.md/.test(hgIgnore)
    } : null;
    const stableStatus = runVcsCommand("hg", ["status", "-mard", "--", ...INIT_REQUIRED_FILES, ".hgignore"], root);
    out.stableStatus = stableStatus.ok ? stableStatus.stdout.split(/\r?\n/).filter(Boolean).slice(0, 20) : [];
  }
  out.suggestedBranch = suggested;
  return out;
}

function extractGoalText(prompt) {
  const m = /(?:^|\n)\s*Goal:\s*([^\n]+)/i.exec(String(prompt || ""));
  if (!m) return "";
  return m[1].replace(/\bMode:\s*[A-Z_]+[\s\S]*$/i, "").replace(/\bFollow your stage prompt[\s\S]*$/i, "").trim();
}

function policyHintsFromPrompt(prompt) {
  const s = String(prompt || "");
  const out = [];
  for (const label of ["tests", "logging", "docs", "documentation", "commit", "methodology"]) {
    const re = new RegExp("\\b" + label + "\\s*[:=]\\s*([^,\\n;]+)", "i");
    const m = re.exec(s);
    if (m && m[1].trim()) out.push(label + ": " + m[1].trim());
  }
  return out.join("\n");
}

async function readStageContext(root) {
  const contextFiles = {};
  for (const rel of [".ai-factory/DESCRIPTION.md", ".ai-factory/ARCHITECTURE.md", ".ai-factory/RULES.md", ".ai-factory/rules/base.md", "AGENTS.md", ".gitignore", ".hgignore"]) {
    const t = await readIfExists(pathmod.join(root, rel));
    if (t) contextFiles[rel] = t;
  }
  return { contextFiles, configYaml: await readIfExists(pathmod.join(root, ".ai-factory/config.yaml")) };
}

function parseChangedPaths(statusOutput) {
  const out = [];
  for (const line of String(statusOutput || "").split(/\r?\n/)) {
    if (!line || line.length < 4) continue;
    let p = line.slice(3).trim();
    if (p.includes(" -> ")) p = p.split(" -> ").pop().trim();
    if (!p) continue;
    if (p.startsWith(".ai-factory/") || p.startsWith(".opencode/") || p === ".ai-factory.json" || p === "AGENTS.md" || p === ".gitignore" || p === ".hgignore") continue;
    out.push(p);
  }
  return Array.from(new Set(out));
}

async function postSyntheticSubagentNotice(ctx, sessionID, info) {
  if (!sessionID || !String(sessionID).startsWith("ses_") || !info || !info.childId) return { ok: false, skipped: true };
  const description = "[" + info.stage + "] Stage Summary (" + (info.duration || "") + "): " + info.summaryPath;
  const text = "Stage Summary (" + info.stage + ", " + (info.duration || "") + ") written to " + info.summaryPath;
  const payload = {
    sessionID,
    text,
    description,
    metadata: { source: "subagent", childID: info.childId, agent: info.stage, state: "completed", stage: info.stage, summaryPath: info.summaryPath, duration: info.duration || "", elapsedSeconds: info.elapsedSeconds || 0 },
    resume: false,
    delivery: "steer"
  };
  const fns = [];
  try { if (ctx && ctx.session && typeof ctx.session.synthetic === "function") fns.push(() => ctx.session.synthetic(payload)); } catch (e) {}
  try { if (ctx && ctx.data && ctx.data.session && typeof ctx.data.session.synthetic === "function") fns.push(() => ctx.data.session.synthetic(payload)); } catch (e) {}
  for (const fn of fns) {
    try { await fn(); return { ok: true }; } catch (e) { return { ok: false, error: String((e && e.message) || e) }; }
  }
  return { ok: false, skipped: true };
}

function chooseArchitectureRef(prompt) {
  const s = String(prompt || "");
  if (/\bStructured Modules\b|\bstructured-layers\b|\bstructured-vertical\b/i.test(s)) return "STRUCTURED-MODULES.md";
  if (/\bExplicit Architecture\b|\bexplicit-layers\b|\bexplicit-vertical\b|\bexplicit-flat\b/i.test(s)) return "EXPLICIT-ARCHITECTURE.md";
  if (/\bMicroservices\b|\bmicroservices-(?:single|monorepo)\b/i.test(s)) return "MICROSERVICES.md";
  return "LAYERED.md";
}

function extractSection(text, startRe, endRe) {
  const m = startRe.exec(text);
  if (!m) return "";
  const rest = text.slice(m.index);
  const tail = rest.slice(m[0].length);
  const e = endRe.exec(tail);
  return e ? rest.slice(0, m[0].length + e.index) : rest;
}

async function buildInitApplyBrief(root, prompt, preflight) {
  const parts = [];
  parts.push("# INIT APPLY BRIEF (controller-generated from installed aif skill files; read ONCE)");
  parts.push("Use these exact preflight/ignore facts and the bounded skill excerpts below. Do NOT read SKILL.md or reference files again, do NOT dump full skill/template files, and do NOT use git add -f/hg add -f to bypass ignore rules.");
  parts.push("## Preflight & exact ignore plan (controller-computed)\n\`\`\`json\n" + JSON.stringify({
    projectRoot: preflight.projectRoot,
    vcs: preflight.vcs,
    branch: preflight.branch,
    requiredFiles: preflight.requiredFiles,
    missingRequired: preflight.missingRequired,
    ignorePlan: preflight.ignorePlan,
    skillPaths: preflight.skillPaths
  }, null, 2) + "\n\`\`\`");
  parts.push("Action sequence: write config via update-config.mjs using SETUP-CONFIG below; write ARCHITECTURE.md from Step 7 + selected architecture reference; write DESCRIPTION.md, RULES.md, rules/base.md, AGENTS.md from setup references; write/patch the ignore file with ignorePlan.appendLines (remove ignorePlan.removeLines if present; never write directory-level \`.ai-factory/\`); stage stable files normally with git add/hg add; verify with one git check-ignore/ls/status command; report READY.");
  const skills = preflight.skillPaths || {};
  const readRef = async (abs, label) => {
    const t = await readIfExists(abs);
    if (t && t.trim()) parts.push("## " + label + "\n" + t.trim());
  };
  if (skills.aif) {
    const aifRef = pathmod.join(pathmod.dirname(skills.aif), "references");
    await readRef(pathmod.join(aifRef, "SETUP-CONFIG.md"), "aif SETUP-CONFIG");
    let route = "SETUP-NEW.md";
    try {
      const entries = await fsp.readdir(root, { withFileTypes: true });
      const names = entries.map((e) => e.name).filter((n) => ![".git", ".opencode", ".ai-factory", ".ai-factory.json", "README.md", "AGENTS.md", ".gitignore", ".hgignore"].includes(n) && !n.startsWith(".ai-factory."));
      if (names.length) route = "SETUP-EXISTING.md";
      else if (!(await exists(pathmod.join(root, "README.md"))) && !(await exists(pathmod.join(root, ".ai-factory", "DESCRIPTION.md")))) route = "SETUP-EMPTY.md";
    } catch (e) {}
    await readRef(pathmod.join(aifRef, route), "aif " + route.replace(/\.md$/, ""));
    await readRef(pathmod.join(aifRef, "SETUP-AGENTS.md"), "aif SETUP-AGENTS");
    await readRef(pathmod.join(aifRef, "SETUP-COMPLETION.md"), "aif SETUP-COMPLETION");
  }
  if (skills["aif-architecture"]) {
    const archText = await readIfExists(skills["aif-architecture"]);
    if (archText) {
      const step7 = extractSection(archText, /### Step 7:/, /## Artifact Ownership/);
      if (step7) parts.push("## aif-architecture Step 7-9 (generate ARCHITECTURE.md)\n" + step7.trim());
    }
    const archRef = pathmod.join(pathmod.dirname(skills["aif-architecture"]), "references");
    const refName = chooseArchitectureRef(prompt);
    await readRef(pathmod.join(archRef, refName), "selected architecture reference " + refName);
  }
  return parts.join("\n\n") + "\n";
}

async function resolveProjectRoot(ctx, sessionID) {
  try {
    if (typeof ctx.session?.get === "function") {
      const info = await ctx.session.get({ sessionID });
      const dir = info?.location?.directory || info?.directory;
      if (dir && String(dir).startsWith("/")) return String(dir).replace(/\/+$/, "");
    }
  } catch (e) {}
  try {
    const dir = ctx?.location?.directory;
    if (dir && String(dir).startsWith("/")) return String(dir).replace(/\/+$/, "");
  } catch (e) {}
  try { if (typeof process !== "undefined" && process.cwd) return process.cwd(); } catch (e) {}
  return ".";
}

function renderStageSummary(stage, absArtifact, artifact, duration, workLogBody, summaryBody) {
  const header = "### [" + stage + "] Stage Summary\n\n**Duration:** " + duration + "\n**Full report:** [" + artifact + "](" + absArtifact + ")";
  const workLogSection = workLogBody ? workLogBody : "_(WORK LOG missing from stage result; see full report)_";
  return header + "\n\n" + summaryBody + "\n\n**Work Log**\n\n" + workLogSection;
}

function buildSummaryResult(stage, absArtifact, artifact, duration, elapsedSeconds, workLogBody, summaryBody, summaryRel, summaryAbs) {
  const summary = renderStageSummary(stage, absArtifact, artifact, duration, workLogBody, summaryBody);
  const link = "Stage summary: [pipeline-" + stage + "-summary.md](" + summaryAbs + ") — " + duration;
  const directive = "ORCHESTRATOR DIRECTIVE: Canonical Stage Summary is written deterministically to " + summaryRel + " and included below. Do NOT copy, re-render, or repeat the summary body in assistant text. In your next assistant message emit EXACTLY ONE short clickable handoff line before the next question/tool call: " + link + " — then proceed to the next gate/stage.";
  return "STAGE: " + stage + " | elapsedSeconds=" + elapsedSeconds + " | duration=" + duration + "\nSUMMARY_FILE: " + summaryRel + "\n" + directive + "\n\n" + summary;
}

async function runStage(ctx, input, context, state) {
  const stage = input.stage;
  const prompt = input.prompt;
  const resetTimings = Boolean(input.resetTimings);
  const started = Date.now();
  const root = await resolveProjectRoot(ctx, context.sessionID);
  const baseAbs = pathmod.join(root, ".opencode", "pipeline");
  const artifact = ".opencode/pipeline/pipeline-" + stage + ".md";
  const artifactAbs = pathmod.join(root, artifact);
  const timingsAbs = pathmod.join(baseAbs, "pipeline-timings.json");
  const warnings = [];
  try { await fsp.mkdir(baseAbs, { recursive: true }); } catch (e) {}

  if (resetTimings) {
    for (const name of STAGES) {
      await removeIfExists(pathmod.join(baseAbs, "pipeline-" + name + ".md"));
      await removeIfExists(pathmod.join(baseAbs, "pipeline-" + name + "-summary.md"));
    }
    await removeIfExists(pathmod.join(baseAbs, "pipeline-init-apply-brief.md"));
    await removeIfExists(timingsAbs);
  }

  let parentInfo = null;
  try { if (typeof ctx.session?.get === "function") parentInfo = await ctx.session.get({ sessionID: context.sessionID }); } catch (e) {}
  let child = null;
  let text = "";
  let fastMode = "";
  try {
    child = await ctx.session.create({
      agent: stage,
      title: "pipeline-" + stage,
      location: parentInfo?.location || ctx?.location || undefined
    });
    let childPrompt = prompt;
    if (stage === "init") {
      let preflight = null;
      try {
        preflight = await buildInitPreflight(root, prompt);
      } catch (e) {
        warnings.push("INIT_PREFLIGHT_FAILED: " + String((e && e.message) || e));
      }
      if (preflight && state) state.initPreflight = preflight;
      fastMode = preflight ? selectFastInitMode(stage, prompt, preflight, state) : "";
      if (fastMode) {
        try {
          const engineSrc = await fsp.readFile(fileURLToPath(new URL("../lib/init-engine.js", import.meta.url)), "utf8");
          const engineRel = ".opencode/pipeline/init-engine.mjs";
          const inputRel = ".opencode/pipeline/init-engine-input.json";
          const reportRel = ".opencode/pipeline/init-fast-report.md";
          await removeIfExists(pathmod.join(baseAbs, "init-fast-report.md"));
          await fsp.writeFile(pathmod.join(baseAbs, "init-engine.mjs"), engineSrc, "utf8");
          const engineInput = {
            mode: fastMode,
            projectRoot: root,
            preflight,
            prompt,
            goal: (state && state.initGoal) || "",
            answers: (state && state.initAnswers) || [],
            reportPath: reportRel
          };
          await fsp.writeFile(pathmod.join(baseAbs, "init-engine-input.json"), JSON.stringify(engineInput, null, 2), "utf8");
          childPrompt = "DETERMINISTIC INIT FAST PATH (" + fastMode + "). Do not read skills, do not write project files, do not ask questions. Run exactly one shell command inside execute:\nconst r = await tools.shell({ command: \"node .opencode/pipeline/init-engine.mjs\" });\nconsole.log(r.output);\nThen return the script stdout VERBATIM as your final assistant message (it already contains the complete INIT report including STAGE SUMMARY and WORK LOG); add no extra commentary. If the command fails, return INIT_STATUS: BLOCKED with the exact error.";
        } catch (e) {
          warnings.push("INIT_FAST_SETUP_FAILED: " + String((e && e.message) || e));
          fastMode = "";
        }
      }
      if (!fastMode && preflight) {
        childPrompt = prompt + "\n\nINIT_PREFLIGHT (controller-computed read-only; trust these facts and do not re-run these checks):\n" + JSON.stringify(preflight);
        if (/APPLY_ANSWERS/i.test(prompt)) {
          try {
            const brief = await buildInitApplyBrief(root, prompt, preflight);
            const briefRel = ".opencode/pipeline/pipeline-init-apply-brief.md";
            await fsp.writeFile(pathmod.join(baseAbs, "pipeline-init-apply-brief.md"), brief, "utf8");
            childPrompt += "\n\nINIT_APPLY_BRIEF: " + briefRel + " (read ONCE at stage start: const brief = (await tools.read({ path: \"" + briefRel + "\" })).content; trust it; do not read SKILL.md or reference files again)";
          } catch (e) {
            warnings.push("INIT_APPLY_BRIEF_FAILED: " + String((e && e.message) || e));
          }
        }
      }
    }
    if (stage === "researcher") {
      try {
        const ctxDocs = await readStageContext(root);
        const goal = extractGoalText(prompt) || (state && state.initGoal) || "";
        const exploreRel = ".opencode/skills/aif-explore/SKILL.md";
        const skillPath = (await exists(pathmod.join(root, exploreRel))) ? exploreRel : "";
        const brief = buildResearcherBrief({ goal, contextFiles: ctxDocs.contextFiles, skillPath, policyHints: policyHintsFromPrompt(prompt) });
        const briefRel = ".opencode/pipeline/pipeline-researcher-brief.md";
        await fsp.writeFile(pathmod.join(baseAbs, "pipeline-researcher-brief.md"), brief, "utf8");
        childPrompt += "\n\n" + brief + "\n(Inline RESEARCHER_BRIEF is authoritative; do NOT read the brief file, AGENTS.md, config, or context files.)";
      } catch (e) {
        warnings.push("RESEARCHER_BRIEF_FAILED: " + String((e && e.message) || e));
      }
    } else if (stage === "planner") {
      try {
        const ctxDocs = await readStageContext(root);
        const researchText = await readIfExists(pathmod.join(root, ".ai-factory/RESEARCH.md"));
        const researchMetadata = extractResearchActive(researchText);
        const goal = extractGoalText(prompt) || (state && state.initGoal) || "";
        const brief = buildPlannerBrief({ goal, contextFiles: ctxDocs.contextFiles, configYaml: ctxDocs.configYaml, researchText, researchMetadata, policyHints: policyHintsFromPrompt(prompt) });
        const briefRel = ".opencode/pipeline/pipeline-planner-brief.md";
        await fsp.writeFile(pathmod.join(baseAbs, "pipeline-planner-brief.md"), brief, "utf8");
        childPrompt += "\n\nPLANNER_BRIEF: " + briefRel + " (read ONCE at start: const brief = (await tools.read({ path: \"" + briefRel + "\" })).content; use it as authoritative context/research; do not re-read full context/research files; include the required Verification Commands sh block in PLAN.md)";
      } catch (e) {
        warnings.push("PLANNER_BRIEF_FAILED: " + String((e && e.message) || e));
      }
    } else if (stage === "implementer" || stage === "reviewer") {
      try {
        const planText = (await readIfExists(pathmod.join(root, ".ai-factory/PLAN.md"))) || "";
        const commands = parseVerificationCommands(planText);
        const verifySource = buildVerifyScript(commands);
        let verifyRel = null;
        if (verifySource) {
          verifyRel = ".opencode/pipeline/pipeline-verify.mjs";
          await fsp.writeFile(pathmod.join(baseAbs, "pipeline-verify.mjs"), verifySource, "utf8");
        } else {
          warnings.push("VERIFY_COMMANDS_MISSING: no fenced Verification Commands block found in PLAN.md");
        }
        if (stage === "reviewer") {
          const pf = await buildInitPreflight(root, prompt);
          let statusOut = "";
          let branch = pf.branch || null;
          if (pf.vcs === "git") statusOut = runVcsCommand("git", ["status", "--short"], root).stdout || "";
          else if (pf.vcs === "hg") statusOut = runVcsCommand("hg", ["status", "-mard"], root).stdout || "";
          const statusLines = statusOut.split(/\r?\n/).filter(Boolean);
          const changedFiles = parseChangedPaths(statusOut);
          const planFiles = extractPlanFileList(planText);
          const facts = summarizeReviewFacts({
            statusLines,
            changedFiles,
            planFiles,
            ignore: { ignoreFileExists: pf.ignoreFileExists, stableIgnored: pf.stableIgnored || [], workingIgnored: pf.workingIgnored || null, ok: (pf.vcs !== "git" || (Boolean(pf.workingIgnored && pf.workingIgnored[".opencode/"] && pf.workingIgnored[".ai-factory/PLAN.md"] && pf.workingIgnored[".ai-factory/RESEARCH.md"]) && (pf.stableIgnored || []).length === 0)) },
            verifyScript: verifyRel,
            branch
          });
          childPrompt += "\n\nREVIEW_FACTS (controller-computed; trust facts, verify plan/acceptance semantically):\n" + JSON.stringify(facts);
          if (pf.vcs === "git" && !(Boolean(pf.workingIgnored && pf.workingIgnored[".opencode/"] && pf.workingIgnored[".ai-factory/PLAN.md"] && pf.workingIgnored[".ai-factory/RESEARCH.md"]) && (pf.stableIgnored || []).length === 0)) childPrompt += "\n\nIGNORE_HYGIENE_VIOLATION: required init ignore rules are missing/broken (stable context files must stay unignored; .opencode/, .ai-factory/PLAN.md and .ai-factory/RESEARCH.md must be ignored). Report this as Critical/Additional Work Needed and require fixing .gitignore while preserving build/ ignore.";
          if (verifyRel) childPrompt += "\n\nVERIFY_SCRIPT: " + verifyRel + " (run once: const r = await tools.shell({ command: \"node " + verifyRel + "\" }); use its JSON output/report as deterministic verification evidence; still perform semantic contract review)";
        } else {
          const facts = { projectRoot: root, verifyScript: verifyRel, verifyCommandCount: commands.length };
          const existingIgnoreRules = await readIfExists(pathmod.join(root, ".gitignore")) || await readIfExists(pathmod.join(root, ".hgignore"));
          if (existingIgnoreRules) { facts.existingIgnoreRules = existingIgnoreRules.slice(0, 4000); facts.ignoreRule = "Preserve every existing ignore rule and append build/ (or CMake build output) only; NEVER overwrite .gitignore/.hgignore or remove .ai-factory/.opencode whitelist rules."; }
          childPrompt += "\n\nIMPLEMENTER_PREFLIGHT:\n" + JSON.stringify(facts);
          if (verifyRel) childPrompt += "\n\nVERIFY_SCRIPT: " + verifyRel + " (after writing code run exactly: const r = await tools.shell({ command: \"node " + verifyRel + "\" }); use its JSON output as concrete verification evidence; fix failures and rerun if needed)";
        }
      } catch (e) {
        warnings.push("STAGE_PREFLIGHT_FAILED: " + String((e && e.message) || e));
      }
    }
    await ctx.session.prompt({ sessionID: child.id, text: childPrompt });
    if (typeof ctx.session?.wait === "function") await ctx.session.wait({ sessionID: child.id });
    const messages = extractMessages(await ctx.session.context({ sessionID: child.id }));
    text = lastAssistantText(messages);
    if (fastMode) {
      const fastReport = await readIfExists(pathmod.join(baseAbs, "init-fast-report.md"));
      if (fastReport && fastReport.trim()) text = fastReport;
      else warnings.push("INIT_FAST_REPORT_MISSING: falling back to init agent final message");
    }
  } catch (e) {
    warnings.push("STAGE_RUN_FAILED: " + String((e && e.message) || e));
    text = "";
  } finally {
    // Child stage sessions are intentionally retained for post-run inspection/navigation.
  }

  if (stage === "planner") {
    try {
      const planPath = pathmod.join(root, ".ai-factory", "PLAN.md");
      if (await exists(planPath)) {
        const planText = await readIfExists(planPath);
        if (planText && summaryStart.test(planText)) text = planText;
      }
    } catch (e) {
      warnings.push("PLANNER_PLAN_FALLBACK_FAILED: " + String((e && e.message) || e));
    }
  }

  let artifactContent = text;
  let researchMetadata = null;
  if (stage === "researcher") {
    const researchAbs = pathmod.join(root, ".ai-factory", "RESEARCH.md");
    if (await exists(researchAbs)) {
      artifactContent = "**Full research report:** [.ai-factory/RESEARCH.md](" + researchAbs + ")\n\n" + text;
      try {
        const researchText = await readIfExists(researchAbs);
        if (researchText) {
          const markers = /<!-- aif:active-summary:start -->([\s\S]*?)<!-- aif:active-summary:end -->/.exec(researchText);
          if (markers) {
            const normalized = markers[1].replace(/<!--[\s\S]*?-->/g, "").split(/\r?\n/).map(line => line.replace(/[ \t]+$/, "")).join("\n").replace(/\n+$/, "") + "\n";
            const sha256 = crypto.createHash("sha256").update(normalized, "utf8").digest("hex");
            const updated = ((researchText.match(/^Updated:\s*(.*)$/m) || [])[1] || "").trim();
            researchMetadata = { updated, sha256, summary: normalized };
          } else {
            warnings.push("RESEARCH_ACTIVE_SUMMARY_MISSING: .ai-factory/RESEARCH.md has no aif Active Summary markers");
          }
        }
      } catch (e) {
        warnings.push("RESEARCH_METADATA_FAILED: " + String((e && e.message) || e));
      }
    } else {
      artifactContent = "**Full research report:** missing (`.ai-factory/RESEARCH.md` was not written)\n\n" + text;
    }
  }
  try {
    await fsp.writeFile(artifactAbs, artifactContent, "utf8");
  } catch (e) {
    warnings.push("ARTIFACT_WRITE_FAILED: " + String((e && e.message) || e));
  }

  const elapsedSeconds = Math.round((Date.now() - started) / 1000);
  const duration = elapsedSeconds < 60 ? elapsedSeconds + "s" : Math.floor(elapsedSeconds / 60) + "m " + (elapsedSeconds % 60) + "s";
  let timings = [];
  try {
    if (!resetTimings && await exists(timingsAbs)) {
      const parsed = JSON.parse(await fsp.readFile(timingsAbs, "utf8"));
      if (Array.isArray(parsed)) timings = parsed;
    }
  } catch (e) {
    warnings.push("TIMINGS_READ_FAILED: " + String((e && e.message) || e));
  }
  const seen = timings.filter(t => t.stage === stage).length;
  timings.push({ stage, label: seen ? stage + " #" + (seen + 1) : stage, elapsedSeconds, duration });
  try { await fsp.writeFile(timingsAbs, JSON.stringify(timings), "utf8"); } catch (e) {
    warnings.push("TIMINGS_WRITE_FAILED: " + String((e && e.message) || e));
  }

  const parts = parseSummaryParts(text || "");
  if (!parts.hasSummary) warnings.push("STAGE_SUMMARY_MISSING: using clean missing-summary fallback");
  let workLogBody = parts.workLogBody;
  if (stage === "planner" && workLogBody) {
    workLogBody = workLogBody.replace(/(?:^|\n)[ \t]*(?:[*`_]*)?PLAN_(?:READY|BLOCKED)\b[^\n]*\s*$/i, "").trim();
  }
  const summaryRel = ".opencode/pipeline/pipeline-" + stage + "-summary.md";
  const summaryAbs = pathmod.join(root, summaryRel);
  const summaryMarkdown = renderStageSummary(stage, artifactAbs, artifact, duration, workLogBody, parts.summaryBody);
  try {
    await fsp.writeFile(summaryAbs, summaryMarkdown + "\n", "utf8");
  } catch (e) {
    warnings.push("SUMMARY_WRITE_FAILED: " + String((e && e.message) || e));
  }
  let result = buildSummaryResult(stage, artifactAbs, artifact, duration, elapsedSeconds, workLogBody, parts.summaryBody, summaryRel, summaryAbs);
  if (researchMetadata) {
    result = "RESEARCH_METADATA: Updated=" + researchMetadata.updated + " | SHA256=" + researchMetadata.sha256 + "\n" + result;
  }
  if (warnings.length) console.log("=== [" + stage + "] warnings ===\n" + warnings.join("\n"));
  return { result, summaryBody: parts.summaryBody, workLogBody, warnings, elapsedSeconds, duration, hasSummary: parts.hasSummary, researchMetadata, summaryPath: summaryRel, summaryAbs, summaryMarkdown, childId: child && child.id ? child.id : null };
}

function recordStageResult(state, stage, input, result) {
  const status = summaryStatus(result.summaryBody).toUpperCase();
  if (stage === "init") {
    state.initSeen = true;
    state.initStatus = status;
    const isApply = /APPLY_ANSWERS/i.test(input.prompt || "");
    const body = result.summaryBody || "";
    const contradictions = unresolvedContradictions(body);
    state.initContradictions = contradictions || "";
    if (isApply) state.initApplyAttempted = true;
    if (status.includes("NEEDS_INPUT")) {
      state.initNeedsApply = true;
      state.initApplyDone = false;
      if (!state.initArchitectureAsked) state.initArchitecturePending = true;
      if (contradictions) {
        state.initContradictionPending = true;
        state.initContradictionAsked = false;
      }
    } else if (status.includes("READY")) {
      if (contradictions) {
        state.initNeedsApply = true;
        state.initApplyDone = false;
        state.initStatus = "NEEDS_INPUT (contradictions unresolved)";
        state.initContradictionPending = true;
        state.initContradictionAsked = false;
      } else if (isApply || state.initNeedsApply) {
        state.initApplyDone = true;
        state.initNeedsApply = false;
        state.initArchitecturePending = false;
        state.initArchitectureAsked = false;
        state.initContradictionPending = false;
        state.initContradictionAsked = false;
      }
    }
    if (status.includes("NEEDS_INPUT") || status.includes("READY")) state.initPreferencesPending = true;
  } else if (stage === "researcher") {
    state.researchCompleted = true;
  } else if (stage === "planner") {
    state.planReady = status.includes("PLAN_READY");
  } else if (stage === "implementer") {
    state.implementCompleted = true;
    if (state.reviewFixPending || state.reviewApproved) {
      state.reviewFixPending = false;
      state.reviewApproved = false;
      state.reviewRereviewPending = true;
    }
  } else if (stage === "reviewer") {
    state.reviewCompleted = true;
    const body = result.summaryBody || "";
    const vm = /(?:Verdict|Status)[^\n]*(CHANGES_REQUIRED|APPROVED|REJECTED)\b/i.exec(body) || /\b(CHANGES_REQUIRED|APPROVED|REJECTED)\b/i.exec(body);
    const verdict = vm ? vm[1].toUpperCase() : "";
    if (verdict === "CHANGES_REQUIRED" || verdict === "REJECTED") {
      state.reviewApproved = false;
      state.reviewFixPending = true;
      state.reviewRereviewPending = false;
    } else if (verdict === "APPROVED") {
      state.reviewApproved = true;
      state.reviewFixPending = false;
      state.reviewRereviewPending = false;
    }
  }
}

function validateStagePreconditions(state, stage, input) {
  const promptText = String(input && input.prompt || "").trim();
  if (!promptText) throw new Error("STAGE_PROMPT_REQUIRED: pipeline_stage requires a non-empty dynamic stage prompt for " + stage + ". Do not call pipeline_stage on a completed stage to obtain artifacts; read artifact files with Bun.file(path).text() instead.");
  if (stage === "init") {
    if (/APPLY_ANSWERS/i.test(promptText)) {
      if (state.initArchitecturePending && !state.initArchitectureAsked) {
        throw new Error("INIT_ARCHITECTURE_QUESTION_REQUIRED: Ask the user the aif-architecture questions (base pattern plus applicable variant/style/alignment policy with options) via question and wait for the answer before running init APPLY_ANSWERS.");
      }
      if (state.initContradictionPending && !state.initContradictionAsked) {
        throw new Error("INIT_CONTRADICTION_QUESTION_REQUIRED: Context contradictions were reported. Ask the user the contradiction resolution question (align/simplify/revise) and wait for the answer before running init APPLY_ANSWERS.");
      }
    }
    return;
  }
  if (!state.initSeen) throw new Error("INIT_REQUIRED: Run the init stage before " + stage + ".");
  if (state.initNeedsApply && !state.initApplyDone) {
    throw new Error("INIT_APPLY_REQUIRED: Init reported NEEDS_INPUT (unresolved context/preferences/contradictions). Ask any pending Init Clarification Gate architecture/preference/contradiction question, then run init with Mode: APPLY_ANSWERS first.");
  }
  if (state.initPreferencesPending && !state.initPreferencesAsked) {
    throw new Error("INIT_PREFERENCES_REQUIRED: Ask the Plan Preference Questions (including Tests policy, Logging, Documentation, Commit strategy, Methodology) and wait for the user's answers before " + stage + ".");
  }
  if (stage === "researcher") {
    if (state.researchCompleted) {
      throw new Error("RESEARCH_ALREADY_COMPLETE: Research already ran for this pipeline. Do not call researcher again; read .ai-factory/RESEARCH.md with Bun.file('.ai-factory/RESEARCH.md').text() and continue to the next step.");
    }
    if (state.researchDecision !== "run") {
      throw new Error(state.researchDecision === "skip"
        ? "RESEARCH_SKIPPED: User chose Skip research. Proceed to planner instead of researcher."
        : "RESEARCH_QUESTION_REQUIRED: Ask the Research stage question (Run research / Skip research) and wait for the answer before running researcher.");
    }
  }
  if (stage === "planner") {
    if (state.planReady) {
      throw new Error("PLAN_ALREADY_READY: The approved plan already exists at .ai-factory/PLAN.md. Do not re-run planner; read it with const planText = await Bun.file('.ai-factory/PLAN.md').text(); and continue to implementer/reviewer. For CHANGES_REQUIRED fixes, call pipeline_stage with stage \"implementer\" directly (include reviewer report from Bun.file('.opencode/pipeline/pipeline-reviewer.md').text()).");
    }
    if (!state.researchDecision) {
      throw new Error("RESEARCH_QUESTION_REQUIRED: Ask the Research stage question (Run research / Skip research) and wait for the answer before running planner.");
    }
    if (state.researchDecision === "run" && !state.researchCompleted) {
      throw new Error("RESEARCH_REQUIRED: User chose Run research; run the researcher stage before planner.");
    }
  }
  if (stage === "implementer" && !state.planReady) {
    throw new Error("PLAN_REQUIRED: Run planner and get PLAN_READY before implementer.");
  }
  if (stage === "reviewer") {
    if (state.reviewFixPending) throw new Error("IMPLEMENT_FIX_REQUIRED: Reviewer requested changes. Run pipeline_stage({ stage: \"implementer\", prompt, ... }) with the reviewer fixes before reviewer re-review.");
    if (!state.implementCompleted) throw new Error("IMPLEMENT_REQUIRED: Run implementer before reviewer.");
    if (state.reviewApproved) throw new Error("REVIEW_ALREADY_APPROVED: Reviewer already approved this implementation. Proceed to the Commit Gate; do not re-run reviewer.");
  }
}

function questionSummary(questions) {
  return JSON.stringify(questions || []);
}

function isResearchQuestion(questions) {
  const s = questionSummary(questions);
  return /research stage/i.test(s) || /Run research/i.test(s);
}

function isCommitGateQuestion(questions) {
  const s = questionSummary(questions);
  return /commit gate|approve.*commit|commit.*approve|approve the commit/i.test(s);
}

function questionHasTestsPolicy(questions) {
  const s = questionSummary(questions);
  return /test/i.test(s);
}

function questionHasArchitectureQuestion(questions) {
  const s = questionSummary(questions);
  return /architect/i.test(s) && /Layered Architecture|Structured Modules|Explicit Architecture|Microservices|architecture pattern|architecture type|pattern token|layers|structured/i.test(s);
}

function questionHasContradictionQuestion(questions) {
  const s = questionSummary(questions);
  return /contradict/i.test(s) && /align|simplify|revise|resolve|update .*DESCRIPTION|architecture choice/i.test(s);
}

function selectedAnswers(resultTextValue) {
  const out = [];
  const re = /="([^"]*)"/g;
  let m;
  while ((m = re.exec(String(resultTextValue || ""))) !== null) out.push(m[1].trim());
  return out;
}

function parseQuestionAnswerPairs(questions, resultTextValue) {
  const qs = Array.isArray(questions) ? questions : [];
  const pairs = [];
  const re = /"((?:[^"\\]|\\.)*)"\s*=\s*"((?:[^"\\]|\\.)*)"/g;
  let idx = 0;
  let m;
  while ((m = re.exec(String(resultTextValue || ""))) !== null) {
    const rawQ = String(m[1] || "");
    const rawA = String(m[2] || "");
    let q = qs.find((x) => x && (x.question === rawQ || x.header === rawQ || (x.question && rawQ.includes(String(x.question).slice(0, 25))) || (x.header && rawQ.includes(String(x.header)))));
    if (!q && qs[idx]) q = qs[idx];
    pairs.push({ header: String(q?.header || ""), question: String(q?.question || rawQ), answer: rawA });
    idx++;
  }
  if (!pairs.length) {
    const answers = selectedAnswers(resultTextValue);
    for (let i = 0; i < answers.length; i++) {
      const q = qs[i];
      pairs.push({ header: String(q?.header || ""), question: String(q?.question || ""), answer: answers[i] });
    }
  }
  return pairs;
}

function detectFastArchitectureToken(text) {
  const s = String(text || "");
  if (/\bStructured Modules\b|\bstructured-layers\b|\bstructured-vertical\b/i.test(s)) return "structured";
  if (/\bExplicit Architecture\b|\bexplicit-layers\b|\bexplicit-vertical\b|\bexplicit-flat\b/i.test(s)) return "explicit";
  if (/\bMicroservices\b|\bmicroservices-(?:single|monorepo)\b/i.test(s)) return "microservices";
  if (/\bLayered Architecture\b|\blayers\b|\bLayered\b/i.test(s)) return "layers";
  return "";
}

function selectFastInitMode(stage, prompt, preflight, state) {
  if (stage !== "init" || !preflight) return "";
  if (/ASSESS_ONLY/i.test(prompt) && (preflight.missingRequired || []).length > 0) return "assess";
  if (/APPLY_ANSWERS/i.test(prompt)) {
    const answerText = [...((state && state.initAnswers) || []).map((a) => a.answer), prompt].join(" ");
    if (detectFastArchitectureToken(answerText)) return "apply";
  }
  return "";
}

function selectedResearchDecision(resultTextValue) {
  for (const answer of selectedAnswers(resultTextValue)) {
    if (/^Run research\b/i.test(answer)) return "run";
    if (/^Skip research\b/i.test(answer)) return "skip";
  }
  return "";
}

function nextRequiredAction(state) {
  if (!state.initSeen) return "init";
  if (state.initNeedsApply && !state.initApplyDone) {
    if (state.initContradictionPending && !state.initContradictionAsked) return "Init contradiction resolution question";
    if (state.initArchitecturePending && !state.initArchitectureAsked) return "Init Clarification Gate question";
    return "init APPLY_ANSWERS";
  }
  if (state.initPreferencesPending && !state.initPreferencesAsked) return "Init Clarification Gate question";
  if (!state.researchDecision) return "Research stage question";
  if (state.researchDecision === "run" && !state.researchCompleted) return "researcher";
  if (!state.planReady) return "planner";
  if (!state.implementCompleted) return "implementer";
  if (state.reviewFixPending) return "implementer fix";
  if (state.reviewRereviewPending) return "reviewer re-review";
  if (!state.reviewApproved) return "reviewer";
  return "";
}

function extractStageCall(code) {
  const m = /\btools\.pipeline_stage\s*\(\s*\{[\s\S]{0,900}?\bstage\s*:\s*["'](init|researcher|planner|implementer|reviewer)["']/.exec(String(code || ""));
  return m ? m[1] : "";
}

const PipelineController = async (ctx) => {
  const disposers = [];
  try {
    if (ctx && typeof ctx.tool?.transform === "function") {
      const reg = await ctx.tool.transform((editor) => {
        editor.add({
          name: "pipeline_stage",
          description: "Run one deterministic pipeline stage (init, researcher, planner, implementer, reviewer). ALWAYS use this for every user task, even simple or fresh-project requests; never implement or write project files directly. Replaces the stage-runner JavaScript, creates the stage subagent session, writes/reads the stage artifact and timings, returns the STAGE result with a verbatim Stage Summary, and enforces init/research/preference/plan/commit gates.",
          input: {
            type: "object",
            properties: {
              stage: { type: "string", enum: STAGES },
              prompt: { type: "string", description: "Short dynamic stage prompt (same content the stage prompt requires; interpolate dynamic values before passing)." },
              resetTimings: { type: "boolean", description: "True only for the first init stage run of a new pipeline task." }
            },
            required: ["stage", "prompt"],
            additionalProperties: false
          },
          options: { codemode: true },
          execute: async (input, context) => {
            const stage = String(input?.stage || "");
            if (!STAGES.includes(stage)) throw new Error("Unknown pipeline stage: " + stage);
            if (!String(input?.prompt || "").trim()) throw new Error("STAGE_PROMPT_REQUIRED: Provide the non-empty dynamic stage prompt for " + stage + ".");
            const sid = context?.sessionID;
            const state = getState(sid);
            validateStagePreconditions(state, stage, input);
            const promptText = String(input?.prompt || "");
            if (stage === "init" && !state.initGoal) {
              const gm = /(?:^|\n)\s*Goal:\s*([^\n]+)/i.exec(promptText);
              if (gm) state.initGoal = gm[1].replace(/\bMode:\s*[A-Z_]+[\s\S]*$/i, "").replace(/\bFollow your stage prompt[\s\S]*$/i, "").trim();
            }
            const run = await runStage(ctx, { stage, prompt: promptText, resetTimings: Boolean(input?.resetTimings) }, context || {}, state);
            recordStageResult(state, stage, input, run);
            state.lastStageNotice = { stage, childId: run.childId, summaryPath: run.summaryPath, summaryMarkdown: run.summaryMarkdown, duration: run.duration, elapsedSeconds: run.elapsedSeconds };
            return { content: run.result, metadata: { stage, summaryPath: run.summaryPath, sessionID: run.childId || null, duration: run.duration, elapsedSeconds: run.elapsedSeconds } };
          }
        });
      });
      if (reg) disposers.push(reg);
    }

    if (ctx && typeof ctx.tool?.hook === "function") {
      const beforeReg = await ctx.tool.hook("execute.before", async (event) => {
        try {
          if (!event || event.agent !== "pipeline" || !event.sessionID) return;
          const state = getState(event.sessionID);
          if (event.tool === "execute") {
            const code = String(event.input?.code || "");
            const usesPipelineStage = /\btools\.pipeline_stage\s*\(/.test(code);
            if (usesPipelineStage) {
              const current = Number(event.input?.timeout || 0);
              if (!(current >= 3600000)) event.input = { ...(event.input || {}), timeout: 3600000 };
            }
            if (/await\s+agent\s*\(/.test(code) || (/const\s+stage\s*=\s*["'](init|researcher|planner|implementer|reviewer)["']/.test(code) && /STAGE SUMMARY/i.test(code))) {
              throw new Error("USE_PIPELINE_STAGE_TOOL: Do not paste the stage-runner JavaScript or call agent() directly. Call pipeline_stage from Code Mode: const r = await tools.pipeline_stage({ stage: \"init\", prompt, resetTimings: true }); return r.content;");
            }
            if (/\b(?:tools\.write|tools\.edit|Bun\.write)\s*\(/.test(code)) {
              throw new Error("PIPELINE_PROTOCOL_VIOLATION: Do not write or edit project files yourself, even for simple or fresh-project tasks. You are the pipeline orchestrator: start with init by calling tools.pipeline_stage({ stage: \"init\", prompt: \"Goal: <user goal>. Mode: ASSESS_ONLY. Follow your stage prompt...\", resetTimings: true }) inside execute, then follow the pipeline steps.");
            }
            if (!usesPipelineStage && /\btools\.shell\s*\(/.test(code)) {
              const matches = Array.from(code.matchAll(/command\s*:\s*(?:"((?:[^"\\]|\\.)*)"|'((?:[^'\\]|\\.)*)'|`((?:[^`\\]|\\.)*)`)/g));
              const cmds = matches.map((m) => String(m[1] ?? m[2] ?? m[3] ?? "").replace(/\\n/g, " ").trim()).filter(Boolean);
              if (cmds.length === 0) {
                throw new Error("PIPELINE_PROTOCOL_VIOLATION: Do not run project/build/shell commands directly. Use only literal allowed VCS/status shell commands (git/hg/pwd) or run a stage via tools.pipeline_stage.");
              }
              for (const cmd of cmds) {
                if (!/^(?:git\b|hg\b|pwd\s*$)/.test(cmd)) {
                  throw new Error("PIPELINE_PROTOCOL_VIOLATION: Do not run project/build/shell commands yourself (attempted: " + cmd.slice(0, 120) + "), even for simple tasks. Start with init via tools.pipeline_stage({ stage: \"init\", prompt, resetTimings: true }) inside execute and let the stage agents do the work.");
                }
              }
            }
            const stageCall = extractStageCall(code);
            const next = nextRequiredAction(state);
            if (!stageCall && next && !/question$/i.test(next)) {
              const branchAllowed = /(?:git\s+(?:checkout\s+-b|branch\s+--list|check-ref-format|branch\s+--show-current|rev-parse)|hg\s+(?:branch|branches|root))/.test(code);
              const utilAllowed = /tools\.shell\s*\(\s*\{\s*command\s*:\s*["'`]pwd/.test(code);
              if (!branchAllowed && !utilAllowed) {
                throw new Error("NEXT_STAGE_REQUIRED: Next required pipeline step is " + next + ". Do not fabricate a Stage Summary or skip stages. Run it via tools.pipeline_stage({ stage: ..., prompt: ..., resetTimings: false }) or its required question first, then continue.");
              }
            }
          }
          if (event.tool === "question") {
            const initFormNeeded = (state.initPreferencesPending && !state.initPreferencesAsked) || (state.initArchitecturePending && !state.initArchitectureAsked) || (state.initContradictionPending && !state.initContradictionAsked);
            if (initFormNeeded) {
              const canonicalQuestions = buildInitQuestionFields(state.initPreflight || {}, { contradictions: state.initContradictionPending ? state.initContradictions : "" });
              event.input = { ...(event.input || {}), questions: canonicalQuestions };
              state.initInjectedQuestions = canonicalQuestions;
            }
            const questions = event.input?.questions;
            if (state.initPreferencesPending && !state.initPreferencesAsked) {
              if (!questionHasTestsPolicy(questions)) {
                throw new Error("INIT_PREFERENCES_REQUIRED: The Plan Preference Questions question must include the Tests policy (Yes/No) along with Logging, Documentation, Commit strategy, and Methodology.");
              }
            }
            if (state.initArchitecturePending && !state.initArchitectureAsked) {
              if (!questionHasArchitectureQuestion(questions)) {
                throw new Error("INIT_ARCHITECTURE_QUESTION_REQUIRED: The Init Clarification Gate question must include the aif-architecture questions with options: base pattern (Layered Architecture, Structured Modules, Explicit Architecture, Microservices) plus applicable variant/style/alignment policy; never choose architecture silently.");
              }
            }
            if (state.initContradictionPending && !state.initContradictionAsked) {
              if (!questionHasContradictionQuestion(questions)) {
                throw new Error("INIT_CONTRADICTION_QUESTION_REQUIRED: The question must quote the context contradictions and offer resolution options (align implementation to the selected architecture and update DESCRIPTION/RULES, simplify/replace architecture to match DESCRIPTION, revise architecture choice).");
              }
            }
            if (isResearchQuestion(questions)) {
              const s = questionSummary(questions);
              if (!/Run research/i.test(s) || !/Skip research/i.test(s)) {
                throw new Error("RESEARCH_QUESTION_INVALID: The Research stage question must offer both options: \"Run research\" and \"Skip research\".");
              }
            }
          }
        } catch (e) {
          throw e;
        }
      });
      if (beforeReg) disposers.push(beforeReg);

      const afterReg = await ctx.tool.hook("execute.after", async (event) => {
        try {
          if (!event || event.agent !== "pipeline" || !event.sessionID || event.status !== "completed") return;
          const state = getState(event.sessionID);
          if (event.tool === "execute" && state.lastStageNotice) {
            const info = state.lastStageNotice;
            state.lastStageNotice = null;
            try {
              const root = await resolveProjectRoot(ctx, event.sessionID);
              const res = await postSyntheticSubagentNotice(ctx, event.sessionID, info);
              if (!res.ok && !res.skipped) console.log("=== [pipeline] synthetic notice warning ===\n" + (res.error || res.stderr || res.stdout || "failed"));
            } catch (e) {}
          }
          if (event.tool === "question") {
            const questions = state.initInjectedQuestions || event.input?.questions;
            state.initInjectedQuestions = null;
            const answerText = resultText(event.result);
            if (!isResearchQuestion(questions) && !isCommitGateQuestion(questions)) {
              const pairs = parseQuestionAnswerPairs(questions, answerText);
              if (pairs.length) state.initAnswers = [...(state.initAnswers || []), ...pairs];
            }
            if (state.initPreferencesPending && !state.initPreferencesAsked && questionHasTestsPolicy(questions)) {
              state.initPreferencesAsked = true;
            }
            if (state.initArchitecturePending && !state.initArchitectureAsked && questionHasArchitectureQuestion(questions)) {
              state.initArchitectureAsked = true;
            }
            if (state.initContradictionPending && !state.initContradictionAsked && questionHasContradictionQuestion(questions)) {
              state.initContradictionAsked = true;
            }
            if (isResearchQuestion(questions)) {
              const decision = selectedResearchDecision(answerText);
              if (decision) state.researchDecision = decision;
            }
            if (isCommitGateQuestion(questions)) {
              const answers = selectedAnswers(answerText);
              const positive = answers.some(a => /^(Approve|Yes|Commit|Proceed|Confirm)\b/i.test(a) && !/(Cancel|Reject|No\b|Do not|Don't|Decline)/i.test(a));
              if (positive) state.commitApproved = true;
            }
          }
        } catch (e) {}
      });
      if (afterReg) disposers.push(afterReg);
    }

    if (ctx && typeof ctx.permission?.hook === "function") {
      const permReg = await ctx.permission.hook("evaluate", (event) => {
        try {
          if (!event || event.agent !== "pipeline" || !event.sessionID) return;
          if (event.action !== "shell") return;
          const state = getState(event.sessionID);
          const resources = Array.isArray(event.resources) ? event.resources.map(String) : [];
          for (const cmd of resources) {
            if (/\b(git|hg)\s+push\b/.test(cmd)) {
              event.effect = "deny";
              event.message = "PUSH_FORBIDDEN: The pipeline must never push.";
              return;
            }
            if (/\b(git|hg)\s+(add|commit|amend)\b/.test(cmd) && !state.commitApproved) {
              event.effect = "deny";
              event.message = "COMMIT_APPROVAL_REQUIRED: Ask the user the Commit Gate question and receive explicit approval before staging or committing files.";
              return;
            }
          }
        } catch (e) {}
      });
      if (permReg) disposers.push(permReg);
    }
  } catch (e) {}
  return async () => {
    for (const reg of disposers) {
      try { await reg?.dispose?.(); } catch (e2) {}
    }
  };
};

export default { id: "pipeline-controller", server: PipelineController, setup: PipelineController };
