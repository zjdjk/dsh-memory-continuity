import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";

const root = new URL("..", import.meta.url);
const manifest = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));

for (const lifecycle of ["preinstall", "install", "postinstall", "prepare"]) {
  if (manifest.scripts?.[lifecycle]) {
    throw new Error(`package must not execute ${lifecycle} on a user's machine`);
  }
}

for (const dependency of Object.keys(manifest.dependencies ?? {})) {
  const dependencyManifest = JSON.parse(
    readFileSync(new URL(`../node_modules/${dependency}/package.json`, import.meta.url), "utf8"),
  );
  for (const lifecycle of ["preinstall", "install", "postinstall"]) {
    if (dependencyManifest.scripts?.[lifecycle]) {
      throw new Error(`runtime dependency ${dependency} executes ${lifecycle} during install`);
    }
  }
}

if (manifest.license !== "MIT") throw new Error("package license must be MIT");
if (!manifest.engines?.node || !manifest.engines?.dsh) {
  throw new Error("package must declare engines.node and engines.dsh");
}

const runtime = await import(new URL("../dist/src/compat/runtime.js", import.meta.url).href);
if (runtime.PLUGIN_VERSION !== manifest.version) {
  throw new Error(`PLUGIN_VERSION ${runtime.PLUGIN_VERSION} does not match package.json ${manifest.version}`);
}

const npmArgs = ["pack", "--dry-run", "--json"];
const output = process.env.npm_execpath
  ? execFileSync(process.execPath, [process.env.npm_execpath, ...npmArgs], { cwd: root, encoding: "utf8" })
  : execFileSync(process.platform === "win32" ? "npm.cmd" : "npm", npmArgs, {
    cwd: root,
    encoding: "utf8",
    shell: process.platform === "win32",
  });
const [report] = JSON.parse(output);
const packedFiles = new Set(report.files.map((entry) => entry.path));

for (const required of [
  "dist/dsh.js",
  "dist/src/store/sqlite.js",
  "dist/src/cli/index.js",
  "dist/src/compat/runtime.js",
  "dist/src/compat/dsh-session.js",
  "bin/dsh-context-manager.mjs",
  "dsh.ts",
  "cordis.patch.yml",
  "README.md",
  "README.en.md",
  "LICENSE",
  "NOTICE.md",
  "SECURITY.md",
  "docs/架构说明.md",
  "docs/兼容性矩阵.md",
  "docs/隐私与安全.md",
  "docs/维护与发布.md",
]) {
  if (!packedFiles.has(required)) throw new Error(`packed artifact is missing ${required}`);
}

const forbidden = [...packedFiles].filter((file) => (
  file === "TASKS.json"
  || file.startsWith("test/")
  || file.startsWith("node_modules/")
  || file.startsWith(".env")
  || /\.(?:db|sqlite|db-wal|db-shm|tgz|log)$/i.test(file)
));
if (forbidden.length) throw new Error(`packed artifact contains forbidden files:\n${forbidden.join("\n")}`);

if (existsSync(new URL("../.git", import.meta.url))) {
  const generatedChanges = execFileSync(
    "git",
    ["status", "--porcelain", "--untracked-files=all", "--", "dist"],
    { cwd: root, encoding: "utf8" },
  ).trim();
  if (generatedChanges) throw new Error(`committed dist is stale:\n${generatedChanges}`);
}

process.stdout.write(`verified ${report.files.length} packed files; no install-time scripts; package version ${manifest.version}\n`);
