import crypto from "node:crypto";
import fsp from "node:fs/promises";
import path from "node:path";
import { atomicWriteWithRetry, executeTwoHopRename, renameWithRetry } from "./path-ops.js";

export type UndoEntry =
  | {
      kind: "restore_file";
      targetPath: string;
      stagedPath: string;
      mode: number | null;
    }
  | {
      kind: "restore_symlink";
      targetPath: string;
      symlinkTarget: string;
    }
  | {
      kind: "remove_created";
      targetPath: string;
      createdDirs: string[];
    }
  | {
      kind: "reverse_rename";
      fromPath: string;
      toPath: string;
      caseOnly: boolean;
      createdDirs: string[];
    };

export class BatchRollbackManager {
  private readonly stagingDir: string;
  private stagingCreated = false;
  private readonly stack: UndoEntry[] = [];
  private seq = 0;

  constructor(sameVolumeAnchorDir: string) {
    this.stagingDir = path.join(
      sameVolumeAnchorDir,
      `.gemini-use-staging-${crypto.randomUUID().slice(0, 8)}`
    );
  }

  private async ensureStagingDir(): Promise<void> {
    if (this.stagingCreated) return;
    await fsp.mkdir(this.stagingDir, { recursive: true, mode: 0o700 });
    this.stagingCreated = true;
  }

  async snapshotFileBeforeMutation(targetPath: string): Promise<void> {
    const st = await fsp.lstat(targetPath);
    if (st.isSymbolicLink()) {
      const linkTarget = await fsp.readlink(targetPath);
      this.stack.push({
        kind: "restore_symlink",
        targetPath,
        symlinkTarget: linkTarget,
      });
      return;
    }

    await this.ensureStagingDir();
    const stagedPath = path.join(this.stagingDir, `snap-${++this.seq}`);
    const content = await fsp.readFile(targetPath);
    await fsp.writeFile(stagedPath, content, { mode: st.mode });
    this.stack.push({
      kind: "restore_file",
      targetPath,
      stagedPath,
      mode: st.mode,
    });
  }

  recordCreated(targetPath: string, createdDirs: string[]): void {
    this.stack.push({ kind: "remove_created", targetPath, createdDirs });
  }

  recordRename(
    fromPath: string,
    toPath: string,
    caseOnly: boolean,
    createdDirs: string[]
  ): void {
    this.stack.push({ kind: "reverse_rename", fromPath, toPath, caseOnly, createdDirs });
  }

  getAppliedCount(): number {
    return this.stack.length;
  }

  async rollbackAll(): Promise<string[]> {
    const errors: string[] = [];
    for (let i = this.stack.length - 1; i >= 0; i--) {
      const entry = this.stack[i]!;
      try {
        if (entry.kind === "remove_created") {
          await fsp.rm(entry.targetPath, { force: true });
          for (let j = entry.createdDirs.length - 1; j >= 0; j--) {
            await fsp.rmdir(entry.createdDirs[j]!).catch(() => {});
          }
        } else if (entry.kind === "reverse_rename") {
          if (entry.caseOnly) {
            await executeTwoHopRename(entry.toPath, entry.fromPath);
          } else {
            await renameWithRetry(entry.toPath, entry.fromPath);
          }
          for (let j = entry.createdDirs.length - 1; j >= 0; j--) {
            await fsp.rmdir(entry.createdDirs[j]!).catch(() => {});
          }
        } else if (entry.kind === "restore_symlink") {
          await fsp.rm(entry.targetPath, { force: true }).catch(() => {});
          await fsp.mkdir(path.dirname(entry.targetPath), { recursive: true });
          await fsp.symlink(entry.symlinkTarget, entry.targetPath);
        } else if (entry.kind === "restore_file") {
          const buf = await fsp.readFile(entry.stagedPath);
          await atomicWriteWithRetry(entry.targetPath, buf, entry.mode);
        }
      } catch (err) {
        const label =
          entry.kind === "reverse_rename" ? `${entry.toPath} -> ${entry.fromPath}` : entry.targetPath;
        errors.push(`${label}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    return errors;
  }

  async cleanup(): Promise<void> {
    if (this.stagingCreated) {
      await fsp.rm(this.stagingDir, { recursive: true, force: true }).catch(() => {});
      this.stagingCreated = false;
    }
  }
}
