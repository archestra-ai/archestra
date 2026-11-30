import { describe, expect, it } from "vitest";
import {
  checkNameOnSave,
  deriveResourceIdentifier,
  findResourceNameConflict,
  getResourceNameFieldProblem,
  getResourceNameProblem,
  isSameResourceName,
  RESOURCE_NAME_RULES,
  RESOURCE_NAME_TAKEN_MESSAGE,
  resolveResourceNameUpdate,
  resourceNameKey,
  resourceNameSchema,
} from "./resource-name";

// The server stores a digest of this key with every name it saves, and a
// unique index compares the digests. A change of any expected value below (an
// edit of the rule, or a Node or ICU upgrade that changes a mapping) gives
// names already stored another key: raise NAME_KEY_VERSION in the backend's
// name-claim module instead of updating the value.
describe("resourceNameKey, which stored name claims depend on", () => {
  it.each([
    ["  M Team  01 ", "m team 01"],
    ["Команда  Альфа", "команда альфа"],
    ["团队\u3000一", "团队 一"],
    ["فريق العمل", "فريق العمل"],
    ["ＡＢＣ Team", "abc team"],
    ["ﬁle Ops", "file ops"],
    ["İstanbul", "i\u0307stanbul"],
    ["ΟΔΟΣ", "οδο\u03c2"],
    ["Team  X\t\n1", "team x 1"],
    ["\uFEFFEdge\uFEFF", "edge"],
    ["🚀 Launch  Crew", "🚀 launch crew"],
    ["\u212A", "k"],
    ["   ", ""],
    ["Te\u200bam", "team"],
  ])("%j has the key %j", (name, key) => {
    expect(resourceNameKey(name)).toBe(key);
  });
});

describe("isSameResourceName", () => {
  it("ignores case, outer white space and repeated inner white space", () => {
    expect(isSameResourceName("  Ops  Team ", "ops team")).toBe(true);
    expect(isSameResourceName("ÉQUIPE", "équipe")).toBe(true);
    expect(isSameResourceName("Команда", "команда")).toBe(true);
  });

  it("ignores characters that draw nothing", () => {
    // Zero-width space, zero-width joiner, soft hyphen, byte order mark,
    // left-to-right mark: each lists exactly like the plain name.
    for (const invisible of [
      "\u200B",
      "\u200D",
      "\u00AD",
      "\uFEFF",
      "\u200E",
    ]) {
      expect(isSameResourceName(`Admin${invisible}`, "admin")).toBe(true);
      expect(isSameResourceName(`Ad${invisible}min`, "Admin")).toBe(true);
      expect(isSameResourceName(`${invisible} Admin`, "Admin")).toBe(true);
    }
  });

  it("keeps names that differ by a character apart", () => {
    expect(isSameResourceName("Ops", "Ops!")).toBe(false);
    expect(isSameResourceName("Ops-1", "Ops 1")).toBe(false);
  });
});

describe("findResourceNameConflict", () => {
  const rows = [
    { id: "1", name: "  Ops " },
    { id: "2", name: "Dev" },
  ];

  it("finds a row whose name reads the same", () => {
    expect(findResourceNameConflict(rows, "ops")?.id).toBe("1");
  });

  it("leaves out the row being edited", () => {
    expect(
      findResourceNameConflict(rows, "OPS", (row) => row.id === "1"),
    ).toBeUndefined();
  });
});

describe("checkNameOnSave", () => {
  const rows = [
    { id: "1", name: "Ops" },
    { id: "2", name: "Twin" },
    { id: "3", name: "Twin" },
  ];

  it("checks every row on a create", () => {
    expect(checkNameOnSave({ rows, name: " ops " })).toEqual({
      conflict: rows[0],
      checked: true,
    });
    expect(checkNameOnSave({ rows, name: "Dev" })).toEqual({
      conflict: undefined,
      checked: true,
    });
  });

  it("lets a row keep the name it has, even when another row shares it, and says it did not look", () => {
    expect(checkNameOnSave({ rows, name: " TWIN ", editingId: "3" })).toEqual({
      conflict: undefined,
      checked: false,
      storedName: "Twin",
    });
  });

  it("refuses a rename onto another row's name", () => {
    expect(checkNameOnSave({ rows, name: "ops", editingId: "3" })).toEqual({
      conflict: rows[0],
      checked: true,
    });
  });

  it("checks every row when the edited row is not among them", () => {
    expect(checkNameOnSave({ rows, name: "Ops", editingId: "gone" })).toEqual({
      conflict: rows[0],
      checked: true,
    });
  });
});

describe("resourceNameSchema", () => {
  const schema = resourceNameSchema({
    label: "Role name",
    maxLength: 5,
    requireLetterOrNumber: true,
  });

  it("stores the trimmed name", () => {
    expect(schema.parse("  Ops ")).toBe("Ops");
  });

  it("counts the length after trimming, and accepts exactly the maximum", () => {
    expect(schema.safeParse("  abcde  ").success).toBe(true);
    expect(schema.safeParse("abcdef").error?.issues[0]?.message).toBe(
      "Role name must be at most 5 characters",
    );
  });

  it("refuses a blank name", () => {
    expect(schema.safeParse("   ").error?.issues[0]?.message).toBe(
      "Role name is required",
    );
  });

  it("refuses a name made only of characters that draw nothing", () => {
    for (const requireLetterOrNumber of [false, true]) {
      const schema = resourceNameSchema({
        label: "Team name",
        maxLength: 10,
        requireLetterOrNumber,
      });
      for (const name of ["\u200B", "\u200B\u200D", " \uFEFF "]) {
        const parsed = schema.safeParse(name);
        expect(parsed.success).toBe(false);
        // One message per problem.
        expect(parsed.error?.issues.map((issue) => issue.message)).toEqual([
          "Team name is required",
        ]);
      }
    }
    const schema = resourceNameSchema({ label: "Team name", maxLength: 10 });
    // Inside a name they are kept as typed: joiners shape some scripts.
    expect(schema.parse("Ops\u200DTeam")).toBe("Ops\u200DTeam");
  });

  it("accepts letters and digits of any script, and refuses none at all", () => {
    expect(schema.safeParse("角色").success).toBe(true);
    expect(schema.safeParse("ключ").success).toBe(true);
    expect(schema.safeParse("٣").success).toBe(true);
    expect(schema.safeParse("🚀 !").error?.issues[0]?.message).toBe(
      "Role name must include a letter or number",
    );
  });
});

describe("getResourceNameProblem", () => {
  const rule = { label: "Name", maxLength: 10 };

  it("names the first problem, or none", () => {
    expect(getResourceNameProblem(" ", rule)).toBe("Name is required");
    expect(getResourceNameProblem("A name too long", rule)).toBe(
      "Name must be at most 10 characters",
    );
    expect(getResourceNameProblem("Dev", rule)).toBeNull();
  });

  it("has no problem with the stored name of the row being edited, whatever it is", () => {
    for (const storedName of ["", "   ", "A name stored before the limit"]) {
      expect(
        getResourceNameProblem(storedName, { ...rule, storedName }),
      ).toBeNull();
      // White space at the ends is not a change.
      expect(
        getResourceNameProblem(` ${storedName} `, { ...rule, storedName }),
      ).toBeNull();
    }
    // A changed name is held against the rule again.
    expect(getResourceNameProblem("  ", { ...rule, storedName: "Ops" })).toBe(
      "Name is required",
    );
    // A create has no stored name: blank is a problem.
    expect(getResourceNameProblem("", { ...rule, storedName: null })).toBe(
      "Name is required",
    );
  });
});

describe("resolveResourceNameUpdate", () => {
  const rule = { label: "Team name", maxLength: 10 };

  it("keeps the stored name when the request leaves it out or sends it back", () => {
    for (const storedName of ["", "   ", "Stored before the limit"]) {
      expect(
        resolveResourceNameUpdate({ rule, name: undefined, storedName }),
      ).toEqual({ name: undefined, problem: null });
      expect(
        resolveResourceNameUpdate({ rule, name: storedName, storedName }),
      ).toEqual({ name: undefined, problem: null });
    }
    expect(
      resolveResourceNameUpdate({ rule, name: "", storedName: "   " }),
    ).toEqual({ name: undefined, problem: null });
  });

  it("tidies a good stored name that has white space at its ends", () => {
    expect(
      resolveResourceNameUpdate({ rule, name: "  Ops ", storedName: "  Ops " }),
    ).toEqual({ name: "Ops", problem: null });
    expect(
      resolveResourceNameUpdate({ rule, name: "Ops", storedName: "Ops" }),
    ).toEqual({ name: undefined, problem: null });
  });

  it("holds a new name against the rule and returns it trimmed", () => {
    expect(
      resolveResourceNameUpdate({ rule, name: "  Ops  ", storedName: "" }),
    ).toEqual({ name: "Ops", problem: null });
    expect(
      resolveResourceNameUpdate({ rule, name: "   ", storedName: "Ops" }),
    ).toEqual({ problem: "Team name is required" });
    expect(
      resolveResourceNameUpdate({
        rule,
        name: "A name too long",
        storedName: "Ops",
      }),
    ).toEqual({ problem: "Team name must be at most 10 characters" });
  });
});

describe("deriveResourceIdentifier", () => {
  const derive = (name: string, taken: string[] = []) =>
    deriveResourceIdentifier({
      name,
      separator: "_",
      fallback: "role",
      isTaken: (identifier) => taken.includes(identifier),
    });

  it("keeps the identifier an ASCII name always produced", async () => {
    expect(await derive("M Role 01")).toBe("m_role_01");
    expect(await derive("  Read-only (QA)  ")).toBe("read_only_qa");
  });

  it("adds a suffix instead of refusing a name that reduces to a used identifier", async () => {
    expect(await derive("M Role 01!", ["m_role_01"])).toBe("m_role_01_2");
    expect(await derive("M-Role-01", ["m_role_01", "m_role_01_2"])).toBe(
      "m_role_01_3",
    );
  });

  it("folds accents and falls back for a name without Latin letters or digits", async () => {
    expect(await derive("Équipe Zoë")).toBe("equipe_zoe");
    expect(await derive("角色")).toBe("role");
    expect(await derive("役割", ["role"])).toBe("role_2");
  });

  it("keeps the prefix and the length limit, suffix included", async () => {
    const key = await deriveResourceIdentifier({
      name: "a".repeat(40),
      separator: "-",
      fallback: "credential",
      prefix: "credential-",
      maxLength: 20,
      isTaken: (identifier) => identifier === "credential-aaaaaaaaa",
    });
    expect(key).toBe("credential-aaaaaaa-2");
    expect(key.length).toBeLessThanOrEqual(20);
  });
});

describe("getResourceNameFieldProblem", () => {
  const rows = [
    { id: "r1", name: "M Role 02" },
    { id: "r2", name: "M Role 03" },
  ];

  it("reports a duplicate name across case and whitespace, while allowing the row's own stored name", () => {
    expect(
      getResourceNameFieldProblem("  m  role 03 ", {
        ...RESOURCE_NAME_RULES.role,
        rows,
        editingId: "r1",
        storedName: "M Role 02",
      }),
    ).toBe(RESOURCE_NAME_TAKEN_MESSAGE);

    expect(
      getResourceNameFieldProblem("m role 02", {
        ...RESOURCE_NAME_RULES.role,
        rows,
        editingId: "r1",
        storedName: "M Role 02",
      }),
    ).toBeNull();

    expect(
      getResourceNameFieldProblem("M Role 04", {
        ...RESOURCE_NAME_RULES.role,
        rows,
        editingId: "r1",
        storedName: "M Role 02",
      }),
    ).toBeNull();
  });
});
