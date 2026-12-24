// execute call MUST include timeout: 3600000
const stage = "<AGENT_NAME>";
const resetTimings = false; // set true ONLY for the first init execute of a new task
const base = ".opencode/pipeline/";
const artifact = base + "pipeline-" + stage + ".md";
const timingsPath = base + "pipeline-timings.json";
const read = async (name) => {
  const p = base + "pipeline-" + name + ".md";
  if (!(await Bun.file(p).exists())) throw new Error("Missing stage artifact: " + p);
  return await Bun.file(p).text();
};
const researchReport = async () => {
  const p = ".ai-factory/RESEARCH.md";
  if (!(await Bun.file(p).exists())) throw new Error("Missing research artifact: " + p);
  return await Bun.file(p).text();
};
const researchContext = async () => {
  const text = await researchReport();
  const m = /<!-- aif:active-summary:start -->([\s\S]*?)<!-- aif:active-summary:end -->/.exec(text);
  if (!m) throw new Error("RESEARCH.md is missing aif Active Summary markers");
  const normalized = m[1].replace(/<!--[\s\S]*?-->/g, "").split(/\r?\n/).map(line => line.replace(/[ \t]+$/, "")).join("\n").replace(/\n+$/, "") + "\n";
  const tmp = base + "research-active-summary.txt";
  await Bun.write(tmp, normalized);
  const res = await tools.shell({ command: "shasum -a 256 " + tmp });
  try { await Bun.file(tmp).delete(); } catch (e) {}
  const sha = String((res && res.output) || "").trim().split(/\s+/)[0];
  if (!/^[0-9a-f]{64}$/i.test(sha)) throw new Error("Could not compute research Active Summary SHA256: " + String((res && res.output) || ""));
  const updated = ((text.match(/^Updated:\s*(.*)$/m) || [])[1] || "").trim();
  return { sha256: sha, updated: updated, summary: normalized };
};
const summaryStart = /(?:^|\n)[ \t]*(?:[-*+][ \t]+)?(?:#{1,6}[ \t]*)?(?:\*\*|__)?(?:\d+[.)][ \t]*)?STAGE SUMMARY\b(?:\*\*|__)?[ \t]*:?[ \t]*(?:\*\*|__)?[ \t]*:?[ \t]*(?:\n|$)/i;
const workLogStart = /(?:^|\n)[ \t]*(?:[-*+][ \t]+)?(?:#{1,6}[ \t]*)?(?:\*\*|__)?(?:\d+[.)][ \t]*)?WORK\s+LOG\b[^\n]*(?:\n|$)/i;
const beforeSummary = (text) => {
  const m = summaryStart.exec(text);
  return (m ? text.slice(0, m.index) : text).trim();
};
const stripWorkLog = (text) => {
  const m = workLogStart.exec(text);
  return (m ? text.slice(0, m.index) : text).trim();
};
const report = (text) => stripWorkLog(beforeSummary(text));
const planContract = (text) => report(text);
const initContext = (text) => {
  const t = stripWorkLog(beforeSummary(text));
  const m = /(?:^|\n)[ \t]*(?:#{1,6}[ \t]*)?(?:\*\*)?Effective Context Summary\b[\s\S]*$/i.exec(t);
  let s = (m ? m[0] : t).trim();
  s = s.split(/\n[ \t]*(?:#{1,6}[ \t]*)?(?:\*\*)?(?:VCS\s*&\s*Branch Assessment|STAGE SUMMARY|WORK LOG)\b/i)[0];
  return s.trim();
};
const started = Date.now();
const startedEpochSeconds = Math.floor(started / 1000);
console.log("=== [" + stage + "] start ===");
const removeStageFile = async (p) => {
  try {
    if (await Bun.file(p).exists()) await Bun.file(p).delete();
  } catch (e) {
    console.log("RESET_CLEANUP_WARNING: " + String((e && e.message) || e));
  }
};
if (resetTimings) {
  for (const name of ["init", "researcher", "planner", "implementer", "reviewer"]) {
    await removeStageFile(base + "pipeline-" + name + ".md");
  }
  await removeStageFile(timingsPath);
}
const prompt = "<short dynamic prompt; use await read(...) / researchReport() / initContext / planContract / report for prior stage artifacts; interpolate startedEpochSeconds for implementer prompts>";
const result = await agent(prompt, { agent: stage });
let text = typeof result === "string" ? result : JSON.stringify(result);
if (stage === "planner") {
  try {
    if (await Bun.file(".ai-factory/PLAN.md").exists()) {
      const planText = await Bun.file(".ai-factory/PLAN.md").text();
      if (summaryStart.test(planText)) {
        console.log(summaryStart.test(text) ? "PLANNER_PLAN_ARTIFACT: using .ai-factory/PLAN.md" : "PLANNER_PLAN_FALLBACK: using .ai-factory/PLAN.md");
        text = planText;
      }
    }
  } catch (e) {
    console.log("PLANNER_PLAN_FALLBACK_FAILED: " + String((e && e.message) || e));
  }
}
let projectRoot = "";
for (let attempt = 0; attempt < 2 && !projectRoot; attempt++) {
  try {
    const cwdRes = await tools.shell({ command: "pwd" });
    const candidate = String((cwdRes && cwdRes.output) || "").trim();
    if (candidate.startsWith("/")) projectRoot = candidate;
  } catch (e) {
    if (attempt === 1) console.log("REPORT_PATH_ABS_FAILED: " + String((e && e.message) || e));
  }
}
const rootPrefix = projectRoot && projectRoot.startsWith("/") ? projectRoot.replace(/\/+$/, "") + "/" : "";
const absArtifact = rootPrefix ? rootPrefix + artifact : artifact;
let artifactContent = text;
if (stage === "researcher") {
  const researchPath = ".ai-factory/RESEARCH.md";
  let researchExists = false;
  try {
    researchExists = await Bun.file(researchPath).exists();
  } catch (e) {
    console.log("RESEARCH_ARTIFACT_CHECK_FAILED: " + String((e && e.message) || e));
  }
  if (researchExists) {
    const absResearch = rootPrefix ? rootPrefix + researchPath : researchPath;
    console.log("RESEARCH_ARTIFACT: " + researchPath);
    artifactContent = "**Full research report:** [" + researchPath + "](" + absResearch + ")\n\n" + text;
  } else {
    console.log("RESEARCH_ARTIFACT_MISSING: " + researchPath);
    artifactContent = "**Full research report:** missing (`" + researchPath + "` was not written)\n\n" + text;
  }
}
try {
  await Bun.write(artifact, artifactContent);
} catch (e) {
  console.log("ARTIFACT_WRITE_FAILED: " + String((e && e.message) || e));
}
const elapsedSeconds = Math.round((Date.now() - started) / 1000);
const duration = elapsedSeconds < 60 ? elapsedSeconds + "s" : Math.floor(elapsedSeconds / 60) + "m " + (elapsedSeconds % 60) + "s";
let timings = [];
try {
  if (!resetTimings && (await Bun.file(timingsPath).exists())) {
    timings = JSON.parse(await Bun.file(timingsPath).text());
    if (!Array.isArray(timings)) timings = [];
  }
} catch (e) {
  timings = [];
  console.log("TIMINGS_READ_FAILED: " + String((e && e.message) || e));
}
const seen = timings.filter(t => t.stage === stage).length;
timings.push({ stage: stage, label: seen ? stage + " #" + (seen + 1) : stage, elapsedSeconds: elapsedSeconds, duration: duration });
try {
  await Bun.write(timingsPath, JSON.stringify(timings));
} catch (e) {
  console.log("TIMINGS_WRITE_FAILED: " + String((e && e.message) || e));
}
const summaryMatch = summaryStart.exec(text);
let summaryBody = "";
let workLogBody = "";
if (summaryMatch) {
  const rest = text.slice(summaryMatch.index + summaryMatch[0].length);
  const work = workLogStart.exec(rest);
  summaryBody = (work ? rest.slice(0, work.index) : rest).trim();
  if (work) workLogBody = rest.slice(work.index + work[0].length).trim();
} else {
  console.log("STAGE_SUMMARY_MISSING: using clean missing-summary fallback");
  summaryBody = "(STAGE SUMMARY missing from stage result; see full report)";
  const work = workLogStart.exec(text);
  if (work) workLogBody = text.slice(work.index + work[0].length).trim();
}
if (!summaryBody) summaryBody = "(STAGE SUMMARY missing from stage result; see full report)";
workLogBody = workLogBody.replace(/<system-conclusion>[\s\S]*$/i, "").trim();
if (stage === "planner" && workLogBody) {
  workLogBody = workLogBody.replace(/(?:^|\n)[ \t]*(?:[*`_]*)?PLAN_(?:READY|BLOCKED)\b[^\n]*\s*$/i, "").trim();
}
console.log("=== [" + stage + "] done in " + duration + " | artifact: " + artifact + " ===");
const header = "### [" + stage + "] Stage Summary\n\n**Duration:** " + duration + "\n**Full report:** [" + artifact + "](" + absArtifact + ")";
const workLogSection = workLogBody ? workLogBody : "_(WORK LOG missing from stage result; see full report)_";
const summary = header + "\n\n" + summaryBody + "\n\n**Work Log**\n\n" + workLogSection;
const directive = "ORCHESTRATOR DIRECTIVE: In your next assistant message, you MUST write the Stage Summary below VERBATIM as visible Markdown text BEFORE any question or execute call; never call a tool with empty text. Do not include this directive line in the copied summary.";
return "STAGE: " + stage + " | elapsedSeconds=" + elapsedSeconds + " | duration=" + duration + "\n" + directive + "\n\n" + summary;

