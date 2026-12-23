// Enforce pipeline Stage Summary rendering on the model call after a STAGE result,
// including when compaction removes the original tool-result message from context.
// The guard injects the exact summary instruction and blocks the next pipeline tool
// call until a visible assistant text part contains the complete summary verbatim.
const pendingBySession = new Map();
const visiblePartsBySession = new Map();
const MAX_BLOCKS = 5;

function contentText(value) {
  if (typeof value === "string") return value;
  if (!value || typeof value !== "object") return "";
  if (Array.isArray(value)) return value.map(contentText).filter(Boolean).join("\n");
  if (typeof value.text === "string") return value.text;
  if (typeof value.value === "string") return value.value;
  if (Array.isArray(value.content)) return contentText(value.content);
  return "";
}

function normalizeText(value) {
  return String(value || "").replace(/\r\n/g, "\n").replace(/\s+/g, " ").trim();
}

function extractStage(text) {
  if (!text || typeof text !== "string") return null;
  const match = /^STAGE:\s*([A-Za-z0-9_-]+)/m.exec(text);
  if (!match) return null;
  const stage = match[1];
  const heading = "### [" + stage + "] Stage Summary";
  const start = text.indexOf(heading);
  if (start < 0) return null;
  let summary = text.slice(start);
  const logs = summary.indexOf("\nLogs:\n");
  if (logs >= 0) summary = summary.slice(0, logs);
  return { stage, summary: summary.trim() };
}

function resultText(result) {
  if (!result || typeof result !== "object") return "";
  if (Array.isArray(result.content)) return contentText(result.content);
  if (Array.isArray(result.output?.content)) return contentText(result.output.content);
  if (typeof result.output?.output === "string") return result.output.output;
  return contentText(result);
}

function lastToolStage(event) {
  const messages = Array.isArray(event?.messages) ? event.messages : [];
  const last = messages[messages.length - 1];
  if (!last || last.role !== "tool" || !Array.isArray(last.content)) return null;
  let text = "";
  for (const part of last.content) {
    if (!part || part.type !== "tool-result" || (part.name !== "execute" && part.name !== "pipeline_stage")) continue;
    const value = part.result && part.result.type === "text" ? part.result.value : "";
    if (typeof value === "string") text += value + "\n";
  }
  const parsed = extractStage(text);
  if (!parsed) return null;
  return parsed;
}

function buildInstruction(parsed, includeSummary) {
  const stage = parsed.stage;
  let text = "CRITICAL PIPELINE PROTOCOL (auto-injected): The immediately preceding tool result is STAGE: " + stage +
    ". Your next assistant message MUST contain visible Markdown text beginning with \"### [" + stage + "] Stage Summary\" and copy that entire Stage Summary (from the heading through **Work Log**) VERBATIM. This text MUST appear BEFORE any question or execute tool call in the same assistant message; never send a message with only reasoning/tool call or only a transition sentence. Do not include the ORCHESTRATOR DIRECTIVE line. The plugin will block any pipeline tool call until this visible text exists.";
  if (parsed.blockedAttempts > 0) {
    text += " IMPORTANT: A previous tool call was blocked. In this response, write the visible Stage Summary AND immediately retry your original tool call in the SAME assistant message; do NOT end your turn after only the summary.";
  }
  if (includeSummary) {
    text += "\n\nExact Stage Summary to copy (copy ONLY from the heading through the end of Work Log):\n" + parsed.summary;
  }
  return text;
}

function messageRole(message) {
  if (!message || typeof message !== "object") return "";
  return String(message.type || message.role || "").toLowerCase();
}

function assistantTextParts(message) {
  if (!message || typeof message !== "object") return [];
  const role = messageRole(message);
  if (role !== "assistant") return [];
  const content = message.content;
  if (typeof content === "string") return [content];
  if (!Array.isArray(content)) return [];
  const out = [];
  for (const part of content) {
    if (!part || typeof part !== "object") continue;
    if (part.type === "text" && typeof part.text === "string") out.push(part.text);
  }
  return out;
}

function summaryRendered(messages, pending) {
  const list = Array.isArray(messages) ? messages : [];
  if (!pending || !pending.summary) return false;
  let start = 0;
  if (pending.stageMessageID) {
    const idx = list.findIndex((m) => m && m.id === pending.stageMessageID);
    if (idx >= 0) start = idx + 1;
  }
  const needle = normalizeText(pending.summary);
  const heading = summaryHeading(pending);
  for (let i = start; i < list.length; i++) {
    const texts = assistantTextParts(list[i]);
    for (const text of texts) {
      const normalized = normalizeText(text);
      if (start > 0 && heading && normalized.includes(heading)) return true;
      if (needle && normalized.includes(needle)) return true;
    }
  }
  return false;
}

function extractMessages(raw) {
  if (Array.isArray(raw)) return raw;
  if (raw && Array.isArray(raw.data)) return raw.data;
  return [];
}

function buildBlockMessage(pending) {
  return "STAGE_SUMMARY_REQUIRED: Your tool call was blocked because the previous assistant message did not contain the required visible Stage Summary. " +
    "Write the following exact Markdown as VISIBLE assistant text (not reasoning, not only a tool call), AND immediately retry your original tool call in the SAME assistant message; do NOT end your turn after only the summary. Do not add ORCHESTRATOR DIRECTIVE or Logs sections.\n\n" + pending.summary;
}

function makePending(parsed, extra = {}) {
  return {
    stage: parsed.stage,
    summary: parsed.summary,
    stageMessageID: extra.stageMessageID || null,
    toolCallID: extra.toolCallID || null,
    injected: false,
    blockedAttempts: 0
  };
}

function trackVisiblePart(sessionID, part) {
  if (!sessionID || !part || part.type !== "text" || typeof part.text !== "string") return;
  const partID = part.id || part.partID || ("p-" + Math.random().toString(36).slice(2));
  let map = visiblePartsBySession.get(sessionID);
  if (!map) { map = new Map(); visiblePartsBySession.set(sessionID, map); }
  map.set(partID, part.text);
  while (map.size > 300) map.delete(map.keys().next().value);
}

function summaryHeading(pending) {
  return normalizeText("### [" + (pending && pending.stage) + "] Stage Summary");
}

function trackedSummaryRendered(sessionID, pending) {
  const map = visiblePartsBySession.get(sessionID);
  if (!map || !pending) return false;
  const heading = summaryHeading(pending);
  if (!heading) return false;
  for (const text of map.values()) {
    if (normalizeText(text).includes(heading)) return true;
  }
  return false;
}

async function checkRendered(ctx, sessionID, pending) {
  if (trackedSummaryRendered(sessionID, pending)) return true;
  try {
    if (typeof ctx?.session?.context !== "function") return false;
    const messages = extractMessages(await ctx.session.context({ sessionID }));
    return summaryRendered(messages, pending);
  } catch (e) {
    return false;
  }
}

const PipelineSummaryGuard = async (ctx) => {
  const disposers = [];
  try {
    if (ctx && typeof ctx.event?.subscribe === "function") {
      const controller = new AbortController();
      (async () => {
        try {
          for await (const ev of ctx.event.subscribe({ types: ["message.part.updated"], signal: controller.signal })) {
            try {
              const payload = ev && (ev.data || ev.properties) ? (ev.data || ev.properties) : (ev || {});
              const part = payload.part || payload;
              const sid = payload.sessionID || part.sessionID;
              trackVisiblePart(sid, part);
            } catch (e) {}
          }
        } catch (e) {}
      })();
      disposers.push({ dispose: async () => { try { controller.abort(); } catch (e) {} } });
    }
    if (ctx && typeof ctx.tool?.hook === "function") {
      const beforeReg = await ctx.tool.hook("execute.before", async (event) => {
        if (!event || event.agent !== "pipeline" || !event.sessionID) return;
        const sid = event.sessionID;
        const pending = pendingBySession.get(sid);
        if (!pending) return;
        const rendered = await checkRendered(ctx, sid, pending);
        if (rendered) {
          pendingBySession.delete(sid);
          return;
        }
        if (pending.blockedAttempts >= MAX_BLOCKS) {
          pendingBySession.delete(sid);
          return;
        }
        pending.blockedAttempts += 1;
        pending.injected = false;
        throw new Error(buildBlockMessage(pending));
      });
      if (beforeReg) disposers.push(beforeReg);

      const afterReg = await ctx.tool.hook("execute.after", (event) => {
        try {
          if (!event || (event.tool !== "execute" && event.tool !== "pipeline_stage") || event.status !== "completed" || event.agent !== "pipeline") return;
          const parsed = extractStage(resultText(event.result));
          if (parsed) {
            visiblePartsBySession.delete(event.sessionID);
            pendingBySession.set(event.sessionID, makePending(parsed, { stageMessageID: event.messageID, toolCallID: event.id }));
          }
        } catch (e) {}
      });
      if (afterReg) disposers.push(afterReg);
    }
    if (ctx && typeof ctx.permission?.hook === "function") {
      const permReg = await ctx.permission.hook("evaluate", async (event) => {
        try {
          if (!event || event.agent !== "pipeline" || !event.sessionID) return;
          const sid = event.sessionID;
          const pending = pendingBySession.get(sid);
          if (!pending) return;
          const rendered = await checkRendered(ctx, sid, pending);
          if (rendered) {
            pendingBySession.delete(sid);
            return;
          }
          if (pending.blockedAttempts >= MAX_BLOCKS) {
            pendingBySession.delete(sid);
            return;
          }
          pending.blockedAttempts += 1;
          pending.injected = false;
          event.effect = "deny";
          event.message = buildBlockMessage(pending);
        } catch (e) {}
      });
      if (permReg) disposers.push(permReg);
    }
    if (ctx && typeof ctx.session?.hook === "function") {
      const sessionReg = await ctx.session.hook("context", (event) => {
        try {
          if (!event || event.agent !== "pipeline" || !Array.isArray(event.system)) return;
          const sid = event.sessionID;
          const direct = lastToolStage(event);
          const messages = Array.isArray(event.messages) ? event.messages : [];
          let pending = pendingBySession.get(sid);
          if (pending && (summaryRendered(messages, pending) || trackedSummaryRendered(sid, pending))) {
            pendingBySession.delete(sid);
            pending = null;
          }
          if (!pending && direct) {
            pending = makePending(direct);
            pendingBySession.set(sid, pending);
          }
          if (!pending || pending.injected) return;
          pending.injected = true;
          event.system.push({ type: "text", text: buildInstruction(pending, !direct) });
        } catch (e) {}
      });
      if (sessionReg) disposers.push(sessionReg);
    }
  } catch (e) {}
  return async () => {
    for (const reg of disposers) {
      try { await reg?.dispose?.(); } catch (e) {}
    }
  };
};

export default { id: "pipeline-summary-guard", server: PipelineSummaryGuard, setup: PipelineSummaryGuard };
