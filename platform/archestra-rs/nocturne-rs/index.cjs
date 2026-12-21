"use strict";

const { loadNativeBinding, wrapSync } = require("@archestra/napi-loader");

const nativeBinding = loadNativeBinding({
  dir: __dirname,
  crateName: "nocturne_rs",
  packageName: "@archestra/nocturne-rs",
});

// explicit per-name assignment so Node's cjs-module-lexer exposes each as a
// named ESM export (consumers do `import { minerPrompt } from ...`)
module.exports.readClaudeCodeSession = wrapSync(nativeBinding, "readClaudeCodeSession");
module.exports.readClaudeCodeGzipPieces = wrapSync(nativeBinding, "readClaudeCodeGzipPieces");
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
module.exports.grouperConsolidateCall = wrapSync(nativeBinding, "grouperConsolidateCall");
module.exports.grouperConsolidateApply = wrapSync(nativeBinding, "grouperConsolidateApply");
module.exports.corpusEvaluate = wrapSync(nativeBinding, "corpusEvaluate");
module.exports.weigh = wrapSync(nativeBinding, "weigh");
module.exports.eligibility = wrapSync(nativeBinding, "eligibility");
module.exports.decisionSpec = wrapSync(nativeBinding, "decisionSpec");
module.exports.parseDecisionAnswers = wrapSync(nativeBinding, "parseDecisionAnswers");
module.exports.triagePlan = wrapSync(nativeBinding, "triagePlan");
module.exports.triageSettle = wrapSync(nativeBinding, "triageSettle");
module.exports.scoreAsk = wrapSync(nativeBinding, "scoreAsk");
module.exports.scoreSettle = wrapSync(nativeBinding, "scoreSettle");
module.exports.reviewOrder = wrapSync(nativeBinding, "reviewOrder");
module.exports.sinkLedgerNew = wrapSync(nativeBinding, "sinkLedgerNew");
module.exports.sinkResolve = wrapSync(nativeBinding, "sinkResolve");
module.exports.sinkSubmit = wrapSync(nativeBinding, "sinkSubmit");
module.exports.laterEditCheck = wrapSync(nativeBinding, "laterEditCheck");
module.exports.checkoutIndex = wrapSync(nativeBinding, "checkoutIndex");
module.exports.checkoutBasePath = wrapSync(nativeBinding, "checkoutBasePath");
module.exports.groundingLookups = wrapSync(nativeBinding, "groundingLookups");
module.exports.evidenceFiles = wrapSync(nativeBinding, "evidenceFiles");
module.exports.curatorAgentSystemPrompt = wrapSync(nativeBinding, "curatorAgentSystemPrompt");
module.exports.canonicalRepo = wrapSync(nativeBinding, "canonicalRepo");
module.exports.applyEdits = wrapSync(nativeBinding, "applyEdits");
module.exports.frozenTargetHash = wrapSync(nativeBinding, "frozenTargetHash");
module.exports.sinkPath = wrapSync(nativeBinding, "sinkPath");
module.exports.reservedReferenceName = wrapSync(nativeBinding, "reservedReferenceName");
module.exports.personAlias = wrapSync(nativeBinding, "personAlias");
module.exports.pipelineVersion = wrapSync(nativeBinding, "pipelineVersion");
module.exports.minerVersion = wrapSync(nativeBinding, "minerVersion");
