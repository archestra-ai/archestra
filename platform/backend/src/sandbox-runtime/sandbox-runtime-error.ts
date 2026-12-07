export type NativeSandboxErrorCode =
  | "ARCHESTRA_ARTIFACT_NOT_FOUND"
  | "ARCHESTRA_ARTIFACT_TOO_LARGE"
  | "ARCHESTRA_COMMAND_FAILED"
  | "ARCHESTRA_ENGINE_UNREACHABLE"
  | "ARCHESTRA_INTERNAL"
  | "ARCHESTRA_INVALID_INPUT"
  | "ARCHESTRA_SANDBOX_HISTORY_LIMIT"
  | "ARCHESTRA_SANDBOX_IMAGE_PULL_FAILED";

export class SandboxRuntimeError extends Error {
  readonly code: NativeSandboxErrorCode;
  constructor(
    message: string,
    code: NativeSandboxErrorCode = "ARCHESTRA_INTERNAL",
  ) {
    super(message);
    this.name = "SandboxRuntimeError";
    this.code = code;
  }
}
