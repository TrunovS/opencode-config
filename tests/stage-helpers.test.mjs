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
  compactConfig,
  extractResearchClarification,
  validateResearchClarificationQuestion,
  describeResearchClarification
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
  const facts = summarizeReviewFacts({ branch: "feature/x", statusLines: ["?? src/a.cpp", "A  CMakeLists.txt"], changedFiles: ["src/a.cpp", "CMakeLists.txt", "README.md"], planFiles: ["src/a.cpp"], ignore: { stableIgnored: [] }, verifyScript: ".opencode/pipeline/pipeline-verify.mjs", vcsStatusError: "abort: .hgignore: invalid pattern (relre): *.o" });
  assert.deepEqual(facts.unplannedFiles, ["CMakeLists.txt", "README.md"]);
  assert.match(facts.vcsStatusError, /invalid pattern/);
  const plan = "## Files to Create/Modify\n- `CMakeLists.txt` create\n- `src/main.cpp` create\n\n## Verification Commands\n```sh\ncmake\n```\n";
  assert.deepEqual(extractPlanFileList(plan).sort(), ["CMakeLists.txt", "src/main.cpp"]);
});


test("stage helpers extract and validate research clarification options and open questions", () => {
  const summary = "- Options: 3 — A: obfuscxx via CMake FetchContent (C++20, recommended); B: obfuscxx vendored offline; C: alternative libs (ADVobfuscator/Obfuscate)\n- Open Questions: 2 — FetchContent vs vendored; secret as string vs byte array";
  const clar = extractResearchClarification(summary, "");
  assert.equal(clar.options.length, 3);
  assert.equal(clar.openQuestions.length, 2);
  assert.equal(clar.needsClarification, true);
  assert.match(describeResearchClarification(clar), /Options: A: obfuscxx/);
  assert.match(describeResearchClarification(clar), /Open Questions: FetchContent vs vendored/);
  const goodQuestion = [{
    header: "Research clarification",
    question: "Choose A: obfuscxx via CMake FetchContent (C++20, recommended); B: obfuscxx vendored offline; C: alternative libs (ADVobfuscator/Obfuscate). Open questions: FetchContent vs vendored; secret as string vs byte array?",
    options: [{ label: "A: obfuscxx via CMake FetchContent (C++20, recommended)" }, { label: "B: obfuscxx vendored offline" }]
  }];
  assert.deepEqual(validateResearchClarificationQuestion(goodQuestion, clar), { ok: true, missing: [] });
  const badQuestion = [{ header: "Research clarification", question: "Pick one", options: [{ label: "A" }] }];
  const bad = validateResearchClarificationQuestion(badQuestion, clar);
  assert.equal(bad.ok, false);
  assert.ok(bad.missing.length >= 5);
  // artifact fallback when summary lacks Options/Open Questions lines
  const artifact = "# Research\n\n## Options for User Decision\n1. First option\n2. Second option\n\n## Open Technical Questions\n1. Which item?\n\n## Sources\n- x\n";
  const fromArtifact = extractResearchClarification("", artifact);
  assert.deepEqual(fromArtifact.options, ["First option", "Second option"]);
  assert.deepEqual(fromArtifact.openQuestions, ["Which item?"]);
  assert.equal(fromArtifact.needsClarification, true);
  // no options/questions => no gate
  const plain = extractResearchClarification("- Options: None\n- Open Questions: None", "");
  assert.equal(plain.needsClarification, false);
  assert.equal(extractResearchClarification("- Options: 1 — Only A", "").needsClarification, false);
  // open questions alone trigger the gate
  assert.equal(extractResearchClarification("- Open Questions: 1 — Which runtime?", "").needsClarification, true);
});

test("stage helpers parse comma-numbered research options", () => {
  const summary = "- Options: 3 — 1) manual argv loop in main.cpp (recommended), 2) getopt_long, 3) CLI11 library\n- Open Questions: 2 — accept --name=Alice equals form too?; missing --name value → error or default?";
  const clar = extractResearchClarification(summary, "");
  assert.deepEqual(clar.options, ["manual argv loop in main.cpp (recommended)", "getopt_long", "CLI11 library"]);
  assert.deepEqual(clar.openQuestions, ["accept --name=Alice equals form too?", "missing --name value → error or default?"]);
  assert.equal(clar.needsClarification, true);
});
