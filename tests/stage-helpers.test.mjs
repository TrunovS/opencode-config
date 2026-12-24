import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import {
  extractResearchActive,
  parseVerificationCommands,
  buildVerifyScript,
  buildResearcherBrief,
  buildPlannerBrief,
  summarizeReviewFacts,
  extractPlanFileList,
  compactConfig
} from "../lib/stage-helpers.js";

test("stage helpers extract research metadata and parse verification commands", () => {
  const research = "# Research\nUpdated: 2026-12-24 10:00\n<!-- aif:active-summary:start -->\nTopic: x\nGoal: y\n<!-- aif:active-summary:end -->\n";
  const meta = extractResearchActive(research);
  assert.equal(meta.updated, "2026-12-24 10:00");
  assert.match(meta.sha256, /^[0-9a-f]{64}$/);
  assert.match(meta.summary, /Topic: x/);
  const plan = "## Acceptance\n...\n## Verification Commands\n```sh\ncmake -S . -B build && cmake --build build\n./build/app\n# comment\n$ ./build/app\n```\n## Next\n";
  const cmds = parseVerificationCommands(plan);
  assert.deepEqual(cmds, ["cmake -S . -B build && cmake --build build", "./build/app"]);
  assert.deepEqual(parseVerificationCommands("no block"), []);
});

test("stage helpers build a deterministic verification runner that records pass/fail", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "oc-verify-script-test-"));
  try {
    const script = buildVerifyScript(["printf 'hello\\n'", "test 1 -eq 1"]);
    assert.match(script, /spawnSync/);
    await fs.mkdir(path.join(root, ".opencode/pipeline"), { recursive: true });
    await fs.writeFile(path.join(root, ".opencode/pipeline/pipeline-verify.mjs"), script, "utf8");
    const ok = spawnSync("node", [".opencode/pipeline/pipeline-verify.mjs"], { cwd: root, encoding: "utf8" });
    assert.equal(ok.status, 0, ok.stderr);
    const report = JSON.parse(await fs.readFile(path.join(root, ".opencode/pipeline/verify-report.json"), "utf8"));
    assert.equal(report.ok, true);
    assert.equal(report.results[0].stdout, "hello\n");
    assert.match(ok.stdout, /"ok": true/);
    const bad = buildVerifyScript(["exit 3"]);
    await fs.writeFile(path.join(root, ".opencode/pipeline/pipeline-verify.mjs"), bad, "utf8");
    const fail = spawnSync("node", [".opencode/pipeline/pipeline-verify.mjs"], { cwd: root, encoding: "utf8" });
    assert.equal(fail.status, 1);
    assert.match(fail.stdout, /"exitCode": 3/);
    assert.equal(buildVerifyScript([]), "");
  } finally { await fs.rm(root, { recursive: true, force: true }); }
});

test("stage helpers build compact researcher/planner briefs and review facts", () => {
  const research = "<!-- aif:active-summary:start -->\nTopic: demo\n<!-- aif:active-summary:end -->\n";
  const rb = buildResearcherBrief({ goal: "Goal X", contextFiles: { ".ai-factory/DESCRIPTION.md": "Desc X" }, skillPath: ".opencode/skills/aif-explore/SKILL.md", policyHints: "tests: No" });
  assert.match(rb, /RESEARCHER BRIEF/);
  assert.match(rb, /Goal X/);
  assert.match(rb, /Desc X/);
  assert.match(rb, /aif-explore/);
  const pb = buildPlannerBrief({ goal: "Goal X", contextFiles: { ".ai-factory/ARCHITECTURE.md": "Arch X" }, configYaml: "# comment\ngit:\n  branch_prefix: feature/\n", researchText: research, researchMetadata: extractResearchActive(research), policyHints: "tests: No" });
  assert.match(pb, /PLANNER BRIEF/);
  assert.match(pb, /Source: \.ai-factory\/RESEARCH\.md \(Active Summary, Updated: , SHA256: [0-9a-f]{64}\)/);
  assert.match(pb, /Required Verification Commands block/);
  assert.match(pb, /Arch X/);
  assert.ok(!pb.includes("# comment"));
  assert.match(compactConfig("a: 1\n# c\nb: 2\n"), /a: 1\nb: 2/);
  const facts = summarizeReviewFacts({ branch: "feature/x", statusLines: ["?? src/a.cpp", "A  CMakeLists.txt"], changedFiles: ["src/a.cpp", "CMakeLists.txt", "README.md"], planFiles: ["src/a.cpp"], ignore: { stableIgnored: [] }, verifyScript: ".opencode/pipeline/pipeline-verify.mjs" });
  assert.deepEqual(facts.unplannedFiles, ["CMakeLists.txt", "README.md"]);
  const plan = "## Files to Create/Modify\n- `CMakeLists.txt` create\n- `src/main.cpp` create\n\n## Verification Commands\n```sh\ncmake\n```\n";
  assert.deepEqual(extractPlanFileList(plan).sort(), ["CMakeLists.txt", "src/main.cpp"]);
});
