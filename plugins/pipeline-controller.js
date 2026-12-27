// Deterministic pipeline controller: runs stages via subagent sessions, composes
// Stage Summaries/artifacts itself, and enforces stage/research/init/preferences/commit gates.
import fsp from "node:fs/promises";
import pathmod from "node:path";
import crypto from "node:crypto";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { extractResearchActive, parseVerificationCommands, buildVerifyScript, buildResearcherBrief, buildPlannerBrief, summarizeReviewFacts, extractPlanFileList, extractResearchClarification, validateResearchClarificationQuestion, describeResearchClarification } from "../lib/stage-helpers.js";
import { buildPendingQuestionSpec, validatePlanText, buildReviewerRecommendationsSpec, buildCommitGateSpec, buildDiffCommentsSpec, buildReviewFixesSpec, buildBranchRecoverySpec, extractPlanCommitMessage, extractReviewerRecommendations, parseBranchChoice, computeCommitFiles, validateBranchName } from "../lib/pipeline-engine.js";
import { runAssess, runApply } from "../lib/init-engine.js";

const STAGES = ["init", "researcher", "planner", "implementer", "reviewer"];
const STAGE_AGENTS = new Set(STAGES);
const states = new Map();
const childToParent = new Map();

function vcsCalls(command) {
  const calls = [];
  const s = String(command || "");
  const re = /(^|[;&|()\s])(git|hg)(?=\s|$)/g;
  let m;
  while ((m = re.exec(s)) !== null) {
    const after = s.slice(re.lastIndex);
    const segment = after.split(/[;&|\n]/)[0];
    const tokens = segment.trim().split(/\s+/).filter(Boolean);
    let sub = "";
    for (let i = 0; i < tokens.length; i++) {
      const t = tokens[i];
      if (!t) continue;
      if (t.startsWith("-")) {
        if (/^(-C|-c|-R|--git-dir|--work-tree|--namespace|--config|--cwd|--repository|--repo)$/.test(t)) i++;
        continue;
      }
      sub = t.toLowerCase().replace(/^\(?|\)?$/g, "");
      break;
    }
    calls.push({ tool: m[2], sub });
    re.lastIndex = Math.max(re.lastIndex, m.index + m[0].length);
  }
  return calls;
}
const summaryStart = /(?:^|\n)[ \t]*(?:[-*+][ \t]+)?(?:#{1,6}[ \t]*)?(?:\*\*|__)?(?:\d+[.)][ \t]*)?STAGE SUMMARY\b(?:\*\*|__)?[ \t]*:?[ \t]*(?:\*\*|__)?[ \t]*:?[ \t]*(?:\n|$)/i;
const workLogStart = /(?:^|\n)[ \t]*(?:[-*+][ \t]+)?(?:#{1,6}[ \t]*)?(?:\*\*|__)?(?:\d+[.)][ \t]*)?WORK\s+LOG\b[^\n]*(?:\n|$)/i;

function defaultTaskState() {
  return {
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
    researchClarificationPending: false,
    researchClarificationAsked: false,
    researchClarification: null,
    researchClarificationAnswer: "",
    planReady: false,
    implementCompleted: false,
    reviewCompleted: false,
    reviewApproved: false,
    reviewFixPending: false,
    reviewRereviewPending: false,
    reviewRecommendationsPending: false,
    reviewRecommendationsAsked: false,
    reviewRecommendations: "",
    reviewFixAsked: false,
    reviewFixDeclined: false,
    reviewFixText: "",
    reviewFixSource: "",
    reviewRecommendationRounds: 0,
    reviewRecommendationHistory: [],
    reviewRecommendationSnapshot: "",
    reviewRecommendationNote: "",
    diffReviewPhase: false,
    diffReviewResumeAfterFix: false,
    diffReviewSnapshotReady: false,
    diffReviewPatchPath: "",
    diffReviewJsonPath: "",
    diffReviewVcs: "",
    diffReviewFixRounds: 0,
    diffReviewComments: [],
    diffReviewPromptText: "",
    diffReviewPromptMessageID: "",
    pipelineStopped: false,
    stopReason: "",
    goal: "",
    commitApproved: false,
    commitGateAsked: false,
    commitDeclined: false,
    commitDone: false,
    commitGateFiles: [],
    commitGateMessage: "",
    commitGateError: "",
    commitHash: "",
    commitBranch: "",
    selectedBranch: "",
    initAnswers: [],
    initGoal: "",
    initPreflight: null,
    initContradictions: "",
    lastChildId: null,
    finalTimingNoticePosted: false
  };
}

function getState(sessionID) {
  let s = states.get(sessionID);
  if (!s) {
    s = defaultTaskState();
    states.set(sessionID, s);
  }
  return s;
}

const STATE_FILE_REL = ".opencode/pipeline/pipeline-state.json";

async function loadPersistedState(root, sessionID) {
  const state = getState(sessionID);
  if (state._loaded) return state;
  try {
    const raw = await fsp.readFile(pathmod.join(root, STATE_FILE_REL), "utf8");
    const all = JSON.parse(raw);
    const saved = all && all[sessionID];
    if (saved && typeof saved === "object") {
      const def = defaultTaskState();
      for (const k of Object.keys(def)) if (Object.prototype.hasOwnProperty.call(saved, k)) state[k] = saved[k];
    }
  } catch (e) {}
  state._loaded = true;
  return state;
}

async function persistState(root, sessionID, state) {
  try {
    const p = pathmod.join(root, STATE_FILE_REL);
    await fsp.mkdir(pathmod.dirname(p), { recursive: true });
    let all = {};
    try {
      const raw = await fsp.readFile(p, "utf8");
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === "object") all = parsed;
    } catch (e) {}
    const copy = {};
    const def = defaultTaskState();
    for (const k of Object.keys(def)) copy[k] = state[k];
    all[sessionID] = copy;
    await fsp.writeFile(p, JSON.stringify(all, null, 2), "utf8");
  } catch (e) {}
}

async function writePendingQuestionSpec(root, state) {
  const rel = ".opencode/pipeline/pipeline-pending-question.json";
  const abs = pathmod.join(root, rel);
  try {
    let spec = buildPendingQuestionSpec(state.initPreflight || null, state);
    if (!spec && state.reviewRecommendationsPending && !state.reviewRecommendationsAsked) {
      spec = buildReviewerRecommendationsSpec(state.reviewRecommendations || "");
    }
    if (!spec && state.reviewFixPending && !state.reviewFixAsked) {
      spec = buildReviewFixesSpec(state.reviewFixText || "");
    }
    if (!spec && state.reviewApproved && !state.reviewRecommendationsPending && !state.diffReviewPhase && !state.commitApproved && !state.commitGateAsked && !state.commitDeclined && !state.commitDone) {
      const pf = state.initPreflight || {};
      const vcs = pf.vcs || "none";
      if (vcs === "git" || vcs === "hg") {
        const facts = await collectCommitGateFacts(root, state, vcs);
        if (facts.ok) {
          state.commitGateFiles = facts.files;
          state.commitGateMessage = facts.message;
          state.commitGateError = "";
          spec = buildCommitGateSpec({ branch: facts.branch, files: facts.files, message: facts.message, note: state.reviewRecommendationNote || "" });
        } else {
          state.commitGateFiles = [];
          state.commitGateError = facts.error || "COMMIT_GATE_NOT_REACHED";
        }
      }
    }
    if (spec && Array.isArray(spec.questions) && spec.questions.length) {
      await fsp.mkdir(pathmod.dirname(abs), { recursive: true });
      await fsp.writeFile(abs, JSON.stringify(spec, null, 2), "utf8");
      return { spec, rel };
    }
    await removeIfExists(abs);
  } catch (e) {}
  return null;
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

function runVcsCommand(cmd, args, cwd, timeout = 3000, maxBuffer = 1024 * 1024) {
  try {
    const r = spawnSync(cmd, args, { cwd, encoding: "utf8", timeout, maxBuffer });
    return { ok: r.status === 0, status: r.status, stdout: String(r.stdout || ""), stderr: String(r.stderr || ""), error: r.error ? String(r.error.message || r.error) : "" };
  } catch (e) {
    return { ok: false, status: null, stdout: "", stderr: String((e && e.message) || e), error: String((e && e.message) || e) };
  }
}

function isIgnoredSnapshotPath(relPath) {
  const p = String(relPath || "").replace(/^.\//, "");
  return !p || p === ".opencode/pipeline" || p.startsWith(".opencode/pipeline/");
}

function normalizeRecommendationText(value) {
  return String(value || "")
    .toLowerCase()
    .replace(/[`*_~>#]/g, " ")
    .replace(/\s+/g, " ")
    .replace(/^[\s:;,.\-]+|[\s:;,.\-]+$/g, "")
    .trim();
}

async function snapshotEntryFingerprint(rootAbs, relPath, code) {
  const p = String(relPath || "").replace(/\\/g, "/");
  try {
    const abs = pathmod.resolve(rootAbs, p);
    if (abs !== rootAbs && !abs.startsWith(rootAbs + pathmod.sep)) return code + ":" + p + ":outside";
    const st = await fsp.stat(abs);
    if (!st.isFile()) return code + ":" + p + ":nonfile";
    const buf = await fsp.readFile(abs);
    return code + ":" + p + ":" + crypto.createHash("sha256").update(buf).digest("hex");
  } catch (e) {
    return code + ":" + p + ":missing";
  }
}

async function captureFallbackRepoSnapshot(rootAbs) {
  const rows = [];
  async function walk(dir, rel, depth) {
    if (depth > 10 || rows.length > 5000) return;
    let entries;
    try { entries = await fsp.readdir(dir, { withFileTypes: true }); } catch (e) { return; }
    for (const ent of entries) {
      const relPath = rel ? rel + "/" + ent.name : ent.name;
      if (isIgnoredSnapshotPath(relPath)) continue;
      if (ent.isDirectory()) {
        if (/^(?:\.git|\.hg|node_modules|build|cmake-out|dist|target)$/.test(ent.name)) continue;
        await walk(pathmod.join(dir, ent.name), relPath, depth + 1);
      } else if (ent.isFile()) {
        rows.push(await snapshotEntryFingerprint(rootAbs, relPath, "F"));
      }
    }
  }
  await walk(rootAbs, "", 0);
  rows.sort();
  return "fs|" + crypto.createHash("sha256").update(rows.join("\n"), "utf8").digest("hex");
}

// Deterministic fingerprint of project-visible working-tree changes (excluding pipeline artifacts and VCS-ignored files).
// Used to detect whether an implementer recommendation pass actually changed repository files.
async function captureRepoSnapshot(root) {
  const rootAbs = pathmod.resolve(String(root || "."));
  try {
    if (await exists(pathmod.join(rootAbs, ".git"))) {
      const r = runVcsCommand("git", ["status", "--porcelain=v1", "-z", "-uall"], rootAbs, 5000);
      if (r && r.ok) {
        const parts = String(r.stdout || "").split("\0");
        const rows = [];
        for (let i = 0; i < parts.length; i++) {
          const rec = parts[i];
          if (!rec) continue;
          const code = rec.slice(0, 2);
          const p = rec.slice(3);
          if (code[0] === "R" || code[0] === "C" || code[1] === "R" || code[1] === "C") i++;
          if (!p || isIgnoredSnapshotPath(p)) continue;
          rows.push(await snapshotEntryFingerprint(rootAbs, p, code));
        }
        rows.sort();
        return "git|" + crypto.createHash("sha256").update(rows.join("\n"), "utf8").digest("hex");
      }
    }
    const hgMeta = pathmod.join(rootAbs, ".hg");
    if (await exists(hgMeta)) {
      const r = runVcsCommand("hg", ["status", "-mardu", "-0"], rootAbs, 5000);
      if (r && r.ok) {
        const parts = String(r.stdout || "").split("\0");
        const rows = [];
        for (const rec of parts) {
          if (!rec || rec.length < 3) continue;
          const code = rec[0];
          const p = rec.slice(2);
          if (!p || isIgnoredSnapshotPath(p)) continue;
          rows.push(await snapshotEntryFingerprint(rootAbs, p, code));
        }
        rows.sort();
        return "hg|" + crypto.createHash("sha256").update(rows.join("\n"), "utf8").digest("hex");
      }
    }
  } catch (e) {}
  try { return await captureFallbackRepoSnapshot(rootAbs); } catch (e) { return ""; }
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

async function collectCommitGateFacts(root, state, vcsOverride = "") {
  const pf = (state && state.initPreflight) || {};
  let vcs = String(vcsOverride || pf.vcs || "none");
  if (vcs !== "git" && vcs !== "hg") {
    const detected = await detectVcsRoot(root);
    if (detected.vcs === "git" || detected.vcs === "hg") vcs = detected.vcs;
  }
  if (vcs !== "git" && vcs !== "hg") return { ok: false, vcs: "none", error: "UNSUPPORTED_VCS: neither git nor Mercurial (hg) repository detected." };
  const st = vcs === "git" ? runVcsCommand("git", ["status", "--short"], root) : runVcsCommand("hg", ["status", "-mardu"], root);
  if (!st.ok || st.error) {
    const detail = String(st.stderr || st.stdout || st.error || "status command failed").trim().slice(0, 500);
    const error = "VCS_STATUS_FAILED: " + vcs + " status failed while preparing the Commit Gate" + (vcs === "hg" ? " (check .hgignore regex syntax; Mercurial defaults to regex and rejects invalid patterns)" : "") + ": " + detail;
    return { ok: false, vcs, error };
  }
  const files = computeCommitFiles(st.stdout, vcs);
  if (!files.length) {
    const error = "COMMIT_GATE_NO_FILES: Review approved but " + vcs + " status reports no changed files to commit. Check the repository working tree and VCS ignore rules" + (vcs === "hg" ? " (Mercurial .hgignore defaults to regex; bare globs like *.o are invalid)" : "") + ".";
    return { ok: false, vcs, error };
  }
  const planText = (await readIfExists(pathmod.join(root, ".ai-factory", "PLAN.md"))) || "";
  const message = extractPlanCommitMessage(planText) || "chore: update project";
  const br = vcs === "git" ? runVcsCommand("git", ["branch", "--show-current"], root) : runVcsCommand("hg", ["branch"], root);
  const branch = (br.ok && br.stdout.trim()) || state.selectedBranch || pf.branch || "current";
  return { ok: true, vcs, branch, files, message, statusOutput: st.stdout };
}

function normalizeDiffSide(value) {
  const s = String(value || "").trim().toLowerCase();
  if (!s) return "";
  if (/^(?:addition|additions|added|new|right|after)$/.test(s)) return "new";
  if (/^(?:deletion|deletions|deleted|old|left|before|remove|removed)$/.test(s)) return "old";
  return s;
}

function normalizeCommentPath(value) {
  return String(value || "").replace(/\\/g, "/").replace(/^\.\//, "").replace(/^\/+/, "").trim();
}

function normalizeReviewComments(raw) {
  const out = [];
  for (const item of Array.isArray(raw) ? raw : []) {
    if (!item || typeof item !== "object") continue;
    const comment = String(item.comment ?? item.text ?? "").trim();
    const pathValue = normalizeCommentPath(item.path ?? item.file ?? "");
    if (!comment || !pathValue) continue;
    const sel = item.selection && typeof item.selection === "object" ? item.selection : {};
    const rawStart = sel.startLine ?? item.startLine ?? item.start ?? (Array.isArray(item.lines) ? item.lines[0] : undefined);
    const rawEnd = sel.endLine ?? item.stopLine ?? item.endLine ?? item.end ?? item.stop ?? (Array.isArray(item.lines) ? item.lines[1] : undefined);
    let start = Number(rawStart);
    if (!Number.isFinite(start) || start < 1) start = 0;
    let end = Number(rawEnd);
    if (!Number.isFinite(end) || end < 1) end = start;
    if (start && end && end < start) { const tmp = start; start = end; end = tmp; }
    const side = normalizeDiffSide(sel.side ?? item.side ?? item.startSide);
    const endSide = normalizeDiffSide(sel.endSide ?? item.endSide ?? item.end ?? side) || side;
    const preview = String(item.preview ?? item.quote ?? "").replace(/\r/g, "").trim();
    const entry = {
      path: pathValue,
      startLine: start || 0,
      endLine: end || 0,
      side: side || "",
      endSide: endSide || "",
      comment: comment.slice(0, 4000),
      preview: preview.slice(0, 2000)
    };
    if (item.origin) entry.origin = String(item.origin).slice(0, 40);
    if (item.id) entry.id = String(item.id).slice(0, 200);
    out.push(entry);
  }
  return out;
}

function diffReviewCommentKey(c) {
  return [c.id || "", c.path || "", c.startLine || 0, c.endLine || 0, c.side || "", c.endSide || "", c.comment || ""].join("|");
}

function mergeReviewComments(existing, incoming) {
  const out = Array.isArray(existing) ? existing.slice() : [];
  const seen = new Set(out.map(diffReviewCommentKey));
  for (const c of incoming) {
    const key = diffReviewCommentKey(c);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(c);
    if (out.length >= 100) break;
  }
  return out;
}

function clearDiffReviewPromptState(state) {
  state.diffReviewComments = [];
  state.diffReviewPromptText = "";
  state.diffReviewPromptMessageID = "";
}

function formatDiffReviewCommentsForImplementer(comments, note) {
  const list = Array.isArray(comments) ? comments : [];
  const lines = ["User diff-review comments (explicit user-requested fixes from the diff review):"];
  list.forEach((c, i) => {
    const start = Number(c.startLine || 0) || 0;
    const end = Number(c.endLine || c.startLine || 0) || start;
    const loc = start ? (end && end !== start ? ":" + start + "-" + end : ":" + start) : "";
    const sideBits = [];
    if (c.side) sideBits.push(c.side + " side");
    if (c.endSide && c.endSide !== c.side) sideBits.push(c.endSide + " side");
    lines.push((i + 1) + ". " + c.path + loc + (sideBits.length ? " [" + sideBits.join(" -> ") + "]" : "") + " — " + c.comment);
    if (c.preview) lines.push("   quoted: " + String(c.preview).replace(/\s+/g, " ").slice(0, 300));
  });
  const noteText = String(note || "").trim();
  if (noteText) lines.push("", "Additional note from the user: " + noteText);
  return lines.join("\n");
}

function isProceedToCommitGateText(text) {
  const raw = String(text || "").trim();
  if (!raw || raw.length > 160) return false;
  const t = raw.toLowerCase().replace(/[.!?,;:]+$/g, "").replace(/\s+/g, " ").trim();
  if (/^(?:proceed|continue|ready|done|looks good(?: to me)?|lgtm|go ahead|approve(?: commit)?|no comments?|none|skip(?: (?:review|comments))?|return to (?:the )?commit gate|back to (?:the )?commit gate|commit gate)(?: (?:please|thanks?|now|to (?:the )?commit gate))*$/.test(t)) return true;
  return t.length <= 100 && /\b(?:proceed|continue|go|return|back|move on)\b.*\bcommit gate\b/.test(t);
}

function classifyDiffReviewPrompt(state) {
  const comments = Array.isArray(state.diffReviewComments) ? state.diffReviewComments : [];
  const note = String(state.diffReviewPromptText || "").trim();
  if (comments.length) return { kind: "comments", comments, note: "" };
  if (!note) return { kind: "none" };
  if (isProceedToCommitGateText(note)) return { kind: "proceed" };
  return { kind: "note", comments: [], note };
}

function splitSnapshotLines(content) {
  const text = String(content || "");
  if (!text) return { lines: [], noNewline: false, binary: false };
  if (text.indexOf(String.fromCharCode(0)) !== -1) return { lines: [], noNewline: false, binary: true };
  const noNewline = !text.endsWith("\n");
  const body = noNewline ? text : text.slice(0, -1);
  return { lines: body.split("\n"), noNewline, binary: false };
}

function buildAddSnapshotPatch(rel, content) {
  const p = String(rel || "").replace(/\\/g, "/").replace(/^\.\//, "");
  const parsed = splitSnapshotLines(content);
  if (parsed.binary) return "diff --git a/" + p + " b/" + p + "\nnew file mode 100644\nBinary files /dev/null and b/" + p + " differ\n";
  if (!parsed.lines.length) return "diff --git a/" + p + " b/" + p + "\nnew file mode 100644\n";
  const out = ["diff --git a/" + p + " b/" + p, "new file mode 100644", "--- /dev/null", "+++ b/" + p, "@@ -0,0 +1," + parsed.lines.length + " @@"];
  for (const line of parsed.lines) out.push("+" + line);
  if (parsed.noNewline) out.push("\\ No newline at end of file");
  return out.join("\n") + "\n";
}

function buildDeleteSnapshotPatch(rel, content) {
  const p = String(rel || "").replace(/\\/g, "/").replace(/^\.\//, "");
  const parsed = splitSnapshotLines(content);
  if (parsed.binary) return "diff --git a/" + p + " b/" + p + "\ndeleted file mode 100644\nBinary files a/" + p + " and /dev/null differ\n";
  if (!parsed.lines.length) return "diff --git a/" + p + " b/" + p + "\ndeleted file mode 100644\n";
  const out = ["diff --git a/" + p + " b/" + p, "deleted file mode 100644", "--- a/" + p, "+++ /dev/null", "@@ -1," + parsed.lines.length + " +0,0 @@"];
  for (const line of parsed.lines) out.push("-" + line);
  if (parsed.noNewline) out.push("\\ No newline at end of file");
  return out.join("\n") + "\n";
}

function parseGitStatusZ(output) {
  const map = new Map();
  const parts = String(output || "").split("\0");
  for (let i = 0; i < parts.length; i++) {
    const rec = parts[i];
    if (!rec || rec.length < 4) continue;
    const code = rec.slice(0, 2);
    const p = normalizeCommentPath(rec.slice(3));
    if (!p) continue;
    map.set(p, code);
    if (code[0] === "R" || code[0] === "C") i++;
  }
  return map;
}

function parseHgStatusZ(output) {
  const map = new Map();
  for (const rec of String(output || "").split("\0")) {
    if (!rec || rec.length < 3) continue;
    const code = rec[0];
    const p = normalizeCommentPath(rec.slice(2));
    if (p) map.set(p, code);
  }
  return map;
}

async function buildReviewPatch(root, vcs, files) {
  const rootAbs = pathmod.resolve(root);
  const list = Array.from(new Set((Array.isArray(files) ? files : []).map(normalizeCommentPath).filter(Boolean))).sort();
  const chunks = [];
  if (vcs === "git") {
    const headRes = runVcsCommand("git", ["rev-parse", "--verify", "HEAD"], rootAbs, 5000);
    const hasHead = Boolean(headRes.ok && !headRes.error);
    const statusRes = runVcsCommand("git", ["status", "--porcelain=v1", "-z", "-uall"], rootAbs, 5000, 8 * 1024 * 1024);
    if (!statusRes.ok || statusRes.error) {
      return { ok: false, error: "VCS_STATUS_FAILED: git status failed while preparing the diff review snapshot: " + String(statusRes.stderr || statusRes.error || "").trim().slice(0, 400) };
    }
    const codeMap = parseGitStatusZ(statusRes.stdout);
    for (const file of list) {
      const abs = pathmod.resolve(rootAbs, file);
      if (abs !== rootAbs && !abs.startsWith(rootAbs + pathmod.sep)) continue;
      const code = codeMap.get(file) || "";
      if (!hasHead || code === "??") {
        if (await exists(abs)) chunks.push(buildAddSnapshotPatch(file, await fsp.readFile(abs, "utf8")));
        continue;
      }
      const d = runVcsCommand("git", ["diff", "--no-ext-diff", "--no-renames", "--src-prefix=a/", "--dst-prefix=b/", "--unified=3", "HEAD", "--", file], rootAbs, 15000, 16 * 1024 * 1024);
      if (!d.ok || d.error) {
        return { ok: false, error: "REVIEW_SNAPSHOT_FAILED: git diff failed for " + file + ": " + String(d.stderr || d.error || "").trim().slice(0, 300) };
      }
      if (d.stdout.trim()) chunks.push(d.stdout.endsWith("\n") ? d.stdout : d.stdout + "\n");
    }
    return { ok: true, patch: chunks.join(""), head: hasHead ? headRes.stdout.trim() : "" };
  }
  if (vcs === "hg") {
    const statusRes = runVcsCommand("hg", ["status", "-mardu", "-0"], rootAbs, 5000, 8 * 1024 * 1024);
    if (!statusRes.ok || statusRes.error) {
      return { ok: false, error: "VCS_STATUS_FAILED: hg status failed while preparing the diff review snapshot (check .hgignore regex syntax; Mercurial defaults to regex): " + String(statusRes.stderr || statusRes.error || "").trim().slice(0, 400) };
    }
    const codeMap = parseHgStatusZ(statusRes.stdout);
    for (const file of list) {
      const abs = pathmod.resolve(rootAbs, file);
      if (abs !== rootAbs && !abs.startsWith(rootAbs + pathmod.sep)) continue;
      const code = codeMap.get(file) || "";
      if (code === "?") {
        if (await exists(abs)) chunks.push(buildAddSnapshotPatch(file, await fsp.readFile(abs, "utf8")));
        continue;
      }
      if (code === "!") {
        const cat = runVcsCommand("hg", ["cat", "-r", ".", "--", file], rootAbs, 10000, 8 * 1024 * 1024);
        if (!cat.ok || cat.error) {
          return { ok: false, error: "REVIEW_SNAPSHOT_FAILED: hg cat failed for deleted file " + file + ": " + String(cat.stderr || cat.error || "").trim().slice(0, 300) };
        }
        chunks.push(buildDeleteSnapshotPatch(file, cat.stdout));
        continue;
      }
      const d = runVcsCommand("hg", ["diff", "--git", "--unified", "3", "--", file], rootAbs, 15000, 16 * 1024 * 1024);
      if (!d.ok || d.error) {
        return { ok: false, error: "REVIEW_SNAPSHOT_FAILED: hg diff failed for " + file + ": " + String(d.stderr || d.error || "").trim().slice(0, 300) };
      }
      if (d.stdout.trim()) chunks.push(d.stdout.endsWith("\n") ? d.stdout : d.stdout + "\n");
    }
    const id = runVcsCommand("hg", ["log", "-r", ".", "-T", "{node}"], rootAbs, 5000);
    return { ok: true, patch: chunks.join(""), head: id.ok ? id.stdout.trim() : "" };
  }
  return { ok: false, error: "UNSUPPORTED_VCS: diff review requires git or Mercurial (hg)." };
}

async function captureReviewSnapshot(root, state, facts) {
  const built = await buildReviewPatch(root, facts.vcs, facts.files);
  if (!built.ok) return built;
  const dir = pathmod.join(root, ".opencode", "pipeline");
  await fsp.mkdir(dir, { recursive: true });
  const patchRel = ".opencode/pipeline/pipeline-review.patch";
  const jsonRel = ".opencode/pipeline/pipeline-review.json";
  await fsp.writeFile(pathmod.join(root, patchRel), built.patch || "", "utf8");
  const meta = {
    schema: 1,
    vcs: facts.vcs,
    branch: facts.branch || "",
    head: built.head || "",
    files: facts.files,
    message: facts.message || "",
    patch: patchRel,
    fixRounds: Number(state.diffReviewFixRounds || 0) || 0
  };
  await fsp.writeFile(pathmod.join(root, jsonRel), JSON.stringify(meta, null, 2) + "\n", "utf8");
  return { ok: true, vcs: facts.vcs, branch: facts.branch, files: facts.files, message: facts.message, patchRel, jsonRel, patchBytes: Buffer.byteLength(built.patch || "") };
}

async function ensureDiffReviewSnapshot(root, state) {
  const patchRelConst = ".opencode/pipeline/pipeline-review.patch";
  const jsonRelConst = ".opencode/pipeline/pipeline-review.json";
  if (state.diffReviewSnapshotReady && state.diffReviewPatchPath === patchRelConst && await exists(pathmod.join(root, patchRelConst))) {
    return {
      ok: true,
      vcs: state.diffReviewVcs || (state.initPreflight || {}).vcs || "",
      branch: (state.initPreflight || {}).branch || state.selectedBranch || "current",
      files: Array.isArray(state.commitGateFiles) ? state.commitGateFiles : [],
      message: state.commitGateMessage || "",
      patchRel: patchRelConst,
      jsonRel: jsonRelConst
    };
  }
  const pf = state.initPreflight || {};
  let vcs = String(pf.vcs || "");
  if (vcs !== "git" && vcs !== "hg") {
    const detected = await detectVcsRoot(root);
    vcs = detected.vcs;
  }
  if (vcs !== "git" && vcs !== "hg") return { ok: false, error: "UNSUPPORTED_VCS: diff review requires git or Mercurial (hg)." };
  const facts = await collectCommitGateFacts(root, state, vcs);
  if (!facts.ok) return { ok: false, error: facts.error };
  state.commitGateFiles = facts.files;
  state.commitGateMessage = facts.message;
  state.commitGateError = "";
  const snap = await captureReviewSnapshot(root, state, facts);
  if (!snap.ok) return snap;
  state.diffReviewPatchPath = snap.patchRel;
  state.diffReviewJsonPath = snap.jsonRel;
  state.diffReviewVcs = snap.vcs;
  state.diffReviewSnapshotReady = true;
  return snap;
}

function buildDiffReviewHintMessage(snap, state) {
  const vcs = snap.vcs || "git";
  const files = Array.isArray(snap.files) ? snap.files : [];
  const lines = [];
  lines.push("## Diff review before commit approval");
  if (Number(state.diffReviewFixRounds || 0) > 0) {
    lines.push("Diff-review round " + Number(state.diffReviewFixRounds) + ": your comments were sent to the implementer and the reviewer re-approved the updated changes. No commit has been made yet.");
  } else {
    lines.push("Reviewer approved the implementation. No commit has been made yet.");
  }
  lines.push("Proposed commit files: " + (files.length ? files.join(", ") : "(none)"));
  lines.push("Commit message: " + (snap.message || state.commitGateMessage || ""));
  lines.push("Snapshot: `" + (snap.patchRel || ".opencode/pipeline/pipeline-review.patch") + "` (full patch) and `" + (snap.jsonRel || ".opencode/pipeline/pipeline-review.json") + "` (metadata).");
  lines.push("");
  lines.push("**Desktop:** open the built-in Review panel (Review and files / Toggle review) — nothing opens automatically. Use the default uncommitted/working diff view, add comments on diff lines, then press Send. I will ask whether to send them to the implementer for fixes.");
  if (vcs === "hg") {
    lines.push("**TUI:** run `/diff` and select **Uncommitted** (on Mercurial, Branch/All and Last turn are unavailable or empty), or read the snapshot patch file. You can also type fix notes with `file:line` references.");
    lines.push("Mercurial note: use the working/uncommitted view for the diff; Branch and Last turn do not work reliably for Mercurial.");
  } else {
    lines.push("**TUI:** run `/diff` (Uncommitted is the safest source; other sources and the snapshot patch file also work). You can also type fix notes with `file:line` references.");
  }
  lines.push("");
  lines.push("When done, submit your line comments (or a plain fix request), or reply `Proceed to Commit Gate` to get the commit approval form. Nothing is committed without explicit approval.");
  return lines.join("\n");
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
    const st = runVcsCommand("hg", ["status", "-mardu"], root);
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
    const tracked = runVcsCommand("hg", ["files", "--", ...INIT_REQUIRED_FILES, ".hgignore"], root);
    out.trackedStable = tracked.ok ? tracked.stdout.split(/\r?\n/).map((s) => s.trim()).filter(Boolean) : [];
    const stableStatus = runVcsCommand("hg", ["status", "-mardu", "--", ...INIT_REQUIRED_FILES, ".hgignore"], root);
    out.stableStatus = stableStatus.ok ? stableStatus.stdout.split(/\r?\n/).filter(Boolean).slice(0, 20) : [];
  }
  out.suggestedBranch = suggested;
  return out;
}

function cleanGoalText(value) {
  let s = String(value || "").trim();
  s = s.replace(/\bMode:\s*[A-Z_]+[\s\S]*$/i, "").replace(/\bFollow your stage prompt[\s\S]*$/i, "").trim();
  if (!s || /^\.{1,2}$/.test(s)) return "";
  return s;
}

function extractGoalText(prompt) {
  const m = /(?:^|\n)\s*Goal:\s*([^\n]+)/i.exec(String(prompt || ""));
  if (!m) return "";
  return cleanGoalText(m[1]);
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

async function postSynthetic(ctx, sessionID, payload) {
  if (!sessionID || !String(sessionID).startsWith("ses_")) return { ok: false, skipped: true };
  const body = { ...payload, sessionID };
  const fns = [];
  try { if (ctx && ctx.session && typeof ctx.session.synthetic === "function") fns.push(() => ctx.session.synthetic(body)); } catch (e) {}
  try { if (ctx && ctx.data && ctx.data.session && typeof ctx.data.session.synthetic === "function") fns.push(() => ctx.data.session.synthetic(body)); } catch (e) {}
  for (const fn of fns) {
    try { await fn(); return { ok: true }; } catch (e) { return { ok: false, error: String((e && e.message) || e) }; }
  }
  return { ok: false, skipped: true };
}

async function postSyntheticRunningNotice(ctx, sessionID, info) {
  if (!info || !info.stage || !info.childId) return { ok: false, skipped: true };
  const payload = {
    text: "Stage " + info.stage + " is running in subagent session " + info.childId + " (click to watch it live).",
    description: "[" + info.stage + "] running — click to watch subagent session",
    metadata: { source: "subagent", childID: info.childId, agent: info.stage + " event", state: "running", stage: info.stage },
    resume: false,
    delivery: "steer"
  };
  return postSynthetic(ctx, sessionID, payload);
}

async function postSyntheticSubagentNotice(ctx, sessionID, info) {
  if (!info || !info.childId) return { ok: false, skipped: true };
  const description = "[" + info.stage + "] Stage Summary (" + (info.duration || "") + "): " + info.summaryPath;
  const text = "Stage Summary (" + info.stage + ", " + (info.duration || "") + ") written to " + info.summaryPath;
  const payload = {
    text,
    description,
    metadata: { source: "subagent", childID: info.childId, agent: info.stage, state: "completed", stage: info.stage, summaryPath: info.summaryPath, duration: info.duration || "", elapsedSeconds: info.elapsedSeconds || 0 },
    resume: false,
    delivery: "steer"
  };
  return postSynthetic(ctx, sessionID, payload);
}

async function postSyntheticFinalTimingNotice(ctx, sessionID, info) {
  const text = "FINAL_TIMING_TABLE_REQUIRED: Your final assistant message MUST include this exact timing table verbatim:\n\n" + String(info.markdown || "").trim();
  const metadata = { source: "subagent", agent: "pipeline", state: "completed", stage: "timing", summaryPath: info.summaryPath || ".opencode/pipeline/pipeline-timing-summary.md", elapsedSeconds: 0 };
  if (info.childId) metadata.childID = info.childId;
  const payload = {
    text,
    description: "[pipeline] Final Timing Summary — include the timing table verbatim in your final message",
    metadata,
    resume: false,
    delivery: "steer"
  };
  return postSynthetic(ctx, sessionID, payload);
}

function formatDurationSeconds(seconds) {
  const s = Math.max(0, Math.round(Number(seconds) || 0));
  return s < 60 ? s + "s" : Math.floor(s / 60) + "m " + (s % 60) + "s";
}

function buildTimingSummaryMarkdown(timings, state) {
  const list = Array.isArray(timings) ? timings : [];
  const skipResearch = Boolean(state && state.researchDecision === "skip" && !list.some((t) => t.stage === "researcher"));
  const rows = [];
  let skippedAdded = false;
  for (const t of list) {
    rows.push("| " + (t.label || t.stage) + " | " + (t.duration || formatDurationSeconds(t.elapsedSeconds)) + " |");
    if (skipResearch && !skippedAdded && t.stage === "init") {
      rows.push("| researcher (skipped) | — |");
      skippedAdded = true;
    }
  }
  if (skipResearch && !skippedAdded) rows.push("| researcher (skipped) | — |");
  if (!rows.length) rows.push("| (no stages executed) | — |");
  const total = list.reduce((sum, t) => sum + (Number(t.elapsedSeconds) || 0), 0);
  return "## Timing Summary\n\n| Stage | Duration |\n|---|---|\n" + rows.join("\n") + "\n\n**Total stage time:** " + formatDurationSeconds(total);
}

async function writeTimingSummaryFile(root, timings, state) {
  const markdown = buildTimingSummaryMarkdown(timings, state) + "\n";
  const rel = ".opencode/pipeline/pipeline-timing-summary.md";
  const abs = pathmod.join(root, rel);
  await fsp.mkdir(pathmod.dirname(abs), { recursive: true });
  await fsp.writeFile(abs, markdown, "utf8");
  return { rel, abs, markdown, markdownTrimmed: markdown.trim() };
}

async function readTimingsFile(root) {
  try {
    const abs = pathmod.join(root, ".opencode/pipeline/pipeline-timings.json");
    if (!(await exists(abs))) return [];
    const parsed = JSON.parse(await fsp.readFile(abs, "utf8"));
    return Array.isArray(parsed) ? parsed : [];
  } catch (e) {
    return [];
  }
}

async function ensureTimingSummary(root, state) {
  const timings = await readTimingsFile(root);
  return writeTimingSummaryFile(root, timings, state);
}

function appendBlockToResult(event, block) {
  const r = event.result;
  if (typeof r === "string") {
    event.result = (r.trim() ? r.replace(/\s+$/, "") + "\n\n" : "") + block;
    return;
  }
  if (!r || typeof r !== "object") {
    event.result = { output: block, content: [{ type: "text", text: block }] };
    return;
  }
  let touched = false;
  if (typeof r.output === "string") {
    r.output = (r.output.trim() ? r.output.replace(/\s+$/, "") + "\n\n" : "") + block;
    touched = true;
  }
  if (typeof r.content === "string") {
    r.content = (r.content.trim() ? r.content.replace(/\s+$/, "") + "\n\n" : "") + block;
    touched = true;
  } else if (Array.isArray(r.content)) {
    r.content.push({ type: "text", text: block });
    touched = true;
  } else if (r.content && typeof r.content === "object" && typeof r.content.text === "string") {
    r.content.text = (r.content.text.trim() ? r.content.text.replace(/\s+$/, "") + "\n\n" : "") + block;
    touched = true;
  }
  if (!touched) r.output = block;
}

function appendFinalTimingToResult(event, timing) {
  const block = "FINAL_TIMING_TABLE_REQUIRED (controller-injected; your next final assistant message MUST include this exact timing table verbatim and never omit it):\n\n" + String(timing.markdownTrimmed || timing.markdown || "").trim() + "\n";
  appendBlockToResult(event, block);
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
  return "STAGE: " + stage + " | elapsedSeconds=" + elapsedSeconds + " | duration=" + duration + "\nSUMMARY_FILE: " + summaryRel + "\nTIMING_SUMMARY_FILE: .opencode/pipeline/pipeline-timing-summary.md\n" + directive + "\n\n" + summary;
}

async function prepareInitFastInput(root, baseAbs, prompt, preflight, fastMode, state) {
  const engineSrc = await fsp.readFile(fileURLToPath(new URL("../lib/init-engine.js", import.meta.url)), "utf8");
  const reportRel = ".opencode/pipeline/init-fast-report.md";
  await removeIfExists(pathmod.join(baseAbs, "init-fast-report.md"));
  await fsp.writeFile(pathmod.join(baseAbs, "init-engine.mjs"), engineSrc, "utf8");
  const engineInput = {
    mode: fastMode,
    projectRoot: root,
    preflight,
    prompt,
    goal: stateGoalText(state),
    answers: (state && state.initAnswers) || [],
    reportPath: reportRel
  };
  await fsp.writeFile(pathmod.join(baseAbs, "init-engine-input.json"), JSON.stringify(engineInput, null, 2), "utf8");
  return engineInput;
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
    const keptGoal = state ? { goal: state.goal || "", initGoal: state.initGoal || "" } : null;
    if (state) Object.assign(state, defaultTaskState());
    if (state && keptGoal) {
      state.goal = cleanGoalText(keptGoal.goal) || keptGoal.goal;
      state.initGoal = cleanGoalText(keptGoal.initGoal) || (cleanGoalText(keptGoal.goal) ? cleanGoalText(keptGoal.goal) : "");
    }
    for (const name of STAGES) {
      await removeIfExists(pathmod.join(baseAbs, "pipeline-" + name + ".md"));
      await removeIfExists(pathmod.join(baseAbs, "pipeline-" + name + "-summary.md"));
    }
    await removeIfExists(pathmod.join(baseAbs, "pipeline-init-apply-brief.md"));
    await removeIfExists(pathmod.join(baseAbs, "pipeline-timing-summary.md"));
    await removeIfExists(timingsAbs);
    if (state) state.finalTimingNoticePosted = false;
  }

  let parentInfo = null;
  try { if (typeof ctx.session?.get === "function") parentInfo = await ctx.session.get({ sessionID: context.sessionID }); } catch (e) {}
  let child = null;
  let text = "";
  let fastMode = "";
  let directInitUsed = false;
  try {
    let initPreflight = null;
    if (stage === "init") {
      try {
        initPreflight = await buildInitPreflight(root, prompt);
      } catch (e) {
        warnings.push("INIT_PREFLIGHT_FAILED: " + String((e && e.message) || e));
      }
      if (initPreflight && state) state.initPreflight = initPreflight;
      fastMode = initPreflight ? selectFastInitMode(stage, prompt, initPreflight, state) : "";
      if (fastMode) {
        try {
          const engineInput = await prepareInitFastInput(root, baseAbs, prompt, initPreflight, fastMode, state);
          if (input.directInit) {
            try {
              const res = fastMode === "assess" ? await runAssess(root, engineInput) : await runApply(root, engineInput);
              text = String((res && res.report) || "");
              if (text && !text.endsWith("\n")) text += "\n";
              await fsp.writeFile(pathmod.join(baseAbs, "init-fast-report.md"), text, "utf8");
              directInitUsed = true;
            } catch (e) {
              warnings.push("INIT_FAST_DIRECT_FAILED: " + String((e && e.message) || e));
            }
          }
        } catch (e) {
          warnings.push("INIT_FAST_SETUP_FAILED: " + String((e && e.message) || e));
          fastMode = "";
        }
      }
    }
    if (directInitUsed) {
      // Deterministic init engine executed in-process; no child model session was created.
    } else {
    child = await ctx.session.create({
      agent: stage,
      title: "pipeline-" + stage,
      location: parentInfo?.location || ctx?.location || undefined
    });
    try {
      if (child && child.id && context && context.sessionID) childToParent.set(String(child.id), String(context.sessionID));
      if (state && child && child.id) state.lastChildId = child.id;
    } catch (e) {}
    try {
      const running = await postSyntheticRunningNotice(ctx, context && context.sessionID, { stage, childId: child && child.id });
      if (running && running.error) warnings.push("RUNNING_NOTICE_FAILED: " + running.error);
    } catch (e) {
      warnings.push("RUNNING_NOTICE_FAILED: " + String((e && e.message) || e));
    }
    let childPrompt = prompt;
    if (stage === "init") {
      if (fastMode) {
        childPrompt = "DETERMINISTIC INIT FAST PATH (" + fastMode + "). Do not read skills, do not write project files, do not ask questions. Run exactly one shell command inside execute:\nconst r = await tools.shell({ command: \"node .opencode/pipeline/init-engine.mjs\" });\nconsole.log(r.output);\nThen return the script stdout VERBATIM as your final assistant message (it already contains the complete INIT report including STAGE SUMMARY and WORK LOG); add no extra commentary. If the command fails, return INIT_STATUS: BLOCKED with the exact error.";
      } else if (initPreflight) {
        childPrompt = prompt + "\n\nINIT_PREFLIGHT (controller-computed read-only; trust these facts and do not re-run these checks):\n" + JSON.stringify(initPreflight);
        if (/APPLY_ANSWERS/i.test(prompt)) {
          try {
            const brief = await buildInitApplyBrief(root, prompt, initPreflight);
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
        const goal = extractGoalText(prompt) || stateGoalText(state);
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
        const goal = extractGoalText(prompt) || stateGoalText(state);
        const brief = buildPlannerBrief({ goal, contextFiles: ctxDocs.contextFiles, configYaml: ctxDocs.configYaml, researchText, researchMetadata, policyHints: policyHintsFromPrompt(prompt) });
        const briefRel = ".opencode/pipeline/pipeline-planner-brief.md";
        await fsp.writeFile(pathmod.join(baseAbs, "pipeline-planner-brief.md"), brief, "utf8");
        childPrompt += "\n\nPLANNER_BRIEF: " + briefRel + " (read ONCE at start: const brief = (await tools.read({ path: \"" + briefRel + "\" })).content; use it as authoritative context/research; do not re-read full context/research files; include the required Verification Commands sh block in PLAN.md)";
      } catch (e) {
        warnings.push("PLANNER_BRIEF_FAILED: " + String((e && e.message) || e));
      }
      if (state && state.researchClarificationAnswer) {
        childPrompt += "\n\nRESEARCH_CLARIFICATION_ANSWER (binding user answer to the Research Clarification Gate; planner MUST honor the chosen option and open-question answers):\n" + state.researchClarificationAnswer;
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
          let vcsStatusError = "";
          let branch = pf.branch || null;
          if (pf.vcs === "git" || pf.vcs === "hg") {
            const statusRes = pf.vcs === "git"
              ? runVcsCommand("git", ["status", "--short"], root)
              : runVcsCommand("hg", ["status", "-mardu"], root);
            if (statusRes.ok) {
              statusOut = statusRes.stdout || "";
            } else {
              vcsStatusError = String(statusRes.stderr || statusRes.stdout || "status command failed").trim().slice(0, 600);
            }
          }
          const statusLines = statusOut.split(/\r?\n/).filter(Boolean);
          const changedFiles = parseChangedPaths(statusOut);
          const planFiles = extractPlanFileList(planText);
          const facts = summarizeReviewFacts({
            statusLines,
            changedFiles,
            planFiles,
            ignore: { ignoreFileExists: pf.ignoreFileExists, stableIgnored: pf.stableIgnored || [], workingIgnored: pf.workingIgnored || null, ok: (pf.vcs !== "git" || (Boolean(pf.workingIgnored && pf.workingIgnored[".opencode/"] && pf.workingIgnored[".ai-factory/PLAN.md"] && pf.workingIgnored[".ai-factory/RESEARCH.md"]) && (pf.stableIgnored || []).length === 0)) },
            verifyScript: verifyRel,
            branch,
            vcsStatusError
          });
          childPrompt += "\n\nREVIEW_FACTS (controller-computed; trust facts, verify plan/acceptance semantically):\n" + JSON.stringify(facts);
          if (vcsStatusError) childPrompt += "\n\nVCS_STATUS_ERROR: " + vcsStatusError + " — the repository VCS cannot read the working tree (most likely invalid ignore-file syntax; Mercurial .hgignore defaults to regex and rejects bare globs like *.o/*.a unless syntax: glob is declared). Report this as a Critical repository error, require fixing the ignore patterns, and return STATUS: CHANGES_REQUIRED; do NOT approve.";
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
  let researchTextCache = "";
  if (stage === "researcher") {
    const researchAbs = pathmod.join(root, ".ai-factory", "RESEARCH.md");
    if (await exists(researchAbs)) {
      artifactContent = "**Full research report:** [.ai-factory/RESEARCH.md](" + researchAbs + ")\n\n" + text;
      try {
        const researchText = await readIfExists(researchAbs);
        researchTextCache = researchText || "";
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
  try { await writeTimingSummaryFile(root, timings, state); if (state) state.finalTimingNoticePosted = false; } catch (e) {
    warnings.push("TIMING_SUMMARY_WRITE_FAILED: " + String((e && e.message) || e));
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
  let researchClarification = null;
  if (stage === "researcher") researchClarification = extractResearchClarification(parts.summaryBody || "", researchTextCache || "");
  try {
    await fsp.writeFile(summaryAbs, summaryMarkdown + "\n", "utf8");
  } catch (e) {
    warnings.push("SUMMARY_WRITE_FAILED: " + String((e && e.message) || e));
  }
  let result = buildSummaryResult(stage, artifactAbs, artifact, duration, elapsedSeconds, workLogBody, parts.summaryBody, summaryRel, summaryAbs);
  if (researchMetadata) {
    result = "RESEARCH_METADATA: Updated=" + researchMetadata.updated + " | SHA256=" + researchMetadata.sha256 + "\n" + result;
  }
  const childId = child && child.id ? child.id : null;
  try {
    const done = await postSyntheticSubagentNotice(ctx, context.sessionID, { stage, childId, summaryPath: summaryRel, duration, elapsedSeconds });
    if (done && done.error) warnings.push("COMPLETION_NOTICE_FAILED: " + done.error);
  } catch (e) {
    warnings.push("COMPLETION_NOTICE_FAILED: " + String((e && e.message) || e));
  }
  if (warnings.length) console.log("=== [" + stage + "] warnings ===\n" + warnings.join("\n"));
  return { result, summaryBody: parts.summaryBody, workLogBody, warnings, elapsedSeconds, duration, hasSummary: parts.hasSummary, researchMetadata, researchClarification, summaryPath: summaryRel, summaryAbs, summaryMarkdown, timingSummaryPath: ".opencode/pipeline/pipeline-timing-summary.md", childId };
}

async function recordStageResult(state, stage, input, result, root = "") {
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
    if (status.includes("NEEDS_INPUT")) {
      state.initPreferencesPending = true;
    } else if (status.includes("READY")) {
      const preferencesResolved = isApply || state.initApplyDone || Boolean(state.initPreferencesAsked && !state.initNeedsApply);
      state.initPreferencesPending = !preferencesResolved;
    }
  } else if (stage === "researcher") {
    state.researchCompleted = true;
    const clar = result.researchClarification || extractResearchClarification(result.summaryBody || "", "");
    if (clar && clar.needsClarification) {
      state.researchClarificationPending = true;
      state.researchClarificationAsked = false;
      state.researchClarification = clar;
      state.researchClarificationAnswer = "";
    } else {
      state.researchClarificationPending = false;
      state.researchClarificationAsked = false;
      state.researchClarification = null;
    }
  } else if (stage === "planner") {
    state.planReady = status.includes("PLAN_READY");
  } else if (stage === "implementer") {
    const implBody = String(result.summaryBody || "");
    if (/\bIMPLEMENTER_STATUS:\s*STALLED\b/i.test(implBody) || /\bSTALLED\b/i.test(implBody)) {
      state.pipelineStopped = true;
      state.stopReason = "Implementer reported STALLED; see implementer Stall Handoff.";
    }
    state.implementCompleted = true;
    state.diffReviewSnapshotReady = false;
    const recFixPass = Boolean(state.reviewFixPending && state.reviewFixSource === "recommendations");
    if (recFixPass) {
      const before = String(state.reviewRecommendationSnapshot || "");
      const recs = String(state.reviewFixText || state.reviewRecommendations || "").trim();
      const after = root ? await captureRepoSnapshot(root) : "";
      const unchanged = Boolean(before && after && before === after);
      state.reviewFixPending = false;
      state.reviewFixSource = "";
      state.reviewRecommendationSnapshot = "";
      state.reviewFixAsked = false;
      if (unchanged) {
        // Implementer made no repository changes (e.g. optional/environment-only recommendation):
        // treat it as not applicable, keep the APPROVED verdict, and skip redundant re-review.
        state.reviewApproved = true;
        state.reviewRereviewPending = false;
        state.reviewCompleted = true;
        state.reviewRecommendationNote = "Implementer made no repository changes; recommendation treated as not applicable: " + recs.slice(0, 600);
      } else {
        state.reviewApproved = false;
        state.reviewRereviewPending = true;
        state.reviewRecommendationNote = "";
      }
    } else if (state.reviewFixPending || state.reviewApproved) {
      state.reviewFixPending = false;
      state.reviewApproved = false;
      state.reviewFixSource = "";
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
      state.reviewFixAsked = false;
      state.reviewFixDeclined = false;
      state.reviewFixText = body;
      state.reviewFixSource = "changes";
      state.reviewRecommendationSnapshot = "";
      state.reviewRecommendationsPending = false;
      state.reviewRecommendationsAsked = false;
      state.reviewRecommendations = "";
      state.reviewRecommendationNote = "";
      state.pipelineStopped = false;
    } else if (verdict === "APPROVED") {
      state.reviewApproved = true;
      state.reviewFixPending = false;
      state.reviewRereviewPending = false;
      state.reviewFixAsked = false;
      state.reviewFixDeclined = false;
      state.reviewFixSource = "";
      state.reviewRecommendationSnapshot = "";
      state.commitGateAsked = false;
      state.commitApproved = false;
      state.commitDeclined = false;
      state.pipelineStopped = false;
      if (state.diffReviewResumeAfterFix) {
        state.diffReviewResumeAfterFix = false;
        state.diffReviewPhase = true;
        state.diffReviewSnapshotReady = false;
        clearDiffReviewPromptState(state);
      }
      const recs = extractReviewerRecommendations(body);
      const rounds = Number(state.reviewRecommendationRounds || 0);
      const history = Array.isArray(state.reviewRecommendationHistory) ? state.reviewRecommendationHistory : [];
      const normRecs = normalizeRecommendationText(recs);
      const repeated = Boolean(normRecs && history.includes(normRecs));
      if (recs && rounds < 1 && !repeated) {
        state.reviewRecommendationsPending = true;
        state.reviewRecommendationsAsked = false;
        state.reviewRecommendations = recs;
        state.reviewRecommendationNote = "";
      } else {
        state.reviewRecommendationsPending = false;
        state.reviewRecommendationsAsked = false;
        state.reviewRecommendations = "";
        state.reviewRecommendationNote = recs
          ? "Not re-sent to implementer (recommendation round already used or repeated): " + recs.slice(0, 600)
          : "";
      }
    } else {
      state.reviewApproved = false;
      state.reviewFixPending = false;
      state.reviewRereviewPending = false;
      state.reviewFixSource = "";
      state.reviewRecommendationsPending = false;
      state.reviewRecommendationsAsked = false;
      state.reviewRecommendations = "";
      state.reviewRecommendationNote = "";
      state.reviewRecommendationSnapshot = "";
    }
  }
}

function validateStagePreconditions(state, stage, input) {
  const promptText = String(input && input.prompt || "").trim();
  if (!promptText) throw new Error("STAGE_PROMPT_REQUIRED: pipeline_stage requires a non-empty dynamic stage prompt for " + stage + ". Do not call pipeline_stage on a completed stage to obtain artifacts; read artifact files with Bun.file(path).text() instead.");
  if (stage === "init") {
    if (/APPLY_ANSWERS/i.test(promptText)) {
      const alreadyReady = /\bREADY\b/i.test(String(state.initStatus || ""));
      if (state.initSeen && alreadyReady && !state.initNeedsApply && !state.initContradictions) {
        throw new Error("INIT_APPLY_NOT_REQUIRED: Init already reported READY for an existing stable project. Do not run init APPLY_ANSWERS or rewrite .ai-factory/** or AGENTS.md; ask any pending Init Clarification Gate questions, prepare the branch, then proceed directly to the Research stage question / planner.");
      }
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
    if (state.researchClarificationPending && !state.researchClarificationAsked) {
      throw new Error("RESEARCH_CLARIFICATION_REQUIRED: Researcher listed options/open questions (" + describeResearchClarification(state.researchClarification) + "). Ask the user the Research Clarification Gate question via question with ALL listed options and open questions, wait for the answer, then run planner with the chosen option.");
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

function isReviewerRecommendationsQuestion(questions) {
  return /reviewer recommendations/i.test(questionSummary(questions));
}

function isReviewFixesQuestion(questions) {
  const s = questionSummary(questions);
  return /review fixes/i.test(s) || /send these reviewer fixes/i.test(s);
}

function isDiffCommentsQuestion(questions) {
  const s = questionSummary(questions);
  return /diff[- ]review comments/i.test(s) || /send these diff(?:-review)? comments/i.test(s);
}

function missingSetupQuestionParts(questions) {
  const s = questionSummary(questions);
  const missing = [];
  if (!/UI language/i.test(s)) missing.push("aif setup UI language question");
  if (!/artifact language/i.test(s)) missing.push("aif setup artifact language question");
  if (!/generated files/i.test(s)) missing.push("aif setup generated files handling question");
  return missing;
}

function missingArchitectureQuestionParts(questions) {
  const s = questionSummary(questions);
  const missing = [];
  if (!/architect/i.test(s)) missing.push("architecture question");
  for (const label of ["Layered Architecture", "Structured Modules", "Explicit Architecture", "Microservices"]) {
    if (!s.includes(label)) missing.push(label + " option");
  }
  if (!/variant/i.test(s)) missing.push("structural variant/style policy");
  if (!/style/i.test(s)) missing.push("action organization style");
  if (!/alignment/i.test(s)) missing.push("alignment policy");
  if (/Flat\s*\/\s*no structure|Flat Architecture|Minimal Architecture/i.test(s)) missing.push("remove non-canonical architecture option (Flat / no structure)");
  return missing;
}

function missingPreferenceQuestionParts(questions) {
  const s = questionSummary(questions);
  const missing = [];
  if (!/(?:tests?[ \t]*policy|write tests|skip tests)/i.test(s)) missing.push("Tests policy");
  if (!/\byes\b/i.test(s) || !/\bno\b/i.test(s)) missing.push("Tests policy Yes/No options");
  if (!/logging/i.test(s)) missing.push("Logging");
  if (!/documentation/i.test(s)) missing.push("Documentation policy");
  if (!/(?:commit[ \t]*strategy|single commit|commit at end)/i.test(s)) missing.push("Commit strategy");
  if (!/(?:methodology|implementation-first|test-driven)/i.test(s)) missing.push("Methodology");
  return missing;
}

function missingBranchQuestionParts(state, questions) {
  const pf = state.initPreflight || {};
  if (pf.vcs !== "git" && pf.vcs !== "hg") return [];
  const s = questionSummary(questions);
  return /branch/i.test(s) ? [] : ["Branch question (create suggested branch / use current branch)"];
}

function missingContradictionQuestionParts(questions) {
  const s = questionSummary(questions);
  const missing = [];
  if (!/contradict/i.test(s)) missing.push("quoted context contradictions");
  if (!/DESCRIPTION/i.test(s)) missing.push("DESCRIPTION.md side of the contradiction");
  if (!/(?:ARCHITECTURE|RULES|AGENTS|config)/i.test(s)) missing.push("ARCHITECTURE/RULES/AGENTS/config side of the contradiction");
  if (!/Align implementation/i.test(s)) missing.push("align-and-update-DESCRIPTION/RULES resolution option");
  if (!/Simplify\/replace architecture/i.test(s)) missing.push("simplify/replace-architecture resolution option");
  if (!/Revise architecture/i.test(s)) missing.push("revise-architecture resolution option");
  return missing;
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

async function detectExistingArchitectureToken(root) {
  try {
    const arch = await readIfExists(pathmod.join(root, ".ai-factory", "ARCHITECTURE.md"));
    if (!arch) return "";
    const m = /Layered Architecture|Structured Modules|Explicit Architecture|Microservices/i.exec(arch);
    return m ? detectFastArchitectureToken(m[0]) : "";
  } catch (e) {
    return "";
  }
}

function selectFastInitMode(stage, prompt, preflight, state) {
  if (stage !== "init" || !preflight) return "";
  if (/ASSESS_ONLY/i.test(prompt)) return "assess";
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
  if (state.pipelineStopped) return "";
  if (!state.initSeen) return "init";
  if (state.initNeedsApply && !state.initApplyDone) {
    if (state.initContradictionPending && !state.initContradictionAsked) return "Init contradiction resolution question";
    if (state.initArchitecturePending && !state.initArchitectureAsked) return "Init Clarification Gate question";
    return "init APPLY_ANSWERS";
  }
  if (state.initPreferencesPending && !state.initPreferencesAsked) return "Init Clarification Gate question";
  if (!state.researchDecision) return "Research stage question";
  if (state.researchDecision === "run" && !state.researchCompleted) return "researcher";
  if (state.researchClarificationPending && !state.researchClarificationAsked) return "Research Clarification Gate question";
  if (!state.planReady) return "planner";
  if (!state.implementCompleted) return "implementer";
  if (state.reviewFixPending) return "implementer fix";
  if (state.reviewRereviewPending) return "reviewer re-review";
  if (!state.reviewApproved) return "reviewer";
  if (state.reviewRecommendationsPending && !state.reviewRecommendationsAsked) return "Reviewer recommendations question";
  if (state.diffReviewPhase && !state.commitApproved && !state.commitDeclined && !state.commitDone) return "Diff review";
  return "";
}

function extractStageCall(code) {
  const m = /\btools\.pipeline_stage\s*\(\s*\{[\s\S]{0,900}?\bstage\s*:\s*["'](init|researcher|planner|implementer|reviewer)["']/.exec(String(code || ""));
  return m ? m[1] : "";
}

function stateGoalText(state) {
  return cleanGoalText((state && (state.goal || state.initGoal)) || "");
}

function findInitAnswer(state, re) {
  for (const a of [...((state && state.initAnswers) || [])].reverse()) {
    const txt = String(a.header || "") + " " + String(a.question || "");
    if (re.test(txt)) return String(a.answer || "");
  }
  return "";
}

function testsPolicyOf(state) {
  const ans = findInitAnswer(state, /tests?\s*policy|write tests|should i write tests/i);
  if (!ans) return "yes";
  return /^\s*no\b|skip tests|no\s*—|tests:\s*no/i.test(ans) ? "no" : "yes";
}

function statePolicyLine(state) {
  const tests = findInitAnswer(state, /tests?\s*policy|write tests|should i write tests/i) || "No";
  const logging = findInitAnswer(state, /logging|log level/i) || "Standard";
  const docs = findInitAnswer(state, /documentation/i) || "No";
  const commit = findInitAnswer(state, /commit strategy/i) || "single commit at end";
  const methodology = findInitAnswer(state, /methodology/i) || "Implementation-first";
  return "tests: " + tests + "; logging: " + logging + "; docs: " + docs + "; commit: " + commit + "; methodology: " + methodology;
}

async function runPipelineStageInternal(ctx, context, sid, stateRoot, state, input) {
  const stage = String(input?.stage || "");
  if (!STAGES.includes(stage)) throw new Error("Unknown pipeline stage: " + stage);
  if (!String(input?.prompt || "").trim()) throw new Error("STAGE_PROMPT_REQUIRED: Provide the non-empty dynamic stage prompt for " + stage + ".");
  validateStagePreconditions(state, stage, input);
  const promptText = String(input?.prompt || "");
  if (stage === "init" && !state.initGoal) {
    const gm = /(?:^|\n)\s*Goal:\s*([^\n]+)/i.exec(promptText);
    const cleaned = gm ? cleanGoalText(gm[1]) : "";
    if (cleaned) state.initGoal = cleaned;
  }
  const run = await runStage(ctx, { stage, prompt: promptText, resetTimings: Boolean(input?.resetTimings), directInit: Boolean(input?.directInit) }, context || {}, state);
  await recordStageResult(state, stage, input, run, stateRoot);
  if (stage === "planner" && run.summaryBody && /PLAN_READY:\s*PROCEED_TO_IMPLEMENT/i.test(run.summaryBody + "\n" + String(run.result || ""))) {
    try {
      const planPath = pathmod.join(stateRoot, ".ai-factory", "PLAN.md");
      const planText = (await readIfExists(planPath)) || "";
      const v = validatePlanText(planText, { testsPolicy: testsPolicyOf(state) });
      if (!v.ok && Array.isArray(run.warnings)) run.warnings.push("PLAN_VALIDATION_WARNING: " + v.errors.join("; "));
      if (!v.ok) run.result = String(run.result || "").replace(/\s+$/, "") + "\n\nPLAN_VALIDATION_WARNING: " + v.errors.join("; ") + "\n";
    } catch (e) {}
  }
  if (!nextRequiredAction(state)) {
    try {
      const timing = await ensureTimingSummary(stateRoot, state);
      const ev = { result: run.result };
      appendFinalTimingToResult(ev, timing);
      run.result = ev.result;
      if (!state.finalTimingNoticePosted) {
        const res = await postSyntheticFinalTimingNotice(ctx, sid, { markdown: timing.markdownTrimmed, summaryPath: timing.rel });
        if (res && res.ok) state.finalTimingNoticePosted = true;
      }
    } catch (e) {}
  }
  try {
    const pending = await writePendingQuestionSpec(stateRoot, state);
    if (pending) run.result = String(run.result || "").replace(/\s+$/, "") + "\n\nQUESTION_SPEC_FILE: " + pending.rel + "\nQUESTION_SPEC_KIND: " + pending.spec.kind + "\n";
  } catch (e) {}
  await persistState(stateRoot, sid, state);
  return { content: run.result, metadata: { stage, summaryPath: run.summaryPath, timingSummaryPath: run.timingSummaryPath, sessionID: run.childId || null, duration: run.duration, elapsedSeconds: run.elapsedSeconds } };
}

async function buildAdvancePrompt(state, root, stage) {
  const goal = stateGoalText(state);
  const policy = statePolicyLine(state);
  const researchLine = (state.researchDecision === "skip" || !state.researchCompleted)
    ? "Research: SKIPPED by user"
    : "Research artifact: .ai-factory/RESEARCH.md (the chosen research clarification answer is binding)";
  if (stage === "init") {
    if (state.runningInitApply || state.initNeedsApply) {
      const answers = (state.initAnswers || []).map((p) => String(p.header || p.question || "answer").trim() + ": " + String(p.answer || "").trim()).join("; ");
      return "Goal: " + goal + ". Mode: APPLY_ANSWERS. User answers are provided: skip re-assessing the workspace and apply these answers via the deterministic init engine. Answers: " + answers;
    }
    return "Goal: " + goal + ". Mode: ASSESS_ONLY. Follow your stage prompt. Trust controller INIT_PREFLIGHT/fast-path facts; on an initialized project do not re-read stable context or skill templates; do not modify project files.";
  }
  if (stage === "researcher") {
    return "Goal: " + goal + ". Follow your stage prompt. Inputs: inline RESEARCHER_BRIEF is authoritative (do not read AGENTS.md/config/other context files unless the brief is missing/insufficient); resolved preferences: " + policy + "; Init Clarification Gate answers are authoritative. Honor tests policy; write canonical .ai-factory/RESEARCH.md once; do not put STAGE SUMMARY/WORK LOG inside it; return Research artifact line + compact STAGE SUMMARY immediately before WORK LOG.";
  }
  if (stage === "planner") {
    return "Goal: " + goal + ". Follow your stage prompt. Inputs: Effective Context Summary only (never VCS/branch data); ONE compact deduplicated answers list: " + policy + "; " + researchLine + ". Produce the plan contract in .ai-factory/PLAN.md (sections 1-5, required Verification Commands sh block, compact STAGE SUMMARY, exactly one WORK LOG, final PLAN_READY: PROCEED_TO_IMPLEMENT or PLAN_BLOCKED: <reason>); honor tests policy; edit only .ai-factory/PLAN.md.";
  }
  if (stage === "implementer") {
    const plan = (await readIfExists(pathmod.join(root, ".ai-factory", "PLAN.md"))) || "(PLAN.md missing)";
    const started = Math.floor(Date.now() / 1000);
    let fixText = "";
    if (state.reviewFixPending) {
      const isRecPass = state.reviewFixSource === "recommendations";
      const isDiffCommentsPass = state.reviewFixSource === "diff_comments";
      const rev = isRecPass
        ? (state.reviewFixText || state.reviewRecommendations || "")
        : isDiffCommentsPass
          ? (state.reviewFixText || "")
          : ((await readIfExists(pathmod.join(root, ".opencode/pipeline/pipeline-reviewer.md"))) || state.reviewFixText || "");
      if (isRecPass) {
        fixText = "\n\nReviewer recommendations to evaluate (apply ONLY actionable in-scope repository changes within the approved plan contract; never modify host/toolchain/system config):\n" + rev.slice(0, 4000) + "\n\nFor EVERY item report explicitly in your Final Report: 'Fixed — <files + change>' or 'Not applicable — <reason>'. If no item requires a repository change, make NO file edits and report Not applicable; the controller will skip redundant reviewer re-review when the working tree is unchanged.";
      } else if (isDiffCommentsPass) {
        fixText = "\n\nUser diff-review comments (explicit user-requested fixes from the built-in diff review; address every actionable item within the approved plan contract):\n" + rev.slice(0, 12000) + "\n\nTreat each comment's file/line/side and quoted preview as the exact review context. In your Final Report explicitly list every comment item as 'Fixed — <files + change>' or 'Not applicable — <reason>'. Keep changes scoped to the comments and plan contract; verify build/run; never stage, commit, amend, push, reset, clean, or checkout.";
      } else {
        fixText = "\n\nReviewer fixes requested (address within the approved plan contract):\n" + rev.slice(0, 12000);
      }
    }
    return "Goal: " + goal + ". Follow your stage prompt. stageStartedEpochSeconds=" + started + ". Inputs: resolved preferences: " + policy + "; " + researchLine + "; approved PLAN contract below. Follow the plan as a contract; honor tests policy; report deviations/improvements/blockers; dependency-acquisition/read-only git/hg commands are allowed but NEVER stage/commit/amend/push/reset/clean/checkout; verify with build + run check; final plain message with IMPLEMENTER_STATUS/PROGRESS + compact STAGE SUMMARY immediately before WORK LOG.\n\nAPPROVED PLAN:\n" + plan + fixText;
  }
  if (stage === "reviewer") {
    const plan = (await readIfExists(pathmod.join(root, ".ai-factory", "PLAN.md"))) || "(PLAN.md missing)";
    const impl = (await readIfExists(pathmod.join(root, ".opencode/pipeline/pipeline-implementer.md"))) || "";
    const prev = state.reviewRereviewPending ? ((await readIfExists(pathmod.join(root, ".opencode/pipeline/pipeline-reviewer.md"))) || "") : "";
    return "Goal: " + goal + ". Follow your stage prompt. Inputs: resolved preferences: " + policy + "; " + researchLine + "; approved PLAN contract and IMPLEMENTER report below. Review contract/acceptance; justified in-scope improvements are Notes; flag unapproved changes; verify real checks (tests=no -> build + run check, do not flag missing tests); verify VCS ignore files by reading .gitignore/.hgignore only and using controller REVIEW_FACTS (never invoke any git/hg command); include explicit Reviewer Recommendations: None or concise list of ONLY actionable in-scope repository changes with file:line and exact fix (host/environment/toolchain/optional observations are Notes only, NEVER recommendations; on re-review do not repeat recommendations implementer reported not applicable or out of repo scope); end with compact STAGE SUMMARY immediately before WORK LOG as section 7.\n\nAPPROVED PLAN:\n" + plan + "\n\nIMPLEMENTER REPORT:\n" + impl.slice(0, 16000) + (prev ? "\n\nPREVIOUS REVIEWER REPORT (re-review; keep environment/toolchain issues as Notes, not recommendations):\n" + prev.slice(0, 16000) : "");
  }
  return "Goal: " + goal + ". Follow your stage prompt.";
}

async function prepareBranchForState(root, state) {
  const pf = state.initPreflight || {};
  const vcs = pf.vcs || "none";
  if (vcs !== "git" && vcs !== "hg") {
    state.selectedBranch = "none";
    return { ok: true, content: "BRANCH_SKIPPED: no VCS repository (none)." };
  }
  if (state.selectedBranch && state.selectedBranch !== "none") {
    return { ok: true, content: "BRANCH_READY: " + state.selectedBranch };
  }
  const current = pf.branch || "";
  const branchPair = [...(state.initAnswers || [])].reverse().find((p) => /branch/i.test(String(p.header || "") + " " + String(p.question || "")));
  if (!branchPair) return { ok: false, errorCode: "BRANCH_CHOICE_REQUIRED", message: "No Branch answer recorded." };
  const choice = parseBranchChoice(branchPair.answer || "", { current, suggested: pf.suggestedBranch || "" });
  if (choice.mode === "need_name" || choice.mode === "invalid") {
    return { ok: false, errorCode: "BRANCH_CHOICE_REQUIRED", message: choice.error || "Branch choice is invalid." };
  }
  if (choice.mode === "current") {
    const cur = vcs === "git" ? runVcsCommand("git", ["branch", "--show-current"], root) : runVcsCommand("hg", ["branch"], root);
    const actual = (cur.ok && cur.stdout.trim()) || current;
    if (!actual) return { ok: false, errorCode: "BRANCH_CHOICE_REQUIRED", message: "Current branch could not be determined." };
    state.selectedBranch = actual;
    return { ok: true, content: "BRANCH_READY: " + actual + " (current branch)" };
  }
  const name = String(choice.name || pf.suggestedBranch || "").trim();
  const valid = validateBranchName(vcs, name);
  if (!valid.ok) return { ok: false, errorCode: "BRANCH_NAME_INVALID", message: valid.error + " (" + name + ")" };
  if (vcs === "git") {
    const chk = runVcsCommand("git", ["check-ref-format", "--branch", name], root);
    if (!chk.ok) return { ok: false, errorCode: "BRANCH_NAME_INVALID", message: "git check-ref-format rejected branch " + name };
    const exists = runVcsCommand("git", ["branch", "--list", name], root);
    if (exists.ok && exists.stdout.trim()) return { ok: false, errorCode: "BRANCH_EXISTS", message: "Branch " + name + " already exists." };
    const created = runVcsCommand("git", ["checkout", "-b", name], root);
    if (!created.ok) return { ok: false, errorCode: "BRANCH_CREATE_FAILED", message: "git checkout -b " + name + ": " + (created.stderr || created.stdout || "failed").trim().slice(0, 300) };
    const verify = runVcsCommand("git", ["branch", "--show-current"], root);
    if (!verify.ok || verify.stdout.trim() !== name) return { ok: false, errorCode: "BRANCH_CREATE_FAILED", message: "branch verification failed for " + name };
  } else {
    const branches = runVcsCommand("hg", ["branches"], root);
    const names = (branches.ok ? branches.stdout.split(/\r?\n/) : []).map((s) => s.trim().split(/\s+/)[0]).filter(Boolean);
    if (names.includes(name)) return { ok: false, errorCode: "BRANCH_EXISTS", message: "Branch " + name + " already exists." };
    const created = runVcsCommand("hg", ["branch", name], root);
    if (!created.ok) return { ok: false, errorCode: "BRANCH_CREATE_FAILED", message: "hg branch " + name + ": " + (created.stderr || created.stdout || "failed").trim().slice(0, 300) };
    const verify = runVcsCommand("hg", ["branch"], root);
    if (!verify.ok || verify.stdout.trim() !== name) return { ok: false, errorCode: "BRANCH_CREATE_FAILED", message: "branch verification failed for " + name };
  }
  state.selectedBranch = name;
  return { ok: true, content: "BRANCH_READY: " + name };
}

async function performApprovedCommit(root, sid, state, input = {}) {
  if (state.commitDone) throw new Error("COMMIT_ALREADY_DONE: This pipeline task already committed; do not commit again.");
  if (!state.commitApproved) throw new Error("COMMIT_APPROVAL_REQUIRED: Ask the Commit Gate question and receive explicit user approval before committing.");
  const detected = await detectVcsRoot(root);
  const vcs = detected.vcs === "git" || detected.vcs === "hg" ? detected.vcs : "none";
  if (vcs === "none") throw new Error("UNSUPPORTED_VCS: neither git nor Mercurial (hg) repository detected.");
  const st = vcs === "git" ? runVcsCommand("git", ["status", "--short"], root) : runVcsCommand("hg", ["status", "-mardu"], root);
  if (!st.ok) {
    const detail = String(st.stderr || st.stdout || "status command failed").trim().slice(0, 400);
    throw new Error("VCS_STATUS_FAILED: " + vcs + " status failed before commit" + (vcs === "hg" ? " (check .hgignore regex syntax)" : "") + ": " + detail);
  }
  const currentFiles = computeCommitFiles(st.stdout, vcs);
  const approvedFiles = Array.isArray(state.commitGateFiles) && state.commitGateFiles.length ? state.commitGateFiles.slice() : currentFiles;
  const files = Array.from(new Set(approvedFiles.map(String).filter(Boolean)));
  if (!files.length) throw new Error("COMMIT_NO_FILES: No changed files available to commit.");
  const missing = files.filter((f) => !currentFiles.includes(f));
  if (missing.length) throw new Error("COMMIT_FILES_CHANGED: approved files are no longer changed: " + missing.join(", ") + ". Re-run the Commit Gate question with the updated file list.");
  const planText = (await readIfExists(pathmod.join(root, ".ai-factory", "PLAN.md"))) || "";
  const approvedMessage = String(state.commitGateMessage || extractPlanCommitMessage(planText) || "").trim();
  if (input && input.message && approvedMessage && String(input.message).trim() !== approvedMessage) {
    throw new Error("COMMIT_MESSAGE_NOT_APPROVED: Commit message differs from the approved Commit Gate message. Ask the Commit Gate question again.");
  }
  const message = String((input && input.message) || approvedMessage || "").trim();
  if (!message) throw new Error("COMMIT_MESSAGE_REQUIRED: No approved commit message available.");
  const pf = state.initPreflight || {};
  const br = vcs === "git" ? runVcsCommand("git", ["branch", "--show-current"], root) : runVcsCommand("hg", ["branch"], root);
  const branch = (br.ok && br.stdout.trim()) || state.selectedBranch || pf.branch || "";
  if (state.selectedBranch && state.selectedBranch !== "none" && branch && state.selectedBranch !== branch) {
    throw new Error("BRANCH_MISMATCH: selected branch " + state.selectedBranch + " but current branch is " + branch);
  }
  let hash = "";
  if (vcs === "git") {
    const add = runVcsCommand("git", ["add", "--", ...files], root);
    if (!add.ok) throw new Error("COMMIT_ADD_FAILED: git add: " + (add.stderr || add.stdout || "failed").trim().slice(0, 300));
    const commit = runVcsCommand("git", ["commit", "-m", message], root);
    if (!commit.ok) throw new Error("COMMIT_FAILED: git commit: " + (commit.stderr || commit.stdout || "failed").trim().slice(0, 400));
    const rev = runVcsCommand("git", ["rev-parse", "--short", "HEAD"], root);
    hash = rev.ok ? rev.stdout.trim() : "";
  } else {
    const unk = runVcsCommand("hg", ["status", "-u", "--", ...files], root);
    const unknown = (unk.ok ? unk.stdout.split(/\r?\n/) : [])
      .filter(Boolean)
      .map((line) => line.slice(2).trim())
      .filter((p) => p && files.includes(p));
    if (unknown.length) {
      const add = runVcsCommand("hg", ["add", "--", ...unknown], root);
      if (!add.ok) throw new Error("COMMIT_ADD_FAILED: hg add: " + (add.stderr || add.stdout || "failed").trim().slice(0, 300));
    }
    const commit = runVcsCommand("hg", ["commit", "-m", message, "--", ...files], root);
    if (!commit.ok) throw new Error("COMMIT_FAILED: hg commit: " + (commit.stderr || commit.stdout || "failed").trim().slice(0, 400));
    const rev = runVcsCommand("hg", ["id", "-i"], root);
    hash = rev.ok ? rev.stdout.trim() : "";
  }
  state.commitDone = true;
  state.commitHash = hash;
  state.commitBranch = branch;
  await persistState(root, sid, state);
  return {
    content: "COMMITTED: " + hash + "\nBranch: " + branch + "\nFiles: " + files.join(", ") + "\nMessage: " + message,
    metadata: { stage: "commit", hash, branch, files, message }
  };
}

async function buildAdvanceFinalReport(root, state, opts = {}) {
  const timing = await ensureTimingSummary(root, state);
  const lines = [];
  if (opts.status === "blocked") {
    lines.push(opts.note || state.stopReason || "Pipeline stopped before completion.");
  } else if (state.commitDone) {
    lines.push("Pipeline complete. Committed `" + (state.commitHash || "") + "` on branch `" + (state.commitBranch || state.selectedBranch || "current") + "`.");
  } else if (state.commitDeclined) {
    lines.push("Pipeline finished; commit was declined by the user and changes remain uncommitted.");
  } else if (((state.initPreflight || {}).vcs || "none") === "none") {
    lines.push("Pipeline finished; no VCS repository exists, so no commit was made.");
  } else {
    lines.push("Pipeline finished without commit.");
  }
  if (state.reviewRecommendationNote && opts.status !== "blocked") {
    lines.push("", "Reviewer note (not blocking, not re-sent to implementer): " + String(state.reviewRecommendationNote).slice(0, 700));
  }
  lines.push("", timing.markdownTrimmed, "", "Start a new session for the next task to avoid carrying this history.");
  return lines.join("\n");
}

async function writeSpecFileAndBuildPayload(root, sid, state, spec, instruction) {
  const rel = ".opencode/pipeline/pipeline-pending-question.json";
  await fsp.mkdir(pathmod.join(root, ".opencode/pipeline"), { recursive: true });
  await fsp.writeFile(pathmod.join(root, rel), JSON.stringify(spec, null, 2), "utf8");
  await persistState(root, sid, state);
  return {
    content: JSON.stringify({ status: "question", kind: spec.kind, questions: spec.questions, specFile: rel, instruction: instruction || "Ask the user with these exact questions unchanged, then END YOUR TURN." }, null, 2),
    metadata: { status: "question", kind: spec.kind }
  };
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
            const sid = context?.sessionID;
            const stateRoot = await resolveProjectRoot(ctx, sid);
            const state = await loadPersistedState(stateRoot, sid);
            return await runPipelineStageInternal(ctx, context, sid, stateRoot, state, input);
          }
        });

        editor.add({
          name: "pipeline_advance",
          description: "Deterministically advance the entire pipeline state machine: receives the initial goal, builds stage prompts internally, runs stages/branch/summary/timing, returns exact question specs when user input is required, enforces approval gates, commits only after Commit Gate approval, and returns finalReport when done. Call once per model turn.",
          input: {
            type: "object",
            properties: {
              goal: { type: "string", description: "Exact user task request; pass on the first call of a new task. Omit on later turns after a question was answered." }
            },
            additionalProperties: false
          },
          options: { codemode: true },
          execute: async (input, context) => {
            const sid = context?.sessionID;
            const root = await resolveProjectRoot(ctx, sid);
            const state = await loadPersistedState(root, sid);
            if (input && input.goal && (!state.initSeen || !String(state.goal || "").trim())) {
              const cleanedGoal = cleanGoalText(input.goal);
              if (cleanedGoal) {
                state.goal = cleanedGoal;
                state.initGoal = cleanedGoal;
                await persistState(root, sid, state);
              }
            }
            if (!stateGoalText(state) && !state.initSeen) throw new Error("PIPELINE_GOAL_REQUIRED: Call tools.pipeline_advance({ goal: \"<user request>\" }) on the first turn.");
            const payload = (obj) => ({ content: JSON.stringify(obj, null, 2), metadata: { status: obj.status, kind: obj.kind || null } });
            for (let step = 0; step < 24; step++) {
              if (state.pipelineStopped) {
                const finalReport = await buildAdvanceFinalReport(root, state, { status: "blocked", note: state.stopReason || "Pipeline stopped." });
                await persistState(root, sid, state);
                return payload({ status: "blocked", message: state.stopReason || "Pipeline stopped.", finalReport });
              }
              const pf = state.initPreflight || {};
              if (state.initSeen && state.initPreferencesAsked && !state.selectedBranch && !(state.initContradictionPending && !state.initContradictionAsked)) {
                if (pf.vcs === "git" || pf.vcs === "hg") {
                  const prep = await prepareBranchForState(root, state);
                  if (!prep.ok) {
                    if (["BRANCH_CHOICE_REQUIRED", "BRANCH_EXISTS", "BRANCH_NAME_INVALID"].includes(prep.errorCode)) {
                      const spec = buildBranchRecoverySpec({ current: pf.branch || "", suggested: pf.suggestedBranch || "", error: prep.message || "" });
                      return await writeSpecFileAndBuildPayload(root, sid, state, spec);
                    }
                    await persistState(root, sid, state);
                    return payload({ status: "blocked", message: prep.message || prep.errorCode || "Branch preparation failed." });
                  }
                  await persistState(root, sid, state);
                  continue;
                }
                state.selectedBranch = "none";
                await persistState(root, sid, state);
                continue;
              }
              if (state.reviewApproved && state.diffReviewPhase && !state.reviewRecommendationsPending && !state.commitApproved && !state.commitDeclined && !state.commitDone) {
                const cls = classifyDiffReviewPrompt(state);
                if (cls.kind === "proceed") {
                  state.diffReviewPhase = false;
                  state.diffReviewResumeAfterFix = false;
                  state.diffReviewSnapshotReady = false;
                  state.commitGateAsked = false;
                  state.commitApproved = false;
                  state.commitDeclined = false;
                  clearDiffReviewPromptState(state);
                  await persistState(root, sid, state);
                  continue;
                }
                if (cls.kind === "comments" || cls.kind === "note") {
                  const spec = buildDiffCommentsSpec({ comments: cls.comments, note: cls.note });
                  return await writeSpecFileAndBuildPayload(root, sid, state, spec, "Ask the user with these exact questions unchanged, then END YOUR TURN.");
                }
                const snap = await ensureDiffReviewSnapshot(root, state);
                if (!snap.ok) {
                  state.diffReviewPhase = false;
                  state.commitGateAsked = false;
                  state.commitGateError = snap.error || "VCS_STATUS_FAILED: could not prepare the diff review snapshot.";
                  await persistState(root, sid, state);
                  continue;
                }
                const message = buildDiffReviewHintMessage(snap, state);
                await persistState(root, sid, state);
                return payload({
                  status: "review",
                  kind: "diff_review",
                  message,
                  snapshotPath: snap.patchRel || ".opencode/pipeline/pipeline-review.patch",
                  snapshotMetaPath: snap.jsonRel || ".opencode/pipeline/pipeline-review.json",
                  instruction: "Output message verbatim as your final assistant message and END YOUR TURN; do not call question or commit."
                });
              }
              const pending = await writePendingQuestionSpec(root, state);
              if (pending) {
                await persistState(root, sid, state);
                return payload({
                  status: "question",
                  kind: pending.spec.kind,
                  questions: pending.spec.questions,
                  specFile: pending.rel,
                  instruction: "Ask the user with these exact questions unchanged, then END YOUR TURN."
                });
              }
              const next = nextRequiredAction(state);
              if (!next) {
                if (state.reviewApproved && state.commitApproved && !state.commitDeclined && !state.commitDone) {
                  try {
                    const res = await performApprovedCommit(root, sid, state, {});
                    const finalReport = await buildAdvanceFinalReport(root, state);
                    await persistState(root, sid, state);
                    return payload({ status: "done", finalReport, commit: res.metadata });
                  } catch (e) {
                    state.pipelineStopped = true;
                    state.stopReason = "Commit failed: " + String((e && e.message) || e);
                    await persistState(root, sid, state);
                    return payload({ status: "error", message: state.stopReason });
                  }
                }
                if (state.reviewApproved && !state.commitApproved && !state.commitDeclined && state.commitGateAsked && !state.commitDone) {
                  await persistState(root, sid, state);
                  return payload({ status: "blocked", message: "Commit Gate was not explicitly approved (message edit or unresolved answer); ask the user again or finish without commit." });
                }
                const gateVcs = (state.initPreflight || {}).vcs || "none";
                if (state.reviewApproved && !state.commitApproved && !state.commitDeclined && !state.commitDone && (gateVcs === "git" || gateVcs === "hg")) {
                  const gateError = String(state.commitGateError || "").trim() || "COMMIT_GATE_NOT_REACHED: Review approved but the Commit Gate question could not be generated.";
                  state.pipelineStopped = true;
                  state.stopReason = gateError;
                  await persistState(root, sid, state);
                  return payload({ status: "blocked", message: gateError, finalReport: await buildAdvanceFinalReport(root, state, { status: "blocked", note: gateError }) });
                }
                const finalReport = await buildAdvanceFinalReport(root, state);
                await persistState(root, sid, state);
                return payload({ status: "done", finalReport });
              }
              if (next === "init") {
                const res = await runPipelineStageInternal(ctx, context, sid, root, state, { stage: "init", prompt: await buildAdvancePrompt(state, root, "init"), resetTimings: true, directInit: true });
                if (/\bINIT_STATUS:\s*BLOCKED\b/.test(String(res.content || ""))) {
                  state.pipelineStopped = true;
                  state.stopReason = "Init reported BLOCKED.";
                }
                continue;
              }
              if (next === "init APPLY_ANSWERS") {
                const res = await runPipelineStageInternal(ctx, context, sid, root, state, { stage: "init", prompt: await buildAdvancePrompt(state, root, "init"), resetTimings: false, directInit: true });
                if (/\bINIT_STATUS:\s*BLOCKED\b/.test(String(res.content || ""))) {
                  state.pipelineStopped = true;
                  state.stopReason = "Init APPLY_ANSWERS reported BLOCKED.";
                }
                continue;
              }
              if (next === "researcher") {
                const res = await runPipelineStageInternal(ctx, context, sid, root, state, { stage: "researcher", prompt: await buildAdvancePrompt(state, root, "researcher"), resetTimings: false });
                if (/\bRESEARCH_BLOCKED\b/.test(String(res.content || ""))) {
                  state.pipelineStopped = true;
                  state.stopReason = "Researcher reported RESEARCH_BLOCKED.";
                }
                continue;
              }
              if (next === "planner") {
                await runPipelineStageInternal(ctx, context, sid, root, state, { stage: "planner", prompt: await buildAdvancePrompt(state, root, "planner"), resetTimings: false });
                if (!state.planReady) {
                  state.pipelineStopped = true;
                  state.stopReason = "Planner did not return PLAN_READY (PLAN_BLOCKED or invalid plan).";
                }
                continue;
              }
              if (next === "implementer" || next === "implementer fix") {
                await runPipelineStageInternal(ctx, context, sid, root, state, { stage: "implementer", prompt: await buildAdvancePrompt(state, root, "implementer"), resetTimings: false });
                continue;
              }
              if (next === "reviewer" || next === "reviewer re-review") {
                await runPipelineStageInternal(ctx, context, sid, root, state, { stage: "reviewer", prompt: await buildAdvancePrompt(state, root, "reviewer"), resetTimings: false });
                if (!state.reviewApproved && !state.reviewFixPending && !state.reviewRecommendationsPending) {
                  state.pipelineStopped = true;
                  state.stopReason = "Reviewer did not return APPROVED or CHANGES_REQUIRED.";
                }
                continue;
              }
              await persistState(root, sid, state);
              return payload({ status: "blocked", message: "Pipeline advance cannot satisfy next action: " + next });
            }
            return payload({ status: "error", message: "PIPELINE_STEP_LIMIT: deterministic advance exceeded 24 internal transitions." });
          }
        });
        editor.add({
          name: "pipeline_branch",
          description: "Prepare the selected branch deterministically for git/hg (validate, check existence, create, verify) using the recorded init Branch answer or an explicit name. Never commits and never pushes.",
          input: {
            type: "object",
            properties: { name: { type: "string", description: "Optional explicit branch name; omit to use the recorded Branch question answer." } },
            additionalProperties: false
          },
          options: { codemode: true },
          execute: async (input, context) => {
            const sid = context?.sessionID;
            const root = await resolveProjectRoot(ctx, sid);
            const state = await loadPersistedState(root, sid);
            const pf = state.initPreflight || {};
            const vcs = pf.vcs || "none";
            if (vcs !== "git" && vcs !== "hg") {
              state.selectedBranch = "none";
              await persistState(root, sid, state);
              return { content: "BRANCH_SKIPPED: no VCS repository (none).", metadata: { stage: "branch", vcs } };
            }
            const current = pf.branch || "";
            let choice;
            if (input && input.name) {
              const n = String(input.name).trim();
              choice = n === current ? { mode: "current", name: current } : { mode: "create", name: n };
            } else {
              const branchPair = [...(state.initAnswers || [])].reverse().find((p) => /branch/i.test(String(p.header || "") + " " + String(p.question || "")));
              if (!branchPair) throw new Error("BRANCH_CHOICE_REQUIRED: No Branch answer recorded. Ask the Branch question and wait for the answer before preparing the branch.");
              choice = parseBranchChoice(branchPair.answer || "", { current, suggested: pf.suggestedBranch || "" });
            }
            if (choice.mode === "need_name" || choice.mode === "invalid") throw new Error("BRANCH_CHOICE_REQUIRED: " + (choice.error || "Ask the user to choose the current branch or a valid new branch name."));
            if (choice.mode === "current") {
              const cur = vcs === "git" ? runVcsCommand("git", ["branch", "--show-current"], root) : runVcsCommand("hg", ["branch"], root);
              const actual = (cur.ok && cur.stdout.trim()) || current;
              state.selectedBranch = actual;
              await persistState(root, sid, state);
              return { content: "BRANCH_READY: " + actual + " (current branch)", metadata: { stage: "branch", branch: actual } };
            }
            const name = String(choice.name || pf.suggestedBranch || "").trim();
            const valid = validateBranchName(vcs, name);
            if (!valid.ok) throw new Error("BRANCH_NAME_INVALID: " + valid.error + " (" + name + ")");
            if (vcs === "git") {
              const chk = runVcsCommand("git", ["check-ref-format", "--branch", name], root);
              if (!chk.ok) throw new Error("BRANCH_NAME_INVALID: git check-ref-format rejected branch " + name);
              const exists = runVcsCommand("git", ["branch", "--list", name], root);
              if (exists.ok && exists.stdout.trim()) throw new Error("BRANCH_EXISTS: branch " + name + " already exists. Ask the user to use the current branch or provide another branch name.");
              const created = runVcsCommand("git", ["checkout", "-b", name], root);
              if (!created.ok) throw new Error("BRANCH_CREATE_FAILED: git checkout -b " + name + ": " + (created.stderr || created.stdout || "failed").trim().slice(0, 300));
              const verify = runVcsCommand("git", ["branch", "--show-current"], root);
              if (!verify.ok || verify.stdout.trim() !== name) throw new Error("BRANCH_VERIFY_FAILED: expected " + name + " but current branch is " + (verify.stdout || "").trim());
            } else {
              const branches = runVcsCommand("hg", ["branches"], root);
              const names = (branches.ok ? branches.stdout.split(/\r?\n/) : []).map((s) => s.trim().split(/\s+/)[0]).filter(Boolean);
              if (names.includes(name)) throw new Error("BRANCH_EXISTS: branch " + name + " already exists. Ask the user to use the current branch or provide another branch name.");
              const created = runVcsCommand("hg", ["branch", name], root);
              if (!created.ok) throw new Error("BRANCH_CREATE_FAILED: hg branch " + name + ": " + (created.stderr || created.stdout || "failed").trim().slice(0, 300));
              const verify = runVcsCommand("hg", ["branch"], root);
              if (!verify.ok || verify.stdout.trim() !== name) throw new Error("BRANCH_VERIFY_FAILED: expected " + name + " but current branch is " + (verify.stdout || "").trim());
            }
            state.selectedBranch = name;
            await persistState(root, sid, state);
            return { content: "BRANCH_READY: " + name, metadata: { stage: "branch", branch: name } };
          }
        });

        editor.add({
          name: "pipeline_commit",
          description: "Deterministically stage and commit ONLY the files and message approved at the Commit Gate. Requires recorded explicit Commit Gate approval; never pushes, never amends, never stages extra files.",
          input: {
            type: "object",
            properties: { message: { type: "string", description: "Optional approved commit message; must match the approved Commit Gate message if provided." } },
            additionalProperties: false
          },
          options: { codemode: true },
          execute: async (input, context) => {
            const sid = context?.sessionID;
            const root = await resolveProjectRoot(ctx, sid);
            const state = await loadPersistedState(root, sid);
            return await performApprovedCommit(root, sid, state, input || {});
          }
        });
      });
      if (reg) disposers.push(reg);
    }

    if (ctx && typeof ctx.tool?.hook === "function") {
      const beforeReg = await ctx.tool.hook("execute.before", async (event) => {
        try {
          if (!event || event.agent !== "pipeline" || !event.sessionID) return;
          if (event.tool === "subagent" || event.tool === "task" || event.tool === "agent") {
            throw new Error("USE_PIPELINE_STAGE_TOOL: Direct subagent calls are blocked. Use tools.pipeline_stage({ stage, prompt, resetTimings }) inside execute so the controller creates the stage session and enforces all gates.");
          }
          let beforeRoot = null;
          try { beforeRoot = await resolveProjectRoot(ctx, event.sessionID); } catch (e) {}
          const state = beforeRoot ? await loadPersistedState(beforeRoot, event.sessionID) : getState(event.sessionID);
          if (event.tool === "execute") {
            const code = String(event.input?.code || "");
            const usesPipelineStage = /\btools\.pipeline_(?:stage|advance)\s*\(/.test(code);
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
            const toolAllowed = /\btools\.pipeline_(?:branch|commit|advance)\s*\(/.test(code);
            const next = nextRequiredAction(state);
            if (!stageCall && !toolAllowed && next && !/question$/i.test(next)) {
              const branchAllowed = /(?:git\s+(?:checkout\s+-b|branch\s+--list|check-ref-format|branch\s+--show-current|rev-parse)|hg\s+(?:branch|branches|root))/.test(code);
              const utilAllowed = /tools\.shell\s*\(\s*\{\s*command\s*:\s*["'`]pwd/.test(code);
              const readOnlyAllowed = /(?:\bBun\.file\s*\(|\btools\.read\s*\()/.test(code) && !/\b(?:tools\.write|tools\.edit|Bun\.write|tools\.shell|tools\.pipeline_stage|agent)\s*\(/.test(code);
              if (!branchAllowed && !utilAllowed && !readOnlyAllowed) {
                throw new Error("NEXT_STAGE_REQUIRED: Next required pipeline step is " + next + ". Do not fabricate a Stage Summary or skip stages. Run it via tools.pipeline_stage({ stage: ..., prompt: ..., resetTimings: false }) or its required question first, then continue.");
              }
            }
          }
          if (event.tool === "question") {
            const questions = event.input?.questions;
            if (state.initArchitecturePending && !state.initArchitectureAsked) {
              const missing = missingArchitectureQuestionParts(questions);
              if (missing.length) {
                throw new Error("INIT_ARCHITECTURE_QUESTION_REQUIRED: The Init Clarification Gate question is incomplete; missing: " + missing.join(", ") + ". Ask the harvested aif-architecture questions (base pattern with ALL options Layered Architecture / Structured Modules / Explicit Architecture / Microservices plus variant, style, and alignment policy) in ONE question form; never choose architecture silently or pass extra guidance/presets.");
              }
            }
            if (state.initPreferencesPending && !state.initPreferencesAsked) {
              const archMissing = missingArchitectureQuestionParts(questions);
              if (archMissing.length) {
                throw new Error("INIT_ARCHITECTURE_QUESTION_REQUIRED: The Init Clarification Gate question is incomplete; missing: " + archMissing.join(", ") + ". Ask the harvested aif-architecture questions (base pattern with ALL options Layered Architecture / Structured Modules / Explicit Architecture / Microservices plus variant, style, and alignment policy) together with aif setup and Plan Preference Questions in ONE question form; never choose architecture silently or pass extra guidance/presets.");
              }
              const setupMissing = missingSetupQuestionParts(questions);
              if (setupMissing.length) {
                throw new Error("INIT_SETUP_QUESTION_REQUIRED: The Init Clarification Gate question is incomplete; missing the harvested aif setup questions: " + setupMissing.join(", ") + ". Ask ALL setup questions (UI language, artifact language, generated files handling) plus architecture, Plan Preference Questions (incl. Tests policy), and branch in ONE question form; never skip them.");
              }
              const prefMissing = missingPreferenceQuestionParts(questions);
              if (prefMissing.length) {
                throw new Error("INIT_PREFERENCES_REQUIRED: The Plan Preference Questions form is incomplete; missing: " + prefMissing.join(", ") + ". Include Tests policy (Yes/No) along with Logging, Documentation policy, Commit strategy, and Methodology in the same question form; never skip questions.");
              }
              const branchMissing = missingBranchQuestionParts(state, questions);
              if (branchMissing.length) {
                throw new Error("INIT_BRANCH_QUESTION_REQUIRED: Repository VCS is " + (state.initPreflight?.vcs || "unknown") + "; include the Branch question (create suggested branch or use current branch) in the same init question form.");
              }
            }
            if (state.initContradictionPending && !state.initContradictionAsked) {
              const missing = missingContradictionQuestionParts(questions);
              if (missing.length) {
                throw new Error("INIT_CONTRADICTION_QUESTION_REQUIRED: The contradiction resolution question is incomplete; missing: " + missing.join(", ") + ". Quote the context contradictions and offer the resolution options: align implementation to the selected architecture and update DESCRIPTION/RULES, simplify/replace architecture to match DESCRIPTION, revise architecture choice.");
              }
            }
            if (state.researchClarificationPending && !state.researchClarificationAsked) {
              const v = validateResearchClarificationQuestion(questions, state.researchClarification);
              if (!v.ok) {
                throw new Error("RESEARCH_CLARIFICATION_INVALID: The Research Clarification Gate question MUST include ALL researcher options and open questions (missing: " + v.missing.join(" | ") + "). Ask one question form with every listed option and open question plus recommended defaults, then wait for the user's choice; the chosen option is binding for planner.");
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
          let afterRoot = null;
          try { afterRoot = await resolveProjectRoot(ctx, event.sessionID); } catch (e) {}
          const state = afterRoot ? await loadPersistedState(afterRoot, event.sessionID) : getState(event.sessionID);
          if (event.tool === "execute") {
            const code = String(event.input?.code || "");
            const timingRelated = /pipeline-timing-summary\.md|pipeline-timings\.json/.test(code);
            const commitRelated = /\b(?:git|hg)\b[^\n;|&]*\bcommit\b|\btools\.pipeline_commit\s*\(/.test(code);
            const allDone = !nextRequiredAction(state);
            if (timingRelated || commitRelated || allDone) {
              try {
                const timing = await ensureTimingSummary(afterRoot || ".", state);
                appendFinalTimingToResult(event, timing);
                if (!state.finalTimingNoticePosted) {
                  const res = await postSyntheticFinalTimingNotice(ctx, event.sessionID, { markdown: timing.markdownTrimmed, summaryPath: timing.rel });
                  if (res && res.ok) state.finalTimingNoticePosted = true;
                }
              } catch (e) {}
            }
            if (afterRoot) await persistState(afterRoot, event.sessionID, state);
          }
          if (event.tool === "question") {
            const questions = event.input?.questions;
            const answerText = resultText(event.result);
            let clarAskedNow = false;
            if (state.researchClarificationPending && !state.researchClarificationAsked) {
              const v = validateResearchClarificationQuestion(questions, state.researchClarification);
              if (v.ok) {
                clarAskedNow = true;
                state.researchClarificationAsked = true;
                const chosen = selectedAnswers(answerText);
                state.researchClarificationAnswer = chosen.length ? chosen.join(" | ") : answerText;
              }
            }
            let initPairs = [];
            const reviewerRecQuestion = isReviewerRecommendationsQuestion(questions);
            const reviewFixQuestion = isReviewFixesQuestion(questions);
            const diffCommentsQuestion = isDiffCommentsQuestion(questions);
            if (!isResearchQuestion(questions) && !isCommitGateQuestion(questions) && !reviewerRecQuestion && !reviewFixQuestion && !diffCommentsQuestion && !clarAskedNow) {
              initPairs = parseQuestionAnswerPairs(questions, answerText);
              if (initPairs.length) state.initAnswers = [...(state.initAnswers || []), ...initPairs];
            }
            if (state.initPreferencesPending && !state.initPreferencesAsked && missingPreferenceQuestionParts(questions).length === 0) {
              state.initPreferencesAsked = true;
              if (/\bREADY\b/i.test(String(state.initStatus || "")) && !state.initNeedsApply) state.initPreferencesPending = false;
            }
            if (state.initArchitecturePending && !state.initArchitectureAsked && missingArchitectureQuestionParts(questions).length === 0) {
              state.initArchitectureAsked = true;
            }
            if (state.initContradictionPending && !state.initContradictionAsked && missingContradictionQuestionParts(questions).length === 0) {
              state.initContradictionAsked = true;
            }
            if (initPairs.length && afterRoot && /\bREADY\b/i.test(String(state.initStatus || "")) && !state.initNeedsApply) {
              try {
                const archPair = initPairs.find((p) => /architect|base pattern/i.test(String(p.header || "") + " " + String(p.question || "")) || detectFastArchitectureToken(p.answer || ""));
                const selected = archPair ? detectFastArchitectureToken(archPair.answer || "") : "";
                const existing = selected ? await detectExistingArchitectureToken(afterRoot) : "";
                if (selected && existing && selected !== existing) {
                  state.initContradictionPending = true;
                  state.initContradictionAsked = false;
                  state.initContradictions = '"ARCHITECTURE.md declares existing ' + existing + ' architecture" vs "user selected ' + selected + ' architecture"';
                  state.initNeedsApply = true;
                  state.initApplyDone = false;
                  state.initStatus = "NEEDS_INPUT (contradictions unresolved)";
                }
              } catch (e) {}
            }
            if (isResearchQuestion(questions)) {
              const decision = selectedResearchDecision(answerText);
              if (decision) state.researchDecision = decision;
            }
            if (reviewerRecQuestion) {
              const answers = selectedAnswers(answerText);
              const joined = answers.join(" | ") || answerText;
              const sending = /^(?:Send\b|Send to implementer|Send fixes)/i.test(joined) && !/Skip/i.test(joined);
              const rounds = Number(state.reviewRecommendationRounds || 0);
              state.reviewRecommendationsAsked = true;
              state.reviewRecommendationsPending = false;
              if (sending && rounds < 1) {
                state.reviewApproved = false;
                state.reviewFixPending = true;
                state.reviewRereviewPending = false;
                state.reviewCompleted = true;
                state.reviewFixAsked = true;
                state.reviewFixSource = "recommendations";
                state.reviewFixText = state.reviewRecommendations || "";
                state.reviewRecommendationRounds = rounds + 1;
                const norm = normalizeRecommendationText(state.reviewFixText);
                if (norm) {
                  const hist = Array.isArray(state.reviewRecommendationHistory) ? state.reviewRecommendationHistory : [];
                  if (!hist.includes(norm)) state.reviewRecommendationHistory = [...hist, norm];
                }
                state.reviewRecommendationSnapshot = afterRoot ? await captureRepoSnapshot(afterRoot) : "";
                state.reviewRecommendationNote = "";
              } else if (sending) {
                state.reviewRecommendationNote = "Not re-sent to implementer (recommendation round already used): " + String(state.reviewRecommendations || "").slice(0, 600);
              }
            }
            if (reviewFixQuestion) {
              const answers = selectedAnswers(answerText);
              const joined = answers.join(" | ") || answerText;
              state.reviewFixAsked = true;
              if (/^(?:Send fixes|Send\b)/i.test(joined) && !/Skip/i.test(joined)) {
                state.reviewFixPending = true;
                state.reviewFixDeclined = false;
                state.reviewFixSource = state.reviewFixSource || "changes";
                state.pipelineStopped = false;
              } else {
                state.reviewFixPending = false;
                state.reviewFixDeclined = true;
                state.reviewFixSource = "";
                state.reviewApproved = false;
                state.pipelineStopped = true;
                state.stopReason = "Reviewer requested changes; user declined fixes.";
              }
            }
            if (diffCommentsQuestion) {
              const answers = selectedAnswers(answerText);
              const joined = answers.join(" | ") || answerText;
              const sending = /^(?:Send\b|Send to implementer|Send comments)/i.test(joined) && !/(?:Skip|Discard|Return to commit|Cancel)/i.test(joined);
              const comments = Array.isArray(state.diffReviewComments) ? state.diffReviewComments : [];
              const note = String(state.diffReviewPromptText || "").trim();
              if (sending) {
                state.reviewApproved = false;
                state.reviewFixPending = true;
                state.reviewFixAsked = true;
                state.reviewRereviewPending = false;
                state.reviewCompleted = true;
                state.reviewFixDeclined = false;
                state.reviewFixSource = "diff_comments";
                state.reviewFixText = formatDiffReviewCommentsForImplementer(comments, note);
                state.diffReviewPhase = false;
                state.diffReviewResumeAfterFix = true;
                state.diffReviewSnapshotReady = false;
                state.diffReviewFixRounds = Number(state.diffReviewFixRounds || 0) + 1;
                state.commitGateAsked = false;
                state.commitApproved = false;
                state.commitDeclined = false;
                state.reviewRecommendationNote = "";
                state.pipelineStopped = false;
                clearDiffReviewPromptState(state);
              } else {
                state.diffReviewPhase = false;
                state.diffReviewResumeAfterFix = false;
                state.diffReviewSnapshotReady = false;
                state.commitGateAsked = false;
                state.commitApproved = false;
                state.commitDeclined = false;
                clearDiffReviewPromptState(state);
              }
            }
            if (isCommitGateQuestion(questions)) {
              const answers = selectedAnswers(answerText);
              const reviewFirst = answers.some(a => /^(?:Review diff\b|Review the diff\b)/i.test(a));
              if (reviewFirst) {
                state.diffReviewPhase = true;
                state.diffReviewResumeAfterFix = false;
                state.diffReviewSnapshotReady = false;
                state.diffReviewPatchPath = "";
                state.diffReviewJsonPath = "";
                state.commitGateAsked = false;
                state.commitApproved = false;
                state.commitDeclined = false;
                state.commitGateError = "";
                clearDiffReviewPromptState(state);
              } else {
                const positive = answers.some(a => /^(Approve|Yes|Commit|Proceed|Confirm)\b/i.test(a) && !/(Cancel|Reject|No\b|Do not|Don't|Decline)/i.test(a));
                state.commitGateAsked = true;
                if (positive) {
                  state.commitApproved = true;
                  state.commitDeclined = false;
                } else if (answers.some(a => /^(Do not commit|Cancel|Reject|No\b|Decline)/i.test(a))) {
                  state.commitDeclined = true;
                }
              }
            }
            if (afterRoot) {
              try {
                const pending = await writePendingQuestionSpec(afterRoot, state);
                if (pending) appendBlockToResult(event, "NEXT_QUESTION_SPEC_FILE: " + pending.rel + "\nNEXT_QUESTION_SPEC_KIND: " + pending.spec.kind);
              } catch (e) {}
              await persistState(afterRoot, event.sessionID, state);
            }
          }
        } catch (e) {}
      });
      if (afterReg) disposers.push(afterReg);
    }

    if (ctx && ctx.session && typeof ctx.session.hook === "function") {
      try {
        const promptReg = await ctx.session.hook("prompt", async (event) => {
          try {
            if (!event || !event.sessionID) return;
            if (event.metadata && (event.metadata.synthetic === true || event.metadata.pipelineInternal === true)) return;
            let promptRoot = null;
            try { promptRoot = await resolveProjectRoot(ctx, event.sessionID); } catch (e) {}
            if (!promptRoot) return;
            const st = await loadPersistedState(promptRoot, event.sessionID);
            if (!st || !st.diffReviewPhase) return;
            if (!st.reviewApproved || st.commitApproved || st.commitDeclined || st.commitDone) return;
            const text = String((event.prompt && event.prompt.text) || "").trim();
            const rawComments = event.metadata && Array.isArray(event.metadata.comments) ? event.metadata.comments : [];
            const comments = normalizeReviewComments(rawComments);
            if (!comments.length && !text) return;
            const msgId = String(event.messageID || "").trim() || ("captured_" + Date.now());
            if (comments.length) {
              st.diffReviewComments = mergeReviewComments(st.diffReviewComments, comments);
              st.diffReviewPromptText = "";
            } else {
              st.diffReviewPromptText = text.slice(0, 4000);
            }
            st.diffReviewPromptMessageID = msgId;
            await persistState(promptRoot, event.sessionID, st);
          } catch (e) {}
        });
        if (promptReg) disposers.push(promptReg);
      } catch (e) {}
    }

    if (ctx && typeof ctx.permission?.hook === "function") {
      const permReg = await ctx.permission.hook("evaluate", (event) => {
        try {
          if (!event || !event.sessionID) return;
          if (event.action !== "shell") return;
          const isPipeline = event.agent === "pipeline";
          const mappedParent = childToParent.get(String(event.sessionID));
          const isStageAgent = STAGE_AGENTS.has(event.agent) || Boolean(mappedParent);
          if (!isPipeline && !isStageAgent) return;
          const state = getState(mappedParent || event.sessionID);
          const resources = Array.isArray(event.resources) ? event.resources.map(String) : [];
          const stageWrites = new Set(["add", "commit", "amend", "reset", "clean", "checkout", "switch", "merge", "rebase", "cherry-pick", "revert", "stash", "rm", "mv", "tag", "remove", "strip", "rollback", "update", "backout", "purge", "forget", "graft", "histedit"]);
          const pipelineWrites = new Set(["add", "commit", "amend"]);
          for (const cmd of resources) {
            for (const call of vcsCalls(cmd)) {
              const sub = call.sub;
              if (!sub) continue;
              if (sub === "push") {
                event.effect = "deny";
                event.message = "PUSH_FORBIDDEN: The pipeline must never push.";
                return;
              }
              if (isStageAgent) {
                const initAllowedStageAdd = sub === "add" && event.agent === "init";
                if (stageWrites.has(sub) && !initAllowedStageAdd) {
                  event.effect = "deny";
                  event.message = "STAGE_VCS_WRITE_FORBIDDEN: Stage agents may run dependency-acquisition and read-only git/hg commands only (clone, fetch, submodule, ls-remote, status, log, diff, rev-parse, show); never add/commit/amend/push/reset/clean/checkout or otherwise modify history/working tree. Commit is orchestrator-only after explicit Commit Gate approval.";
                  return;
                }
              } else if (isPipeline) {
                if (pipelineWrites.has(sub) && !state.commitApproved) {
                  event.effect = "deny";
                  event.message = "COMMIT_APPROVAL_REQUIRED: Ask the user the Commit Gate question and receive explicit approval before staging or committing files.";
                  return;
                }
              }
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
