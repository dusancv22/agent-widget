import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { ProjectInfo } from '../../shared/types';

/**
 * The list of folders a new chat can be started in.
 *
 * It is built from what Claude Code already knows: the projects in `~/.claude.json`, the
 * transcript folders in `~/.claude/projects` (for when each was last used), the folders of the
 * chats the hub is showing, and other project folders next to those (such as every repository
 * in `source\repos`). A new chat can only be started in a folder on this list, so a phone
 * cannot point an agent at an arbitrary place on the computer.
 */

/** Longest list returned to a screen. */
const MAX_PROJECTS = 200;
/** The list is rebuilt at most this often. */
const CACHE_MS = 30_000;
/** A folder next to known projects is offered too when it contains one of these. */
const PROJECT_MARKERS = ['.git', 'package.json', 'pyproject.toml', 'CLAUDE.md', '.claude', 'Cargo.toml', 'go.mod'];
/** Folders that hold this many known projects are searched for more. */
const MIN_PROJECTS_IN_ROOT = 2;
/** Largest `~/.claude.json` the hub reads. It is normally a few hundred kilobytes. */
const MAX_CLAUDE_JSON_BYTES = 32 * 1024 * 1024;
/**
 * A folder check that takes longer than this counts as "not there". All checks are made off the
 * hub's thread, so a slow disk (an offline network drive) never holds up hook events.
 */
const CHECK_TIMEOUT_MS = 2000;

/** What the list is made from. Collected by `ProjectList`, merged by `mergeProjects`. */
export interface ProjectSources {
  /** The user's home folder, which is never offered itself. */
  home: string;
  /** Project paths from `~/.claude.json`. */
  configured: string[];
  /** Transcript folder name (the encoded project path) and when it last changed. */
  transcriptFolders: Map<string, number>;
  /** Folders of the chats the hub knows, and when each last changed. */
  sessions: Array<{ cwd: string; updatedAt: number }>;
  /** Project folders found next to known ones. */
  discovered: string[];
  /** Folders Claude Code was told to trust (`hasTrustDialogAccepted` in `~/.claude.json`). */
  trusted?: string[];
}

/**
 * Writes a Windows path one way: backslashes, an upper-case drive letter, no trailing
 * separator. Returns undefined for anything that is not an absolute local path. Pure.
 */
export function normalizeProjectPath(value: string): string | undefined {
  if (typeof value !== 'string' || value.length === 0 || value.length > 1024) return undefined;
  let p = value.replace(/\//g, '\\');
  if (!/^[A-Za-z]:\\/.test(p)) return undefined;
  // `..` could lead out of a listed folder; such a path is not taken.
  if (p.split('\\').some((part) => part === '..' || part === '.')) return undefined;
  p = p.replace(/\\{2,}/g, '\\').replace(/\\+$/, '');
  if (p.length <= 2) return undefined; // a bare drive
  return p[0]!.toUpperCase() + p.slice(1);
}

/** How Claude Code names a project's transcript folder: every character other than a letter or digit becomes `-`. Pure. */
export function transcriptFolderName(projectPath: string): string {
  return projectPath.replace(/[^a-zA-Z0-9]/g, '-');
}

/**
 * True for folders that are not offered: the home folder, application data (which holds the
 * temporary folder and scratch workspaces), Claude Code's own folders (such as worktrees),
 * dependency folders, Windows itself. Pure.
 */
export function isExcludedProject(projectPath: string, home: string): boolean {
  const p = projectPath.toLowerCase();
  const h = (normalizeProjectPath(home) ?? home).toLowerCase();
  if (p === h) return true;
  if (p.startsWith(`${h}\\appdata\\`) || p === `${h}\\appdata`) return true;
  if (p === 'c:\\windows' || p.startsWith('c:\\windows\\')) return true;
  return p.split('\\').some((part) => part === '.claude' || part === 'node_modules' || part === '$recycle.bin');
}

/** Whether a folder, or a folder above it, is on the trusted list. Pure. */
export function isTrustedProject(projectPath: string, trusted: ReadonlySet<string>): boolean {
  let p = projectPath.toLowerCase();
  while (p.length > 2) {
    if (trusted.has(p)) return true;
    const cut = p.lastIndexOf('\\');
    if (cut <= 2) break;
    p = p.slice(0, cut);
  }
  return false;
}

/**
 * Merges the sources into one list: each folder once (compared without regard to case),
 * existing folders only, most recently used first, then by name, each marked trusted or not.
 * Pure apart from `isFolder`.
 *
 * @param isFolder whether a path is an existing folder
 * @param limit longest list returned
 */
export function mergeProjects(sources: ProjectSources, isFolder: (p: string) => boolean, limit = MAX_PROJECTS): ProjectInfo[] {
  const byKey = new Map<string, ProjectInfo>();
  const add = (raw: string, usedAt?: number): void => {
    const p = normalizeProjectPath(raw);
    if (!p || isExcludedProject(p, sources.home)) return;
    const key = p.toLowerCase();
    const existing = byKey.get(key);
    if (existing) {
      if (usedAt !== undefined && (existing.lastUsedAt === undefined || usedAt > existing.lastUsedAt)) existing.lastUsedAt = usedAt;
      return;
    }
    byKey.set(key, { path: p, name: p.slice(p.lastIndexOf('\\') + 1), lastUsedAt: usedAt });
  };

  for (const p of sources.configured) add(p);
  for (const s of sources.sessions) add(s.cwd, s.updatedAt);
  for (const p of sources.discovered) add(p);

  // When each was last used, from its transcript folder, and whether Claude Code trusts it.
  const trusted = new Set((sources.trusted ?? []).map((p) => normalizeProjectPath(p)?.toLowerCase()).filter((p): p is string => p !== undefined));
  for (const project of byKey.values()) {
    const at = sources.transcriptFolders.get(transcriptFolderName(project.path));
    if (at !== undefined && (project.lastUsedAt === undefined || at > project.lastUsedAt)) project.lastUsedAt = at;
    project.trusted = isTrustedProject(project.path, trusted);
  }

  return [...byKey.values()]
    .filter((project) => isFolder(project.path))
    .sort((a, b) => (b.lastUsedAt ?? 0) - (a.lastUsedAt ?? 0) || a.name.localeCompare(b.name))
    .slice(0, limit);
}

/**
 * Folders whose children are worth searching for more projects: parents of at least two known
 * projects, other than the home folder and excluded folders. Pure.
 */
export function projectRoots(known: string[], home: string): string[] {
  const counts = new Map<string, { path: string; count: number }>();
  for (const raw of known) {
    const p = normalizeProjectPath(raw);
    if (!p) continue;
    const parent = p.slice(0, p.lastIndexOf('\\'));
    const normalized = normalizeProjectPath(parent);
    if (!normalized || isExcludedProject(normalized, home)) continue;
    const key = normalized.toLowerCase();
    const entry = counts.get(key) ?? { path: normalized, count: 0 };
    entry.count += 1;
    counts.set(key, entry);
  }
  return [...counts.values()].filter((e) => e.count >= MIN_PROJECTS_IN_ROOT).map((e) => e.path);
}

export interface ProjectListOptions {
  /** Folders of the chats the hub knows. */
  sessions: () => Array<{ cwd: string; updatedAt: number }>;
  home?: string;
  /** `~/.claude.json` */
  claudeJson?: string;
  /** `~/.claude/projects` */
  transcriptsDir?: string;
  now?: () => number;
}

/** Builds the project list from the computer's files and keeps it for a short while. */
export class ProjectList {
  private cached: { at: number; list: ProjectInfo[] } | undefined;
  private building: Promise<ProjectInfo[]> | undefined;
  private readonly home: string;
  private readonly claudeJson: string;
  private readonly transcriptsDir: string;
  private readonly now: () => number;

  constructor(private readonly options: ProjectListOptions) {
    this.home = options.home ?? os.homedir();
    this.claudeJson = options.claudeJson ?? path.join(this.home, '.claude.json');
    this.transcriptsDir = options.transcriptsDir ?? path.join(this.home, '.claude', 'projects');
    this.now = options.now ?? Date.now;
  }

  /** The current list, most recently used first. */
  async list(): Promise<ProjectInfo[]> {
    if (this.cached && this.now() - this.cached.at < CACHE_MS) return this.cached.list;
    this.building ??= this.build().finally(() => {
      this.building = undefined;
    });
    return this.building;
  }

  /**
   * The listed project with this path (compared without regard to case), or undefined when
   * the path is not on the list. Only listed folders can be given to a new chat.
   */
  async find(requested: unknown): Promise<ProjectInfo | undefined> {
    if (typeof requested !== 'string') return undefined;
    const p = normalizeProjectPath(requested);
    if (!p) return undefined;
    return (await this.list()).find((project) => project.path.toLowerCase() === p.toLowerCase());
  }

  private async build(): Promise<ProjectInfo[]> {
    const { configured, trusted } = await this.readConfigured();
    const transcriptFolders = await this.readTranscriptFolders();
    const sessions = this.options.sessions().filter((s) => s.cwd);
    const known = [...configured, ...sessions.map((s) => s.cwd)];
    const discovered = (await Promise.all(projectRoots(known, this.home).map((root) => findProjectsIn(root)))).flat();
    // Every candidate first, then which of them exist, checked in parallel off the hub's thread.
    const candidates = mergeProjects({ home: this.home, configured, transcriptFolders, sessions, discovered, trusted }, () => true, Number.POSITIVE_INFINITY);
    const exists = await Promise.all(candidates.map((project) => isFolder(project.path)));
    const list = candidates.filter((_, i) => exists[i]).slice(0, MAX_PROJECTS);
    this.cached = { at: this.now(), list };
    return list;
  }

  /** Project paths from `~/.claude.json`, and which of them Claude Code trusts. Missing or unreadable gives empty lists. */
  private async readConfigured(): Promise<{ configured: string[]; trusted: string[] }> {
    try {
      const stat = await fs.promises.stat(this.claudeJson);
      if (stat.size > MAX_CLAUDE_JSON_BYTES) return { configured: [], trusted: [] };
      const parsed = JSON.parse(await fs.promises.readFile(this.claudeJson, 'utf8')) as { projects?: unknown };
      if (!parsed.projects || typeof parsed.projects !== 'object') return { configured: [], trusted: [] };
      const entries = Object.entries(parsed.projects as Record<string, unknown>);
      return {
        configured: entries.map(([p]) => p),
        trusted: entries.filter(([, value]) => (value as { hasTrustDialogAccepted?: unknown } | null)?.hasTrustDialogAccepted === true).map(([p]) => p),
      };
    } catch {
      return { configured: [], trusted: [] };
    }
  }

  private async readTranscriptFolders(): Promise<Map<string, number>> {
    const folders = new Map<string, number>();
    let names: string[];
    try {
      names = await fs.promises.readdir(this.transcriptsDir);
    } catch {
      return folders;
    }
    for (const name of names) {
      try {
        const stat = await fs.promises.stat(path.join(this.transcriptsDir, name));
        if (stat.isDirectory()) folders.set(name, stat.mtimeMs);
      } catch {
        // Gone in the meantime.
      }
    }
    return folders;
  }
}

/** Child folders of `root` that contain a project marker. */
async function findProjectsIn(root: string): Promise<string[]> {
  const entries = await withTimeout(fs.promises.readdir(root, { withFileTypes: true }), []);
  const folders = entries.filter((entry) => entry.isDirectory() && !entry.name.startsWith('.')).map((entry) => path.join(root, entry.name));
  const marked = await Promise.all(folders.map(async (folder) => (await Promise.all(PROJECT_MARKERS.map((marker) => exists(path.join(folder, marker))))).some(Boolean)));
  return folders.filter((_, i) => marked[i]);
}

function isFolder(p: string): Promise<boolean> {
  return withTimeout(
    fs.promises.stat(p).then((stat) => stat.isDirectory()),
    false,
  );
}

function exists(p: string): Promise<boolean> {
  return withTimeout(
    fs.promises.access(p).then(() => true),
    false,
  );
}

/** The promise's value, or `fallback` when it fails or takes longer than CHECK_TIMEOUT_MS. */
function withTimeout<T>(promise: Promise<T>, fallback: T): Promise<T> {
  return new Promise<T>((resolve) => {
    const timer = setTimeout(() => resolve(fallback), CHECK_TIMEOUT_MS);
    timer.unref();
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      () => {
        clearTimeout(timer);
        resolve(fallback);
      },
    );
  });
}
