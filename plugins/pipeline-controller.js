// Deterministic pipeline controller: runs stages via subagent sessions, composes
// Stage Summaries/artifacts itself, and enforces stage/research/init/preferences/commit gates.
import fsp from "node:fs/promises";
import pathmod from "node:path";
import crypto from "node:crypto";

const STAGES = ["init", "researcher", "planner", "implementer", "reviewer"];
const states = new Map();
const summaryStart = /(?:^|\n)[ \t]*(?:[-*+][ \t]+)?(?:#{1,6}[ \t]*)?(?:\*\*|__)?(?:\d+[.)][ \t]*)?STAGE SUMMARY\b(?:\*\*|__)?[ \t]*:?[ \t]*(?:\*\*|__)?[ \t]*:?[ \t]*(?:\n|$)/i;
const workLogStart = /(?:^|\n)[ \t]*(?:[-*+][ \t]+)?(?:#{1,6}[ \t]*)?(?:\*\*|__)?(?:\d+[.)][ \t]*)?WORK\s+LOG\b[^\n]*(?:\n|$)/i;

function getState(sessionID) {
  let s = states.get(sessionID);
  if (!s) {
    s = {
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
      planReady: false,
      implementCompleted: false,
      reviewCompleted: false,
      reviewApproved: false,
      reviewFixPending: false,
      reviewRereviewPending: false,
      commitApproved: false
    };
    states.set(sessionID, s);
  }
  return s;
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

function buildSummaryResult(stage, text, absArtifact, artifact, artifactContent, duration, elapsedSeconds, workLogBody, summaryBody) {
  const header = "### [" + stage + "] Stage Summary\n\n**Duration:** " + duration + "\n**Full report:** [" + artifact + "](" + absArtifact + ")";
  const workLogSection = workLogBody ? workLogBody : "_(WORK LOG missing from stage result; see full report)_";
  const summary = header + "\n\n" + summaryBody + "\n\n**Work Log**\n\n" + workLogSection;
  const directive = "ORCHESTRATOR DIRECTIVE: In your next assistant message, you MUST write the Stage Summary below VERBATIM as visible Markdown text BEFORE any question or execute call; never call a tool with empty text. Do not include this directive line in the copied summary.";
  return "STAGE: " + stage + " | elapsedSeconds=" + elapsedSeconds + " | duration=" + duration + "\n" + directive + "\n\n" + summary;
}

async function runStage(ctx, input, context) {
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
    for (const name of STAGES) await removeIfExists(pathmod.join(baseAbs, "pipeline-" + name + ".md"));
    await removeIfExists(timingsAbs);
  }

  let parentInfo = null;
  try { if (typeof ctx.session?.get === "function") parentInfo = await ctx.session.get({ sessionID: context.sessionID }); } catch (e) {}
  let child = null;
  let text = "";
  try {
    child = await ctx.session.create({
      agent: stage,
      title: "pipeline-" + stage,
      location: parentInfo?.location || ctx?.location || undefined
    });
    await ctx.session.prompt({ sessionID: child.id, text: prompt });
    if (typeof ctx.session?.wait === "function") await ctx.session.wait({ sessionID: child.id });
    const messages = extractMessages(await ctx.session.context({ sessionID: child.id }));
    text = lastAssistantText(messages);
  } catch (e) {
    warnings.push("STAGE_RUN_FAILED: " + String((e && e.message) || e));
    text = "";
  } finally {
    if (child && child.id && typeof ctx.session?.remove === "function") {
      try { await ctx.session.remove({ sessionID: child.id }); } catch (e) {}
    }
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
  if (stage === "researcher") {
    const researchAbs = pathmod.join(root, ".ai-factory", "RESEARCH.md");
    if (await exists(researchAbs)) {
      artifactContent = "**Full research report:** [.ai-factory/RESEARCH.md](" + researchAbs + ")\n\n" + text;
      try {
        const researchText = await readIfExists(researchAbs);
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

  const parts = parseSummaryParts(text || "");
  if (!parts.hasSummary) warnings.push("STAGE_SUMMARY_MISSING: using clean missing-summary fallback");
  let workLogBody = parts.workLogBody;
  if (stage === "planner" && workLogBody) {
    workLogBody = workLogBody.replace(/(?:^|\n)[ \t]*(?:[*`_]*)?PLAN_(?:READY|BLOCKED)\b[^\n]*\s*$/i, "").trim();
  }
  let result = buildSummaryResult(stage, text, artifactAbs, artifact, artifactContent, duration, elapsedSeconds, workLogBody, parts.summaryBody);
  if (researchMetadata) {
    result = "RESEARCH_METADATA: Updated=" + researchMetadata.updated + " | SHA256=" + researchMetadata.sha256 + "\n" + result;
  }
  if (warnings.length) console.log("=== [" + stage + "] warnings ===\n" + warnings.join("\n"));
  return { result, summaryBody: parts.summaryBody, workLogBody, warnings, elapsedSeconds, duration, hasSummary: parts.hasSummary, researchMetadata };
}

function recordStageResult(state, stage, input, result) {
  const status = summaryStatus(result.summaryBody).toUpperCase();
  if (stage === "init") {
    state.initSeen = true;
    state.initStatus = status;
    const isApply = /APPLY_ANSWERS/i.test(input.prompt || "");
    const body = result.summaryBody || "";
    const contradictions = unresolvedContradictions(body);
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
    if (status.includes("NEEDS_INPUT") || status.includes("READY")) state.initPreferencesPending = true;
  } else if (stage === "researcher") {
    state.researchCompleted = true;
  } else if (stage === "planner") {
    state.planReady = status.includes("PLAN_READY");
  } else if (stage === "implementer") {
    state.implementCompleted = true;
    if (state.reviewFixPending || state.reviewApproved) {
      state.reviewFixPending = false;
      state.reviewApproved = false;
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
    } else if (verdict === "APPROVED") {
      state.reviewApproved = true;
      state.reviewFixPending = false;
      state.reviewRereviewPending = false;
    }
  }
}

function validateStagePreconditions(state, stage, input) {
  const promptText = String(input && input.prompt || "").trim();
  if (!promptText) throw new Error("STAGE_PROMPT_REQUIRED: pipeline_stage requires a non-empty dynamic stage prompt for " + stage + ". Do not call pipeline_stage on a completed stage to obtain artifacts; read artifact files with Bun.file(path).text() instead.");
  if (stage === "init") {
    if (/APPLY_ANSWERS/i.test(promptText)) {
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

function questionHasTestsPolicy(questions) {
  const s = questionSummary(questions);
  return /test/i.test(s);
}

function questionHasArchitectureQuestion(questions) {
  const s = questionSummary(questions);
  return /architect/i.test(s) && /Layered Architecture|Structured Modules|Explicit Architecture|Microservices|architecture pattern|architecture type|pattern token|layers|structured/i.test(s);
}

function questionHasContradictionQuestion(questions) {
  const s = questionSummary(questions);
  return /contradict/i.test(s) && /align|simplify|revise|resolve|update .*DESCRIPTION|architecture choice/i.test(s);
}

function selectedAnswers(resultTextValue) {
  const out = [];
  const re = /="([^"]*)"/g;
  let m;
  while ((m = re.exec(String(resultTextValue || ""))) !== null) out.push(m[1].trim());
  return out;
}

function selectedResearchDecision(resultTextValue) {
  for (const answer of selectedAnswers(resultTextValue)) {
    if (/^Run research\b/i.test(answer)) return "run";
    if (/^Skip research\b/i.test(answer)) return "skip";
  }
  return "";
}

function nextRequiredAction(state) {
  if (!state.initSeen) return "init";
  if (state.initNeedsApply && !state.initApplyDone) {
    if (state.initContradictionPending && !state.initContradictionAsked) return "Init contradiction resolution question";
    if (state.initArchitecturePending && !state.initArchitectureAsked) return "Init Clarification Gate question";
    return "init APPLY_ANSWERS";
  }
  if (state.initPreferencesPending && !state.initPreferencesAsked) return "Init Clarification Gate question";
  if (!state.researchDecision) return "Research stage question";
  if (state.researchDecision === "run" && !state.researchCompleted) return "researcher";
  if (!state.planReady) return "planner";
  if (!state.implementCompleted) return "implementer";
  if (state.reviewFixPending) return "implementer fix";
  if (state.reviewRereviewPending) return "reviewer re-review";
  if (!state.reviewApproved) return "reviewer";
  return "";
}

function extractStageCall(code) {
  const m = /\btools\.pipeline_stage\s*\(\s*\{[\s\S]{0,900}?\bstage\s*:\s*["'](init|researcher|planner|implementer|reviewer)["']/.exec(String(code || ""));
  return m ? m[1] : "";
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
            const stage = String(input?.stage || "");
            if (!STAGES.includes(stage)) throw new Error("Unknown pipeline stage: " + stage);
            if (!String(input?.prompt || "").trim()) throw new Error("STAGE_PROMPT_REQUIRED: Provide the non-empty dynamic stage prompt for " + stage + ".");
            const sid = context?.sessionID;
            const state = getState(sid);
            validateStagePreconditions(state, stage, input);
            const run = await runStage(ctx, { stage, prompt: String(input?.prompt || ""), resetTimings: Boolean(input?.resetTimings) }, context || {});
            recordStageResult(state, stage, input, run);
            return { content: run.result };
          }
        });
      });
      if (reg) disposers.push(reg);
    }

    if (ctx && typeof ctx.tool?.hook === "function") {
      const beforeReg = await ctx.tool.hook("execute.before", async (event) => {
        try {
          if (!event || event.agent !== "pipeline" || !event.sessionID) return;
          const state = getState(event.sessionID);
          if (event.tool === "execute") {
            const code = String(event.input?.code || "");
            const usesPipelineStage = /\btools\.pipeline_stage\s*\(/.test(code);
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
            const next = nextRequiredAction(state);
            if (!stageCall && next && !/question$/i.test(next)) {
              const branchAllowed = /(?:git\s+(?:checkout\s+-b|branch\s+--list|check-ref-format|branch\s+--show-current|rev-parse)|hg\s+(?:branch|branches|root))/.test(code);
              const utilAllowed = /tools\.shell\s*\(\s*\{\s*command\s*:\s*["'`]pwd/.test(code);
              if (!branchAllowed && !utilAllowed) {
                throw new Error("NEXT_STAGE_REQUIRED: Next required pipeline step is " + next + ". Do not fabricate a Stage Summary or skip stages. Run it via tools.pipeline_stage({ stage: ..., prompt: ..., resetTimings: false }) or its required question first, then continue.");
              }
            }
          }
          if (event.tool === "question") {
            const questions = event.input?.questions;
            if (state.initPreferencesPending && !state.initPreferencesAsked) {
              if (!questionHasTestsPolicy(questions)) {
                throw new Error("INIT_PREFERENCES_REQUIRED: The Plan Preference Questions question must include the Tests policy (Yes/No) along with Logging, Documentation, Commit strategy, and Methodology.");
              }
            }
            if (state.initArchitecturePending && !state.initArchitectureAsked) {
              if (!questionHasArchitectureQuestion(questions)) {
                throw new Error("INIT_ARCHITECTURE_QUESTION_REQUIRED: The Init Clarification Gate question must include the aif-architecture questions with options: base pattern (Layered Architecture, Structured Modules, Explicit Architecture, Microservices) plus applicable variant/style/alignment policy; never choose architecture silently.");
              }
            }
            if (state.initContradictionPending && !state.initContradictionAsked) {
              if (!questionHasContradictionQuestion(questions)) {
                throw new Error("INIT_CONTRADICTION_QUESTION_REQUIRED: The question must quote the context contradictions and offer resolution options (align implementation to the selected architecture and update DESCRIPTION/RULES, simplify/replace architecture to match DESCRIPTION, revise architecture choice).");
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

      const afterReg = await ctx.tool.hook("execute.after", (event) => {
        try {
          if (!event || event.agent !== "pipeline" || !event.sessionID || event.status !== "completed") return;
          const state = getState(event.sessionID);
          if (event.tool === "question") {
            const questions = event.input?.questions;
            const answerText = resultText(event.result);
            if (state.initPreferencesPending && !state.initPreferencesAsked && questionHasTestsPolicy(questions)) {
              state.initPreferencesAsked = true;
            }
            if (state.initArchitecturePending && !state.initArchitectureAsked && questionHasArchitectureQuestion(questions)) {
              state.initArchitectureAsked = true;
            }
            if (state.initContradictionPending && !state.initContradictionAsked && questionHasContradictionQuestion(questions)) {
              state.initContradictionAsked = true;
            }
            if (isResearchQuestion(questions)) {
              const decision = selectedResearchDecision(answerText);
              if (decision) state.researchDecision = decision;
            }
            if (isCommitGateQuestion(questions)) {
              const answers = selectedAnswers(answerText);
              const positive = answers.some(a => /^(Approve|Yes|Commit|Proceed|Confirm)\b/i.test(a) && !/(Cancel|Reject|No\b|Do not|Don't|Decline)/i.test(a));
              if (positive) state.commitApproved = true;
            }
          }
        } catch (e) {}
      });
      if (afterReg) disposers.push(afterReg);
    }

    if (ctx && typeof ctx.permission?.hook === "function") {
      const permReg = await ctx.permission.hook("evaluate", (event) => {
        try {
          if (!event || event.agent !== "pipeline" || !event.sessionID) return;
          if (event.action !== "shell") return;
          const state = getState(event.sessionID);
          const resources = Array.isArray(event.resources) ? event.resources.map(String) : [];
          for (const cmd of resources) {
            if (/\b(git|hg)\s+push\b/.test(cmd)) {
              event.effect = "deny";
              event.message = "PUSH_FORBIDDEN: The pipeline must never push.";
              return;
            }
            if (/\b(git|hg)\s+(add|commit|amend)\b/.test(cmd) && !state.commitApproved) {
              event.effect = "deny";
              event.message = "COMMIT_APPROVAL_REQUIRED: Ask the user the Commit Gate question and receive explicit approval before staging or committing files.";
              return;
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
