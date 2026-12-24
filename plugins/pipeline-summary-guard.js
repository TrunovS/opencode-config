// Stage Summaries are now written deterministically by pipeline-controller to
// .opencode/pipeline/pipeline-<stage>-summary.md and returned in the STAGE result.
// This plugin is intentionally a no-op kept only so existing configs/loaders do not
// fail on a missing plugin file.
const PipelineSummaryGuard = async () => async () => {};

export default { id: "pipeline-summary-guard", server: PipelineSummaryGuard, setup: PipelineSummaryGuard };
