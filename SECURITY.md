# 安全与隐私

## 私密报告漏洞

请通过 GitHub 的私密漏洞报告入口提交，不要在公开 Issue 中粘贴利用细节、API Key、Cookie、个人路径、聊天记录或记忆数据库：

https://github.com/zjdjk/dsh-memory-continuity/security/advisories/new

报告中请尽量包含：

- 受影响的版本（`dsh-context-manager version`）与 DSH / Node.js / 操作系统版本；
- 复现步骤和影响范围；
- 已去除凭证、个人路径和私人内容的日志或最小样例。

## 安全边界

本项目的安全目标包括：

- 未明确选择项目时，不把旧项目或 `unclassified` 记忆带入当前上下文；
- 项目选择存在歧义或冲突时停止猜测；
- 不绕过 DSH 的账号、权限或插件机制；
- 不把 API Key、账号凭证写入仓库、插件配置或记忆数据库；
- 数据库迁移和不可逆修改需要明确确认，并提供快照/回滚路径。

DSH 本体、模型供应商或第三方依赖自身的问题，请同时向对应上游项目报告。

## 隐私检查

仓库使用以下发布闸门：

```bash
npm run privacy:check
npm run verify:package
```

`privacy:check` 扫描工作区源码、锁文件和文档中的密钥形态、私人路径与二进制数据文件；`verify:package` 检查 npm 打包内容不包含测试、数据库、任务账本或环境文件。发布者还应在首次公开推送前检查 Git 提交历史和打包清单。
