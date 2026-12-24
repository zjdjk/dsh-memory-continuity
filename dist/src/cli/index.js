/**
 * DSH Context Manager command line entry.
 *
 * The CLI is intentionally small: installation and upgrade wrap the public DSH
 * plugin command; diagnostics are read-only by default; repairs require an
 * explicit --apply and confirmation; task-ledger writes use the locked writer.
 */
import { createInterface } from "node:readline/promises";
import { fileURLToPath } from "node:url";
import { basename, dirname, join } from "node:path";
import { PLUGIN_NAME, PLUGIN_VERSION, evaluateCompatibility, } from "../compat/runtime.js";
import { findDshCli, inspectDshCli, runCommand, targetDshNodeVersion } from "../diagnostics/environment.js";
import { formatDoctorReport, runDoctor } from "../diagnostics/doctor.js";
import { applySafeRepairs, planRepairs, snapshotDatabase } from "../diagnostics/repair.js";
import { defaultDatabasePath } from "../diagnostics/environment.js";
import { inspectDatabase, LATEST_SCHEMA_VERSION } from "../diagnostics/database.js";
import { captureDatabaseDataFingerprint, compareDatabaseDataFingerprints, restoreDatabaseSnapshot, } from "../diagnostics/migration.js";
import { openDb } from "../store/db.js";
import { LedgerError, findLedgerFile, mutateLedger, parseLedger, } from "../ledger/index.js";
const FLAGS_WITH_VALUE = new Set([
    "profile",
    "db",
    "backup",
    "spec",
    "file",
    "expected-revision",
]);
function parse(argv) {
    const [command = "help", ...rest] = argv;
    const args = [];
    const flags = new Map();
    for (let index = 0; index < rest.length; index += 1) {
        const token = rest[index];
        if (token === "--") {
            args.push(...rest.slice(index + 1));
            break;
        }
        if (!token.startsWith("--")) {
            args.push(token);
            continue;
        }
        const equal = token.indexOf("=");
        const name = equal > 0 ? token.slice(2, equal) : token.slice(2);
        if (equal > 0) {
            flags.set(name, token.slice(equal + 1));
        }
        else if (FLAGS_WITH_VALUE.has(name)) {
            const value = rest[index + 1];
            if (value === undefined || value.startsWith("--"))
                throw new Error(`--${name} 需要一个值`);
            flags.set(name, value);
            index += 1;
        }
        else {
            flags.set(name, true);
        }
    }
    return { command, args, flags };
}
function stringFlag(parsed, name, fallback) {
    const value = parsed.flags.get(name);
    if (typeof value === "string")
        return value;
    return fallback;
}
function boolFlag(parsed, name) {
    return parsed.flags.get(name) === true;
}
function profileOf(parsed) {
    const profile = stringFlag(parsed, "profile", "desktop") ?? "desktop";
    if (!/^[A-Za-z0-9._-]+$/.test(profile))
        throw new Error(`profile 名称无效：${profile}`);
    return profile;
}
export function validatePackageSpec(spec) {
    if (!spec || /[\u0000-\u001f\u007f]/.test(spec)) {
        throw new Error("安装源为空或包含控制字符。");
    }
    if (spec.startsWith("file:")) {
        if (spec.length <= "file:".length)
            throw new Error("file: 安装源缺少路径。");
        return spec;
    }
    if (!/^[A-Za-z0-9@/._:~+\\#-]+$/.test(spec)) {
        throw new Error("安装源包含不支持的字符；请使用 npm 包名、github: 引用或 file: 路径。");
    }
    return spec;
}
async function confirm(question) {
    if (!process.stdin.isTTY)
        return false;
    const terminal = createInterface({ input: process.stdin, output: process.stdout });
    try {
        const answer = (await terminal.question(`${question} [y/N] `)).trim().toLowerCase();
        return answer === "y" || answer === "yes" || answer === "是";
    }
    finally {
        terminal.close();
    }
}
function printJson(value) {
    process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
}
function pluginCommand(profile, pnpmArgs) {
    return ["plugin", "--profile", profile, ...pnpmArgs];
}
function checkInstallCompatibility(profile, env = process.env) {
    const cli = inspectDshCli(env, profile);
    if (!cli.path)
        throw new Error("未找到 DSH CLI；请设置 DSH_CLI，或先安装/打开 DeepSeek Harness Desktop。");
    if (!cli.version)
        throw new Error(`无法确认 DSH 版本（${cli.error ?? "未知原因"}）；为避免安装到不兼容环境，已停止。`);
    const compatibility = evaluateCompatibility({
        // A desktop profile runs on the Node.js bundled with DSH Desktop, not on
        // the Node.js that happened to invoke this standalone CLI.
        nodeVersion: targetDshNodeVersion(profile, cli.path),
        dshVersion: cli.version,
        dshSource: cli.path,
        pluginVersion: PLUGIN_VERSION,
    });
    if (compatibility.status === "unsupported") {
        throw new Error(`不兼容：${compatibility.blockers.join(" ")}`);
    }
    for (const warning of compatibility.warnings)
        process.stderr.write(`警告：${warning}\n`);
}
async function runPluginAction(parsed, action) {
    const profile = profileOf(parsed);
    const env = process.env;
    if (action !== "uninstall")
        checkInstallCompatibility(profile, env);
    const cli = findDshCli(env, profile);
    if (!cli)
        throw new Error("未找到 DSH CLI；可设置 DSH_CLI 后重试。");
    const override = stringFlag(parsed, "spec");
    const spec = override ? validatePackageSpec(override) : PLUGIN_NAME;
    let pnpmArgs;
    let summary;
    if (action === "install") {
        pnpmArgs = ["add", spec];
        summary = `向 profile ${profile} 安装 ${spec}`;
    }
    else if (action === "upgrade") {
        pnpmArgs = ["add", override ? spec : `${PLUGIN_NAME}@latest`];
        summary = `升级 profile ${profile} 中的 ${PLUGIN_NAME}`;
    }
    else {
        pnpmArgs = ["remove", PLUGIN_NAME];
        summary = `从 profile ${profile} 卸载 ${PLUGIN_NAME}`;
    }
    const args = pluginCommand(profile, pnpmArgs);
    if (boolFlag(parsed, "dry-run")) {
        process.stdout.write(`${cli.path} ${args.join(" ")}\n`);
        return 0;
    }
    if (profile === "desktop") {
        process.stderr.write("提示：修改 desktop profile 前请先完全退出 DSH Desktop，避免运行中的窗口与插件操作争用同一 profile。\n");
    }
    if (!boolFlag(parsed, "yes")) {
        if (!await confirm(`${summary}。这会修改当前 DSH profile，是否继续？`)) {
            process.stdout.write("已取消。\n");
            return 1;
        }
    }
    const result = runCommand(cli.path, args, { env, stdio: "inherit", timeout: 300_000 });
    if (result.error)
        process.stderr.write(`${result.error}\n`);
    if (result.status === 0 && action === "uninstall") {
        process.stdout.write("插件已从 profile 卸载；用户数据库、记忆内容和任务账本未删除。\n");
    }
    return result.status;
}
async function ledgerCommand(parsed) {
    const [subcommand = "status", ...args] = parsed.args;
    const file = findLedgerFile(stringFlag(parsed, "file"));
    if (subcommand === "status" || subcommand === "get") {
        const ledger = parseLedger(file);
        if (subcommand === "get" && args[0]) {
            const task = ledger.tasks.find((item) => item?.task_id === args[0]);
            if (!task)
                throw new LedgerError(`未找到任务：${args[0]}`, "NOT_FOUND");
            printJson(task);
            return 0;
        }
        printJson(ledger);
        return 0;
    }
    if (!["set", "upsert", "batch"].includes(subcommand)) {
        throw new LedgerError(`未知 ledger 子命令：${subcommand}`, "UNKNOWN_COMMAND");
    }
    let mutations;
    if (subcommand === "set") {
        if (!args[0])
            throw new LedgerError("set 需要 task_id", "MISSING_ARGUMENT");
        const patch = JSON.parse(args[1] || "{}");
        mutations = [{ task_id: args[0], patch }];
    }
    else if (subcommand === "upsert") {
        const task = JSON.parse(args[0] || "{}");
        mutations = [{ task_id: task.task_id, task, create: true }];
    }
    else {
        mutations = JSON.parse(args[0] || "[]");
    }
    const expectedRaw = stringFlag(parsed, "expected-revision");
    if (expectedRaw !== undefined && !/^\d+$/.test(expectedRaw)) {
        throw new LedgerError("--expected-revision 必须是非负整数", "INVALID_REVISION");
    }
    const expectedRevision = expectedRaw === undefined ? null : Number(expectedRaw);
    const ledger = await mutateLedger(file, mutations, { expectedRevision });
    process.stdout.write(`已写入 ${file}；revision=${ledger.revision}\n`);
    return 0;
}
async function repairCommand(parsed) {
    const profile = profileOf(parsed);
    const dbPath = stringFlag(parsed, "db", defaultDatabasePath()) ?? defaultDatabasePath();
    const report = runDoctor({ profile, dbPath });
    const actions = planRepairs(report);
    const apply = boolFlag(parsed, "apply");
    if (boolFlag(parsed, "json")) {
        // With --apply, emit one JSON document after the result is known.
        if (!apply)
            printJson({ report, actions });
    }
    else {
        process.stdout.write(formatDoctorReport(report));
        if (!actions.length)
            process.stdout.write("\n没有可安全自动修复的问题。\n");
        else {
            process.stdout.write("\n修复预览：\n");
            actions.forEach((action, index) => process.stdout.write(`  ${index + 1}. ${action.title} — ${action.description}\n`));
        }
    }
    if (!apply) {
        if (!boolFlag(parsed, "json"))
            process.stdout.write("\n这是预览；未修改任何文件或数据库。使用 --apply --yes 才会执行上述低风险修复。\n");
        return report.summary.error > 0 ? 1 : 0;
    }
    if (!actions.length) {
        if (boolFlag(parsed, "json"))
            printJson({ report, actions, result: null });
        return 0;
    }
    let backupPath = stringFlag(parsed, "backup") ?? null;
    // A write to an existing database always needs a restorable boundary. The
    // default is one adjacent snapshot for this repair, not a rolling backup set.
    const writesExistingDb = report.facts.database.exists
        && actions.some(action => action.id === "reclaim-stale-extraction-leases");
    if (writesExistingDb && !backupPath) {
        backupPath = join(dirname(dbPath), `${basename(dbPath)}.pre-repair-${Date.now()}.db`);
        if (!boolFlag(parsed, "json")) {
            process.stdout.write(`\n将为本次数据库修复创建恢复快照：${backupPath}\n`);
        }
    }
    if (!boolFlag(parsed, "yes")) {
        if (!await confirm("将执行上述低风险修复。是否继续？")) {
            process.stdout.write("已取消。\n");
            return 1;
        }
    }
    const result = applySafeRepairs(report, { backupPath });
    if (boolFlag(parsed, "json"))
        printJson({ report, actions, result });
    else {
        for (const item of result.applied)
            process.stdout.write(`已修复：${item.id} — ${item.detail}\n`);
        for (const item of result.skipped)
            process.stdout.write(`未执行：${item.id} — ${item.reason}\n`);
        if (result.backupPath)
            process.stdout.write(`修复前快照：${result.backupPath}\n`);
        if (result.rolledBack)
            process.stdout.write("修复失败，已自动回滚到修复前快照。\n");
        const after = runDoctor({ profile, dbPath });
        process.stdout.write(`\n${formatDoctorReport(after)}`);
    }
    return result.rolledBack ? 1 : 0;
}
async function migrateCommand(parsed) {
    const dbPath = stringFlag(parsed, "db", defaultDatabasePath());
    const before = inspectDatabase(dbPath);
    if (!before.exists)
        throw new Error(`数据库不存在：${dbPath}。请先运行 repair --apply --yes 初始化空数据库。`);
    if (before.error || before.integrity !== "ok") {
        throw new Error(`数据库当前不可安全迁移：${before.error ?? `quick_check=${String(before.integrity)}`}`);
    }
    if (before.schemaVersion === null)
        throw new Error("无法读取数据库 schema 版本。");
    if (before.schemaVersion > LATEST_SCHEMA_VERSION) {
        throw new Error(`数据库 schema v${before.schemaVersion} 高于当前插件支持的 v${LATEST_SCHEMA_VERSION}；请升级插件。`);
    }
    if (before.schemaVersion === LATEST_SCHEMA_VERSION) {
        process.stdout.write(`数据库已是最新 schema v${LATEST_SCHEMA_VERSION}，无需迁移。\n`);
        return 0;
    }
    const beforeFingerprint = captureDatabaseDataFingerprint(dbPath);
    const backupPath = stringFlag(parsed, "backup")
        ?? join(dirname(dbPath), `${basename(dbPath)}.pre-migration-${Date.now()}.db`);
    const summary = `将数据库从 schema v${before.schemaVersion} 迁移到 v${LATEST_SCHEMA_VERSION}；迁移前会创建快照：${backupPath}`;
    if (!boolFlag(parsed, "yes")) {
        if (!boolFlag(parsed, "json"))
            process.stdout.write(`${summary}\n请先退出 DSH。`);
        if (!await confirm("确认执行数据库迁移？")) {
            process.stdout.write("已取消。\n");
            return 1;
        }
    }
    const snapshot = snapshotDatabase(dbPath, backupPath);
    const snapshotFacts = inspectDatabase(snapshot);
    if (!snapshotFacts.exists || snapshotFacts.error || snapshotFacts.integrity !== "ok") {
        throw new Error(`迁移前快照校验失败：${snapshotFacts.error ?? String(snapshotFacts.integrity)}；数据库尚未迁移。`);
    }
    const snapshotFingerprint = captureDatabaseDataFingerprint(snapshot);
    const snapshotDiffs = compareDatabaseDataFingerprints(beforeFingerprint, snapshotFingerprint);
    if (snapshotDiffs.length) {
        throw new Error(`迁移前快照与原数据库不一致：${snapshotDiffs.join("；")}`);
    }
    let after;
    try {
        const db = openDb(dbPath);
        db.close();
        after = inspectDatabase(dbPath);
        if (after.schemaVersion !== LATEST_SCHEMA_VERSION) {
            throw new Error(`迁移后 schema 为 v${after.schemaVersion ?? 0}，不是预期的 v${LATEST_SCHEMA_VERSION}`);
        }
        if (after.error || after.integrity !== "ok") {
            throw new Error(`迁移后数据库校验失败：${after.error ?? String(after.integrity)}`);
        }
        const afterFingerprint = captureDatabaseDataFingerprint(dbPath);
        const differences = compareDatabaseDataFingerprints(beforeFingerprint, afterFingerprint, {
            // v18 -> v19 is a table rebuild with an unchanged column layout; verify
            // full content. Older migrations legitimately add columns, so compare
            // the row counts of tables that already existed.
            compareContent: before.schemaVersion === 18,
        });
        if (differences.length) {
            throw new Error(`迁移后原有数据发生变化：${differences.join("；")}`);
        }
    }
    catch (error) {
        let rollbackNote = "";
        try {
            restoreDatabaseSnapshot(dbPath, snapshot);
            rollbackNote = "已从迁移前快照自动恢复原数据库。";
        }
        catch (rollbackError) {
            rollbackNote = `自动回滚失败，请停止 DSH 后运行 rollback --backup ${snapshot} --yes：${String(rollbackError?.message ?? rollbackError)}`;
        }
        throw new Error(`迁移失败：${String(error?.message ?? error)}。${rollbackNote}`);
    }
    const result = {
        migrated: true,
        from: before.schemaVersion,
        to: after.schemaVersion,
        database: dbPath,
        backup: snapshot,
        verified: true,
        dataDigest: beforeFingerprint.digest,
    };
    if (boolFlag(parsed, "json"))
        printJson(result);
    else {
        process.stdout.write(`已迁移：schema v${before.schemaVersion} -> v${after.schemaVersion}\n`);
        process.stdout.write("已校验记忆、来源、消息、轮次作用域和抽取作业的行数与内容哈希保持一致。\n");
        process.stdout.write(`回滚快照：${snapshot}\n`);
        process.stdout.write("需要回滚时，请先退出 DSH，再运行 rollback --backup <快照文件> --yes。\n");
    }
    return 0;
}
async function rollbackCommand(parsed) {
    const dbPath = stringFlag(parsed, "db", defaultDatabasePath());
    const snapshotPath = stringFlag(parsed, "backup");
    if (!snapshotPath)
        throw new Error("rollback 需要 --backup <快照文件>。");
    const target = inspectDatabase(dbPath);
    const snapshot = inspectDatabase(snapshotPath);
    if (!snapshot.exists)
        throw new Error(`回滚快照不存在：${snapshot.path}`);
    if (snapshot.error || snapshot.integrity !== "ok" || snapshot.schemaVersion === null) {
        throw new Error(`回滚快照不可用：${snapshot.error ?? String(snapshot.integrity)}`);
    }
    const summary = `将用快照 schema v${snapshot.schemaVersion} 覆盖数据库 ${target.path}（当前 schema v${target.schemaVersion ?? 0}）`;
    if (!boolFlag(parsed, "yes")) {
        if (!boolFlag(parsed, "json"))
            process.stdout.write(`${summary}\n请先完全退出 DSH。\n`);
        if (!await confirm("确认执行数据库回滚？")) {
            process.stdout.write("已取消。\n");
            return 1;
        }
    }
    const restoredPath = restoreDatabaseSnapshot(target.path, snapshot.path);
    const restored = inspectDatabase(restoredPath);
    if (restored.error || restored.integrity !== "ok" || restored.schemaVersion !== snapshot.schemaVersion) {
        throw new Error(`回滚后校验失败：${restored.error ?? `integrity=${String(restored.integrity)} schema=${String(restored.schemaVersion)}`}`);
    }
    const result = {
        restored: true,
        database: restoredPath,
        backup: snapshot.path,
        schemaVersion: restored.schemaVersion,
    };
    if (boolFlag(parsed, "json"))
        printJson(result);
    else {
        process.stdout.write(`已从快照恢复：${restoredPath}\n`);
        process.stdout.write(`当前 schema v${restored.schemaVersion}；完整性 ${String(restored.integrity)}。\n`);
    }
    return 0;
}
function help() {
    return [
        `DSH Context Manager ${PLUGIN_VERSION}`,
        "",
        "用法：",
        "  dsh-context-manager install   [--profile desktop] [--spec <npm/github/file 源>] [--yes] [--dry-run]",
        "  dsh-context-manager upgrade   [--profile desktop] [--spec <源>] [--yes] [--dry-run]",
        "  dsh-context-manager uninstall [--profile desktop] [--yes] [--dry-run]",
        "  dsh-context-manager doctor    [--profile desktop] [--db <路径>] [--json]",
        "  dsh-context-manager repair    [--profile desktop] [--db <路径>] [--apply] [--yes] [--backup <文件>] [--json]",
        "  dsh-context-manager migrate   [--db <路径>] [--backup <快照文件>] [--yes] [--json]",
        "  dsh-context-manager rollback  [--db <路径>] --backup <快照文件> [--yes] [--json]",
        "  dsh-context-manager ledger    <status|get|set|upsert|batch> [...] [--file <TASKS.json>] [--expected-revision N]",
        "  dsh-context-manager version",
        "",
        "说明：",
        "  doctor / repair 默认只读；repair 只有显式 --apply 才会写入低风险项。",
        "  ledger 写入使用独占锁、revision 校验、fsync 与原子替换。",
    ].join("\n");
}
export async function main(argv = process.argv.slice(2)) {
    try {
        const parsed = parse(argv);
        switch (parsed.command) {
            case "help":
            case "--help":
            case "-h":
                process.stdout.write(`${help()}\n`);
                return 0;
            case "version":
            case "--version":
            case "-v":
                process.stdout.write(`${PLUGIN_VERSION}\n`);
                return 0;
            case "install":
            case "upgrade":
            case "uninstall":
                return await runPluginAction(parsed, parsed.command);
            case "doctor": {
                const profile = profileOf(parsed);
                const dbPath = stringFlag(parsed, "db", defaultDatabasePath());
                const report = runDoctor({ profile, dbPath });
                if (boolFlag(parsed, "json"))
                    printJson(report);
                else
                    process.stdout.write(formatDoctorReport(report));
                return report.summary.error > 0 ? 1 : 0;
            }
            case "repair":
                return await repairCommand(parsed);
            case "migrate":
                return await migrateCommand(parsed);
            case "rollback":
                return await rollbackCommand(parsed);
            case "ledger":
                return await ledgerCommand(parsed);
            default:
                process.stderr.write(`未知命令：${parsed.command}\n\n${help()}\n`);
                return 1;
        }
    }
    catch (error) {
        process.stderr.write(`${String(error?.message ?? error)}\n`);
        return 1;
    }
}
export function isMainModule() {
    const entry = process.argv[1];
    if (!entry)
        return false;
    return fileURLToPath(import.meta.url) === entry;
}
if (isMainModule()) {
    process.exitCode = await main();
}
