import test from "node:test";
import assert from "node:assert/strict";
import {
  buildResearchQuestionSpec,
  buildInitQuestionSpec,
  buildResearchClarificationSpec,
  buildPendingQuestionSpec,
  buildReviewerRecommendationsSpec,
  buildCommitGateSpec,
  buildDiffCommentsSpec,
  validatePlanText,
  computeCommitFiles,
  validateBranchName
} from "../lib/pipeline-engine.js";
import { validateResearchClarificationQuestion } from "../lib/stage-helpers.js";

test("pipeline engine builds deterministic question specs", () => {
  const pre = { vcs: "git", branch: "main", suggestedBranch: "feature/demo", tree: "clean" };
  const init = buildInitQuestionSpec(pre, { initContradictions: "" });
  assert.equal(init.kind, "init");
  assert.ok(init.questions.length >= 10);
  const allText = JSON.stringify(init.questions);
  for (const token of ["UI language", "artifact language", "generated files", "Layered Architecture", "Structured Modules", "Explicit Architecture", "Microservices", "variant", "style", "alignment", "Tests", "Logging", "Documentation", "Commit", "Methodology", "Branch"]) {
    assert.ok(allText.toLowerCase().includes(token.toLowerCase()), "init spec includes " + token);
  }
  for (const q of init.questions) {
    assert.deepEqual(Object.keys(q).sort(), ["header", "options", "question"].sort());
  }
  const contra = buildInitQuestionSpec(pre, { initContradictions: '"DESCRIPTION.md flat" vs "ARCHITECTURE.md Layered"', initPreferencesAsked: true, initContradictionPending: true, initContradictionAsked: false });
  assert.equal(contra.kind, "init_contradiction");
  assert.equal(contra.questions.length, 1);
  assert.match(JSON.stringify(contra.questions), /Align implementation to the selected architecture and update DESCRIPTION\/RULES/);

  const research = buildResearchQuestionSpec();
  assert.match(JSON.stringify(research.questions), /Run research/);
  assert.match(JSON.stringify(research.questions), /Skip research/);

  const clar = { options: ["A: Foo", "B: Bar"], openQuestions: ["Which runtime?"] };
  const clarSpec = buildResearchClarificationSpec(clar);
  assert.deepEqual(validateResearchClarificationQuestion(clarSpec.questions, clar), { ok: true, missing: [] });

  const rec = buildReviewerRecommendationsSpec("Use std::string");
  assert.match(JSON.stringify(rec.questions), /Send to implementer/);
  assert.match(JSON.stringify(rec.questions), /Skip and proceed to commit approval/);
  const commit = buildCommitGateSpec({ branch: "feature/demo", files: ["src/a.cpp"], message: "feat: add a" });
  assert.match(JSON.stringify(commit.questions), /Approve commit/);
  assert.match(JSON.stringify(commit.questions), /Review diff first/);
  assert.match(JSON.stringify(commit.questions), /src\/a\.cpp/);
  assert.match(JSON.stringify(commit.questions), /Message: feat: add a"/);

  const diffComments = buildDiffCommentsSpec({
    comments: [{ path: "src/a.cpp", startLine: 2, endLine: 3, side: "new", endSide: "new", comment: "Use std::string here", preview: "int x;" }],
    note: ""
  });
  assert.equal(diffComments.kind, "diff_comments");
  assert.match(JSON.stringify(diffComments.questions), /Send these 1 diff-review comment/);
  assert.match(JSON.stringify(diffComments.questions), /src\/a\.cpp:2-3 \[new side\]/);
  assert.match(JSON.stringify(diffComments.questions), /Send to implementer/);
  assert.match(JSON.stringify(diffComments.questions), /Skip comments/);
  assert.ok(!/commit gate/i.test(JSON.stringify(diffComments.questions)), "diff comments question must not be mistaken for the Commit Gate question");
  const noteOnly = buildDiffCommentsSpec({ comments: [], note: "Please simplify the parser at src/x.cpp:10" });
  assert.match(JSON.stringify(noteOnly.questions), /Note: Please simplify the parser/);
  assert.match(JSON.stringify(noteOnly.questions), /Send this diff-review note/);
});

test("pipeline engine determines pending question specs by gate state", () => {
  const pre = { vcs: "git", branch: "main", suggestedBranch: "feature/demo" };
  assert.equal(buildPendingQuestionSpec(pre, { initPreferencesPending: true, initPreferencesAsked: false }).kind, "init");
  assert.equal(buildPendingQuestionSpec(pre, { initPreferencesPending: true, initPreferencesAsked: true, initNeedsApply: true, initApplyDone: false, initContradictionPending: true, initContradictionAsked: false }).kind, "init_contradiction");
  assert.equal(buildPendingQuestionSpec(pre, { initPreferencesAsked: true, researchDecision: "" }).kind, "research");
  assert.equal(buildPendingQuestionSpec(pre, { initPreferencesPending: true, initPreferencesAsked: true, initArchitectureAsked: true, initNeedsApply: true, initApplyDone: false, researchDecision: "" }), null, "pending init APPLY must run before the Research question");
  const clarSpec = buildPendingQuestionSpec(pre, { initPreferencesAsked: true, researchDecision: "run", researchCompleted: true, researchClarificationPending: true, researchClarificationAsked: false, researchClarification: { options: ["A", "B"], openQuestions: ["Q?"] } });
  assert.equal(clarSpec.kind, "research_clarification");
  assert.equal(buildPendingQuestionSpec(pre, { initPreferencesAsked: true, researchDecision: "skip", planReady: false }), null);
});

test("pipeline engine validates plan structure and verification commands", () => {
  const valid = [
    "# Plan: Add feature",
    "## 1. Files to Create/Modify",
    "- src/a.cpp",
    "## 2. Required Interfaces & Behavior",
    "- run",
    "## 3. Implementation Freedom",
    "- internal",
    "## 4. Acceptance Criteria & Verification",
    "- build and run",
    "## Verification Commands",
    "```sh",
    "cmake -S . -B build",
    "cmake --build build",
    "./build/app",
    "```",
    "## 5. Commit Gate",
    "- src/a.cpp",
    "STAGE SUMMARY:",
    "- Status: PLAN_READY: PROCEED_TO_IMPLEMENT",
    "WORK LOG:",
    "- wrote plan",
    "PLAN_READY: PROCEED_TO_IMPLEMENT"
  ].join("\n");
  const ok = validatePlanText(valid, { testsPolicy: "no" });
  assert.equal(ok.ok, true, ok.errors.join("; "));
  const missing = validatePlanText("no plan", { testsPolicy: "no" });
  assert.equal(missing.ok, false);
  assert.ok(missing.errors.some((e) => /missing section: 1\. Files/.test(e)));
  assert.ok(missing.errors.some((e) => /missing fenced Verification Commands/.test(e)));
  const bad = valid.replace("cmake --build build", "# comment\ncmake --build build").replace("./build/app", "./build/<name>");
  const badResult = validatePlanText(bad, { testsPolicy: "no" });
  assert.equal(badResult.ok, false);
  assert.ok(badResult.errors.some((e) => /comments/.test(e)));
  assert.ok(badResult.errors.some((e) => /placeholders/.test(e)));
  const withTests = valid.replace("./build/app", "ctest --test-dir build");
  const testsNo = validatePlanText(withTests, { testsPolicy: "no" });
  assert.ok(testsNo.errors.some((e) => /test runner command/.test(e)));
});

test("pipeline engine computes commit file lists and validates branch names", () => {
  const gitStatus = [
    " M src/main.cpp",
    "?? .opencode/pipeline/pipeline-init.md",
    "A  .ai-factory/ARCHITECTURE.md",
    "?? .ai-factory/PLAN.md",
    "?? .ai-factory/RESEARCH.md",
    "?? .ai-factory/skill-migrations/x.json",
    "?? .ai-factory.json",
    "R  old.txt -> new.txt"
  ].join("\n");
  assert.deepEqual(computeCommitFiles(gitStatus, "git"), [".ai-factory.json", ".ai-factory/ARCHITECTURE.md", "new.txt", "src/main.cpp"]);
  const hgStatus = [
    "M src/app.cpp",
    "A .ai-factory/config.yaml",
    "? .ai-factory/RESEARCH.md",
    "? .opencode/pipeline/pipeline-plan.md",
    "? build/app"
  ].join("\n");
  assert.deepEqual(computeCommitFiles(hgStatus, "hg"), [".ai-factory/config.yaml", "build/app", "src/app.cpp"]);
  assert.equal(validateBranchName("git", "feature/add-name").ok, true);
  assert.equal(validateBranchName("hg", "feature/add-name").ok, true);
  assert.equal(validateBranchName("git", "bad branch").ok, false);
  assert.equal(validateBranchName("git", "feature//bad").ok, false);
  assert.equal(validateBranchName("git", "feature/bad-").ok, false);
  assert.equal(validateBranchName("git", "feature/../bad").ok, false);
});

test("pipeline engine extracts plan commit messages and reviewer recommendations", async () => {
  const { extractPlanCommitMessage, extractReviewerRecommendations, parseBranchChoice } = await import("../lib/pipeline-engine.js");
  const plan = "# Plan\n\n5. Commit Gate\n- feat(pipeline): add deterministic core\n\nSTAGE SUMMARY:\n- Status: PLAN_READY: PROCEED_TO_IMPLEMENT\n";
  assert.equal(extractPlanCommitMessage(plan), "feat(pipeline): add deterministic core");
  const markdownPlan = "# Plan\n\n## 5. Commit Gate\n- **Conventional Commits message:** `feat: minimal C++17 CMake hello-world project`,\n\nSTAGE SUMMARY:\n- Status: PLAN_READY: PROCEED_TO_IMPLEMENT\n";
  assert.equal(extractPlanCommitMessage(markdownPlan), "feat: minimal C++17 CMake hello-world project");
  assert.equal(extractReviewerRecommendations("- Verdict: STATUS: APPROVED\n- Reviewer Recommendations: None\n"), "");
  assert.equal(extractReviewerRecommendations("- Reviewer Recommendations: Use std::string at src/main.cpp:10\n"), "Use std::string at src/main.cpp:10");
  assert.deepEqual(parseBranchChoice("Use current branch main", { current: "main", suggested: "feature/x" }), { mode: "current", name: "main" });
  assert.deepEqual(parseBranchChoice("Create feature/x (Recommended)", { current: "main", suggested: "feature/x" }), { mode: "create", name: "feature/x" });
  assert.equal(parseBranchChoice("Custom branch name", { current: "main", suggested: "feature/x" }).mode, "need_name");
});
