/**
 * What a host adds to a recorded ruling that offers no remedy plan. Without
 * it a model tends to retry the call or to route it through a wrapper. It asks
 * for the reason in the very next message because a model often ends its turn
 * on one short line, and the user then never learns why the call was refused.
 */
export const NO_REMEDY_PLAN_HINT =
  "\n\n[appa] This ruling offers no remedy plan. STOP this blocked action. Do not retry the same call, directly or through a wrapper. Your very next message to the user, however short, must say what was refused and give the reason from this ruling. Do not announce an explanation for later: that message can be the last one the user sees.";
