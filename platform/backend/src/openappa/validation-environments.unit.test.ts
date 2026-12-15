import { describe, expect, test } from "vitest";
import { plainToolNames } from "./environment-identities";
import { DEFAULT_ENVIRONMENT_KEY, environmentKey } from "./environment-key";
import {
  environmentCalls,
  localValidationFolder,
  validationPlace,
} from "./validation-environments";

const LAUNCH = environmentKey("1A2EFD78-e515-4d1a-a896-63031775fdb0");
const EXPLORE = environmentKey("4803e4de-936b-462c-b841-ae64bf683c12");

describe("validations of one environment's servers", () => {
  test("a validation is the built-in environment's in the validations' folder and another environment's in that environment's own folder", () => {
    const environments = [
      // The built-in environment's entry names it; its files are the
      // validations' own folder's, whatever folder the entry gives.
      { environment: DEFAULT_ENVIRONMENT_KEY, name: "Main", folder: "traces" },
      { environment: LAUNCH, folder: "environments/launch/traces" },
      { environment: EXPLORE, folder: "environments/explore-2/traces" },
    ];
    const github = (path: string) =>
      validationPlace({
        path,
        source: "github",
        directory: "traces",
        environments,
      });
    expect(github("traces/refund.appa")).toEqual({ environment: null });
    expect(github("environments/launch/traces/refund.appa")).toEqual({
      environment: LAUNCH,
    });
    // The folder says whose it is, whatever the environment is named now.
    expect(github("environments/explore-2/traces/refund.appa")).toEqual({
      environment: EXPLORE,
    });
    for (const path of [
      "traces/launch/refund.appa",
      "traces/environments/launch/refund.appa",
      "environments/launch/refund.appa",
      "environments/launch/traces/deeper/refund.appa",
      "environments/other/traces/refund.appa",
      "traces//refund.appa",
      "traces-old/refund.appa",
    ])
      expect(github(path), path).toEqual({ error: expect.any(String) });
    expect(github("environments/other/traces/refund.appa")).toEqual({
      error:
        "environments/other/traces/refund.appa is in no folder validations are kept in. Main's validations sit directly in traces, and another environment's directly in its own folder: environments/launch/traces, environments/explore-2/traces.",
    });
    // A folder given for the built-in environment makes no file its own: a
    // file there is told by the rule for every path.
    expect(
      validationPlace({
        path: "environments/default/traces/refund.appa",
        source: "github",
        directory: "traces",
        environments: [
          {
            environment: DEFAULT_ENVIRONMENT_KEY,
            folder: "environments/default/traces",
          },
        ],
      }),
    ).toEqual({
      error:
        "environments/default/traces/refund.appa is in no folder validations are kept in. The built-in environment's validations sit directly in traces.",
    });
    // Folders that could not be read say so, and say nothing else.
    expect(
      validationPlace({
        path: "environments/launch/traces/refund.appa",
        source: "github",
        directory: "traces",
        environments: [],
        environmentsError: "The environments' folders could not be read.",
      }),
    ).toEqual({ error: "The environments' folders could not be read." });

    // Without Git sync an environment's validations are saved under its id,
    // and every path saved before environments had validations of their own
    // is still the built-in environment's.
    const local = (path: string) =>
      validationPlace({
        path,
        source: "local",
        directory: "",
        environments: [
          { environment: DEFAULT_ENVIRONMENT_KEY, name: "Main", folder: "" },
          { environment: LAUNCH, folder: localValidationFolder(LAUNCH) },
        ],
      });
    expect(localValidationFolder(LAUNCH)).toBe(`environments/${LAUNCH}/traces`);
    expect(local(`environments/${LAUNCH}/traces/refund.appa`)).toEqual({
      environment: LAUNCH,
    });
    for (const path of [
      "refund.appa",
      "traces/refund.appa",
      "checks/payments/refund.appa",
      "traces/environments/launch/refund.appa",
    ])
      expect(local(path), path).toEqual({ environment: null });
    for (const path of [
      "environments/launch/traces/refund.appa",
      `environments/${EXPLORE}/traces/refund.appa`,
      `environments/${LAUNCH}/refund.appa`,
    ])
      expect(local(path), path).toEqual({ error: expect.any(String) });
    expect(local("environments/launch/traces/refund.appa")).toEqual({
      error: `environments/launch/traces/refund.appa is in no folder validations are kept in. Main's validations sit outside environments/, and another environment's directly in its own folder: environments/${LAUNCH}/traces.`,
    });
  });

  test("an environment's validation makes its calls as that environment's servers, and keeps every line where it was", () => {
    const bound = new Set([
      `payments_api.${LAUNCH}`,
      `payments_api.${EXPLORE}`,
    ]);
    const content = [
      "# Refunds in Launch wait for a person",
      "mcp/payments_api/refund_payment {",
      '  payment_id: "pay_123"',
      "}",
      "expect authority hitl",
      "",
      "mcp/docs/search {}",
      "expect allow",
      `  mcp/payments_api/export_ledger {`,
      '  note: "mcp/payments_api/refund_payment {"',
      "}",
      "expect allow",
      "host/shell/run {}",
      "expect deny",
      "",
    ].join("\n");
    const launched = environmentCalls({
      content,
      environmentKey: LAUNCH,
      bound,
    });
    expect(launched.split("\n")).toEqual([
      "# Refunds in Launch wait for a person",
      `mcp/payments_api.${LAUNCH}/refund_payment {`,
      '  payment_id: "pay_123"',
      "}",
      "expect authority hitl",
      "",
      // A server Launch does not have is ruled as it is written.
      "mcp/docs/search {}",
      "expect allow",
      `  mcp/payments_api.${LAUNCH}/export_ledger {`,
      // An argument's text is not a call.
      '  note: "mcp/payments_api/refund_payment {"',
      "}",
      "expect allow",
      "host/shell/run {}",
      "expect deny",
      "",
    ]);
    // Written with an identity already, a call stays as it is.
    expect(
      environmentCalls({
        content: launched,
        environmentKey: EXPLORE,
        bound,
      }),
    ).toBe(launched);
    // The parser trims any Unicode white space and splits lines at line
    // feeds alone: a call indented with a no-break space is still a call, and
    // a line separator inside an argument starts no line.
    const odd = [
      "\u00a0\u3000mcp/payments_api/refund_payment\u00a0{",
      '  note: "a\u2028mcp/payments_api/refund_payment {"',
      "}\r",
      "mcp/payments_api/get_payment {}\r",
      "",
    ].join("\n");
    expect(
      environmentCalls({ content: odd, environmentKey: LAUNCH, bound }).split(
        "\n",
      ),
    ).toEqual([
      `\u00a0\u3000mcp/payments_api.${LAUNCH}/refund_payment\u00a0{`,
      '  note: "a\u2028mcp/payments_api/refund_payment {"',
      "}\r",
      `mcp/payments_api.${LAUNCH}/get_payment {}\r`,
      "",
    ]);
    // Where composition does not tell environments apart, nothing changes.
    expect(
      environmentCalls({ content, environmentKey: LAUNCH, bound: new Set() }),
    ).toBe(content);
  });

  test("a result names each call as its validation does", () => {
    const names = {
      identities: new Set([`payments_api.${LAUNCH}`]),
      annotators: new Set<string>(),
    };
    expect(
      plainToolNames({
        text: `mcp/payments_api.${LAUNCH}/refund_payment`,
        names,
      }),
    ).toBe("mcp/payments_api/refund_payment");
    expect(
      plainToolNames({
        text: `got authority hitl for mcp/payments_api.${LAUNCH}/refund_payment, want allow; payments_api.${LAUNCH}__refund_payment needs a person`,
        names,
      }),
    ).toBe(
      "got authority hitl for mcp/payments_api/refund_payment, want allow; payments_api__refund_payment needs a person",
    );
    // Another environment's identity, which this policy does not name, and a
    // web address stay as they are.
    for (const text of [
      `mcp/payments_api.${EXPLORE}/refund_payment`,
      "see docs.example.com/refunds",
    ])
      expect(plainToolNames({ text, names })).toBe(text);
  });
});
