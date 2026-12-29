"use strict";

const { loadNativeBinding, wrapSync } = require("@archestra/napi-loader");

const nativeBinding = loadNativeBinding({
  dir: __dirname,
  crateName: "nocturne_rs",
  packageName: "@archestra/nocturne-rs",
});

// explicit per-name assignment so Node's cjs-module-lexer exposes each as a
// named ESM export (consumers do `import { minerPrompt } from ...`)
module.exports.readClaudeCodeGzipPieces = wrapSync(nativeBinding, "readClaudeCodeGzipPieces");
module.exports.runSeen = wrapSync(nativeBinding, "runSeen");
module.exports.nameEntries = wrapSync(nativeBinding, "nameEntries");
module.exports.minerPlan = wrapSync(nativeBinding, "minerPlan");
module.exports.defaultThresholds = wrapSync(nativeBinding, "defaultThresholds");
module.exports.minerPrompt = wrapSync(nativeBinding, "minerPrompt");
module.exports.minerAnswer = wrapSync(nativeBinding, "minerAnswer");
module.exports.runAdvance = wrapSync(nativeBinding, "runAdvance");
module.exports.curatorPlan = wrapSync(nativeBinding, "curatorPlan");
module.exports.loadInsights = wrapSync(nativeBinding, "loadInsights");
module.exports.standingFeedback = wrapSync(nativeBinding, "standingFeedback");
module.exports.scopeEvidence = wrapSync(nativeBinding, "scopeEvidence");
module.exports.runProposals = wrapSync(nativeBinding, "runProposals");
module.exports.settlePending = wrapSync(nativeBinding, "settlePending");
module.exports.guidance = wrapSync(nativeBinding, "guidance");
module.exports.policyWithRules = wrapSync(nativeBinding, "policyWithRules");
module.exports.history = wrapSync(nativeBinding, "history");
module.exports.excerpt = wrapSync(nativeBinding, "excerpt");
module.exports.curatorDecisions = wrapSync(nativeBinding, "curatorDecisions");
module.exports.decisionSpec = wrapSync(nativeBinding, "decisionSpec");
module.exports.parseDecisionAnswers = wrapSync(nativeBinding, "parseDecisionAnswers");
module.exports.curatorEnd = wrapSync(nativeBinding, "curatorEnd");
module.exports.triagePlan = wrapSync(nativeBinding, "triagePlan");
module.exports.triageSettle = wrapSync(nativeBinding, "triageSettle");
module.exports.scoreAsk = wrapSync(nativeBinding, "scoreAsk");
module.exports.scoreSettle = wrapSync(nativeBinding, "scoreSettle");
module.exports.reviewOrder = wrapSync(nativeBinding, "reviewOrder");
module.exports.curatorTool = wrapSync(nativeBinding, "curatorTool");
module.exports.checkoutIndex = wrapSync(nativeBinding, "checkoutIndex");
module.exports.curatorAgentSystemPrompt = wrapSync(nativeBinding, "curatorAgentSystemPrompt");
module.exports.canonicalRepo = wrapSync(nativeBinding, "canonicalRepo");
module.exports.applyEdits = wrapSync(nativeBinding, "applyEdits");
module.exports.frozenTargetHash = wrapSync(nativeBinding, "frozenTargetHash");
module.exports.sinkPath = wrapSync(nativeBinding, "sinkPath");
module.exports.personAlias = wrapSync(nativeBinding, "personAlias");
module.exports.pipelineVersion = wrapSync(nativeBinding, "pipelineVersion");
module.exports.minerVersion = wrapSync(nativeBinding, "minerVersion");
