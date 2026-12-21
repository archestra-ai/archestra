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
module.exports.prepareLanes = wrapSync(nativeBinding, "prepareLanes");
module.exports.afterLanes = wrapSync(nativeBinding, "afterLanes");
module.exports.grouperConcurrency = wrapSync(nativeBinding, "grouperConcurrency");
module.exports.windowInsights = wrapSync(nativeBinding, "windowInsights");
module.exports.planScopes = wrapSync(nativeBinding, "planScopes");
module.exports.runLimits = wrapSync(nativeBinding, "runLimits");
module.exports.planFeedback = wrapSync(nativeBinding, "planFeedback");
module.exports.landedExcerpt = wrapSync(nativeBinding, "landedExcerpt");
module.exports.scopeLedger = wrapSync(nativeBinding, "scopeLedger");
module.exports.assignNames = wrapSync(nativeBinding, "assignNames");
module.exports.partitionSample = wrapSync(nativeBinding, "partitionSample");
module.exports.rememberEntries = wrapSync(nativeBinding, "rememberEntries");
module.exports.afterTriage = wrapSync(nativeBinding, "afterTriage");
module.exports.bindTarget = wrapSync(nativeBinding, "bindTarget");
module.exports.advanceRun = wrapSync(nativeBinding, "advanceRun");
module.exports.finishCuration = wrapSync(nativeBinding, "finishCuration");
module.exports.checkSubmission = wrapSync(nativeBinding, "checkSubmission");
module.exports.reviewPiece = wrapSync(nativeBinding, "reviewPiece");
module.exports.minerConcurrency = wrapSync(nativeBinding, "minerConcurrency");
module.exports.minerRejected = wrapSync(nativeBinding, "minerRejected");
module.exports.planCandidate = wrapSync(nativeBinding, "planCandidate");
module.exports.sameIntent = wrapSync(nativeBinding, "sameIntent");
module.exports.groupRejected = wrapSync(nativeBinding, "groupRejected");
module.exports.assignEntries = wrapSync(nativeBinding, "assignEntries");
module.exports.orderBrief = wrapSync(nativeBinding, "orderBrief");
module.exports.renderEvidenceIndex = wrapSync(nativeBinding, "renderEvidenceIndex");
module.exports.planConsolidation = wrapSync(nativeBinding, "planConsolidation");
module.exports.finishConsolidation = wrapSync(nativeBinding, "finishConsolidation");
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
module.exports.personAlias = wrapSync(nativeBinding, "personAlias");
module.exports.pipelineVersion = wrapSync(nativeBinding, "pipelineVersion");
module.exports.minerVersion = wrapSync(nativeBinding, "minerVersion");
