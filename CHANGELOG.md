# 变更记录

## 1.0.0-beta.3 — 长期兼容性与安全维护（2026-12-24）

第三个公开测试版，通过 GitHub Pre-release 分发，npm 尚未发布。本版本完成 DSH 0.2.2–0.3.0 真实 Desktop 兼容性验收、依赖安全治理和诊断修复增强；正式个人 profile 尚未切换。

### 安全治理

- 开发依赖 `vitest` 从 `1.6.1` 升级到 `5.1.2`，`vite` 更新到 `8.4.5`；`tinypool`、`esbuild` 不再进入依赖树。
- npm 告警从 13 项（含 critical/high）降为 0；`npm audit --omit=dev` 为 0。
- 逐项审查 Dependabot PR：PR 5/7/8 的重复 vitest 方案只采用一份，PR 9 的旧测试运行时、PR 3 的失败 TypeScript 7 升级和 PR 4 的 Node 26 类型包不采纳。

### DSH 多版本兼容

- 新增 `src/compat/dsh-session.ts`：统一处理同步 `snapshotEvents()`、异步 `readEvents()`、`readonlyView()` 和旧 `events` 回退。
- DSH 0.2.3/0.3.x 优先使用异步 `readEvents()`；`turn/end` 捕获、完成轮次投影和上下文压缩均支持异步会话读取。
- `agent/pre-step` 继续保留 `startsRequestSeries` 等下游字段；`turn/end` 观察器保持同步返回，不阻塞宿主。
- 新增 DSH API 代际表、Node 与 DSH 版本联合检查；DSH 0.2.2–0.3.x 进入理论兼容范围并保留警告，0.4.0+ 继续安全停止。
- 完成 DSH Desktop `0.2.2-rc.5`、`0.2.3-alpha.3`、`0.3.0-rc.5` 隔离真实验收：插件加载、真实模型问答、项目绑定、任务恢复、A/B 项目隔离、Electron + Chrome 双窗口并发、上下文压缩、插件禁用/重载、完整退出重启。
- `TESTED_DSH_VERSIONS` 增加 `0.2.2-rc.5`、`0.2.3-alpha.3`、`0.3.0-rc.5`；`0.2.3-alpha.4` 和其余 `0.3.0` rc 继续保持理论兼容警告。
- 修复 CLI 对 `desktop` profile 的 Node 判断：改用 DSH Desktop 内置 `resources/runtime/versions.json` 的 Node 版本，而不是调用 CLI 的系统 Node 版本；避免系统 Node 24.15 管理自带 Node 24.22.3 的 Desktop 时被误拦截。
- 兼容性矩阵、README 和维护文档同步更新；新增 `test:compat` 专项测试。

### 诊断与修复

- `doctor` 新增 Profile 清单解析错误、与 `graph-memory` 并存、插件运行依赖缺失、重复记忆候选检查。
- `repair --apply` 写入已有数据库时自动创建一次修复前快照，修复动作失败时自动回滚。
- `repair --apply --json` 输出单一 JSON 文档（包含预览、动作和结果），不再连续输出两个 JSON 对象。
- 迁移、回滚和修复均不自动删除记忆或任务数据。

## 1.0.0-beta.2 — 正式切换前安全加固（2026-12-24）

第二个公开测试版，通过 GitHub Pre-release 分发，npm 尚未发布。本版本包含正式切换前的兼容性、召回、迁移和回滚修复；正式个人 profile 尚未切换。

### 修复

- 默认数据库、`workspace.json` 工作区注册表和 CLI 默认路径统一按 `DSH_HOME` 解析，隔离 profile 不再回落到真实 `~/.dsh`。
- 显式选择器 `[[project:...]]` / `[[task_id:...]]` 从召回查询文本中剔除，避免污染关键词评分。
- 查询含测试编号、文件路径、型号等强标识时，不再被“是什么、只输出、该编号”等通用指令词挤出召回。
- 保留 `agent/pre-step` 下游决策的 `startsRequestSeries` 字段，兼容 DSH 0.2.2+ 的请求序列语义。
- 任务账本中的稳定项目标识优先使用 `project_id`，展示用 `project` 名称不再覆盖稳定 ID。
- `doctor` 将高于当前插件支持的 schema 判为错误；检测 schema v19 但缺少项目绑定表的不完整迁移；检测不可写数据目录。
- `uninstall` 完成时明确提示用户数据库未删除。

### 新增与改进

- 新增 `rollback --backup <快照> --yes`；先把快照校验通过再覆盖数据库并清理 `-wal`/`-shm`。
- `migrate` 在迁移前校验快照与源数据库一致，迁移后校验记忆、来源、消息、轮次作用域和抽取作业的行数与内容哈希；失败时尝试自动回滚。
- 插件启动时探测 `tools.register`、`llm.stream`、`ctx.on`、`ctx.effect`，接口不完整时在打开数据库前安全停止。
- 兼容性矩阵补充 DSH 0.1.7–0.4.0 发布包接口变化、Node 版本要求和未来版本测试方案。
- 增加真实隔离 DSH Desktop 验收覆盖：真实模型问答、项目绑定/切换、跨会话召回、跨项目隔离、插件禁用/重载、完整重启、v18→v19 迁移与回滚。

## 1.0.0-beta.1 — 首个公开测试版（2026-12-23）

首个公开测试版，通过 GitHub Releases 发布，npm 尚未发布。稳定版将在独立环境的真实模型问答与桌面端验收完成后决定。

### 功能

- 在 Graph Memory 1.6.0-beta.17 基础上增加 DSH 作用域记忆、项目绑定和任务连续性。
- 支持 `[[project:<完整路径或唯一末级目录名>]]`、`[[project:none]]`、`[[task_id:...]]`。
- 项目绑定在 `pre-step` 立即持久化；每个会话独立，清除后不自动恢复。
- 任务恢复块输出已确认决策、已完成步骤、失败经验、下一步和必要文件。
- 完成轮次异步抽取、租约、退避、重试上限和隔离终态；手动重试可清除等待时间。
- 记忆归档、替代、有效期、核验；过期/已替代/归档记忆默认不召回。
- 新增任务账本并发写入器：独占锁、revision 校验、fsync、原子替换。
- 新增 `doctor`、`repair`（默认只预览）、`migrate`（先快照再迁移）、`install`、`upgrade`、`uninstall` CLI。
- 新增 DSH/Node 版本兼容性判断；不支持的版本安全停止，不静默打开旧 schema 数据库。
- `credentials`、`tokenMeter` 改为可选服务，headless profile 也能激活插件。
- 项目级召回包含同项目任务记忆，并保留 `task_id` 区分。

### 修复与改进

- 共享节点证据限制在已选轮次记忆的来源内，避免跨项目/跨轮次证据泄漏。
- 抽取作业完成/失败更新校验 `lease_owner`，避免过期 worker 覆盖新 worker。
- 确定性输出契约错误直接隔离，不进行无意义重试。
- 手动重试同时清除消息与作业的等待时间，避免 5 分钟退避阻塞。
- 提供 `verify:package` 与 `privacy:check` 发布闸门。
- `install --spec file:` 支持含空格与中文的本地路径，方便从 Release 包安装。
- `package-lock.json` 纳入版本控制，CI 使用 `npm ci` 复现依赖。
- 增加公开仓库的缺陷、版本兼容性和功能建议 Issue 模板。
- 增加 `SECURITY.md` 私密漏洞报告说明。

### 兼容性

- 实测：DSH `0.2.1-rc.5`、Node.js 24.15/24.21、Windows 11。
- 理论兼容：DSH 0.1.7–0.2.x、Node.js 22.13+。
- 明确拒绝：DSH < 0.1.7、DSH 0.3.0 及预发布、Node.js < 22.13。
- 未在隔离 profile 中完成真实模型问答（未复制账号凭证）；详见 `docs/兼容性矩阵.md`。

### 许可证

MIT。保留 Graph Memory 原作者版权与许可声明，详见 `LICENSE` 与 `NOTICE.md`。
