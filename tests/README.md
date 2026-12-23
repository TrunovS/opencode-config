# OpenCode pipeline regression tests

Fast, model-free tests for the pipeline prompts, stage runner, and summary guard plugin.

Run from the OpenCode config directory:

```bash
cd ~/.config/opencode
node --test tests/*.test.mjs
```

Covers:

- `plugin-summary-guard.test.mjs` — automatic Stage Summary enforcement, including after compaction when the original tool result is gone.
- `stage-runner.test.mjs` — `STAGE:` output, directive, absolute report links, Work Log inclusion, planner fallback and gate-line stripping, researcher canonical artifact wrapper, missing-research/missing-summary fallbacks, all stages.
- `prompt-contracts.test.mjs` — critical pipeline rules: Stage Summary once per run, research always asks the user, init READY/APPLY_ANSWERS completeness gate, VCS-agnostic git/hg branch flow, commit approval gate, researcher websearch/canonical artifact constraints, planner no-hash rule, and Code Mode guards.