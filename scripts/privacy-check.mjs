/**
 * Release privacy gate. It checks the working tree, not the upstream history.
 * Exit code 1 means a human must review or remove the finding before publish.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { extname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(fileURLToPath(new URL("..", import.meta.url)));
const skippedDirectories = new Set(["node_modules", ".git", ".dsh-cache"]);
const skippedFiles = new Set();
const binaryExtensions = new Set([
  ".db", ".sqlite", ".sqlite3", ".db-wal", ".db-shm", ".pptx", ".docx", ".xlsx",
  ".pdf", ".png", ".jpg", ".jpeg", ".webp", ".gif", ".zip", ".tgz", ".exe", ".dll",
  ".so", ".dylib", ".woff", ".woff2", ".ttf", ".otf", ".ico", ".mp4", ".mov", ".wav",
]);
const textExtensions = new Set([
  "", ".ts", ".js", ".mjs", ".cjs", ".json", ".md", ".yml", ".yaml", ".txt",
  ".toml", ".sh", ".ps1", ".map", ".html", ".css",
]);

const secretPatterns = [
  { name: "OpenAI-style key", regex: /sk-[A-Za-z0-9_-]{20,}/g },
  { name: "GitHub token", regex: /gh[pousr]_[A-Za-z0-9]{20,}/g },
  { name: "AWS access key", regex: /AKIA[0-9A-Z]{16}/g },
  { name: "Slack token", regex: /xox[baprs]-[A-Za-z0-9-]{10,}/g },
  { name: "Private key block", regex: /-----BEGIN (?:RSA |EC |OPENSSH |DSA )?PRIVATE KEY-----/g },
];
const privatePatterns = [
  { name: "Windows 用户绝对路径", regex: /[A-Za-z]:[\\/]Users[\\/][^\\/\s]+/gi },
  { name: "Unix 用户绝对路径", regex: /\/Users\/[A-Za-z0-9._-]+\/|\/home\/[A-Za-z0-9._-]+\//g },
];

const findings = [];
const files = [];

function walk(directory) {
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (skippedDirectories.has(entry.name)) continue;
      walk(join(directory, entry.name));
      continue;
    }
    if (!entry.isFile()) continue;
    files.push(join(directory, entry.name));
  }
}

walk(root);
for (const file of files) {
  const rel = relative(root, file).replace(/\\/g, "/");
  if (skippedFiles.has(rel)) continue;
  const extension = extname(file).toLowerCase();
  if (binaryExtensions.has(extension)) {
    findings.push({ file: rel, issue: `不应提交二进制/数据文件（${extension}）` });
    continue;
  }
  if (!textExtensions.has(extension) && !["LICENSE", "NOTICE", "CHANGELOG"].includes(rel.split("/").pop() ?? "")) continue;
  if (statSync(file).size > 5 * 1024 * 1024) {
    findings.push({ file: rel, issue: "文件超过 5MB，需要人工确认是否适合发布" });
    continue;
  }
  const text = readFileSync(file, "utf8");
  for (const pattern of [...secretPatterns, ...privatePatterns]) {
    pattern.regex.lastIndex = 0;
    for (const match of text.matchAll(pattern.regex)) {
      const line = text.slice(0, match.index).split(/\r?\n/).length;
      findings.push({ file: rel, line, issue: `${pattern.name}: ${match[0].slice(0, 24)}${match[0].length > 24 ? "…" : ""}` });
    }
  }
}

if (findings.length) {
  process.stderr.write("隐私/安全检查发现需要处理的内容：\n");
  for (const finding of findings.slice(0, 100)) {
    process.stderr.write(`- ${finding.file}${finding.line ? `:${finding.line}` : ""} — ${finding.issue}\n`);
  }
  if (findings.length > 100) process.stderr.write(`… 其余 ${findings.length - 100} 项省略\n`);
  process.exitCode = 1;
} else {
  process.stdout.write(`隐私/安全检查通过：扫描 ${files.length} 个文件，未发现密钥、私人路径或数据文件。\n`);
}
