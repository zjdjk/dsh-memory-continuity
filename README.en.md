# DSH Context Manager

Make [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) pick up the same project accurately in a new window, after a restart, or after long-context compaction: no re-explaining the background, no memories leaking in from another project, and no forgotten decisions or failed approaches.

> The current public release is `v1.0.0-beta.2`, distributed as a GitHub Pre-release; npm is not published. This branch contains unreleased stage-three compatibility and maintenance work (proposed version `v1.0.0-beta.3`). Isolated desktop real-model Q/A, project isolation, task recovery, context compaction, plugin reload, quit/restart, v18→v19 migration and rollback have passed on DSH `0.2.1-rc.5`, `0.2.2-rc.5`, `0.2.3-alpha.3` and `0.3.0-rc.5`. The personal production profile has not been switched.

> The npm package name is `dsh-memory-continuity` and the command is `dsh-context-manager`. The npm name `dsh-context-manager` is already used by other projects, so this project uses a distinct package name.

[中文](./README.md) · [Architecture](./docs/架构说明.md) · [Compatibility](./docs/兼容性矩阵.md) · [Privacy](./docs/隐私与安全.md) · [Maintenance](./docs/维护与发布.md) · [Issues](https://github.com/zjdjk/dsh-memory-continuity/issues/new/choose)

## Why

- **A new window forgets the project**: goals, confirmed decisions and progress disappear, so the user pastes the same background again.
- **Memories cross project boundaries**: similar keywords pull in facts from another project, producing confident but wrong answers.
- **Compaction drops critical facts**: failed approaches, constraints and next actions disappear with the truncated history.
- **Concurrent windows overwrite each other**: task progress loses updates when multiple windows write the same ledger.
- **Memory grows without correction**: expired conclusions, superseded plans and failed attempts keep being recalled.

DSH Context Manager keeps DSH's native conversation log intact while adding scoped, searchable memory, explicit project binding and task continuity. Once a project is selected, a new window restores its decisions, completed steps, failed approaches and next actions without mixing in memories from other projects.

It does not replace DSH sessions or take over model credentials: DSH owns the raw event log, and this plugin decides which history belongs in the current context and how to keep projects apart.

## Features

- **Window and session isolation**: every memory carries `workspace / project / task` scope; scope filtering happens before relevance ranking. Strong identifiers such as test IDs, file paths and model numbers are not drowned out by generic instruction words; normal questions do not open legacy `unclassified` history.
- **Explicit project binding**: start a message with `[[project:<full path or unique basename>]]`. The binding is stored per session and survives reload/restart. `[[project:none]]` clears it and the cleared state is durable. A stable `project_id` takes precedence over a display name.
- **DSH_HOME isolation**: the default database, plugin config and `workspace.json` registry all use the active `DSH_HOME`, so an isolated profile never reads the real `~/.dsh`.
- **Task continuity**: reads the workspace-root `TASKS.json` and renders a compact recovery block with confirmed decisions, completed steps, failed approaches, next actions and required files. The ledger is authoritative.
- **Model-surface compaction**: keeps the newest completed Q/A turns and replaces older provider-visible history with a constant-size archive marker. Raw events remain durable. Downstream `agent/pre-step` fields such as `startsRequestSeries` are preserved.
- **Multi-generation Session API adapter**: DSH 0.2.1 uses synchronous `snapshotEvents()`; 0.2.2 supports batch `append(inputs)`; 0.2.3/0.3.x prefer asynchronous `readEvents()` and `readonlyView()` with compatibility fallbacks. Capture and startup never depend on private session fields.
- **Correction and expiry**: archive, supersede, set validity, verify and retry. Expired/superseded/archived records are excluded from normal recall.
- **Durable extraction jobs**: one completed turn produces one compact summary via a background model call, with leases, backoff and a quarantined terminal state. Automatic retries stop at a bounded limit; manual retry remains available.
- **Diagnostics and repair**: `doctor` is read-only and checks Profile manifest parsing, conflicting memory plugins, missing runtime dependencies, database integrity, schema, FTS5, extraction queue, expired memories and duplicate candidates. `repair` previews before writing and executes only low-risk fixes after explicit confirmation; writes to an existing database take one pre-repair snapshot and roll back on failure. Schema migration requires confirmation, creates a snapshot and verifies data fingerprints.
- **Concurrent ledger writer**: exclusive lock, revision check, fsync and atomic rename.

## Requirements

- Node.js **22.13+**
- DeepSeek Harness **0.1.7 – 0.3.x** (real Desktop validated: DSH `0.2.1-rc.5`, `0.2.2-rc.5`, `0.2.3-alpha.3`, `0.3.0-rc.5` on Windows 11 / DSH Desktop; bundled Node 24.21 / 24.22; Node.js 22.24 has run the full automated suite)
- DSH 0.2.2 requires Node.js >= 24.9; DSH 0.2.3/0.3.x require Node `^24.22.3 || >=26.13.1`. `0.2.2-rc.5`, `0.2.3-alpha.3` and `0.3.0-rc.5` have passed real Desktop validation; `0.2.3-alpha.4` and other `0.3.0` rc builds remain adapter-reviewed with a warning.
- For a `desktop` profile the CLI evaluates the Node.js version bundled with DSH Desktop; other profiles use the current Node.js. A lower system Node.js therefore does not falsely block a Desktop installation that already ships a qualified runtime.
- DSH `0.4.0` and newer are blocked until explicitly tested and API migration lands.

See [compatibility matrix](./docs/兼容性矩阵.md) for evidence and limits. **Real-model Q/A, cross-window isolation, compaction, reload and restart acceptance in an isolated environment are complete**; `0.2.3-alpha.4`, other `0.3.0` rc builds and Linux/macOS remain untested.

## Install

The public beta is installed from GitHub Releases or a source build. It is not published to npm yet.

### From the release tarball

1. Download `dsh-memory-continuity-1.0.0-beta.2.tgz` from [GitHub Releases](https://github.com/zjdjk/dsh-memory-continuity/releases).
2. Install the CLI:

```bash
npm install -g ./dsh-memory-continuity-1.0.0-beta.2.tgz
```

3. Fully quit DSH Desktop, then install the plugin:

```bash
dsh-context-manager install --profile desktop --spec file:./dsh-memory-continuity-1.0.0-beta.2.tgz --dry-run
dsh-context-manager install --profile desktop --spec file:./dsh-memory-continuity-1.0.0-beta.2.tgz
```

4. Start DSH Desktop again. The installer checks the DSH version and stops on an incompatible runtime.

For a CLI/Web profile use `--profile web`. Manual equivalent:

```bash
dsh plugin --profile web add file:./dsh-memory-continuity-1.0.0-beta.2.tgz
```

### From source

```bash
git clone https://github.com/zjdjk/dsh-memory-continuity.git
cd dsh-memory-continuity
npm ci
npm run build
npm pack
```

Then install the generated tarball with `--spec file:`. The shorter `npm install -g dsh-memory-continuity` flow returns when the stable npm release is published.

## Use

### Bind a project

```text
[[project:my-app]] continue the previous work
```

A full project path also works. A basename must be unique in the current workspace ledger; ambiguous references are refused. The binding belongs to the current session only. `[[project:none]]` clears it. `[[task_id:<id>]]` affects only the current turn and does not change the project binding.

### Task ledger

Keep one `TASKS.json` at the workspace root. The plugin only reads it. Write through the locked command:

```bash
dsh-context-manager ledger status --file ./TASKS.json
dsh-context-manager ledger set demo-task '{"next_actions":["run acceptance tests"]}' --expected-revision 3 --file ./TASKS.json
```

A stale `revision` is rejected. `failed_steps` and `context_files` are included in the recovery block.

### Memory lifecycle

```text
/memory status
/memory archive <id> [reason]
/memory supersede <old-id> <new-id> [reason]
/memory expire <id> <ISO-time|epoch-ms|none> [reason]
/memory verify <id> [confidence]
/memory retry
```

## Diagnostics and repair

```bash
dsh-context-manager doctor --profile desktop
dsh-context-manager doctor --json --profile desktop
dsh-context-manager repair --profile desktop
dsh-context-manager repair --profile desktop --apply --yes --backup ./context.before-repair.db
```

`doctor` is read-only and checks Profile manifest parsing, conflicting memory plugins, installed runtime dependencies, database integrity, schema, FTS5, extraction jobs, expired memories and duplicate candidates. `repair` prints a plan unless `--apply` is given. Low-risk actions include creating the data directory, initializing an empty database and reclaiming expired extraction leases. A repair that writes an existing database creates one pre-repair snapshot and rolls back from it when an action fails.

An older schema is not migrated silently by the plugin. Confirm and create a snapshot first:

```bash
dsh-context-manager migrate --backup ./context.before-migration.db --yes
dsh-context-manager rollback --backup ./context.before-migration.db --yes
```

Migration creates a consistent snapshot and verifies the rows and content hashes of memories, sources, messages, turn scopes and extraction jobs; a failed migration attempts to restore the snapshot. `rollback` validates the snapshot, replaces the database and removes `-wal`/`-shm` sidecars after DSH is stopped.

## Upgrade and uninstall

```bash
dsh-context-manager upgrade --profile desktop
dsh-context-manager uninstall --profile desktop
```

Uninstalling does not delete the memory database. See [privacy notes](./docs/隐私与安全.md) for data removal.

## Configuration

The default database is `$DSH_HOME/dsh-memory-continuity/context.db`. Frequently used environment variables:

| Variable | Purpose |
|---|---|
| `DSH_CONTEXT_MANAGER_DB` | Override the database path |
| `DSH_CONTEXT_MANAGER_DB_BUSY_TIMEOUT_MS` | SQLite write-lock wait in milliseconds |
| `DSH_CONTEXT_MANAGER_LLM_PROVIDER` / `..._LLM_MODEL` | Dedicated extraction route |
| `DSH_CONTEXT_MANAGER_MAX_EXTRACTION_ATTEMPTS` | Maximum lease retries per turn (default 4) |
| `DSH_CONTEXT_MANAGER_ALLOW_MIGRATION=1` | Explicitly allow additive automatic migration |
| `DSH_CONTEXT_MANAGER_EMBEDDING_*` | Optional embedding provider settings |

## Privacy

- Memory, raw Q/A and task summaries stay in local SQLite. No telemetry.
- The repository contains no API keys, credentials, chat logs, personal databases or task ledgers.
- Extraction sends the completed user question and final answer to the configured DSH model route. Optional embedding sends memory text to the configured embedding provider.
- See [privacy and security](./docs/隐私与安全.md).

## Feedback

Use the [GitHub issue templates](https://github.com/zjdjk/dsh-memory-continuity/issues/new/choose):

- **Compatibility report**: DSH version, Node.js version, OS, install method and log summary.
- **Bug report**: reproduction steps, expected and actual behavior.
- **Feature request**: the workflow you want to simplify.

Remove API keys, cookies, personal paths, chat logs, databases and task ledgers before posting. Report security issues privately as described in [SECURITY.md](./SECURITY.md).

## Development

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

`package-lock.json` is tracked and CI uses `npm ci` for reproducible installs. CI runs typecheck, build, tests, package verification and privacy checks on Node.js 22 and 24. This project is an MIT-licensed enhanced fork of Graph Memory; see [NOTICE.md](./NOTICE.md).

## License

MIT. The upstream Graph Memory copyright and permission notice are retained in [LICENSE](./LICENSE) and [NOTICE.md](./NOTICE.md).
