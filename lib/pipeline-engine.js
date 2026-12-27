// Pure deterministic helpers for pipeline state, questions, plan validation, and commit planning.
import { buildInitQuestionFields } from "./init-engine.js";

export function buildContradictionQuestion(contradictions) {
  return {
    header: "Contradiction resolution",
    question: "Resolve the quoted context contradictions: " + String(contradictions || "") + " Choose how to resolve them.",
    options: [
      { label: "Align implementation to the selected architecture and update DESCRIPTION/RULES (Recommended)", description: "Align artifacts/code to the selected architecture" },
      { label: "Simplify/replace architecture to match DESCRIPTION", description: "Simplify architecture to match project description" },
      { label: "Revise architecture choice", description: "Choose a different architecture pattern" }
    ]
  };
}

export function buildResearchQuestionSpec() {
  return {
    kind: "research",
    questions: [{
      header: "Research stage",
      question: "Run a dedicated research stage for this task, or skip research and go straight to planning?",
      options: [
        { label: "Run research", description: "Research the goal and options before planning." },
        { label: "Skip research", description: "Skip research and go straight to planning." }
      ]
    }]
  };
}

function cleanQuestionFields(fields) {
  return (fields || []).map((f) => ({
    header: f.header,
    question: f.question,
    options: (f.options || []).map((o) => {
      const opt = { label: o.label };
      if (o.description) opt.description = o.description;
      return opt;
    })
  }));
}

export function buildInitQuestionSpec(preflight, state = {}) {
  const contradictions = state.initContradictions || "";
  if (state.initPreferencesAsked && state.initContradictionPending && !state.initContradictionAsked) {
    return { kind: "init_contradiction", questions: cleanQuestionFields([buildContradictionQuestion(contradictions)]) };
  }
  const fields = buildInitQuestionFields(preflight || {}, { contradictions });
  return { kind: "init", questions: cleanQuestionFields(fields) };
}

export function buildResearchClarificationSpec(clarification = {}) {
  const options = Array.isArray(clarification.options) ? clarification.options : [];
  const openQuestions = Array.isArray(clarification.openQuestions) ? clarification.openQuestions : [];
  const questions = [];
  if (options.length >= 2) {
    questions.push({
      header: "Research option selection",
      question: "Which research option should planner use? Options: " + options.join(" ; "),
      options: options.map((option) => ({ label: option }))
    });
  }
  openQuestions.forEach((q, index) => {
    questions.push({
      header: "Research open question " + (index + 1),
      question: q,
      options: [
        { label: "Use recommended default", description: "Use the researcher's recommended default." },
        { label: "No preference", description: "Let planner choose." }
      ],
      custom: true
    });
  });
  return { kind: "research_clarification", questions };
}

export function buildReviewerRecommendationsSpec(recommendationsText) {
  return {
    kind: "reviewer_recommendations",
    questions: [{
      header: "Reviewer recommendations",
      question: "Send these reviewer recommendations to the implementer before committing? " + String(recommendationsText || "").slice(0, 1200),
      options: [
        { label: "Send to implementer", description: "Run one implementer pass with these recommendations; reviewer re-review runs only if repository files changed, and recurring recommendations become non-blocking notes." },
        { label: "Skip and proceed to commit approval", description: "Leave recommendations unaddressed and continue to the Commit Gate." }
      ]
    }]
  };
}

export function buildCommitGateSpec({ branch, files, message, note = "" }) {
  const fileList = Array.isArray(files) ? files.join(", ") : String(files || "");
  const safeNote = String(note || "").trim();
  return {
    kind: "commit_gate",
    questions: [{
      header: "Commit approval",
      question: "Commit these changes on branch " + (branch || "current") + "? Files: " + fileList + ". Tip: choose Review diff first to inspect the diff and send line comments to the implementer before committing. Message: " + (message || "") + (safeNote ? ". Reviewer note (not blocking, not re-sent): " + safeNote.slice(0, 700) : ""),
      options: [
        { label: "Approve commit", description: "Stage and commit exactly the listed files." },
        { label: "Edit commit message", description: "Provide a corrected commit message before asking again." },
        { label: "Review diff first", description: "Inspect the diff and optionally send line comments to the implementer before committing (built-in Review panel on Desktop, /diff in TUI)." },
        { label: "Do not commit", description: "Leave changes uncommitted." }
      ]
    }]
  };
}

export function buildDiffCommentsSpec({ comments = [], note = "" } = {}) {
  const list = Array.isArray(comments) ? comments : [];
  const lines = list.map((c, i) => {
    const file = String(c.path || c.file || "").trim();
    const start = Number(c.startLine || 0) || 0;
    const end = Number(c.endLine || c.startLine || 0) || start;
    const loc = start ? (end && end !== start ? ":" + start + "-" + end : ":" + start) : "";
    const side = c.side ? " [" + c.side + " side]" : "";
    return (i + 1) + ". " + file + loc + side + " — " + String(c.comment || "").trim();
  });
  const noteText = String(note || "").trim();
  const summary = (list.length ? lines.join(" | ") : "") + (noteText ? (list.length ? " | Note: " : "Note: ") + noteText : "");
  const subject = list.length ? "these " + list.length + " diff-review comment" + (list.length === 1 ? "" : "s") : "this diff-review note";
  return {
    kind: "diff_comments",
    questions: [{
      header: "Diff review comments",
      question: "Send " + subject + " to the implementer for fixes? " + summary.slice(0, 1200),
      options: [
        { label: "Send to implementer", description: "Run implementer with these diff-review comments, then reviewer re-review; the diff review reopens before commit approval." },
        { label: "Skip comments", description: "Discard these comments and return to commit approval." }
      ]
    }]
  };
}

export function buildPendingQuestionSpec(preflight, state = {}) {
  if (state.initPreferencesAsked && state.initContradictionPending && !state.initContradictionAsked) {
    return buildInitQuestionSpec(preflight, state);
  }
  if ((state.initPreferencesPending && !state.initPreferencesAsked) || (state.initArchitecturePending && !state.initArchitectureAsked) || (state.initContradictionPending && !state.initContradictionAsked)) {
    return buildInitQuestionSpec(preflight, state);
  }
  if (state.initNeedsApply && !state.initApplyDone) return null;
  if (preflight && !state.researchDecision && !state.planReady) {
    return buildResearchQuestionSpec();
  }
  if (!state.planReady && state.researchClarificationPending && !state.researchClarificationAsked) {
    return buildResearchClarificationSpec(state.researchClarification || {});
  }
  return null;
}

export function validateBranchName(vcs, name) {
  const s = String(name || "");
  if (!s || s.length > 80) return { ok: false, error: "branch name must be 1-80 characters" };
  if (!/^[A-Za-z0-9][A-Za-z0-9._/-]*$/.test(s)) return { ok: false, error: "branch name has invalid characters" };
  if (s.endsWith("/") || s.endsWith("-") || s.includes("//") || s.includes("..") || s.includes("/.") || s.includes("./")) {
    return { ok: false, error: "branch name has invalid separators or dot segments" };
  }
  return { ok: true };
}

export function validatePlanText(planText, { testsPolicy = "yes" } = {}) {
  const text = String(planText || "");
  const errors = [];
  const sections = [
    ["1. Files to Create/Modify", /(?:^|\n)\s*(?:#+\s*)?1\.\s*\*{0,2}Files to Create\/Modify/i],
    ["2. Required Interfaces & Behavior", /(?:^|\n)\s*(?:#+\s*)?2\.\s*\*{0,2}Required Interfaces/i],
    ["3. Implementation Freedom", /(?:^|\n)\s*(?:#+\s*)?3\.\s*\*{0,2}Implementation Freedom/i],
    ["4. Acceptance Criteria & Verification", /(?:^|\n)\s*(?:#+\s*)?4\.\s*\*{0,2}Acceptance Criteria/i],
    ["5. Commit Gate", /(?:^|\n)\s*(?:#+\s*)?5\.\s*\*{0,2}Commit Gate/i],
    ["STAGE SUMMARY", /(?:^|\n)\s*(?:#+\s*)?\*{0,2}STAGE SUMMARY\b/i],
    ["WORK LOG", /(?:^|\n)\s*(?:#+\s*)?\*{0,2}WORK LOG\b/i]
  ];
  for (const [label, re] of sections) if (!re.test(text)) errors.push("missing section: " + label);
  if (!/PLAN_READY:\s*PROCEED_TO_IMPLEMENT/.test(text)) errors.push("missing final PLAN_READY: PROCEED_TO_IMPLEMENT");
  const m = /##[ \t]+Verification Commands\b[^\n]*\n+\s*```(?:sh|bash)?[ \t]*\n([\s\S]*?)```/i.exec(text);
  if (!m) {
    errors.push("missing fenced Verification Commands sh block");
  } else {
    const lines = m[1].split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
    if (!lines.length) errors.push("Verification Commands block is empty");
    if (lines.some((line) => line.startsWith("#"))) errors.push("Verification Commands block must not contain comments");
    if (lines.some((line) => /<[^>]+>/.test(line))) errors.push("Verification Commands block must not contain placeholders");
  }
  if (String(testsPolicy).toLowerCase() === "no" && /\bctest\b|\bpytest\b|\bnpm test\b/.test(text.slice(text.search(/##[ \t]+Verification Commands/i)))) {
    // tests policy no: test commands are not allowed, though a run check is required
    errors.push("tests policy is no but Verification Commands includes a test runner command");
  }
  return { ok: errors.length === 0, errors };
}

function unquotePath(p) {
  let s = String(p || "").trim();
  if (s.startsWith('"') && s.endsWith('"')) s = s.slice(1, -1);
  return s;
}

export function computeCommitFiles(statusOutput, vcs = "git") {
  const out = [];
  const lines = String(statusOutput || "").split(/\r?\n/).filter(Boolean);
  for (const line of lines) {
    let p = "";
    if (vcs === "git") {
      if (line.length < 4) continue;
      p = line.slice(3).trim();
    } else if (vcs === "hg") {
      if (line.length < 3) continue;
      p = line.slice(2).trim();
    } else continue;
    if (p.includes(" -> ")) p = p.split(" -> ").pop().trim();
    p = unquotePath(p);
    if (!p) continue;
    if (p === ".opencode" || p.startsWith(".opencode/")) continue;
    if (p === ".ai-factory/PLAN.md" || p === ".ai-factory/RESEARCH.md" || p === ".ai-factory/FIX_PLAN.md" || p === ".ai-factory/SECURITY.md") continue;
    if (/^\.ai-factory\/(?:skill-migrations|plans|patches|archive|research|qa|references|evolutions|specs)(?:\/|$)/.test(p)) continue;
    out.push(p);
  }
  return Array.from(new Set(out)).sort();
}

export function extractPlanCommitMessage(planText) {
  const text = String(planText || "");
  const sec = /(?:^|\n)\s*(?:#+\s*)?5\.\s*\*{0,2}Commit Gate[^\n]*\n([\s\S]*?)(?=\n\s*(?:#+\s*)?STAGE SUMMARY\b|\n\s*\*{0,2}STAGE SUMMARY|$)/i.exec(text);
  const scope = sec ? sec[1] : text;
  const m = /\b(feat|fix|docs|refactor|test|chore|perf|build|ci|style|revert)(?:\([^)\n]+\))?:\s*[^\n]+/i.exec(scope) || /\b(feat|fix|docs|refactor|test|chore|perf|build|ci|style|revert)(?:\([^)\n]+\))?:\s*[^\n]+/i.exec(text);
  if (!m) return "";
  return m[0].replace(/^[-*+\s]+/, "").replace(/[\s`'",;*]+$/, "").trim();
}

export function extractReviewerRecommendations(summaryOrReport) {
  const text = String(summaryOrReport || "");
  const line = /(?:^|\n)[ \t-]*(?:\*\*)?Reviewer Recommendations(?:\*\*)?[ \t]*:[ \t]*([^\n]*)/i.exec(text);
  if (line) {
    const val = line[1].trim();
    if (!val || /^(?:none|n\/a|no)\b/i.test(val)) return "";
    return val;
  }
  const sec = /(?:^|\n)[ \t]*(?:#+\s*)?(?:\*\*)?Reviewer Recommendations(?:\*\*)?[ \t]*:?[ \t]*\n([\s\S]*?)(?=\n[ \t]*(?:#+\s*)?(?:\*\*)?(?:WORK LOG|STAGE SUMMARY|Additional Work Needed|Tests)\b|$)/i.exec(text);
  if (sec) {
    const val = sec[1].trim();
    if (!val || /^(?:none|n\/a|no)\b/i.test(val)) return "";
    return val;
  }
  return "";
}

export function parseBranchChoice(answerText, { current = "", suggested = "" } = {}) {
  const s = String(answerText || "").trim();
  if (!s) return { mode: "invalid", error: "empty branch answer" };
  if (/^(?:Use current branch|Keep working|Use current|Keep current|current branch)\b/i.test(s)) {
    return { mode: "current", name: current };
  }
  if (/^Create\b/i.test(s)) {
    const name = suggested || (s.match(/^Create\s+([^\s(]+)/i) || [])[1] || "";
    return name ? { mode: "create", name } : { mode: "invalid", error: "suggested branch name missing" };
  }
  if (/^Custom branch name/i.test(s)) return { mode: "need_name", error: "ask user for custom branch name" };
  const tok = s.split(/\s+/)[0];
  if (tok && validateBranchName("git", tok).ok) return { mode: "create", name: tok };
  return { mode: "invalid", error: "unrecognized branch choice" };
}

export function buildReviewFixesSpec(reviewText) {
  return {
    kind: "review_fixes",
    questions: [{
      header: "Review fixes",
      question: "Send these reviewer fixes to the implementer? " + String(reviewText || "").slice(0, 1200),
      options: [
        { label: "Send fixes to implementer", description: "Run implementer with these fixes, then mandatory reviewer re-review." },
        { label: "Skip fixes and stop", description: "Stop without fixing or committing." }
      ]
    }]
  };
}

export function buildBranchRecoverySpec({ current = "", suggested = "", error = "" } = {}) {
  return {
    kind: "branch_recovery",
    questions: [{
      header: "Branch",
      question: String(error || "Branch choice needs confirmation.") + " Choose the current branch " + current + " or create " + suggested + "?",
      options: [
        { label: "Use current branch " + current, description: "Keep working on the current branch." },
        { label: "Create " + suggested, description: "Create and switch to the suggested branch." }
      ]
    }]
  };
}
