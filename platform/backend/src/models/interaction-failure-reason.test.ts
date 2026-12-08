import { expect, test } from "@/test";
import InteractionModel from "./interaction";

test("reads why a virtual key's latest request since a time failed, whichever way the key was sent", async ({
  makeAgent,
  makeInteraction,
  makeOrganization,
  makeVirtualApiKey,
}) => {
  const organization = await makeOrganization();
  const agent = await makeAgent({ organizationId: organization.id });
  const key = await makeVirtualApiKey(organization.id);
  const other = await makeVirtualApiKey(organization.id);
  const at = (minutesAgo: number) => new Date(Date.now() - minutesAgo * 60_000);
  const latest = (since: Date) =>
    InteractionModel.findLatestFailureReasonForVirtualKey({
      virtualKeyId: key.id,
      since,
    });

  expect(await latest(at(60))).toBeNull();

  await makeInteraction(agent.id, {
    virtualKeyId: key.id,
    failureReason: "credit_exhausted (402)",
    createdAt: at(30),
  });
  // Another key's later refusal is not this key's.
  await makeInteraction(agent.id, {
    virtualKeyId: other.id,
    failureReason: "rate_limited (429)",
    createdAt: at(5),
  });
  expect(await latest(at(60))).toBe("credit_exhausted (402)");
  // Requests before `since` are not read.
  expect(await latest(at(20))).toBeNull();

  // A later request that went through clears it.
  await makeInteraction(agent.id, {
    virtualKeyId: key.id,
    createdAt: at(10),
  });
  expect(await latest(at(60))).toBeNull();

  // A subscription run sends its key as the passthrough identity.
  await makeInteraction(agent.id, {
    passthroughVirtualKeyId: key.id,
    failureReason: "credit_exhausted (429)",
    createdAt: at(1),
  });
  expect(await latest(at(60))).toBe("credit_exhausted (429)");
});
