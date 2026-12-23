import fs from "node:fs/promises";
import fss from "node:fs";
import path from "node:path";
import os from "node:os";
import { fileURLToPath, pathToFileURL } from "node:url";

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

export function readConfigFile(rel) {
  return fss.readFileSync(path.join(ROOT, rel), "utf8");
}

function extractStageRunner() {
  const md = readConfigFile("agents/pipeline.md");
  const start = md.indexOf("  ```js\n");
  if (start < 0) throw new Error("stage runner block not found");
  const bodyStart = start + "  ```js\n".length;
  const end = md.indexOf("  ```", bodyStart);
  if (end < 0) throw new Error("stage runner end fence not found");
  return md.slice(bodyStart, end).split("\n").map(line => line.startsWith("  ") ? line.slice(2) : line).join("\n");
}

export async function makeWorkdir(files = {}) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "oc-pipeline-test-"));
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(dir, rel);
    await fs.mkdir(path.dirname(full), { recursive: true });
    await fs.writeFile(full, content);
  }
  return dir;
}

export async function runStage({ stage, agentText, files = {}, workdir, fail = {} }) {
  const dir = workdir || await makeWorkdir(files);
  if (workdir) {
    for (const [rel, content] of Object.entries(files)) {
      const full = path.join(dir, rel);
      await fs.mkdir(path.dirname(full), { recursive: true });
      await fs.writeFile(full, content);
    }
  }
  const runner = extractStageRunner().replace('const stage = "<AGENT_NAME>";', "const stage = " + JSON.stringify(stage) + ";");
  const testFile = path.join(dir, "stage-runner.test-" + Math.random().toString(36).slice(2) + ".mjs");
  const prelude = `import fs from "node:fs/promises";
import path from "node:path";
const WORKDIR = ${JSON.stringify(dir)};
const FAIL = ${JSON.stringify(fail)};
const ARTIFACT_SUFFIX = ${JSON.stringify(".opencode/pipeline/pipeline-" + stage + ".md")};
const resolve = (p) => path.isAbsolute(p) ? p : path.join(WORKDIR, p);
const finalText = ${JSON.stringify(agentText)};
const Bun = {
  file(p) {
    const full = resolve(p);
    return {
      exists: async () => {
        if (FAIL.timingsRead && p.endsWith("pipeline-timings.json")) throw new Error("Permission.DeclinedError");
        if (FAIL.researchCheck && p.endsWith(".ai-factory/RESEARCH.md")) throw new Error("Permission.DeclinedError");
        try { await fs.access(full); return true; } catch { return false; }
      },
      text: async () => await fs.readFile(full, "utf8"),
      delete: async () => await fs.rm(full, { force: true })
    };
  },
  write: async (p, content) => {
    if (FAIL.artifactWrite && p.endsWith(ARTIFACT_SUFFIX)) throw new Error("Permission.DeclinedError");
    const full = resolve(p); await fs.mkdir(path.dirname(full), { recursive: true }); await fs.writeFile(full, content);
  }
};
const tools = { shell: async ({ command }) => {
  if (FAIL.pwd && command === "pwd") throw new Error("Permission.DeclinedError");
  return { output: command === "pwd" ? WORKDIR : "", exitCode: 0 };
} };
const agent = async () => finalText;
const logs = [];
const origLog = console.log;
console.log = (...args) => logs.push(args.map(String).join(" "));
async function __run() {
`;
  const postlude = `
}
const out = await __run();
console.log = origLog;
const artifactPath = path.join(WORKDIR, ".opencode/pipeline/pipeline-" + ${JSON.stringify(stage)} + ".md");
const artifact = await fs.readFile(artifactPath, "utf8").catch(() => null);
export { out, logs, artifact };
`;
  await fs.writeFile(testFile, prelude + runner + postlude);
  // import with cache-busting query so repeated calls re-run the script
  const mod = await import(pathToFileURL(testFile).href + "?t=" + Date.now() + Math.random());
  return { workdir: dir, ...mod };
}

export async function cleanup(dir) {
  await fs.rm(dir, { recursive: true, force: true });
}
export function loadInitContextHelper() {
  const runner = extractStageRunner();
  const start = runner.indexOf("const summaryStart");
  const end = runner.indexOf("\nconst started = Date.now();");
  if (start < 0 || end < 0) throw new Error("initContext helper block not found");
  const code = runner.slice(start, end);
  return new Function(code + "\nreturn initContext;")();
}