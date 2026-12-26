import test from "node:test";
import assert from "node:assert/strict";
import { readConfigFile } from "./helpers.mjs";

const pipeline = readConfigFile("agents/pipeline.md");
const init = readConfigFile("agents/init.md");
const researcher = readConfigFile("agents/researcher.md");
const planner = readConfigFile("agents/planner.md");
const reviewer = readConfigFile("agents/reviewer.md");
const implementer = readConfigFile("agents/implementer.md");

const has = (txt, s) => assert.ok(txt.includes(s), "missing: " + s);

test("pipeline: Stage Summary is a deterministic canonical artifact per stage run", () => {
  has(pipeline, "## Core Protocol");
  has(pipeline, "Stage Summary (deterministic canonical artifact)");
  has(pipeline, ".opencode/pipeline/pipeline-<stage>-summary.md");
  has(pipeline, "Do NOT copy, re-render, or repeat the Stage Summary in assistant text");
  has(pipeline, "One canonical summary per stage run");
  has(pipeline, "background-result");
  has(pipeline, "Never fabricate");
  assert.ok(!pipeline.includes("hard-blocks pipeline tool calls"));
  assert.ok(!pipeline.includes("copy that summary VERBATIM"));
});

test("pipeline: research always asks user and never auto-starts or auto-skips", () => {
  has(pipeline, "ALWAYS ask the user first; never start research automatically and never skip it automatically");
  has(pipeline, 'header "Research stage"');
  has(pipeline, "`Run research` and `Skip research`");
  has(pipeline, "Recommendation guidance (for choosing which option to mark Recommended — NOT an automatic gate)");
  assert.ok(!pipeline.includes("If skippable: do NOT call researcher yet"));
});

test("pipeline: init READY requires complete context and APPLY_ANSWERS is mandatory", () => {
  has(pipeline, "Context completeness gate");
  has(pipeline, "`READY` is valid ONLY when init's Stage Summary `Missing/Incomplete` is `None`");
  has(pipeline, "APPLY_ANSWERS is mandatory after NEEDS_INPUT");
  has(pipeline, "never skip it and never continue to researcher/planner directly");
  has(pipeline, "Init protocol violation: APPLY_ANSWERS did not create required context files");
  has(pipeline, "Init protocol violation: READY with missing required context files");
});

test("pipeline: VCS branch flow is VCS-agnostic git + hg and commit gate is explicit-approval-only", () => {
  has(pipeline, "VCS Support (git and Mercurial/hg — VCS-agnostic)");
  has(pipeline, "git checkout -b <name>");
  has(pipeline, "hg branch <name>");
  has(pipeline, "hg branches");
  has(pipeline, "git branch --list <name>");
  has(pipeline, "git check-ref-format --branch <name>");
  has(pipeline, "Selected branch consistency");
  has(pipeline, "HARD STOP — ASK FIRST");
  has(pipeline, "Only explicit affirmative answer to Commit Gate question counts");
  has(pipeline, "git push");
  has(pipeline, "hg push");
  has(pipeline, "Scratch exclusion & stable context:** NEVER list/stage/commit `.opencode/pipeline/`");
  has(pipeline, "Reviewer Recommendations");
  has(pipeline, "never paste reviewer findings/Work Log");
});

test("pipeline: research metadata comes from the controller and deprecated helpers/legacy runner are removed", () => {
  has(pipeline, "RESEARCH_METADATA: Updated=");
  has(pipeline, "not part of the Stage Summary");
  has(pipeline, "never compute hashes or call shell hashing utilities yourself");
  has(pipeline, "timeout: 3600000");
  has(pipeline, "Never call `agent()` directly or call the direct `subagent` tool");
  has(pipeline, "Write canonical research artifact ONCE");
  has(pipeline, "Never run shell or compute hashes yourself");
  has(pipeline, "No dynamic `import()`, `require()`, or `process`");
  has(pipeline, "Bun.file");
  for (const deprecated of [
    "LEGACY REFERENCE ONLY",
    "const stage = \"<AGENT_NAME>\"",
    "researchReport",
    "researchContext",
    "initContext",
    "planContract",
    "shasum",
    "sha256sum",
    "Code Mode agent() runtime is not loaded",
    "never paste or redefine the legacy stage-runner JS"
  ]) {
    assert.ok(!pipeline.includes(deprecated), "deprecated pipeline text remains: " + deprecated);
  }
});

test("init harvests exact aif-architecture questions and checks context contradictions without auto-resolving", () => {
  has(init, "`aif-architecture` questions (mandatory harvest)");
  for (const q of ["Layered Architecture", "Structured Modules", "Explicit Architecture", "Microservices", "Technical Layers", "Vertical Slices By Entity", "Architectural Layers", "Vertical Slice By Entity", "Flat Vertical Slice - Simplified", "Single Service Repository", "Monorepo", "Style 1 — Feature Subfolders", "Style 2 — Unified Multi-Action", "Adapt", "Strict", "structured-layers", "explicit-flat", "microservices-monorepo", "--style=subfolders", "--style=unified"]) has(init, q);
  has(init, "Do NOT add hints, presets, or extra architecture guidance beyond the skill questions and the user's answers");
  has(init, "Context Contradiction Check (mandatory after APPLY_ANSWERS)");
  has(init, "Do NOT resolve contradictions silently — even when the user explicitly selected an architecture type");
  has(init, "Align implementation to the selected architecture and update DESCRIPTION/RULES");
  has(init, "Simplify/replace architecture to match DESCRIPTION");
  has(init, "Revise architecture choice");
  has(init, "Architecture Questions:");
  has(init, "Contradictions:");
});

test("pipeline: architecture and contradiction gates are documented with controller error codes", () => {
  has(pipeline, "Architecture-questions gate");
  has(pipeline, "Contradiction gate (after APPLY_ANSWERS)");
  has(pipeline, "INIT_ARCHITECTURE_QUESTION_REQUIRED");
  has(pipeline, "INIT_CONTRADICTION_QUESTION_REQUIRED");
  has(pipeline, "never silently resolve a contradiction even if the user already selected an architecture type");
  has(pipeline, "Pass the user's exact aif-architecture answers");
  has(pipeline, "never choose architecture silently or pass extra architecture guidance");
  has(pipeline, "never choose architecture for the user or pass guidance/presets into `aif-architecture`");
});

test("planner: scope fidelity forbids inventing features from architecture examples", () => {
  has(planner, "Verification Commands block (required)");
  has(planner, "## Verification Commands");
  has(planner, "\`sh\` block");
  has(planner, "### Scope Fidelity (user request wins)");
  has(planner, "Code examples, example class/domain names, and illustrative modules inside ARCHITECTURE.md are NOT features to implement");
  has(planner, "For an unspecified simple request like \"create a simple C++ CMake project using C++17\", plan the minimal hello-world executable");
  has(planner, "never invent calculator/math/demo modules or extra layers just because the architecture lists them");
  has(planner, "every planned source file must have a clear user-request justification");
  has(planner, "minimal single-source layout: `CMakeLists.txt` + ONE `src/main.cpp`");
  has(planner, "Do NOT add `greeting.{hpp,cpp}`, `utils.*`");
  has(planner, "A research clarification option cannot expand user scope or override minimality");
});

test("researcher: scope fidelity does not promote illustrative architecture modules", () => {
  has(researcher, "### Scope Fidelity (user request wins)");
  has(researcher, "Treat `.ai-factory/ARCHITECTURE.md` examples, Folder Structure/Code Examples, and illustrative modules");
  has(researcher, "recommend the minimal layout: `CMakeLists.txt` + ONE `src/main.cpp`");
  has(researcher, "never describe `src/main.cpp` + `src/greeting.{hpp,cpp}` as a \"2-file layout\"");
});

test("init: required context files cannot be waived by prior PLAN.md or well-defined task", () => {
  has(init, "Hard completeness rule");
  for (const f of ["config.yaml", "DESCRIPTION.md", "RULES.md", "ARCHITECTURE.md", "rules/base.md", "AGENTS.md"]) has(init, f);
  has(init, "NEVER substitute for missing required context files");
  has(init, 'never return READY, never say "none required"');
  has(init, "READY is allowed only when `Missing/Incomplete` is `None`");
  has(init, "After applying, verify that every required context file exists");
});

test("init: VCS branch assessment is read-only and git/hg agnostic", () => {
  has(init, "VCS & Branch Assessment (ASSESS_ONLY, read-only; VCS-agnostic)");
  has(init, "git rev-parse --show-toplevel");
  has(init, "hg root");
  has(init, ".hg/store");
  has(init, "Never create, switch, rename, or commit a branch in init");
  has(init, "Suggested branch");
  has(init, "VCS-agnostic");
});

test("researcher: websearch/webfetch enabled, canonical artifact, no stage metadata, concise/bounded", () => {
  assert.match(researcher, /action: websearch\n\s+resource: "\*"\n\s+effect: allow/);
  assert.match(researcher, /action: webfetch\n\s+resource: "\*"\n\s+effect: allow/);
  has(researcher, "Canonical research artifact (required)");
  has(researcher, "aif:active-summary:start");
  has(researcher, "aif:active-summary:end");
  has(researcher, "aif:sessions:start");
  has(researcher, "Updated: YYYY-MM-DD HH:MM");
  has(researcher, "Status: active");
  has(researcher, "Do NOT put `STAGE SUMMARY` or `WORK LOG` inside `.ai-factory/RESEARCH.md`");
  has(researcher, "under ~900 words");
  has(researcher, "cap at 3 searches and 1 doc fetch");
  assert.match(researcher, /When tests policy is `no`.*do NOT run builds\/tests or create build outputs/i);
  has(researcher, "Do NOT paste or regenerate the full brief");
});

test("planner: never computes hashes, writes PLAN.md once, includes Research Context metadata", () => {
  has(planner, "Never compute hashes or probe shell");
  has(planner, "## Research Context");
  has(planner, "Source: .ai-factory/RESEARCH.md (Active Summary, Updated: <provided Updated>, SHA256: <provided SHA256>)");
  has(planner, 'ONE `await tools.write({ path: ".ai-factory/PLAN.md"');
  has(planner, "No dynamic `import()`, `require()`, or `process`");
});

test("agent prompts include dynamic-import guards; reviewer/implementer efficiency guardrails", () => {
  for (const [name, txt] of [["init", init], ["researcher", researcher], ["planner", planner], ["reviewer", reviewer], ["implementer", implementer]]) {
    assert.match(txt, /No dynamic `import\(\)`|no dynamic `import\(\)`/i, name);
  }
  has(reviewer, "never create scratch files, temp test programs, or alternate build directories");
  has(reviewer, "Do not launch speculative Release/NDEBUG or alternate build-directory experiments");
  has(implementer, "Efficient Code Mode:");
});
test("syntax guards exist in all stage prompts and pipeline stage-tool rule", () => {
  has(pipeline, "Deterministic stage tool");
  has(pipeline, "there are NO automatic global helper functions");
  has(pipeline, "await tools.pipeline_stage({ stage:");
  has(pipeline, "never append helper expression text");
  has(pipeline, "Bun.file(path).text()");
  for (const [name, txt] of [["init", init], ["researcher", researcher], ["reviewer", reviewer]]) {
    assert.match(txt, /Syntax guard/i, name);
    assert.match(txt, /never paste (raw )?shell (commands )?as the program body/i, name);
    assert.match(txt, /return await tools\.shell\(\{ command:/, name);
  }
  assert.match(planner, /Syntax guard/i);
  assert.match(planner, /Never put unescaped Markdown backticks/i);
  assert.match(implementer, /Never paste raw shell as the program body/i);
  assert.match(implementer, /return await tools\.shell\(\{ command:/i);
});

test("opencode config pins a working websearch provider (not random)", () => {
  const config = JSON.parse(readConfigFile("opencode.json"));
  assert.ok(config.websearch && typeof config.websearch.provider === "string");
  assert.notEqual(config.websearch.provider, "random");
  assert.ok(["firecrawl", "tinyfish", "exa", "parallel", "tavily"].includes(config.websearch.provider));
});

test("init and pipeline always require Plan Preference Questions including tests policy even on READY", () => {
  has(init, "Plan Preference Questions are mandatory in BOTH `READY` and `NEEDS_INPUT` reports");
  has(init, "Always include the Tests policy question");
  has(init, "Mandatory question set in ASSESS_ONLY (never omit, simplify, or replace)");
  has(init, "Do NOT substitute custom project questions");
  has(init, "Even when context files are missing, all aif-architecture questions remain mandatory in ASSESS_ONLY");
  has(init, "Compactness NEVER shortens required STAGE SUMMARY fields");
  has(init, "no shorthand like \"Q9–Q16\" or \"see below\"");
  has(init, "A `READY` report that omits Plan Preference Questions (especially tests policy) is invalid");
  has(pipeline, "Preference-questions completeness gate");
  has(pipeline, "including **Tests policy**");
  has(pipeline, "never send a Step 2 question form containing only scope/research/branch questions");
  has(pipeline, "including Tests policy");
  has(pipeline, "If init omitted any (especially Tests policy), ask the standard aif-plan Step 1.3 questions");
});
test("reviewer prompt prevents long reasoning loops, rm/build-dir churn, and mixed shell/JS syntax", () => {
  has(reviewer, "Keep review reasoning short and stop deliberating");
  has(reviewer, "Do NOT manually re-trace algorithms repeatedly");
  has(reviewer, "record it once as a Note/Recommendation");
  has(reviewer, "Never delete/recreate build dirs");
  has(reviewer, "never call `rm`");
  has(reviewer, "Avoid unsupported/non-portable flags such as `cat -A`");
  has(reviewer, "Shell syntax:** a `tools.shell` call takes exactly one JS string command");
});
test("init/pipeline ignore working .ai-factory/.opencode but track stable project context", () => {
  has(init, "VCS ignore hygiene + stable project context files (required in init)");
  has(init, "Stable project context files (must NOT be ignored; must be added to repo)");
  for (const f of ["ARCHITECTURE.md", "DESCRIPTION.md", "RULES.md", "config.yaml", "rules/", "AGENTS.md"]) has(init, f);
  has(init, "Ensure none of these are matched by ignore rules");
  has(init, "never directory-level `.ai-factory/`");
  has(init, "and \`AGENTS.md\` — with \`git add\` or \`hg add\`");
  has(init, "!.ai-factory/ARCHITECTURE.md");
  has(init, "!.ai-factory/DESCRIPTION.md");
  has(init, "!.ai-factory/rules/**");
  has(init, "hg has no negation/whitelist");
  has(init, "^\\.opencode/");
  has(init, "git add");
  has(init, "hg add");
  has(init, "never commit or create/switch branches");
  has(init, "stable files are accidentally ignored, or stable context files are not yet staged/tracked");
  has(pipeline, "VCS ignore hygiene + stable context tracking");
  has(pipeline, "generated .ai-factory working files and .opencode are ignored");
  has(pipeline, "stable project context");
  has(pipeline, "APPLY_ANSWERS must update the active VCS ignore file and stage/add stable context files");
  has(pipeline, "Stable project context files");
  has(pipeline, "include them in the proposed Commit Gate file list");
});
test("pipeline stage inputs are compact, branch/VCS-free, deduplicated, and model-free helpers are interpolated", () => {
  has(pipeline, "Stage input discipline & compact prompts");
  has(pipeline, "Branch/VCS data stays orchestrator-only");
  has(pipeline, "never pass VCS & Branch Assessment, current/suggested/selected branch, branch answers, or ignore details");
  has(pipeline, "ONE compact DEDUPLICATED answers list");
  has(pipeline, "omit branch/VCS");
  has(pipeline, "never append helper expression text");
  has(pipeline, "Include the Init Effective Context Summary only (omit VCS & Branch Assessment, STAGE SUMMARY, and WORK LOG)");
  has(pipeline, "Effective Context Summary only (never VCS & Branch Assessment/init Stage Summary/Work Log)");
});


test("pipeline: wrapper housekeeping failures cannot discard a completed stage result", () => {
  has(pipeline, "Wrapper warnings:");
  has(pipeline, "ARTIFACT_WRITE_FAILED");
  has(pipeline, "TIMINGS_WRITE_FAILED");
  has(pipeline, "REPORT_PATH_ABS_FAILED");
  has(pipeline, "TIMINGS_READ_FAILED");
  has(pipeline, "RESEARCH_ARTIFACT_CHECK_FAILED");
  has(pipeline, "never discard the subagent's result");
  has(readConfigFile("plugins/pipeline-controller.js"), "if (!resetTimings && await exists(timingsAbs)) {");
});

test("pipeline declares always-run non-negotiable protocol and timeout guidance", () => {
  has(pipeline, "Non-negotiable protocol");
  has(pipeline, "ALWAYS run this pipeline in order for EVERY user task");
  has(pipeline, "PIPELINE_PROTOCOL_VIOLATION");
  has(pipeline, "Call the execute tool with timeout: 3600000");
});

test("pipeline deterministic Stage Summary protocol and init final message full report", () => {
  has(pipeline, "the canonical summary file is written deterministically by the controller");
  has(pipeline, "await tools.pipeline_stage({ stage: \"<stage>\"");
  has(pipeline, "controller enforces init first");
  has(init, "Final message rule (mandatory)");
  has(init, "Never end with a short completion note such as \"Task complete\" or \"Staging verified\"");
  has(init, "repeat the complete report in your final message");
  has(init, "The pipeline reads only your final (last) assistant message");
});

test("implementer: full project read/write freedom, transient-permission fallback, dependency-only VCS", () => {
  assert.match(implementer, /action: read\n\s+resource: "\*"\n\s+effect: allow/);
  assert.match(implementer, /action: edit\n\s+resource: "\*"\n\s+effect: allow/);
  assert.match(implementer, /action: shell\n\s+resource: "\*"\n\s+effect: allow/);
  has(implementer, "full read/write/build/test freedom inside the project directory");
  has(implementer, "Permission.DeclinedError");
  has(implementer, "Temporary debug/repro files are allowed");
  assert.ok(!implementer.includes("Never run any git/hg command"));
  assert.ok(!implementer.includes("One file mutation at a time"));
  assert.ok(!implementer.includes("Never copy large code blocks into `/tmp`"));
  assert.ok(!/resource: "git \*"\n\s+effect: deny/.test(implementer), "blanket git deny must be removed");
  assert.ok(!/resource: "hg \*"\n\s+effect: deny/.test(implementer), "blanket hg deny must be removed");
  const rule = (resource, effect) => {
    const esc = resource.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    assert.match(implementer, new RegExp('resource: "' + esc + '"\n\\s+effect: ' + effect), resource + " should be " + effect);
  };
  for (const r of ["git clone*", "git fetch*", "git submodule*", "git ls-remote*", "git status*", "git log*", "git diff*", "git rev-parse*", "git show*", "hg clone*", "hg incoming*", "hg pull*", "hg status*", "hg log*", "hg diff*", "hg id*", "hg paths*", "hg root*"]) rule(r, "allow");
  for (const r of ["git add*", "git commit*", "git amend*", "git push*", "git reset*", "git clean*", "git checkout*", "git switch*", "git merge*", "git rebase*", "git cherry-pick*", "git revert*", "git stash*", "git tag*", "git rm*", "git mv*", "hg add*", "hg commit*", "hg amend*", "hg push*", "hg strip*", "hg rollback*", "hg update*", "hg merge*", "hg rebase*", "hg graft*", "hg backout*", "hg purge*", "hg forget*", "hg remove*", "hg tag*", "hg histedit*"]) rule(r, "deny");
  has(implementer, "VCS commands are limited to dependency acquisition and read-only inspection");
  has(implementer, "git clone");
  has(implementer, "git fetch");
  has(implementer, "git submodule");
  has(implementer, "git ls-remote");
  has(implementer, "NEVER run `git add`, `git commit`, `git commit --amend`, `git push`, `git reset`, `git clean`, `git checkout`");
  has(implementer, "ENFORCED BY PERMISSIONS + CONTROLLER");
  has(implementer, "controller permission hook enforces them for every stage agent");
  has(implementer, "Only the pipeline orchestrator performs the single approved commit at the final Commit Gate");
});
test("init: performance discipline batches work, bounds skill reads, avoids full re-reads, and uses helper for config", () => {
  has(init, "### Performance Discipline (local models — optimize turns, input, output)");
  has(init, "**Deterministic init fast path:**");
  has(init, "DETERMINISTIC INIT FAST PATH");
  has(init, "**Controller `INIT_PREFLIGHT`:**");
  has(init, "Do NOT re-run git/hg/status/ls/file-exists/skill-presence checks");
  has(init, "INIT_APPLY_BRIEF: <path>");
  has(init, "ignorePlan.appendLines");
  has(init, "do NOT write multi-regex `Promise.all` probe scripts");
  has(init, "Never use `git add -f`/`hg add -f` to mask ignore-rule mistakes");
  has(init, "**ASSESS_ONLY = one batched `execute`:**");
  has(init, "keep total question-harvest skill slice text under ~15 KB");
  has(init, "never read a SKILL.md end-to-end");
  has(init, "**APPLY_ANSWERS = reuse, copy, batch:**");
  has(init, "do not repeat workspace/VCS discovery (use prompt answers)");
  has(init, "never emit/paste the 12.9 KB `config-template.yaml` through the model");
  has(init, "**No full re-reads after writing:**");
  has(init, "verify files/staging with one batched targeted `ls`");
  has(init, "**Compact output:**");
  assert.ok(Buffer.byteLength(init, "utf8") < 23500, "init prompt should stay compact (<23.5 KB)");
});

test("init and researcher read only targeted sections and skip stale artifacts", () => {
  has(init, "Read skill files surgically — never dump whole skills");
  has(init, "grep -n 'Step 1.3' .opencode/skills/aif-plan/SKILL.md | head -5");
  has(init, "do NOT read the whole 50k+ char skill");
  has(init, "never run bare `hg status` or `git status`");
  has(init, "targeted `hg status <paths>` / `git status --short -- <paths>`");
  has(init, "inspect `config.yaml` via focused `grep` keys");
  has(researcher, "Do not read existing `.ai-factory/RESEARCH.md` or `.ai-factory/PLAN.md`");
  has(researcher, "produce fresh research and overwrite `.ai-factory/RESEARCH.md`");
  has(researcher, "Read `config.yaml` via focused `grep` keys");
  has(researcher, "max-time 15");
  has(researcher, "cap at 3 searches and 1 doc fetch total");
  has(researcher, "if a fetch fails/stalls, do not retry it");
  has(researcher, "under ~900 words / ~1,200 output tokens");
});


test("pipeline: final timing table is canonical, injected, mandatory, and includes skipped rows", () => {
  has(pipeline, ".opencode/pipeline/pipeline-timing-summary.md");
  has(pipeline, "FINAL_TIMING_TABLE_REQUIRED");
  has(pipeline, "MANDATORY — NEVER OMIT");
  has(pipeline, "MUST include the complete timing table verbatim");
  has(pipeline, "omitting the table");
  has(pipeline, "researcher (skipped)");
  has(pipeline, "**Total stage time:**");
  assert.ok(!pipeline.includes('const timingsPath = ".opencode/pipeline/pipeline-timings.json"'), "old model-computed timing script removed");
  const ctl = readConfigFile("plugins/pipeline-controller.js");
  has(ctl, ".opencode/pipeline/pipeline-timing-summary.md");
  has(ctl, "FINAL_TIMING_TABLE_REQUIRED");
  has(ctl, "buildTimingSummaryMarkdown");
  has(ctl, "| researcher (skipped) | — |");
  has(ctl, "postSyntheticFinalTimingNotice");
  has(ctl, "appendFinalTimingToResult");
  has(ctl, "timingRelated");
  has(ctl, "commitRelated");
});

test("pipeline: live running/completion subagent links and research clarification gate are controller-enforced", () => {
  const ctl = readConfigFile("plugins/pipeline-controller.js");
  has(ctl, "postSyntheticRunningNotice");
  has(ctl, "postSyntheticSubagentNotice");
  has(ctl, 'agent: info.stage + " event"');
  has(ctl, 'state: "running"');
  has(ctl, 'state: "completed"');
  has(ctl, "click to watch subagent session");
  has(ctl, "Stage Summary (");
  has(ctl, "RESEARCH_CLARIFICATION_REQUIRED");
  has(ctl, "RESEARCH_CLARIFICATION_INVALID");
  has(ctl, "RESEARCH_CLARIFICATION_ANSWER");
  has(ctl, "researchClarificationPending");
  has(ctl, "validateResearchClarificationQuestion");
  has(pipeline, "RESEARCH_CLARIFICATION_REQUIRED");
  has(pipeline, "RESEARCH_CLARIFICATION_INVALID");
  has(pipeline, "RESEARCH_CLARIFICATION_ANSWER");
});

test("controller rejects incomplete init question forms instead of silently mutating them", () => {
  const ctl = readConfigFile("plugins/pipeline-controller.js");
  assert.ok(!ctl.includes("event.input = { ...(event.input || {}), questions: canonicalQuestions }"), "question forms must not be silently replaced");
  has(ctl, "INIT_SETUP_QUESTION_REQUIRED");
  has(ctl, "INIT_ARCHITECTURE_QUESTION_REQUIRED");
  has(ctl, "INIT_PREFERENCES_REQUIRED");
  has(ctl, "INIT_BRANCH_QUESTION_REQUIRED");
  has(ctl, "INIT_CONTRADICTION_QUESTION_REQUIRED");
  has(ctl, "missingSetupQuestionParts");
  has(ctl, "missingArchitectureQuestionParts");
  has(ctl, "missingPreferenceQuestionParts");
  has(ctl, "missingBranchQuestionParts");
  has(ctl, "missingContradictionQuestionParts");
  has(pipeline, "Never mutate/replace a compressed or incomplete question form");
  has(pipeline, "INIT_SETUP_QUESTION_REQUIRED");
  has(pipeline, "INIT_PREFERENCES_REQUIRED");
});

test("controller permission hook enforces commit/push rules for every stage agent", () => {
  const ctl = readConfigFile("plugins/pipeline-controller.js");
  has(ctl, "STAGE_AGENTS.has(event.agent)");
  has(ctl, "childToParent");
  has(ctl, "STAGE_VCS_WRITE_FORBIDDEN");
  has(ctl, "PUSH_FORBIDDEN");
  has(ctl, "COMMIT_APPROVAL_REQUIRED");
  has(ctl, "const stageWrites = new Set(");
  has(ctl, "const pipelineWrites = new Set(");
  has(ctl, "function vcsCalls(command)");
  has(ctl, "function vcsCalls(command)");
});

test("existing initialized project init fast path and redundant APPLY guard", () => {
  const ctl = readConfigFile("plugins/pipeline-controller.js");
  const eng = readConfigFile("lib/init-engine.js");
  has(ctl, 'if (/ASSESS_ONLY/i.test(prompt)) return "assess"');
  has(ctl, "INIT_APPLY_NOT_REQUIRED");
  has(eng, "export function isInitializedReady(preflight = {})");
  has(eng, "initializedReady");
  has(eng, "skipped stable context/skill re-reads and prepared new-task questions only");
  has(pipeline, "Existing initialized project fast path");
  has(pipeline, "INIT_APPLY_NOT_REQUIRED");
  has(init, "already-initialized stable project");
});
