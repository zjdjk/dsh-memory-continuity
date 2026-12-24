# DSH Context Manager

让 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) 在新窗口、重启和长对话压缩之后，仍能准确接续同一个项目：不重新解释背景，不混入其他项目的记忆，不忘记已经确认的决定和失败过的做法。

> 当前公开发布版本为 `v1.0.0-beta.2`，已通过 GitHub Pre-release 分发；npm 尚未发布。本仓库当前分支包含尚未发布的第三阶段兼容性与安全维护改动（建议版本 `v1.0.0-beta.3`）。隔离桌面端真实模型问答、项目隔离、任务恢复、上下文压缩、插件重载、退出重启、v18→v19 迁移和回滚已在 DSH `0.2.1-rc.5`、`0.2.2-rc.5`、`0.2.3-alpha.3`、`0.3.0-rc.5` 上完成；正式个人 profile 尚未切换。

> 安装包名称为 `dsh-memory-continuity`，命令为 `dsh-context-manager`。`dsh-context-manager` 在 npm 上已有同名项目，因此本项目使用不同的 npm 包名。

[English](./README.en.md) · [架构说明](./docs/架构说明.md) · [兼容性矩阵](./docs/兼容性矩阵.md) · [隐私与安全](./docs/隐私与安全.md) · [维护与发布](./docs/维护与发布.md) · [问题反馈](https://github.com/zjdjk/dsh-memory-continuity/issues/new/choose)

## 它解决什么问题

- **换窗口就失忆**：新会话不知道项目目标、已确认决策和做到哪一步，用户只能反复粘贴背景。
- **记忆串项目**：相似关键词把另一个项目的事实带进来，模型认真给出错误答案，返工成本更高。
- **压缩后丢关键信息**：长对话被截断后，失败经验、约束和下一步一起丢失，只能重新试错。
- **多窗口互相覆盖**：多个窗口同时写任务进度，后写入者覆盖先写入者，进度无法信任。
- **记忆只会变多，不会纠错**：过期结论、被替代方案和失败尝试仍被召回，越用越乱。

DSH Context Manager 在 **不修改 DSH 原生会话日志** 的前提下，把历史问答压缩为带作用域的可检索记忆，并把项目绑定、任务账本和窗口会话一起保存。新窗口只要明确项目，就能恢复该项目的决策、进度、失败经验和下一步，而不会混入其他项目内容。

它不替代 DSH 的会话系统，也不接管模型或凭证：DSH 继续拥有原始事件日志，本插件负责“哪些历史应该进入当前上下文，以及怎样不混淆项目”。

## 核心能力

- **多窗口、跨会话记忆隔离**：每条记忆携带 `workspace / project / task` 作用域；召回先过滤作用域，再计算相关性。查询中的测试编号、文件路径或型号等强标识不会被通用指令词稀释；普通查询不会打开 `unclassified` 旧历史。
- **项目绑定与持续恢复**：在消息开头写 `[[project:<完整路径或唯一末级目录名>]]`。绑定按 session 持久化，窗口重载或 DSH 重启后继续生效；`[[project:none]]` 明确清除，清除后不会恢复旧绑定。`project_id` 稳定标识优先于展示名称。
- **DSH_HOME 隔离**：默认数据库、插件配置和 `workspace.json` 工作区注册表都按当前 `DSH_HOME` 解析，临时 profile 不会读到真实 `~/.dsh`。
- **任务账本与完整恢复块**：读取工作区根目录 `TASKS.json`，输出已确认决策、已完成步骤、失败经验、下一步和必要文件。任务状态以账本为唯一权威来源。
- **上下文压缩与重要信息保留**：保留最近若干个已完成问答轮次；更早的模型可见历史折叠为固定大小的归档标记，原始事件和问答仍保存在本地数据库。保留 `startsRequestSeries` 等下游 `agent/pre-step` 决策字段。
- **多代 DSH 会话接口适配**：0.2.1 使用同步 `snapshotEvents()`；0.2.2 兼容批量 `append(inputs)`；0.2.3/0.3.x 优先使用异步 `readEvents()` 和 `readonlyView()`，并保留兼容读取回退。启动与轮次捕获不依赖私有会话字段。
- **记忆纠错与过期**：支持归档、替代、设置有效期、核验和手动重试；过期、被替代和已归档记忆不会进入普通召回。
- **异步抽取与有限重试**：完整问答在后台抽取为简洁摘要；作业带租约、退避和隔离终态。达到重试上限或输出契约失败后停止自动重试，等待显式处理。
- **兼容性检查与自诊断**：检测 Node.js、DSH、插件版本和依赖状态；缺少 `tools.register`、`llm.stream`、`ctx.on` 或 `ctx.effect` 时在打开数据库前安全停止；`doctor` 只读检查 Profile 配置、另一记忆插件冲突、运行依赖缺失、数据库完整性、schema、FTS5、抽取队列、过期记忆和重复记忆候选；`repair` 默认只预览，显式确认后才执行低风险修复，写库前创建恢复快照，失败时自动回滚。
- **任务账本并发写入器**：独占锁、revision 校验、临时文件 fsync 与原子替换，避免多个窗口互相覆盖。

## 环境要求

- Node.js **22.13+**
- DeepSeek Harness **0.1.7 – 0.3.x**（当前真实 Desktop 实测：DSH `0.2.1-rc.5`、`0.2.2-rc.5`、`0.2.3-alpha.3`、`0.3.0-rc.5`，Windows 11 / DSH Desktop；内置 Node 24.21 / 24.22；Node.js 22.24 已跑自动化测试）
- DSH 0.2.2 要求 Node.js >= 24.9；DSH 0.2.3/0.3.x 要求 Node `^24.22.3 || >=26.13.1`。`0.2.2-rc.5`、`0.2.3-alpha.3`、`0.3.0-rc.5` 已完成真实 Desktop 验收；`0.2.3-alpha.4` 和其他 `0.3.0` rc 仍只按接口适配放行并给出警告。
- CLI 管理 `desktop` profile 时使用 DSH Desktop 内置运行时的 Node 版本做兼容判断；管理其他 profile 时使用当前 Node.js。这样不会因调用 CLI 的系统 Node 版本较低而误拦截已自带合格运行时的 Desktop。
- DSH `0.4.0` 及更高版本暂不自动放行，需等待对应版本实测和接口迁移。

完整矩阵与验证边界见 [兼容性矩阵](./docs/兼容性矩阵.md)。**已在隔离环境中完成真实模型问答、跨窗口隔离、上下文压缩、重载与重启验收**，详见矩阵；`0.2.3-alpha.4`、`0.3.0` 其他 rc 和 Linux/macOS 仍未实测。

## 安装

当前公测版从 GitHub Release 或源码构建安装，npm 尚未发布。以下步骤在 Windows PowerShell / Git Bash 中均可执行。

### 从 Release 包安装

1. 从 [GitHub Releases](https://github.com/zjdjk/dsh-memory-continuity/releases) 下载对应版本的 `dsh-memory-continuity-1.0.0-beta.2.tgz`。
2. 安装 CLI：

```bash
npm install -g ./dsh-memory-continuity-1.0.0-beta.2.tgz
```

3. 完全退出 DSH Desktop，再安装插件：

```bash
dsh-context-manager install --profile desktop --spec file:./dsh-memory-continuity-1.0.0-beta.2.tgz --dry-run
dsh-context-manager install --profile desktop --spec file:./dsh-memory-continuity-1.0.0-beta.2.tgz
```

4. 重新打开 DSH Desktop。安装器会检测 DSH 版本和环境，不兼容时停止，不强行安装。

CLI/Web profile 使用 `--profile web`（或实际 profile 名称）。手动安装等价于：

```bash
dsh plugin --profile web add file:./dsh-memory-continuity-1.0.0-beta.2.tgz
```

### 从源码构建

```bash
git clone https://github.com/zjdjk/dsh-memory-continuity.git
cd dsh-memory-continuity
npm ci
npm run build
npm pack
```

随后用生成的 `dsh-memory-continuity-1.0.0-beta.2.tgz` 按上面的 `--spec file:` 方式安装。

> DSH Desktop 的 `desktop` profile 必须使用安装包自带的 DSH CLI 管理；`dsh-context-manager` 会自动优先选择它。稳定版发布 npm 包后，将恢复 `npm install -g dsh-memory-continuity` 的简短安装方式。

## 开始使用

### 1. 绑定当前项目

在消息开头写：

```text
[[project:my-app]] 继续刚才的工作
```

也可以写完整路径。项目末级目录名必须在当前工作区的 `TASKS.json` 中唯一；不明确或存在冲突时不会猜测。

- 项目绑定只属于当前会话，新窗口独立。
- 后续轮次不需要重复标记。
- `[[project:none]]` 清除当前会话绑定。
- `[[task_id:<task_id>]]` 只影响当前轮，不改变项目绑定。

### 2. 任务账本

在工作区根目录维护唯一的 `TASKS.json`。插件只读该文件；写入必须使用 `dsh-context-manager ledger`，不要手工覆盖：

```bash
dsh-context-manager ledger status --file ./TASKS.json
dsh-context-manager ledger set demo-task '{"next_actions":["运行验收测试"]}' --expected-revision 3 --file ./TASKS.json
dsh-context-manager ledger batch '[{"task_id":"demo-task","patch":{"status":"paused"}}]' --expected-revision 4 --file ./TASKS.json
```

任务主要字段：

```json
{
  "task_id": "demo-task",
  "title": "示例任务",
  "status": "active",
  "project_path": "C:/work/my-app",
  "confirmed_decisions": ["已确认的决策"],
  "completed_steps": ["已经完成的步骤"],
  "failed_steps": [{ "method": "旧方法", "condition": "相同条件", "result": "失败原因" }],
  "next_actions": ["下一步"],
  "context_files": ["docs/design.md"]
}
```

`revision` 冲突会拒绝覆盖；重新读取账本并合并后再写。恢复块中的 `context_files` 是相对项目路径的只读文件提示。

### 3. 记忆纠错

插件提供 `/memory` 命令和可选的助手工具（`assistantTools: "all"`）：

```text
/memory status
/memory archive <记忆ID> [原因]
/memory supersede <旧ID> <新ID> [原因]
/memory expire <记忆ID> <ISO时间|毫秒时间戳|none> [原因]
/memory verify <记忆ID> [置信度]
/memory retry
```

归档、替代和过期不会删除原始问答记录。

## 诊断与修复

```bash
dsh-context-manager doctor --profile desktop
dsh-context-manager doctor --json --profile desktop
dsh-context-manager repair --profile desktop
dsh-context-manager repair --profile desktop --apply --yes --backup ./context.before-repair.db
```

- `doctor` 只读：检查 DSH/Node 版本、Profile 清单是否可解析、插件安装与运行依赖、是否同时启用了 `graph-memory`、数据库完整性、schema、FTS5、抽取队列、过期记忆和重复记忆候选。
- `repair` 默认只输出修复预览。只有显式 `--apply` 且确认后才处理低风险项：创建数据目录、初始化空数据库、回收过期抽取租约。写入已有数据库前自动创建一次修复快照；任一步失败时从该快照恢复并返回失败状态。
- 旧 schema 不会被插件静默迁移。确认后再执行：

```bash
dsh-context-manager migrate --backup ./context.before-migration.db --yes
```

迁移前会创建一致性快照；迁移后会校验记忆、来源、消息、轮次作用域和抽取作业的行数与内容哈希。失败时会尝试从快照自动恢复。需要手动回滚时，先退出 DSH，再执行：

```bash
dsh-context-manager rollback --backup ./context.before-migration.db --yes
```

回滚命令会校验快照完整性和 schema，覆盖数据库并清理同目录的 `-wal` / `-shm` 文件。

## 升级与卸载

```bash
dsh-context-manager upgrade --profile desktop
dsh-context-manager uninstall --profile desktop
```

升级前建议先运行 `doctor`；如果遇到不兼容的 DSH 版本，升级会停止。卸载不会删除记忆数据库；需要清除数据时请按 [隐私与安全](./docs/隐私与安全.md) 的说明操作。

## 配置

默认配置由插件包内的 `cordis.patch.yml` 提供，数据库默认位于：

```text
$DSH_HOME/dsh-memory-continuity/context.db
```

常用环境变量：

| 变量 | 说明 |
|---|---|
| `DSH_CONTEXT_MANAGER_DB` | 覆盖数据库路径（CLI 与插件默认路径） |
| `DSH_CONTEXT_MANAGER_DB_BUSY_TIMEOUT_MS` | SQLite 写锁等待毫秒数 |
| `DSH_CONTEXT_MANAGER_LLM_PROVIDER` / `..._LLM_MODEL` | 独立的抽取模型路由；不设置时沿用当前 Agent 路由 |
| `DSH_CONTEXT_MANAGER_MAX_EXTRACTION_ATTEMPTS` | 单轮最大租约重试次数（默认 4） |
| `DSH_CONTEXT_MANAGER_ALLOW_MIGRATION=1` | 显式允许插件自动执行只追加 schema 迁移 |
| `DSH_CONTEXT_MANAGER_EMBEDDING_*` | 可选向量召回配置；密钥只通过环境变量或 DSH 凭证解析 |

默认 `assistantTools: none`，自动召回不需要工具调用。需要模型主动搜索或生命周期管理时，在 profile 的 `cordis.patch.yml` 中覆盖 `assistantTools`。

## 隐私

- 记忆、原始问答和任务摘要保存在本机 SQLite；项目不包含遥测。
- 仓库不包含 API Key、账号凭证、聊天记录、个人数据库或任务账本。
- 抽取时会把完成轮次的用户问题和最终回答发送给当前配置的 DSH 模型路由；启用向量召回时会把记忆文本发送给配置的嵌入服务。
- 详细边界见 [隐私与安全](./docs/隐私与安全.md)。

## 反馈问题

请在 [GitHub Issues](https://github.com/zjdjk/dsh-memory-continuity/issues/new/choose) 选择对应模板：

- **版本兼容性报告**：DSH 版本、Node.js 版本、操作系统、安装方式和日志摘要。
- **缺陷报告**：可复现步骤、预期结果、实际结果。
- **功能建议**：具体场景和希望减少的重复劳动。

提交前请移除 API Key、Cookie、个人路径、聊天记录、数据库和任务账本。安全问题请按 [SECURITY.md](./SECURITY.md) 的私密渠道反馈，不要公开粘贴利用细节或凭据。

## 开发与测试

```bash
npm ci
npm run build
npm run test:compat
npm test
npm run typecheck
npm run verify:package
npm run privacy:check
npm run check
```

`package-lock.json` 已纳入版本控制，CI 使用 `npm ci` 固定依赖以获得可复现构建。CI 在 Node.js 22 与 24 上执行类型检查、构建、测试、打包校验和隐私检查。实现基于 Graph Memory 的 MIT 分支，来源与修改见 [NOTICE.md](./NOTICE.md)。

## 许可证

MIT。上游 Graph Memory 版权与许可声明保留在 [LICENSE](./LICENSE) 与 [NOTICE.md](./NOTICE.md) 中。
