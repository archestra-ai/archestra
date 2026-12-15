import { describe, expect, it } from "vitest";
import { finishSetupPieces } from "./finish-setup-dialog";

type Status = Parameters<typeof finishSetupPieces>[0];

const PULL = { number: 5, url: "https://github.com/acme/policies/pull/5" };

/** A synced GitHub App source with the given pull requests open. */
function status(
  found: Pick<Status, "environmentFolders" | "environmentsMove" | "heldMerges">,
): Status {
  return {
    enabled: true,
    provider: "github",
    source: {
      repo: "acme/policies",
      path: "appa.toml",
      interval: "1h",
      githubAppConfigId: "app-1",
    },
    ...found,
  } as Status;
}

describe("finishSetupPieces", () => {
  it("asks a person to merge the servers' files move while auto-merge is off", () => {
    expect(
      finishSetupPieces(
        status({
          environmentsMove: {
            state: "pull_open",
            pull: PULL,
            autoMerge: false,
          } as Status["environmentsMove"],
        }),
        null,
      )?.pulls,
    ).toEqual([{ kind: "move", ...PULL }]);
  });

  it("asks for nothing while a pull request merges by itself", () => {
    expect(
      finishSetupPieces(
        status({
          environmentsMove: {
            state: "pull_open",
            pull: PULL,
            autoMerge: true,
          } as Status["environmentsMove"],
          environmentFolders: {
            state: "pull_open",
            pull: { number: 6, url: "https://github.com/acme/policies/pull/6" },
            autoMerge: true,
          } as Status["environmentFolders"],
        }),
        null,
      ),
    ).toBeNull();
  });

  it("names a pull request that did not merge by itself, with what keeps it", () => {
    expect(
      finishSetupPieces(
        status({
          environmentsMove: {
            state: "pull_open",
            pull: PULL,
            autoMerge: true,
            mergeHeld: "a check on it failed: lint",
          } as Status["environmentsMove"],
        }),
        null,
      )?.pulls,
    ).toEqual([{ kind: "move", ...PULL, held: "a check on it failed: lint" }]);
  });

  it("names any other pull request Archestra merges by itself that did not merge, such as a moved server's rules", () => {
    const pulls = finishSetupPieces(
      status({
        heldMerges: [
          {
            number: 12,
            reason:
              "GitHub answered 405: At least 1 approving review is required",
          },
        ],
      }),
      null,
    )?.pulls;
    expect(pulls).toEqual([
      {
        kind: "change",
        number: 12,
        url: expect.stringMatching(/\/pull\/12$/),
        held: "GitHub answered 405: At least 1 approving review is required",
      },
    ]);
  });
});
