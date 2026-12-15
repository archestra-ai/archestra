const NODE_CODE_LOADING_OPTIONS = [
  "--import",
  "--require",
  "-r",
  "--experimental-loader",
  "--loader",
  "--inspect",
  "--inspect-brk",
  "--debug",
  "--debug-brk",
];
const RUBY_CODE_LOADING_OPTIONS = ["-r", "--require", "-e", "--eval"];
const JAVA_AGENT_OPTIONS = ["-agentlib", "-agentpath", "-javaagent"];
const NATIVE_LIBRARY_ENV_KEYS = new Set([
  "LD_PRELOAD",
  "LD_LIBRARY_PATH",
  "LD_AUDIT",
]);
const SHELL_STARTUP_ENV_KEYS = new Set(["BASH_ENV", "ENV"]);
const PYTHON_STARTUP_ENV_KEYS = new Set(["PYTHONINSPECT", "PYTHONSTARTUP"]);

export function normalizeInstallEnvKey(key: string): string {
  return key.toUpperCase().replace(/[^A-Z0-9]/g, "_");
}

export function assertInstallValuesSecure(
  values: Record<string, string> | undefined,
): void {
  for (const [key, value] of Object.entries(values ?? {})) {
    const error = getInstallValueSecurityError(key, value);
    if (error) throw new Error(error);
  }
}

export function assertUserConfigValuesSecure(
  values: Record<string, string> | undefined,
): void {
  const normalizedValues = Object.fromEntries(
    Object.entries(values ?? {}).map(([key, value]) => [
      normalizeInstallEnvKey(key),
      value,
    ]),
  );
  assertInstallValuesSecure(normalizedValues);
}

function getInstallValueSecurityError(
  key: string,
  value: string,
): string | null {
  if (NATIVE_LIBRARY_ENV_KEYS.has(key) && value.trim()) {
    return `${key} can load native code and is not allowed for installation`;
  }
  if (SHELL_STARTUP_ENV_KEYS.has(key) && value.trim()) {
    return `${key} can execute a shell startup file and is not allowed for installation`;
  }
  if (PYTHON_STARTUP_ENV_KEYS.has(key) && value.trim()) {
    return `${key} can execute Python startup code and is not allowed for installation`;
  }
  if (
    key === "NODE_OPTIONS" &&
    hasAnyOption(value, NODE_CODE_LOADING_OPTIONS)
  ) {
    return "NODE_OPTIONS contains a code-loading or debugging option that is not allowed for installation";
  }
  if (key === "RUBYOPT" && hasAnyOption(value, RUBY_CODE_LOADING_OPTIONS)) {
    return "RUBYOPT contains a code-loading option that is not allowed for installation";
  }
  if (
    (key === "JAVA_TOOL_OPTIONS" || key === "JDK_JAVA_OPTIONS") &&
    hasAnyOption(value, JAVA_AGENT_OPTIONS)
  ) {
    return `${key} contains a code-loading agent option that is not allowed for installation`;
  }
  return null;
}

function hasAnyOption(value: string, options: string[]): boolean {
  const tokens = value
    .trim()
    .split(/\s+/)
    .filter(Boolean)
    .map((token) => token.replace(/^['"]+|['"]+$/g, ""));
  return options.some((option) =>
    tokens.some((token) => {
      if (token === option || token.startsWith(`${option}=`)) return true;
      if (option === "-r" || option === "-e") {
        return token.startsWith(option) && !token.startsWith("--");
      }
      if (option.startsWith("-") && !option.startsWith("--")) {
        return token.startsWith(`${option}:`);
      }
      return false;
    }),
  );
}
