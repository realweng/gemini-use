export type ErrorCode =
  | "INVALID_INPUT"
  | "PATH_OUTSIDE_ROOT"
  | "SYMLINK_ESCAPE"
  | "NOT_FOUND"
  | "ALREADY_EXISTS"
  | "BINARY_FILE"
  | "HASH_MISMATCH"
  | "AMBIGUOUS_MATCH"
  | "COMMAND_BLOCKED"
  | "RG_NOT_FOUND"
  | "TIMEOUT"
  | "PROVIDER_NOT_FOUND"
  | "CONCURRENCY_LIMIT"
  | "UNSUPPORTED_ISOLATION"
  | "NOT_GIT_REPO"
  | "UNBORN_HEAD"
  | "CHECKPOINT_NOT_FOUND"
  | "FORBIDDEN_PATH"
  | "CROSS_REPO_EDIT"
  | "SYMLINK_NOT_ALLOWED"
  | "BATCH_TOO_LARGE"
  | "CONCURRENT_MODIFICATION"
  | "BATCH_COMMIT_FAILED"
  | "PROCESS_LIMIT_REACHED"
  | "PROCESS_NOT_FOUND"
  | "PROCESS_ALREADY_RUNNING"
  | "HEALTH_CHECK_BLOCKED"
  | "SKILL_NOT_FOUND"
  | "SKILL_PATH_ESCAPE"
  | "UNSUPPORTED_PLATFORM_SCRIPT"
  | "PERMISSION_DENIED"
  | "INTERNAL_ERROR";

export class AppError extends Error {
  readonly code: ErrorCode;
  readonly details?: Record<string, unknown>;

  constructor(code: ErrorCode, message: string, details?: Record<string, unknown>) {
    super(message);
    this.name = "AppError";
    this.code = code;
    this.details = details;
  }

  toJSON() {
    return {
      error: {
        code: this.code,
        message: this.message,
        ...(this.details ? { details: this.details } : {}),
      },
    };
  }
}

export function toMcpError(err: unknown) {
  const appErr =
    err instanceof AppError
      ? err
      : new AppError("INTERNAL_ERROR", err instanceof Error ? err.message : String(err));

  return {
    content: [{ type: "text" as const, text: JSON.stringify(appErr.toJSON()) }],
    isError: true,
  };
}

export function toMcpOk(text: string) {
  return {
    content: [{ type: "text" as const, text }],
  };
}
