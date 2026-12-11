"use strict";
const assert = require("node:assert/strict");
const { collectOpenappaMetrics, initializeOpenappa, getOpenappaStatus, getOpenappaSessionLineVariant, dispatchHook, loadOfferReview, openappaRootKinds } = require("./index.cjs");
assert.equal(typeof collectOpenappaMetrics, "function");
assert.equal(collectOpenappaMetrics(), "");
assert.equal(typeof initializeOpenappa, "function");
assert.equal(typeof getOpenappaStatus, "function");
assert.equal(typeof getOpenappaSessionLineVariant, "function");
assert.equal(typeof dispatchHook, "function");
assert.equal(typeof loadOfferReview, "function");
assert.equal(typeof openappaRootKinds, "function");
// Exercise the native async boundary without requiring a database.
const policy = { content: "[policy]\nversion = 2\n", credentials: {} };
async function checkNativeBoundary() {
  await assert.rejects(getOpenappaStatus("org", "session", "attended", policy), /OpenAPPA is not initialized/);
  await assert.rejects(dispatchHook("{}", policy), /missing field/);
  const session = { organization_id: "org", presenter: 'attended', caller_id: "user:alice", session_id: "session" };
  await assert.rejects(dispatchHook(JSON.stringify({ ...session, event: "remedy", operation_id: "remedy:1", arguments: { offer_id: "offer" }, unexpected_field: "value" }), policy), /unknown field.*unexpected_field/);
  await assert.rejects(dispatchHook(JSON.stringify({ ...session, event: "remedy", operation_id: "remedy:1", arguments: { offer_id: "offer" }, ruling: "approve" }), policy), /OpenAPPA is not initialized/);
  await assert.rejects(loadOfferReview("org", "session", "offer", "attended"), /OpenAPPA is not initialized/);
  await assert.rejects(openappaRootKinds(["archestra:root"]), /OpenAPPA is not initialized/);
  for (const event of ["remedy_review", "resume_tool_call"]) {
    await assert.rejects(dispatchHook(JSON.stringify({ ...session, event }), policy), /unknown variant/);
  }
}
checkNativeBoundary().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
