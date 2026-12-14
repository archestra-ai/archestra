/** The environment a sandbox runs in: its egress policy and its namespace. */
export interface EnvironmentTarget {
  environmentId: string;
  namespace: string;
}

/** A command in a sandbox's history. */
export interface ReplayCommand {
  /** The id the command's live run was persisted under. */
  id: string;
  command: string;
  cwd?: string;
  timeoutSeconds: number;
}

/**
 * A file written into the sandbox at its place in the history. `path` is
 * absolute, under the sandbox roots.
 */
export interface ReplayInputFile {
  path: string;
  encoding: string;
  content: string;
  /**
   * When set, the bytes come from this platform-local file instead of
   * `content` (which is then empty). It must resolve under the request's
   * spool root.
   */
  hostPath?: string;
}

/** A skill's files, relative to its root under `/skills/<skillName>`. */
export interface SnapshotFile {
  skillName: string;
  path: string;
  encoding: string;
  content: string;
}

/** A skill mounted into the sandbox at its place in the history. */
export interface ReplaySkillMount {
  skillName: string;
  files: SnapshotFile[];
}

/**
 * One step of a sandbox's history. Exactly one of `command`, `file` and
 * `skillMount` is set, as `kind` says (`"command"`, `"file"`, `"skill_mount"`).
 */
export interface ReplayEntry {
  kind: string;
  command?: ReplayCommand;
  file?: ReplayInputFile;
  skillMount?: ReplaySkillMount;
}

/**
 * A variable only the live command sees: never written to the sandbox's
 * files, never part of its history.
 */
export interface SecretEnvVar {
  name: string;
  value: string;
}
