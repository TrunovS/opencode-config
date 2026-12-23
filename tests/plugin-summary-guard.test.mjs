import test from "node:test";
import assert from "node:assert/strict";
import plugin from "../plugins/pipeline-summary-guard.js";

async function makeHarness() {
  const hooks = {};
  let contextMessages = [];
  const eventQueue = [];
  let wakeEvent = null;
  const pushEvent = async (ev) => {
    eventQueue.push(ev);
    if (wakeEvent) { const wake = wakeEvent; wakeEvent = null; wake(); }
    await new Promise((resolve) => setTimeout(resolve, 10));
  };
  const ctx = {
    event: {
      subscribe: async function* ({ signal } = {}) {
        while (!(signal && signal.aborted)) {
          if (eventQueue.length) { yield eventQueue.shift(); continue; }
          await new Promise((resolve) => { wakeEvent = resolve; });
        }
      }
    },
    session: {
      hook: async (name, cb) => { hooks["session:" + name] = cb; return { dispose: async () => {} }; },
      context: async () => contextMessages
    },
    tool: { hook: async (name, cb) => { hooks["tool:" + name] = cb; return { dispose: async () => {} }; } },
    permission: { hook: async (name, cb) => { hooks["permission:" + name] = cb; return { dispose: async () => {} }; } }
  };
  await plugin.setup(ctx);
  return {
    before: hooks["tool:execute.before"],
    after: hooks["tool:execute.after"],
    context: hooks["session:context"],
    evaluate: hooks["permission:evaluate"],
    pushEvent,
    setContextMessages(messages) { contextMessages = messages; }
  };
}

const SUMMARY = "### [planner] Stage Summary\n\n**Duration:** 1s\n**Full report:** [x](x)\n\n- Status: TEST\n\n**Work Log**\n\n- test";
const TOOL_RESULT = "STAGE: planner | elapsedSeconds=1 | duration=1s\nORCHESTRATOR DIRECTIVE: x\n\n" + SUMMARY + "\n\nLogs:\n=== [planner] start ===";

function afterEvent(sessionID, text, opts = {}) {
  return { tool: "execute", status: "completed", agent: opts.agent || "pipeline", sessionID, messageID: opts.messageID || "msg-stage", id: opts.id || "call-stage", result: { content: [{ type: "text", text }] } };
}
function beforeEvent(sessionID, opts = {}) {
  return { tool: opts.tool || "question", agent: opts.agent || "pipeline", sessionID, messageID: opts.messageID || "msg-next", id: opts.id || "call-next", input: {} };
}
function contextEvent(sessionID, last, opts = {}) {
  return { agent: opts.agent || "pipeline", sessionID, messages: last ? [last] : [{ role: "system", content: [{ type: "text", text: "compacted" }] }], system: [] };
}
function stageMessage(id = "msg-stage") {
  return { id, type: "assistant", content: [{ type: "tool", id: "call-stage", name: "execute", state: { status: "completed" } }] };
}
function renderedMessage(text = SUMMARY, id = "msg-render") {
  return { id, type: "assistant", content: [{ type: "reasoning", text: "writing summary" }, { type: "text", text }, { type: "tool", id: "call-next", name: "question", state: { status: "completed" } }] };
}

test("plugin injects full Stage Summary after compaction even when tool result is gone", async () => {
  const h = await makeHarness();
  h.after(afterEvent("s-compact", TOOL_RESULT));
  const e = contextEvent("s-compact", null);
  h.context(e);
  assert.equal(e.system.length, 1);
  assert.match(e.system[0].text, /### \[planner\] Stage Summary/);
  assert.match(e.system[0].text, /\*\*Work Log\*\*/);
  assert.doesNotMatch(e.system[0].text, /Logs:\n===/);
  // second context call for same session does not duplicate
  const e2 = contextEvent("s-compact", null);
  h.context(e2);
  assert.equal(e2.system.length, 0);
});

test("plugin injects directly when last message is stage tool result", async () => {
  const h = await makeHarness();
  const e = contextEvent("s-direct", { role: "tool", content: [{ type: "tool-result", id: "c1", name: "execute", result: { type: "text", value: TOOL_RESULT } }] });
  h.context(e);
  assert.equal(e.system.length, 1);
  assert.match(e.system[0].text, /### \[planner\] Stage Summary/);
  assert.doesNotMatch(e.system[0].text, /\*\*Duration:\*\* 1s\n/); // direct mode references the tool result, no duplicate full block needed
});

test("plugin ignores non-pipeline agents and non-stage results", async () => {
  const h = await makeHarness();
  h.after(afterEvent("s-build", TOOL_RESULT, { agent: "build" }));
  const e1 = contextEvent("s-build", null, { agent: "build" }); h.context(e1); assert.equal(e1.system.length, 0);
  h.after(afterEvent("s-nonstage", "just text"));
  const e2 = contextEvent("s-nonstage", null); h.context(e2); assert.equal(e2.system.length, 0);
  h.after(afterEvent("s-question", TOOL_RESULT, { agent: "pipeline" }));
  // non-pipeline context must not consume; pipeline context should still get pending
  const e3 = contextEvent("s-question", null, { agent: "build" }); h.context(e3); assert.equal(e3.system.length, 0);
  const e4 = contextEvent("s-question", null); h.context(e4); assert.equal(e4.system.length, 1);
});

test("plugin extracts stage for every stage and handles empty/malformed events safely", async () => {
  const h = await makeHarness();
  for (const stage of ["init", "researcher", "planner", "implementer", "reviewer"]) {
    const text = `STAGE: ${stage} | elapsedSeconds=1 | duration=1s\n\n### [${stage}] Stage Summary\n\n**Work Log**\n- ok`;
    h.after(afterEvent("s-" + stage, text));
    const e = contextEvent("s-" + stage, null);
    h.context(e);
    assert.equal(e.system.length, 1);
    assert.ok(e.system[0].text.includes(`### [${stage}] Stage Summary`));
  }
  assert.doesNotThrow(() => { h.after(null); h.after({}); h.context(null); h.context({ agent: "pipeline", system: [] }); });
});

test("hard gate blocks pipeline tool calls until visible summary text exists, then allows them", async () => {
  const h = await makeHarness();
  h.after(afterEvent("s-gate", TOOL_RESULT));
  h.setContextMessages([stageMessage()]);
  await assert.rejects(() => h.before(beforeEvent("s-gate")), /STAGE_SUMMARY_REQUIRED/);
  // block message carries the exact summary the model must write
  await assert.rejects(() => h.before(beforeEvent("s-gate")), (err) => {
    assert.match(err.message, /### \[planner\] Stage Summary/);
    assert.match(err.message, /\*\*Work Log\*\*/);
    assert.match(err.message, /- Status: TEST/);
    return true;
  });
  // visible assistant text after the stage message satisfies the gate and clears it
  h.setContextMessages([stageMessage(), renderedMessage()]);
  await assert.doesNotReject(() => h.before(beforeEvent("s-gate")));
  // pending is consumed once; later calls are not checked or blocked
  h.setContextMessages([]);
  await assert.doesNotReject(() => h.before(beforeEvent("s-gate")));
});

test("streamed visible assistant text part satisfies gate before context API includes it", async () => {
  const h = await makeHarness();
  h.after(afterEvent("s-stream", TOOL_RESULT));
  h.setContextMessages([stageMessage()]);
  // Simulate message.part.updated arriving while text streams, before session.context reflects it.
  await h.pushEvent({ type: "message.part.updated", data: { sessionID: "s-stream", part: { id: "p-sum", type: "text", text: SUMMARY } } });
  await assert.doesNotReject(() => h.before(beforeEvent("s-stream")));
});

test("visible Stage Summary heading suffices even when the model reformats summary text", async () => {
  const h = await makeHarness();
  h.after(afterEvent("s-reformat", TOOL_RESULT, { messageID: "msg-stage-r" }));
  const short = "### [planner] Stage Summary\n\n**Duration:** 1s\n\n- Status: TEST\n\n**Work Log**\n\n- shortened";
  h.setContextMessages([stageMessage("msg-stage-r"), renderedMessage(short, "msg-render-r")]);
  await assert.doesNotReject(() => h.before(beforeEvent("s-reformat")));
});

test("hard gate ignores a summary from before the latest stage result", async () => {
  const h = await makeHarness();
  h.after(afterEvent("s-old", TOOL_RESULT, { messageID: "msg-stage-2" }));
  h.setContextMessages([renderedMessage(SUMMARY, "msg-old-render"), stageMessage("msg-stage-2")]);
  await assert.rejects(() => h.before(beforeEvent("s-old")), /STAGE_SUMMARY_REQUIRED/);
});

test("hard gate blocks every pipeline tool type and ignores other agents", async () => {
  const h = await makeHarness();
  h.after(afterEvent("s-tools", TOOL_RESULT));
  h.setContextMessages([stageMessage()]);
  for (const tool of ["question", "execute", "read"]) {
    await assert.rejects(() => h.before(beforeEvent("s-tools", { tool })), /STAGE_SUMMARY_REQUIRED/);
  }
  // other agent is not blocked and does not clear the pipeline pending state
  await assert.doesNotReject(() => h.before(beforeEvent("s-tools", { agent: "build", tool: "read" })));
  await assert.rejects(() => h.before(beforeEvent("s-tools", { tool: "question" })), /STAGE_SUMMARY_REQUIRED/);
});

test("permission evaluate hook denies pipeline actions with explicit feedback until summary is visible", async () => {
  const h = await makeHarness();
  h.after(afterEvent("s-perm", TOOL_RESULT));
  h.setContextMessages([stageMessage()]);
  const e1 = { sessionID: "s-perm", agent: "pipeline", action: "question", resources: ["*"], effect: "allow" };
  await h.evaluate(e1);
  assert.equal(e1.effect, "deny");
  assert.match(e1.message, /STAGE_SUMMARY_REQUIRED/);
  assert.match(e1.message, /### \[planner\] Stage Summary/);
  h.setContextMessages([stageMessage(), renderedMessage()]);
  const e2 = { sessionID: "s-perm", agent: "pipeline", action: "execute", resources: ["*"], effect: "allow" };
  await h.evaluate(e2);
  assert.equal(e2.effect, "allow");
  assert.equal(e2.message, undefined);
  // cleared after render; later actions are untouched
  const e3 = { sessionID: "s-perm", agent: "pipeline", action: "question", resources: ["*"], effect: "allow" };
  await h.evaluate(e3);
  assert.equal(e3.effect, "allow");
});

test("permission evaluate hook ignores other agents", async () => {
  const h = await makeHarness();
  h.after(afterEvent("s-perm-other", TOOL_RESULT));
  h.setContextMessages([stageMessage()]);
  const e = { sessionID: "s-perm-other", agent: "build", action: "question", resources: ["*"], effect: "allow" };
  await h.evaluate(e);
  assert.equal(e.effect, "allow");
});

test("blocked tool call re-injects retry instruction and demands summary plus tool retry", async () => {
  const h = await makeHarness();
  h.after(afterEvent("s-retry", TOOL_RESULT));
  const c1 = contextEvent("s-retry", null);
  h.context(c1);
  assert.equal(c1.system.length, 1);
  h.setContextMessages([stageMessage()]);
  await assert.rejects(() => h.before(beforeEvent("s-retry")), (err) => {
    assert.match(err.message, /SAME assistant message/);
    assert.match(err.message, /do NOT end your turn/);
    return true;
  });
  const c2 = contextEvent("s-retry", null);
  h.context(c2);
  assert.equal(c2.system.length, 1);
  assert.match(c2.system[0].text, /previous tool call was blocked/i);
  assert.match(c2.system[0].text, /SAME assistant message/);
});

test("hard gate caps blocked attempts so the pipeline cannot deadlock forever", async () => {
  const h = await makeHarness();
  h.after(afterEvent("s-cap", TOOL_RESULT));
  h.setContextMessages([stageMessage()]);
  for (let i = 0; i < 5; i++) {
    await assert.rejects(() => h.before(beforeEvent("s-cap")), /STAGE_SUMMARY_REQUIRED/);
  }
  await assert.doesNotReject(() => h.before(beforeEvent("s-cap")));
});
