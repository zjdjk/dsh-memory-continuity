/**
 * Non-destructive health check. `doctor` never writes files or database rows.
 */
import {
  PLUGIN_NAME,
  PLUGIN_VERSION,
  MIN_NODE_VERSION,
  SUPPORTED_DSH_LABEL,
  describeDshApi,
  evaluateCompatibility,
  parseVersion,
  compareVersions,
} from "../compat/runtime.ts";
import { defaultDatabasePath, inspectDshCli, inspectProfile, targetDshNodeVersion } from "./environment.ts";
import { inspectDatabase, LATEST_SCHEMA_VERSION, type DatabaseFacts } from "./database.ts";

export type CheckStatus = "ok" | "info" | "warn" | "error";

export interface DiagnosticCheck {
  id: string;
  title: string;
  status: CheckStatus;
  detail: string;
  fixId?: string;
}

export interface DoctorReport {
  generatedAt: string;
  plugin: { name: string; version: string };
  nodeVersion: string;
  profile: string;
  checks: DiagnosticCheck[];
  summary: Record<CheckStatus, number>;
  facts: {
    cli: ReturnType<typeof inspectDshCli>;
    profile: ReturnType<typeof inspectProfile>;
    database: DatabaseFacts;
  };
}

export interface DoctorOptions {
  profile?: string;
  dbPath?: string | null;
  env?: NodeJS.ProcessEnv;
  now?: number;
}

function check(id: string, title: string, status: CheckStatus, detail: string, fixId?: string): DiagnosticCheck {
  return fixId ? { id, title, status, detail, fixId } : { id, title, status, detail };
}

export function runDoctor(options: DoctorOptions = {}): DoctorReport {
  const env = options.env ?? process.env;
  const profile = options.profile ?? "desktop";
  const dbPath = options.dbPath && options.dbPath.trim()
    ? options.dbPath
    : defaultDatabasePath(env);
  const cli = inspectDshCli(env, profile);
  const profileInfo = inspectProfile(profile, PLUGIN_NAME, env);
  const database = inspectDatabase(dbPath, options.now ?? Date.now());
  const checks: DiagnosticCheck[] = [];

  const nodeOk = Boolean(parseVersion(process.versions.node)
    && compareVersions(process.versions.node, MIN_NODE_VERSION) >= 0);
  checks.push(check(
    "node-version",
    "Node.js 版本",
    nodeOk ? "ok" : "error",
    nodeOk
      ? `Node.js ${process.versions.node} 满足 >= ${MIN_NODE_VERSION}。`
      : `Node.js ${process.versions.node} 低于最低要求 ${MIN_NODE_VERSION}。`,
  ));

  if (!cli.path) {
    checks.push(check("dsh-cli", "DSH 运行环境", "warn", cli.error || "未找到 DSH CLI。"));
  } else {
    const targetNodeVersion = targetDshNodeVersion(profile, cli.path);
    const compatibility = evaluateCompatibility({
      // Use the target host runtime for a desktop profile; the CLI host Node
      // only needs to satisfy the plugin's own minimum.
      nodeVersion: targetNodeVersion,
      dshVersion: cli.version,
      dshSource: cli.path,
      pluginVersion: PLUGIN_VERSION,
    });
    const status: CheckStatus = compatibility.status === "unsupported"
      ? "error"
      : compatibility.status === "supported"
        ? "ok"
        : "warn";
    const api = describeDshApi(cli.version);
    const detail = cli.version
      ? `DSH ${cli.version}（目标运行时 Node ${targetNodeVersion}）；${compatibility.dsh.reason}（支持范围：${SUPPORTED_DSH_LABEL}；${api.description}）`
      : `已找到 ${cli.path}，但${cli.error || "无法读取版本"}`;
    checks.push(check("dsh-version", "DSH 版本兼容性", status, detail));
  }

  if (!profileInfo.manifestExists) {
    checks.push(check(
      "profile",
      "DSH Profile",
      "warn",
      `未找到 profile 清单：${profileInfo.profileDir}。请先打开一次 DSH Desktop 或初始化对应 profile。`,
    ));
  } else if (profileInfo.manifestError) {
    checks.push(check(
      "profile-manifest",
      "Profile 配置",
      "error",
      `profile ${profile} 的 package.json 无法解析：${profileInfo.manifestError}。请先修复配置；doctor 不会覆盖该文件。`,
    ));
  } else if (!profileInfo.dependencySpec) {
    checks.push(check(
      "profile",
      "插件安装状态",
      "warn",
      `profile ${profile} 的 package.json 中未发现 ${PLUGIN_NAME}。可运行 dsh-context-manager install --profile ${profile}。`,
    ));
  } else if (!profileInfo.installedVersion) {
    checks.push(check(
      "profile",
      "插件安装状态",
      "error",
      `profile 已登记 ${PLUGIN_NAME}，但 node_modules 中没有可读取的 package.json；请重新安装或修复依赖。`,
    ));
  } else {
    checks.push(check(
      "profile",
      "插件安装状态",
      profileInfo.bundleListed ? "ok" : "warn",
      `已安装 ${PLUGIN_NAME} ${profileInfo.installedVersion}；bundle ${profileInfo.bundleListed ? "已启用" : "尚未加入 bundles"}。`,
    ));
    if (profileInfo.installedVersion !== PLUGIN_VERSION) {
      checks.push(check(
        "plugin-version",
        "插件版本",
        "warn",
        `已安装 ${profileInfo.installedVersion}，当前 CLI 为 ${PLUGIN_VERSION}。请运行 dsh-context-manager upgrade 或对齐版本。`,
      ));
    }
    if (profileInfo.missingRuntimeDependencies.length > 0) {
      checks.push(check(
        "plugin-dependencies",
        "插件运行依赖",
        "error",
        `已安装 ${PLUGIN_NAME}，但缺少运行依赖：${profileInfo.missingRuntimeDependencies.join("、")}。请重新安装插件，doctor 不会自动修改 node_modules。`,
      ));
    }
  }

  if (profileInfo.conflictingBundles.length > 0) {
    checks.push(check(
      "memory-plugin-conflict",
      "记忆插件冲突",
      "error",
      `profile ${profile} 同时启用了 ${[PLUGIN_NAME, ...profileInfo.conflictingBundles].join(" 与 ")}。请只保留一个记忆插件，避免重复捕获和写入。`,
    ));
  }

  if (!database.exists) {
    checks.push(check(
      "database-file",
      "记忆数据库",
      "info",
      database.parentExists
        ? `数据库尚未创建：${database.path}。首次加载插件或执行 repair 初始化后会创建。`
        : `数据库父目录不存在：${database.path}。`,
      database.parentExists ? "initialize-database" : "create-data-dir",
    ));
    if (!database.parentWritable) {
      checks.push(check(
        "database-parent",
        "数据目录权限",
        "error",
        `数据库父目录不可写：${database.path}。请修正目录权限后再初始化。`,
      ));
    }
  } else {
    if (database.error) {
      checks.push(check("database-open", "数据库可读性", "error", `读取数据库失败：${database.error}`));
    } else if (database.integrity !== "ok") {
      checks.push(check("database-integrity", "数据库完整性", "error", `quick_check 结果：${String(database.integrity)}。请停止 DSH 并先备份数据库后再处理。`));
    } else {
      checks.push(check("database-integrity", "数据库完整性", "ok", `quick_check=ok；journal_mode=${database.journalMode ?? "unknown"}。`));
    }

    if (database.schemaVersion !== null && database.schemaVersion > LATEST_SCHEMA_VERSION) {
      checks.push(check(
        "database-schema",
        "数据库 Schema",
        "error",
        `当前 schema v${database.schemaVersion} 高于本插件支持的 v${LATEST_SCHEMA_VERSION}。请升级插件；插件不会打开或降级更新版本的数据库。`,
      ));
    } else if (database.schemaVersion === null || database.schemaVersion < LATEST_SCHEMA_VERSION) {
      checks.push(check(
        "database-schema",
        "数据库 Schema",
        "warn",
        `当前 schema v${database.schemaVersion ?? 0}，最新为 v${LATEST_SCHEMA_VERSION}。插件不会静默迁移；请先运行 dsh-context-manager migrate --backup <快照文件> --yes，或显式启用 allowAutomaticMigration。`,
      ));
    } else {
      checks.push(check("database-schema", "数据库 Schema", "ok", `schema v${database.schemaVersion}。`));
    }

    if (database.schemaVersion !== null && database.schemaVersion >= LATEST_SCHEMA_VERSION
      && !database.hasProjectPinTable) {
      checks.push(check(
        "database-project-pins",
        "项目绑定表",
        "error",
        "数据库已标记为当前 schema，但缺少 gm_session_project_pins；可能是不完整迁移，请先停止 DSH 并检查快照。",
      ));
    }

    if (!database.hasFts5) {
      checks.push(check("database-fts5", "SQLite FTS5", "warn", "未检测到 gm_nodes_fts；请确认 Node.js 内置 SQLite 带 FTS5。"));
    }

    if (database.extractionJobs.staleLeases > 0) {
      checks.push(check(
        "extraction-leases",
        "抽取租约",
        "warn",
        `发现 ${database.extractionJobs.staleLeases} 个过期运行租约；可安全回收后重新排队。`,
        "reclaim-stale-extraction-leases",
      ));
    }
    if (database.messages.quarantined > 0 || database.extractionJobs.quarantined > 0) {
      checks.push(check(
        "extraction-quarantined",
        "抽取失败队列",
        "warn",
        `隔离消息 ${database.messages.quarantined} 条、隔离作业 ${database.extractionJobs.quarantined} 个。修复根因后用 /memory retry 或 gm_retry_extraction 显式重试；不会自动重试。`,
      ));
    }
    if (database.turnMemories.expired > 0) {
      checks.push(check(
        "expired-memories",
        "过期记忆",
        "info",
        `有 ${database.turnMemories.expired} 条已过期活动记忆；召回会跳过它们，原始问答仍保留。`,
      ));
    }
    if (database.turnMemories.duplicateCandidates > 0) {
      checks.push(check(
        "duplicate-memories",
        "重复记忆候选",
        "info",
        `发现 ${database.turnMemories.duplicateCandidates} 组可能重复的活动记忆（同一作用域与摘要）。仅作提示，不会自动合并或删除；请用 /memory supersede 或 /memory archive 人工处理。`,
      ));
    }
    checks.push(check(
      "database-counts",
      "记忆与作业统计",
      "info",
      `记忆 ${database.turnMemories.total} 条（active ${database.turnMemories.active}）；消息 pending ${database.messages.pending} / succeeded ${database.messages.succeeded} / quarantined ${database.messages.quarantined}；作业 pending ${database.extractionJobs.pending} / running ${database.extractionJobs.running} / quarantined ${database.extractionJobs.quarantined}。`,
    ));
  }

  const summary: Record<CheckStatus, number> = { ok: 0, info: 0, warn: 0, error: 0 };
  for (const item of checks) summary[item.status] += 1;
  return {
    generatedAt: new Date().toISOString(),
    plugin: { name: PLUGIN_NAME, version: PLUGIN_VERSION },
    nodeVersion: process.versions.node,
    profile,
    checks,
    summary,
    facts: { cli, profile: profileInfo, database },
  };
}

export function formatDoctorReport(report: DoctorReport): string {
  const lines: string[] = [];
  lines.push(`DSH Context Manager ${report.plugin.version} 健康检查`);
  lines.push(`Profile：${report.profile}；Node.js ${report.nodeVersion}`);
  lines.push(`结果：${report.summary.ok} 正常，${report.summary.info} 信息，${report.summary.warn} 警告，${report.summary.error} 错误`);
  lines.push("");
  for (const item of report.checks) {
    const label = item.status === "ok" ? "正常"
      : item.status === "info" ? "信息"
        : item.status === "warn" ? "警告" : "错误";
    lines.push(`[${label}] ${item.title}：${item.detail}`);
  }
  if (report.summary.error > 0) {
    lines.push("");
    lines.push("存在错误级问题；兼容性或数据库问题解决前，请先停止加载插件，避免写入。");
  }
  return `${lines.join("\n")}\n`;
}
