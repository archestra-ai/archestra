import {
  ENVIRONMENT_MANIFEST_FILE,
  ENVIRONMENT_POLICY_FILE,
  type EnvironmentFolderListing,
  environmentLevelScaffold,
  environmentManifestText,
  placedEnvironmentFolders,
} from "@/openappa/environment-folders";
import { serverAliases } from "@/openappa/environment-identities";
import { DEFAULT_ENVIRONMENT_KEY } from "@/openappa/environment-key";
import { levelTargets } from "@/openappa/environment-levels";
import {
  movedServerLevels,
  nameBoundElsewhere,
  nameHeld,
  type ServerBinding,
  serverNamesReaching,
  toolsGivingWay,
  withoutRulesBrought,
  withoutServerGuardrails,
} from "@/openappa/level-carry-over";
import {
  type CarryOver,
  carriedPolicyText,
  includesServerRules,
  parsePolicyToml,
  serverFileHoldsRules,
  serverGuardrailsOf,
  serverRulesInclude,
  serverRulesPath,
  withServerGuardrailsAdded,
  withServerRulesFolderIncluded,
  withServerRulesPrefix,
} from "@/openappa/policy-text";

/**
 * How an MCP server's Guardrails follow it between the environments' folders
 * of the policy repository, under Git sync, when it is cloned, renamed or
 * moved to another environment.
 *
 * A server is ruled in its environment by that environment's own rules for
 * it, then the root's own, then the environment's file for it
 * (`<servers>/<prefix>.toml` in the environment's folder), then the root's
 * file. What the root holds is every environment's; what an environment's
 * folder holds is its own. So the environment's own rules and its file go
 * along to the folder of the environment the server is in after the change,
 * under the tool prefix it has there: the policy's rules after the rules it
 * holds already, the file's after the file's own. A rule that folder holds
 * already under the same key is not written twice: its own is read first.
 *
 * The root's rules and its files reach the server under its new prefix once
 * the root's own carry-over rewrote them, which the same pull request makes
 * when the prefix changes, and reach it by its name when the prefix stays:
 * they stay the root's, read where they were read before. A root file is
 * never copied into an environment's file, where a catch-all of that file
 * would take calls the root's rule took before. Root rules that would still
 * not reach the server, such as rules the source environment binds to it by
 * an `[aliases.mcp]` line of its own, are copied into the folder's policy, as
 * a clone without Git sync gets them, unless the root holds that copy
 * already; a name that holds no rules, a battery's, is bound to it there.
 *
 * A rename or a move takes the server's rules out of where it was: the
 * source environment's own rules for the old prefix, and its file for it.
 *
 * A move into an environment whose policy holds rules under the server's
 * name already asks which ones it follows there (`held`): with `replace`,
 * the rules it brings stand in for those of the same tools, in the policy
 * and in the file, and a tool both hold the very same rules for keeps them
 * where they are written; with `keep`, that environment's stay as they are,
 * and the server's leave the one it left. Where either answer writes the
 * same, because that environment already holds every rule the server
 * brings, there is nothing to ask (`same`).
 *
 * The built-in environment has no folder: its policy is the root itself,
 * with the servers' files beside it. A server that moves into it takes its
 * rules there, written as into any other environment's. What a server that
 * leaves it takes along is in the root, so it is not planned here: the move
 * of that one server's rules into its new environment's folder is
 * (`plannedServerLeavingDefault`). A clone's rules are never written into
 * the root, which every environment follows: one that would need it is
 * refused (`followed`), for a person to make that change in the repository.
 */

/** What became of the MCP server whose Guardrails follow it. */
export type FolderCarryMode = "clone" | "rename" | "move";

/** An environment's own policy, and its folder's file for one server. */
export type FolderTexts = {
  /** Its `appa.toml`: its folder's, or its stored policy without a folder. */
  own: string;
  /** Its folder's `<servers>/<prefix>.toml`; null when it has none. */
  file: string | null;
};

/**
 * The texts of the environment a server is in after a clone, a rename or a
 * move, with its Guardrails carried over, and for a rename or a move those
 * of the environment it was in, without them: see the module comment. A
 * rename's source and target are one environment: `target` holds its policy
 * and its file under the new prefix, and `source.file` is null, the file of
 * the old prefix leaving. `conflict` names an annotator the target declares
 * another way; `unfollowable`, a source text written in a way the rules
 * could not be taken out of, or `[aliases.mcp]` lines that could not be
 * written.
 *
 * @public — exported for testability
 */
export async function carriedFolderTexts(params: {
  /** The root's `appa.toml`, as the root's own carry-over leaves it. */
  rootOwn: string;
  sourceOwn: string;
  /** The source environment's file for `from`. */
  sourceFile: string | null;
  /** The target environment's policy: for a rename, the source's own. */
  targetOwn: string;
  /** The target environment's file for `to`: for a rename, the source's. */
  targetFile: string | null;
  from: string;
  to: string;
  mode: FolderCarryMode;
  /**
   * For a move into an environment that holds rules under the server's name
   * already: which ones it follows there.
   */
  held?: HeldRules;
  /** The servers' folder in each environment's folder: `mcp` by default. */
  servers: string;
}): Promise<
  | { target: FolderTexts; source: FolderTexts | null }
  | { conflict: string }
  | { unfollowable: true }
> {
  const { mode, from, to, servers } = params;
  if (mode === "move") {
    // The policy it goes to stays as it is; its own rules leave the one it left.
    if (params.held === "keep") {
      const left = withoutServerGuardrails({
        root: params.rootOwn,
        level: params.sourceOwn,
        prefix: from,
      });
      if (left === null) return { unfollowable: true };
      return {
        target: { own: params.targetOwn, file: params.targetFile },
        source: { own: left, file: null },
      };
    }
    let targetOwn = params.targetOwn;
    let targetFile = params.targetFile;
    if (params.held === "replace") {
      // What the server brings, as it is written where nothing is held: each
      // rule the target holds for one of those tools gives way to it.
      const brought = movedServerLevels({
        root: params.rootOwn,
        source: params.sourceOwn,
        target: "",
        prefix: from,
      });
      if ("conflict" in brought || "unfollowable" in brought) return brought;
      // A tool it already holds the very rules for keeps them where they are.
      const tools = toolsGivingWay({
        pairs: [
          { held: targetOwn, brought: brought.target },
          { held: targetFile, brought: params.sourceFile },
        ],
        prefix: to,
      });
      const own = withoutRulesBrought({
        content: targetOwn,
        tools,
        prefix: to,
      });
      const file =
        targetFile === null
          ? null
          : withoutRulesBrought({ content: targetFile, tools, prefix: to });
      if (own === null || (targetFile !== null && file === null))
        return { unfollowable: true };
      targetOwn = own;
      targetFile = file;
    }
    const moved = movedServerLevels({
      root: params.rootOwn,
      source: params.sourceOwn,
      target: targetOwn,
      prefix: from,
      sparing: params.held === "replace",
    });
    if ("conflict" in moved || "unfollowable" in moved) return moved;
    const own = await withBindings(moved.target, moved.bindings);
    if (own === null) return { unfollowable: true };
    // The root's file reaches it by its name there too.
    const file = withFileCopies({
      file: targetFile,
      prefix: to,
      copy: params.sourceFile,
    });
    if ("conflict" in file) return file;
    return {
      target: await withFileIncluded({
        own,
        file: file.content,
        before: params.targetFile,
        path: serverRulesPath(servers, to),
        servers,
      }),
      source: { own: moved.source, file: null },
    };
  }
  const target =
    mode === "rename"
      ? { own: params.sourceOwn, file: params.targetFile }
      : { own: params.targetOwn, file: params.targetFile };
  const cloned = await clonedFolderTexts({ ...params, target });
  if (!("own" in cloned)) return cloned;
  if (mode === "clone") return { target: cloned, source: null };
  // Renamed, the server leaves its old prefix in its environment.
  const own = withoutServerGuardrails({
    root: params.rootOwn,
    level: cloned.own,
    prefix: from,
  });
  if (own === null) return { unfollowable: true };
  return { target: { ...cloned, own }, source: { own, file: null } };
}

/**
 * Which rules a moved server follows where the policy already held some
 * under its name: its own stand in for those (`replace`), or those stay as
 * they are (`keep`).
 */
export type HeldRules = "replace" | "keep";

/** A carry-over between environments' folders, as a commit's trailer names it. */
export type FolderCarryOver = {
  mode: FolderCarryMode;
  /** The server's tool prefix before, and after. */
  from: string;
  to: string;
  /** The keys of the environment it was in, and of the one it is in now. */
  source: string;
  target: string;
  /** A move's answer where the environment it goes to held rules under its name. */
  held?: HeldRules;
};

/**
 * A commit message with the trailer of a carry-over between environments'
 * folders, after any other trailer. The policy check reads it to recompute
 * each folder file the pull request writes.
 */
export function withFolderCarryOver(
  message: string,
  carry: FolderCarryOver,
): string {
  const trimmed = message.trimEnd();
  const paragraphs = trimmed.split("\n\n");
  const trailers =
    paragraphs.length > 1 &&
    (paragraphs.at(-1) ?? "")
      .split("\n")
      .every((line) => /^[A-Za-z][A-Za-z-]*:\s/.test(line));
  return `${trimmed}${trailers ? "\n" : "\n\n"}${FOLDER_CARRY_OVER_TRAILER}: ${carry.mode} ${carry.from} ${carry.to} ${carry.source} ${carry.target}${carry.held ? ` ${carry.held}` : ""}`;
}

/**
 * The one carry-over between environments' folders a commit message names;
 * null for none, several, or one no change of a server could make: a clone
 * goes to another prefix or another environment, a rename to another prefix
 * in the same one, a move to another environment under the same prefix.
 *
 * @public — read by the policy check (`judgeCarryOver`) to recompute a
 * carry-over's folder files
 */
export function folderCarryOverOf(
  message: string | undefined | null,
): FolderCarryOver | null {
  const named = new Map<string, FolderCarryOver>();
  for (const line of (message ?? "").split("\n")) {
    const match =
      /^Carries-environment-guardrails:\s*(clone|rename|move)\s+([a-z0-9_-]+)\s+([a-z0-9_-]+)\s+([a-z0-9-]+)\s+([a-z0-9-]+)(?:\s+(replace|keep))?$/.exec(
        line.trim(),
      );
    if (match?.[1] && match[2] && match[3] && match[4] && match[5])
      named.set(match[0], {
        mode: match[1] as FolderCarryMode,
        from: match[2],
        to: match[3],
        source: match[4],
        target: match[5],
        ...(match[6] ? { held: match[6] as HeldRules } : {}),
      });
  }
  const [carry] = [...named.values()];
  if (named.size !== 1 || !carry) return null;
  const samePrefix = carry.from === carry.to;
  const sameEnvironment = carry.source === carry.target;
  const possible =
    carry.mode === "clone"
      ? !(samePrefix && sameEnvironment)
      : carry.mode === "rename"
        ? sameEnvironment && !samePrefix
        : samePrefix && !sameEnvironment;
  // Only a move asks which rules stand where it goes.
  return possible && (carry.mode === "move" || !carry.held) ? carry : null;
}

/**
 * The root policy and its files for both tool prefixes as the repository
 * carry-over of the root leaves them: the root rewritten for the other
 * prefix, and the server's own file copied or moved to it. A file that holds
 * no rule, as one a deletion commented out whole, is not carried, and is no
 * file in the way; `kept` says the server's file stays where it is because
 * one for the other prefix is there already.
 */
export function rootCarriedOver(params: {
  root: string;
  /** The root's file for `from`, and for `to`; undefined for none. */
  fromFile: string | undefined;
  toFile: string | undefined;
  carry: CarryOver;
  /** The servers' folder beside the root policy. */
  folder: string;
}): {
  root: string;
  fromFile: string | null;
  toFile: string | null;
  /** Whether the server's file goes to the other prefix. */
  fileGoes: boolean;
  kept: boolean;
} {
  const { fromFile, toFile, carry } = params;
  const holdsOwn = fromFile !== undefined && serverFileHoldsRules(fromFile);
  const fileGoes =
    holdsOwn && (toFile === undefined || !serverFileHoldsRules(toFile));
  return {
    root: carriedPolicyText({
      content: params.root,
      mode: carry.mode,
      from: carry.from,
      to: carry.to,
      folder: params.folder,
      serverFile: fileGoes,
    }),
    fromFile: fileGoes && carry.mode === "move" ? null : (fromFile ?? null),
    toFile:
      fileGoes && fromFile !== undefined
        ? withServerRulesPrefix({
            content: fromFile,
            from: carry.from,
            to: carry.to,
          })
        : (toFile ?? null),
    fileGoes,
    kept: holdsOwn && !fileGoes,
  };
}

/** What a carry-over writes in the environments' folders, or why it could not. */
export type FolderCarryOverPlan =
  | {
      /**
       * Each file it writes, by path from the root policy's folder: the new
       * text, or null for a file that leaves.
       */
      files: Map<string, string | null>;
      /**
       * The folders it writes in, and those among them it makes. `target` is
       * empty for the built-in environment, whose policy is the root.
       */
      folders: { source: string; target: string; created: string[] };
      /**
       * The answer a move went by, where the environment it goes to held
       * rules: `same` when nobody was asked, because it already holds every
       * rule the server brings.
       */
      held?: HeldRules | "same";
    }
  | { refusal: "conflict"; annotator: string }
  | { refusal: "unfollowable" }
  /** A clone's rules would go to the built-in environment's policy, the root. */
  | { refusal: "followed" }
  /**
   * The environment a server moves to holds rules under its name already.
   * With `choice`, the move goes ahead once `held` says which ones stand; a
   * name a line binds there stands for another server, which no choice
   * settles.
   */
  | { refusal: "held"; choice: boolean };

/**
 * The files a carry-over writes in the environments' folders, as read at the
 * commit it is made on: the target environment's policy and its file for the
 * server's prefix there, and for a rename or a move the source's, as
 * `carriedFolderTexts` writes them. Each environment's folder is the one its
 * manifest names; one without a folder gets one, with its manifest and its
 * stored policy, as any new folder starts, and the carried rules. A server
 * that moves into the built-in environment takes its rules into the root
 * policy and the root's file for it. The policy check makes the same call at
 * a carry-over's parent commit and takes exactly these files.
 */
export async function carriedFolderFiles(params: {
  carry: FolderCarryOver;
  /** The root's own carry-over in the same commit, when the prefix changes. */
  rootCarry: CarryOver | null;
  organizationId: string;
  /** The root policy's file, from its own folder. */
  rootName: string;
  /** The servers' folder, beside the root policy and in each environment's folder. */
  servers: string;
  /** Every folder under `environments/` at that commit. */
  listings: readonly EnvironmentFolderListing[];
  /** Files at that commit by path from the root policy's folder; a path not there is left out. */
  read: (paths: readonly string[]) => Promise<ReadonlyMap<string, string>>;
  /** An environment's name now, and its stored policy, which one without a folder follows. */
  environment: (key: string) => Promise<{ name: string; level: string }>;
}): Promise<FolderCarryOverPlan> {
  const { carry, servers, organizationId } = params;
  const keys = [...new Set([carry.source, carry.target])];
  const environments = new Map(
    await Promise.all(
      keys.map(async (key) => [key, await params.environment(key)] as const),
    ),
  );
  const placed = placedEnvironmentFolders({
    listings: params.listings,
    organizationId,
    wanted: keys
      .filter((key) => key !== DEFAULT_ENVIRONMENT_KEY)
      .map((key) => ({ key, name: environments.get(key)?.name ?? key })),
  });
  // A folder's policy; a new folder's starts as a new one always does: its
  // environment's stored policy, including the folder's servers' files.
  const folderOf = async (key: string) => {
    // The built-in environment has no folder, and no text beyond the root.
    if (key === DEFAULT_ENVIRONMENT_KEY)
      return { key, folder: "", exists: false, own: "" };
    const place = placed.get(key);
    const listing = place?.from
      ? params.listings.find((entry) => entry.folder === place.from)
      : undefined;
    return {
      key,
      folder: place?.from ?? place?.folder ?? "",
      exists: Boolean(place?.from),
      own: listing
        ? (listing.policy ?? "")
        : await environmentLevelScaffold({
            level: environments.get(key)?.level ?? "",
            servers,
          }),
    };
  };
  const source = await folderOf(carry.source);
  const target =
    carry.target === carry.source ? source : await folderOf(carry.target);
  const inFolder = (folder: { folder: string }, prefix: string) =>
    `${folder.folder}/${serverRulesPath(servers, prefix)}`;
  const rootFrom = serverRulesPath(servers, carry.from);
  const rootTo = serverRulesPath(servers, carry.to);
  // A server that moves into the built-in environment: what it goes to is
  // the root policy and the root's file for it.
  const intoRoot =
    carry.mode === "move" &&
    carry.target === DEFAULT_ENVIRONMENT_KEY &&
    carry.source !== DEFAULT_ENVIRONMENT_KEY;
  const texts = await params.read([
    ...new Set([
      params.rootName,
      ...(params.rootCarry ? [rootFrom, rootTo] : []),
      ...(intoRoot ? [rootTo] : []),
      ...(source.exists ? [inFolder(source, carry.from)] : []),
      ...(target.exists ? [inFolder(target, carry.to)] : []),
    ]),
  ]);
  const root = texts.get(params.rootName) ?? "";
  const rootOwn = params.rootCarry
    ? rootCarriedOver({
        root,
        fromFile: texts.get(rootFrom),
        toFile: texts.get(rootTo),
        carry: params.rootCarry,
        folder: servers,
      }).root
    : root;
  const sourceFile = source.exists
    ? (texts.get(inFolder(source, carry.from)) ?? null)
    : null;
  const targetOwn = intoRoot ? rootOwn : target.own;
  const targetFile = intoRoot
    ? (texts.get(rootTo) ?? null)
    : target.exists
      ? (texts.get(inFolder(target, carry.to)) ?? null)
      : null;
  // Rules the environment it moves to holds under its name already: the
  // move waits for which ones the server follows there.
  let held: HeldRules | "same" | undefined;
  const carried = (answer?: HeldRules) =>
    carriedFolderTexts({
      rootOwn,
      sourceOwn: source.own,
      sourceFile,
      targetOwn,
      targetFile,
      from: carry.from,
      to: carry.to,
      mode: carry.mode,
      ...(answer ? { held: answer } : {}),
      servers,
    });
  if (carry.mode === "move" && carry.source !== DEFAULT_ENVIRONMENT_KEY) {
    const bound = nameBoundElsewhere({
      root: rootOwn,
      level: intoRoot ? "" : targetOwn,
      name: carry.to,
    });
    if (
      bound ||
      nameHeld({ root: null, level: targetOwn, name: carry.to }) ||
      (targetFile !== null && serverFileHoldsRules(targetFile))
    ) {
      const choice = !bound && !serverAliases(targetOwn).has(carry.to);
      if (!choice) return { refusal: "held", choice };
      // Its own rules would leave what it goes to as it is: either answer
      // writes the same, so there is nothing to ask.
      const replaced = await carried("replace");
      if (
        "target" in replaced &&
        replaced.target.own === targetOwn &&
        replaced.target.file === targetFile
      )
        held = "same";
      else if (!carry.held) return { refusal: "held", choice };
      else held = carry.held;
    }
  }
  const result = await carried(held === "same" ? "keep" : held);
  if ("conflict" in result)
    return { refusal: "conflict", annotator: result.conflict };
  if ("unfollowable" in result) return { refusal: "unfollowable" };
  if (
    target.key === DEFAULT_ENVIRONMENT_KEY &&
    !intoRoot &&
    (result.target.own !== target.own || result.target.file !== null)
  )
    return { refusal: "followed" };

  const files = new Map<string, string | null>();
  const created: string[] = [];
  /** One folder's files as the carry-over leaves them. */
  const write = (
    folder: typeof source,
    after: {
      own: string;
      files: Array<[string, string | null, string | null]>;
    },
  ) => {
    const changed = after.files.filter(([, was, now]) => was !== now);
    if (folder.key === DEFAULT_ENVIRONMENT_KEY) return;
    if (after.own === folder.own && changed.length === 0) return;
    if (!folder.exists) {
      created.push(folder.folder);
      files.set(
        `${folder.folder}/${ENVIRONMENT_MANIFEST_FILE}`,
        environmentManifestText({
          key: folder.key,
          name: environments.get(folder.key)?.name ?? folder.key,
          organizationId,
        }),
      );
    }
    // A new folder's policy is written whole: without it, the environment
    // would follow an empty policy rather than its stored one.
    if (after.own !== folder.own || !folder.exists)
      files.set(`${folder.folder}/${ENVIRONMENT_POLICY_FILE}`, after.own);
    for (const [path, , now] of changed) files.set(path, now);
  };
  const targetFiles: Array<[string, string | null, string | null]> = [
    [inFolder(target, carry.to), targetFile, result.target.file],
  ];
  if (carry.mode === "rename")
    targetFiles.push([inFolder(source, carry.from), sourceFile, null]);
  if (intoRoot) {
    if (result.target.own !== rootOwn)
      files.set(params.rootName, result.target.own);
    if (result.target.file !== targetFile)
      files.set(rootTo, result.target.file);
  } else write(target, { own: result.target.own, files: targetFiles });
  if (carry.mode === "move" && result.source)
    write(source, {
      own: result.source.own,
      files: [[inFolder(source, carry.from), sourceFile, null]],
    });
  return {
    files,
    folders: { source: source.folder, target: target.folder, created },
    ...(held ? { held } : {}),
  };
}

// ===

/** The trailer of a commit that carries Guardrails between environments' folders. */
const FOLDER_CARRY_OVER_TRAILER = "Carries-environment-guardrails";

/**
 * A clone's texts in the target environment, or a rename's before the old
 * prefix leaves: see `carriedFolderTexts`.
 */
async function clonedFolderTexts(params: {
  rootOwn: string;
  sourceOwn: string;
  sourceFile: string | null;
  target: FolderTexts;
  from: string;
  to: string;
  servers: string;
}): Promise<FolderTexts | { conflict: string } | { unfollowable: true }> {
  const { rootOwn, sourceOwn, target, from, to } = params;
  const names = serverNamesReaching({
    root: rootOwn,
    level: sourceOwn,
    prefix: from,
  });
  const rootAliases = serverAliases(rootOwn);
  const targetAliases = serverAliases(target.own);
  const inTarget = (namespace: string) =>
    levelTargets({ namespace, level: targetAliases, root: rootAliases });
  const reaches = (namespace: string) => inTarget(namespace).includes(to);

  // The source environment's own rules for it, then the root's that would
  // not reach it where it is now and the root holds no copy of.
  let own = target.own;
  for (const added of [
    {
      content: sourceOwn,
      from: names.filter((name) => name.inLevel),
      annotators: true,
      root: false,
    },
    {
      content: rootOwn,
      from: names.filter((name) => name.inRoot && !reaches(name.namespace)),
      // The root's annotators are every level's to route to.
      annotators: false,
      root: true,
    },
  ]) {
    const copied = copiedRules({
      content: added.content,
      from: added.from.map((name) => name.namespace),
      to,
      annotators: added.annotators,
      unless: added.root ? [own, rootOwn] : [own],
    });
    if (copied === "") continue;
    const written = withServerGuardrailsAdded({ content: own, added: copied });
    if ("conflict" in written) return written;
    own = written.content;
  }
  // A name that holds no rules of its own is a battery's: it joins it.
  const joined = names.filter(
    (name) =>
      name.bound && !name.inLevel && !name.inRoot && !reaches(name.namespace),
  );
  const bound = await withBindings(
    own,
    joined.map((name) => ({
      namespace: name.namespace,
      servers: [...new Set([...inTarget(name.namespace), to])],
    })),
  );
  if (bound === null) return { unfollowable: true };

  // The source environment's file, under the other prefix.
  const file = withFileCopies({
    file: target.file,
    prefix: to,
    copy:
      params.sourceFile === null || from === to
        ? params.sourceFile
        : withServerRulesPrefix({ content: params.sourceFile, from, to }),
  });
  if ("conflict" in file) return file;
  return withFileIncluded({
    own: bound,
    file: file.content,
    before: target.file,
    path: serverRulesPath(params.servers, to),
    servers: params.servers,
  });
}

/**
 * The rules a text holds under these names, written under `to`, less each
 * one whose key, under `to`, a text of `unless` holds already.
 */
function copiedRules(params: {
  content: string;
  from: readonly string[];
  to: string;
  annotators: boolean;
  unless: readonly string[];
}): string {
  if (params.from.length === 0) return "";
  let copied = serverGuardrailsOf({
    content: params.content,
    from: params.from,
    to: params.to,
    annotators: params.annotators,
  });
  for (const held of params.unless)
    if (copied !== "")
      copied = serverGuardrailsOf({
        content: copied,
        from: [params.to],
        to: null,
        annotators: params.annotators,
        unless: held,
      });
  return copied;
}

/**
 * A server file with another file's rules written in after its own, less
 * those of a key it holds already. A file that holds no rule, as one a
 * deletion commented out whole, is replaced. Null when neither holds a rule
 * and there was no file.
 */
function withFileCopies(params: {
  file: string | null;
  /** The prefix the file is named for, which the copy is written under. */
  prefix: string;
  copy: string | null;
}): { content: string | null } | { conflict: string } {
  const { file, copy } = params;
  if (copy === null || !serverFileHoldsRules(copy)) return { content: file };
  if (file === null || !serverFileHoldsRules(file)) return { content: copy };
  const added = serverGuardrailsOf({
    content: copy,
    from: [params.prefix],
    to: null,
    annotators: true,
    unless: file,
  });
  if (added === "") return { content: file };
  const written = withServerGuardrailsAdded({ content: file, added });
  if ("conflict" in written) return { conflict: written.conflict };
  return { content: written.content };
}

/**
 * The policy with its folder's servers' files included, when its file for
 * the server is written and it does not include it yet.
 */
async function withFileIncluded(params: {
  own: string;
  file: string | null;
  before: string | null;
  path: string;
  servers: string;
}): Promise<FolderTexts> {
  const { own, file } = params;
  if (
    file === null ||
    file === params.before ||
    includesServerRules(own, params.path)
  )
    return { own, file };
  // A policy with no `include` yet starts with it, as a person writes one.
  if (parsePolicyToml(own)?.include === undefined) {
    const entry = `include = [${JSON.stringify(serverRulesInclude(params.servers))}]\n`;
    const included = own.trim() === "" ? entry : `${entry}\n${own}`;
    if (includesServerRules(included, params.path))
      return { own: included, file };
  }
  return {
    own: await withServerRulesFolderIncluded(own, params.servers),
    file,
  };
}

/**
 * The text with these `[aliases.mcp]` lines set, the rest as written: a line
 * that would stand for no server is taken out. Null when OpenAPPA's editor
 * refuses the edit.
 */
async function withBindings(
  content: string,
  bindings: readonly ServerBinding[],
): Promise<string | null> {
  if (bindings.length === 0) return content;
  const native = await import("@archestra/openappa-rs");
  const unbound = bindings
    .filter((binding) => binding.servers.length === 0)
    .map((binding) => binding.namespace);
  const edited = await native.editOpenappaPolicy(content, [
    ...bindings
      .filter((binding) => binding.servers.length > 0)
      .map((binding) => ({ kind: "bindServers", ...binding })),
    ...(unbound.length > 0
      ? [{ kind: "unbindServers", namespaces: unbound }]
      : []),
  ]);
  return edited.content ?? null;
}
