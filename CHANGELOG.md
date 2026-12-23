# 变更记录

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
