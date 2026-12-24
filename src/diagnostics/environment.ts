/**
 * Installation and environment inspection for the CLI.
 * It only executes the DSH CLI with fixed read-only flags during detection.
 */
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { spawnSync, type SpawnSyncOptions } from "node:child_process";
import { homedir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { parseVersion } from "../compat/runtime.ts";

export interface DshCliInfo {
  path: string | null;
  source: string | null;
  version: string | null;
  error: string | null;
}

export interface ProfilePluginInfo {
  profile: string;
  profileDir: string;
  manifestExists: boolean;
  manifestError: string | null;
  dependencySpec: string | null;
  installedVersion: string | null;
  bundleListed: boolean;
  installedPath: string | null;
  conflictingBundles: string[];
  missingRuntimeDependencies: string[];
}

function isWindows(): boolean {
  return process.platform === "win32";
}

export function getDshHome(env: NodeJS.ProcessEnv = process.env): string {
  return env.DSH_HOME ? resolve(env.DSH_HOME) : join(homedir(), ".dsh");
}

export function getProfileDir(profile: string, env: NodeJS.ProcessEnv = process.env): string {
  return join(getDshHome(env), "profiles", profile);
}

export function defaultDatabasePath(env: NodeJS.ProcessEnv = process.env): string {
  return env.DSH_CONTEXT_MANAGER_DB
    ? resolve(env.DSH_CONTEXT_MANAGER_DB)
    : join(getDshHome(env), "dsh-memory-continuity", "context.db");
}

function normalizeWorkspacePath(value: string | null | undefined): string | null {
  if (typeof value !== "string") return null;
  const normalized = value.trim().replace(/\\/g, "/").replace(/\/+$/g, "");
  if (!normalized) return null;
  return normalized.replace(/^([a-z]):/, (_match, drive: string) => `${drive.toUpperCase()}:`);
}

/**
 * Resolve the longest registered DSH workspace root containing cwd.
 * Always reads the registry under the active DSH_HOME; never the real home
 * directory when an isolated profile sets DSH_HOME.
 */
export function resolveRegisteredWorkspaceRoot(
  cwd: string,
  env: NodeJS.ProcessEnv = process.env,
): string | null {
  try {
    const registryPath = join(getDshHome(env), "storages", "workspace.json");
    const registry = JSON.parse(readFileSync(registryPath, "utf8"));
    const workspaces = registry?.tables?.workspaces;
    if (!workspaces || typeof workspaces !== "object") return null;
    let best: string | null = null;
    const cwdKey = normalizeWorkspacePath(cwd)?.toLowerCase() ?? null;
    if (!cwdKey) return null;
    for (const entry of Object.values(workspaces) as any[]) {
      const path = normalizeWorkspacePath(typeof entry?.path === "string" ? entry.path : null);
      if (!path) continue;
      const pathKey = path.toLowerCase();
      // Windows paths are case-insensitive but keep the directory boundary:
      // GTA5 must not match GTA50.
      if (cwdKey === pathKey || cwdKey.startsWith(`${pathKey}/`)) {
        if (!best || pathKey.length > best.toLowerCase().length) best = path;
      }
    }
    return best;
  } catch {
    return null;
  }
}

function findOnPath(command: string, env: NodeJS.ProcessEnv): string | null {
  const entries = (env.PATH || env.Path || "").split(delimiter).filter(Boolean);
  const extensions = isWindows()
    ? (env.PATHEXT || ".COM;.EXE;.BAT;.CMD").split(";").filter(Boolean)
    : [""];
  for (const directory of entries) {
    for (const extension of extensions) {
      const candidate = join(directory, `${command}${extension}`);
      try {
        if (existsSync(candidate) && statSync(candidate).isFile()) return candidate;
      } catch {
        // Ignore unreadable PATH entries.
      }
    }
  }
  return null;
}

function knownDesktopCandidates(env: NodeJS.ProcessEnv): string[] {
  const candidates: string[] = [];
  const resourceRoots: string[] = [];
  if (env.DSH_DESKTOP_RESOURCES) resourceRoots.push(env.DSH_DESKTOP_RESOURCES);
  if (isWindows()) {
    const local = env.LOCALAPPDATA || join(homedir(), "AppData", "Local");
    resourceRoots.push(join(local, "Programs", "DeepSeek Harness", "resources"));
  } else if (process.platform === "darwin") {
    resourceRoots.push("/Applications/DeepSeek Harness.app/Contents/Resources");
  } else {
    const data = env.XDG_DATA_HOME || join(homedir(), ".local", "share");
    resourceRoots.push(join(data, "DeepSeek Harness", "resources"));
  }
  for (const root of resourceRoots) {
    candidates.push(join(root, "runtime", "cli", "bin", isWindows() ? "dsh.cmd" : "dsh"));
  }
  return candidates;
}

export function findDshCli(
  env: NodeJS.ProcessEnv = process.env,
  profile = "desktop",
): { path: string; source: string } | null {
  for (const key of ["DSH_CLI", "DSH_BIN"] as const) {
    const value = env[key];
    if (value && existsSync(value)) return { path: resolve(value), source: key };
  }
  const desktop = knownDesktopCandidates(env).find(candidate => existsSync(candidate));
  // Desktop profile is managed only by the bundled Desktop CLI; a global npm
  // CLI is a different runtime and must not be used for it.
  if (profile === "desktop" && desktop) return { path: desktop, source: "desktop-install" };
  const onPath = findOnPath("dsh", env);
  if (onPath) return { path: onPath, source: "PATH" };
  if (desktop) return { path: desktop, source: "desktop-install" };
  return null;
}

function quoteWindowsArg(arg: string): string {
  if (arg === "") return '""';
  if (/^[A-Za-z0-9_@+=:,./\\-]+$/.test(arg)) return arg;
  return `"${arg.replace(/"/g, '""')}"`;
}

export function runCommand(
  command: string,
  args: string[],
  options: SpawnSyncOptions = {},
): { status: number; stdout: string; stderr: string; error: string | null } {
  const isWindowsScript = isWindows() && /\.(?:cmd|bat)$/i.test(command);
  const result = isWindowsScript
    ? spawnSync([command, ...args].map(quoteWindowsArg).join(" "), [], {
      encoding: "utf8",
      windowsHide: true,
      shell: true,
      timeout: 120_000,
      ...options,
    })
    : spawnSync(command, args, {
      encoding: "utf8",
      windowsHide: true,
      timeout: 120_000,
      ...options,
    });
  return {
    status: typeof result.status === "number" ? result.status : 1,
    stdout: typeof result.stdout === "string" ? result.stdout : "",
    stderr: typeof result.stderr === "string" ? result.stderr : "",
    error: result.error ? String(result.error.message ?? result.error) : null,
  };
}

export function inspectDshCli(
  env: NodeJS.ProcessEnv = process.env,
  profile = "desktop",
): DshCliInfo {
  const found = findDshCli(env, profile);
  if (!found) {
    return { path: null, source: null, version: null, error: "未找到 dsh 命令；可设置 DSH_CLI 或安装桌面版。" };
  }
  const result = runCommand(found.path, ["--version"], { env, timeout: 30_000 });
  const firstLine = `${result.stdout}\n${result.stderr}`.split(/\r?\n/).map(line => line.trim()).find(Boolean) ?? "";
  const version = parseVersion(firstLine) ? firstLine : null;
  return {
    path: found.path,
    source: found.source,
    version,
    error: version ? null : (result.error || result.stderr.trim() || "无法读取 DSH 版本。"),
  };
}

/**
 * Node.js runtime bundled with a DSH Desktop installation.
 *
 * Desktop apps ship their own Electron/Node runtime under
 * `<resources>/runtime/versions.json`; the Node.js used to invoke this CLI is
 * unrelated to the DSH host process. Only a CLI that actually lives inside a
 * desktop `runtime/cli/bin` tree receives that bundled version. A global npm
 * `dsh` CLI keeps using the current process version.
 */
export function readDshRuntimeNodeVersion(cliPathInput: string | null | undefined): string | null {
  if (!cliPathInput) return null;
  const cliPath = resolve(cliPathInput);
  const versionsPath = join(dirname(cliPath), "..", "..", "versions.json");
  try {
    const manifest = JSON.parse(readFileSync(versionsPath, "utf8"));
    const node = typeof manifest?.node === "string" ? manifest.node.trim() : "";
    return parseVersion(node) ? node : null;
  } catch {
    return null;
  }
}

/** Node.js version used by the target DSH host for compatibility checks. */
export function targetDshNodeVersion(
  profile: string,
  cliPathInput: string | null | undefined,
  fallback: string = process.versions.node,
): string {
  if (profile !== "desktop") return fallback;
  return readDshRuntimeNodeVersion(cliPathInput) ?? fallback;
}

export function inspectProfile(
  profile: string,
  packageName: string,
  env: NodeJS.ProcessEnv = process.env,
): ProfilePluginInfo {
  const profileDir = getProfileDir(profile, env);
  const manifestPath = join(profileDir, "package.json");
  const manifestExists = existsSync(manifestPath);
  let manifest: any = null;
  let manifestError: string | null = null;
  if (manifestExists) {
    try {
      manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
    } catch (error: any) {
      manifest = null;
      manifestError = String(error?.message ?? error);
    }
  }
  const dependencySpec = typeof manifest?.dependencies?.[packageName] === "string"
    ? manifest.dependencies[packageName]
    : null;
  const installedManifestPath = join(profileDir, "node_modules", packageName, "package.json");
  let installedVersion: string | null = null;
  let installedManifest: any = null;
  if (existsSync(installedManifestPath)) {
    try {
      installedManifest = JSON.parse(readFileSync(installedManifestPath, "utf8"));
      installedVersion = installedManifest?.version ?? null;
    } catch {
      installedVersion = null;
      installedManifest = null;
    }
  }
  const bundles: unknown[] = Array.isArray(manifest?.dsh?.profile?.bundles)
    ? manifest.dsh.profile.bundles
    : [];
  const bundleNames = bundles.filter((bundle): bundle is string => typeof bundle === "string");
  // Only a plugin that is actually active in the bundle list can conflict with
  // another memory plugin. A profile that has never enabled this plugin is not
  // reported as a conflict merely because graph-memory is present.
  const conflictingBundles = packageName === "dsh-memory-continuity" && bundleNames.includes(packageName)
    ? bundleNames.filter(bundle => bundle === "graph-memory")
    : [];
  const installedPath = installedVersion ? join(profileDir, "node_modules", packageName) : null;
  const missingRuntimeDependencies: string[] = [];
  if (installedPath && installedManifest?.dependencies && typeof installedManifest.dependencies === "object") {
    for (const dependency of Object.keys(installedManifest.dependencies).sort()) {
      const candidates = [
        join(installedPath, "node_modules", dependency, "package.json"),
        join(profileDir, "node_modules", dependency, "package.json"),
      ];
      if (!candidates.some(candidate => existsSync(candidate))) {
        missingRuntimeDependencies.push(dependency);
      }
    }
  }
  return {
    profile,
    profileDir,
    manifestExists,
    manifestError,
    dependencySpec,
    installedVersion,
    bundleListed: bundles.includes(packageName),
    installedPath,
    conflictingBundles,
    missingRuntimeDependencies,
  };
}

export function listProfiles(env: NodeJS.ProcessEnv = process.env): string[] {
  const profilesDir = join(getDshHome(env), "profiles");
  try {
    return readdirSync(profilesDir, { withFileTypes: true })
      .filter(entry => entry.isDirectory())
      .map(entry => entry.name)
      .sort();
  } catch {
    return [];
  }
}
