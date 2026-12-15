import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import {
  CONNECT_APP_COMMAND,
  CONNECT_APP_DETECT,
} from "@archestra/shared/connect";
import {
  INSTALLER_CLIENT_IDS,
  INSTALLER_CLIENT_LABELS,
} from "@archestra/shared/connection-setup";
import { expect, test } from "vitest";

/**
 * The apps of the connect manifest, checked in where the `archestra`
 * program's tests read them: the program has its own list of the apps, for
 * the runs that ask no deployment (`archestra disconnect`, the help), and a
 * test of the program compares that list with this file. The probes that find
 * each app are in it too: `archestra disconnect` tells an app that is gone
 * from one that is there with no deployment to ask. Rewrite the file
 * with `UPDATE_PLAN_FIXTURES=1` after a deliberate change, and change the
 * program's list (`archestra-cli/src/connect/apps.rs`) with it.
 */
const FIXTURE = path.resolve(
  __dirname,
  "../../../../archestra-cli/tests/fixtures/apps.json",
);
const UPDATE = process.env.UPDATE_PLAN_FIXTURES === "1";

test("apps.json lists the apps as the connect manifest names them", () => {
  const apps = INSTALLER_CLIENT_IDS.map((id) => ({
    id,
    label: INSTALLER_CLIENT_LABELS[id],
    command: CONNECT_APP_COMMAND[id],
    detect: CONNECT_APP_DETECT[id],
  }));
  const text = `${JSON.stringify(apps, null, 2)}\n`;
  if (UPDATE) {
    writeFileSync(FIXTURE, text);
    return;
  }
  expect(
    existsSync(FIXTURE),
    `${FIXTURE} is missing: run this test with UPDATE_PLAN_FIXTURES=1`,
  ).toBe(true);
  expect(
    readFileSync(FIXTURE, "utf8"),
    "The apps changed: run this test with UPDATE_PLAN_FIXTURES=1, and change archestra-cli/src/connect/apps.rs to match",
  ).toBe(text);
});
