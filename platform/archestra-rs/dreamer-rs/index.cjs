"use strict";

const { loadNativeBinding, wrapSync } = require("@archestra/napi-loader");

const nativeBinding = loadNativeBinding({
  dir: __dirname,
  crateName: "dreamer_rs",
  packageName: "@archestra/dreamer-rs",
});

// explicit per-name assignment so Node's cjs-module-lexer exposes each as a
// named ESM export (consumers do `import { minerPrompt } from ...`)
module.exports.readClaudeCodeSession = wrapSync(nativeBinding, "readClaudeCodeSession");
module.exports.sessionPieces = wrapSync(nativeBinding, "sessionPieces");
module.exports.minerPlan = wrapSync(nativeBinding, "minerPlan");
module.exports.defaultThresholds = wrapSync(nativeBinding, "defaultThresholds");
module.exports.minerPrompt = wrapSync(nativeBinding, "minerPrompt");
module.exports.parseMinerAnswer = wrapSync(nativeBinding, "parseMinerAnswer");
module.exports.recordEntries = wrapSync(nativeBinding, "recordEntries");
module.exports.lanesPlan = wrapSync(nativeBinding, "lanesPlan");
module.exports.lanesReconcile = wrapSync(nativeBinding, "lanesReconcile");
module.exports.grouperStart = wrapSync(nativeBinding, "grouperStart");
module.exports.grouperNextCall = wrapSync(nativeBinding, "grouperNextCall");
module.exports.grouperApply = wrapSync(nativeBinding, "grouperApply");
module.exports.grouperFinish = wrapSync(nativeBinding, "grouperFinish");
module.exports.curatorStart = wrapSync(nativeBinding, "curatorStart");
module.exports.curatorNextCalls = wrapSync(nativeBinding, "curatorNextCalls");
module.exports.curatorApply = wrapSync(nativeBinding, "curatorApply");
module.exports.curatorFinish = wrapSync(nativeBinding, "curatorFinish");
module.exports.corpusEvaluate = wrapSync(nativeBinding, "corpusEvaluate");
module.exports.weigh = wrapSync(nativeBinding, "weigh");
module.exports.eligibility = wrapSync(nativeBinding, "eligibility");
module.exports.sinkLedgerNew = wrapSync(nativeBinding, "sinkLedgerNew");
module.exports.sinkResolve = wrapSync(nativeBinding, "sinkResolve");
module.exports.sinkSubmit = wrapSync(nativeBinding, "sinkSubmit");
module.exports.curatorAgentSystemPrompt = wrapSync(nativeBinding, "curatorAgentSystemPrompt");
module.exports.systemPrompt = wrapSync(nativeBinding, "systemPrompt");
module.exports.pipelineVersion = wrapSync(nativeBinding, "pipelineVersion");
module.exports.minerVersion = wrapSync(nativeBinding, "minerVersion");
module.exports.rendererVersion = wrapSync(nativeBinding, "rendererVersion");
