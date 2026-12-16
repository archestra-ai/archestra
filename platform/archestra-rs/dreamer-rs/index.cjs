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
module.exports.minerParts = wrapSync(nativeBinding, "minerParts");
module.exports.defaultThresholds = wrapSync(nativeBinding, "defaultThresholds");
module.exports.minerPrompt = wrapSync(nativeBinding, "minerPrompt");
module.exports.parseMinerAnswer = wrapSync(nativeBinding, "parseMinerAnswer");
module.exports.recordEntries = wrapSync(nativeBinding, "recordEntries");
module.exports.grouperStart = wrapSync(nativeBinding, "grouperStart");
module.exports.grouperNextCall = wrapSync(nativeBinding, "grouperNextCall");
module.exports.grouperApply = wrapSync(nativeBinding, "grouperApply");
module.exports.grouperFinish = wrapSync(nativeBinding, "grouperFinish");
module.exports.curatorStart = wrapSync(nativeBinding, "curatorStart");
module.exports.curatorNextCalls = wrapSync(nativeBinding, "curatorNextCalls");
module.exports.curatorApply = wrapSync(nativeBinding, "curatorApply");
module.exports.curatorFinish = wrapSync(nativeBinding, "curatorFinish");
module.exports.systemPrompt = wrapSync(nativeBinding, "systemPrompt");
module.exports.pipelineVersion = wrapSync(nativeBinding, "pipelineVersion");
