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

test("pipeline: Stage Summary is mandatory, verbatim, exact once per stage run, and background-safe", () => {
  has(pipeline, "## Core Protocol");
  has(pipeline, "Stage Summary (required)");
  has(pipeline, "immediately after a real `STAGE:` result from `pipeline_stage`");
  has(pipeline, "copy that summary VERBATIM through its `**Work Log**` section");
  has(pipeline, "Never send a message with only a tool call / empty text after a stage result");
  has(pipeline, "Exactly once per stage run");
  has(pipeline, "Each distinct new stage run");
  has(pipeline, "background-result");
  has(pipeline, "ORCHESTRATOR DIRECTIVE");
  has(pipeline, "A plugin also auto-injects this rule; follow it.");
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
  has(pipeline, "never re-emit reviewer Stage Summary");
});

test("pipeline: research artifact, hash metadata, and tooling contracts are present", () => {
  has(pipeline, "researchReport()");
  has(pipeline, "researchContext()");
  has(pipeline, "shasum -a 256");
  has(pipeline, "timeout: 3600000");
  has(pipeline, "Never call `agent()` directly, paste the legacy stage-runner JS, or call the direct `subagent` tool");
  has(pipeline, "Write canonical research artifact ONCE");
  has(pipeline, "never run shell or compute hashes yourself");
  has(pipeline, "Code Mode agent() runtime is not loaded");
  has(pipeline, "no dynamic `import()`, `require()`, or `process`");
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
test("syntax guards exist in all stage prompts and pipeline helper rule", () => {
  has(pipeline, "Deterministic stage tool + helpers");
  has(pipeline, "never paste or redefine the legacy stage-runner JS");
  has(pipeline, "await tools.pipeline_stage({ stage:");
  has(pipeline, "initContext()");
  has(pipeline, "never paste or redefine");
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
  has(pipeline, "Include `await initContext(await read(\"init\"))` (Effective Context Summary only)");
  has(pipeline, "Effective Context Summary only (never VCS & Branch Assessment/init Stage Summary/Work Log)");
});


test("pipeline: wrapper housekeeping failures cannot discard a completed stage result", () => {
  has(pipeline, "REPORT_PATH_ABS_FAILED");
  has(pipeline, "TIMINGS_READ_FAILED");
  has(pipeline, "RESEARCH_ARTIFACT_CHECK_FAILED");
  has(pipeline, "never discard the subagent's result");
  has(pipeline, "try {\n    if (!resetTimings && (await Bun.file(timingsPath).exists())) {");
});

test("pipeline declares always-run non-negotiable protocol and timeout guidance", () => {
  has(pipeline, "Non-negotiable protocol");
  has(pipeline, "ALWAYS run this pipeline in order for EVERY user task");
  has(pipeline, "PIPELINE_PROTOCOL_VIOLATION");
  has(pipeline, "Call the execute tool with timeout: 3600000");
});

test("pipeline summary guard is a hard gate and init final message must be the full report", () => {
  has(pipeline, "hard-blocks pipeline tool calls until a visible assistant text part contains the exact summary");
  has(pipeline, "await tools.pipeline_stage({ stage: \"<stage>\"");
  has(pipeline, "controller enforces init first");
  has(init, "Final message rule (mandatory)");
  has(init, "Never end with a short completion note such as \"Task complete\" or \"Staging verified\"");
  has(init, "repeat the complete report in your final message");
  has(init, "The pipeline reads only your final (last) assistant message");
});

test("implementer: full project read/write freedom, transient-permission fallback, VCS safety", () => {
  assert.match(implementer, /action: read\n\s+resource: "\*"\n\s+effect: allow/);
  assert.match(implementer, /action: edit\n\s+resource: "\*"\n\s+effect: allow/);
  assert.match(implementer, /action: shell\n\s+resource: "\*"\n\s+effect: allow/);
  has(implementer, "full read/write/build/test freedom inside the project directory");
  has(implementer, "Permission.DeclinedError");
  has(implementer, "Temporary debug/repro files are allowed");
  has(implementer, "Never run any git/hg command");
  assert.ok(!implementer.includes("One file mutation at a time"));
  assert.ok(!implementer.includes("Never copy large code blocks into `/tmp`"));
  assert.match(implementer, /action: shell\n\s+resource: "git \*"\n\s+effect: deny/);
  assert.match(implementer, /action: shell\n\s+resource: "hg \*"\n\s+effect: deny/);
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
