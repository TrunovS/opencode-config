import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import plugin from "../plugins/pipeline-controller.js";

function makeReply(status) {
  return `INIT_STATUS: ${status}

Effective Context Summary
- Project: test

STAGE SUMMARY:
- Status: ${status}
- Files changed: None
- Missing/Incomplete: None

WORK LOG:
- test step`;
}

function makeInitReply(status, { contradictions = "None", missing = "None", extra = "" } = {}) {
  return `INIT_STATUS: ${status}

Effective Context Summary
- Project: test
${extra}

STAGE SUMMARY:
- Status: ${status}
- Mode: ASSESS_ONLY|APPLY_ANSWERS
- Files changed: None
- Missing/Incomplete: ${missing}
- Architecture Questions: Layered Architecture / Structured Modules / Explicit Architecture / Microservices; applicable variant/style/alignment policy
- Contradictions: ${contradictions}
- Questions: Architecture pattern; Tests policy; Logging; Documentation; Commit strategy; Methodology
- Defaults: Tests Yes; Layered Architecture (if recommended by skill)
- Preferences: None
- VCS: none | Branch: n/a | Tree: n/a | Suggested branch: n/a
- Context: test

WORK LOG:
- test step`;
}

const ARCH_OPTION_LABELS = ["Layered Architecture", "Structured Modules", "Explicit Architecture", "Microservices"];

function combinedQuestion() {
  return [{
    header: "Setup, Architecture & Preferences",
    question: "Choose the architecture pattern: Layered Architecture, Structured Modules, Explicit Architecture, or Microservices, plus applicable variant, style, and alignment policy. Tests policy? Logging level? Documentation policy? Commit strategy? Methodology?",
    options: [
      ...ARCH_OPTION_LABELS.map(label => ({ label })),
      { label: "Tests: Yes (Recommended)" },
      { label: "Tests: No" }
    ]
  }];
}

const CONTRADICTION_QUESTION = [{
  header: "Contradiction resolution",
  question: 'Resolve the quoted contradictions: "DESCRIPTION.md says keep flat" vs "ARCHITECTURE.md mandates Structured Modules". Choose how to resolve them.',
  options: [
    { label: "Align implementation to the selected architecture and update DESCRIPTION/RULES (Recommended)" },
    { label: "Simplify/replace architecture to match DESCRIPTION" },
    { label: "Revise architecture choice" }
  ]
}];

let harnessSeq = 0;

async function makeHarness(options = {}) {
  const root = options.root || await fs.mkdtemp(path.join(os.tmpdir(), "oc-controller-test-"));
  const SID = "parent-" + (++harnessSeq);
  const hooks = {};
  const tools = {};
  const calls = { create: [], prompt: [], remove: [], context: [] };
  let childText = "";
  const ctx = {
    location: { directory: root },
    session: {
      get: async ({ sessionID }) => ({ id: sessionID, location: { directory: root } }),
      create: async (opts) => { calls.create.push(opts); return { id: "child-" + calls.create.length, ...opts }; },
      prompt: async ({ sessionID, text }) => {
        calls.prompt.push({ sessionID, text });
        childText = typeof options.reply === "function" ? options.reply(ctx._stage, text) : (options.reply || makeReply("READY"));
      },
      wait: async () => {},
      context: async ({ sessionID }) => {
        calls.context.push(sessionID);
        return { data: [{ id: "m1", type: "assistant", content: [{ type: "text", text: childText }] }] };
      },
      get: async ({ sessionID }) => ({ id: sessionID, location: { directory: root } }),
      remove: async ({ sessionID }) => { calls.remove.push(sessionID); }
    },
    tool: {
      transform: async (cb) => {
        cb({
          add: (def) => { tools[def.name] = def; },
          namespace: () => {},
          update: () => {},
          remove: () => {}
        });
        return { dispose: async () => {} };
      },
      hook: async (name, cb) => { hooks["tool:" + name] = cb; return { dispose: async () => {} }; }
    },
    permission: {
      hook: async (name, cb) => { hooks["permission:" + name] = cb; return { dispose: async () => {} }; }
    }
  };
  const oldCreate = ctx.session.create;
  ctx.session.create = async (opts) => { ctx._stage = opts.agent; return oldCreate(opts); };
  await plugin.setup(ctx);
  return {
    root, hooks, tools, calls,
    tool: tools.pipeline_stage,
    runStage: async (stage, prompt, resetTimings = false) => tools.pipeline_stage.execute({ stage, prompt, resetTimings }, { sessionID: SID, agent: "pipeline" }),
    questionBefore: async (questions) => hooks["tool:execute.before"]({ tool: "question", agent: "pipeline", sessionID: SID, input: { questions } }),
    questionAfter: async (questions, answerText) => hooks["tool:execute.after"]({ tool: "question", status: "completed", agent: "pipeline", sessionID: SID, input: { questions }, result: { content: [{ type: "text", text: answerText }] } }),
    permission: async (cmd) => {
      const e = { sessionID: SID, agent: "pipeline", action: "shell", resources: [cmd], effect: "allow" };
      await hooks["permission:evaluate"](e);
      return e;
    },
    executeBefore: async (code) => hooks["tool:execute.before"]({ tool: "execute", agent: "pipeline", sessionID: SID, input: { code } }),
    executeEvent: async (code, timeout) => {
      const input = { code };
      if (timeout !== undefined) input.timeout = timeout;
      const event = { tool: "execute", agent: "pipeline", sessionID: SID, input };
      await hooks["tool:execute.before"](event);
      return event;
    },
    cleanup: async () => { if (!options.root) await fs.rm(root, { recursive: true, force: true }); }
  };
}

test("pipeline-controller registers pipeline_stage tool with codemode and stage enum", async () => {
  const h = await makeHarness();
  try {
    assert.ok(h.tool, "pipeline_stage tool registered");
    assert.equal(h.tool.options.codemode, true);
    assert.deepEqual(h.tool.input.properties.stage.enum, ["init", "researcher", "planner", "implementer", "reviewer"]);
    assert.deepEqual(h.tool.input.required, ["stage", "prompt"]);
  } finally { await h.cleanup(); }
});

test("pipeline_stage runs init subagent, writes artifact/timings, returns STAGE result", async () => {
  const h = await makeHarness({ reply: makeReply("READY") });
  try {
    const out = await h.runStage("init", "Mode: ASSESS_ONLY", true);
    assert.match(out.content, /^STAGE: init \| elapsedSeconds=\d+ \| duration=/);
    assert.match(out.content, /### \[init\] Stage Summary/);
    assert.match(out.content, /\*\*Work Log\*\*/);
    assert.match(out.content, /\.opencode\/pipeline\/pipeline-init\.md/);
    assert.equal(h.calls.create.length, 1);
    assert.equal(h.calls.create[0].agent, "init");
    assert.equal(h.calls.prompt[0].text, "Mode: ASSESS_ONLY");
    assert.equal(h.calls.remove.length, 1);
    const artifact = await fs.readFile(path.join(h.root, ".opencode/pipeline/pipeline-init.md"), "utf8");
    assert.match(artifact, /INIT_STATUS: READY/);
    const timings = JSON.parse(await fs.readFile(path.join(h.root, ".opencode/pipeline/pipeline-timings.json"), "utf8"));
    assert.equal(timings[0].stage, "init");
  } finally { await h.cleanup(); }
});

test("controller enforces init architecture questions, APPLY_ANSWERS, preferences, research, plan, and implement sequence", async () => {
  let initStatus = "NEEDS_INPUT";
  const h = await makeHarness({ reply: (stage) => stage === "init" ? makeInitReply(initStatus) : makeReply(stage === "planner" ? "PLAN_READY" : stage === "researcher" ? "RESEARCH_READY" : stage === "reviewer" ? "APPROVED" : "COMPLETE") });
  try {
    // init ASSESS_ONLY returns NEEDS_INPUT with Contradictions: None
    await h.runStage("init", "Mode: ASSESS_ONLY", true);
    // later stages blocked until APPLY_ANSWERS + preferences
    await assert.rejects(() => h.runStage("planner", "plan"), /INIT_APPLY_REQUIRED/);
    // APPLY_ANSWERS is blocked before architecture questions are asked
    await assert.rejects(() => h.runStage("init", "Mode: APPLY_ANSWERS. Architecture: Layered"), /INIT_ARCHITECTURE_QUESTION_REQUIRED/);
    // preferences question must include tests policy
    await assert.rejects(() => h.questionBefore([{ header: "Setup", question: "Logging level?", options: [{ label: "info" }] }]), /INIT_PREFERENCES_REQUIRED/);
    // a tests-only question without architecture choices is rejected
    await assert.rejects(() => h.questionBefore([{ header: "Setup & Preferences", question: "Tests policy? Also logging, docs, commit, methodology", options: [{ label: "Tests: Yes" }] }]), /INIT_ARCHITECTURE_QUESTION_REQUIRED/);
    const prefQ = combinedQuestion();
    await h.questionBefore(prefQ);
    await h.questionAfter(prefQ, 'User has answered your questions: "Architecture pattern?"="Layered Architecture"; "Tests policy?"="Tests: Yes".');
    // Contradictions: None must not trigger a contradiction gate; APPLY_ANSWERS returns READY
    initStatus = "READY";
    const apply = await h.runStage("init", "Mode: APPLY_ANSWERS. Answers: Layered Architecture; Tests=Yes", false);
    assert.match(apply.content, /- Status: READY/);
    const applyArtifact = await fs.readFile(path.join(h.root, ".opencode/pipeline/pipeline-init.md"), "utf8");
    assert.match(applyArtifact, /INIT_STATUS: READY/);
    // research question is mandatory and valid options required
    await assert.rejects(() => h.runStage("researcher", "research"), /RESEARCH_QUESTION_REQUIRED/);
    await assert.rejects(() => h.questionBefore([{ header: "Research stage", question: "Run research?", options: [{ label: "Yes" }] }]), /RESEARCH_QUESTION_INVALID/);
    const researchQ = [{ header: "Research stage", question: "Run research or skip?", options: [{ label: "Run research (Recommended)" }, { label: "Skip research" }] }];
    await h.questionBefore(researchQ);
    await h.questionAfter(researchQ, 'User has answered your questions: "Run research or skip?"="Run research (Recommended)".');
    // planner blocked until researcher runs when Run chosen
    await assert.rejects(() => h.runStage("planner", "plan"), /RESEARCH_REQUIRED/);
    await h.runStage("researcher", "research");
    // implementer blocked until PLAN_READY
    await assert.rejects(() => h.runStage("implementer", "impl"), /PLAN_REQUIRED/);
    await h.runStage("planner", "plan");
    await h.runStage("implementer", "impl");
    await h.runStage("reviewer", "review");
  } finally { await h.cleanup(); }
});

test("controller enforces contradiction resolution after APPLY_ANSWERS and rejects READY with unresolved contradictions", async () => {
  let initReply = makeInitReply("NEEDS_INPUT");
  const h = await makeHarness({ reply: (stage) => stage === "init" ? initReply : makeReply("COMPLETE") });
  try {
    await h.runStage("init", "Mode: ASSESS_ONLY", true);
    const prefQ = combinedQuestion();
    await h.questionBefore(prefQ);
    await h.questionAfter(prefQ, 'User has answered your questions: "Architecture pattern?"="Structured Modules"; "Tests policy?"="Tests: Yes".');
    // APPLY_ANSWERS reports context contradictions; controller requires user resolution first
    initReply = makeInitReply("NEEDS_INPUT", {
      contradictions: '"DESCRIPTION.md says keep flat" vs "ARCHITECTURE.md mandates Structured Modules Services/Models"'
    });
    const apply1 = await h.runStage("init", "Mode: APPLY_ANSWERS. Architecture: Structured Modules", false);
    assert.match(apply1.content, /Contradictions: "DESCRIPTION\.md says keep flat"/);
    await assert.rejects(() => h.runStage("init", "Mode: APPLY_ANSWERS. Resolve by aligning"), /INIT_CONTRADICTION_QUESTION_REQUIRED/);
    // question without contradiction resolution options is rejected
    await assert.rejects(() => h.questionBefore([{ header: "Setup", question: "Tests policy?", options: [{ label: "Tests: Yes" }] }]), /INIT_CONTRADICTION_QUESTION_REQUIRED/);
    await assert.rejects(() => h.questionBefore([{ header: "Contradiction", question: "There are contradictions", options: [{ label: "OK" }] }]), /INIT_CONTRADICTION_QUESTION_REQUIRED/);
    await h.questionBefore(CONTRADICTION_QUESTION);
    await h.questionAfter(CONTRADICTION_QUESTION, 'User has answered your questions: "Resolve..."="Align implementation to the selected architecture and update DESCRIPTION/RULES (Recommended)".');
    // READY returned while still listing unresolved contradictions is not accepted as READY
    initReply = makeInitReply("READY", {
      contradictions: '"DESCRIPTION.md says keep flat" vs "ARCHITECTURE.md mandates Structured Modules Services/Models"'
    });
    const apply2 = await h.runStage("init", "Mode: APPLY_ANSWERS. Resolution: Align architecture and update DESCRIPTION/RULES", false);
    assert.match(apply2.content, /Contradictions: "DESCRIPTION\.md says keep flat"/);
    await assert.rejects(() => h.runStage("planner", "plan"), /INIT_APPLY_REQUIRED/);
    await assert.rejects(() => h.runStage("init", "Mode: APPLY_ANSWERS. Applied"), /INIT_CONTRADICTION_QUESTION_REQUIRED/);
    // ask resolution again, then a clean APPLY_ANSWERS READY clears the gates
    await h.questionBefore(CONTRADICTION_QUESTION);
    await h.questionAfter(CONTRADICTION_QUESTION, 'User has answered your questions: "Resolve..."="Align implementation to the selected architecture and update DESCRIPTION/RULES (Recommended)".');
    initReply = makeInitReply("READY");
    await h.runStage("init", "Mode: APPLY_ANSWERS. Resolution applied; contradictions resolved", false);
    await assert.rejects(() => h.runStage("planner", "plan"), /RESEARCH_QUESTION_REQUIRED/);
  } finally { await h.cleanup(); }
});

test("controller returns RESEARCH_METADATA from canonical Active Summary for researcher", async () => {
  const h = await makeHarness({ reply: (stage) => stage === "init" ? makeInitReply("READY") : makeReply(stage === "researcher" ? "RESEARCH_READY" : "COMPLETE") });
  try {
    await h.runStage("init", "Mode: ASSESS_ONLY", true);
    const prefQ = combinedQuestion();
    await h.questionBefore(prefQ);
    await h.questionAfter(prefQ, 'User has answered your questions: "Architecture pattern?"="Layered Architecture"; "Tests policy?"="Tests: Yes".');
    const researchQ = [{ header: "Research stage", question: "Run research or skip?", options: [{ label: "Run research (Recommended)" }, { label: "Skip research" }] }];
    await h.questionBefore(researchQ);
    await h.questionAfter(researchQ, 'User has answered your questions: "Run research or skip?"="Run research (Recommended)".');
    await fs.mkdir(path.join(h.root, ".ai-factory"), { recursive: true });
    const research = "# Research\n\nUpdated: 2026-12-24 10:00\nStatus: active\n\n## Active Summary (input for /aif-plan)\n<!-- aif:active-summary:start -->\nTopic: Test topic  \nGoal: Test goal\n<!-- aif:active-summary:end -->\n\n## Sessions\n";
    await fs.writeFile(path.join(h.root, ".ai-factory/RESEARCH.md"), research, "utf8");
    const out = await h.runStage("researcher", "research");
    const expected = "\nTopic: Test topic\nGoal: Test goal\n";
    const sha = crypto.createHash("sha256").update(expected, "utf8").digest("hex");
    assert.match(out.content, new RegExp("^RESEARCH_METADATA: Updated=2026-12-24 10:00 \\| SHA256=" + sha + "\\nSTAGE: researcher \\|"));
    const artifact = await fs.readFile(path.join(h.root, ".opencode/pipeline/pipeline-researcher.md"), "utf8");
    assert.match(artifact, /\*\*Full research report:\*\* \[\.ai-factory\/RESEARCH\.md\]\(/);
    const timings = JSON.parse(await fs.readFile(path.join(h.root, ".opencode/pipeline/pipeline-timings.json"), "utf8"));
    assert.equal(timings[timings.length - 1].stage, "researcher");
  } finally { await h.cleanup(); }
});

test("controller rejects empty prompts and duplicate researcher/planner calls", async () => {
  const reply = (stage) => stage === "init" ? makeInitReply("READY") : makeReply(stage === "planner" ? "PLAN_READY" : stage === "researcher" ? "RESEARCH_READY" : "COMPLETE");
  const h = await makeHarness({ reply });
  try {
    await assert.rejects(() => h.tool.execute({ stage: "init", prompt: "   ", resetTimings: true }, { sessionID: "parent-empty", agent: "pipeline" }), /STAGE_PROMPT_REQUIRED/);
    await h.runStage("init", "Mode: ASSESS_ONLY", true);
    const prefQ = combinedQuestion();
    await h.questionBefore(prefQ);
    await h.questionAfter(prefQ, 'User has answered your questions: "Architecture pattern?"="Layered Architecture"; "Tests policy?"="Tests: Yes".');
    const researchQ = [{ header: "Research stage", question: "Run research or skip?", options: [{ label: "Run research" }, { label: "Skip research" }] }];
    await h.questionBefore(researchQ);
    await h.questionAfter(researchQ, 'User has answered your questions: "Run research or skip?"="Run research".');
    await h.runStage("researcher", "research");
    await assert.rejects(() => h.runStage("researcher", "research again"), /RESEARCH_ALREADY_COMPLETE/);
    await h.runStage("planner", "plan");
    await assert.rejects(() => h.runStage("planner", ""), /STAGE_PROMPT_REQUIRED/);
    await assert.rejects(() => h.runStage("planner", "plan again"), /PLAN_ALREADY_READY/);
    await h.runStage("implementer", "impl fix");
  } finally { await h.cleanup(); }
});

test("controller skips researcher when user chose Skip research and allows planner", async () => {
  const h = await makeHarness({ reply: (stage) => stage === "init" ? makeInitReply("READY") : makeReply("COMPLETE") });
  try {
    await h.runStage("init", "Mode: ASSESS_ONLY", true);
    const prefQ = combinedQuestion();
    await h.questionBefore(prefQ);
    await h.questionAfter(prefQ, 'User has answered your questions: "Architecture pattern?"="Structured Modules"; "Tests policy?"="Tests: Yes".');
    const researchQ = [{ header: "Research stage", question: "Run research or skip?", options: [{ label: "Run research" }, { label: "Skip research (Recommended)" }] }];
    await h.questionBefore(researchQ);
    await h.questionAfter(researchQ, 'User has answered your questions: "Run research or skip?"="Skip research (Recommended)".');
    await assert.rejects(() => h.runStage("researcher", "research"), /RESEARCH_SKIPPED/);
    await h.runStage("planner", "plan");
  } finally { await h.cleanup(); }
});

test("controller enforces commit approval gate and always denies push", async () => {
  const h = await makeHarness();
  try {
    const denied = await h.permission("git commit -m test");
    assert.equal(denied.effect, "deny");
    assert.match(denied.message, /COMMIT_APPROVAL_REQUIRED/);
    const push = await h.permission("git push origin main");
    assert.equal(push.effect, "deny");
    assert.match(push.message, /PUSH_FORBIDDEN/);
    const gateQ = [{ header: "Commit Gate", question: "Approve commit of [a.txt]?", options: [{ label: "Approve commit" }, { label: "Cancel" }] }];
    await h.questionBefore(gateQ);
    await h.questionAfter(gateQ, 'User has answered your questions: "Approve commit of [a.txt]?"="Approve commit".');
    const allowed = await h.permission("git commit -m test");
    assert.equal(allowed.effect, "allow");
    const hgDenied = await h.permission("hg commit -m test");
    assert.equal(hgDenied.effect, "allow");
  } finally { await h.cleanup(); }
});

test("controller rejects pasted legacy stage-runner execute scripts", async () => {
  const h = await makeHarness();
  try {
    await assert.rejects(() => h.executeBefore("const stage = \"init\";\nconst prompt = \"x\";\nconst result = await agent(prompt, { agent: stage });"), /USE_PIPELINE_STAGE_TOOL/);
    await assert.doesNotReject(() => h.executeBefore("const r = await tools.pipeline_stage({ stage: \"init\", prompt: \"x\", resetTimings: true }); return r.content;"));
  } finally { await h.cleanup(); }
});

test("controller blocks direct write/edit and non-VCS shell bypass attempts with actionable protocol feedback", async () => {
  const h = await makeHarness();
  try {
    for (const code of [
      'const base = "/tmp/x/"; await Bun.write(base + "CMakeLists.txt", "x");',
      'await tools.write({ path: "/tmp/x/a.cpp", content: "x" });',
      'await tools.edit({ path: "/tmp/x/a.cpp", oldString: "a", newString: "b" });'
    ]) {
      await assert.rejects(() => h.executeBefore(code), (err) => {
        assert.match(err.message, /PIPELINE_PROTOCOL_VIOLATION/);
        assert.match(err.message, /tools\.pipeline_stage/);
        assert.match(err.message, /init/);
        return true;
      });
    }
    await assert.rejects(() => h.executeBefore('const r = await tools.shell({ command: "ls -la /tmp/x" });'), /PIPELINE_PROTOCOL_VIOLATION/);
    await assert.rejects(() => h.executeBefore('const r = await tools.shell({ command: "cmake --build build" });'), /PIPELINE_PROTOCOL_VIOLATION/);
    // branch-preparation and utility shell commands remain permitted even before stages complete
    await assert.doesNotReject(() => h.executeBefore('const r = await tools.shell({ command: "git checkout -b feature/x" });'));
    await assert.doesNotReject(() => h.executeBefore('const r = await tools.shell({ command: "hg branch feature/x" });'));
    await assert.doesNotReject(() => h.executeBefore('const r = await tools.shell({ command: "pwd" });'));
    // bare status/read scripts are blocked until the next required stage runs
    await assert.rejects(() => h.executeBefore('const r = await tools.shell({ command: "git status --short" });'), /NEXT_STAGE_REQUIRED/);
  } finally { await h.cleanup(); }
});

test("controller enforces reviewer changes -> implementer fix -> reviewer re-review -> commit approval", async () => {
  let reviewerCalls = 0;
  const h = await makeHarness({ reply: (stage) => {
    if (stage === "init") return makeInitReply("READY");
    if (stage === "planner") return makeReply("PLAN_READY");
    if (stage === "reviewer") { reviewerCalls++; return makeReply(reviewerCalls === 1 ? "CHANGES_REQUIRED" : "APPROVED"); }
    return makeReply("COMPLETE");
  } });
  try {
    await h.runStage("init", "Mode: ASSESS_ONLY", true);
    const prefQ = combinedQuestion();
    await h.questionBefore(prefQ); await h.questionAfter(prefQ, 'User has answered your questions: "Architecture pattern?"="Explicit Architecture"; "Tests policy?"="Tests: No".');
    const researchQ = [{ header: "Research stage", question: "Run research or skip?", options: [{ label: "Run research" }, { label: "Skip research" }] }];
    await h.questionBefore(researchQ); await h.questionAfter(researchQ, 'User has answered your questions: "Run research or skip?"="Skip research".');
    await h.runStage("planner", "plan");
    await h.runStage("implementer", "impl");
    await h.runStage("reviewer", "review 1");
    // after CHANGES_REQUIRED, commit-like non-stage execute is blocked until fix + re-review
    await assert.rejects(() => h.executeBefore('const r = await tools.shell({ command: "git status --short" });'), /NEXT_STAGE_REQUIRED/);
    await assert.rejects(() => h.runStage("reviewer", "review too early"), /IMPLEMENT_FIX_REQUIRED/);
    await assert.rejects(() => h.runStage("implementer", ""), /STAGE_PROMPT_REQUIRED/);
    await h.runStage("implementer", "fix reviewer issues");
    await h.runStage("reviewer", "review 2");
    assert.equal(reviewerCalls, 2);
    // reviewer approved -> commit gate execute allowed (non-stage status check)
    await assert.doesNotReject(() => h.executeBefore('const r = await tools.shell({ command: "git status --short" });'));
  } finally { await h.cleanup(); }
});

test("pipeline controller parses bulleted/bold SUMMARY and WORK LOG labels", async () => {
  const text = "INIT_STATUS: READY\n\n- **STAGE SUMMARY:**\n  - Status: READY\n  - Missing/Incomplete: None\n\n- **WORK LOG:**\n  - did the work";
  const h = await makeHarness({ reply: text });
  try {
    const run = await h.runStage("init", "Mode: ASSESS_ONLY", true);
    assert.match(run.content, /- Status: READY/);
    assert.match(run.content, /- did the work/);
    assert.doesNotMatch(run.content, /STAGE SUMMARY missing from stage result/);
    assert.doesNotMatch(run.content, /WORK LOG missing from stage result/);
  } finally { await h.cleanup(); }
});

test("controller allows reviewer re-review after implementer fixes approved-review recommendations", async () => {
  let reviewerCalls = 0;
  const h = await makeHarness({ reply: (stage) => {
    if (stage === "init") return makeInitReply("READY");
    if (stage === "planner") return makeReply("PLAN_READY");
    if (stage === "reviewer") { reviewerCalls++; return makeReply("APPROVED"); }
    return makeReply("COMPLETE");
  } });
  try {
    await h.runStage("init", "Mode: ASSESS_ONLY", true);
    const prefQ = combinedQuestion();
    await h.questionBefore(prefQ); await h.questionAfter(prefQ, 'User has answered your questions: "Architecture pattern?"="Layered Architecture"; "Tests policy?"="Tests: No".');
    const researchQ = [{ header: "Research stage", question: "Run research or skip?", options: [{ label: "Run research" }, { label: "Skip research" }] }];
    await h.questionBefore(researchQ); await h.questionAfter(researchQ, 'User has answered your questions: "Run research or skip?"="Skip research".');
    await h.runStage("planner", "plan");
    await h.runStage("implementer", "impl");
    await h.runStage("reviewer", "review 1");
    assert.equal(reviewerCalls, 1);
    // Direct duplicate reviewer call without an implementer fix stays blocked.
    await assert.rejects(() => h.runStage("reviewer", "review duplicate"), /REVIEW_ALREADY_APPROVED/);
    // User chose to send an approved reviewer recommendation to the implementer; approval is stale until re-review.
    await h.runStage("implementer", "apply approved-review recommendation");
    await assert.rejects(() => h.executeBefore('const r = await tools.shell({ command: "git status --short" });'), /NEXT_STAGE_REQUIRED/);
    await h.runStage("reviewer", "review 2");
    assert.equal(reviewerCalls, 2);
    await assert.doesNotReject(() => h.executeBefore('const r = await tools.shell({ command: "git status --short" });'));
  } finally { await h.cleanup(); }
});

test("controller forces execute timeout for tools.pipeline_stage calls to avoid backgrounding", async () => {
  const h = await makeHarness();
  try {
    const ev1 = await h.executeEvent('const r = await tools.pipeline_stage({ stage: "init", prompt: "x", resetTimings: true }); return r.content;', 1000);
    assert.equal(ev1.input.timeout, 3600000);
    const ev2 = await h.executeEvent('const r = await tools.pipeline_stage({ stage: "init", prompt: "x", resetTimings: true }); return r.content;', 7200000);
    assert.equal(ev2.input.timeout, 7200000);
    const ev3 = await h.executeEvent('const r = await tools.pipeline_stage({ stage: "init", prompt: "x", resetTimings: true }); return r.content;');
    assert.equal(ev3.input.timeout, 3600000);
  } finally { await h.cleanup(); }
});
