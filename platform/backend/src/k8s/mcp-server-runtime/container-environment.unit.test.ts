// oxlint-disable no-template-curly-in-string -- the placeholders are the input
import { describe, expect, test } from "vitest";
import type { InternalMcpCatalog } from "@/types";
import {
  interpolateArguments,
  resolveContainerEnvironment,
} from "./container-environment";

const catalogWith = (
  environment: NonNullable<InternalMcpCatalog["localConfig"]>["environment"],
) => ({ localConfig: { environment } }) as InternalMcpCatalog;

describe("an empty install value", () => {
  // The two differ on purpose; servers in production rely on both.
  test("fills an environment placeholder but leaves an argument's", () => {
    const values = { environmentValues: { region: "" } };

    expect(
      resolveContainerEnvironment({
        ...values,
        catalogItem: catalogWith([
          {
            key: "URL",
            type: "plain_text",
            value: "https://${user_config.region}.example.com",
            promptOnInstallation: false,
          },
        ]),
      }).variables,
    ).toEqual([{ kind: "plain", name: "URL", value: "https://.example.com" }]);
    expect(interpolateArguments(["--r=${user_config.region}"], values)).toEqual(
      ["--r=${user_config.region}"],
    );
  });

  test("drops the secret instead of delivering an empty one", () => {
    const secret = (key: string, mounted: boolean) => ({
      key,
      type: "secret" as const,
      promptOnInstallation: true,
      mounted,
    });
    expect(
      resolveContainerEnvironment({
        environmentValues: { A: "", B: " ", C: "c", D: "d" },
        catalogItem: catalogWith([
          secret("A", false),
          secret("B", true),
          secret("C", false),
          secret("D", true),
        ]),
      }),
    ).toEqual({
      variables: [{ kind: "secret", name: "C" }],
      secretFiles: [{ key: "D" }],
    });
  });
});
