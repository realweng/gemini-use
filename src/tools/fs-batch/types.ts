import type { FsToolsContext } from "../fs.js";
import type { ShellRunner } from "../shell.js";

export const TWO_MB = 2 * 1024 * 1024;
export const MAX_BATCH_MEMORY_BYTES = 16 * 1024 * 1024;
export const BINARY_SAMPLE_BYTES = 8192;

export interface FsReadManyItem {
  path: string;
  mode?: "full" | "outline";
  start_line?: number;
  end_line?: number;
  max_lines?: number;
}

export interface FsReadManyInput {
  items: FsReadManyItem[];
  mode?: "full" | "outline";
  continue_on_error?: boolean;
}

export type FsBatchEditMode =
  | "replace"
  | "create"
  | "overwrite"
  | "patch"
  | "delete"
  | "rename";

export interface FsBatchEditItem {
  path: string;
  mode?: FsBatchEditMode;
  old_text?: string;
  new_text?: string;
  patch?: string;
  replace_all?: boolean;
  expected_hash?: string;
  new_path?: string;
  overwrite?: boolean;
}

export interface FsBatchEditInput {
  edits: FsBatchEditItem[];
  dry_run?: boolean;
  auto_checkpoint?: boolean;
  checkpoint_workdir?: string;
  verify_cmds?: string[];
  verify_cwd?: string;
  verify_session_id?: string;
  rollback_on_verify_fail?: boolean;
}

export interface FsBatchContext extends FsToolsContext {
  stateDir?: string;
  shellRunner?: ShellRunner;
}

export interface VirtualFileState {
  canonicalKey: string;
  resolvedPath: string;
  existedOnDisk: boolean;
  existsNow: boolean;
  isSymlink: boolean;
  symlinkTarget: string | null;
  originalBuffer: Buffer | null;
  originalMode: number | null;
  originalMtimeMs: number | null;
  originalSize: number | null;
  initialHash: string | null;
  eol: "\r\n" | "\n";
  currentContent: string;
  dirty: boolean;
  editCount: number;
}

export type PlannedOp =
  | {
      kind: "write";
      path: string;
      canonicalKey: string;
      existedBeforeOp: boolean;
      content: string;
      mode: number | null;
      expectedMtimeMs: number | null;
      expectedSize: number | null;
      isFirstWriteToDiskPath: boolean;
    }
  | {
      kind: "delete";
      path: string;
      canonicalKey: string;
      isSymlink: boolean;
    }
  | {
      kind: "rename";
      fromPath: string;
      toPath: string;
      fromKey: string;
      toKey: string;
      caseOnly: boolean;
      overwrite: boolean;
    };
