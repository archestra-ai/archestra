// The native OpenAPPA runtime keeps its ledger in a real PostgreSQL server,
// which PGlite cannot stand in for. Locally these suites skip without one; CI
// provisions it, so a missing URL there means the job lost it, and the suites
// must fail rather than pass by skipping.
export const openappaLedgerUrl =
  process.env.ARCHESTRA_OPENAPPA_TEST_DATABASE_URL;

if (process.env.CI === "true" && !openappaLedgerUrl) {
  throw new Error(
    "CI requires ARCHESTRA_OPENAPPA_TEST_DATABASE_URL for the OpenAPPA ledger tests",
  );
}
