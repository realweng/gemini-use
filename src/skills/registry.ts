import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import YAML from "yaml";
import { expandHome } from "../config/loader.js";
import { AppError } from "../errors.js";

const SCAN_TTL_MS = 5_000;
const TOC_THRESHOLD_CHARS = 8_000;
const DEFAULT_READ_MAX_CHARS = 12_000;
const DEFAULT_LIST_MAX_CHARS = 6_000;

export interface SkillEntry {
  id: string;
  name: string;
  description: string;
  scope: string | null;
  kind: "skill" | "agent";
  rootDir: string;
  skillDir: string;
  entryFile: string;
  mtimeMs: number;
  size: number;
  scriptsDirMtimeMs: number | null;
  scripts: string[];
  references: string[];
  resources: string[];
  agents: string[];
}

export interface HeadingTocEntry {
  level: number;
  title: string;
  line: number;
  charOffset: number;
  charEnd: number;
}

function normalizeRealRoot(rawRoot: string): string | null {
  const resolved = path.resolve(expandHome(rawRoot));
  try {
    return fs.realpathSync(resolved);
  } catch {
    return null;
  }
}

function isContainedIn(realTarget: string, realDir: string): boolean {
  const fold = process.platform === "win32" || process.platform === "darwin";
  const t = fold ? path.resolve(realTarget).toLowerCase() : path.resolve(realTarget);
  const d = fold ? path.resolve(realDir).toLowerCase() : path.resolve(realDir);
  const rel = path.relative(d, t);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

function parseFrontmatter(content: string): { name?: string; description?: string } {
  const m = content.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
  if (!m || !m[1]) return {};
  try {
    const parsed = YAML.parse(m[1]);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const obj = parsed as Record<string, unknown>;
    return {
      name: typeof obj.name === "string" ? obj.name.trim() : undefined,
      description:
        typeof obj.description === "string"
          ? obj.description.replace(/\s+/g, " ").trim()
          : undefined,
    };
  } catch {
    return {};
  }
}

async function listSubdirFiles(baseDir: string, subName: string): Promise<string[]> {
  const subPath = path.join(baseDir, subName);
  const results: string[] = [];
  let st: fs.Stats;
  try {
    st = await fsp.stat(subPath);
    if (!st.isDirectory()) return results;
  } catch {
    return results;
  }

  const walk = async (dir: string, relPrefix: string, depth: number): Promise<void> => {
    if (depth > 3 || results.length >= 64) return;
    let entries: fs.Dirent[];
    try {
      entries = await fsp.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      if (ent.name.startsWith(".")) continue;
      const rel = relPrefix ? `${relPrefix}/${ent.name}` : ent.name;
      if (ent.isDirectory()) {
        await walk(path.join(dir, ent.name), rel, depth + 1);
      } else if (ent.isFile() || ent.isSymbolicLink()) {
        results.push(rel);
      }
    }
  };

  await walk(subPath, "", 0);
  return results;
}

export function extractMarkdownToc(content: string): HeadingTocEntry[] {
  const lines = content.split(/\r?\n/);
  const headings: HeadingTocEntry[] = [];
  let offset = 0;
  let inCodeFence = false;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (/^```/.test(line.trim())) {
      inCodeFence = !inCodeFence;
    } else if (!inCodeFence) {
      const m = line.match(/^(#{1,4})\s+(.+?)\s*$/);
      if (m && m[1] && m[2]) {
        headings.push({
          level: m[1].length,
          title: m[2].trim(),
          line: i + 1,
          charOffset: offset,
          charEnd: content.length,
        });
      }
    }
    offset += line.length + 1;
  }

  for (let i = 0; i < headings.length; i++) {
    const cur = headings[i]!;
    for (let j = i + 1; j < headings.length; j++) {
      if (headings[j]!.level <= cur.level) {
        cur.charEnd = headings[j]!.charOffset;
        break;
      }
    }
  }

  return headings;
}

export class SkillRegistry {
  private readonly rawRoots: string[];
  private readonly maxListEntries: number;
  private readonly readMaxChars: number;
  private cachedEntries = new Map<string, SkillEntry>();
  private lastScanAt = 0;

  constructor(options: { roots: string[]; maxListEntries?: number; readMaxChars?: number }) {
    this.rawRoots = options.roots;
    this.maxListEntries = Math.max(1, Math.min(options.maxListEntries ?? 25, 50));
    this.readMaxChars = Math.max(1000, Math.min(options.readMaxChars ?? DEFAULT_READ_MAX_CHARS, 12_000));
  }

  getConfiguredRoots(): string[] {
    return this.rawRoots
      .map((r) => normalizeRealRoot(r))
      .filter((r): r is string => r !== null);
  }

  private async scanSkillDir(
    id: string,
    scope: string | null,
    rootDir: string,
    skillDir: string
  ): Promise<SkillEntry | null> {
    const entryFile = path.join(skillDir, "SKILL.md");
    let st: fs.Stats;
    try {
      st = await fsp.stat(entryFile);
      if (!st.isFile()) return null;
    } catch {
      return null;
    }

    let scriptsDirMtimeMs: number | null = null;
    try {
      const sSt = await fsp.stat(path.join(skillDir, "scripts"));
      if (sSt.isDirectory()) scriptsDirMtimeMs = sSt.mtimeMs;
    } catch {
      scriptsDirMtimeMs = null;
    }

    const prev = this.cachedEntries.get(id);
    if (
      prev &&
      prev.entryFile === entryFile &&
      prev.mtimeMs === st.mtimeMs &&
      prev.size === st.size &&
      prev.scriptsDirMtimeMs === scriptsDirMtimeMs
    ) {
      return prev;
    }

    let content = "";
    try {
      content = await fsp.readFile(entryFile, "utf8");
    } catch {
      return null;
    }

    const fm = parseFrontmatter(content);
    const [scripts, references, resources, agents] = await Promise.all([
      listSubdirFiles(skillDir, "scripts"),
      listSubdirFiles(skillDir, "references"),
      listSubdirFiles(skillDir, "resources"),
      listSubdirFiles(skillDir, "agents"),
    ]);

    return {
      id,
      name: fm.name || id,
      description: fm.description || "",
      scope,
      kind: "skill",
      rootDir,
      skillDir,
      entryFile,
      mtimeMs: st.mtimeMs,
      size: st.size,
      scriptsDirMtimeMs,
      scripts,
      references,
      resources,
      agents,
    };
  }

  async refresh(force = false): Promise<Map<string, SkillEntry>> {
    const now = Date.now();
    if (!force && now - this.lastScanAt < SCAN_TTL_MS && this.cachedEntries.size > 0) {
      return this.cachedEntries;
    }

    const next = new Map<string, SkillEntry>();
    const roots = this.getConfiguredRoots();

    for (const rootDir of roots) {
      // 1. Scan <root>/skills
      const skillsBase = path.join(rootDir, "skills");
      let skillDirents: fs.Dirent[] = [];
      try {
        skillDirents = await fsp.readdir(skillsBase, { withFileTypes: true });
      } catch {
        skillDirents = [];
      }

      for (const ent of skillDirents.sort((a, b) => a.name.localeCompare(b.name))) {
        // Skip .disabled-* and hidden entries, and ignore stray top-level .md files
        if (ent.name.startsWith(".")) continue;
        if (!ent.isDirectory() && !ent.isSymbolicLink()) continue;

        const fullPath = path.join(skillsBase, ent.name);
        let realEnt: string;
        try {
          realEnt = await fsp.realpath(fullPath);
          const st = await fsp.stat(realEnt);
          if (!st.isDirectory()) continue;
        } catch {
          continue;
        }

        if (ent.name.startsWith("@")) {
          // Descend 1 level into @scope directories
          let scopedDirents: fs.Dirent[] = [];
          try {
            scopedDirents = await fsp.readdir(realEnt, { withFileTypes: true });
          } catch {
            continue;
          }
          for (const sub of scopedDirents.sort((a, b) => a.name.localeCompare(b.name))) {
            if (sub.name.startsWith(".")) continue;
            if (!sub.isDirectory() && !sub.isSymbolicLink()) continue;
            const subPath = path.join(realEnt, sub.name);
            let realSub: string;
            try {
              realSub = await fsp.realpath(subPath);
              const st = await fsp.stat(realSub);
              if (!st.isDirectory()) continue;
            } catch {
              continue;
            }
            const id = `${ent.name}/${sub.name}`;
            if (next.has(id)) continue; // First configured root wins
            const parsed = await this.scanSkillDir(id, ent.name, rootDir, realSub);
            if (parsed) next.set(id, parsed);
          }
        } else {
          const id = ent.name;
          if (next.has(id)) continue;
          const parsed = await this.scanSkillDir(id, null, rootDir, realEnt);
          if (parsed) next.set(id, parsed);
        }
      }

      // 2. Scan <root>/agents as read-only @agents/<name> namespace
      const agentsBase = path.join(rootDir, "agents");
      let agentDirents: fs.Dirent[] = [];
      try {
        agentDirents = await fsp.readdir(agentsBase, { withFileTypes: true });
      } catch {
        agentDirents = [];
      }
      for (const ent of agentDirents.sort((a, b) => a.name.localeCompare(b.name))) {
        if (ent.name.startsWith(".") || !ent.name.endsWith(".md")) continue;
        const fullPath = path.join(agentsBase, ent.name);
        let realFile: string;
        let st: fs.Stats;
        try {
          realFile = await fsp.realpath(fullPath);
          st = await fsp.stat(realFile);
          if (!st.isFile()) continue;
        } catch {
          continue;
        }
        const id = `@agents/${ent.name.replace(/\.md$/i, "")}`;
        if (next.has(id)) continue;

        const prev = this.cachedEntries.get(id);
        if (prev && prev.entryFile === realFile && prev.mtimeMs === st.mtimeMs) {
          next.set(id, prev);
          continue;
        }
        let content = "";
        try {
          content = await fsp.readFile(realFile, "utf8");
        } catch {
          continue;
        }
        const fm = parseFrontmatter(content);
        next.set(id, {
          id,
          name: fm.name || id,
          description: fm.description || "",
          scope: "@agents",
          kind: "agent",
          rootDir,
          skillDir: path.dirname(realFile),
          entryFile: realFile,
          mtimeMs: st.mtimeMs,
          size: st.size,
          scriptsDirMtimeMs: null,
          scripts: [],
          references: [],
          resources: [],
          agents: [],
        });
      }
    }

    this.cachedEntries = next;
    this.lastScanAt = now;
    return next;
  }

  async list(options: { query?: string; scope?: string; limit?: number } = {}): Promise<string> {
    const all = Array.from((await this.refresh()).values());
    const query = options.query?.trim().toLowerCase();
    const scope = options.scope?.trim().toLowerCase();
    const limit = Math.max(1, Math.min(options.limit ?? this.maxListEntries, 50));

    let filtered = all;
    if (scope) {
      filtered = filtered.filter((e) => (e.scope ?? "").toLowerCase() === scope);
    }
    if (query) {
      filtered = filtered.filter(
        (e) =>
          e.id.toLowerCase().includes(query) ||
          e.name.toLowerCase().includes(query) ||
          e.description.toLowerCase().includes(query)
      );
    }

    const total = filtered.length;
    const sliced = filtered.slice(0, limit);
    const lines: string[] = [
      `Skills (${sliced.length} of ${total} matched; roots: ${this.getConfiguredRoots().join(", ") || "none"})`,
    ];

    let chars = lines[0]!.length;
    for (const item of sliced) {
      const desc =
        item.description.length > 100
          ? `${item.description.slice(0, 97)}...`
          : item.description || "(no description)";
      const scriptsTag = item.scripts.length > 0 ? ` [scripts: ${item.scripts.length}]` : "";
      const line = `- ${item.id} — ${desc}${scriptsTag}`;
      if (chars + line.length + 1 > DEFAULT_LIST_MAX_CHARS) {
        lines.push(`... (output truncated at ${DEFAULT_LIST_MAX_CHARS} chars; refine query or scope)`);
        break;
      }
      lines.push(line);
      chars += line.length + 1;
    }

    if (total > sliced.length) {
      lines.push(`(${total - sliced.length} more skills omitted; pass query, scope, or higher limit <= 50)`);
    }

    return lines.join("\n");
  }

  async getSkill(skillId: string): Promise<SkillEntry> {
    const trimmed = skillId.trim();
    const map = await this.refresh();
    const direct = map.get(trimmed);
    if (direct) return direct;

    // Fallback case-insensitive match by id or frontmatter name
    const lower = trimmed.toLowerCase();
    for (const entry of map.values()) {
      if (entry.id.toLowerCase() === lower || entry.name.toLowerCase() === lower) {
        return entry;
      }
    }

    throw new AppError(
      "SKILL_NOT_FOUND",
      `Skill "${skillId}" not found in configured roots (${this.getConfiguredRoots().join(", ") || "none"}).`
    );
  }

  async resolveReadFile(skillId: string, relativeFile?: string): Promise<{ skill: SkillEntry; realFile: string }> {
    const skill = await this.getSkill(skillId);
    if (!relativeFile || !relativeFile.trim()) {
      const realEntry = await fsp.realpath(skill.entryFile);
      const realSkillDir = await fsp.realpath(skill.skillDir);
      if (!isContainedIn(realEntry, realSkillDir)) {
        throw new AppError("SKILL_PATH_ESCAPE", `Skill entry file escapes skill directory: ${skill.id}`);
      }
      return { skill, realFile: realEntry };
    }

    if (skill.kind === "agent") {
      throw new AppError("INVALID_INPUT", `Agent persona "${skill.id}" is a single file; omit "file" parameter.`);
    }

    const realSkillDir = await fsp.realpath(skill.skillDir);
    const candidate = path.resolve(realSkillDir, relativeFile.trim());
    let realTarget: string;
    try {
      realTarget = await fsp.realpath(candidate);
    } catch {
      throw new AppError("NOT_FOUND", `File "${relativeFile}" not found in skill "${skill.id}".`);
    }

    if (!isContainedIn(realTarget, realSkillDir)) {
      throw new AppError(
        "SKILL_PATH_ESCAPE",
        `Requested file "${relativeFile}" resolves outside skill directory "${skill.id}".`
      );
    }

    return { skill, realFile: realTarget };
  }

  async resolveExecutableScript(
    skillId: string,
    scriptRelPath: string
  ): Promise<{ skill: SkillEntry; realScript: string }> {
    const skill = await this.getSkill(skillId);
    if (skill.kind === "agent") {
      throw new AppError("INVALID_INPUT", `Agent persona "${skill.id}" has no executable scripts.`);
    }

    const cleaned = scriptRelPath.trim();
    if (!cleaned || cleaned.includes("\0") || path.isAbsolute(cleaned) || /^[a-zA-Z]:/.test(cleaned)) {
      throw new AppError(
        "INVALID_INPUT",
        `Script path must be relative to <skillDir>/scripts/ (got "${scriptRelPath}").`
      );
    }

    const realSkillDir = await fsp.realpath(skill.skillDir);
    const scriptsDir = path.join(realSkillDir, "scripts");
    let realScriptsDir: string;
    try {
      realScriptsDir = await fsp.realpath(scriptsDir);
    } catch {
      throw new AppError("NOT_FOUND", `Skill "${skill.id}" has no scripts/ directory.`);
    }

    if (!isContainedIn(realScriptsDir, realSkillDir) || realScriptsDir === realSkillDir) {
      throw new AppError(
        "SKILL_PATH_ESCAPE",
        `Skill "${skill.id}" scripts/ directory resolves outside skill directory.`
      );
    }

    const candidate = path.resolve(realScriptsDir, cleaned);
    let realScript: string;
    try {
      realScript = await fsp.realpath(candidate);
    } catch {
      throw new AppError(
        "NOT_FOUND",
        `Script "${cleaned}" not found under ${skill.id}/scripts/. Available: ${skill.scripts.join(", ") || "none"}.`
      );
    }

    if (!isContainedIn(realScript, realScriptsDir) || realScript === realScriptsDir) {
      throw new AppError(
        "SKILL_PATH_ESCAPE",
        `Script "${scriptRelPath}" resolves outside "${skill.id}/scripts/".`
      );
    }

    const st = await fsp.stat(realScript);
    if (!st.isFile()) {
      throw new AppError("INVALID_INPUT", `Script target "${scriptRelPath}" is not a regular file.`);
    }

    return { skill, realScript };
  }

  async read(options: {
    skill: string;
    file?: string;
    section?: string;
    offset?: number;
    limit?: number;
  }): Promise<string> {
    const { skill, realFile } = await this.resolveReadFile(options.skill, options.file);
    // Normalize CRLF -> LF once so TOC char offsets and section/offset slices never drift on Windows
    const content = (await fsp.readFile(realFile, "utf8")).replace(/\r\n/g, "\n");
    const maxChars = Math.max(500, Math.min(options.limit ?? this.readMaxChars, this.readMaxChars));

    const headerLines = [
      `Skill: ${skill.id} | File: ${path.relative(skill.skillDir, realFile) || path.basename(realFile)} (${content.length} chars)`,
    ];
    if (!options.file && skill.kind === "skill") {
      const assets: string[] = [];
      if (skill.scripts.length > 0) assets.push(`scripts: ${skill.scripts.join(", ")}`);
      if (skill.references.length > 0) assets.push(`references: ${skill.references.join(", ")}`);
      if (skill.resources.length > 0) assets.push(`resources: ${skill.resources.join(", ")}`);
      if (skill.agents.length > 0) assets.push(`agents: ${skill.agents.join(", ")}`);
      if (assets.length > 0) {
        headerLines.push(`Assets: ${assets.join(" | ")}`);
      }
    }

    // Section extraction by Markdown heading
    if (options.section && options.section.trim()) {
      const needle = options.section.trim().toLowerCase();
      const toc = extractMarkdownToc(content);
      const match = toc.find((h) => h.title.toLowerCase().includes(needle));
      if (!match) {
        throw new AppError(
          "NOT_FOUND",
          `Section "${options.section}" not found in ${skill.id}. Available headings: ${toc.map((h) => h.title).slice(0, 15).join(", ")}`
        );
      }
      const slice = content.slice(match.charOffset, Math.min(match.charEnd, match.charOffset + maxChars));
      const truncated = match.charEnd - match.charOffset > maxChars;
      return [
        ...headerLines,
        `Section: "${match.title}" (chars ${match.charOffset}-${match.charOffset + slice.length} of ${content.length}${truncated ? ", truncated" : ""})`,
        "",
        slice,
      ].join("\n");
    }

    // Explicit char offset pagination
    if (options.offset !== undefined) {
      const start = Math.max(0, options.offset);
      const slice = content.slice(start, start + maxChars);
      const nextOffset = start + slice.length;
      const more = nextOffset < content.length;
      return [
        ...headerLines,
        `Range: chars ${start}-${nextOffset} of ${content.length}${more ? ` (next offset=${nextOffset})` : " (EOF)"}`,
        "",
        slice,
      ].join("\n");
    }

    // Large file TOC mode (> 8,000 chars)
    if (content.length > TOC_THRESHOLD_CHARS) {
      const toc = extractMarkdownToc(content);
      const fmMatch = content.match(/^---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/);
      const tocLines = toc.map(
        (h) => `${"  ".repeat(h.level - 1)}- ${h.title} (line ${h.line}, offset ${h.charOffset}, ${h.charEnd - h.charOffset} chars)`
      );
      return [
        ...headerLines,
        `Mode: TOC (file exceeds ${TOC_THRESHOLD_CHARS} chars; pass section="<heading>" or offset=0 to read body)`,
        ...(fmMatch ? ["", fmMatch[0].trim()] : []),
        "",
        "## Table of Contents",
        ...(tocLines.length > 0 ? tocLines : ["(no Markdown headings found; pass offset=0 to paginate)"]),
      ].join("\n");
    }

    return [...headerLines, "", content].join("\n");
  }
}
