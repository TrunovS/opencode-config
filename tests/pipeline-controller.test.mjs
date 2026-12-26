import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { execFileSync } from "node:child_process";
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
    question: "aif setup: UI language? Artifact language? Generated files handling? aif-architecture: choose base pattern Layered Architecture, Structured Modules, Explicit Architecture, or Microservices, plus structural variant, action style, and alignment policy. Plan preferences: Tests policy (Yes/No)? Logging level? Documentation policy? Commit strategy? Methodology (implementation-first or test-driven)? Branch: create suggested branch or use current branch?",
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
  const harnessId = ++harnessSeq;
  const SID = "ses_parent_" + harnessId;
  const hooks = {};
  const tools = {};
  const calls = { create: [], createdIds: [], prompt: [], remove: [], context: [], synthetic: [], order: [] };
  let childText = "";
  const ctx = {
    location: { directory: root },
    session: {
      get: async ({ sessionID }) => ({ id: sessionID, location: { directory: root } }),
      create: async (opts) => {
        calls.create.push(opts);
        calls.order.push("create:" + opts.agent);
        const created = { id: "ses_child_" + harnessId + "_" + calls.create.length, ...opts };
        calls.createdIds.push(created.id);
        return created;
      },
      synthetic: async (payload) => {
        calls.synthetic.push(payload);
        calls.order.push("synthetic:" + (payload && payload.metadata && payload.metadata.state || "unknown"));
        return { ok: true };
      },
      prompt: async ({ sessionID, text }) => {
        calls.prompt.push({ sessionID, text });
        calls.order.push("prompt:" + ctx._stage);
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
    root, hooks, tools, calls, SID,
    tool: tools.pipeline_stage,
    runStage: async (stage, prompt, resetTimings = false) => tools.pipeline_stage.execute({ stage, prompt, resetTimings }, { sessionID: SID, agent: "pipeline" }),
    questionBefore: async (questions) => {
      const event = { tool: "question", agent: "pipeline", sessionID: SID, input: { questions } };
      await hooks["tool:execute.before"](event);
      return event;
    },
    questionAfter: async (questions, answerText) => hooks["tool:execute.after"]({ tool: "question", status: "completed", agent: "pipeline", sessionID: SID, input: { questions }, result: { content: [{ type: "text", text: answerText }] } }),
    permission: async (cmd, overrides = {}) => {
      const e = { sessionID: SID, agent: "pipeline", action: "shell", resources: [cmd], effect: "allow", ...overrides };
      await hooks["permission:evaluate"](e);
      return e;
    },
    executeAfter: async (code, result = { output: "" }, overrides = {}) => {
      const event = { tool: "execute", status: "completed", agent: "pipeline", sessionID: SID, input: { code }, result, ...overrides };
      await hooks["tool:execute.after"](event);
      return event;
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
    assert.ok(h.calls.prompt[0].text.startsWith("DETERMINISTIC INIT FAST PATH (assess)"));
    assert.equal(h.calls.remove.length, 0, "child stage sessions are retained for inspection");
    const artifact = await fs.readFile(path.join(h.root, ".opencode/pipeline/pipeline-init.md"), "utf8");
    assert.match(artifact, /INIT_STATUS: READY/);
    assert.match(out.content, /SUMMARY_FILE: \.opencode\/pipeline\/pipeline-init-summary\.md/);
    assert.match(out.content, /Do NOT copy, re-render, or repeat the summary body in assistant text/);
    assert.match(out.content, /Stage summary: \[pipeline-init-summary\.md\]\([^)]+\) — \d+s/);
    assert.equal(out.metadata && out.metadata.summaryPath, ".opencode/pipeline/pipeline-init-summary.md");
    assert.equal(out.metadata && out.metadata.duration, out.metadata && out.metadata.duration);
    assert.match(String(out.metadata && out.metadata.duration), /^\d+s$/);
    const summaryFile = await fs.readFile(path.join(h.root, ".opencode/pipeline/pipeline-init-summary.md"), "utf8");
    assert.match(summaryFile, /^### \[init\] Stage Summary/);
    assert.match(summaryFile, /\*\*Work Log\*\*/);
    assert.match(summaryFile, /- Status: READY/);
    const timings = JSON.parse(await fs.readFile(path.join(h.root, ".opencode/pipeline/pipeline-timings.json"), "utf8"));
    assert.equal(timings[0].stage, "init");
    assert.ok((await fs.stat(path.join(h.root, ".opencode/pipeline/init-engine.mjs"))).isFile());
    const engineInput = JSON.parse(await fs.readFile(path.join(h.root, ".opencode/pipeline/init-engine-input.json"), "utf8"));
    assert.equal(engineInput.mode, "assess");
    assert.equal(engineInput.projectRoot, h.root);
    await assert.rejects(fs.access(path.join(h.root, ".opencode/pipeline/pipeline-init-apply-brief.md")));
  } finally { await h.cleanup(); }
});

test("controller injects read-only INIT_PREFLIGHT facts into init child prompt", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "oc-preflight-test-"));
  try {
    await fs.writeFile(path.join(root, "README.md"), "# test\n");
    execFileSync("git", ["init", "-q", "-b", "main"], { cwd: root });
    execFileSync("git", ["add", "README.md"], { cwd: root });
    execFileSync("git", ["-c", "user.name=T", "-c", "user.email=t@example.test", "commit", "-q", "-m", "init"], { cwd: root });
    await fs.mkdir(path.join(root, ".ai-factory"), { recursive: true });
    await fs.writeFile(path.join(root, ".ai-factory/config.yaml"), "git:\n  branch_prefix: feature/\n", "utf8");
    await fs.mkdir(path.join(root, ".opencode/skills/aif"), { recursive: true });
    await fs.writeFile(path.join(root, ".opencode/skills/aif/SKILL.md"), "# aif\n", "utf8");
    execFileSync("git", ["add", "-A"], { cwd: root });
    execFileSync("git", ["-c", "user.name=T", "-c", "user.email=t@example.test", "commit", "-q", "-m", "context"], { cwd: root });
    const h = await makeHarness({ root, reply: makeReply("READY") });
    try {
      await h.runStage("init", "Goal: Add a small widget. Mode: ASSESS_ONLY. Follow your stage prompt.", true);
      assert.match(h.calls.prompt[0].text, /^DETERMINISTIC INIT FAST PATH \(assess\)/);
      const engineInput = JSON.parse(await fs.readFile(path.join(root, ".opencode/pipeline/init-engine-input.json"), "utf8"));
      const pf = engineInput.preflight;
      assert.equal(pf.vcs, "git");
      assert.equal(pf.branch, "main");
      assert.equal(pf.tree, "clean");
      assert.equal(pf.skillsInstalled, true);
      assert.equal(pf.skillPaths.aif, path.join(root, ".opencode/skills/aif/SKILL.md"));
      assert.equal(pf.requiredFiles[".ai-factory/config.yaml"], true);
      assert.equal(pf.requiredFiles[".ai-factory/ARCHITECTURE.md"], false);
      assert.deepEqual(pf.missingRequired.includes(".ai-factory/ARCHITECTURE.md"), true);
      assert.match(pf.suggestedBranch, /^feature\/add-a-small-widget/);
      assert.equal(pf.ignorePlan.file, ".gitignore");
      assert.equal(pf.ignorePlan.mustNotUse, ".ai-factory/");
      assert.equal(pf.ignorePlan.exists, false);
      assert.ok(pf.ignorePlan.appendLines.includes(".ai-factory/*"));
      assert.ok(!pf.ignorePlan.appendLines.includes(".ai-factory/"));
      assert.ok(pf.ignorePlan.appendLines.includes("!.ai-factory/rules/**"));
    } finally { await h.cleanup(); }
  } finally { await fs.rm(root, { recursive: true, force: true }); }
});

test("controller uses deterministic fast APPLY input when architecture answer is present", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "oc-fast-apply-test-"));
  try {
    await fs.writeFile(path.join(root, "README.md"), "# test\n");
    execFileSync("git", ["init", "-q", "-b", "main"], { cwd: root });
    const h = await makeHarness({ root, reply: makeReply("READY") });
    try {
      await h.runStage("init", "Mode: APPLY_ANSWERS. base pattern = Layered Architecture (layers); tests = No.", true);
      assert.match(h.calls.prompt[0].text, /^DETERMINISTIC INIT FAST PATH \(apply\)/);
      assert.match(h.calls.prompt[0].text, /node \.opencode\/pipeline\/init-engine\.mjs/);
      const engineInput = JSON.parse(await fs.readFile(path.join(root, ".opencode/pipeline/init-engine-input.json"), "utf8"));
      assert.equal(engineInput.mode, "apply");
      assert.match(engineInput.prompt, /Layered Architecture/);
      assert.ok((await fs.stat(path.join(root, ".opencode/pipeline/init-engine.mjs"))).isFile());
      assert.ok(engineInput.preflight.ignorePlan.appendLines.includes(".ai-factory/*"));
      assert.ok(!engineInput.preflight.ignorePlan.appendLines.includes(".ai-factory/"));
    } finally { await h.cleanup(); }
  } finally { await fs.rm(root, { recursive: true, force: true }); }
});

test("controller injects compact briefs, preflights, and verify script for non-init stages", async () => {
  let initStatus = "NEEDS_INPUT";
  const h = await makeHarness({ reply: (stage) => {
    if (stage === "init") return makeInitReply(initStatus);
    if (stage === "planner") return makeReply("PLAN_READY");
    if (stage === "reviewer") return makeReply("APPROVED");
    if (stage === "researcher") return makeReply("RESEARCH_READY");
    return makeReply("COMPLETE");
  } });
  try {
    await h.runStage("init", "Goal: Build demo. Mode: ASSESS_ONLY", true);
    const prefQ = combinedQuestion();
    await h.questionBefore(prefQ);
    await h.questionAfter(prefQ, 'User has answered your questions: "Architecture pattern?"="Layered Architecture"; "Tests policy?"="Tests: No".');
    initStatus = "READY";
    await h.runStage("init", "Mode: APPLY_ANSWERS. Answers: Layered Architecture; Tests=No", false);
    const researchQ = [{ header: "Research stage", question: "Run research or skip?", options: [{ label: "Run research" }, { label: "Skip research" }] }];
    await h.questionBefore(researchQ);
    await h.questionAfter(researchQ, 'User has answered your questions: "Run research or skip?"="Run research".');
    await h.runStage("researcher", "Goal: Build demo. Follow your stage prompt.");
    await h.runStage("planner", "Goal: Build demo. tests=No, docs=No. Follow your stage prompt.");
    const plan = "## Files to Create/Modify\n- `CMakeLists.txt`\n- `src/main.cpp`\n\n## Verification Commands\n```sh\ncmake -S . -B build && cmake --build build\n./build/demo\n```\n";
    await fs.mkdir(path.join(h.root, ".ai-factory"), { recursive: true });
    await fs.writeFile(path.join(h.root, ".ai-factory/PLAN.md"), plan, "utf8");
    await h.runStage("implementer", "Goal: Build demo. Follow your stage prompt.");
    await h.runStage("reviewer", "Goal: Build demo. Follow your stage prompt.");
    const byStage = {};
    const created = h.calls.create.map((c) => c.agent);
    for (let i = 0; i < created.length; i++) if (created[i] !== "init") byStage[created[i]] = h.calls.prompt[i].text;
    assert.match(byStage.researcher, /RESEARCHER BRIEF \(inline authoritative/);
    assert.match(byStage.planner, /PLANNER_BRIEF: \.opencode\/pipeline\/pipeline-planner-brief\.md/);
    assert.match(byStage.planner, /Required Verification Commands block|Verification Commands sh block/);
    assert.match(byStage.implementer, /IMPLEMENTER_PREFLIGHT:/);
    assert.match(byStage.implementer, /VERIFY_SCRIPT: \.opencode\/pipeline\/pipeline-verify\.mjs/);
    assert.match(byStage.reviewer, /REVIEW_FACTS \(controller-computed/);
    assert.match(byStage.reviewer, /VERIFY_SCRIPT: \.opencode\/pipeline\/pipeline-verify\.mjs/);
    assert.ok((await fs.stat(path.join(h.root, ".opencode/pipeline/pipeline-planner-brief.md"))).isFile());
    assert.ok((await fs.stat(path.join(h.root, ".opencode/pipeline/pipeline-researcher-brief.md"))).isFile());
    assert.ok((await fs.stat(path.join(h.root, ".opencode/pipeline/pipeline-verify.mjs"))).isFile());
  } finally { await h.cleanup(); }
});

test("controller removeLines flags directory-level .ai-factory/ and writes APPLY brief from installed skills", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "oc-apply-brief-test-"));
  try {
    await fs.writeFile(path.join(root, "README.md"), "# test\n");
    await fs.writeFile(path.join(root, ".gitignore"), ".opencode/\n.ai-factory/\n", "utf8");
    execFileSync("git", ["init", "-q", "-b", "main"], { cwd: root });
    const aifDir = path.join(root, ".opencode/skills/aif");
    const archDir = path.join(root, ".opencode/skills/aif-architecture");
    await fs.mkdir(path.join(aifDir, "references"), { recursive: true });
    await fs.mkdir(path.join(archDir, "references"), { recursive: true });
    await fs.writeFile(path.join(aifDir, "SKILL.md"), "# aif\n", "utf8");
    for (const [name, content] of Object.entries({
      "SETUP-CONFIG.md": "SETUP-CONFIG-CONTENT",
      "SETUP-NEW.md": "SETUP-NEW-CONTENT",
      "SETUP-EXISTING.md": "SETUP-EXISTING-CONTENT",
      "SETUP-EMPTY.md": "SETUP-EMPTY-CONTENT",
      "SETUP-AGENTS.md": "SETUP-AGENTS-CONTENT",
      "SETUP-COMPLETION.md": "SETUP-COMPLETION-CONTENT"
    })) await fs.writeFile(path.join(aifDir, "references", name), content, "utf8");
    await fs.writeFile(path.join(archDir, "SKILL.md"), "### Step 7: Generate ARCHITECTURE.md\nSTEP7-CONTENT\n\n## Artifact Ownership\nEND\n", "utf8");
    await fs.writeFile(path.join(archDir, "references/LAYERED.md"), "LAYERED-CONTENT", "utf8");
    await fs.writeFile(path.join(archDir, "references/EXPLICIT-ARCHITECTURE.md"), "EXPLICIT-CONTENT", "utf8");
    const h = await makeHarness({ root, reply: makeReply("READY") });
    try {
      await h.runStage("init", "Mode: APPLY_ANSWERS. Architecture choice pending; do not assume a pattern.", true);
      const promptText = h.calls.prompt[0].text;
      assert.match(promptText, /INIT_APPLY_BRIEF: \.opencode\/pipeline\/pipeline-init-apply-brief\.md/);
      const marker = "INIT_PREFLIGHT (controller-computed read-only; trust these facts and do not re-run these checks):\n";
      const idx = promptText.indexOf(marker);
      const pf = JSON.parse(promptText.slice(idx + marker.length).split("\n\nINIT_APPLY_BRIEF:")[0]);
      assert.ok(pf.ignorePlan.removeLines.includes(".ai-factory/"));
      assert.ok(pf.ignorePlan.appendLines.includes(".ai-factory/*"));
      assert.ok(!pf.ignorePlan.appendLines.includes(".opencode/"));
      const brief = await fs.readFile(path.join(root, ".opencode/pipeline/pipeline-init-apply-brief.md"), "utf8");
      assert.ok(brief.includes("INIT APPLY BRIEF"));
      assert.ok(brief.includes("SETUP-CONFIG-CONTENT"));
      assert.ok(brief.includes("SETUP-NEW-CONTENT"));
      assert.ok(brief.includes("SETUP-AGENTS-CONTENT"));
      assert.ok(brief.includes("STEP7-CONTENT"));
      assert.ok(brief.includes("LAYERED-CONTENT"));
      assert.ok(!brief.includes("EXPLICIT-CONTENT"), "must not pick Explicit Architecture from the word explicitly");
      assert.ok(brief.includes(".ai-factory/*"));
      assert.ok(!brief.includes("SETUP-EXISTING-CONTENT"));
      assert.ok(!brief.includes("END\n"), "brief stops at the architecture artifact-ownership boundary");
      assert.ok(Buffer.byteLength(brief, "utf8") < 50000);
    } finally { await h.cleanup(); }
  } finally { await fs.rm(root, { recursive: true, force: true }); }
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
    // controller rejects compressed/incomplete init question forms instead of silently mutating them
    const badForm = [{ header: "Setup", question: "Logging level?", options: [{ label: "Flat / no structure" }] }];
    await assert.rejects(() => h.questionBefore(badForm), /INIT_ARCHITECTURE_QUESTION_REQUIRED/);
    await assert.rejects(() => h.questionBefore([{ header: "Arch", question: "Architecture pattern: Layered Architecture, Structured Modules, Explicit Architecture, Microservices; applicable variant, style, alignment policy" }]), /INIT_SETUP_QUESTION_REQUIRED/);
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
    // controller rejects an incomplete contradiction resolution form instead of silently mutating it
    await assert.rejects(() => h.questionBefore([{ header: "Contradiction", question: "There are contradictions", options: [{ label: "OK" }] }]), /INIT_CONTRADICTION_QUESTION_REQUIRED/);
    const contradictionEvent = await h.questionBefore(CONTRADICTION_QUESTION);
    const contradictionText = JSON.stringify(contradictionEvent.input.questions);
    assert.ok(contradictionText.includes("Align implementation to the selected architecture and update DESCRIPTION/RULES"));
    assert.ok(contradictionText.includes("Simplify/replace architecture to match DESCRIPTION"));
    assert.ok(contradictionText.includes("Revise architecture choice"));
    await h.questionAfter(contradictionEvent.input.questions, 'User has answered your questions: "Resolve..."="Align implementation to the selected architecture and update DESCRIPTION/RULES (Recommended)".');
    // READY returned while still listing unresolved contradictions is not accepted as READY
    initReply = makeInitReply("READY", {
      contradictions: '"DESCRIPTION.md says keep flat" vs "ARCHITECTURE.md mandates Structured Modules Services/Models"'
    });
    const apply2 = await h.runStage("init", "Mode: APPLY_ANSWERS. Resolution: Align architecture and update DESCRIPTION/RULES", false);
    assert.match(apply2.content, /Contradictions: "DESCRIPTION\.md says keep flat"/);
    await assert.rejects(() => h.runStage("planner", "plan"), /INIT_APPLY_REQUIRED/);
    await assert.rejects(() => h.runStage("init", "Mode: APPLY_ANSWERS. Applied"), /INIT_CONTRADICTION_QUESTION_REQUIRED/);
    // ask resolution again, then a clean APPLY_ANSWERS READY clears the gates
    const contradictionEvent2 = await h.questionBefore(CONTRADICTION_QUESTION);
    await h.questionAfter(contradictionEvent2.input.questions, 'User has answered your questions: "Resolve..."="Align implementation to the selected architecture and update DESCRIPTION/RULES (Recommended)".');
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


test("controller posts synthetic running and completion subagent notices with child links", async () => {
  const h = await makeHarness({ reply: makeReply("READY") });
  try {
    const out = await h.runStage("init", "Mode: ASSESS_ONLY", true);
    const childId = out.metadata.sessionID;
    assert.match(childId, /^ses_child_/);
    const synthetic = h.calls.synthetic;
    assert.equal(synthetic.length, 2, "running + completion notices");
    const running = synthetic[0];
    assert.equal(running.sessionID, h.SID);
    assert.equal(running.resume, false);
    assert.equal(running.delivery, "steer");
    assert.equal(running.metadata.source, "subagent");
    assert.equal(running.metadata.childID, childId);
    assert.equal(running.metadata.agent, "init event");
    assert.equal(running.metadata.stage, "init");
    assert.equal(running.metadata.state, "running");
    assert.match(running.text, /Stage init is running in subagent session ses_child_/);
    assert.equal(running.description, "[init] running — click to watch subagent session");
    const completion = synthetic[1];
    assert.equal(completion.sessionID, h.SID);
    assert.equal(completion.resume, false);
    assert.equal(completion.delivery, "steer");
    assert.equal(completion.metadata.source, "subagent");
    assert.equal(completion.metadata.childID, childId);
    assert.equal(completion.metadata.state, "completed");
    assert.equal(completion.metadata.summaryPath, ".opencode/pipeline/pipeline-init-summary.md");
    assert.equal(completion.metadata.duration, out.metadata.duration);
    assert.equal(typeof completion.metadata.elapsedSeconds, "number");
    assert.match(completion.description, /^\[init\] Stage Summary \(\d+s\): \.opencode\/pipeline\/pipeline-init-summary\.md$/);
    assert.match(completion.text, /Stage Summary \(init, \d+s\) written to \.opencode\/pipeline\/pipeline-init-summary\.md/);
    const seq = h.calls.order;
    const createIdx = seq.indexOf("create:init");
    const runningIdx = seq.indexOf("synthetic:running");
    const promptIdx = seq.indexOf("prompt:init");
    const completedIdx = seq.indexOf("synthetic:completed");
    assert.ok(createIdx >= 0 && runningIdx > createIdx, "running notice posted immediately after session.create");
    assert.ok(promptIdx > runningIdx, "running notice posted before session.prompt");
    assert.ok(completedIdx > promptIdx, "completion notice posted after stage prompt/end");
  } finally { await h.cleanup(); }
});

test("controller writes canonical timing summary artifact and injects final timing table", async () => {
  const h = await makeHarness({ reply: (stage) => {
    if (stage === "init") return makeInitReply("READY");
    if (stage === "planner") return makeReply("PLAN_READY");
    return makeReply("COMPLETE");
  } });
  try {
    await h.runStage("init", "Mode: ASSESS_ONLY", true);
    const timingPath = path.join(h.root, ".opencode/pipeline/pipeline-timing-summary.md");
    let md = await fs.readFile(timingPath, "utf8");
    assert.match(md, /^## Timing Summary/);
    assert.match(md, /\| Stage \| Duration \|/);
    assert.match(md, /\| init \| \d+s \|/);
    assert.match(md, /\*\*Total stage time:\*\* \d+s/);
    const prefQ = combinedQuestion();
    await h.questionBefore(prefQ);
    await h.questionAfter(prefQ, 'User has answered your questions: "Architecture pattern?"="Layered Architecture"; "Tests policy?"="Tests: Yes".');
    const researchQ = [{ header: "Research stage", question: "Run research or skip?", options: [{ label: "Run research" }, { label: "Skip research" }] }];
    await h.questionBefore(researchQ);
    await h.questionAfter(researchQ, 'User has answered your questions: "Run research or skip?"="Skip research".');
    await h.runStage("planner", "plan");
    md = await fs.readFile(timingPath, "utf8");
    assert.match(md, /\| init \| \d+s \|\n\| researcher \(skipped\) \| — \|\n\| planner \| \d+s \|/);
    assert.match(md, /\*\*Total stage time:\*\* \d+s/);
    assert.ok((await fs.stat(path.join(h.root, ".opencode/pipeline/pipeline-timings.json"))).isFile());
    const beforeCount = h.calls.synthetic.length;
    const ev = await h.executeAfter('const md = await Bun.file(".opencode/pipeline/pipeline-timing-summary.md").text(); return "FINAL_TIMING_TABLE_REQUIRED\\n\\n" + md.trim();', { output: "raw timing output" });
    const out = ev.result.output;
    assert.match(out, /^raw timing output/);
    assert.match(out, /FINAL_TIMING_TABLE_REQUIRED \(controller-injected/);
    assert.ok(out.includes(md.trim()), "injected block includes canonical table verbatim");
    assert.ok(h.calls.synthetic.length === beforeCount + 1, "final timing synthetic notice posted once");
    const finalNotice = h.calls.synthetic[h.calls.synthetic.length - 1];
    assert.equal(finalNotice.metadata.stage, "timing");
    assert.equal(finalNotice.description, "[pipeline] Final Timing Summary — include the timing table verbatim in your final message");
    assert.ok(finalNotice.text.includes(md.trim()));
    // repeated injection appends the table to the tool result but does not spam another synthetic notice
    const ev2 = await h.executeAfter('const x = await Bun.file(".opencode/pipeline/pipeline-timings.json").text();', { output: "", content: [] });
    assert.ok(Array.isArray(ev2.result.content) && ev2.result.content.some((p) => p.type === "text" && p.text.includes("FINAL_TIMING_TABLE_REQUIRED")));
    assert.ok(ev2.result.content.some((p) => p.type === "text" && p.text.includes(md.trim())));
    assert.equal(h.calls.synthetic.length, beforeCount + 1);
    // commit execute also receives injected timing block
    const ev3 = await h.executeAfter('const r = await tools.shell({ command: "git commit -m msg" }); return r.output;', { output: "committed abc123" });
    assert.match(ev3.result.output, /committed abc123/);
    assert.match(ev3.result.output, /FINAL_TIMING_TABLE_REQUIRED/);
    assert.ok(ev3.result.output.includes(md.trim()));
  } finally { await h.cleanup(); }
});

test("controller enforces Research Clarification Gate with all options and open questions before planner", async () => {
  const researchReply = `RESEARCH_STATUS: READY

STAGE SUMMARY:
- Status: RESEARCH_READY
- Options: 2 — A: Use Foo; B: Use Bar
- Open Questions: 1 — Which runtime bundle?

WORK LOG:
- researched options`;
  const h = await makeHarness({ reply: (stage) => {
    if (stage === "init") return makeInitReply("READY");
    if (stage === "researcher") return researchReply;
    if (stage === "planner") return makeReply("PLAN_READY");
    return makeReply("COMPLETE");
  } });
  try {
    await h.runStage("init", "Mode: ASSESS_ONLY", true);
    const prefQ = combinedQuestion();
    await h.questionBefore(prefQ);
    await h.questionAfter(prefQ, 'User has answered your questions: "Architecture pattern?"="Layered Architecture"; "Tests policy?"="Tests: Yes".');
    const researchQ = [{ header: "Research stage", question: "Run research or skip?", options: [{ label: "Run research" }, { label: "Skip research" }] }];
    await h.questionBefore(researchQ);
    await h.questionAfter(researchQ, 'User has answered your questions: "Run research or skip?"="Run research".');
    // While RESEARCHER is the pending next stage, read-only artifact reads are allowed but writes/shell remain blocked
    await assert.doesNotReject(() => h.executeBefore('const t = await Bun.file(".ai-factory/RESEARCH.md").text(); return t;'));
    await assert.doesNotReject(() => h.executeBefore('const r = await tools.read({ path: ".ai-factory/RESEARCH.md" }); return r.content;'));
    await assert.rejects(() => h.executeBefore('const r = await tools.write({ path: "x.txt", content: "x" });'), /PIPELINE_PROTOCOL_VIOLATION/);
    await assert.rejects(() => h.executeBefore('const r = await tools.shell({ command: "git status --short" });'), /NEXT_STAGE_REQUIRED/);
    await h.runStage("researcher", "research");
    // planner is blocked until the Research Clarification Gate question is asked/answered
    await assert.rejects(() => h.runStage("planner", "plan"), /RESEARCH_CLARIFICATION_REQUIRED/);
    // incomplete question (missing option B and the open question) is rejected instead of silently mutated
    await assert.rejects(() => h.questionBefore([{ header: "Research clarification", question: "Choose A: Use Foo?", options: [{ label: "A: Use Foo" }] }]), /RESEARCH_CLARIFICATION_INVALID/);
    const clarQ = [{
      header: "Research clarification",
      question: "Which research option should planner use? Options: A: Use Foo; B: Use Bar. Open question: Which runtime bundle?",
      options: [{ label: "A: Use Foo (Recommended)" }, { label: "B: Use Bar" }, { label: "Which runtime bundle? (default: minimum runtime)" }]
    }];
    const ev = await h.questionBefore(clarQ);
    assert.equal(ev.input.questions.length, 1);
    // question asked but await answer: planner still blocked until questionAfter records the answer
    await assert.rejects(() => h.runStage("planner", "plan"), /RESEARCH_CLARIFICATION_REQUIRED/);
    await h.questionAfter(clarQ, 'User has answered your questions: "Which research option should planner use? Options: A: Use Foo; B: Use Bar. Open question: Which runtime bundle?"="A: Use Foo".');
    await h.runStage("planner", "plan");
    const plannerPrompt = h.calls.prompt[h.calls.prompt.length - 1].text;
    assert.match(plannerPrompt, /RESEARCH_CLARIFICATION_ANSWER \(binding user answer/);
    assert.match(plannerPrompt, /A: Use Foo/);
    // clarification gate cleared for subsequent implementer call
    await h.runStage("implementer", "impl");
  } finally { await h.cleanup(); }
});

test("controller VCS permission hook restricts commit/push for pipeline and all stage agents", async () => {
  const h = await makeHarness({ reply: makeReply("READY") });
  try {
    await h.runStage("init", "Mode: ASSESS_ONLY", true);
    const childId = h.calls.createdIds[0];
    const initQ = combinedQuestion();
    await h.questionBefore(initQ);
    await h.questionAfter(initQ, 'User has answered your questions: "aif setup?"="English"; "Tests policy?"="Tests: Yes".');
    // implementer dependency acquisition and read-only commands are allowed
    for (const cmd of [
      "git clone https://example.com/lib.git deps/lib",
      "git fetch origin",
      "git submodule update --init --recursive",
      "git ls-remote https://example.com/lib.git",
      "git status --short",
      "git log --oneline -5",
      "git diff --stat",
      "git rev-parse HEAD",
      "git show --stat HEAD",
      "git -C deps/lib fetch origin",
      "hg clone https://example.com/lib deps/lib",
      "hg status -mard",
      "hg incoming",
      "hg log -l 5",
      "hg diff",
      "hg id -i",
      "hg paths default"
    ]) {
      const r = await h.permission(cmd, { agent: "implementer", sessionID: childId });
      assert.equal(r.effect, "allow", cmd + " should be allowed: " + r.message);
    }
    // stage agents can never add/commit/amend/push/reset/clean/checkout (even with -C/-c/-R prefixes)
    for (const cmd of [
      "git add .",
      "git commit -m test",
      "git commit --amend --no-edit",
      "git push origin main",
      "git reset --hard",
      "git clean -fd",
      "git checkout -- file.txt",
      "git switch main",
      "git -C deps/lib commit -m test",
      "git -c user.name=x commit -m test",
      "hg add file.txt",
      "hg commit -m test",
      "hg amend -m test",
      "hg push",
      "hg strip -f",
      "hg rollback",
      "hg update -C",
      "hg -R . commit -m test"
    ]) {
      const r = await h.permission(cmd, { agent: "implementer", sessionID: childId });
      assert.equal(r.effect, "deny", cmd + " should be denied");
      assert.match(r.message, /PUSH_FORBIDDEN|STAGE_VCS_WRITE_FORBIDDEN/);
    }
    // init is allowed to stage stable context files (git add / hg add) but never commit/amend/push
    for (const cmd of ["git add -- .ai-factory/ARCHITECTURE.md .ai-factory/DESCRIPTION.md AGENTS.md .gitignore", "hg add .ai-factory/ARCHITECTURE.md .ai-factory/DESCRIPTION.md AGENTS.md .hgignore"]) {
      const initAdd = await h.permission(cmd, { agent: "init", sessionID: "ses_manual_init" });
      assert.equal(initAdd.effect, "allow", cmd + " should be allowed for init: " + initAdd.message);
    }
    for (const cmd of ["git commit -m test", "git commit --amend", "git push origin main", "hg commit -m test", "hg amend -m test", "hg push"]) {
      const initDenied = await h.permission(cmd, { agent: "init", sessionID: "ses_manual_init" });
      assert.equal(initDenied.effect, "deny", cmd + " should be denied for init");
    }
    // non-init stage agents still may not stage files
    const plannerAdd = await h.permission("git add .", { agent: "planner", sessionID: "ses_manual_planner" });
    assert.equal(plannerAdd.effect, "deny");
    assert.match(plannerAdd.message, /STAGE_VCS_WRITE_FORBIDDEN/);
    // untracked manual stage agent session is also restricted
    const manual = await h.permission("git commit -m test", { agent: "implementer", sessionID: "ses_manual_implementer" });
    assert.equal(manual.effect, "deny");
    assert.match(manual.message, /STAGE_VCS_WRITE_FORBIDDEN/);
    const manualClone = await h.permission("git clone https://example.com/x.git", { agent: "implementer", sessionID: "ses_manual_implementer" });
    assert.equal(manualClone.effect, "allow");
    // pipeline orchestrator: deny before commit gate, allow commit after explicit approval, never push
    const preGate = await h.permission("git commit -m test");
    assert.equal(preGate.effect, "deny");
    assert.match(preGate.message, /COMMIT_APPROVAL_REQUIRED/);
    const gateQ = [{ header: "Commit Gate", question: "Approve commit of [a.txt]?", options: [{ label: "Approve commit" }, { label: "Cancel" }] }];
    await h.questionBefore(gateQ);
    await h.questionAfter(gateQ, 'User has answered your questions: "Approve commit of [a.txt]?"="Approve commit".');
    const pipelineCommit = await h.permission("git commit -m test");
    assert.equal(pipelineCommit.effect, "allow");
    const pipelineHgCommit = await h.permission("hg commit -m test");
    assert.equal(pipelineHgCommit.effect, "allow");
    // explicit approval does NOT allow stage agents to commit
    const stageAfterApproval = await h.permission("git commit -m test", { agent: "implementer", sessionID: childId });
    assert.equal(stageAfterApproval.effect, "deny");
    assert.match(stageAfterApproval.message, /STAGE_VCS_WRITE_FORBIDDEN/);
    for (const cmd of ["git push origin main", "hg push"]) {
      const push = await h.permission(cmd);
      assert.equal(push.effect, "deny");
      assert.match(push.message, /PUSH_FORBIDDEN/);
      const stagePush = await h.permission(cmd, { agent: "implementer", sessionID: childId });
      assert.equal(stagePush.effect, "deny");
      assert.match(stagePush.message, /PUSH_FORBIDDEN/);
    }
    // unrelated agents/sessions are untouched
    const unrelated = await h.permission("git commit -m x", { agent: "build", sessionID: "ses_other_agent" });
    assert.equal(unrelated.effect, "allow");
  } finally { await h.cleanup(); }
});

test("controller permission hook applies to reviewer and other stage agents", async () => {
  const h = await makeHarness();
  try {
    for (const agent of ["init", "researcher", "planner", "implementer", "reviewer"]) {
      const commit = await h.permission("git commit -m x", { agent, sessionID: "ses_" + agent + "_manual" });
      assert.equal(commit.effect, "deny", agent + " commit denied");
      assert.match(commit.message, /STAGE_VCS_WRITE_FORBIDDEN/);
      const push = await h.permission("git push", { agent, sessionID: "ses_" + agent + "_manual" });
      assert.equal(push.effect, "deny");
      assert.match(push.message, /PUSH_FORBIDDEN/);
    }
  } finally { await h.cleanup(); }
});

test("controller injects final timing table automatically when final approved reviewer stage execute completes", async () => {
  const h = await makeHarness({ reply: (stage) => {
    if (stage === "init") return makeInitReply("READY");
    if (stage === "planner") return makeReply("PLAN_READY");
    if (stage === "reviewer") return makeReply("APPROVED");
    return makeReply("COMPLETE");
  } });
  try {
    await h.runStage("init", "Mode: ASSESS_ONLY", true);
    const prefQ = combinedQuestion();
    await h.questionBefore(prefQ);
    await h.questionAfter(prefQ, 'User has answered your questions: "Architecture pattern?"="Layered Architecture"; "Tests policy?"="Tests: Yes".');
    const researchQ = [{ header: "Research stage", question: "Run research or skip?", options: [{ label: "Run research" }, { label: "Skip research" }] }];
    await h.questionBefore(researchQ);
    await h.questionAfter(researchQ, 'User has answered your questions: "Run research or skip?"="Skip research".');
    await h.runStage("planner", "plan");
    await h.runStage("implementer", "impl");
    await h.runStage("reviewer", "review");
    const timingPath = path.join(h.root, ".opencode/pipeline/pipeline-timing-summary.md");
    const md = await fs.readFile(timingPath, "utf8");
    assert.match(md, /\| reviewer \| \d+s \|/);
    const before = h.calls.synthetic.length;
    const finalNotice = h.calls.synthetic[h.calls.synthetic.length - 1];
    assert.equal(finalNotice.metadata.stage, "timing");
    assert.ok(finalNotice.text.includes(md.trim()));
    const ev = await h.executeAfter('const r = await tools.pipeline_stage({ stage: "reviewer", prompt: "review", resetTimings: false }); return r.content;', { output: "STAGE: reviewer | elapsedSeconds=1 | duration=1s" });
    assert.match(ev.result.output, /^STAGE: reviewer/);
    assert.match(ev.result.output, /FINAL_TIMING_TABLE_REQUIRED \(controller-injected/);
    assert.ok(ev.result.output.includes(md.trim()));
    assert.equal(h.calls.synthetic.length, before, "final timing notice already posted once at final stage completion");
  } finally { await h.cleanup(); }
});

test("controller appends final timing table to final approved reviewer stage tool result", async () => {
  const h = await makeHarness({ reply: (stage) => {
    if (stage === "init") return makeInitReply("READY");
    if (stage === "planner") return makeReply("PLAN_READY");
    if (stage === "reviewer") return makeReply("APPROVED");
    return makeReply("COMPLETE");
  } });
  try {
    await h.runStage("init", "Mode: ASSESS_ONLY", true);
    const prefQ = combinedQuestion();
    await h.questionBefore(prefQ);
    await h.questionAfter(prefQ, 'User has answered your questions: "Architecture pattern?"="Layered Architecture"; "Tests policy?"="Tests: Yes".');
    const researchQ = [{ header: "Research stage", question: "Run research or skip?", options: [{ label: "Run research" }, { label: "Skip research" }] }];
    await h.questionBefore(researchQ);
    await h.questionAfter(researchQ, 'User has answered your questions: "Run research or skip?"="Skip research".');
    await h.runStage("planner", "plan");
    await h.runStage("implementer", "impl");
    const before = h.calls.synthetic.length;
    const out = await h.tool.execute({ stage: "reviewer", prompt: "review", resetTimings: false }, { sessionID: h.SID, agent: "pipeline" });
    const timingPath = path.join(h.root, ".opencode/pipeline/pipeline-timing-summary.md");
    const md = await fs.readFile(timingPath, "utf8");
    assert.match(out.content, /^STAGE: reviewer/);
    assert.match(out.content, /FINAL_TIMING_TABLE_REQUIRED \(controller-injected/);
    assert.ok(out.content.includes(md.trim()));
    assert.match(out.metadata.summaryPath, /pipeline-reviewer-summary\.md$/);
    assert.equal(h.calls.synthetic.length, before + 3, "running + completion + final timing notices");
    const notice = h.calls.synthetic[h.calls.synthetic.length - 1];
    assert.equal(notice.metadata.stage, "timing");
    assert.ok(notice.text.includes(md.trim()));
  } finally { await h.cleanup(); }
});

test("controller uses deterministic assess fast path for already initialized stable project", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "oc-initialized-fast-test-"));
  try {
    await fs.writeFile(path.join(root, "README.md"), "# initialized\n");
    await fs.mkdir(path.join(root, ".ai-factory/rules"), { recursive: true });
    await fs.mkdir(path.join(root, ".opencode/skills/aif"), { recursive: true });
    await fs.writeFile(path.join(root, ".opencode/skills/aif/SKILL.md"), "# aif\n");
    const files = {
      ".ai-factory/config.yaml": "git:\n  branch_prefix: feature/\n",
      ".ai-factory/DESCRIPTION.md": "# Description\n",
      ".ai-factory/RULES.md": "# Rules\n",
      ".ai-factory/ARCHITECTURE.md": "# Architecture\n",
      ".ai-factory/rules/base.md": "# Base rules\n",
      "AGENTS.md": "# Agents\n",
      ".gitignore": [
        ".opencode/",
        ".ai-factory/*",
        "!.ai-factory/ARCHITECTURE.md",
        "!.ai-factory/DESCRIPTION.md",
        "!.ai-factory/RULES.md",
        "!.ai-factory/config.yaml",
        "!.ai-factory/rules/",
        "!.ai-factory/rules/**"
      ].join("\n") + "\n"
    };
    for (const [rel, content] of Object.entries(files)) {
      await fs.mkdir(path.dirname(path.join(root, rel)), { recursive: true });
      await fs.writeFile(path.join(root, rel), content, "utf8");
    }
    execFileSync("git", ["init", "-q", "-b", "main"], { cwd: root });
    execFileSync("git", ["add", "--", ...Object.keys(files)], { cwd: root });
    execFileSync("git", ["-c", "user.name=T", "-c", "user.email=t@example.test", "commit", "-q", "-m", "initialized context"], { cwd: root });
    const h = await makeHarness({ root, reply: makeReply("READY") });
    try {
      const out = await h.runStage("init", "Goal: Add a small widget. Mode: ASSESS_ONLY. Follow your stage prompt. Inspect skill templates/context/AGENTS.md.", true);
      assert.match(h.calls.prompt[0].text, /^DETERMINISTIC INIT FAST PATH \(assess\)/);
      assert.ok(!/Inspect skill templates\/context\/AGENTS\.md/.test(h.calls.prompt[0].text), "stable context is not re-read by the fast path");
      const engineInput = JSON.parse(await fs.readFile(path.join(root, ".opencode/pipeline/init-engine-input.json"), "utf8"));
      assert.equal(engineInput.mode, "assess");
      assert.deepEqual(engineInput.preflight.missingRequired, []);
      assert.equal(engineInput.preflight.skillsInstalled, true);
      assert.equal(engineInput.preflight.ignorePlan.missingLines.length, 0);
      assert.equal(engineInput.preflight.ignorePlan.removeLines.length, 0);
      assert.ok(engineInput.preflight.trackedStable.includes(".ai-factory/ARCHITECTURE.md"));
      assert.equal(engineInput.preflight.workingIgnored[".opencode/"], true);
      assert.equal(engineInput.preflight.workingIgnored[".ai-factory/PLAN.md"], true);
      assert.equal(out.content.includes("INIT_PREFLIGHT"), false);
    } finally { await h.cleanup(); }
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("controller rejects redundant init APPLY_ANSWERS after READY on existing stable project", async () => {
  const h = await makeHarness({ reply: (stage) => stage === "init" ? makeInitReply("READY") : makeReply("READY") });
  try {
    await h.runStage("init", "Mode: ASSESS_ONLY", true);
    const prefQ = combinedQuestion();
    await h.questionBefore(prefQ);
    await h.questionAfter(prefQ, 'User has answered your questions: "Architecture pattern?"="Layered Architecture"; "Tests policy?"="Tests: Yes".');
    const createdBefore = h.calls.create.length;
    await assert.rejects(() => h.runStage("init", "Mode: APPLY_ANSWERS. Answers: Layered Architecture; Tests=Yes", false), /INIT_APPLY_NOT_REQUIRED/);
    assert.equal(h.calls.create.length, createdBefore, "redundant APPLY_ANSWERS must not spawn an init subagent");
  } finally { await h.cleanup(); }
});
