import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import {
  REQUIRED_FILES,
  normalizeAnswers,
  generateDocs,
  mergeIgnoreContent,
  buildAssessReport,
  buildApplyReport,
  isInitializedReady,
  detectContextContradictions,
  runAssess,
  runApply
} from "../lib/init-engine.js";

function answersFixture() {
  return [
    { header: "aif setup", question: "aif setup — UI language, artifact language, keep files", answer: "en/en/keep (Recommended)" },
    { header: "Architecture", question: "Base architecture pattern for this project?", answer: "Layered Architecture (Recommended)" },
    { header: "Tests policy", question: "Write tests for this project?", answer: "No — skip tests" },
    { header: "Logging", question: "Logging level?", answer: "Verbose (Recommended)" },
    { header: "Documentation", question: "Documentation policy?", answer: "No" },
    { header: "Commit strategy", question: "Commit strategy?", answer: "Single commit (Recommended)" },
    { header: "Methodology", question: "Development methodology?", answer: "Implementation-first (Recommended)" },
    { header: "Branch", question: "Create branch?", answer: "Create feature/simple-demo (Recommended)" }
  ];
}

test("init engine normalizes answers and prompt fallbacks", () => {
  const a = normalizeAnswers(answersFixture(), "", { goal: "Create a simple C++17 CMake hello-world executable." });
  assert.equal(a.pattern, "layers");
  assert.equal(a.patternDef.name, "Layered Architecture");
  assert.equal(a.language.ui, "en");
  assert.equal(a.language.artifacts, "en");
  assert.equal(a.tests, "No");
  assert.equal(a.logging, "Verbose (Recommended)");
  assert.equal(a.docs, "No");
  assert.equal(a.methodology, "Implementation-first (Recommended)");
  const fromPrompt = normalizeAnswers([], "Mode: APPLY_ANSWERS. base pattern = Structured Modules (structured-layers); stack = C++17 CMake; tests = Yes; logging = Standard; docs = No; commit = Incremental; methodology = TDD; TDD granularity = Task-based", { goal: "Build a structured tool" });
  assert.equal(fromPrompt.pattern, "structured");
  assert.equal(fromPrompt.tests, "Yes");
  assert.equal(fromPrompt.methodology, "TDD");
  assert.equal(fromPrompt.tdd, "Task-based");
});

test("init engine language answers: Same as UI inherits UI code instead of parsing 'as'", () => {
  const separate = [
    { header: "aif setup", question: "What UI language should I use for communication during this /aif run?", answer: "English (en)" },
    { header: "aif setup", question: "What artifact language should I use for generated files?", answer: "Same as language.ui (Recommended)" },
    { header: "aif setup", question: "How should generated files be handled?", answer: "Keep files as generated (Recommended)" }
  ];
  const a = normalizeAnswers(separate, "", { goal: "Demo" });
  assert.equal(a.language.ui, "en");
  assert.equal(a.language.artifacts, "en");
  const ru = normalizeAnswers([
    { header: "aif setup", question: "What UI language should I use for communication?", answer: "Russian (ru)" },
    { header: "aif setup", question: "What artifact language should I use for generated files?", answer: "Same as language.ui (Recommended)" }
  ], "", { goal: "Demo" });
  assert.equal(ru.language.ui, "ru");
  assert.equal(ru.language.artifacts, "ru");
  const explicitArt = normalizeAnswers([
    { header: "aif setup", question: "What UI language should I use for communication?", answer: "English (en)" },
    { header: "aif setup", question: "What artifact language should I use for generated files?", answer: "Russian (ru)" }
  ], "", { goal: "Demo" });
  assert.equal(explicitArt.language.ui, "en");
  assert.equal(explicitArt.language.artifacts, "ru");
});

test("init engine generates consistent minimal docs for selected architecture", () => {
  const answers = normalizeAnswers(answersFixture(), "", { goal: "Create a simple C++17 CMake hello-world executable." });
  const preflight = { vcs: "git", branch: "feature/demo", suggestedBranch: "feature/demo" };
  const docs = generateDocs(answers, preflight);
  for (const f of [".ai-factory/ARCHITECTURE.md", ".ai-factory/DESCRIPTION.md", ".ai-factory/RULES.md", ".ai-factory/rules/base.md", "AGENTS.md"]) {
    assert.ok(docs[f] && docs[f].length > 100, "generated " + f);
  }
  assert.match(docs[".ai-factory/ARCHITECTURE.md"], /# Architecture: Layered Architecture/);
  assert.match(docs[".ai-factory/ARCHITECTURE.md"], /## Folder Structure/);
  assert.match(docs[".ai-factory/ARCHITECTURE.md"], /## Anti-Patterns/);
  assert.match(docs[".ai-factory/ARCHITECTURE.md"], /illustrative/);
  assert.match(docs[".ai-factory/DESCRIPTION.md"], /Layered Architecture/);
  assert.match(docs[".ai-factory/RULES.md"], /Layered Architecture/);
  assert.match(docs["AGENTS.md"], /feature\/demo/);
});

test("init engine ignore merge uses .ai-factory/* and removes directory-level ignore", () => {
  const fresh = mergeIgnoreContent(null, "git");
  assert.ok(fresh.includes(".ai-factory/*"));
  assert.ok(!fresh.split("\n").includes(".ai-factory/"));
  assert.ok(fresh.includes("!.ai-factory/rules/**"));
  const existing = ".opencode/\n.ai-factory/\n# keep me\nbuild/\n";
  const merged = mergeIgnoreContent(existing, "git");
  const lines = merged.split("\n");
  assert.ok(!lines.includes(".ai-factory/"));
  assert.ok(lines.includes(".ai-factory/*"));
  assert.ok(lines.includes("!.ai-factory/ARCHITECTURE.md"));
  assert.ok(lines.includes("# keep me"));
  assert.ok(lines.includes("build/"));
  const hg = mergeIgnoreContent(null, "hg");
  assert.ok(hg.includes("^\\.opencode/"));
});

test("init engine builds complete deterministic ASSESS and APPLY reports", () => {
  const preflight = {
    projectRoot: "/tmp/demo",
    vcs: "git",
    branch: "main",
    tree: "clean",
    suggestedBranch: "feature/demo",
    missingRequired: [...REQUIRED_FILES],
    requiredFiles: Object.fromEntries(REQUIRED_FILES.map((f) => [f, false])),
    ignoreFileExists: false
  };
  const assess = buildAssessReport(preflight, { installed: true });
  assert.match(assess, /INIT_STATUS: NEEDS_INPUT/);
  assert.match(assess, /Status: INIT_STATUS: NEEDS_INPUT/);
  assert.match(assess, /Tests policy:/);
  assert.match(assess, /Layered Architecture \(layers\)/);
  assert.match(assess, /Structured Modules \(structured\)/);
  assert.match(assess, /Branch question: Repository is on branch main/);
  assert.match(assess, /skill templates only/);
  const answers = normalizeAnswers(answersFixture(), "", { goal: "Create a simple C++17 CMake hello-world executable." });
  const apply = buildApplyReport(answers, { ...preflight, branch: "feature/demo", ignoreFileExists: true }, { ignoreNote: "stableIgnored=none; workingIgnored=all" });
  assert.match(apply, /INIT_STATUS: READY/);
  assert.match(apply, /Status: INIT_STATUS: READY/);
  assert.match(apply, /Stable|staged only/i);
  assert.match(apply, /\.ai-factory\/ARCHITECTURE\.md/);
  assert.match(apply, /Contradiction Check: None/);
});

test("init engine runApply generates, stages, and verifies context files without force-add", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "oc-init-engine-test-"));
  try {
    await fs.writeFile(path.join(root, "README.md"), "# Demo\n");
    execFileSync("git", ["init", "-q", "-b", "main"], { cwd: root });
    execFileSync("git", ["add", "README.md"], { cwd: root });
    execFileSync("git", ["-c", "user.name=T", "-c", "user.email=t@example.test", "commit", "-q", "-m", "init"], { cwd: root });
    const aifDir = path.join(root, ".opencode/skills/aif");
    const refDir = path.join(aifDir, "references");
    await fs.mkdir(refDir, { recursive: true });
    await fs.writeFile(path.join(aifDir, "SKILL.md"), "# aif\n", "utf8");
    await fs.writeFile(path.join(refDir, "config-template.yaml"), "language:\n  ui: en\n  artifacts: en\n  technical_terms: keep\nrules:\n  base: .ai-factory/rules/base.md\ngit:\n  branch_prefix: feature/\n", "utf8");
    await fs.writeFile(path.join(refDir, "update-config.mjs"), "import fs from 'node:fs'; const a=process.argv; const t=a[a.indexOf('--template')+1]; const target=a[a.indexOf('--target')+1]; fs.copyFileSync(t,target);\n", "utf8");
    const preflight = {
      projectRoot: root,
      vcs: "git",
      branch: "feature/demo",
      tree: "clean",
      suggestedBranch: "feature/demo",
      skillPaths: { aif: path.join(aifDir, "SKILL.md") },
      ignorePlan: { file: ".gitignore", appendLines: [".opencode/", ".ai-factory/*"], removeLines: [] }
    };
    const res = await runApply(root, {
      projectRoot: root,
      prompt: "Mode: APPLY_ANSWERS. base pattern = Layered Architecture (layers); tests = No; logging = Verbose; docs = No; methodology = Implementation-first.",
      answers: answersFixture(),
      goal: "Create a simple C++17 CMake hello-world executable.",
      preflight
    });
    assert.equal(res.status, "READY");
    assert.match(res.report, /INIT_STATUS: READY/);
    for (const f of REQUIRED_FILES) assert.ok((await fs.stat(path.join(root, f))).isFile(), "exists " + f);
    const ignore = await fs.readFile(path.join(root, ".gitignore"), "utf8");
    assert.ok(ignore.includes(".ai-factory/*"));
    assert.ok(!ignore.split("\n").includes(".ai-factory/"));
    const status = execFileSync("git", ["status", "--short"], { cwd: root, encoding: "utf8" });
    for (const f of REQUIRED_FILES) assert.match(status, new RegExp("A  " + f.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
    assert.match(status, /A  \.gitignore/);
    assert.match(res.report, /stableIgnored=none; workingIgnored=all/);
  } finally { await fs.rm(root, { recursive: true, force: true }); }
});

test("init engine detects initialized stable projects and returns READY with complete task questions", async () => {
  const requiredFiles = Object.fromEntries(REQUIRED_FILES.map((f) => [f, true]));
  const readyPreflight = {
    projectRoot: "/tmp/existing-project",
    vcs: "git",
    branch: "main",
    tree: "clean",
    suggestedBranch: "feature/new-task",
    requiredFiles,
    missingRequired: [],
    skillsInstalled: true,
    skillPaths: { aif: "/tmp/existing-project/.opencode/skills/aif/SKILL.md" },
    ignoreFileExists: true,
    ignorePlan: { file: ".gitignore", exists: true, missingLines: [], appendLines: [], removeLines: [] },
    workingIgnored: { ".opencode/": true, ".ai-factory/PLAN.md": true, ".ai-factory/RESEARCH.md": true },
    stableIgnored: [],
    trackedStable: [...REQUIRED_FILES, ".gitignore"]
  };
  assert.equal(isInitializedReady(readyPreflight), true);
  assert.equal(isInitializedReady({ ...readyPreflight, vcs: "hg", workingIgnored: { ".opencode/": true, ".ai-factory working": true }, stableIgnored: [] }), true);
  assert.equal(isInitializedReady({ ...readyPreflight, skillsInstalled: false }), false);
  assert.equal(isInitializedReady({ ...readyPreflight, ignorePlan: { ...readyPreflight.ignorePlan, missingLines: [".ai-factory/*"] } }), false);
  assert.equal(isInitializedReady({ ...readyPreflight, ignorePlan: { ...readyPreflight.ignorePlan, removeLines: [".ai-factory/"] } }), false);
  assert.equal(isInitializedReady({ ...readyPreflight, trackedStable: REQUIRED_FILES.slice(1) }), false);
  assert.equal(isInitializedReady({ ...readyPreflight, requiredFiles: { ...requiredFiles, [REQUIRED_FILES[0]]: false }, missingRequired: [REQUIRED_FILES[0]] }), false);

  const report = buildAssessReport(readyPreflight, { initializedReady: true });
  assert.match(report, /^INIT_STATUS: READY/);
  assert.match(report, /- Status: INIT_STATUS: READY/);
  assert.match(report, /- Mode: ASSESS_ONLY/);
  assert.match(report, /- Files changed: None/);
  assert.match(report, /- Missing\/Incomplete: None/);
  assert.match(report, /- Architecture Questions: Base architecture pattern: Layered Architecture \(layers\)/);
  assert.match(report, /- Contradictions: None \(existing stable context reused; no re-assessment\)/);
  assert.match(report, /- Questions: .*Tests policy:.*Logging level:.*Documentation policy:.*Commit strategy:.*Development methodology:/);
  assert.match(report, /- Branch question: Repository is on branch main/);
  assert.match(report, /Existing initialized project; required context is present and stable; stable context was not re-read or re-assessed/);
  assert.match(report, /skipped stable context\/skill re-reads and prepared new-task questions only/);

  const root = await fs.mkdtemp(path.join(os.tmpdir(), "oc-init-ready-test-"));
  try {
    const skill = path.join(root, ".opencode/skills/aif/SKILL.md");
    await fs.mkdir(path.dirname(skill), { recursive: true });
    await fs.writeFile(skill, "# aif\n", "utf8");
    const result = await runAssess(root, { preflight: { ...readyPreflight, projectRoot: root } });
    assert.equal(result.status, "READY");
    assert.match(result.report, /^INIT_STATUS: READY/);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("init engine deterministically detects context contradictions and reports NEEDS_INPUT", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "oc-init-contradiction-test-"));
  try {
    await fs.mkdir(path.join(root, ".ai-factory/rules"), { recursive: true });
    await fs.writeFile(path.join(root, ".ai-factory/ARCHITECTURE.md"), "# Architecture: Layered Architecture\n", "utf8");
    await fs.writeFile(path.join(root, ".ai-factory/DESCRIPTION.md"), "# Project Description\n\n**Pattern:** Layered Architecture\n", "utf8");
    await fs.writeFile(path.join(root, ".ai-factory/RULES.md"), "# Rules\nFollow the Layered Architecture.\n", "utf8");
    await fs.writeFile(path.join(root, ".ai-factory/rules/base.md"), "# Base\nFollow Layered Architecture.\n", "utf8");
    await fs.writeFile(path.join(root, "AGENTS.md"), "# AGENTS\nArchitecture: Layered Architecture\n", "utf8");
    await fs.writeFile(path.join(root, ".ai-factory/config.yaml"), "language:\n  ui: en\n  artifacts: en\nrules:\n  base: .ai-factory/rules/base.md\n", "utf8");
    const answers = { pattern: "layers", patternDef: { name: "Layered Architecture" }, language: { ui: "en", artifacts: "en" } };
    const clean = await detectContextContradictions(root, answers);
    assert.deepEqual(clean, []);
    await fs.writeFile(path.join(root, ".ai-factory/DESCRIPTION.md"), "# Project Description\n\n**Pattern:** Structured Modules\n", "utf8");
    await fs.writeFile(path.join(root, ".ai-factory/config.yaml"), "language:\n  ui: ru\n  artifacts: en\nrules:\n  base: .ai-factory/rules/base.md\n", "utf8");
    const conflicts = await detectContextContradictions(root, answers);
    assert.ok(conflicts.some((c) => /DESCRIPTION\.md Pattern declares Structured Modules but selected architecture is Layered Architecture/.test(c)));
    assert.ok(conflicts.some((c) => /config\.yaml language\.ui=ru vs selected language\.ui=en/.test(c)));
    const report = buildApplyReport(answers, { vcs: "git", branch: "main" }, { contradictions: conflicts, ignoreNote: "stableIgnored=none; workingIgnored=all" });
    assert.match(report, /^INIT_STATUS: NEEDS_INPUT/);
    assert.match(report, /- Status: INIT_STATUS: NEEDS_INPUT/);
    assert.match(report, /- Contradictions: "DESCRIPTION\.md Pattern declares Structured Modules/);
    assert.match(report, /Align implementation to the selected architecture and update DESCRIPTION\/RULES/);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});
