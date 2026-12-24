import test from "node:test";
import assert from "node:assert/strict";
import { runStage, cleanup } from "./helpers.mjs";

const SUMMARY = `STAGE SUMMARY:
- Status: READY
- Options: 2 — add flag; reuse existing helper
- Recommendation: Option A
- Open Questions: 1 — should output be uppercase?
- Test Vectors: Skipped (tests=no)
- Web Sources: 1 — example.com
- Workspace Notes: None
- Blockers: None

WORK LOG:
- Read AGENTS.md
- Searched web x1`;

test("stage runner returns STAGE header, directive, clickable link, summary and Work Log", async () => {
  const r = await runStage({ stage: "init", agentText: SUMMARY, files: { ".ai-factory/RESEARCH.md": "# Research\n" } });
  try {
    assert.match(r.out, /^STAGE: init \| elapsedSeconds=\d+ \| duration=/);
    assert.match(r.out, /ORCHESTRATOR DIRECTIVE: In your next assistant message, you MUST write the Stage Summary/);
    assert.match(r.out, /### \[init\] Stage Summary/);
    assert.match(r.out, /\*\*Full report:\*\* \[\.opencode\/pipeline\/pipeline-init\.md\]\(\/.*\/\.opencode\/pipeline\/pipeline-init\.md\)/);
    assert.match(r.out, /\*\*Work Log\*\*/);
    assert.match(r.out, /- Read AGENTS\.md/);
    assert.ok(r.artifact && r.artifact.includes("STAGE SUMMARY:"));
  } finally { await cleanup(r.workdir); }
});

test("stage runner uses planner PLAN.md artifact and strips trailing PLAN_READY from Work Log", async () => {
  const plan = `# Plan: x\n\n## STAGE SUMMARY\n- Status: PLAN_READY: PROCEED_TO_IMPLEMENT\n- Files: a.cpp\n\nWORK LOG:\n- wrote plan\n\nPLAN_READY: PROCEED_TO_IMPLEMENT\n`;
  const r = await runStage({ stage: "planner", agentText: "short final", files: { ".ai-factory/PLAN.md": plan } });
  try {
    assert.match(r.out, /- Status: PLAN_READY: PROCEED_TO_IMPLEMENT/);
    assert.match(r.out, /- wrote plan/);
    assert.doesNotMatch(r.out, /PLAN_READY: PROCEED_TO_IMPLEMENT[\s\S]*PLAN_READY: PROCEED_TO_IMPLEMENT/);
    assert.equal((r.out.match(/PLAN_READY: PROCEED_TO_IMPLEMENT/g) || []).length, 1);
    assert.ok(r.logs.some(l => l.includes("PLANNER_PLAN_FALLBACK")));
  } finally { await cleanup(r.workdir); }
});

test("researcher artifact is a wrapper linking canonical .ai-factory/RESEARCH.md", async () => {
  const canonical = `# Research\n\nUpdated: 2026-12-23 14:13\nStatus: active\n\n## Active Summary (input for /aif-plan)\n<!-- aif:active-summary:start -->\nTopic: x\n<!-- aif:active-summary:end -->\n`;
  const final = `Research artifact: .ai-factory/RESEARCH.md\n\nSTAGE SUMMARY:\n- Status: RESEARCH_READY\n- Options: 2 — A; B\n- Recommendation: A\n- Open Questions: None\n- Test Vectors: Skipped (tests=no)\n- Web Sources: 1 — example.com\n- Workspace Notes: None\n- Blockers: None\n\nWORK LOG:\n- wrote research`;
  const r = await runStage({ stage: "researcher", agentText: final, files: { ".ai-factory/RESEARCH.md": canonical } });
  try {
    assert.match(r.artifact, /^\*\*Full research report:\*\* \[\.ai-factory\/RESEARCH\.md\]\(\/.*\/\.ai-factory\/RESEARCH\.md\)/);
    assert.match(r.out, /### \[researcher\] Stage Summary/);
    assert.match(r.out, /- Status: RESEARCH_READY/);
    assert.match(r.out, /\*\*Work Log\*\*/);
    assert.match(r.out, /- wrote research/);
    assert.doesNotMatch(r.out, /## Active Summary/);
  } finally { await cleanup(r.workdir); }
});

test("researcher missing ARTIFACT reports missing link rather than fabricating", async () => {
  const final = `STAGE SUMMARY:\n- Status: RESEARCH_READY\n- Options: 1 — A\n- Recommendation: A\n- Open Questions: None\n- Test Vectors: Skipped (tests=no)\n- Web Sources: Unavailable (offline)\n- Workspace Notes: None\n- Blockers: None\n\nWORK LOG:\n- done`;
  const r = await runStage({ stage: "researcher", agentText: final });
  try {
    assert.match(r.artifact, /^\*\*Full research report:\*\* missing/);
    assert.ok(r.logs.some(l => l.includes("RESEARCH_ARTIFACT_MISSING")));
    assert.match(r.out, /### \[researcher\] Stage Summary/);
  } finally { await cleanup(r.workdir); }
});

test("stage runner parses bulleted/bold STAGE SUMMARY and WORK LOG labels", async () => {
  const final = "STAGE SUMMARY ...\n\n- **STAGE SUMMARY:**\n  - Status: RESEARCH_READY\n  - Options: 1 — A\n\n- **WORK LOG:**\n  - ran checks";
  const r = await runStage({ stage: "researcher", agentText: final });
  assert.match(r.out, /- Status: RESEARCH_READY/);
  assert.match(r.out, /- ran checks/);
  assert.doesNotMatch(r.out, /STAGE SUMMARY missing from stage result/);
  assert.doesNotMatch(r.out, /WORK LOG missing from stage result/);
});

test("missing STAGE SUMMARY uses clean fallback and still includes Work Log", async () => {
  const r = await runStage({ stage: "init", agentText: "Some prose only.\n\nWORK LOG:\n- step one\n- step two" });
  try {
    assert.match(r.out, /\(STAGE SUMMARY missing from stage result; see full report\)/);
    assert.match(r.out, /- step one/);
    assert.match(r.out, /- step two/);
    assert.ok(r.logs.some(l => l.includes("STAGE_SUMMARY_MISSING")));
  } finally { await cleanup(r.workdir); }
});

test("stage runner output works for every stage name and keeps absolute report link", async () => {
  for (const stage of ["init", "researcher", "planner", "implementer", "reviewer"]) {
    const files = stage === "researcher" ? { ".ai-factory/RESEARCH.md": "# Research\n" } : {};
    const r = await runStage({ stage, agentText: SUMMARY, files });
    try {
      assert.match(r.out, new RegExp("^STAGE: " + stage + " \\\\| elapsedSeconds="));
      assert.ok(r.out.includes("### [" + stage + "] Stage Summary"));
      assert.ok(r.out.includes("**Work Log**"));
      assert.ok(r.out.includes("/.opencode/pipeline/pipeline-" + stage + ".md"));
    } finally { await cleanup(r.workdir); }
  }
});

test("wrapper survives pwd denial and still writes artifact with relative link", async () => {
  const r = await runStage({ stage: "init", agentText: SUMMARY, fail: { pwd: true } });
  try {
    assert.match(r.out, /^STAGE: init \| elapsedSeconds=\d+ \| duration=/);
    assert.match(r.out, /### \[init\] Stage Summary/);
    assert.match(r.out, /\*\*Full report:\*\* \[\.opencode\/pipeline\/pipeline-init\.md\]\(\.opencode\/pipeline\/pipeline-init\.md\)/);
    assert.match(r.out, /- Read AGENTS\.md/);
    assert.ok(r.logs.some(l => l.includes("REPORT_PATH_ABS_FAILED")));
    assert.ok(r.artifact && r.artifact.includes("STAGE SUMMARY:"));
  } finally { await cleanup(r.workdir); }
});

test("artifact write denial still returns STAGE result and summary", async () => {
  const r = await runStage({ stage: "implementer", agentText: SUMMARY, fail: { artifactWrite: true } });
  try {
    assert.match(r.out, /^STAGE: implementer \| elapsedSeconds=/);
    assert.match(r.out, /### \[implementer\] Stage Summary/);
    assert.match(r.out, /- Read AGENTS\.md/);
    assert.ok(r.logs.some(l => l.includes("ARTIFACT_WRITE_FAILED")));
    assert.equal(r.artifact, null);
  } finally { await cleanup(r.workdir); }
});

test("timings read denial does not throw away the completed stage result", async () => {
  const r = await runStage({ stage: "implementer", agentText: SUMMARY, fail: { timingsRead: true } });
  try {
    assert.match(r.out, /^STAGE: implementer \| elapsedSeconds=/);
    assert.match(r.out, /### \[implementer\] Stage Summary/);
    assert.match(r.out, /- Read AGENTS\.md/);
    assert.ok(r.logs.some(l => l.includes("TIMINGS_READ_FAILED")));
    assert.ok(r.artifact && r.artifact.includes("STAGE SUMMARY:"));
  } finally { await cleanup(r.workdir); }
});

test("research artifact check denial is handled without throwing", async () => {
  const final = `STAGE SUMMARY:
- Status: RESEARCH_READY
- Options: 1 — A
- Recommendation: A
- Open Questions: None
- Test Vectors: Skipped (tests=no)
- Web Sources: Unavailable (offline)
- Workspace Notes: None
- Blockers: None

WORK LOG:
- done`;
  const r = await runStage({ stage: "researcher", agentText: final, fail: { researchCheck: true } });
  try {
    assert.match(r.out, /^STAGE: researcher \| elapsedSeconds=/);
    assert.match(r.out, /### \[researcher\] Stage Summary/);
    assert.ok(r.logs.some(l => l.includes("RESEARCH_ARTIFACT_CHECK_FAILED")));
    assert.ok(r.artifact && r.artifact.includes("Full research report:** missing"));
  } finally { await cleanup(r.workdir); }
});
test("initContext strips VCS & Branch Assessment, STAGE SUMMARY and WORK LOG", async () => {
  const { loadInitContextHelper } = await import("./helpers.mjs");
  const fn = loadInitContextHelper();
  const report = "## Effective Context Summary\n- Project: hello_world\n- Stack: C++17\n\n## VCS & Branch Assessment\n- VCS: hg\n- Suggested branch: feature/x\n\n## STAGE SUMMARY\n- Status: READY\n\n## WORK LOG\n- did things\n";
  const out = fn(report);
  assert.match(out, /Project: hello_world/);
  assert.doesNotMatch(out, /VCS & Branch Assessment|VCS: hg|Suggested branch|STAGE SUMMARY|WORK LOG|did things/);
});
