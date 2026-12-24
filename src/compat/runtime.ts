/**
 * DSH / Node compatibility boundary.
 *
 * The plugin is intentionally conservative: a version outside the known
 * range stops before opening the database. A version inside the range but
 * not covered by the local test matrix is allowed with a warning so users
 * are not locked out of compatible patch releases.
 */
import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";

export const PLUGIN_NAME = "dsh-memory-continuity";
export const PLUGIN_VERSION = "1.0.0-beta.2";
export const MIN_NODE_VERSION = "22.13.0";
export const TESTED_DSH_VERSIONS = [
  "0.2.1-rc.5",
  "0.2.2-rc.5",
  "0.2.3-alpha.3",
  "0.3.0-rc.5",
] as const;
export const SUPPORTED_DSH_RANGE = ">=0.1.7 <0.4.0-0";
export const SUPPORTED_DSH_LABEL = "DSH 0.1.7–0.3.x（0.2.1-rc.5、0.2.2-rc.5、0.2.3-alpha.3、0.3.0-rc.5 已实测；其余为接口适配）";

export interface DshApiProfile {
  version: string | null;
  generation: "0.1.x-0.2.1" | "0.2.2" | "0.2.3+" | "unknown";
  sessionRead: "snapshot-events" | "async-read-events" | "unknown";
  batchAppend: boolean;
  readonlyView: boolean;
  description: string;
}

/**
 * Public-interface generation table derived from the published package
 * declarations. Runtime code still feature-detects each method; this table is
 * for diagnostics and the compatibility matrix.
 */
export function describeDshApi(version: string | null | undefined): DshApiProfile {
  if (!version || !parseVersion(version)) {
    return {
      version: version ?? null,
      generation: "unknown",
      sessionRead: "unknown",
      batchAppend: false,
      readonlyView: false,
      description: "无法读取 DSH 版本；启动前将按插件公开接口进行能力探测。",
    };
  }
  if (compareVersions(version, "0.2.3-0") >= 0) {
    return {
      version,
      generation: "0.2.3+",
      sessionRead: "async-read-events",
      batchAppend: true,
      readonlyView: true,
      description: "优先使用 readEvents()/readonlyView()，保留 snapshotEvents() 兼容回退。",
    };
  }
  if (compareVersions(version, "0.2.2-0") >= 0) {
    return {
      version,
      generation: "0.2.2",
      sessionRead: "snapshot-events",
      batchAppend: true,
      readonlyView: false,
      description: "使用 snapshotEvents() 读取事件，兼容批量 append(inputs) 与单事件 append。",
    };
  }
  return {
    version,
    generation: "0.1.x-0.2.1",
    sessionRead: "snapshot-events",
    batchAppend: false,
    readonlyView: false,
    description: "使用 snapshotEvents() 与单事件 append(type, data, options)。",
  };
}

/**
 * DSH 0.2.2+ raised the host's own Node.js floor. A plugin can still support
 * Node 22.13 for older DSH hosts, but an older Node cannot run a newer host.
 */
export function checkDshNodeRequirement(
  nodeVersion: string,
  dshVersion: string | null | undefined,
): { ok: boolean; reason: string | null } {
  if (!nodeVersion || !parseVersion(nodeVersion) || !dshVersion || !parseVersion(dshVersion)) {
    return { ok: true, reason: null };
  }
  if (compareVersions(dshVersion, "0.2.3-0") >= 0) {
    const nodeParsed = parseVersion(nodeVersion)!;
    const supported = (compareVersions(nodeVersion, "24.22.3") >= 0 && nodeParsed.major === 24)
      || compareVersions(nodeVersion, "26.13.1") >= 0;
    return supported
      ? { ok: true, reason: null }
      : { ok: false, reason: `DSH ${dshVersion} 要求 Node.js ^24.22.3 或 >=26.13.1；当前为 ${nodeVersion}。` };
  }
  if (compareVersions(dshVersion, "0.2.2-0") >= 0) {
    return compareVersions(nodeVersion, "24.9.0") >= 0
      ? { ok: true, reason: null }
      : { ok: false, reason: `DSH ${dshVersion} 要求 Node.js >=24.9.0；当前为 ${nodeVersion}。` };
  }
  return { ok: true, reason: null };
}

export type DshSupportStatus = "tested" | "theoretical" | "unsupported" | "unknown";
export type OverallCompatibility = "supported" | "compatible" | "unknown" | "unsupported";

export interface VersionParts {
  major: number;
  minor: number;
  patch: number;
  prerelease: string[];
}

export interface DshVersionDetection {
  version: string | null;
  source: string | null;
}

export interface CompatibilityReport {
  status: OverallCompatibility;
  node: {
    version: string;
    ok: boolean;
    minimum: string;
  };
  dsh: {
    version: string | null;
    source: string | null;
    support: DshSupportStatus;
    range: string;
    reason: string;
  };
  plugin: {
    name: string;
    version: string;
  };
  warnings: string[];
  blockers: string[];
}

export function parseVersion(input: string | null | undefined): VersionParts | null {
  if (typeof input !== "string") return null;
  const text = input.trim().replace(/^v/i, "");
  const match = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/.exec(text);
  if (!match) return null;
  const prerelease = match[4] ? match[4].split(".").filter(Boolean) : [];
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    prerelease,
  };
}

function compareIdentifier(left: string, right: string): number {
  const leftNumeric = /^\d+$/.test(left);
  const rightNumeric = /^\d+$/.test(right);
  if (leftNumeric && rightNumeric) return Number(left) - Number(right);
  if (leftNumeric) return -1;
  if (rightNumeric) return 1;
  return left.localeCompare(right);
}

/** Semver ordering with prerelease precedence. Build metadata is ignored. */
export function compareVersions(left: string, right: string): number {
  const a = parseVersion(left);
  const b = parseVersion(right);
  if (!a || !b) throw new TypeError(`无效版本号：${String(left)} / ${String(right)}`);
  for (const key of ["major", "minor", "patch"] as const) {
    if (a[key] !== b[key]) return a[key] - b[key];
  }
  if (a.prerelease.length === 0 && b.prerelease.length === 0) return 0;
  if (a.prerelease.length === 0) return 1;
  if (b.prerelease.length === 0) return -1;
  const length = Math.max(a.prerelease.length, b.prerelease.length);
  for (let index = 0; index < length; index += 1) {
    const x = a.prerelease[index];
    const y = b.prerelease[index];
    if (x === undefined) return -1;
    if (y === undefined) return 1;
    const compared = compareIdentifier(x, y);
    if (compared !== 0) return compared;
  }
  return 0;
}

export function classifyDshVersion(version: string | null | undefined): {
  support: DshSupportStatus;
  reason: string;
} {
  if (!version) {
    return {
      support: "unknown",
      reason: "当前运行环境没有暴露 DSH 版本；继续运行但无法核对兼容范围。",
    };
  }
  if (!parseVersion(version)) {
    return {
      support: "unknown",
      reason: `DSH 版本字符串无效：${version}；按未知版本处理。`,
    };
  }
  if (TESTED_DSH_VERSIONS.includes(version as (typeof TESTED_DSH_VERSIONS)[number])) {
    return {
      support: "tested",
      reason: `DSH ${version} 属于本版本实测组合。`,
    };
  }
  if (compareVersions(version, "0.1.7") >= 0 && compareVersions(version, "0.4.0-0") < 0) {
    return {
      support: "theoretical",
      reason: `DSH ${version} 位于接口适配区间 ${SUPPORTED_DSH_RANGE}，但未进入本版本真实桌面实测矩阵。`,
    };
  }
  if (compareVersions(version, "0.1.7") < 0) {
    return {
      support: "unsupported",
      reason: `DSH ${version} 低于最低支持版本 0.1.7。`,
    };
  }
  return {
    support: "unsupported",
    reason: `DSH ${version} 尚未验证；为避免损坏数据，当前版本停在兼容检查。`,
  };
}

function isDshPackageName(name: unknown): boolean {
  return name === "@deepseek-ai/dsh"
    || name === "@deepseek-ai/dsh-desktop-runtime"
    || name === "@deepseek-ai/dsh-desktop"
    || name === "@deepseek-ai/dsh-app-boot";
}

function readPackageVersion(file: string): string | null {
  try {
    const manifest = JSON.parse(readFileSync(file, "utf8"));
    if (!isDshPackageName(manifest?.name)) return null;
    return typeof manifest.version === "string" ? manifest.version : null;
  } catch {
    return null;
  }
}

function findPackageUp(start: string, depth = 8): DshVersionDetection | null {
  let current = resolve(start);
  for (let index = 0; index < depth; index += 1) {
    const candidate = join(current, "package.json");
    if (existsSync(candidate)) {
      const version = readPackageVersion(candidate);
      if (version) return { version, source: candidate };
    }
    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return null;
}

export interface DetectDshVersionOptions {
  env?: NodeJS.ProcessEnv;
  resourcesPath?: string;
  argv?: readonly string[];
  execPath?: string;
}

/** Read the same package DSH itself uses for runtime compatibility checks. */
function resolveInstalledAppBootVersion(): DshVersionDetection | null {
  try {
    const require = createRequire(import.meta.url);
    const manifestPath = require.resolve("@deepseek-ai/dsh-app-boot/package.json");
    const version = readPackageVersion(manifestPath);
    if (version) return { version, source: manifestPath };
  } catch {
    // Profile plugins can still be loaded outside a full DSH installation.
  }
  return null;
}

/**
 * Detect the DSH runtime version without importing private internals.
 * Order: explicit environment signal, the public app-boot manifest when
 * resolvable, packaged runtime manifest, then argv/exec path.
 */
export function detectDshVersion(options: DetectDshVersionOptions = {}): DshVersionDetection {
  const env = options.env ?? process.env;
  const direct = env.DSH_VERSION || env.DSH_RUNTIME_VERSION || env.DSH_CLIENT_VERSION;
  if (direct && parseVersion(direct)) {
    const sourceEnv = env.DSH_VERSION
      ? "DSH_VERSION"
      : env.DSH_RUNTIME_VERSION
        ? "DSH_RUNTIME_VERSION"
        : "DSH_CLIENT_VERSION";
    return { version: direct.trim().replace(/^v/i, ""), source: sourceEnv };
  }
  const explicitManifest = env.DSH_RUNTIME_PACKAGE_JSON;
  if (explicitManifest) {
    const version = readPackageVersion(explicitManifest);
    if (version) return { version, source: explicitManifest };
  }
  const appBoot = resolveInstalledAppBootVersion();
  if (appBoot) return appBoot;

  const resourcesPath = options.resourcesPath ?? (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath;
  if (resourcesPath) {
    for (const relative of ["app/dsh/package.json", "app/package.json"]) {
      const candidate = join(resourcesPath, relative);
      if (!existsSync(candidate)) continue;
      const version = readPackageVersion(candidate);
      if (version) return { version, source: candidate };
    }
  }

  const argv = options.argv ?? process.argv;
  const entry = argv?.[1];
  if (typeof entry === "string" && entry.trim()) {
    const found = findPackageUp(dirname(resolve(entry)));
    if (found) return found;
  }

  const execPath = options.execPath ?? process.execPath;
  if (typeof execPath === "string" && execPath.trim()) {
    const found = findPackageUp(dirname(resolve(execPath)));
    if (found) return found;
  }
  return { version: null, source: null };
}

export interface EvaluateCompatibilityInput {
  nodeVersion: string;
  dshVersion: string | null | undefined;
  dshSource?: string | null;
  pluginVersion?: string;
}

export function evaluateCompatibility(input: EvaluateCompatibilityInput): CompatibilityReport {
  const nodeParsed = parseVersion(input.nodeVersion);
  const nodeOk = nodeParsed !== null && compareVersions(input.nodeVersion, MIN_NODE_VERSION) >= 0;
  const dsh = classifyDshVersion(input.dshVersion);
  const warnings: string[] = [];
  const blockers: string[] = [];
  if (!nodeOk) blockers.push(`Node.js ${input.nodeVersion} 低于最低要求 ${MIN_NODE_VERSION}。`);
  const dshNode = checkDshNodeRequirement(input.nodeVersion, input.dshVersion);
  if (!dshNode.ok && dshNode.reason) blockers.push(dshNode.reason);
  if (dsh.support === "theoretical") warnings.push(dsh.reason);
  if (dsh.support === "unknown") warnings.push(dsh.reason);
  if (dsh.support === "unsupported") blockers.push(dsh.reason);

  let status: OverallCompatibility;
  if (blockers.length) status = "unsupported";
  else if (dsh.support === "tested") status = "supported";
  else if (dsh.support === "theoretical") status = "compatible";
  else status = "unknown";

  return {
    status,
    node: { version: input.nodeVersion, ok: nodeOk, minimum: MIN_NODE_VERSION },
    dsh: {
      version: input.dshVersion ?? null,
      source: input.dshSource ?? null,
      support: dsh.support,
      range: SUPPORTED_DSH_RANGE,
      reason: dsh.reason,
    },
    plugin: { name: PLUGIN_NAME, version: input.pluginVersion ?? PLUGIN_VERSION },
    warnings,
    blockers,
  };
}

export function getRuntimeCompatibility(): CompatibilityReport {
  const detected = detectDshVersion();
  return evaluateCompatibility({
    nodeVersion: process.versions.node,
    dshVersion: detected.version,
    dshSource: detected.source,
    pluginVersion: PLUGIN_VERSION,
  });
}
