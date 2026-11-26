/**
 * pi-switch-profile
 *
 * `/switch <profile>` swaps pi's resource configuration (pi packages, extension
 * paths, skill paths, prompt-template paths, theme paths, theme, default model,
 * thinking level, default tools) and then runs pi's own reload.
 *
 * Profiles live in `<agent-dir>/pi-switch-profile.json` (plus optional
 * `.pi/pi-switch-profile.json` for the project). Every profile is an overlay on
 * top of a captured `base` snapshot of the settings file, so switching is
 * reversible and never uninstalls anything: disabled packages become
 * `{ source, autoload: false }` entries instead of disappearing.
 *
 * This file imports pi types only, so it can be imported by the self-test
 * without loading the pi runtime.
 */

import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI, ExtensionCommandContext, ExtensionContext } from "@earendil-works/pi-coding-agent";

/* -------------------------------------------------------------------------- */
/* Types                                                                       */
/* -------------------------------------------------------------------------- */

export interface PackageFilter {
  source: string;
  autoload?: boolean;
  extensions?: string[];
  skills?: string[];
  prompts?: string[];
  themes?: string[];
}
export type PackageSource = string | PackageFilter;

/** What `exclude` may name, by resource kind. */
export interface ResourceExclude {
  packages?: string[];
  extensions?: string[];
  skills?: string[];
  prompts?: string[];
  themes?: string[];
}

/** The settings keys this extension owns. Everything else in settings.json is untouched. */
export interface ManagedSettings {
  packages?: PackageSource[];
  extensions?: string[];
  skills?: string[];
  prompts?: string[];
  themes?: string[];
  theme?: string;
  defaultProvider?: string;
  defaultModel?: string;
  defaultThinkingLevel?: string;
  defaultTools?: string[];
}

export interface Profile {
  description?: string;
  /** Another profile name to overlay on. "base" means the captured base snapshot. */
  extends?: string;
  /** Keep only these package sources enabled (substring match). The extension keeps itself enabled. */
  packages?: string[];
  /** Disable these package sources (substring match). */
  disablePackages?: string[];
  /**
   * What to throw away, per resource kind: `{ "extensions": ["review"], "skills": ["archive"] }`.
   * A term is a substring (`review`), a path (`extensions/review.ts`), or a glob, plus `packages`
   * as an alias for `disablePackages`.
   *
   * On its own an `exclude` list means "everything except these". Combined with a whitelist of the
   * same kind it narrows that whitelist further: the whitelist decides the candidates, `exclude`
   * removes some of them. A built-in is excluded by naming it (`mcp` or `builtin:mcp`).
   */
  exclude?: ResourceExclude;
  /**
   * Whitelist of extensions to keep: a term is a substring (for example `pi-lens`) or a glob
   * (`extensions/review.ts`, `skills/nov*`). A built-in is kept by naming it (`builtin:mcp`).
   * Anything that matches nothing is disabled, so an empty list means "no extensions". A
   * profile that does not declare the key starts from nothing too, except the baseline
   * profiles (`base`, and a `default` with no overrides), which keep everything.
   */
  extensions?: string[];
  skills?: string[];
  prompts?: string[];
  themes?: string[];
  theme?: string;
  /** "provider/modelId" or "modelId". */
  model?: string;
  thinkingLevel?: "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";
  /** settings.defaultTools list. Also enforced on the live session after reload. */
  tools?: string[];
}

/** The settings as they were immediately before the last switch. `/switch restore` replays it. */
export interface UndoRecord {
  at: string;
  fromProfile: string | null;
  toProfile: string;
  settings: ManagedSettings;
  /**
   * The profiles map before the change. Only `/switch install` writes it: installing
   * retargets profiles, so an undo that restored settings alone would leave the new
   * resource enabled in profiles it was supposed to stay out of.
   */
  profiles?: Record<string, Profile>;
}

export interface Store {
  version: number;
  base: ManagedSettings;
  activeProfile?: string;
  profiles: Record<string, Profile>;
  /** When the session should end on the default configuration. Defaults to "start". */
  revertSession?: RevertSessionMode;
  /** Set when a revert at session close actually changed settings; reported at the next session start. */
  revertedOnQuit?: RevertNotice;
}

export type RevertSessionMode = "start" | "end" | "off";

/** A store file as it may be found on disk, including keys this version no longer writes. */
type LegacyStoreFile = Store & { history?: UndoRecord[] };

export interface RevertNotice {
  at: string;
  fromProfile: string | null;
  changes: string[];
}

/* -------------------------------------------------------------------------- */
/* Paths                                                                       */
/* -------------------------------------------------------------------------- */

export const SELF_PACKAGE_NAME = "pi-switch-profile";
/** The name this package had before it was renamed; still matched for self-detection. */
export const LEGACY_SELF_PACKAGE_NAMES = ["pi-switch-config"];
export const STORE_FILE_NAME = "pi-switch-profile.json";
/**
 * The single undo record lives in its own file so the profile store stays a description of
 * profiles. `/switch restore` reads it and deletes it.
 */
export const UNDO_FILE_NAME = "pi-switch-undo.json";
/** Store file name written by older versions. */
export const LEGACY_STORE_FILE_NAME = "pi-switch-config.json";
export const SETTINGS_FILE_NAME = "settings.json";
export const PROJECT_DIR_NAME = ".pi";
const BASE_PROFILE_NAME = "base";
const DEFAULT_PROFILE_NAME = "default";

export function getAgentDir(): string {
  const fromEnv = process.env.PI_CODING_AGENT_DIR;
  if (fromEnv && fromEnv.trim().length > 0) return resolve(expandTilde(fromEnv));
  return join(homedir(), ".pi", "agent");
}

function expandTilde(value: string): string {
  if (value === "~") return homedir();
  if (value.startsWith("~/")) return join(homedir(), value.slice(2));
  return value;
}

/** Package root that contains this extension file. */
export function selfPackageRoot(): string {
  const start = dirname(fileURLToPath(import.meta.url));
  let dir = start;
  for (let depth = 0; depth < 8; depth += 1) {
    if (existsSync(join(dir, "package.json"))) return dir;
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return start;
}

/* -------------------------------------------------------------------------- */
/* JSON helpers                                                                */
/* -------------------------------------------------------------------------- */

function readJsonFile(path: string): Record<string, unknown> | undefined {
  if (!existsSync(path)) return undefined;
  try {
    const raw = readFileSync(path, "utf8").replace(/^﻿/, "");
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed as Record<string, unknown>;
    return undefined;
  } catch {
    return undefined;
  }
}

/**
 * A file we could not parse is about to be replaced. Keep the bytes: an unreadable
 * settings.json is still the user's file, and rewriting it over would lose it.
 */
function preserveUnparseable(path: string): void {
  if (!existsSync(path)) return;
  let raw: string;
  try {
    raw = readFileSync(path, "utf8");
  } catch {
    return;
  }
  try {
    const parsed = JSON.parse(raw.replace(/^﻿/, ""));
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return;
  } catch {
    // Not JSON: keep a copy before the write below replaces it.
  }
  try {
    copyFileSync(path, `${path}.corrupt.bak`);
  } catch {
    // A failed backup must not block the write.
  }
}

/** Atomic write: tmp file in the same directory, then rename. */
function writeJsonFile(path: string, value: unknown): void {
  const dir = dirname(path);
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  const tmp = join(dir, `.${basenameForTmp(path)}.tmp`);
  writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, "utf8");
  renameSync(tmp, path);
}

function basenameForTmp(path: string): string {
  const name = path.slice(path.lastIndexOf("/") + 1);
  return name || "pi-switch-profile";
}

/* -------------------------------------------------------------------------- */
/* Managed settings                                                            */
/* -------------------------------------------------------------------------- */

const MANAGED_KEYS = [
  "packages",
  "extensions",
  "skills",
  "prompts",
  "themes",
  "theme",
  "defaultProvider",
  "defaultModel",
  "defaultThinkingLevel",
  "defaultTools",
] as const;

export function captureManagedSettings(settingsFile: Record<string, unknown> | undefined): ManagedSettings {
  const managed: ManagedSettings = {};
  if (!settingsFile) return managed;
  for (const key of MANAGED_KEYS) {
    const value = settingsFile[key];
    if (value === undefined) continue;
    (managed as Record<string, unknown>)[key] = structuredClone(value);
  }
  return managed;
}

/**
 * Merge managed keys into settings.json without touching any other key.
 * Returns the managed values that were in the file before the write.
 */
export function writeManagedSettings(settingsPath: string, managed: ManagedSettings): ManagedSettings {
  preserveUnparseable(settingsPath);
  const current = readJsonFile(settingsPath) ?? {};
  const previous = captureManagedSettings(current);
  const next: Record<string, unknown> = { ...current };
  for (const key of MANAGED_KEYS) {
    const value = (managed as Record<string, unknown>)[key];
    // A managed key with no value is cleared: switching profiles has to be able to
    // remove what an earlier profile wrote, otherwise `restore` is not an undo and a
    // profile without an override keeps the previous profile's value forever.
    if (value === undefined) {
      delete next[key];
      continue;
    }
    next[key] = value;
  }
  writeJsonFile(settingsPath, next);
  return previous;
}

export function packageSourceString(entry: PackageSource): string {
  return typeof entry === "string" ? entry : entry.source;
}

export function packageIsDisabled(entry: PackageSource): boolean {
  return typeof entry === "object" && entry.autoload === false;
}

/** Substring / exact / glob-lite match against a package source. */
export function packageSourceMatches(entry: PackageSource, pattern: string): boolean {
  const source = packageSourceString(entry);
  const needle = pattern.trim();
  if (!needle) return false;
  if (source === needle) return true;
  if (source.toLowerCase() === needle.toLowerCase()) return true;
  // Allow "pi-lens" to match "npm:pi-lens" or "git:github.com/org/pi-lens@v1".
  if (source.toLowerCase().includes(needle.toLowerCase())) return true;
  const bare = source.replace(/^(npm|git|https?):/, "").split("@")[0];
  if (bare === needle || bare.toLowerCase() === needle.toLowerCase()) return true;
  if (bare.toLowerCase().endsWith(`/${needle.toLowerCase()}`)) return true;
  return false;
}

export function isSelfPackageSource(entry: PackageSource, settingsBaseDir: string, packageRoot: string): boolean {
  const source = packageSourceString(entry);
  if (source.includes(SELF_PACKAGE_NAME)) return true;
  // An install that still points at the old package name or checkout directory is the
  // same extension, and disabling it would take /switch with it.
  if (LEGACY_SELF_PACKAGE_NAMES.some((name) => source.includes(name))) return true;
  if (/^(npm|git|https?):/.test(source)) return false;
  const resolved = isAbsolute(source) ? resolve(source) : resolve(settingsBaseDir, expandTilde(source));
  return resolved === packageRoot || resolved.startsWith(`${packageRoot}/`);
}

/**
 * The known package set follows settings.json; a profile only decides which of
 * them are enabled.
 *
 * - An entry in base that is no longer in settings counts as removed and is dropped,
 *   so `pi remove` is not undone by the next switch.
 * - An entry in settings that base never saw (installed after the base snapshot) is
 *   carried over so profiles can enable or disable it too.
 * - A user-authored resource filter in settings is kept over the base form.
 */
export function mergePackageSets(
  base: PackageSource[] | undefined,
  current: PackageSource[] | undefined,
): PackageSource[] {
  const baseEntries = base ?? [];
  const currentEntries = current ?? [];
  const currentBySource = new Map<string, PackageSource>();
  for (const entry of currentEntries) currentBySource.set(packageSourceString(entry), entry);

  const merged: PackageSource[] = [];
  const seen = new Set<string>();
  for (const entry of baseEntries) {
    const source = packageSourceString(entry);
    if (seen.has(source)) continue;
    const currentEntry = currentBySource.get(source);
    if (currentEntry === undefined) continue;
    merged.push(hasResourceFilter(currentEntry) ? currentEntry : entry);
    seen.add(source);
  }
  for (const entry of currentEntries) {
    const source = packageSourceString(entry);
    if (seen.has(source)) continue;
    merged.push(entry);
    seen.add(source);
  }
  return merged;
}

function hasResourceFilter(entry: PackageSource): boolean {
  if (typeof entry !== "object") return false;
  return entry.extensions !== undefined || entry.skills !== undefined || entry.prompts !== undefined || entry.themes !== undefined;
}

/** Drop `autoload: false` so the profile policy alone decides enablement. */
function enabledForm(entry: PackageSource): PackageSource {
  if (typeof entry === "string") return entry;
  // A theme force-include this extension wrote does not have to survive an enabled package: pi's
  // own package filter treats `+path` as a no-op when the type is loaded anyway, and dropping it
  // keeps switching idempotent (disable writes it, enable takes it back off).
  let keptThemes: string[] | undefined = entry.themes;
  // A themes list that is nothing but the force-includes this extension wrote is not the user's
  // filter: the package is enabled, and pi reads `themes: []` as "no themes of this type", so the
  // key has to go rather than stay behind as an empty array.
  if (keptThemes !== undefined && keptThemes.length > 0 && keptThemes.every(isThemeForceInclude)) keptThemes = undefined;
  const filter: PackageFilter = {
    source: entry.source,
    ...(entry.extensions !== undefined ? { extensions: entry.extensions } : undefined),
    ...(entry.skills !== undefined ? { skills: entry.skills } : undefined),
    ...(entry.prompts !== undefined ? { prompts: entry.prompts } : undefined),
    ...(keptThemes !== undefined ? { themes: keptThemes } : undefined),
  };
  return filter.extensions === undefined && filter.skills === undefined && filter.prompts === undefined && filter.themes === undefined
    ? entry.source
    : filter;
}

export function applyPackagePolicy(
  templates: PackageSource[],
  profile: Profile,
  options: { settingsBaseDir: string; packageRoot: string },
): PackageSource[] {
  const keep = profile.packages;
  const drop = [...(profile.disablePackages ?? []), ...(profile.exclude?.packages ?? [])];
  const hasPolicy = keep !== undefined || drop.length > 0;

  return templates.map((entry) => {
    // This extension must survive even the strictest profile, or there is no way back.
    if (isSelfPackageSource(entry, options.settingsBaseDir, options.packageRoot)) return enabledForm(entry);
    if (hasPolicy === false) return enabledForm(entry);
    const whitelisted = keep === undefined || keep.some((pattern) => packageSourceMatches(entry, pattern));
    const blacklisted = drop.some((pattern) => packageSourceMatches(entry, pattern));
    if (whitelisted && !blacklisted) return enabledForm(entry);
    return { source: packageSourceString(entry), autoload: false };
  });
}

/* -------------------------------------------------------------------------- */
/* Resource whitelists                                                         */
/* -------------------------------------------------------------------------- */

export const RESOURCE_KINDS = ["extensions", "skills", "prompts", "themes"] as const;
export type ResourceKind = (typeof RESOURCE_KINDS)[number];

/**
 * pi's own built-in extensions. They are enabled unless a settings entry excludes them, so a
 * whitelist has to name each one it wants. Read from pi 1.2.0's built-in extension list.
 */
export const BUILTIN_EXTENSION_NAMES = ["llama.cpp", "codemode", "tool-search", "mcp"];

export interface ResourceCandidate {
  kind: ResourceKind;
  /** Path relative to the directory pi auto-discovers it from, for example `skills/novel-writer`. */
  rel: string;
}

function globToRegExp(glob: string): RegExp {
  let out = "";
  for (let i = 0; i < glob.length; i += 1) {
    const char = glob[i];
    if (char === "*") {
      if (glob[i + 1] === "*") {
        out += ".*";
        i += 1;
        if (glob[i + 1] === "/") i += 1;
      } else {
        out += "[^/]*";
      }
      continue;
    }
    if (char === "?") {
      out += "[^/]";
      continue;
    }
    out += char.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  }
  return new RegExp(`^${out}$`);
}

/** A whitelist term against one candidate path: substring, basename, or glob. */
export function resourceTermMatches(rel: string, term: string): boolean {
  const cleaned = term.replace(/^\+/, "").replace(/^\.\/+/, "").split("\\").join("/").trim();
  if (cleaned.length === 0 || cleaned.startsWith("builtin:")) return false;
  const relName = rel.split("/").pop() ?? rel;
  if (/[*?]/.test(cleaned)) {
    const pattern = globToRegExp(cleaned);
    return pattern.test(rel) || pattern.test(relName);
  }
  const lowered = cleaned.toLowerCase();
  return rel.toLowerCase().includes(lowered) || relName.toLowerCase().includes(lowered);
}

function builtinTermMatches(term: string, name: string): boolean {
  const cleaned = term.replace(/^\+/, "").trim().toLowerCase();
  const bare = cleaned.startsWith("builtin:") ? cleaned.slice("builtin:".length) : cleaned;
  return bare === name.toLowerCase();
}

function listKindCandidates(baseDir: string, kind: ResourceKind): string[] {
  const out: string[] = [];
  const dir = join(baseDir, kind);
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    const rel = `${kind}/${entry.name}`;
    if (entry.isDirectory()) {
      if (kind === "skills") {
        const self = join(dir, entry.name);
        if (existsSync(join(self, "SKILL.md"))) {
          out.push(rel);
          continue;
        }
        let nested;
        try {
          nested = readdirSync(self, { withFileTypes: true });
        } catch {
          continue;
        }
        for (const sub of nested) {
          if (sub.isDirectory() && existsSync(join(self, sub.name, "SKILL.md"))) out.push(`${rel}/${sub.name}`);
        }
      } else if (kind === "extensions") {
        // A directory extension is a package-style extension.
        out.push(rel);
      }
      continue;
    }
    if (!entry.isFile()) continue;
    if (kind === "extensions" && /\.(c|m)?(ts|js)$/i.test(entry.name)) out.push(rel);
    else if (kind === "prompts" && entry.name.endsWith(".md")) out.push(rel);
    else if (kind === "themes" && entry.name.endsWith(".json")) out.push(rel);
  }
  return out;
}

/**
 * The resources pi auto-discovers: the agent dir, `~/.agents/skills`, and the project's `.pi`
 * dir. Package-provided resources are not listed - those follow the package whitelist, because
 * pi filters them with the package entry's own filter.
 */
export function collectResourceCandidates(agentDir: string, cwd: string): ResourceCandidate[] {
  const bases: Array<{ dir: string; kinds: readonly ResourceKind[] }> = [
    { dir: agentDir, kinds: RESOURCE_KINDS },
    { dir: join(homedir(), ".agents"), kinds: ["skills"] },
    { dir: join(cwd, PROJECT_DIR_NAME), kinds: RESOURCE_KINDS },
  ];
  const out: ResourceCandidate[] = [];
  const seen = new Set<string>();
  for (const base of bases) {
    for (const kind of base.kinds) {
      for (const rel of listKindCandidates(base.dir, kind)) {
        const key = `${kind}:${rel}`;
        if (seen.has(key)) continue;
        seen.add(key);
        out.push({ kind, rel });
      }
    }
  }
  return out;
}

/**
 * Turn one `exclude` term into pi deny entries. A bare word has to become a double-star glob
 * because pi's `!pattern` matching is minimatch against the relative path or the basename: an
 * exclusion written as `review` alone would not match `extensions/review.ts`, one written as
 * `**` + `/review*` does.
 */
export function excludeTermToPatterns(term: string): string[] {
  const cleaned = term.replace(/^[!+-]/, "").replace(/^\.\/+/, "").split("\\").join("/").trim();
  if (cleaned.length === 0) return [];
  if (/[*?]/.test(cleaned) || cleaned.includes("/")) return [`!${cleaned}`];
  return [`!**/${cleaned}*`, `!**/${cleaned}/**`];
}

/**
 * Turn a whitelist into the settings entries pi understands: deny the whole auto-discovered
 * tree, then force-include the matches (pi applies `+path` after `!pattern`). Built-ins are
 * named one by one because they are not under `extensions/**`.
 *
 * With no whitelist the profile is saying "everything except these": the base entries are kept
 * and the exclude terms become denies.
 */
export function buildResourceSetting(
  kind: ResourceKind,
  whitelist: string[] | undefined,
  candidates: ResourceCandidate[],
  options: { exclude?: string[]; baseEntries?: string[] } = {},
): string[] {
  const exclude = options.exclude ?? [];
  const builtins = kind === "extensions" ? BUILTIN_EXTENSION_NAMES : [];

  if (whitelist === undefined) {
    const entries = [...(options.baseEntries ?? [])];
    for (const term of exclude) {
      const named = builtins.filter((name) => builtinTermMatches(term, name));
      if (named.length > 0) {
        for (const name of named) entries.push(`-builtin:${name}`);
        continue;
      }
      for (const pattern of excludeTermToPatterns(term)) entries.push(pattern);
    }
    return entries;
  }

  const entries: string[] = [`!${kind}/**`];
  for (const name of builtins) {
    const on = whitelist.some((term) => builtinTermMatches(term, name)) && !exclude.some((term) => builtinTermMatches(term, name));
    entries.push(on ? `+builtin:${name}` : `-builtin:${name}`);
  }
  const included = new Set<string>();
  for (const candidate of candidates) {
    if (candidate.kind !== kind) continue;
    if (!whitelist.some((term) => resourceTermMatches(candidate.rel, term))) continue;
    if (exclude.some((term) => resourceTermMatches(candidate.rel, term))) continue;
    included.add(candidate.rel);
  }
  for (const rel of [...included].sort()) entries.push(`+${rel}`);
  return entries;
}

/** Whether a candidate survives a settings filter list, mirroring pi's override order. */
export function resourceFiltersAllow(rel: string, filters: string[] | undefined): boolean {
  const list = filters ?? [];
  const excludes = list.filter((entry) => entry.startsWith("!")).map((entry) => entry.slice(1));
  const forceIncludes = list.filter((entry) => entry.startsWith("+")).map((entry) => entry.slice(1));
  const forceExcludes = list.filter((entry) => entry.startsWith("-")).map((entry) => entry.slice(1));
  let enabled = true;
  if (excludes.some((pattern) => resourceTermMatches(rel, pattern))) enabled = false;
  if (forceIncludes.some((path) => path === rel || resourceTermMatches(rel, path))) enabled = true;
  if (forceExcludes.some((path) => path === rel || resourceTermMatches(rel, path))) enabled = false;
  return enabled;
}

/** The whitelist that reproduces an existing settings filter list over these candidates. */
export function captureResourceWhitelist(kind: ResourceKind, filters: string[] | undefined, candidates: ResourceCandidate[]): string[] {
  const terms: string[] = [];
  for (const candidate of candidates) {
    if (candidate.kind === kind && resourceFiltersAllow(candidate.rel, filters)) terms.push(candidate.rel);
  }
  if (kind === "extensions") {
    for (const name of BUILTIN_EXTENSION_NAMES) {
      if (resourceFiltersAllow(`builtin:${name}`, filters)) terms.push(`builtin:${name}`);
    }
  }
  return terms.sort();
}

/** How much of one auto-discovered resource kind a filter list actually leaves loadable. */
export interface ResourceCoverage {
  kind: ResourceKind;
  discovered: number;
  enabled: number;
}

/**
 * Count what a settings filter list leaves enabled over the resources pi auto-discovers.
 * A kind with candidates but no enabled one is the shape of a broken profile: nothing errors,
 * the resources are simply not there in the session.
 */
export function describeResourceCoverage(settings: ManagedSettings, candidates: ResourceCandidate[]): ResourceCoverage[] {
  return RESOURCE_KINDS.map((kind) => {
    const ofKind = candidates.filter((candidate) => candidate.kind === kind);
    return {
      kind,
      discovered: ofKind.length,
      enabled: ofKind.filter((candidate) => resourceFiltersAllow(candidate.rel, settings[kind])).length,
    };
  });
}

/** One compact line per kind that has anything discovered. */
export function coverageLines(coverage: ResourceCoverage[]): string[] {
  return coverage
    .filter(({ discovered }) => discovered > 0)
    .map(({ kind, discovered, enabled }) => `${kind}: ${enabled} of ${discovered} auto-discovered enabled${enabled === 0 ? " (none will load)" : ""}`);
}

/**
 * A profile list written under the older filter semantics (`!pattern`, `+path`, `-path`)
 * becomes a whitelist: the force-includes and plain entries are what it was keeping, and a
 * list that only denied things keeps nothing.
 */
export function legacyResourceToWhitelist(entries: string[] | undefined): string[] | undefined {
  if (entries === undefined) return undefined;
  if (!entries.some((entry) => entry.startsWith("!") || entry.startsWith("+") || entry.startsWith("-"))) return entries;
  const terms: string[] = [];
  for (const entry of entries) {
    if (entry.startsWith("!") || entry.startsWith("-")) continue;
    terms.push(entry.startsWith("+") ? entry.slice(1) : entry);
  }
  return terms;
}

/**
 * `base`, and a `default` the user gave no resource overrides to, mean "everything that is
 * installed". Every other profile starts from nothing.
 */
export function isBaselineProfile(name: string, profile: Profile): boolean {
  if (name === BASE_PROFILE_NAME) return true;
  if (name === DEFAULT_PROFILE_NAME) return RESOURCE_KINDS.every((kind) => profile[kind] === undefined);
  return false;
}

/* -------------------------------------------------------------------------- */
/* Theme availability                                                          */
/* -------------------------------------------------------------------------- */

/**
 * pi's own themes: the generated `system` theme and the shipped `dark`/`light` pair. They are not
 * resources, so no profile setting can switch them off.
 */
export const BUILTIN_THEME_NAMES = ["system", "dark", "light"];

/**
 * A `theme` value is either one theme name or a `light/dark` pair pi chooses between by terminal
 * appearance. Both halves have to be loadable.
 */
export function themeSettingNames(themeSetting: string): string[] {
  return themeSetting.split("/").map((part) => part.trim()).filter((part) => part.length > 0);
}

/**
 * Where pi installs a package source (user scope), mirroring pi's own install roots: `npm:` under
 * `<agent-dir>/npm/node_modules`, `git:` under `<agent-dir>/git/<host>/<path>`, and a local source
 * relative to the settings file's directory.
 */
export function packageInstallDir(entry: PackageSource, settingsBaseDir: string): string | undefined {
  const source = packageSourceString(entry).trim();
  if (source.length === 0) return undefined;
  if (source.startsWith("npm:")) {
    const spec = source.slice("npm:".length);
    // npm:pi-lens, npm:@scope/name, npm:pi-lens@1.2.3
    const at = spec.startsWith("@") ? spec.indexOf("@", 1) : spec.indexOf("@");
    const name = at > 0 ? spec.slice(0, at) : spec;
    return name.length === 0 ? undefined : join(settingsBaseDir, "npm", "node_modules", name);
  }
  if (source.startsWith("git:")) {
    const rest = source.slice("git:".length);
    const at = rest.lastIndexOf("@");
    const path = at > 0 ? rest.slice(0, at) : rest;
    return path.length === 0 ? undefined : join(settingsBaseDir, "git", path);
  }
  if (/^(https?:|file:)/.test(source)) return undefined;
  return isAbsolute(source) ? resolve(source) : resolve(settingsBaseDir, expandTilde(source));
}

export interface ThemeFile {
  /** The name pi registers the theme under: its `name` field, or the file name without `.json`. */
  name: string;
  /** Path relative to the package root, for example `themes/terminal.json`. */
  rel: string;
}

function themeNameIn(dir: string, rel: string): string | undefined {
  try {
    const parsed = JSON.parse(readFileSync(join(dir, rel), "utf8")) as unknown;
    if (parsed !== null && typeof parsed === "object") {
      const name = (parsed as Record<string, unknown>).name;
      if (typeof name === "string" && name.trim().length > 0) return name.trim();
    }
  } catch {
    return undefined;
  }
  return undefined;
}

/**
 * The themes a package provides: the files in its `themes/` directory, plus any `.json` its pi
 * manifest names. Package themes reach pi only through the resource loader, so a disabled package
 * means those theme names no longer exist.
 */
export function packageThemeFiles(entry: PackageSource, settingsBaseDir: string): ThemeFile[] {
  const dir = packageInstallDir(entry, settingsBaseDir);
  if (dir === undefined) return [];
  const out: ThemeFile[] = [];
  const seen = new Set<string>();
  const add = (rel: string): void => {
    if (!rel.endsWith(".json") || seen.has(rel)) return;
    const fallback = (rel.split("/").pop() ?? rel).replace(/\.json$/, "");
    out.push({ name: themeNameIn(dir, rel) ?? fallback, rel });
    seen.add(rel);
  };
  try {
    for (const item of readdirSync(join(dir, "themes"))) if (item.endsWith(".json")) add(`themes/${item}`);
  } catch {
    // No themes directory; the manifest may still name some.
  }
  try {
    const manifest = JSON.parse(readFileSync(join(dir, "package.json"), "utf8")) as { pi?: Record<string, unknown> };
    const entries = manifest?.pi?.themes;
    if (Array.isArray(entries)) {
      for (const item of entries) {
        if (typeof item !== "string" || item.length === 0 || /^[!+-]/.test(item)) continue;
        add(item.replace(/^\.\/+/, "").split("\\").join("/"));
      }
    }
  } catch {
    // No readable package.json.
  }
  // Sorted so a written settings file is stable no matter what order the directory reports in.
  return out.sort((a, b) => a.rel.localeCompare(b.rel));
}

/**
 * A theme pi can load with no package involved. pi's own theme loader falls back to
 * `<agent-dir>/themes/<name>.json`, and its theme picker lists that directory regardless of the
 * `themes` settings filter - so a local theme survives `!themes/**`.
 */
export function customThemeFileExists(name: string, agentDir: string): boolean {
  if (name.length === 0 || name.includes("/")) return false;
  return existsSync(join(agentDir, "themes", `${name}.json`));
}

/** A theme force-include this extension wrote into a package entry. */
export function isThemeForceInclude(pattern: string): boolean {
  return /^\+themes\/[^*?]+\.json$/.test(pattern);
}

function themeForceIncludes(entry: PackageSource): string[] {
  return typeof entry === "object" ? (entry.themes ?? []).filter(isThemeForceInclude) : [];
}

/** A package entry as a settings summary line, naming the theme a disabled entry still loads. */
function describePackageEntry(entry: PackageSource): string {
  const kept = themeForceIncludes(entry).map((pattern) => pattern.replace(/^\+themes\//, "").replace(/\.json$/, ""));
  return kept.length > 0 ? `${packageSourceString(entry)} (theme ${kept.join(", ")} kept)` : packageSourceString(entry);
}

/**
 * Make the theme a profile selects loadable.
 *
 * A theme is two things at once: a resource pi discovers, and a name `settings.theme` points at.
 * The `themes` whitelist only filters auto-discovered files, and pi reads `<agent-dir>/themes/`
 * directly anyway, so the themes a profile can really lose are the ones a package provides:
 * `exclude.packages` or a `packages` whitelist turns the package off, and `theme` is left naming
 * something that no longer exists - pi then falls back to the system theme.
 *
 * A package the profile turns off is therefore kept *for the selected theme only*: `autoload: false`
 * plus a `+themes/<file>.json` entry, which is pi's own way of loading one resource out of a
 * disabled package. A theme the profile explicitly excludes is honoured instead, and a theme nothing
 * provides is reported.
 */
export function keepSelectedTheme(
  packages: PackageSource[],
  profile: Profile,
  themeSetting: string | undefined,
  settingsBaseDir: string,
): { packages: PackageSource[]; notes: string[] } {
  if (themeSetting === undefined) return { packages, notes: [] };
  const excluded = profile.exclude?.themes ?? [];
  const notes: string[] = [];
  // One pass per theme name, but the force-includes are collected per package and written once:
  // a `light/dark` pair whose two themes come from the same package has to keep both.
  const forced = new Map<number, Set<string>>();

  for (const name of themeSettingNames(themeSetting)) {
    if (BUILTIN_THEME_NAMES.includes(name)) continue;
    if (excluded.some((term) => resourceTermMatches(`themes/${name}.json`, term))) {
      notes.push(`theme "${name}" is excluded by this profile: pi falls back to the system theme`);
      continue;
    }
    if (customThemeFileExists(name, settingsBaseDir)) continue;
    const index = packages.findIndex((entry) => packageThemeFiles(entry, settingsBaseDir).some((file) => file.name === name));
    if (index < 0) {
      notes.push(`theme "${name}" is not available: no installed package provides it and it is not in <agent-dir>/themes`);
      continue;
    }
    if (!packageIsDisabled(packages[index])) continue;
    const files = packageThemeFiles(packages[index], settingsBaseDir).filter((file) => file.name === name);
    const bucket = forced.get(index) ?? new Set<string>();
    for (const file of files) bucket.add(file.rel);
    forced.set(index, bucket);
    notes.push(`theme "${name}" comes from ${packageSourceString(packages[index])}, which this profile turns off - kept for that theme only`);
  }

  if (forced.size === 0) return { packages, notes };
  const next = packages.map((candidate, i) => {
    const rels = forced.get(i);
    if (rels === undefined) return candidate;
    const base = typeof candidate === "object" ? candidate : { source: candidate };
    const kept = (base.themes ?? []).filter((pattern) => !isThemeForceInclude(pattern));
    return { ...base, autoload: false, themes: [...kept, ...[...rels].sort((a, b) => a.localeCompare(b)).map((rel) => `+${rel}`)] };
  });
  return { packages: next, notes };
}

/* -------------------------------------------------------------------------- */
/* Install targeting                                                           */
/* -------------------------------------------------------------------------- */

export type InstallKind = ResourceKind | "packages";

export const INSTALL_KIND_VALUES = [...RESOURCE_KINDS, "packages"] as const;

export interface InstallRequest {
  target: string;
  /** Profiles allowed to load it. Empty means "everywhere", which is plain `pi install`. */
  only: string[];
  kind?: InstallKind;
}

export interface InstallTarget {
  kind: InstallKind;
  /**
   * What to write into profiles: the package source for `packages`, otherwise the exact
   * candidate paths (`skills/foo`) so a tag cannot accidentally cover a similar name.
   */
  terms: string[];
  label: string;
}

export function parseInstallArgs(tokens: string[]): InstallRequest | { error: string } {
  let target: string | undefined;
  let kind: InstallKind | undefined;
  const only: string[] = [];
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index];
    if (token === "--only" || token === "-o") {
      const value = tokens[index + 1];
      if (value === undefined || value.startsWith("-")) return { error: "--only needs profile names, for example --only coding,notes" };
      for (const name of value.split(",")) {
        const trimmed = name.trim();
        if (trimmed.length > 0) only.push(trimmed);
      }
      index += 1;
      continue;
    }
    if (token === "--kind" || token === "-k") {
      const value = tokens[index + 1];
      if (value === undefined || !(INSTALL_KIND_VALUES as readonly string[]).includes(value)) {
        return { error: `--kind must be one of: ${INSTALL_KIND_VALUES.join(", ")}` };
      }
      kind = value as InstallKind;
      index += 1;
      continue;
    }
    if (token.startsWith("-")) return { error: `Unknown option "${token}"` };
    if (target !== undefined) return { error: `install takes one target, not "${target}" and "${token}"` };
    target = token;
  }
  if (target === undefined) return { error: "install needs a target: a package source (npm:…) or a resource name" };
  return { target, only, ...(kind !== undefined ? { kind } : undefined) };
}

/** pi's package source forms: `npm:…`, `git:…`, `http(s):…`, or a local path. */
export function looksLikePackageSource(target: string): boolean {
  return (
    /^(npm|git|https?):/i.test(target) ||
    target.startsWith("./") ||
    target.startsWith("../") ||
    target.startsWith("~/") ||
    isAbsolute(target) ||
    /\.(tgz|tar\.gz)$/i.test(target)
  );
}

/**
 * Decide what the target is. A `kind/…` path is that kind; a bare term is matched against
 * the auto-discovered resources, and a term that matches nothing is taken to be a package
 * source (that is the common case: a package that is not installed yet, so nothing matches).
 */
export function resolveInstallTarget(request: InstallRequest, agentDir: string, cwd: string): InstallTarget | { error: string } {
  const candidates = collectResourceCandidates(agentDir, cwd);
  const asPackage = (target: string): InstallTarget => ({ kind: "packages", terms: [target], label: target });

  if (request.kind === "packages") return asPackage(request.target);
  if (request.kind === undefined && looksLikePackageSource(request.target)) return asPackage(request.target);

  const kind = request.kind;
  const matches = candidates.filter(
    (candidate) => (kind === undefined || candidate.kind === kind) && resourceTermMatches(candidate.rel, request.target),
  );
  const kinds = new Set(matches.map((match) => match.kind));

  if (kind === undefined) {
    if (matches.length === 0) return asPackage(request.target);
    if (kinds.size > 1) {
      return {
        error: `"${request.target}" matches ${kinds.size} resource kinds (${[...kinds].join(", ")}: ${matches.map((m) => m.rel).join(", ")}); pick one with --kind <kind>`,
      };
    }
    const resolvedKind = matches[0].kind;
    const rels = [...new Set(matches.map((match) => match.rel))].sort();
    return { kind: resolvedKind, terms: rels, label: rels.join(", ") };
  }

  if (matches.length === 0) {
    return {
      error: `No auto-discovered ${kind} matches "${request.target}". Auto-discovered means a file under the agent dir, ~/.agents/skills, or .pi/ - resources a package provides follow that package's own whitelist, so name the package instead.`,
    };
  }
  const rels = [...new Set(matches.map((match) => match.rel))].sort();
  return { kind, terms: rels, label: rels.join(", ") };
}

function samePackageTerm(term: string, target: string): boolean {
  return packageSourceMatches(target, term);
}

/** Add exclude terms that do not already cover these targets. Returns whether anything was added. */
function addExcludeTerms(profile: Profile, kind: keyof ResourceExclude, terms: string[], covers: (target: string, term: string) => boolean): boolean {
  const existing = profile.exclude?.[kind] ?? [];
  const missing = terms.filter((term) => !existing.some((entry) => entry === term || covers(term, entry)));
  if (missing.length === 0) return false;
  profile.exclude = { ...profile.exclude, [kind]: [...existing, ...missing] };
  return true;
}

function dropMatchingTerms(terms: string[], targets: string[], covers: (target: string, term: string) => boolean): string[] {
  return terms.filter((term) => !targets.some((target) => covers(target, term)));
}

export interface InstallPolicyResult {
  profiles: Record<string, Profile>;
  changes: string[];
}

/**
 * Make `target` loadable only in `only`, keeping each profile's existing style:
 *
 * - A baseline profile (`base`, an unoverridden `default`) already loads everything, so it
 *   needs no whitelist - only an exclusion when it is not in `only`.
 * - A profile with a whitelist gets the target appended, or removed from it.
 * - A profile that is "everything except these" (exclude only) just loses the exclusion.
 * - A profile that starts from nothing gets a whitelist holding exactly the target.
 *
 * `base` is never given a whitelist: it is the pristine snapshot, and a package installed
 * after the snapshot was not part of it.
 */
export function applyInstallPolicy(
  profiles: Record<string, Profile>,
  target: InstallTarget,
  only: string[],
): InstallPolicyResult {
  const next: Record<string, Profile> = {};
  const changes: string[] = [];
  const covers = target.kind === "packages" ? samePackageTerm : (rel: string, term: string) => resourceTermMatches(rel, term);

  for (const [name, profile] of Object.entries(profiles)) {
    const updated: Profile = { ...profile };
    const inOnly = only.includes(name);
    const key = target.kind === "packages" ? "packages" : target.kind;

    if (inOnly) {
      const whitelist = updated[key];
      if (target.kind === "packages" && whitelist === undefined) {
        // No package whitelist means "everything known", which already covers the new package.
      } else if (whitelist !== undefined) {
        const missing = target.terms.filter((term) => !whitelist.some((entry) => covers(term, entry)));
        if (missing.length > 0) {
          updated[key] = [...whitelist, ...missing];
          changes.push(`profile "${name}": whitelist now includes ${target.label}`);
        }
      } else if ((updated.exclude?.[key]?.length ?? 0) > 0) {
        // An exclude-only profile already loads it unless something excludes it.
        const before = updated.exclude![key] ?? [];
        const kept = dropMatchingTerms(before, target.terms, covers);
        if (kept.length !== before.length) {
          updated.exclude = { ...updated.exclude, [key]: kept };
          changes.push(`profile "${name}": exclusion of ${target.label} removed`);
        }
      } else if (!isBaselineProfile(name, profile)) {
        // A profile that starts from nothing needs a whitelist holding exactly this.
        updated[key] = [...target.terms];
        changes.push(`profile "${name}": whitelist created with ${target.label}`);
      }
    } else {
      const added = addExcludeTerms(updated, key, target.terms, covers);
      const whitelist = updated[key];
      let dropped = 0;
      if (whitelist !== undefined) {
        const kept = dropMatchingTerms(whitelist, target.terms, covers);
        if (kept.length !== whitelist.length) {
          updated[key] = kept;
          dropped = whitelist.length - kept.length;
        }
      }
      if (added || dropped > 0) changes.push(`profile "${name}": ${target.label} excluded`);
    }

    next[name] = updated;
  }

  return { profiles: next, changes };
}

export function parseModelSpec(spec: string): { provider?: string; modelId: string } {
  const trimmed = spec.trim();
  const slash = trimmed.indexOf("/");
  if (slash <= 0 || slash === trimmed.length - 1) return { modelId: trimmed };
  return { provider: trimmed.slice(0, slash), modelId: trimmed.slice(slash + 1) };
}

export function resolveProfile(
  name: string,
  profiles: Record<string, Profile>,
): { profile: Profile; chain: string[] } {
  const chain: string[] = [];
  const merged: ManagedSettings & Profile = {};
  const visiting = new Set<string>();

  const visit = (profileName: string, depth: number): void => {
    if (profileName === BASE_PROFILE_NAME) return;
    if (visiting.has(profileName)) throw new Error(`Profile extends cycle at "${profileName}"`);
    if (depth > 10) throw new Error(`Profile extends chain too deep at "${profileName}"`);
    const profile = profiles[profileName];
    if (!profile) throw new Error(`Unknown profile: ${profileName}`);
    visiting.add(profileName);
    // Parents first so the child overrides them.
    if (profile.extends !== undefined) visit(profile.extends, depth + 1);
    chain.push(profileName);
    Object.assign(merged, mergeProfileOverlay(merged, profile));
    visiting.delete(profileName);
  };

  visit(name, 0);
  return { profile: merged, chain };
}

function mergeProfileOverlay(target: ManagedSettings & Profile, profile: Profile): ManagedSettings & Profile {
  const out: ManagedSettings & Profile = { ...target };
  for (const key of ["extensions", "skills", "prompts", "themes", "theme", "model", "thinkingLevel", "tools", "packages", "disablePackages"] as const) {
    const value = profile[key];
    if (value !== undefined) (out as Record<string, unknown>)[key] = value;
  }
  // `exclude` is merged per kind, so a child can add one exclusion without re-declaring the
  // parent's.
  if (profile.exclude !== undefined) out.exclude = { ...out.exclude, ...profile.exclude };
  return out;
}

export function buildProfileSettings(
  base: ManagedSettings,
  profile: Profile,
  options: { settingsBaseDir: string; packageRoot: string; cwd?: string; profileName?: string; notes?: string[] },
  currentSettings: ManagedSettings | undefined,
): ManagedSettings {
  const current = currentSettings ?? {};
  const next: ManagedSettings = {};
  const selectedTheme = profile.theme ?? base.theme;
  next.packages = applyPackagePolicy(mergePackageSets(base.packages, current.packages), profile, options);
  // Precedence: profile > base snapshot. Packages are the exception (see
  // mergePackageSets) because pi install/remove change them out of band; every other
  // managed key comes from the profile or the snapshot, so a key neither defines is
  // cleared rather than left holding an earlier profile's value.
  //
  // Resource keys are whitelists: a profile starts from nothing and lists what it keeps.
  // Only the baseline profiles (base, and a default with no resource overrides) keep
  // everything the snapshot has.
  const candidates = options.cwd !== undefined ? collectResourceCandidates(options.settingsBaseDir, options.cwd) : [];
  const baseline = options.profileName === undefined || isBaselineProfile(options.profileName, profile);
  const collapsedKinds: ResourceKind[] = [];
  for (const kind of RESOURCE_KINDS) {
    const whitelist = profile[kind];
    const exclude = profile.exclude?.[kind] ?? [];
    if (whitelist === undefined && exclude.length === 0) {
      next[kind] = baseline ? base[kind] : buildResourceSetting(kind, [], candidates);
      if (!baseline) collapsedKinds.push(kind);
      continue;
    }
    if (whitelist === undefined) {
      // "Everything except these": keep the snapshot's entries and deny the exclude terms.
      next[kind] = buildResourceSetting(kind, undefined, candidates, { exclude, baseEntries: baseline ? base[kind] : undefined });
      continue;
    }
    next[kind] = buildResourceSetting(kind, whitelist, candidates, { exclude });
  }
  // A whitelist profile starts from nothing, so the kinds it does not mention are not "left
  // alone" - they are switched off. A profile written to pick a theme (`themes`, the one key
  // that a `theme` setting mostly overrides) then silently loses every skill, extension, and
  // prompt template, and nothing reports it until a session starts with no skills in it.
  if (collapsedKinds.length > 0) {
    const declared = RESOURCE_KINDS.filter((kind) => profile[kind] !== undefined || (profile.exclude?.[kind]?.length ?? 0) > 0);
    for (const kind of collapsedKinds) {
      const discovered = candidates.filter((candidate) => candidate.kind === kind).length;
      if (discovered === 0) continue;
      options.notes?.push(
        `profile "${options.profileName ?? "profile"}" declares ${declared.join(", ") || "nothing"}, so ${kind} starts from nothing: 0 of ${discovered} auto-discovered ${kind} will load`,
      );
    }
  }
  // The other way the same hole opens: a base snapshot captured from a filtered settings.json
  // denies the whole auto-discovered tree to every profile that inherits it, and `/switch
  // refresh` re-captures that state instead of curing it.
  if (baseline) {
    for (const { kind, discovered, enabled } of describeResourceCoverage(next, candidates)) {
      if (discovered === 0 || enabled > 0) continue;
      options.notes?.push(
        `the base snapshot loads 0 of ${discovered} auto-discovered ${kind}: it was captured with ${kind} denied. Write the settings you want, then /switch refresh`,
      );
    }
  }
  next.theme = selectedTheme;
  // The selected theme outranks the resource policy that would otherwise switch it off.
  const themeKeep = keepSelectedTheme(next.packages ?? [], profile, selectedTheme, options.settingsBaseDir);
  next.packages = themeKeep.packages;
  for (const note of themeKeep.notes) options.notes?.push(note);
  next.defaultThinkingLevel = profile.thinkingLevel ?? base.defaultThinkingLevel;
  next.defaultTools = profile.tools ?? base.defaultTools;

  if (profile.model === undefined) {
    next.defaultProvider = base.defaultProvider;
    next.defaultModel = base.defaultModel;
  } else {
    const spec = parseModelSpec(profile.model);
    next.defaultProvider = spec.provider ?? base.defaultProvider;
    next.defaultModel = spec.modelId;
  }
  return next;
}

/* -------------------------------------------------------------------------- */
/* Profile summaries                                                           */
/* -------------------------------------------------------------------------- */

/**
 * The footer status row carries the active profile as `[<profile>]` - the brackets do the labelling,
 * so no glyph and no `profile:` prefix is needed.
 *
 * pi renders extension statuses verbatim: the built-in footer paints every other row `dim` and leaves
 * the status row in the terminal default, which reads as plain white. So the color has to be applied
 * here, from the live theme rather than a hardcoded escape.
 */

/** The part of pi's Theme the footer label uses. Structural so the self-test can stand in for it. */
export interface FooterTheme {
  fg(color: "accent" | "muted" | "warning", text: string): string;
}

export function footerStatusLabel(name: string, theme: FooterTheme | undefined, options: { broken?: boolean } = {}): string {
  if (options.broken) return theme === undefined ? `[${name} (broken)]` : theme.fg("warning", `[${name} (broken)]`);
  if (theme === undefined) return `[${name}]`;
  return `${theme.fg("accent", "[")}${theme.fg("muted", name)}${theme.fg("accent", "]")}`;
}

function modelSpecFromSettings(settings: ManagedSettings): string | undefined {
  const modelId = settings.defaultModel;
  if (modelId === undefined) return undefined;
  if (settings.defaultProvider === undefined) return modelId;
  return `${settings.defaultProvider}/${modelId}`;
}

export function summarizeSettings(settings: ManagedSettings): string[] {
  const lines: string[] = [];
  const packages = settings.packages ?? [];
  const enabled = packages.filter((entry) => !packageIsDisabled(entry)).map(packageSourceString);
  const disabled = packages.filter(packageIsDisabled);
  lines.push(`packages: ${enabled.length} enabled${disabled.length ? `, ${disabled.length} disabled` : ""}`);
  if (enabled.length > 0) lines.push(`  on: ${enabled.join(", ")}`);
  if (disabled.length > 0) lines.push(`  off: ${disabled.map(describePackageEntry).join(", ")}`);
  for (const key of ["extensions", "skills", "prompts", "themes"] as const) {
    const value = settings[key];
    if (value === undefined) {
      lines.push(`${key}: (default discovery)`);
    } else if (value.length === 0) {
      lines.push(`${key}: []`);
    } else {
      lines.push(`${key}: ${value.join(", ")}`);
    }
  }
  lines.push(`theme: ${settings.theme ?? "(default)"}`);
  lines.push(`model: ${settings.defaultProvider ? `${settings.defaultProvider}/` : ""}${settings.defaultModel ?? "(default)"}`);
  lines.push(`thinking: ${settings.defaultThinkingLevel ?? "(default)"}`);
  lines.push(`tools: ${settings.defaultTools ? settings.defaultTools.join(", ") : "(default)"}`);
  return lines;
}

export function diffSettings(before: ManagedSettings, after: ManagedSettings): string[] {
  const changes: string[] = [];
  const beforePackages = before.packages ?? [];
  const afterPackages = after.packages ?? [];
  const beforeOn = new Set(beforePackages.filter((e) => !packageIsDisabled(e)).map(packageSourceString));
  const afterOn = new Set(afterPackages.filter((e) => !packageIsDisabled(e)).map(packageSourceString));
  for (const source of afterOn) if (!beforeOn.has(source)) changes.push(`package on: ${source}`);
  for (const source of beforeOn) if (!afterOn.has(source)) changes.push(`package off: ${source}`);
  for (const key of ["extensions", "skills", "prompts", "themes", "theme", "defaultProvider", "defaultModel", "defaultThinkingLevel", "defaultTools"] as const) {
    const a = (before as Record<string, unknown>)[key];
    const b = (after as Record<string, unknown>)[key];
    if (JSON.stringify(a) === JSON.stringify(b)) continue;
    changes.push(`${key}: ${formatValue(a)} -> ${formatValue(b)}`);
  }
  return changes;
}

function formatValue(value: unknown): string {
  if (value === undefined) return "(unset)";
  if (Array.isArray(value)) return value.length === 0 ? "[]" : `[${value.map((v) => String(v)).join(", ")}]`;
  return String(value);
}

export function detectDrift(
  store: Store,
  currentSettings: ManagedSettings,
  options: { settingsBaseDir: string; packageRoot: string; cwd?: string; notes?: string[] },
): { profile: string; changes: string[] } | undefined {
  if (store.activeProfile === undefined) return undefined;
  let resolved: { profile: Profile; chain: string[] };
  try {
    resolved = resolveProfile(store.activeProfile, store.profiles);
  } catch {
    return undefined;
  }
  const expected = buildProfileSettings(store.base, resolved.profile, { ...options, profileName: store.activeProfile }, currentSettings);
  const changes = diffSettings(currentSettings, expected);
  if (changes.length === 0) return undefined;
  return { profile: store.activeProfile, changes };
}

/* -------------------------------------------------------------------------- */
/* Store                                                                       */
/* -------------------------------------------------------------------------- */

export function seedProfiles(): Record<string, Profile> {
  return {
    zen: {
      description: "Zero skills, zero extensions: pi packages off, auto-discovered resources off, built-in extras off",
      packages: [],
      extensions: [],
      skills: [],
      prompts: [],
      themes: [],
      theme: "system",
      thinkingLevel: "low",
      tools: ["read", "bash", "edit", "write"],
    },
    [DEFAULT_PROFILE_NAME]: {
      description: "Everything from the base snapshot (no overrides)",
    },
  };
}

/**
 * Seeded profiles that were renamed. A store written by an older version keeps the old
 * name, so it is migrated on load - but only the seeded shape (a description and nothing
 * else), never a real profile the user built and happened to call `coder`.
 */
const LEGACY_SEED_PROFILES: Record<string, string> = { coder: DEFAULT_PROFILE_NAME };

export function migrateLegacyProfiles(profiles: Record<string, Profile>): {
  profiles: Record<string, Profile>;
  renamed: Array<{ from: string; to: string }>;
} {
  const out: Record<string, Profile> = { ...profiles };
  const renamed: Array<{ from: string; to: string }> = [];
  for (const [legacy, replacement] of Object.entries(LEGACY_SEED_PROFILES)) {
    const entry = out[legacy];
    if (entry === undefined) continue;
    if (out[replacement] !== undefined) continue;
    const overrides = Object.keys(entry).filter((key) => key !== "description");
    if (overrides.length > 0) continue;
    out[replacement] = entry;
    delete out[legacy];
    renamed.push({ from: legacy, to: replacement });
  }
  // Profiles written under the older filter semantics keep meaning the same thing: their
  // `!pattern` / `+path` / `-path` lists become the whitelist of what they were keeping.
  for (const [name, profile] of Object.entries(out)) {
    for (const kind of RESOURCE_KINDS) {
      const converted = legacyResourceToWhitelist(profile[kind]);
      if (converted !== undefined) profile[kind] = converted;
    }
    out[name] = profile;
  }
  return { profiles: out, renamed };
}

export function storePath(agentDir: string, cwd: string): { global: string; project: string } {
  return {
    global: join(agentDir, STORE_FILE_NAME),
    project: join(cwd, PROJECT_DIR_NAME, STORE_FILE_NAME),
  };
}

/**
 * Rename the store file an older version wrote, so an existing base snapshot, profiles,
 * history, and revert options survive the package rename. When both names exist the new
 * file wins and the old one is left alone (nothing is deleted).
 */
export function migrateStoreFile(path: string, legacyPath: string): boolean {
  if (path === legacyPath) return false;
  if (existsSync(path) || !existsSync(legacyPath)) return false;
  try {
    renameSync(legacyPath, path);
    return true;
  } catch {
    return false;
  }
}

export function loadStore(agentDir: string, cwd: string): Store {
  const paths = storePath(agentDir, cwd);
  migrateStoreFile(paths.global, join(agentDir, LEGACY_STORE_FILE_NAME));
  migrateStoreFile(paths.project, join(cwd, PROJECT_DIR_NAME, LEGACY_STORE_FILE_NAME));
  const globalStore = readJsonFile(paths.global) as LegacyStoreFile | undefined;
  const projectStore = readJsonFile(paths.project) as LegacyStoreFile | undefined;

  const migrated = migrateLegacyProfiles({
    ...(globalStore === undefined ? seedProfiles() : (globalStore.profiles ?? {})),
    ...(projectStore?.profiles ?? {}),
  });
  const renamed = new Map(migrated.renamed.map(({ from, to }) => [from, to]));
  const recordedActive = globalStore?.activeProfile;

  const store: Store = {
    version: 1,
    base: (globalStore?.base as ManagedSettings | undefined) ?? {},
    // An active profile that the migration renamed has to follow it, or the footer and
    // drift detection would point at a profile that is no longer in the list.
    activeProfile: recordedActive !== undefined && renamed.has(recordedActive) ? renamed.get(recordedActive) : recordedActive,
    profiles: migrated.profiles,
    revertSession: parseRevertSessionMode(globalStore),
    revertedOnQuit: parseRevertNotice(globalStore?.revertedOnQuit),
  };
  if (!store.profiles[BASE_PROFILE_NAME]) {
    store.profiles = { [BASE_PROFILE_NAME]: { description: "The captured base configuration" }, ...store.profiles };
  }
  // A store written by the version that kept a history array: carry its last entry to the undo
  // file so `/switch restore` still works, then the array is dropped on the next save.
  if (!existsSync(join(agentDir, UNDO_FILE_NAME)) && Array.isArray(globalStore?.history) && globalStore.history.length > 0) {
    const last = globalStore.history[globalStore.history.length - 1] as UndoRecord | undefined;
    if (last !== undefined && typeof last === "object" && last.settings !== undefined) saveUndo(last, agentDir);
  }
  return store;
}

export function saveStore(store: Store, agentDir: string): void {
  const path = join(agentDir, STORE_FILE_NAME);
  preserveUnparseable(path);
  const existing = readJsonFile(path) ?? {};
  const next: Record<string, unknown> = {
    ...existing,
    version: 1,
    base: store.base,
    activeProfile: store.activeProfile,
    profiles: store.profiles,
    revertSession: store.revertSession,
    revertedOnQuit: store.revertedOnQuit,
  };
  // The undo record moved to its own file; a store written by an older version still has the
  // array sitting in it.
  delete next.history;
  writeJsonFile(path, next);
}

/** The single undo record, kept in `<agent-dir>/pi-switch-undo.json` so the store stays profiles-only. */
export function loadUndo(agentDir: string): UndoRecord | undefined {
  const record = readJsonFile(join(agentDir, UNDO_FILE_NAME)) as UndoRecord | undefined;
  if (record === undefined || typeof record !== "object" || record.settings === undefined) return undefined;
  return record;
}

export function saveUndo(record: UndoRecord | undefined, agentDir: string): void {
  const path = join(agentDir, UNDO_FILE_NAME);
  if (record === undefined) {
    try {
      if (existsSync(path)) unlinkSync(path);
    } catch {
      /* a leftover undo file is not worth failing a switch over */
    }
    return;
  }
  writeJsonFile(path, record);
}

/**
 * A fresh store has no base yet: capture whatever settings.json holds right now,
 * because no profile has been applied on top of it.
 * Returns true when the base was captured.
 */
export function ensureBase(store: Store, currentSettings: ManagedSettings): boolean {
  if (Object.keys(store.base).length > 0) return false;
  store.base = currentSettings;
  return true;
}

export function profileNames(store: Store): string[] {
  return Object.keys(store.profiles).sort((a, b) => {
    if (a === BASE_PROFILE_NAME) return -1;
    if (b === BASE_PROFILE_NAME) return 1;
    return a.localeCompare(b);
  });
}

/**
 * Profiles worth showing. `base` is the snapshot every profile overlays, not something
 * you pick from a list, so it stays out of the listing and the completion menu even
 * though `/switch base` still works.
 */
export function switchableProfileNames(store: Store): string[] {
  return profileNames(store).filter((name) => name !== BASE_PROFILE_NAME);
}

/** How an error should name the targets that would have worked. */
export function knownProfilesHint(store: Store): string {
  const named = switchableProfileNames(store);
  return [...named, `${BASE_PROFILE_NAME} (the base snapshot)`].join(", ");
}

/* -------------------------------------------------------------------------- */
/* Extension                                                                   */
/* -------------------------------------------------------------------------- */

const SUBCOMMANDS = ["list", "show", "save", "delete", "refresh", "restore", "install", "revert-session", "doctor", "help"] as const;
/**
 * Internal subcommand. `session_start` has no reload handle, so a start revert asks for a
 * reload by sending this as a user message: a command handler does have one.
 */
export const REVERT_RELOAD_SUB = "__revert-reload";

/**
 * Whether a revert needs packages, extensions, skills, prompts, or themes re-resolved.
 * A change only in theme / model / thinking level / tools can be applied to the live
 * session directly and does not need a reload.
 */
export function revertNeedsReload(changes: string[]): boolean {
  return changes.some(
    (change) => change.startsWith("package on: ") || change.startsWith("package off: ") || /^(extensions|skills|prompts|themes):/.test(change),
  );
}

/**
 * A profile name must be typeable as `/switch <name>`, so it may not collide with a
 * subcommand, and it may not be the reserved `base`.
 */
export function validateNewProfileName(name: string): string | undefined {
  if (name === BASE_PROFILE_NAME) return "'base' is reserved (use /switch refresh)";
  if ((SUBCOMMANDS as readonly string[]).includes(name)) return `"${name}" is a subcommand, so a profile with that name could never be switched to`;
  if (name === REVERT_RELOAD_SUB) return `"${name}" is reserved for internal use`;
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name)) return `"${name}" is not a usable profile name (letters, digits, dot, dash, underscore, starting with a letter or digit)`;
  return undefined;
}

export default function (pi: ExtensionAPI): void {
  const agentDir = getAgentDir();
  const packageRoot = selfPackageRoot();

  pi.registerCommand("switch", {
    description: "Switch pi configuration profiles (packages, extensions, skills, themes) and reload",
    getArgumentCompletions: (argumentPrefix: string) => {
      const store = loadStore(agentDir, process.cwd());
      const names = [...switchableProfileNames(store), ...SUBCOMMANDS.filter((s) => s !== "list")];
      const prefix = (argumentPrefix ?? "").trim().toLowerCase();
      const items = names
        .filter((name) => name !== "help")
        .filter((name) => prefix.length === 0 || name.toLowerCase().startsWith(prefix))
        .map((name) => {
          const profile = store.profiles[name];
          const description = profile?.description ?? (SUBCOMMANDS.includes(name as (typeof SUBCOMMANDS)[number]) ? name : "");
          return { value: name, label: `${name}${description ? ` - ${description}` : ""}` };
        });
      return items.length > 0 ? items : null;
    },
    handler: async (args: string, ctx: ExtensionCommandContext) => {
      try {
        await handleSwitch(pi, args, ctx, agentDir, packageRoot);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        ctx.ui.notify(`/switch: ${message}`, "error");
      }
    },
  });

  pi.on("session_start", async (event, ctx) => {
    // revertSession "start": a profile that survived a killed session is put back before
    // this session does any work.
    if (event.reason === "startup") {
      try {
        const reverted = applySessionRevert(agentDir, packageRoot, ctx.cwd, "start");
        if (reverted !== undefined) {
          const restored = resolveProfile(reverted.profileLabel, loadStore(agentDir, ctx.cwd).profiles).profile;
          applyRuntimeProfile(pi, ctx, restored);
          // Packages, extensions, skills, and prompts were already resolved from the stale
          // settings before this handler existed. Ask for a reload through a command context,
          // which is the only place that has reload().
          const needsReload = revertNeedsReload(reverted.changes);
          ctx.ui.notify(
            `/switch: restored the default configuration at session start (was "${reverted.wasActive ?? "no profile"}")${needsReload ? " and reloading" : ""}.`,
            "info",
          );
          if (needsReload) pi.sendUserMessage(`/switch ${REVERT_RELOAD_SUB}`, { expandPromptTemplates: true });
        }
      } catch {
        // A failed revert must not stop the session from starting.
      }
    }
    const store = loadStore(agentDir, ctx.cwd);
    // A revert happened when the previous session closed, where a notify could not be
    // seen. Say so here, where it can.
    const notice = store.revertedOnQuit;
    if (notice !== undefined) {
      store.revertedOnQuit = undefined;
      saveStore(store, agentDir);
      ctx.ui.notify(
        `/switch: reverted to profile "${store.activeProfile ?? "base"}" when the previous session closed (was "${notice.fromProfile ?? "no profile"}"). /switch restore undoes it.`,
        "info",
      );
    }
    const active = store.activeProfile;
    if (!active) {
      ctx.ui.setStatus("pi-switch-profile", undefined);
      return;
    }
    let profile: Profile;
    try {
      profile = resolveProfile(active, store.profiles).profile;
    } catch {
      ctx.ui.setStatus("pi-switch-profile", footerStatusLabel(active, ctx.ui.theme, { broken: true }));
      return;
    }
    ctx.ui.setStatus("pi-switch-profile", footerStatusLabel(active, ctx.ui.theme));
    // Only re-apply after a reload triggered by /switch. On a fresh session pi
    // already applies defaultTools / defaultModel / defaultThinkingLevel itself.
    if (event.reason === "reload") applyRuntimeProfile(pi, ctx, profile);
  });

  pi.on("session_shutdown", (event, ctx) => {
    if (event.reason !== "quit") return;
    try {
      applySessionRevert(agentDir, packageRoot, ctx.cwd, "end");
    } catch {
      // A failed revert must not interfere with the session closing.
    }
  });
}

function applyRuntimeProfile(pi: ExtensionAPI, ctx: ExtensionContext, profile: Profile): void {
  if (profile.tools !== undefined) {
    const registered = new Set(pi.getAllTools().map((tool) => tool.name));
    const wanted = profile.tools.filter((name) => registered.has(name));
    const dropped = profile.tools.filter((name) => !registered.has(name));
    pi.setActiveTools(wanted);
    if (dropped.length > 0) {
      ctx.ui.notify(`/switch: tools not available in this session and left inactive: ${dropped.join(", ")}`, "warning");
    }
  }
  if (profile.thinkingLevel !== undefined) {
    pi.setThinkingLevel(profile.thinkingLevel);
  }
  if (profile.model !== undefined) {
    const spec = parseModelSpec(profile.model);
    const available = ctx.modelRegistry.getAvailable();
    let model = spec.provider ? ctx.modelRegistry.find(spec.provider, spec.modelId) : undefined;
    if (model === undefined) model = available.find((candidate) => candidate.id === spec.modelId);
    if (model) {
      const ok = pi.setModel(model);
      // setModel is async; fire and report failures through the next notify below.
      void Promise.resolve(ok).then((applied) => {
        if (!applied) ctx.ui.notify(`/switch: no credentials configured for ${spec.provider ?? ""}/${spec.modelId}`, "warning");
      });
    } else {
      ctx.ui.notify(`/switch: model not found: ${profile.model}`, "warning");
    }
  }
}

async function showProfile(
  store: Store,
  target: string | undefined,
  currentSettings: ManagedSettings,
  agentDir: string,
  packageRoot: string,
  ctx: ExtensionCommandContext,
): Promise<void> {
  if (target === undefined) {
    ctx.ui.notify("/switch show <profile>: missing profile name", "error");
    return;
  }
  let resolved: { profile: Profile; chain: string[] };
  try {
    resolved = resolveProfile(target, store.profiles);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    ctx.ui.notify(`/switch show: ${message}. Known profiles: ${knownProfilesHint(store)}`, "error");
    return;
  }
  const showNotes: string[] = [];
  const nextSettings = buildProfileSettings(store.base, resolved.profile, { settingsBaseDir: agentDir, packageRoot, cwd: ctx.cwd, profileName: target, notes: showNotes }, currentSettings);
  const changes = diffSettings(currentSettings, nextSettings);
  const lines = [
    `profile: ${resolved.chain.join(" + ") || BASE_PROFILE_NAME}`,
    resolved.profile.description ?? "",
    "",
    "Resolved configuration:",
    ...summarizeSettings(nextSettings),
    ...(showNotes.length > 0 ? ["", "Notes:", ...showNotes.map((note) => `  ${note}`)] : []),
    "",
    "Changes vs current:",
    ...(changes.length > 0 ? changes.map((change) => `  ${change}`) : ["  (none)"]),
  ].filter((line) => line.length > 0);
  showLong(ctx, lines);
}

/** Everything a subcommand needs: the live session, the store, and the settings as they are now. */
interface SwitchEnv {
  pi: ExtensionAPI;
  ctx: ExtensionCommandContext;
  agentDir: string;
  packageRoot: string;
  store: Store;
  settingsPath: string;
  currentSettings: ManagedSettings;
}

async function handleSwitch(
  pi: ExtensionAPI,
  args: string,
  ctx: ExtensionCommandContext,
  agentDir: string,
  packageRoot: string,
): Promise<void> {
  const tokens = args.trim().length > 0 ? args.trim().split(/\s+/) : [];
  const store = loadStore(agentDir, ctx.cwd);
  const settingsPath = join(agentDir, SETTINGS_FILE_NAME);
  const currentSettings = captureManagedSettings(readJsonFile(settingsPath));

  // A fresh store has no base yet: capture whatever settings.json holds right now.
  if (ensureBase(store, currentSettings)) saveStore(store, agentDir);

  const env: SwitchEnv = { pi, ctx, agentDir, packageRoot, store, settingsPath, currentSettings };
  const sub = tokens[0];

  if (sub === undefined || sub === "list") return handleList(env);
  if (sub === "help") return handleHelp(env);
  if (sub === "doctor") return handleDoctor(env);
  if (sub === "refresh") return handleRefresh(env);
  if (sub === "revert-session") return handleRevertSession(env, tokens[1]);
  if (sub === REVERT_RELOAD_SUB) return handleRevertReload(env);
  if (sub === "restore") return handleRestore(env);
  if (sub === "install") return handleInstall(env, tokens.slice(1));
  if (sub === "save") return handleSave(env, tokens[1]);
  if (sub === "delete") return handleDelete(env, tokens[1]);
  if (sub === "show") return showProfile(store, tokens[1], currentSettings, agentDir, packageRoot, ctx);
  return handleApply(env, sub);
}

function handleHelp(env: SwitchEnv): void {
  env.ctx.ui.notify(
    [
      "/switch                    current profile and profile list",
      "/switch <profile>          apply a profile, then reload",
      "/switch list               profile list",
      "/switch show <profile>     resolved profile + diff, no change",
      "/switch save <profile>     capture the current settings as a profile",
      "/switch refresh            re-capture the base snapshot from settings.json",
      "/switch restore            undo the last switch",
      "/switch install <target> [--only <profiles>] [--kind <kind>]   add a package, or retarget one resource",
      "/switch install npm:foo --only coding,notes   install it and let only those profiles load it",
      "/switch install skills/novel-writer --only notes   tag an existing local resource the same way",
      "/switch delete <profile>   remove a profile",
      "/switch doctor             what this session actually has: model, tools, drift",
      "/switch revert-session <start|end|off>   revert to the default configuration at session start or close",
    ].join("\n"),
    "info",
  );
}

function handleList(env: SwitchEnv): void {
  const { ctx, store, currentSettings } = env;
  const lines = [
    `active profile: ${store.activeProfile ?? "(none)"}`,
    "",
    ...switchableProfileNames(store).map((name) => {
      const description = store.profiles[name]?.description;
      return description ? `${name} - ${description}` : name;
    }),
    "",
    "Current configuration:",
    ...summarizeSettings(currentSettings),
    "",
    `revert session: ${store.revertSession ?? "start"}`,
  ];
  const listNotes: string[] = [];
  const drift = detectDrift(store, currentSettings, { settingsBaseDir: env.agentDir, packageRoot: env.packageRoot, cwd: env.ctx.cwd, notes: listNotes });
  if (drift !== undefined) {
    lines.push(
      "",
      `Settings differ from profile "${drift.profile}" (edited by hand, or the base is stale):`,
      ...drift.changes.map((change) => `  ${change}`),
    );
  }
  if (listNotes.length > 0) lines.push("", "Notes:", ...listNotes.map((note) => `  ${note}`));
  showLong(ctx, lines);
}

function handleDoctor(env: SwitchEnv): void {
  const { pi, ctx, store, currentSettings } = env;
  const activeTools = pi.getActiveTools();
  const configuredTools = pi.getAllTools();
  const lines = [
    `active profile: ${store.activeProfile ?? "(none)"}`,
    `model: ${ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : "(none)"}`,
    `thinking: ${ctx.thinkingLevel ?? "(unset)"}`,
    `revert session: ${store.revertSession ?? "start"}`,
    "",
    `active tools (${activeTools.length}): ${activeTools.join(", ") || "(none)"}`,
    `configured tools (${configuredTools.length}): ${configuredTools.map((tool) => tool.name).join(", ") || "(none)"}`,
  ];
  const doctorNotes: string[] = [];
  const drift = detectDrift(store, currentSettings, { settingsBaseDir: env.agentDir, packageRoot: env.packageRoot, cwd: env.ctx.cwd, notes: doctorNotes });
  if (drift !== undefined) {
    lines.push("", `Settings differ from profile "${drift.profile}":`, ...drift.changes.map((change) => `  ${change}`));
  } else if (store.activeProfile !== undefined) {
    lines.push("", `Settings match profile "${store.activeProfile}".`);
  }
  if (doctorNotes.length > 0) lines.push("", "Notes:", ...doctorNotes.map((note) => `  ${note}`));
  // The counts are what make a profile that loads nothing visible without starting a session and
  // noticing the skills are gone.
  const coverage = coverageLines(describeResourceCoverage(currentSettings, collectResourceCandidates(env.agentDir, env.ctx.cwd)));
  if (coverage.length > 0) lines.push("", "Auto-discovered resources:", ...coverage.map((line) => `  ${line}`));
  showLong(ctx, lines);
}

/**
 * What `/switch refresh` should do with the settings it just read. An unreadable, empty, or
 * missing settings.json is not a configuration to capture: taking it would replace a real
 * snapshot with `{}` - which silently drops the theme, model, thinking level, tools, and resource
 * policy every profile inherits - while the command still reported success.
 */
export function planRefresh(currentSettings: ManagedSettings, base: ManagedSettings): { settings?: ManagedSettings; error?: string } {
  if (Object.keys(currentSettings).length === 0) {
    return {
      error: `${SETTINGS_FILE_NAME} is missing, empty, or not valid JSON, so there is nothing to capture. Base snapshot left as it was (${Object.keys(base).length} keys).`,
    };
  }
  return { settings: currentSettings };
}

function handleRefresh(env: SwitchEnv): void {
  const { ctx, store, currentSettings } = env;
  const plan = planRefresh(currentSettings, store.base);
  if (plan.error !== undefined) {
    ctx.ui.notify(`/switch refresh: ${plan.error}`, "error");
    return;
  }
  const fromProfile = store.activeProfile;
  store.base = plan.settings ?? currentSettings;
  saveStore(store, env.agentDir);
  const coverage = describeResourceCoverage(store.base, collectResourceCandidates(env.agentDir, ctx.cwd));
  const dead = coverage.filter(({ discovered, enabled }) => discovered > 0 && enabled === 0);
  if (fromProfile !== undefined) {
    ctx.ui.notify(
      `/switch: base captured while profile "${fromProfile}" is active - that profile's filters are now part of the base every profile overlays`,
      "warning",
    );
  }
  const lines = [
    "/switch refresh: base snapshot updated from settings.json",
    ...coverageLines(coverage),
    ...(dead.length > 0
      ? [
          `refreshing a filtered settings.json re-captures the filter: ${dead.map(({ kind, discovered }) => `${kind} 0/${discovered}`).join(", ")}. Write the settings you want first, then refresh again.`,
        ]
      : []),
  ];
  ctx.ui.notify(lines.join("\n"), "info");
}

/**
 * The profile a restore should re-activate. The profile recorded before the switch may
 * have been deleted since, and claiming it would put a nonexistent name in the footer.
 */
/* -------------------------------------------------------------------------- */
/* Session-end revert                                                          */
/* -------------------------------------------------------------------------- */

export function parseRevertNotice(value: unknown): RevertNotice | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const record = value as Record<string, unknown>;
  if (typeof record.at !== "string") return undefined;
  return {
    at: record.at,
    fromProfile: typeof record.fromProfile === "string" ? record.fromProfile : null,
    changes: Array.isArray(record.changes) ? record.changes.map((change) => String(change)) : [],
  };
}

/** How a revert should name the configuration it returns to. */
export function revertTargetProfile(store: Store): string {
  return store.profiles[DEFAULT_PROFILE_NAME] !== undefined ? DEFAULT_PROFILE_NAME : BASE_PROFILE_NAME;
}

/**
 * The one option that decides when a session returns to the default configuration, plus
 * the boolean it replaced: `revertWhenSessionEnd: true` means "end", `false` means "off".
 * A store that never set either gets "start".
 */
export function parseRevertSessionMode(store: Store | Record<string, unknown> | undefined): RevertSessionMode {
  const fields = store as { revertSession?: unknown; revertWhenSessionEnd?: unknown } | undefined;
  const value = fields?.revertSession;
  if (value === "start" || value === "end" || value === "off") return value;
  const legacy = fields?.revertWhenSessionEnd;
  if (legacy === true) return "end";
  if (legacy === false) return "off";
  return "start";
}

/**
 * "The default configuration": the default profile when it exists (so a default the user
 * gave overrides is honoured), otherwise the base snapshot with every currently known
 * package enabled.
 */
export function defaultConfiguration(
  store: Store,
  currentSettings: ManagedSettings,
  options: { settingsBaseDir: string; packageRoot: string; cwd?: string },
): ManagedSettings {
  const hasDefault = store.profiles[DEFAULT_PROFILE_NAME] !== undefined;
  const profile = hasDefault ? resolveProfile(DEFAULT_PROFILE_NAME, store.profiles).profile : {};
  return buildProfileSettings(store.base, profile, { ...options, profileName: hasDefault ? DEFAULT_PROFILE_NAME : BASE_PROFILE_NAME }, currentSettings);
}

/**
 * What the settings should become at the revert point, or undefined when there is nothing
 * to do: the mode is off, the mode is not this point, or the settings already are the
 * default configuration.
 */
export function planSessionRevert(
  store: Store,
  currentSettings: ManagedSettings,
  options: { settingsBaseDir: string; packageRoot: string; cwd?: string },
  point: "start" | "end",
): { settings: ManagedSettings; changes: string[]; profileLabel: string } | undefined {
  const mode = store.revertSession ?? "start";
  if (mode === "off" || mode !== point) return undefined;
  // No base captured yet: there is no "default configuration" to go back to, and writing
  // an empty one would strip settings the extension never captured.
  if (Object.keys(store.base).length === 0) return undefined;
  const settings = defaultConfiguration(store, currentSettings, options);
  const changes = diffSettings(currentSettings, settings);
  if (changes.length === 0) return undefined;
  return { settings, changes, profileLabel: revertTargetProfile(store) };
}

function describeRevertMode(mode: RevertSessionMode, store: Store): string {
  const target = revertTargetProfile(store) === DEFAULT_PROFILE_NAME ? "the default profile" : "the base snapshot";
  if (mode === "start") return `a new session starts on ${target}, so a profile left behind by a killed session is dropped`;
  if (mode === "end") return `closing the session writes ${target} back`;
  return "the last switch stays applied across sessions";
}

function handleRevertSession(env: SwitchEnv, value: string | undefined): void {
  const { ctx, store } = env;
  if (value === "start" || value === "end" || value === "off") {
    if (store.revertSession === value) {
      ctx.ui.notify(`/switch revert-session: already ${value} (${describeRevertMode(value, store)})`, "info");
      return;
    }
    store.revertSession = value;
    saveStore(store, env.agentDir);
    ctx.ui.notify(`/switch revert-session: ${value} - ${describeRevertMode(value, store)}`, "info");
    return;
  }
  if (value === undefined || value === "status") {
    const mode = store.revertSession ?? "start";
    ctx.ui.notify(`/switch revert-session: ${mode} (${describeRevertMode(mode, store)})`, "info");
    return;
  }
  ctx.ui.notify('/switch revert-session <start|end|off|status>: unknown value', "error");
}

/**
 * The reload half of a session-start revert. Sent to itself as a user message because only
 * a command context has reload(); everything after the reload runs in session_start.
 */
async function handleRevertReload(env: SwitchEnv): Promise<void> {
  env.ctx.ui.notify('/switch: reloading so the previous profile\'s packages, extensions, and skills are dropped', "info");
  await env.ctx.reload();
}

/**
 * Write the default configuration back at the configured revert point. "end" runs from
 * session_shutdown with reason "quit" only (a reload or a session switch is not a session
 * close, and a killed process never reaches it); "start" runs from session_start with
 * reason "startup".
 */
function applySessionRevert(
  agentDir: string,
  packageRoot: string,
  cwd: string,
  point: "start" | "end",
): { wasActive: string | null; profileLabel: string; changes: string[] } | undefined {
  const store = loadStore(agentDir, cwd);
  const settingsPath = join(agentDir, SETTINGS_FILE_NAME);
  const currentSettings = captureManagedSettings(readJsonFile(settingsPath));
  const plan = planSessionRevert(store, currentSettings, { settingsBaseDir: agentDir, packageRoot, cwd }, point);
  if (plan === undefined) return undefined;

  const at = new Date().toISOString();
  const wasActive = store.activeProfile ?? null;
  const previous = writeManagedSettings(settingsPath, plan.settings);
  saveUndo({ at, fromProfile: wasActive, toProfile: plan.profileLabel, settings: previous }, agentDir);
  store.activeProfile = plan.profileLabel;
  // Only a revert at session close needs a notice for later: at session start the session
  // that has to hear about it is already here.
  if (point === "end") store.revertedOnQuit = { at, fromProfile: wasActive, changes: plan.changes.slice(0, 12) };
  saveStore(store, agentDir);
  return { wasActive, profileLabel: plan.profileLabel, changes: plan.changes };
}

export function restoreActiveProfile(fromProfile: string | null | undefined, profiles: Record<string, Profile>): string | undefined {
  if (fromProfile === null || fromProfile === undefined) return undefined;
  return profiles[fromProfile] !== undefined ? fromProfile : undefined;
}

async function handleRestore(env: SwitchEnv): Promise<void> {
  const { ctx, store, settingsPath, currentSettings } = env;
  const snapshot = loadUndo(env.agentDir);
  if (!snapshot) {
    ctx.ui.notify("/switch restore: nothing to restore", "warning");
    return;
  }
  saveUndo(undefined, env.agentDir);
  const changes = diffSettings(currentSettings, snapshot.settings);
  writeManagedSettings(settingsPath, snapshot.settings);
  if (snapshot.profiles !== undefined) {
    // An install changed which profiles may load something, not only the settings file.
    store.profiles = snapshot.profiles;
    changes.push(`profiles put back as they were before (${Object.keys(snapshot.profiles).length} profiles)`);
  }
  const backTo = restoreActiveProfile(snapshot.fromProfile, store.profiles);
  store.activeProfile = backTo;
  saveStore(store, env.agentDir);
  const label = snapshot.fromProfile === null || snapshot.fromProfile === undefined
    ? "previous configuration"
    : backTo !== undefined
      ? snapshot.fromProfile
      : `the settings of "${snapshot.fromProfile}", which has since been deleted`;
  await reloadWithSummary(ctx, `restored ${label}`, changes);
}

function handleSave(env: SwitchEnv, name: string | undefined): void {
  const { ctx, store, currentSettings } = env;
  if (!name) {
    ctx.ui.notify("/switch save <profile>: missing profile name", "error");
    return;
  }
  const invalid = validateNewProfileName(name);
  if (invalid !== undefined) {
    ctx.ui.notify(`/switch save: ${invalid}`, "error");
    return;
  }
  const overwriting = store.profiles[name] !== undefined;
  store.profiles[name] = profileFromSettings(currentSettings, env.agentDir, ctx.cwd);
  saveStore(store, env.agentDir);
  ctx.ui.notify(
    overwriting
      ? `/switch save: overwrote profile "${name}" with the current settings`
      : `/switch save: saved profile "${name}" from the current settings`,
    "info",
  );
}

export function profileFromSettings(
  currentSettings: ManagedSettings,
  agentDir: string,
  cwd: string,
): Profile {
  const enabledPackages = (currentSettings.packages ?? [])
    .filter((entry) => !packageIsDisabled(entry))
    .map(packageSourceString);
  const candidates = collectResourceCandidates(agentDir, cwd);
  return {
    description: `Saved ${new Date().toISOString()}`,
    packages: enabledPackages,
    extensions: captureResourceWhitelist("extensions", currentSettings.extensions, candidates),
    skills: captureResourceWhitelist("skills", currentSettings.skills, candidates),
    prompts: captureResourceWhitelist("prompts", currentSettings.prompts, candidates),
    themes: captureResourceWhitelist("themes", currentSettings.themes, candidates),
    theme: currentSettings.theme,
    thinkingLevel: currentSettings.defaultThinkingLevel as Profile["thinkingLevel"],
    tools: currentSettings.defaultTools,
    model: modelSpecFromSettings(currentSettings),
  };
}

/** Profiles that inherit from `name`; deleting the parent leaves them broken. */
export function profilesExtending(profiles: Record<string, Profile>, name: string): string[] {
  return Object.keys(profiles)
    .filter((profileName) => profiles[profileName]?.extends === name)
    .sort();
}

function handleDelete(env: SwitchEnv, name: string | undefined): void {
  const { ctx, store } = env;
  if (!name) {
    ctx.ui.notify("/switch delete <profile>: missing profile name", "error");
    return;
  }
  if (name === BASE_PROFILE_NAME) {
    ctx.ui.notify("/switch delete: 'base' cannot be deleted", "error");
    return;
  }
  if (!store.profiles[name]) {
    ctx.ui.notify(`/switch delete: unknown profile "${name}"`, "error");
    return;
  }
  const wasActive = store.activeProfile === name;
  const children = profilesExtending(store.profiles, name);
  delete store.profiles[name];
  // The active profile no longer exists; do not claim it in the footer.
  if (wasActive) store.activeProfile = undefined;
  saveStore(store, env.agentDir);
  const inherited = children.length > 0 ? `; profiles extending it: ${children.join(", ")}` : "";
  if (wasActive) {
    // Deleting does not reload, so clear the footer that still names the removed profile.
    ctx.ui.setStatus("pi-switch-profile", undefined);
    ctx.ui.notify(`/switch delete: removed profile "${name}"${inherited}; it was the active one, so its settings stay applied until you switch to another profile`, "warning");
    return;
  }
  ctx.ui.notify(`/switch delete: removed profile "${name}"${inherited}`, "info");
}

async function handleApply(env: SwitchEnv, name: string): Promise<void> {
  const { ctx, store, settingsPath, currentSettings } = env;
  let resolved: { profile: Profile; chain: string[] };
  try {
    resolved = resolveProfile(name, store.profiles);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const known = knownProfilesHint(store);
    ctx.ui.notify(`/switch: ${message}. Known profiles: ${known}`, "error");
    return;
  }

  const notes: string[] = [];
  const nextSettings = buildProfileSettings(store.base, resolved.profile, {
    settingsBaseDir: env.agentDir,
    packageRoot: env.packageRoot,
    cwd: ctx.cwd,
    profileName: name,
    notes,
  }, currentSettings);
  const changes = diffSettings(currentSettings, nextSettings);
  changes.push(...notes);
  if (store.revertSession !== "off") {
    // Worth saying on every switch: the profile is only good for this session.
    changes.push(`(revert session is "${store.revertSession ?? "start"}": this switch is undone at session ${store.revertSession === "end" ? "close" : "start"})`);
  }

  // Guard: project-level settings can shadow the global values we are writing.
  const shadowed = shadowedProjectKeys(ctx);
  if (shadowed.length > 0) {
    ctx.ui.notify(`/switch: project .pi/settings.json overrides ${shadowed.join(", ")}; those values win`, "warning");
  }

  const previous = writeManagedSettings(settingsPath, nextSettings);
  saveUndo({
    at: new Date().toISOString(),
    fromProfile: store.activeProfile ?? null,
    toProfile: name,
    settings: previous,
  }, env.agentDir);
  store.activeProfile = name;
  saveStore(store, env.agentDir);

  await reloadWithSummary(ctx, `profile "${name}"`, changes);
}

/** Keys that a project-level .pi/settings.json would override for this cwd. */
function shadowedProjectKeys(ctx: ExtensionCommandContext): string[] {
  const projectSettings = captureManagedSettings(readJsonFile(join(ctx.cwd, PROJECT_DIR_NAME, SETTINGS_FILE_NAME)));
  return MANAGED_KEYS.filter((key) => (projectSettings as Record<string, unknown>)[key] !== undefined && key !== "theme");
}

/**
 * `/switch install <target> [--only <profiles>] [--kind <kind>]`
 *
 * pi's own `pi install` has a fixed option set and rejects anything an extension registered,
 * so profile targeting has to happen here: the package entry goes into settings.json (pi
 * installs a missing npm/git source while resolving after the reload), and each profile is
 * rewritten so only the named ones are allowed to load it.
 */
async function handleInstall(env: SwitchEnv, tokens: string[]): Promise<void> {
  const { ctx, store, settingsPath, currentSettings, agentDir } = env;
  const parsed = parseInstallArgs(tokens);
  if ("error" in parsed) {
    ctx.ui.notify(`/switch install: ${parsed.error} Try: /switch install npm:foo --only coding,notes`, "error");
    return;
  }
  const target = resolveInstallTarget(parsed, agentDir, ctx.cwd);
  if ("error" in target) {
    ctx.ui.notify(`/switch install: ${target.error}`, "error");
    return;
  }
  const unknown = parsed.only.filter((name) => store.profiles[name] === undefined);
  if (unknown.length > 0) {
    ctx.ui.notify(`/switch install: unknown profile ${unknown.join(", ")}. Known profiles: ${knownProfilesHint(store)}`, "error");
    return;
  }

  if (parsed.only.length === 0 && target.kind !== "packages") {
    // Without --only there is nothing to change: profiles that keep everything already load
    // it, and a strict profile stays strict.
    ctx.ui.notify(
      `/switch install: ${target.label} is already loaded by every profile that keeps everything. Add --only <profiles> to restrict it.`,
      "info",
    );
    return;
  }

  const beforeProfiles: Record<string, Profile> = { ...store.profiles };
  const policy = applyInstallPolicy(store.profiles, target, parsed.only);
  store.profiles = policy.profiles;

  // A package installed after the base snapshot has to be in the known set before the
  // per-profile policy is written, or no profile could enable it.
  const settingsInput: ManagedSettings = { ...currentSettings };
  if (target.kind === "packages") {
    const known = mergePackageSets(store.base.packages, currentSettings.packages);
    const missing = target.terms.filter((term) => !known.some((entry) => packageSourceMatches(entry, term)));
    settingsInput.packages = [...known, ...missing];
  }

  // Installing does not switch profiles, but the active profile's allowances may have just
  // changed, so its settings have to be rewritten.
  const activeName = store.activeProfile ?? BASE_PROFILE_NAME;
  let resolved: { profile: Profile; chain: string[] };
  try {
    resolved = resolveProfile(activeName, store.profiles);
  } catch {
    resolved = { profile: {}, chain: [] };
  }
  const nextSettings = buildProfileSettings(store.base, resolved.profile, {
    settingsBaseDir: agentDir,
    packageRoot: env.packageRoot,
    cwd: ctx.cwd,
    profileName: activeName,
  }, settingsInput);

  const changes = [...policy.changes, ...diffSettings(currentSettings, nextSettings)];
  if (parsed.only.length > 0) changes.unshift(`enabled only in: ${parsed.only.join(", ")}`);
  if (target.kind === "packages") changes.push("(a missing npm/git source is installed while reloading)");
  const shadowed = shadowedProjectKeys(ctx);
  if (shadowed.length > 0) {
    ctx.ui.notify(`/switch install: project .pi/settings.json overrides ${shadowed.join(", ")}; those values win`, "warning");
  }

  const previous = writeManagedSettings(settingsPath, nextSettings);
  saveUndo({
    at: new Date().toISOString(),
    fromProfile: store.activeProfile ?? null,
    toProfile: store.activeProfile ?? "(none)",
    settings: previous,
    profiles: beforeProfiles,
  }, agentDir);
  saveStore(store, env.agentDir);
  await reloadWithSummary(
    ctx,
    `install ${target.kind === "packages" ? target.label : `${target.kind}: ${target.label}`}`,
    changes,
  );
}

async function reloadWithSummary(ctx: ExtensionCommandContext, label: string, changes: string[]): Promise<void> {
  // Report before reloading: nothing after ctx.reload() may reuse the old runtime,
  // and UI calls from a stale extension instance can be dropped.
  const summary = changes.length > 0 ? changes : ["(no settings changes)"];
  showLong(ctx, [`/switch: ${label}`, ...summary.map((change) => `  ${change}`)]);
  if (ctx.isIdle() === false) {
    await ctx.waitForIdle();
  }
  await ctx.reload();
}

/** Notifications are single-shot toasts; a widget is used for long output in the TUI. */
function showLong(ctx: ExtensionCommandContext, lines: string[]): void {
  if (ctx.mode === "tui" && lines.length > 6) {
    ctx.ui.setWidget("pi-switch-profile", lines, { placement: "aboveEditor" });
    clearWidgetLater(ctx);
    ctx.ui.notify("/switch: details shown above the editor", "info");
    return;
  }
  // RPC/JSON/print modes have no widgets: send everything as chunked notifications.
  for (let index = 0; index < lines.length; index += 8) {
    ctx.ui.notify(lines.slice(index, index + 8).join("\n"), "info");
  }
}

const WIDGET_TTL_MS = 25_000;
let widgetTimer: ReturnType<typeof setTimeout> | undefined;

function clearWidgetLater(ctx: ExtensionCommandContext): void {
  if (widgetTimer !== undefined) clearTimeout(widgetTimer);
  widgetTimer = setTimeout(() => {
    widgetTimer = undefined;
    try {
      ctx.ui.setWidget("pi-switch-profile", undefined);
    } catch {
      // Runtime may already be gone (reload/shutdown).
    }
  }, WIDGET_TTL_MS);
}
