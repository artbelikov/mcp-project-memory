# mcp-project-memory

Give your AI coding assistant a place to remember **what changed, why it changed, and what to do next**. When you start a new chat, your assistant can pick up the last handoff, find decisions about the code it's about to edit, and see which tasks are ready.

This [Model Context Protocol (MCP)](https://modelcontextprotocol.io/) server runs locally over standard input and output (stdio). It stores each project's memory in a SQLite database. You don't need a separate database server, search service, or embedding API.

The assistant records information through MCP tools. The server doesn't automatically capture chats, scan your repository, or run tests.

[Quick start](#quick-start) | [First session](#first-session) | [Everyday use](#everyday-use) | [Configuration](#configuration) | [Backups](#backups) | [Troubleshooting](#troubleshooting) | [Development](#development)

## Quick start

Choose **Docker** or **Node.js**. Run the build commands from the root of this repository. Your MCP client will start the server when it connects, so you don't need to keep a terminal open.

> **Use a separate volume or data directory for each project.** The examples use `my-app`. Replace it with a stable name for your project. Two clients pointing at the same storage will share tasks, decisions, and handoffs.

### Docker

With Docker running, build the image once:

```sh
docker build -t mcp-project-memory .
```

Add `project-memory` to your client's MCP configuration. This example uses the `mcpServers` format. If you already have other servers, keep them alongside this entry.

```json
{
  "mcpServers": {
    "project-memory": {
      "command": "docker",
      "args": ["run", "-i", "--rm", "-v", "mcp-project-memory-my-app:/data", "mcp-project-memory"]
    }
  }
}
```

Docker creates the named volume on first use. `--rm` removes the container when the client disconnects, but the database stays in the volume. To store it in a host directory instead, replace the volume mapping with an absolute path such as `C:/project-memory/my-app:/data`.

### Node.js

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

## First session

Reload your MCP client and check that `project-memory` is connected. Try these requests in order:

1. **Check the connection.** Ask: "Use `session_resume` to show the project ID, current handoff, and next task." An empty handoff and no tasks are normal on first use.
2. **Leave a note.** Ask: "Use `handoff_append` to add 'Check the checkout flow on mobile' to `next-up`." Substitute a real next step if you prefer.
3. **Verify persistence.** Restart the client, open a new chat, and ask: "Use `session_resume` to tell me where we left off." You should see the same project ID and your note.

If your client supports MCP prompts, `session-start` guides the assistant through resuming work.

## Everyday use

You can ask in plain language. The tool names below help when you want to specify exactly what to read or record.

| Ask your assistant                                                | Tools                                     |
| ----------------------------------------------------------------- | ----------------------------------------- |
| What can I work on now, and what's blocked?                       | `task_next`, `task_get`                   |
| What should I know before changing task T3?                       | `context_for_task`                        |
| Why did we choose SQLite?                                         | `search`, `decision_list`, `decision_get` |
| Remember that the staging API times out after 15 seconds.         | `fact_add`                                |
| Find what we know about staging and flag conflicting information. | `fact_search`, `fact_get`                 |
| Update just the deployment section of the plan.                   | `plan_get`, `plan_put`                    |
| Record what passed and leave the remaining checks for tomorrow.   | `session_close` or `handoff_set`          |

### What to record

- **Facts** describe observations. Use `fact_confirm` when you verify one again, `fact_qualify` to add a caveat, or `fact_dispute` and `fact_resolve` when evidence conflicts. `fact_health` flags facts that haven't been confirmed for 90 days.
- **Decisions** explain a choice and its trade-offs. If a choice changes, use `decision_append` with `supersedes` rather than rewriting the original.
- **Plans** describe the intended work. Edit one section at a time. Use `plan_export` for a Markdown view of the whole plan.
- **Handoffs** tell the next session where to start. Use `handoff_append` to add a note or `handoff_set` to replace a section. For concurrent edits, pass the `expectedRevision` from `handoff_get`.

Facts and decisions have permanent references such as `F12` and `D5`. Look up the exact reference to see the original, even after it's superseded. Search uses SQLite full-text matching, not semantic similarity. Link related names with `alias-of` if your team uses several terms for the same thing.

### Working on a task

With the default profile, or with `development` or `strict`, your assistant can track work from planning through review:

1. **Resume.** Call `session_resume` once. Pass a `sessionId` to return to a specific session. Use `session_start` for new work or `session_checkpoint` to continue an interrupted session.
2. **Choose work.** Use `task_next` to find unblocked tasks and `context_for_task` to collect relevant decisions, facts, dependencies, and past findings. Create missing tasks with `task_create` and set dependencies with `task_set_deps`.
3. **Define success.** Before moving to `in-progress`, use `readiness_set` to state the goal, what is out of scope, and the commands that will verify it. Select acceptance criteria from `criteria_get` or, for tasks without structured criteria, quote the acceptance text from the task spec.
4. **Record progress.** Checkpoint meaningful changes, record new facts and decisions, and run the promised checks. If you change the spec or criteria, check `readiness_get` for stale evidence.
5. **Review.** Start a review with `review_start`. Record checks and findings, challenge each candidate, fix confirmed issues, and review the changes again. `review_get` lists missing evidence. Use `review_close` before marking the task `done` with the reviewed `headSha`.
6. **Hand off.** Use `session_close` to record the outcome, evidence references, handoff, and optional task transition together. Reuse the same idempotency key and payload if you need to retry. You can close a session without completing the task.

**Working with multiple agents?** `task_claim` reserves a dependency-ready `todo` task for 15 minutes by default. Keep the returned token for protected writes, renew it with `task_renew`, and release it with `task_release`. `session_resume` never claims work. `task_delete` archives a task rather than erasing its history or freeing its ID.

For detailed procedures, see [planning](skill/work-planning/references/planning.md), [readiness](skill/work-planning/references/readiness.md), [review](skill/work-planning/references/review.md), and [knowledge management](skill/work-planning/references/knowledge.md).

## Configuration

The defaults expose all tools, warn about missing readiness evidence, and require verified review evidence for completion.

| Variable                 | Default                             | Purpose                                                                                                               |
| ------------------------ | ----------------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| `DATA_DIR`               | `./data` locally, `/data` in Docker | Directory containing `harness.db`. Use an absolute path locally to avoid depending on the client's working directory. |
| `HARNESS_PROFILE`        | `all`                               | Choose which tools, prompts, and resources the client can use.                                                        |
| `HARNESS_READINESS_GATE` | `warn`                              | Check readiness when moving a task to `in-progress`.                                                                  |
| `HARNESS_REVIEW_GATE`    | `enforce`                           | Check review evidence when moving a task to `done`.                                                                   |

For Node.js, add variables to the server's `env` object. For Docker, insert a pair such as `"-e", "HARNESS_PROFILE=development"` in `args` **before** the final image name. Restart the server and use `overview` to check the effective settings.

### Choose a profile

| Profile          | Best for                       | What's available                                                                                                    |
| ---------------- | ------------------------------ | ------------------------------------------------------------------------------------------------------------------- |
| `memory`         | Notes and planning             | Write facts, decisions, plans, handoffs, and log entries. Read tasks and sessions without changing their lifecycle. |
| `development`    | Day-to-day coding              | Everything in `memory`, plus task management, requirements, readiness, reviews, and session management.             |
| `strict`         | Teams that require both checks | `development` plus `project_doctor`, with both gates enforced.                                                      |
| `all` or `admin` | Full access and maintenance    | All capabilities, including diagnostics, export, import, entity merging, and link removal.                          |

Unknown profiles stop startup. Tools excluded by a profile cannot be called directly.

### How gates work

Each gate accepts `off` (skip), `warn` (allow and flag), or `enforce` (block until satisfied). The `strict` profile forces both to `enforce`.

Review requirements increase with risk. A `trivial` change needs relevant checks and a self-review summary. `low` adds correctness review, `medium` includes tests, `high` requires independent review and security coverage, and `critical` adds data and blast-radius checks plus two independent reviewers. Use `review_get` for the exact requirements of the current round.

The server validates the evidence your client submits. It doesn't inspect the Git diff or recruit reviewers. Reopening a completed task or changing its spec invalidates the old approval.

### Prompts and resources

Clients that support prompts can use `plan-from-requirements`, `plan-review`, `readiness-brief`, `code-review`, `oracle-review`, `review-refute`, `review-triage`, `review-recap`, `task-completion`, and `drift-report` alongside `session-start`.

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

## Troubleshooting

| Symptom                                           | What to check                                                                                                                                                                   |
| ------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| The server appears to wait when started manually. | This is expected for stdio. Let your MCP client launch it. There's no browser page or listening port.                                                                           |
| The client can't start the server.                | Check that the client can run `docker` or `node`. For Docker, check the image name and keep `-i`. For Node.js, run `pnpm build` and check the absolute path to `dist/index.js`. |
| A new chat shows no previous work.                | Compare the project ID with the previous session. Check the volume name or `DATA_DIR` before importing anything.                                                                |
| A tool is missing.                                | Check `HARNESS_PROFILE`. For example, `memory` doesn't expose `task_create`, and `development` doesn't expose `harness_export`.                                                 |
| A task won't start or finish.                     | Read `readiness_get` or `review_get` for blockers. Check dependencies, claim ownership, and whether the evidence still matches the task and reviewed changes.                   |
| You suspect inconsistent records.                 | Run `project_doctor` under `strict`, `all`, or `admin`. It reports issues and recovery steps without modifying data.                                                            |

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

- **Work-planning skill:** `pnpm skill:install` installs the [bundled skill](skill/work-planning/SKILL.md) under `~/.kilocode/skills`. Run `pnpm skill:check` to compare the installed copy with the repository. The personal preferences in [rules](rules) aren't required to run the server.
- **Oracle review:** `pnpm oracle:fetch` retrieves pinned, digest-verified guidance for comparing behavior against an independent model. Use `--offline` to require a cached copy or `--refresh` to download it again. Record the result as review evidence, not a substitute for the required review.
