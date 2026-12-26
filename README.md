# mcp-project-memory

**Project memory for AI coding agents that can resume work across sessions, models, and parallel agents.**

New chats lose the reasons behind a codebase. `mcp-project-memory` is a local [Model Context Protocol (MCP)](https://modelcontextprotocol.io/) server that keeps each project's handoffs, decisions, facts, plans, tasks, dependencies, readiness notes, and review evidence in one SQLite database. The next session can pick up where the last one stopped, understand why a choice was made, and see what still needs evidence before work is marked done.

It runs locally over standard input and output (stdio). No separate database server, search service, embedding API, cloud account, or telemetry is required.

The assistant records information through MCP tools. The server does not automatically capture chats, scan your repository, or run tests. In strict mode, readiness and review gates check the evidence your client submits; they do not inspect the Git diff or certify correctness.

Strict mode is an optional audit and checklist layer, not a security boundary; see [What strict mode checks / doesn't check](#what-strict-mode-checks--doesnt-check) and [Limits and what it does not do](#limits-and-what-it-does-not-do).

[Demo](#demo) | [Glama](#glama-listing) | [Quick start](#quick-start) | [Initialize a project](#initialize-a-project) | [First session](#first-session) | [Make the assistant use it](#make-the-assistant-use-it) | [Everyday use](#everyday-use) | [How it compares](#how-it-compares) | [Web viewer](#web-viewer) | [Configuration](#configuration) | [Backups](#backups) | [Memory growth and retention](#memory-growth-and-retention) | [Troubleshooting](#troubleshooting) | [Contributing](#contributing-and-feedback) | [License](#license) | [Support](#support)

## Demo

Watch the 86-second synthetic walkthrough: [demo.mp4](docs/assets/demo.mp4) with [captions](docs/assets/demo.vtt). It shows a fresh MCP process recovering a handoff and decision, strict mode refusing completion without check evidence, and completion only after a recorded check and verified review. The walkthrough is rendered from the real stdio demo outputs and real viewer screenshots; no GUI MCP client or real project data is shown.

<details>
<summary>Viewer screenshots from the synthetic demo (click to open full size)</summary>

[![Project Memory Viewer overview showing one completed task, a next-up handoff, fact F1, and decision D1 for a synthetic project](docs/assets/dashboard-overview.png)](docs/assets/dashboard-overview.png)

_Overview of a synthetic project: the current handoff, completed work, recent decision, fact health, and session log are visible in one place._

[![Project Memory Viewer task detail for synthetic task T1 marked DONE, showing the readiness command node --version and review summary CR1 verified with can complete yes](docs/assets/task-review-evidence.png)](docs/assets/task-review-evidence.png)

_Task detail: readiness and review summary for the synthetic task; the recorded check and completion gate are shown in the demo video._

</details>

## Glama listing

[![Project Memory MCP server – quality and maintenance score on Glama](https://glama.ai/mcp/servers/artbelikov/mcp-project-memory/badges/card.svg)](https://glama.ai/mcp/servers/artbelikov/mcp-project-memory)

This server is listed on [Glama](https://glama.ai/mcp/servers/artbelikov/mcp-project-memory), where you can browse its tools and check its quality score, or test it online with the [Glama MCP Inspector](https://glama.ai/mcp/inspector) before installing it.

## Quick start

Choose the prebuilt Docker image, a local Docker build, a Node.js install from npm, or a Node.js install from source. Your MCP client will start the server when it connects, so you do not need to keep a terminal open.

> **Use a separate volume or data directory for each project.** The examples use `my-app`. Replace it with a stable name for your project. Two clients pointing at the same storage will share tasks, decisions, and handoffs.

In 0.4.0, the server defaults to the `core` profile: 20 memory-first tools with read-only `task_next`/`task_get` views. The older 0.3.0 image and package default to `all` unless `HARNESS_PROFILE` is set. Set `HARNESS_PROFILE` to `development` or `strict` for task/review/session lifecycle, or `all`/`admin` for the full 67-tool surface and maintenance tools (export, import, merge, `fact_unlink`); `project_doctor` is available in `strict`, `all`, and `admin`. See [Choose a profile](#choose-a-profile).

### Prebuilt Docker image

> **Release 0.4.0 (2026-12-26):** Published at `ghcr.io/artbelikov/mcp-project-memory:0.4.0` (`linux/amd64`), digest `sha256:223bcb9e24a6f2aad14722af2cd92e3fc97d85d0912907885efb6bb677e7e9b6`. The configuration below pins that digest; the tag is mutable, while the digest is the reproducible reference. It was verified by anonymous pull and a fresh-container MCP persistence/isolation smoke. See the [v0.4.0 release notes](https://github.com/artbelikov/mcp-project-memory/releases/tag/v0.4.0). Also published on the official MCP Registry as `io.github.artbelikov/mcp-project-memory` version 0.4.0. The npm package `mcp-project-memory@0.4.0` is awaiting npm staged-release review as of 2026-12-26. The previous 0.3.0 image remains available at `ghcr.io/artbelikov/mcp-project-memory:0.3.0` (linux/amd64, digest `sha256:0d72d8038983ed13a3f6ff63434fd6266795631f57d02ffcfb6587cabbb222dd`).

```json
{
  "mcpServers": {
    "project-memory": {
      "command": "docker",
      "args": [
        "run",
        "-i",
        "--rm",
        "-v",
        "mcp-project-memory-my-app:/data",
        "ghcr.io/artbelikov/mcp-project-memory:0.4.0@sha256:223bcb9e24a6f2aad14722af2cd92e3fc97d85d0912907885efb6bb677e7e9b6"
      ]
    }
  }
}
```

This uses the `mcpServers` configuration format. If you already have other servers, keep them alongside this entry.

### Build locally with Docker

With Docker running, build the versioned image from the repository root:

```sh
docker build -t mcp-project-memory:0.4.0 .
```

```json
{
  "mcpServers": {
    "project-memory": {
      "command": "docker",
      "args": [
        "run",
        "-i",
        "--rm",
        "-v",
        "mcp-project-memory-my-app:/data",
        "mcp-project-memory:0.4.0"
      ]
    }
  }
}
```

Docker creates the named volume on first use. `--rm` removes the container when the client disconnects, but the database stays in the volume. The image runs as the non-root `node` user (uid/gid `1000`). On Linux, a host bind mount must be writable by uid/gid `1000`; a named volume is the simplest option. To store data in a host directory instead, replace the volume mapping with an absolute path such as `C:/project-memory/my-app:/data`.

### Node.js from npm

Use Node.js **22.13 or later**. The npm package is `mcp-project-memory`. Version 0.4.0 is submitted and awaiting npm staged-release review as of 2026-12-26 (the registry currently lists only the `0.0.0-stage` holding version). Once 0.4.0 is live, pin the version so client restarts are reproducible:

```json
{
  "mcpServers": {
    "project-memory": {
      "command": "npx",
      "args": ["-y", "mcp-project-memory@0.4.0"],
      "env": {
        "DATA_DIR": "C:/project-memory/my-app"
      }
    }
  }
}
```

Set `DATA_DIR` to an absolute path so the database is not tied to the client's working directory. Add other settings (such as `HARNESS_PROFILE`) to `env` as needed. Once npm 0.4.0 is live, `npx -y mcp-project-memory@0.4.0 init` installs this server config for you (using an unpinned `mcp-project-memory` entry unless you edit it), together with the skill, rules, and managed `AGENTS.md`. Until then use the Docker image or the source checkout below.

### Node.js from source

Use Node.js **22.13 or later** and pnpm (the repository pins the version in [package.json](package.json)).

```sh
pnpm install --frozen-lockfile
pnpm build
```

Point your client at the built server and a writable data directory. Replace both example paths with absolute paths on your machine. On Windows, paths like `C:/projects/mcp-project-memory/dist/index.js` work in JSON.

```json
{
  "mcpServers": {
    "project-memory": {
      "command": "node",
      "args": ["/absolute/path/to/mcp-project-memory/dist/index.js"],
      "env": {
        "DATA_DIR": "/absolute/path/to/project-memory/my-app"
      }
    }
  }
}
```

The web viewer is separate from these server configs; see [Web viewer](#web-viewer).

## Initialize a project

`mcp-project-memory init` sets up a project in one command: the project MCP server config, the bundled `work-planning` skill, the bundled rules, and a managed protocol block in `AGENTS.md`. From this source checkout, build once and run the CLI against your project (defaults to the current working directory):

```sh
pnpm install --frozen-lockfile
pnpm build
node dist/cli.js init --project /path/to/your/project
```

The `init` command ships in 0.4.0. Once npm 0.4.0 is live (currently awaiting staged-release review), the same command is:

```sh
npx -y mcp-project-memory@0.4.0 init --project /path/to/your/project
```

What it writes by default:

| Target              | Default location                 | Notes                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| ------------------- | -------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| MCP config          | `<project>/.mcp.json`            | Claude Code-style `mcpServers` entry named `project-memory` with `command: "npx"` and `args: ["-y", "mcp-project-memory"]`. Existing servers, root keys, unknown entry fields, and `env` keys (such as `DATA_DIR` or extra gates) are preserved. The managed `command`/`args` conflict unless `--force` resets only those two fields; a `--profile` update sets only `env.HARNESS_PROFILE` and never removes an existing profile when omitted. No local absolute paths or secrets are written. Use `--client cursor` for `<project>/.cursor/mcp.json` or `--client generic` for another `.mcp.json` client. |
| Work-planning skill | `~/.agents/skills/work-planning` | Recursive copy of the bundled [skill](skill/work-planning/SKILL.md) and its references. Extra files inside this owned `work-planning` directory are reported as stale by `--check`/`--dry-run` and removed automatically by a normal init (like `pnpm skill:install`). `--skills-dir <dir>` overrides the target; `AGENTS_SKILLS_DIR` is honored when `--skills-dir` is absent.                                                                                                                                                                                                                             |
| Rules               | `<project>/.agents/rules/*.md`   | All bundled [rules](rules) markdown files. Use `--rules-dir <dir>` to change the project-local target. Extra/unrelated files in the rules directory are never deleted.                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| AGENTS.md           | `<project>/AGENTS.md`            | One managed block between `<!-- BEGIN:project-memory -->` and `<!-- END:project-memory -->`. Existing content outside the block is preserved byte-for-byte, and CRLF line endings are preserved. The block shows the actual configured rules and skill paths. Use `--agents-md <path>` for another file.                                                                                                                                                                                                                                                                                                    |

The generated `.mcp.json` entry uses the unpinned `mcp-project-memory` package and omits `DATA_DIR`. For reproducible production setup, edit the generated entry to pin `mcp-project-memory@0.4.0` and add an absolute `DATA_DIR` (see [Node.js from npm](#nodejs-from-npm)).

| Flag                                                        | Purpose                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| ----------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `--project <dir>`                                           | Project root (default: current working directory). No empty project directory is created if every target is skipped.                                                                                                                                                                                                                                                                                                                                                                                 |
| `--config <path>`                                           | Custom MCP config path. Relative paths must stay inside the project; absolute paths are used as given.                                                                                                                                                                                                                                                                                                                                                                                               |
| `--client claude\|cursor\|generic`                          | Config location shortcut: `claude` (default) and `generic` use `.mcp.json`; `cursor` uses `.cursor/mcp.json`. `--config` overrides this.                                                                                                                                                                                                                                                                                                                                                             |
| `--profile <name>`                                          | Set only `env.HARNESS_PROFILE` on the `project-memory` entry to `core`, `memory`, `development`, `strict`, `admin`, or `all`, preserving other env keys and fields. Omitted by default, which leaves any existing profile untouched and otherwise uses the server default (`core` in 0.4.0). Empty, whitespace-only, and unknown profile names fail.                                                                                                                                                 |
| `--skills-dir <dir>`                                        | Skill destination (default: `$AGENTS_SKILLS_DIR` or `~/.agents/skills`).                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `--rules-dir <dir>`                                         | Project rules destination (default: `.agents/rules`).                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `--agents-md <path>`                                        | AGENTS.md path (default: `AGENTS.md`).                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `--dry-run`                                                 | Print planned actions without writing anything; exit nonzero when conflicts or planned stale removals exist.                                                                                                                                                                                                                                                                                                                                                                                         |
| `--check`                                                   | Report current state without writing; exit nonzero when any target is out of sync, stale, or in conflict.                                                                                                                                                                                                                                                                                                                                                                                            |
| `--force`                                                   | Explicitly overwrite conflicting managed skill/rule files, reset conflicting config `command`/`args` while preserving other keys, replace malformed config JSON (writing a `.bak` backup), and replace final non-regular/symlinked targets (including a directory at a file target path). Path-escape and symlink/junction-ancestor errors are hard failures that `--force` cannot bypass. Identical files are still skipped and user files outside the managed AGENTS.md block are never rewritten. |
| `--no-config`, `--no-skill`, `--no-rules`, `--no-agents-md` | Skip the corresponding target.                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `--help`, `-h`                                              | Show CLI usage; `mcp-project-memory init --help` lists init flags.                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `--version`, `-v`                                           | Print the package version (also supported as `mcp-project-memory init --version`).                                                                                                                                                                                                                                                                                                                                                                                                                   |

Re-running `init` is idempotent: identical files and an identical AGENTS.md block are skipped, existing skill/rule files with different content are conflicts (left untouched unless `--force`), and the MCP config entry is merged in place. All targets are preflighted (path checks, JSON/BOM parsing, AGENTS markers, conflicts) before anything is written; if any conflict remains, no files are written and the exit code is nonzero. Writes are atomic via a same-directory temporary file and rename, with backups/staged rollback for multi-file updates. Managed project-local paths are checked lexically and through resolved existing ancestors: relative `--config`, `--rules-dir`, and `--agents-md` values cannot escape via `..` (Windows and POSIX separators handled), and symlink or junction ancestors that would redirect managed targets are rejected as hard errors even with `--force`. Explicit absolute override paths are allowed as given. The command uses no network access and embeds no secrets.

To undo: delete the `<!-- BEGIN:project-memory -->` ... `<!-- END:project-memory -->` block from `AGENTS.md`, remove the files you want to drop from `.agents/rules/` or `~/.agents/skills/work-planning/`, and remove the `project-memory` entry from your MCP config (or delete the file if it contains only that entry). Running with `--force` refreshes conflicting bundled files; malformed AGENTS.md markers require manual repair.

The manual `pnpm skill:install` / `pnpm skill:check` commands remain available as skill-only installers (see [Optional tools](#optional-tools)); `init` is the full project setup that also copies rules and writes the MCP config and managed `AGENTS.md` block.

## First session

Reload your MCP client and check that `project-memory` is connected. Try these requests in order:

1. **Check the connection.** Ask: "Use `session_resume` to show the project ID, current handoff, and next task." An empty handoff and no tasks are normal on first use.
2. **Leave a note.** Ask: "Use `handoff_append` to add 'Check the checkout flow on mobile' to `next-up`." Substitute a real next step if you prefer.
3. **Verify persistence.** Restart the client, open a new chat, and ask: "Use `session_resume` to tell me where we left off." You should see the same project ID and your note.

If your client supports MCP prompts, the default `core` profile advertises only `plan-review`; `session-start` guides the assistant through resuming work, and the other lifecycle prompts require `development`, `strict`, `all`, or `admin`. To see the readiness and review gates in action, follow the strict workflow in the [demo](#demo) or start with a `development`/`strict` profile.

## Make the assistant use it

Models may skip memory tools unless your client or instructions tell them to use them. The server has no automatic capture: it does not read chats, scan repositories, or run commands on its own.

1. **MCP server instructions.** The `initialize` result includes a short `instructions` string covering `session_resume`, recording decisions, facts, and handoffs, following the active profile and gates, and the limits of client-submitted evidence. Many clients surface these instructions to the model; check your client's documentation.
2. **System prompt or `AGENTS.md`.** Run `node dist/cli.js init` from a source checkout (or `npx -y mcp-project-memory@0.4.0 init` once npm 0.4.0 is live) to install the managed `AGENTS.md` block, MCP config, skill, and rules automatically; see [Initialize a project](#initialize-a-project). Or add a copy-paste block to your client's system prompt or project `AGENTS.md`:

   ```text
   Use the project-memory MCP server as durable project memory. Call session_resume at the start of a session where appropriate. Record decisions, facts, and handoffs explicitly as work happens with the tools available in the active profile. Use the search, plan, task, and other tools exposed by the active profile; follow its gate settings. At the end of the work, log the outcome and leave a handoff or close the session when those tools are available. The server does not capture chats or run commands. Strict-mode evidence is client-submitted and checked for presence and consistency, not independently verified.
   ```

3. **MCP prompts.** If your client supports MCP prompts, the default `core` profile advertises only `plan-review`. `session-start` and the other lifecycle prompts require `development`, `strict`, `all`, or `admin`; see [Prompts and resources](#prompts-and-resources).
4. **Work-planning skill.** The `init` command ships in 0.4.0 (`node dist/cli.js init` from a source checkout, or `npx -y mcp-project-memory@0.4.0 init` once npm 0.4.0 is live) and installs the bundled skill together with project rules, MCP config, and the managed `AGENTS.md` block. You can also install just the skill with `pnpm skill:install` (see [Optional tools](#optional-tools)), or point your agent at [skill/work-planning/SKILL.md](skill/work-planning/SKILL.md), to load the fuller planning, readiness, and review procedures.

The default `core` profile is memory-first: it exposes `session_resume`, handoffs, decisions, facts, plan sections, `search`, `overview`, read-only task views, and session-log tools, with no task or session lifecycle mutations. Task creation, readiness, review, and session close tools such as `task_create`, `readiness_set`, `review_start`, and `session_close` require `development`, `strict`, `all`, or `admin`; see [Choose a profile](#choose-a-profile). Strict gates validate the evidence your client submits for presence and consistency and do not inspect the Git diff or certify correctness; see [What strict mode checks / doesn't check](#what-strict-mode-checks--doesnt-check).

## Everyday use

You can ask in plain language. The tool names below help when you want to specify exactly what to read or record.

| Ask your assistant                                                | Tools                                                                             |
| ----------------------------------------------------------------- | --------------------------------------------------------------------------------- |
| What can I work on now, and what's blocked?                       | `task_next`, `task_get`                                                           |
| What should I know before changing task T3?                       | `context_for_task` (not in `core`; `memory`/`development`/`strict`/`all`/`admin`) |
| Why did we choose SQLite?                                         | `search`, `decision_list`, `decision_get`                                         |
| Remember that the staging API times out after 15 seconds.         | `fact_add`                                                                        |
| Find what we know about staging and flag conflicting information. | `fact_search`, `fact_get`                                                         |
| Update just the deployment section of the plan.                   | `plan_get`, `plan_put`                                                            |
| Record what passed and leave the remaining checks for tomorrow.   | `handoff_set` (or `session_close` in `development`/`strict`/`all`/`admin`)        |

### Example: resume a feature in a fresh chat

1. Ask the assistant to call `session_resume` and confirm the project ID.
2. Ask it to record a decision with `decision_append`: "Use SQLite FTS5 for search; do not add embeddings yet." It gets a reference such as `D1`.
3. Start a new chat and ask: "Resume this project, read the current handoff, and explain the search decision before changing `src/search.ts`." The fresh session can call `session_resume` and `decision_get` for `D1` instead of reconstructing the conversation.
4. For a task that needs enforced evidence, try `HARNESS_PROFILE=strict`: moving a task to `done` is refused until the review is closed with check evidence and the reviewed commit. See [How gates work](#how-gates-work).

### What to record

- **Facts** describe observations. Use `fact_confirm` when you verify one again, `fact_qualify` to add a caveat, or `fact_dispute` and `fact_resolve` when evidence conflicts. `fact_health` flags facts that haven't been confirmed for 90 days. Those lifecycle tools are available in `memory`, `development`, `strict`, `all`, and `admin`, not `core` (which has `fact_add`, `fact_get`, and `fact_search`).
- **Decisions** explain a choice and its trade-offs. If a choice changes, use `decision_append` with `supersedes` rather than rewriting the original.
- **Plans** describe the intended work. Edit one section at a time. Use `plan_export` for a Markdown view of the whole plan; `plan_export` is available in `memory`, `development`, `strict`, `all`, and `admin`, while `core` exposes `plan_list`, `plan_get`, and `plan_put`.
- **Handoffs** tell the next session where to start. Use `handoff_append` to add a note or `handoff_set` to replace a section. For concurrent edits, pass the `expectedRevision` from `handoff_get`.

Facts and decisions have permanent references such as `F12` and `D5`. Look up the exact reference to see the original, even after it's superseded. Search uses SQLite full-text matching, not semantic similarity. Link related names with `alias-of` if your team uses several terms for the same thing.

### Working on a task

With the `development` or `strict` profile, your assistant can track work from planning through review:

1. **Resume.** Call `session_resume` once. Pass a `sessionId` to return to a specific session. Use `session_start` for new work or `session_checkpoint` to continue an interrupted session.
2. **Choose work.** Use `task_next` to find unblocked tasks and `context_for_task` to collect relevant decisions, facts, dependencies, and past findings. Create missing tasks with `task_create` and set dependencies with `task_set_deps`.
3. **Define success.** Before moving to `in-progress`, use `readiness_set` to state the goal, what is out of scope, and the commands that will verify it. Select acceptance criteria from `criteria_get` or, for tasks without structured criteria, quote the acceptance text from the task spec.
4. **Record progress.** Checkpoint meaningful changes, record new facts and decisions, and run the promised checks. If you change the spec or criteria, check `readiness_get` for stale evidence.
5. **Review.** Start a review with `review_start`. Record checks and findings, challenge each candidate, fix confirmed issues, and review the changes again. `review_get` lists missing evidence. Use `review_close` before marking the task `done` with the reviewed `headSha`.
6. **Hand off.** Use `session_close` to record the outcome, evidence references, handoff, and optional task transition together. Reuse the same idempotency key and payload if you need to retry. You can close a session without completing the task.

**Working with multiple agents?** `task_claim` reserves a dependency-ready `todo` task for 15 minutes by default. Keep the returned token for protected writes, renew it with `task_renew`, and release it with `task_release`. `session_resume` never claims work. `task_delete` archives a task rather than erasing its history or freeing its ID.

For detailed procedures, see [planning](skill/work-planning/references/planning.md), [readiness](skill/work-planning/references/readiness.md), [review](skill/work-planning/references/review.md), and [knowledge management](skill/work-planning/references/knowledge.md).

## How it compares

This is a category comparison as of 2026-12-24, not a head-to-head benchmark. Choose the simplest tool that matches how you want to work.

| Approach                                                                                 | Strength                                                                                                                                                                                                                                                  | Trade-off to plan for                                                                                                                                                     |
| ---------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Plain Markdown notes                                                                     | Transparent, diffable, portable, and requires no service.                                                                                                                                                                                                 | You supply the structure, dependency queries, handoff/claim state, and any review rules; Markdown export is a view, not an enforcement layer.                             |
| Built-in assistant memory (for example, Claude Code)                                     | Low-friction repo guidance and auto memory for preferences and corrections. The [Claude Code memory docs](https://code.claude.com/docs/en/memory) describe this as context, loaded up to the first 200 lines or 25 KB of `MEMORY.md` with auto memory on. | Tied to that assistant's setup; not a shared cross-assistant review ledger.                                                                                               |
| Dependency-aware task graph (for example, [Beads](https://github.com/gastownhall/beads)) | Ready work, dependencies, claims, hash IDs, Dolt-backed sync, and compaction for coding agents.                                                                                                                                                           | Installed CLI/agent setup and its own data model; this project also keeps project knowledge and review evidence beside tasks.                                             |
| `mcp-project-memory`                                                                     | One local SQLite store for facts, decisions, plans, handoffs, sessions, tasks/dependencies/claims, readiness, and review evidence; optional local viewer.                                                                                                 | Explicit MCP recording, no automatic chat capture; validates submitted evidence only; viewer reads snapshots and writes only on explicit Heal; Docker exposes stdio only. |

### Limits and what it does not do

- The assistant must call the MCP tools. There is no automatic chat capture, repository scan, or test runner, and no mandatory telemetry.
- In strict mode, gates validate the evidence your client submits; see [What strict mode checks / doesn't check](#what-strict-mode-checks--doesnt-check). They are not a substitute for your own tests, security review, and judgment, and strict mode is not a security boundary against untrusted agents.
- There is no automatic compression, pruning, or LLM summarization of stored history; retention is visibility-based, as described in [Memory growth and retention](#memory-growth-and-retention).
- Native SQLite online backup and compaction are not built yet. Back up with `harness_export` JSON snapshots and restore with `harness_import`; see [Backups](#backups).
- There is no untriaged one-line capture inbox yet; `session_log_add` appends a condensed outcome line to the session log, and other knowledge uses the typed tools.
- The one-command `init` CLI ships in 0.4.0 (`node dist/cli.js init` from source; npm package `mcp-project-memory@0.4.0` is awaiting staged-release review as of 2026-12-26) and writes project MCP config, the skill, rules, and the managed `AGENTS.md` block. You can also install the server from source as described in [Node.js from source](#nodejs-from-source) or use the Docker image.
- The web viewer is a separate local Node command. Its reads are read-only snapshots; **Heal issues** is the only mutation path and applies limited safe repairs. The Docker image exposes only the stdio MCP server; the npm tarball includes the viewer code but not the SPA assets, so run the viewer from a source checkout (or set `VIEWER_ASSET_DIR` to a built asset directory).
- The demo was exercised with real SDK stdio processes and the viewer HTTP API. No GUI MCP client or second MCP client has been validated by that demo; verify behavior in your own client.
- This is an actively evolving pre-1.0 project. See [CHANGELOG.md](CHANGELOG.md) for history.

## Web viewer

The web viewer is an optional browser UI for inspecting a project's SQLite database. Reads are read-only; the only mutation is the explicit **Heal issues** action on the Doctor page. It is a separate deliverable from the stdio MCP server: it runs its own local Node server, requires no MCP client, and its browser SPA assets are not included in the Docker image. The image exposes only the stdio MCP server; run the viewer separately from a Node checkout.

### Build and run

```sh
pnpm install --frozen-lockfile
pnpm build
pnpm ui:build
pnpm ui /absolute/path/to/project-memory/my-app/harness.db
```

`pnpm ui` runs `node dist/viewer.js`. The positional `db-or-dir` accepts a SQLite database file or a directory containing `harness.db`; when omitted, the viewer uses `DATA_DIR` (default `./data`). It binds `127.0.0.1`, picks an ephemeral port unless you pass `--port`, prints `http://127.0.0.1:<port>/?t=<token>`, and opens that URL in your default browser. Each launch generates a new token.

| Command or option     | Purpose                                                                                                      |
| --------------------- | ------------------------------------------------------------------------------------------------------------ |
| `pnpm ui <db-or-dir>` | Start the viewer. Equivalent to `node dist/viewer.js <db-or-dir>`.                                           |
| `--port N`            | Listen on loopback port `N` (default `0`, an ephemeral port).                                                |
| `--no-open`           | Print the URL without launching the default browser.                                                         |
| `--help`, `-h`        | Show usage, options, and environment variables.                                                              |
| `pnpm ui:build`       | Build the React SPA into `ui/dist`.                                                                          |
| `pnpm ui:dev`         | Run the Vite dev server for the SPA. `/api` is proxied to `VIEWER_ORIGIN` (default `http://127.0.0.1:4317`). |
| `pnpm ui:test`        | Run the UI workspace Vitest suite.                                                                           |

Set `VIEWER_ASSET_DIR` to serve built SPA assets from a location other than `ui/dist`.

### Security model

- **Loopback only.** The server listens on `127.0.0.1` and rejects non-loopback `Host` headers with `403`. Other machines and browsers on your network cannot reach it.
- **Per-launch token.** The printed URL contains a random `?t=` token. The SPA stores it in memory, removes it from the address bar, and sends it as `X-Viewer-Token` on `/api` requests. Missing or wrong tokens get `401`.
- **Restricted HTTP surface.** Only `GET` and `HEAD` are allowed (`405` otherwise), except `POST /api/doctor/heal`, which powers the Doctor page's **Heal issues** button. Responses carry a strict Content Security Policy and other security headers, and no CORS headers are sent. Path traversal attempts return `404`.
- **Read-only reads, explicit safe repairs.** Every read opens a fresh read-only SQLite snapshot (immutable when no WAL is present, WAL-aware when a non-empty WAL exists) and closes it. The only write is clicking **Heal issues**, which opens the database read-write and applies only safe automatic repairs: clearing expired claim leases, rebuilding the facts FTS index, and advancing a lagging task allocator. Other findings stay in the report with manual recovery guidance. Shutdown closes connections without checkpointing or changing the database or `-wal`/`-shm` sidecars.
- **Live refresh.** Because each request reads a fresh snapshot, changes committed by another connection appear without restarting the viewer. The UI polls about every 3 seconds and also has a **Refresh** button.

### Screens

| Route                           | What it shows                                                                                                                                                                                                                             |
| ------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `/`                             | Overview: project ID and name, viewer-default profile and gates, task counts, ready and blocked lists, review and readiness counts, handoff preview, plan summary, fact health, recent decisions, recent session log, and resume summary. |
| `/tasks`, `/tasks/:id`          | Task list with status filter, archived toggle, and paging. Task detail with spec, dependencies in both directions, criteria, readiness, review summary, claim, attention items, and bounded context.                                      |
| `/handoff`                      | Handoff sections with scope, revision, length limits, and rendered Markdown.                                                                                                                                                              |
| `/plan`                         | Plan sections and section content, plus the full Markdown plan export.                                                                                                                                                                    |
| `/decisions`, `/decisions/:ref` | Decision list with history toggle; detail with `supersedes` and `supersededBy` links.                                                                                                                                                     |
| `/facts`, `/facts/:ref`         | Facts list and search with lifecycle badges; detail with events, confirmations, and graph links.                                                                                                                                          |
| `/sessions`, `/sessions/:id`    | Session list with state and task filters; detail with checkpoints and evidence references.                                                                                                                                                |
| `/session-log`                  | Session log with session and task filters.                                                                                                                                                                                                |
| `/reviews`, `/reviews/:ref`     | Review list with task and phase filters; detail with full evidence (findings, refutations, checks, coverage, criteria).                                                                                                                   |
| `/requirements`                 | Registered requirements.                                                                                                                                                                                                                  |
| `/doctor`                       | Diagnostics with check counts, examples, recovery guidance, and a **Heal issues** button that applies safe automatic repairs and reports remaining manual issues.                                                                         |
| `/search`                       | Global search across tasks, decisions, plan sections, and facts.                                                                                                                                                                          |

Policy, profile, and gate values shown in the viewer are labeled as viewer defaults; they reflect the viewer's own settings, not the environment of a running MCP server. Markdown content is rendered through `SafeMarkdown`, which sanitizes raw HTML and disallows embedded HTML.

### Development and tests

Run the full checks from the repository root:

| Command                                                      | Purpose                                                  |
| ------------------------------------------------------------ | -------------------------------------------------------- |
| `pnpm lint` / `pnpm typecheck` / `pnpm build` / `pnpm test`  | Root workspace lint, typecheck, build, and Vitest suite. |
| `pnpm --filter project-memory-ui lint`                       | UI workspace lint.                                       |
| `pnpm --filter project-memory-ui typecheck`                  | UI workspace typecheck.                                  |
| `pnpm --filter project-memory-ui build` (or `pnpm ui:build`) | Build the SPA.                                           |
| `pnpm --filter project-memory-ui test` (or `pnpm ui:test`)   | UI workspace Vitest suite.                               |

CI runs `pnpm install --frozen-lockfile`, root lint and typecheck, UI lint, typecheck, and tests, `pnpm ui:build`, then root build and tests. The UI build runs before root tests so built viewer assets are available when needed.

### Viewer troubleshooting

| Symptom                                                                                                       | What to check                                                                                                                                                                                                           |
| ------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Startup says the database path does not exist or is not a file.                                               | Pass the SQLite database file or a directory containing `harness.db`, or set `DATA_DIR`.                                                                                                                                |
| Startup says the database is not a project-memory database, is missing tables, or uses an older/newer schema. | Point the viewer at a current `harness.db`. For an older schema, run the current server against it to migrate first. For a newer schema, upgrade the viewer or restore a pre-upgrade backup.                            |
| Startup cannot open the database read-only, or a request returns `409 db-busy`.                               | Ensure the database and directory are readable. If a WAL-mode store is in a read-only directory, copy `harness.db` with its `-wal` and `-shm` files to a writable location and retry. Close competing writers or retry. |
| Startup reports the port is already in use.                                                                   | Omit `--port` for an ephemeral port or choose another port.                                                                                                                                                             |
| Startup reports viewer SPA assets are missing.                                                                | Run `pnpm ui:build`, or set `VIEWER_ASSET_DIR` to an existing built asset directory.                                                                                                                                    |
| The page shows a token or access error.                                                                       | Open the exact `http://127.0.0.1:<port>/?t=<token>` URL printed by the CLI and restart the viewer if the token changed.                                                                                                 |
| Data looks stale.                                                                                             | Click **Refresh** or wait for the poll (about 3 seconds); the viewer reads a fresh snapshot on each request.                                                                                                            |

## Configuration

In 0.4.0, the server uses the `core` profile by default (memory-first tools with read-only task views), warns about missing readiness evidence, and requires verified review evidence for completion. The older 0.3.0 image and package default to `all` unless `HARNESS_PROFILE` is set; see [Migrating from the previous default profile](#migrating-from-the-previous-default-profile).

| Variable                 | Default                             | Purpose                                                                                                               |
| ------------------------ | ----------------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| `DATA_DIR`               | `./data` locally, `/data` in Docker | Directory containing `harness.db`. Use an absolute path locally to avoid depending on the client's working directory. |
| `HARNESS_PROFILE`        | `core`                              | Choose which tools, prompts, and resources the client can use.                                                        |
| `HARNESS_READINESS_GATE` | `warn`                              | Check readiness when moving a task to `in-progress`.                                                                  |
| `HARNESS_REVIEW_GATE`    | `enforce`                           | Check review evidence when moving a task to `done`.                                                                   |

For Node.js, add variables to the server's `env` object. For Docker, insert a pair such as `"-e", "HARNESS_PROFILE=development"` in `args` **before** the final image name. Restart the server and use `overview` to check the effective settings.

### Choose a profile

In 0.4.0, the default **`core`** profile is the memory-first starting point: resume and handoff, decisions, facts, plan sections, search, overview, read-only task next/get, and session get and session-log reads/writes. It has no task lifecycle or session lifecycle mutations. **`memory`** adds the fuller knowledge and planning tools (fact lifecycle, plan export/delete, session and criteria reads) while task and session lifecycle changes stay read-only. **`development`** lets you manage tasks, requirements, readiness, reviews, and sessions with the default gate modes. **`strict`** adds `project_doctor` and enforces both readiness and review gates for teams or tasks that require check evidence. **`all`** or **`admin`** exposes the full 67-tool surface, including diagnostics, export, import, entity merging, and link removal. Set `HARNESS_PROFILE` in the server's `env` object for Node.js, or add `"-e", "HARNESS_PROFILE=strict"` before the final image name in Docker `args`. Use `overview` after restarting the server to confirm the effective profile and gates.

| Profile                | Best for                       | What's available                                                                                                                                                                                                                   |
| ---------------------- | ------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `core` (0.4.0 default) | Memory-first starting point    | 20 curated tools: `session_resume`, handoff read/write, decisions, facts, plan sections, `search`, `overview`, `task_next`, `task_get`, `session_log_add`, `session_get`, and `session_log_list`. No lifecycle or claim mutations. |
| `memory`               | Notes and planning             | Write facts, decisions, plans, handoffs, and log entries; fuller knowledge lifecycle and plan tools. Read tasks and sessions without changing their lifecycle.                                                                     |
| `development`          | Day-to-day coding              | Everything in `memory`, plus task management, requirements, readiness, reviews, and session management.                                                                                                                            |
| `strict`               | Teams that require both checks | `development` plus `project_doctor`, with both gates enforced.                                                                                                                                                                     |
| `all` or `admin`       | Full access and maintenance    | All capabilities, including diagnostics, export, import, entity merging, and link removal.                                                                                                                                         |

Profiles cannot lower configured gates. Unknown profiles stop startup. Tools excluded by a profile cannot be called directly.

**Upgrading existing stores:** `core` intentionally exposes no task/session lifecycle or claim tools. Existing stores with in-progress or claimed tasks, readiness/review obligations, or attention items may reference tools available only in `development`, `strict`, `all`, or `admin`; switch to one of those profiles to resolve them.

#### Migrating from the previous default profile

**Default profile change in 0.4.0 (pre-1.0 breaking change):** 0.4.0 changes the default profile to `core`; 0.3.0 used `all`. The published 0.3.0 image and package still default to `all` unless `HARNESS_PROFILE` is set. To restore the previous 67-tool surface when using 0.4.0, set `HARNESS_PROFILE=all` (or `admin`); `development` (62 tools) and `strict` (63 tools) are partial task/review profiles. If your client relies on `task_create`, session lifecycle, or review tools, choose `all`, `development`, or `strict` as appropriate.

In a Node.js client, add it to the server's `env` object:

```json
"env": {
  "HARNESS_PROFILE": "all"
}
```

For Docker, insert `"-e", "HARNESS_PROFILE=all"` in `args` **before** the final image name. The `0.4.0` image is published at `ghcr.io/artbelikov/mcp-project-memory:0.4.0` (digest `sha256:223bcb9e24a6f2aad14722af2cd92e3fc97d85d0912907885efb6bb677e7e9b6`); use its published tag or pinned digest:

```json
"args": [
  "run",
  "-i",
  "--rm",
  "-v",
  "mcp-project-memory-my-app:/data",
  "-e",
  "HARNESS_PROFILE=all",
  "ghcr.io/artbelikov/mcp-project-memory:0.4.0"
]
```

### How gates work

Each gate accepts `off` (skip), `warn` (allow and flag), or `enforce` (block until satisfied). The `strict` profile forces both to `enforce`.

Review requirements increase with risk. A `trivial` change needs relevant checks and a self-review summary. `low` adds correctness review, `medium` includes tests, `high` requires independent review and security coverage, and `critical` adds data and blast-radius checks plus two independent reviewers. Use `review_get` for the exact requirements of the current round.

The server validates the evidence your client submits; see [What strict mode checks / doesn't check](#what-strict-mode-checks--doesnt-check). Reopening a completed task or changing its spec invalidates the old approval.

### What strict mode checks / doesn't check

Strict mode is an optional audit and checklist layer, not a security boundary. The `strict` profile stays optional and is not weakened: other profiles and the `off`/`warn` gate modes remain available, and `strict` still forces both readiness and review gates to `enforce`.

| Checks (evidence your client submits)                                                                                                                                                      | Does not check                                                                                                                                                       |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Evidence is present and structurally valid: readiness drills, checks with exit codes, coverage rows, criterion verification, and review rounds/phases.                                     | It does not run the promised commands. Checks are recorded claims (command, exit code, output fields) submitted by the client.                                       |
| Evidence is fresh for the current round, task spec, criteria, readiness revision, and reviewed `headSha`/`diffHash`.                                                                       | It does not read the Git diff or repository to confirm that the recorded `headSha`, `diffHash`, changed paths, or coverage match the working tree.                   |
| Completion reports the reviewed `headSha`/`diffHash`; a mismatch or missing head/diff blocks `done`.                                                                                       | It does not recruit reviewers or authenticate their identities; it only checks that the required distinct reviewer identities and `freshContext` flags are recorded. |
| Promised readiness commands, required coverage lenses, verified criteria, and closing checks are present and consistent; missing commands, coverage, or criteria are reported as blockers. | It does not detect an agent that consistently fabricates matching evidence, nor prove that the work is correct.                                                      |

For untrusted agents, pair strict mode with CI or a trusted wrapper that runs the commands and checks the repository outside the agent's control.

### Prompts and resources

Clients that support prompts can use `plan-from-requirements`, `plan-review`, `readiness-brief`, `code-review`, `oracle-review`, `review-refute`, `review-triage`, `review-recap`, `task-completion`, and `drift-report` alongside `session-start`. The default `core` profile advertises only the `plan-review` prompt and the read-only resources `overview`, `tasks`, `task`, `resume`, `session`, `handoff`, `decisions`, `decisions-history`, `fact` (template only, not the `facts` list), `session-log`, and `plan`; `session-start` and the other lifecycle or review prompts and remaining resources require `development`, `strict`, `all`, or `admin`.

For read-only access, start with `harness://resume`, `harness://overview`, `harness://handoff`, or `harness://plan`. Open a specific record with a URI such as `harness://tasks/T3` or `harness://facts/F12`. If a list is truncated, pass its `nextCursor` as `cursor` to the matching list or search tool.

## Backups

Use the `all` or `admin` profile. A full export contains project history, so treat it as private project data.

1. Call `harness_export` and keep the returned JSON outside the project's data directory. It includes the project ID and schema version.
2. On the target, check `overview` and back up any existing data. Pass the export as `data` to `harness_import` with `mode: "preview"` to inspect conflicts without writing.
3. Choose the import mode below. After importing, check the project ID and task list. Restored active claims are invalidated, so agents must obtain fresh claims.

| Mode      | Effect                                                                                                                                                                      |
| --------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `preview` | Report proposed changes and conflicts. Write nothing.                                                                                                                       |
| `merge`   | Add missing records from a compatible history of the same project. Conflicting records stop the entire import.                                                              |
| `replace` | **Erase the target's current data** and restore the export. Replacing a different, non-empty project requires `confirmProjectId` set to the incoming export's `project.id`. |

An empty target adopts the incoming project ID. The dump and target schema versions must match. Imports validate references and rebuild the search index before committing. See the [recovery guide](skill/work-planning/references/recovery.md) for more detail.

## Memory growth and retention

The store runs in SQLite WAL mode and keeps history in the same SQLite database rather than rewriting or purging it. Facts, decisions, session-log lines, fact events, and confirmations are append-only; review findings, refutations, checks, and audit records are retained as history. Plan and handoff sections are current-state documents updated or deleted in place, while tasks and reviews move through lifecycle statuses without purging earlier rounds.

- **Bounded reads.** `session_resume` defaults to a 6,000-byte serialized UTF-8 JSON budget and accepts a `budget` from 512 to 20,000 bytes; it trims previews, arrays, and optional fields, marks `truncated: true`, and falls back to a minimal payload rather than exceeding the budget. List tools return bounded pages with `limit`, `nextCursor`, and `truncated`; `fact_search` pages the same way, and `search` accepts `limit` (max 50 per record group). Responses also enforce byte ceilings (for example `overview` and list pages 6,000 bytes, `task_next` 2,000 bytes, `search` 8,000 bytes).
- **Visibility, not deletion.** Retirement hides records from default reads without removing history. `fact_supersede` and `validTo` retire facts from default search and context; `fact_search` hides superseded and expired facts unless you pass `includeSuperseded`, `includeExpired`, or `includeHistory`. Superseded decisions are hidden from ordinary lists and `search` unless you pass `includeSuperseded: true` to `decision_list`. `task_delete` archives a task instead of deleting it, so it leaves active lists while remaining readable with `task_get`.
- **Size caps.** Handoff section bodies are capped at 4,000 characters (append and set combined), plan section bodies at 50,000 characters (titles 120), task specs at 20,000 characters, and fact bodies at 8,000 characters.
- **Hygiene reports.** `fact_health` reports `orphanFacts`, `duplicatePairs`, `unusedEntities`, and `staleFacts` (not re-confirmed for 90+ days), with sample lists capped at 100 and duplicate scanning over the 100 newest facts (max 50 pairs). `review_health` and `project_doctor` report other hygiene gaps.
- **No automatic compression.** There is **no automatic compression, pruning, or LLM summarization**. Stored records are not summarized by a model or auto-pruned; explicit operations such as `harness_import` `replace`, `plan_delete`, and `entity_merge` can remove or replace data when you call them.
- **Backups and snapshots.** `harness_export` produces one consistent JSON read-snapshot in a read transaction while the store is in WAL mode; `harness_import` with `mode: "preview"` reports proposed changes and conflicts without writing. Native SQLite online backup/compaction (for example the SQLite backup API or `VACUUM`) is not built yet; use `harness_export`/`harness_import` as described in [Backups](#backups).

## Troubleshooting

| Symptom                                           | What to check                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| ------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| The server appears to wait when started manually. | This is expected for stdio. Let your MCP client launch it. There's no browser page or listening port.                                                                                                                                                                                                                                                                                                                                               |
| The client can't start the server.                | Check that the client can run `docker` or `node`. For Docker, check the image name and keep `-i`. For Node.js, run `pnpm build` and check the absolute path to `dist/index.js`.                                                                                                                                                                                                                                                                     |
| A new chat shows no previous work.                | Compare the project ID with the previous session. Check the volume name or `DATA_DIR` before importing anything.                                                                                                                                                                                                                                                                                                                                    |
| A tool is missing.                                | Check `HARNESS_PROFILE`. The default `core` profile exposes 20 memory-first tools and no lifecycle or claim mutations; use `development`, `strict`, `all`, or `admin` for `task_create`, readiness/review, and session lifecycle tools. Export/import, `entity_merge`, and `fact_unlink` require `all` or `admin` (`project_doctor` is also in `strict`); `memory` doesn't expose `task_create`, and `development` doesn't expose `harness_export`. |
| A task won't start or finish.                     | Read `readiness_get` or `review_get` for blockers. Check dependencies, claim ownership, and whether the evidence still matches the task and reviewed changes.                                                                                                                                                                                                                                                                                       |
| You suspect inconsistent records.                 | Run `project_doctor` under `strict`, `all`, or `admin`. It reports issues and recovery steps without modifying data.                                                                                                                                                                                                                                                                                                                                |

## Development

Install dependencies with `pnpm install --frozen-lockfile` before running these commands.

| Command                       | Purpose                                        |
| ----------------------------- | ---------------------------------------------- |
| `pnpm dev`                    | Run the stdio server in watch mode.            |
| `pnpm build` / `pnpm start`   | Compile TypeScript / run the compiled server.  |
| `pnpm lint` / `pnpm lint:fix` | Check formatting and lint rules / apply fixes. |
| `pnpm typecheck`              | Check types without emitting files.            |
| `pnpm test`                   | Build and run the Vitest suite.                |
| `pnpm retrieval:eval`         | Evaluate search and retrieval behavior.        |
| `pnpm release:rehearse`       | Rehearse the release process.                  |

Start with [the entry point](src/index.ts), [MCP handlers](src/mcp), [profile definitions](src/profiles.ts), [the store](src/store.ts), and [SQLite migrations](src/db/migrations.ts). SQLite's FTS5 index handles text search, and recursive queries traverse links between records.

If you intentionally change the MCP interface, update the [contract snapshots](test/contracts) with `pnpm exec vitest run -u test/contracts.test.ts` and inspect the diff. For release history, see the [changelog](CHANGELOG.md).

### Optional tools

- **Work-planning skill:** `pnpm skill:install` installs the [bundled skill](skill/work-planning/SKILL.md) into the shared `~/.agents/skills` directory used by the Skills CLI and agents that read the universal skills location. Pass `--dest <dir>` or set `AGENTS_SKILLS_DIR` to install to an agent-specific skills directory instead. Run `pnpm skill:check` to compare the installed copy with the repository; pass the same `--dest` or environment variable when checking a custom location. For full project setup, `node dist/cli.js init` from a source checkout (or `npx -y mcp-project-memory@0.4.0 init` once npm 0.4.0 is live) also copies the bundled rules into `.agents/rules`, writes the MCP config, and adds the managed `AGENTS.md` block; see [Initialize a project](#initialize-a-project). The personal preferences in [rules](rules) aren't required to run the server.
- **Oracle review:** `pnpm oracle:fetch` retrieves pinned, digest-verified guidance for comparing behavior against an independent model. Use `--offline` to require a cached copy or `--refresh` to download it again. Record the result as review evidence, not a substitute for the required review.

## Public rules entry

The package exposes one typed, side-effect-free entry for reusable rules: `mcp-project-memory/rules` (compiled to `dist/rules.js` with `dist/rules.d.ts` declarations). Importing it loads no SQLite, MCP SDK, filesystem or environment state, and starts no stdio server. The local MCP server uses the same module for fact validation and response budgeting.

Fact validation exports: `validateFactAppendInput`, `checkFactAppendInput`, `validateFactEventInput`, `checkFactEventInput`, `validateFactRef`, `checkFactRef`, `validateFactKind`, `validateFactOrigin`, `assertMaxLength`, `assertString`, `isFactKind`, `isFactOrigin`, `normalizeConflictField`, constants `FACT_KINDS`, `FACT_ORIGINS`, `FACT_EVENT_ACTIONS`, `FACT_REF_PATTERN`, `LOG_DATE_PATTERN`, `MAX_FACT_TITLE_LENGTH`, `MAX_FACT_BODY_LENGTH`, `MAX_FACT_NOTE_LENGTH`, `MAX_FACT_CONFLICT_FIELD_LENGTH`, and types `FactAppendInput`, `ValidatedFactAppend`, `FactEventInput`, `ValidatedFactEvent`, `FactKind`, `FactOrigin`, `FactEventAction`, `FactLinkInput`, `FactRuleError`, `RuleResult`.

Response budgeting exports: `buildBoundedPage`, `buildLatestPage`, `enforceBudget`, `truncateUtf8`, `utf8Bytes`, `jsonByteLength`, `previewText`, `truncate`, `previewTaskFields`, `summarizePreview`, `PROTECTED_STRING_KEYS`, `OVERVIEW_MAX_BYTES`, `TASK_PAGE_MAX_BYTES`, `TASK_NEXT_MAX_BYTES`, `SEARCH_MAX_BYTES`, `LIST_PAGE_MAX_BYTES`, and types `BoundedPage`, `BudgetTrimPlan`, `BudgetArrayPlan`.

Validation contract:

- `validate*` functions throw `HarnessError` with code `invalid` and the same messages the MCP server returns.
- `check*` functions never throw; they return `{ ok: true, value }` or `{ ok: false, error: { code: 'invalid', field, message } }`. `field` names the violated input field (`title`, `body`, `kind`, `origin`, `confidence`, `validFrom`, `validTo`, `subject`, `attribute`, `value`, `environment`, `note`, `targetRef`, `supersedes`, `taskId`, `links`, or `ref`).
- Valid fact fixtures: `kind` in `gotcha|api-fact|insight|note`, non-empty `title` up to 160 characters, non-empty `body` up to 8000 characters, optional `origin` in `user|agent` (default `agent`), `confidence` between 0 and 1 (default 1), ISO `YYYY-MM-DD` `validFrom`/`validTo` with `validFrom <= validTo`, `subject`/`attribute`/`value` either all provided or all absent, `environment` only with that triple, and conflict fields and event `note` up to 200 characters. Invalid fixtures are rejected with the structured error shape above, for example an empty title has field `title`, an over-limit note has field `note`, and a malformed fact reference has field `ref`, `supersedes` or `targetRef`.

The packed tarball produced by `pnpm build` and `pnpm pack` is the distribution artifact. Publishing to npm is a deliberate release step; no test, build script, or CI workflow publishes the package. Version 0.4.0 was released on 2026-12-26 (Docker GHCR digest `sha256:223bcb9e24a6f2aad14722af2cd92e3fc97d85d0912907885efb6bb677e7e9b6`, MCP Registry 0.4.0 active; npm `mcp-project-memory@0.4.0` awaiting staged-release review); published versions are immutable, so use a new version for any further publish.

## Contributing and feedback

Feedback and beta testing are welcome. If you try this on a real project, please [open an issue](https://github.com/artbelikov/mcp-project-memory/issues) with:

- your install route (prebuilt Docker, local Docker, or Node.js from source) and client name/version;
- your OS and Node.js version;
- the smallest synthetic example and exact command or error that shows the problem;
- what worked, what broke, and what you would change.

Do not include tokens, secrets, private repository content, or real project databases in an issue. There is no mandatory telemetry. For code contributions, install with `pnpm install --frozen-lockfile`, make focused changes, add or update tests, and run the checks listed under [Development](#development). Contributions are accepted under the MIT license.

## License

MIT © 2026 Artem Belikov. See [LICENSE](LICENSE).

## Support

Support is completely voluntary. If you find this project useful, you can buy me a coffee to help fund ongoing maintenance and compatibility work with MCP clients, Node.js releases, and SQLite versions.

[![ko-fi](https://ko-fi.com/img/githubbutton_sm.svg)](https://ko-fi.com/Q7T02D1PT9)
