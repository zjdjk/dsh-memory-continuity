# 来源与署名

DSH Context Manager 是基于 **Graph Memory** 的增强型分支，保留原作者署名。

- 本项目仓库：[zjdjk/dsh-memory-continuity](https://github.com/zjdjk/dsh-memory-continuity)
- 上游项目：[adoresever/graph-memory](https://github.com/adoresever/graph-memory)
- 上游许可证：MIT（完整文本见 [LICENSE](./LICENSE)）
- 本分支采用的基础版本：`v1.6.0-beta.17`，提交 `5841b1987c3967998818764c9d4238add5f3aa7c`
- 上游稳定版核对版本：`v1.6.0`（提交 `82cc972102908666c4ed1a6141a0b2498c78c40f`）。本分支没有把 1.6.0 的新增召回模式完整合并进来；兼容性结论只针对本分支实际代码。
- 上游作者：adoresever（公开邮箱见许可证）

## 本分支的实质性修改

- 按 DSH session 和工作区/项目/任务作用域隔离长期记忆与召回。
- 显式项目选择 `[[project:...]]`、`[[project:none]]` 和会话级项目绑定。
- 任务账本 `TASKS.json` 恢复块，包含已完成步骤、已确认决策、失败经验、下一步和必要文件。
- 记忆纠错、替代、归档、过期与核验；异步抽取作业租约与有界重试/隔离终态。
- 模型可见上下文的滚动压缩和词法/向量混合召回预算。
- DSH / Node 兼容性边界、健康检查、低风险修复预览与锁定的任务账本写入器。
- 中文/英文安装、升级、卸载和诊断 CLI。

## 第三方依赖

| 依赖 | 用途 | 许可证 |
|---|---|---|
| `@sinclair/typebox` | 抽取工具参数 Schema 与校验 | MIT |
| `@deepseek-ai/dsh-session-format-v3-to-v4`（仅开发/测试） | Session V4 兼容性校验 | MIT |
| `typescript`（仅开发/测试） | 类型检查与构建 | Apache-2.0 |
| `vitest`（仅开发/测试） | 自动化测试 | MIT |
| `@types/node`（仅开发/测试） | Node.js 类型声明 | MIT |

本仓库不包含 Graph Memory Pro、OpenClaw 适配层、第三方图片素材或上游的历史截图。未复制任何私人聊天记录、数据库、API Key、账号凭证或任务账本。
