# Changelog

All notable changes to published Dynobox packages are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

Dynobox uses per-package versioning. Tags follow `<package-name>@<version>` (e.g. `dynobox@0.0.3`).

## [Unreleased]

---

## dynobox@0.25.0 — 2026-12-18

### `dynobox` (CLI)

- Add the `transcript.notContains(text)` assertion (supported at top level,
  inside `anyOf`, and in YAML dynos) to verify that the full harness transcript
  does not contain a secret or other forbidden text.
- Treat `transcript.notContains` text as a secret across CLI output, coverage
  HTML, failure messages, evidence, and `--save-run` uploads: show only its
  character length (for example, `transcript.notContains(<36 characters>)`),
  omit `text` from uploaded assertion definitions, and never display a
  transcript excerpt on failure.
- Fail `transcript.notContains` when the transcript is missing or blank so
  missing data cannot pass, and reject empty text during validation.

## @dynobox/sdk@0.14.0 — 2026-12-18

### `@dynobox/sdk`

- Add `transcript.notContains(text)` and `TranscriptNotContainsAssertion`
  (also supported in `anyOf` branches and YAML authoring objects), with
  non-empty text validation in config and IR schemas.

---

## dynobox@0.24.2 — 2026-12-17

### `dynobox` (CLI)

- Fix `http.called` and `http.notCalled` inside `anyOf`, including scenarios
  that reference HTTP endpoints only in those branches.
- Check every named endpoint that shares a request's method and URL, so
  declaration order no longer affects HTTP assertions.
- Show whether an HTTP assertion failed because of a missing request, a
  different route, an unexpected status, or a request body mismatch.
- Require Node.js 22.12.0 or later for the CLI.

### `dynobox` (local runner)

- Share HTTP mock handlers with verification commands through a separate
  proxy. The agent's proxy closes before verification, and only agent
  requests count toward HTTP assertions. Unfinished mocked requests fail
  the job before verification starts. Use `--debug` to see verification
  requests separately and identify mock failures during verification.

---

## dynobox@0.24.1 — 2026-12-10

### `dynobox` (CLI)

- `--save-run` uploads now put each command a failed `command.called` saw on
  its own line, so the dashboard no longer shows them as one paragraph.
- Fix file descriptor numbers on redirections showing up as arguments. In
  `ls .git 2>/dev/null` or `jj diff 2>&1`, the `2` is no longer part of argv,
  so `command.called` and `command.notCalled` match these commands as written.

---

## dynobox@0.24.0 — 2026-12-10

### `dynobox` (CLI)

- Validate `dyno.coverage.json` v1 manifests automatically during `dynobox validate`
  when a manifest sits next to compiled dyno files, reporting coverage errors
  separately from dyno file counts (including `type: "coverage"` records in
  `--reporter json`).
- Add `dynobox coverage render [path]` (`--coverage`, `--out`, `--open`,
  `--config`) to generate a self-contained interactive HTML coverage explorer
  mapping skill docs to dyno assertions.
- Add `--upload-coverage` and `--save-all` flags to `dynobox run` to upload
  `dyno.coverage.json` mappings and UTF-8 document snapshots alongside saved
  runs.

---

## @dynobox/run-schema@0.11.0 — 2026-12-10

### `@dynobox/run-schema`

- Add `dyno.coverage.json` v1 manifest and upload bundle schemas (`coverageManifestSchema`, `coverageBundleSchema`, `parseCoverageManifest`, `parseCoverageBundle`), size/count limits (`COVERAGE_LIMITS`), and document line-splitting helpers (`splitCoverageDocLines`, `countCoverageDocLines`).

---

## dynobox@0.23.0 — 2026-12-04

### `dynobox` (CLI)

- `--upload-transcripts` now writes a `{"type":"dynobox.turn","turn":N,"prompt":"..."}`
  line before each turn of an uploaded transcript, so the dashboard can show
  the prompts that most harnesses leave out of their output. Assertions and
  `--debug` logs are unchanged.

---

## @dynobox/transcript@0.1.0 — 2026-12-04

### `@dynobox/transcript`

- First release. `parseTranscript(harness, raw)` turns the raw output of Claude
  Code, Codex, Cursor, OpenCode, Pi, and Antigravity into one event model.

---

## dynobox@0.22.2 — 2026-12-03

### `dynobox` (CLI)

- Map additional built-in Claude Code and Codex CLI tools to canonical tool
  kinds: Claude Code `PowerShell` (`shell`), `ListMcpResourcesTool` /
  `ReadMcpResourceTool` / `WaitForMcpServers` (`mcp`), and subagent/process/schedule
  tools (`task`); Codex `exec_command` (`shell`), `view_image` (`read_file`),
  and V1/V2 multi-agent / `write_stdin` tools (`task`).
- Parse Claude Code `server_tool_use` and `mcp_tool_use` blocks (and their
  assistant `*_tool_result` blocks) into tool events, parse Codex
  `collab_tool_call` items as `task` events using `item.tool`, limit Codex
  shell command promotion to known shell calls, and read Antigravity
  `run_command` `Cwd` inputs in command assertions.

---

## dynobox@0.22.1 — 2026-12-03

### `dynobox` (CLI)

- Fix `tool.called('task')` missing Claude Code subagent calls. Claude Code
  2.1.335+ names its subagent tool `Agent` instead of `Task`; both names now map
  to the `task` tool kind.
- Map Claude Code's `NotebookEdit` tool to the `edit_file` tool kind, and match
  its `notebook_path` in tool path assertions.

---

## dynobox@0.22.0 — 2026-12-03

### `dynobox` (CLI)

- Add `--upload-transcripts` to `dynobox run` to upload gzip-compressed raw
  harness transcripts after saving a run (`--save-run`). Requires `--save-run`
  and cannot be combined with `DYNOBOX_UPLOAD_URL`.
- Uploads map transcripts to server jobs by explicit `(dynoPath, jobId)` refs,
  fall back to raw `harnessOutput.stdout` on timed-out or failed jobs, skip
  ambiguous duplicate job IDs or oversized transcripts (over 50 MiB raw or
  10 MiB compressed) locally with warnings, and upload concurrently (up to 4 at
  a time, 60 s per upload) without failing the run.

---

## @dynobox/run-schema@0.10.0 — 2026-12-01

### `@dynobox/run-schema`

- Add job artifact schemas, limits, and types for raw harness transcript
  uploads: `RUN_JOB_ARTIFACT_KINDS` (`['raw_transcript']`),
  `runJobArtifactKindSchema`, `RunJobArtifactKind`, `RUN_ARTIFACT_LIMITS`
  (10 MiB compressed cap, 7-day default retention, 128-char content type),
  `runJobArtifactSchema`, `RunJobArtifact`, and
  `RunJobArtifactUploadResponse`.
- Add optional `artifacts?: RunJobArtifact[]` to `RunJobDetail`.
- Add `RunUploadJobRef` (`{ id, dynoPath, jobId }`) and optional
  `jobs?: RunUploadJobRef[]` to `RunUploadResponse` so the CLI can attach
  per-job artifacts without relying on positional order.

---

## dynobox@0.21.0 — 2026-11-29

### `dynobox` (CLI)

- `dynobox run` now enforces a default harness timeout of `3m` for the first
  turn plus `2m` for each additional turn in multi-turn scenarios (`5m` for a
  2-turn scenario, `11m` for a 5-turn persona). Override it with
  `--timeout <duration>` (for example `90s`, `5m`, `1m30s`, `500ms`, or
  `none`/`0` to disable); it bounds the harness and conversation phase (and MCP
  setup), not `setup` or `verify.command`. Timed-out jobs stop their harness
  process group, report a timeout diagnostic, keep partial debug output, and
  increment `timedOut` in run telemetry.
- `http.called` and `http.notCalled` now support `json` (partial deep match) and
  `bodyIncludes` (substring match) request body assertions, backed by recorded
  request bodies from the HTTP proxy.
- `tool.called("web_fetch", ...)` and `tool.notCalled("web_fetch", ...)` now
  support exact `url` and `status` (`"success"` or `"failure"`) matchers. A
  fetch with no recorded outcome matches neither status.
- `command.called` and `command.notCalled` now parse multi-line scripts and
  commands inside shell control-flow blocks (`if`/`elif`/`else`/`fi`, `for`,
  `while`, `until`), including condition commands. Heredoc bodies and `#`
  comments are not parsed as commands. `case` blocks are not supported.
- Codex `web_search` items with `action.type: "open_page"` are now recorded as
  `web_fetch` events with `input.url` set to `action.url` and a status
  (`success` when a result has page text, otherwise `failure` with the result
  title as the message).
- Claude Code tool events now get their status from the matching
  `tool_result`: `failure` when it has `is_error: true`, otherwise `success`.
  Before, events from `tool_use` parts had no status.
- Assertion titles for `transcript.contains`, `finalMessage.contains`, and
  `artifact.contains` now include the text they look for, for example
  `finalMessage.contains("done")`. This applies to terminal output and to
  uploaded run summaries.

## @dynobox/sdk@0.13.0 — 2026-11-29

### `@dynobox/sdk`

- Add `json` and `bodyIncludes` options to `http.called` and `http.notCalled`
  (`HttpCalledOptions`, `HttpNotCalledOptions`).
- Add `WebFetchMatcher` to `tool.called("web_fetch", ...)` and
  `tool.notCalled("web_fetch", ...)`, supporting an exact `url`, a `status`
  (`"success" | "failure"`), or both.

---

## dynobox@0.20.0 — 2026-11-25

### `dynobox` (CLI)

- Add experimental scenario `httpMocks`, keyed by hostname. Requests to a
  mocked host get a static `response` or a `handler` result and never reach
  the real host. Handler errors and unfinished handlers fail the job.
- `dynobox run` warns on Node versions where Node programs can skip the mock
  proxy, and refuses to run HTTP mocks when `NO_PROXY` has non-loopback
  entries.
- Verbose output lists each mocked request. `--save-run` sends upload schema
  v8 with each mocked request's method, host, path, and status; query strings,
  headers, and bodies are never uploaded. Run telemetry reports `http_mocks`.
- Fix TLS failures to hosts the proxy does not intercept, such as from the
  Antigravity CLI.
- Keep stderr diagnostics visible above live progress.
- Let the OS assign HTTP proxy ports.
- Avoid Node 26's `DEP0205` warning when loading dynos.

## @dynobox/sdk@0.12.0 — 2026-11-25

### `@dynobox/sdk`

- Add `httpMocks` to scenarios, with the `HttpMockConfig`, `HttpMockRequest`,
  `HttpMockResponse`, and `ScenarioHttpMocks` types.

---

## @dynobox/run-schema@0.9.0 — 2026-11-24

### `@dynobox/run-schema`

- Add `http_mocks` to the telemetry run features.
- Upload schema v8 adds an optional job `http` for jobs with HTTP mocks:
  `hosts`, `callCount`, and `calls` with `sequence`, `method`, `host`, `path`,
  and `status` (null when no response was recorded). Query strings, headers,
  and bodies are never uploaded. `RUN_UPLOAD_SCHEMA_VERSION` is now 8, and
  `RUN_UPLOAD_V7_SCHEMA_VERSION` is 7.
- `RunJobDetail.http` is the job's HTTP mock summary, or null for jobs without
  HTTP mocks and runs uploaded before v8.

---

## dynobox@0.19.0 — 2026-11-21

### `dynobox` (CLI)

- Add multi-turn scenarios. A scenario `user` replies after each agent turn,
  and every reply resumes the same harness session, so the agent keeps its
  context. All six harnesses support it, with and without MCP mocks.
  Assertions cover every turn; `finalMessage.contains` checks the last one.
  CLI mock lifecycle failures stop the conversation before another user reply.
- A persona `user` is played by another harness run (Claude Code by default)
  in an empty directory. It sees the persona and each turn's messages, and
  ends the conversation by replying `DONE` or at `maxTurns`.
- Default, verbose, and debug output retain `ran N turns` and each user reply
  after a successful harness run. `--reporter json` emits
  `dynobox.report.v4` when a scenario declares a `user`, adding `turns` to job
  records (an empty array when no agent turn produced a result).
- Run telemetry reports `multi_turn` when a scenario declares a `user`.
- `--save-run` sends upload schema v7. Multi-turn jobs add a `conversation`
  summary: who played the user, `maxTurns`, and each agent turn's duration.
  Messages are never uploaded. The dashboard's job dialog shows the turn count
  and summary.

## @dynobox/sdk@0.11.0 — 2026-11-21

### `@dynobox/sdk`

- Add the scenario `user` field: `{replies: [...]}` for scripted replies, or
  `{persona, harness?, model?, maxTurns?}` for a simulated user. The IR version
  is now `0.5`.

---

## @dynobox/run-schema@0.8.0 — 2026-11-20

### `@dynobox/run-schema`

- Add `multi_turn` to the telemetry run features.
- Upload schema v7 adds an optional job `conversation` for multi-turn jobs:
  who played the user (`{kind: 'scripted'}` or
  `{kind: 'persona', harness, model}`), `maxTurns`, and one `{durationMs}`
  per agent turn. Messages are never uploaded. `RUN_UPLOAD_SCHEMA_VERSION` is
  now 7, and `RUN_UPLOAD_V6_SCHEMA_VERSION` is 6.
- `RunJobDetail.conversation` is the job's conversation summary, or null for
  single-turn jobs and runs uploaded before v7.

---

## dynobox@0.18.1 — 2026-11-18

### `dynobox`

- Fix a crash in live progress output when a harness reports a shell tool call
  without a command (`TypeError: Cannot read properties of undefined (reading
'replace')`).

---

## dynobox@0.18.0 — 2026-11-18

### `dynobox`

- Send anonymous usage telemetry: the command, exit code, and duration, and
  for runs the dyno, scenario, and job counts plus per harness and model
  outcome counts and timings. No prompts, paths, names, repositories, or
  assertion content are sent. The first send prints a notice. Telemetry is off
  when `CI` is `1` or `true`, and with `DO_NOT_TRACK=1`, `DYNOBOX_TELEMETRY=0`, or
  `dynobox telemetry disable`. `DYNOBOX_TELEMETRY_DEBUG=1` prints batches
  instead of sending them. See `docs/telemetry.md`.
- Add `dynobox telemetry [status|enable|disable]`.

---

## @dynobox/run-schema@0.7.0 — 2026-11-16

### `@dynobox/run-schema`

- Add the anonymous CLI telemetry batch schema (`TelemetryBatch`, schema
  version 1). The CLI sends one batch per command, with a `command` event, and
  for runs a `run` event plus one `harness_run` event per harness. Batches
  carry no prompts, paths, dyno or scenario names, repository names, or
  assertion content.

---

## dynobox@0.17.0 — 2026-11-15

### `dynobox` (CLI)

- Claude Code jobs start about 5s faster. The harness left stdin open, so
  `claude -p` waited 3s for input on every job. The wait also let Claude Code
  connect the user's claude.ai connectors, which then appeared in the job's
  tools. Setup commands also get a closed stdin now.
- Skill tool calls from Claude Code and OpenCode are reported as `skill`
  events, not `unknown`.
- Codex file edits are reported as tool events. Each path in a `file_change`
  item becomes a `write_file` event for new files or an `edit_file` event
  otherwise. Before, `tool.called('edit_file')` never matched on Codex.
- Antigravity `edit_file` calls count as `edit_file` events, and
  `call_mcp_tool` calls count as `mcp` events, not `unknown`.

## @dynobox/sdk@0.10.0 — 2026-11-15

### `@dynobox/sdk`

- Add the `skill` tool kind for `tool.called` and `tool.notCalled`.

## dynobox@0.16.0 — 2026-11-14

### `dynobox` (CLI)

- The OpenCode harness now requires OpenCode 2.x. Each job runs in its own
  workspace on a private OpenCode server, so it does not use the background
  service, its config, or its session list.
- OpenCode 2 fixes: `patch` tool calls count as file edits, MCP servers from
  the user's OpenCode config are reported as MCP events, and
  `skill.referenced` detects skills that the `skill` tool loads.
- A failed job now shows the harness's own error message and its stderr.
  Before, stderr output could hide the error. For example, Codex showed only
  "Reading additional input from stdin..." and not the reason for the failure.
- `--save-run` sends upload schema v6 with the `origin` repository as
  `host/owner/repo`, for example `github.com/dynobox/dynobox`. The CLI never
  sends the remote URL, so user names and tokens stay local. A local remote
  sends no repository. The dashboard shows the repository in the run title
  and links commits and branches to GitHub.

---

## @dynobox/run-schema@0.6.0 — 2026-11-14

### `@dynobox/run-schema`

- `TargetRunRef` has `jobCount`, `passedJobCount`, and `errorJobCount`, so a
  run history can show partly failed runs and runs with harness or setup
  errors.
- `TargetSummary` status and counts are now documented as the newest result
  of each dyno, scenario, and harness in the recent runs.
- `DynoRunRef` has `gitBranch`, `gitDirty`, `harnesses`, `jobCount`, and
  `passedJobCount`, so a target run log can show the branch and scope of
  each run.
- Upload schema v6 adds an optional `git.repository`: the `origin` remote as
  `host/owner/repo` (for example `github.com/dynobox/dynobox`), with no
  scheme, credentials, port, or `.git` suffix. `RUN_UPLOAD_SCHEMA_VERSION` is
  now 6, and `RUN_UPLOAD_V5_SCHEMA_VERSION` is 5.
- `RunSummary.git` is now `RunGit`, which adds `repository: string | null`.
  The value is null for runs uploaded before v6.

## dynobox@0.15.0 — 2026-11-10

### `dynobox` (CLI)

- `--save-run` now works with MCP mocks. Saved runs include each job's mock
  status and calls (server, tool, and result category) but never call inputs
  or mock responses.
- Saved runs count "observed events" from the agent's tool calls only. Requests
  to mocked endpoints and CLI mock runs were also counted, so one action could
  count twice. They still appear in observed kinds.
- Pi MCP mock errors no longer say an npm installation is required, since Pi's
  installer also works. A missing MCP configuration loader is reported with the
  path Dynobox checked.

## @dynobox/run-schema@0.5.0 — 2026-11-10

### `@dynobox/run-schema`

- Added run upload schema v5 with an optional per-job MCP mock summary and an
  MCP `server` field on assertion definitions. Stored job responses include the
  summary.

## dynobox@0.14.0 — 2026-11-09

### `dynobox` (CLI)

- Add MCP mocks: declare `mcpMocks` on a scenario to serve fixed tool
  responses, and assert on received calls with `mcp.called` and
  `mcp.notCalled`. Mocks replace only the declared servers; other MCP servers,
  plugins, skills, and model login stay as configured. See
  `docs/mcp-mocking.md`.
- MCP mocks run on Claude Code 2.1.263+, Codex 0.153.4+, OpenCode 2.2.5+ (2.x),
  Pi 1.5.0+ (1.x, npm installation), Cursor CLI 2026.10.22+, and Antigravity
  1.5.2+.
- Assertions and reports use the names declared in `mcpMocks`, even where the
  harness shows a mock under another name (Codex and Cursor add a `_dynobox`
  suffix).
- A setup that a mock cannot safely replace fails the job instead of letting a
  negative assertion pass, for example a same-named stdio server, a permission
  rule that denies a mock tool, or a mock the harness never discovers.
- MCP mock runs are local-only and cannot be combined with `--save-run`.
- `--reporter json` emits `dynobox.report.v3` for runs with MCP mocks, adding
  job `mcp` records and MCP assertion evidence. Other runs still emit
  `dynobox.report.v2`.
- Ordinary Cursor runs now report MCP tool calls as `mcp__<server>__<tool>`
  instead of `mcp`.
- Pi rejects blank prompts before starting.
- Stop a run on the first SIGINT or SIGTERM: harness processes are cancelled,
  no new jobs start, and the CLI exits with code 130 or 143. A second signal
  exits immediately. Harness, setup, and verification processes, including
  their child processes, are also stopped when a run is cancelled or Dynobox
  exits.
- Include required third-party license notices in the CLI package.

## @dynobox/sdk@0.9.0 — 2026-11-09

### `@dynobox/sdk`

- Add scenario `mcpMocks` and the `mcp.called()` and `mcp.notCalled()`
  assertion helpers, with validation that each assertion references a declared
  mock server and tool.

## dynobox@0.13.0 — 2026-08-26

### `dynobox` (CLI)

- Run harness configurations concurrently within each scenario while keeping
  iterations sequential, preserving configured result order, and showing
  parallel progress in ANSI-capable interactive terminals. JSON summaries now
  report wall-clock `elapsedMs` separately from aggregate job `durationMs`.
- Display complete harness metadata with explicit model and mode labels, and
  omit assertion-phase timing from terminal output.
- Streamlined published CLI and config-authoring documentation, especially CLI
  mock guidance, by consolidating reference details and removing duplication.

## dynobox@0.12.0 — 2026-08-18

### `dynobox` (CLI)

- Added Pi harness execution with JSONL tool and final-message capture, model
  selection, permission approval, and non-persistent sessions.
- Added Cursor CLI harness execution with stream-json tool and final-message
  capture, model selection, workspace trust, default Cursor permissions, and
  dangerous-mode command auto-approval and sandbox disable. Host MCP
  auto-approval is not enabled.
- Added Google Antigravity CLI harness execution for AGY 1.1.14 or newer with
  stream-json tool and final-message capture, model selection, documented
  Gemini API-key authentication, isolated per-run projects, default Antigravity
  permissions, and dangerous-mode tool auto-approval. Print mode sets
  `--print-timeout` to the Dynobox job timeout, or 30 minutes when unset, so
  AGY's default five-minute cap does not cut off long evals.

## @dynobox/sdk@0.8.0 — 2026-08-18

### `@dynobox/sdk`

- Added `pi` as a supported harness ID.
- Added `cursor` as a supported harness ID.
- Added `antigravity` as a supported harness ID.

---

## dynobox@0.11.1 — 2026-08-09

### `dynobox` (CLI)

- Fixed CLI mocks being bypassed by common zsh, bash, and interactive POSIX
  shell startup PATH changes or by Codex login shells and shell snapshots,
  while preserving Codex shell-environment filtering.

---

## dynobox@0.11.0 — 2026-08-07

### `dynobox` (CLI)

- Added experimental scenario-scoped CLI mocks with static, sequential, and
  handler responses, local call recording, command assertion integration, YAML
  support, and verbose/debug/JSON reporting.
- Added unauthenticated custom run uploads through `DYNOBOX_UPLOAD_URL` and
  included current Git revision, branch, dirty state, and configured identity in
  run payloads.

## @dynobox/sdk@0.7.0 — 2026-08-07

### `@dynobox/sdk`

- Added experimental scenario `cliMocks` authoring types and validation.

---

## @dynobox/run-schema@0.4.0 — 2026-08-06

### `@dynobox/run-schema`

- Added run upload schema v4 with structured Git metadata and exposed that
  metadata in stored run response types.

## dynobox@0.10.2 — 2026-07-28

### `dynobox` (CLI)

- Added masked token feedback to the interactive `dynobox login` prompt.

## dynobox@0.10.1 — 2026-07-22

### `dynobox` (CLI)

- Updated the shipped `tsx` dependency and bundled `shell-quote` parser to
  patched versions.
- Included license notices for bundled third-party code.

## @dynobox/run-schema@0.3.1 — 2026-07-22

### `@dynobox/run-schema`

- Added a prepack build and included the Apache-2.0 license in package tarballs.

## dynobox@0.10.0 — 2026-07-21

### `dynobox` (CLI)

- Added OpenCode harness execution with JSONL tool and final-message capture,
  model selection, and dangerous-mode permission auto-approval.

## @dynobox/sdk@0.6.0 — 2026-07-21

### `@dynobox/sdk`

- Added `opencode` as a supported harness ID.

## dynobox@0.9.3 — 2026-07-15

### `dynobox` (CLI)

- Fixed uploaded shell evidence to preserve the original tool name and command.

## dynobox@0.9.2 — 2026-07-14

### `dynobox` (CLI)

- Added the evaluator-selected `anyOf` branch index to saved-run evidence and
  local JSON reports when a branch matches.

## @dynobox/run-schema@0.3.0 — 2026-07-14

### `@dynobox/run-schema`

- Added optional positive `matchedBranchIndex` assertion evidence for selected
  `anyOf` branches without changing the v3 upload protocol.

## dynobox@0.9.1 — 2026-07-14

### `dynobox` (CLI)

- Added nullable Claude Code and Codex executable versions to local JSON reports
  and schema v3 saved-run uploads. Save-run API failures now include structured
  error details without changing the scenario result.

## @dynobox/run-schema@0.2.0 — 2026-07-14

### `@dynobox/run-schema`

- Added run upload schema v3 with nullable `harness.version` provenance.
  Schema v2 remains strict and available for backward-compatible API handling.

## dynobox@0.9.0 — 2026-07-10

### `dynobox` (CLI)

- Rendered diagnostics for `artifact.notExists` and `artifact.unchanged`,
  including resolved paths, baseline/final byte sizes, and nested verification
  exit code, stdout, and stderr when every `anyOf` branch fails.
- Preserved new artifact path fields and nested verification definition fields
  in `--save-run` upload payloads.

## @dynobox/sdk@0.5.0 — 2026-07-10

### `@dynobox/sdk`

- Added `artifact.notExists(path)` to assert a workdir path is truly absent
  (files, directories, valid symlinks, and dangling symlinks all fail).
  `artifact.exists` and `artifact.notExists` both use `lstat` presence, so
  dangling symlinks count as present for both.
- Added `artifact.unchanged(path)` to assert a regular file matches the
  post-setup baseline (size + SHA-256 of raw bytes) captured before the harness
  starts.
- Allowed `verify.command(...)` and `verify.succeeds(...)` as `anyOf([...])`
  branches. Nested verification commands receive stable synthetic branch IDs
  (`${anyOfId}#branch:${n}`, collision-safe vs authored ids) and cannot
  retroactively change observation-branch artifact results.
- Changed authored skill staging so `defineDyno(...)` copies `SKILL.md` into
  both `.agents/skills/<name>/` and `.claude/skills/<name>/` (authored root
  first).

---

## dynobox@0.8.1 — 2026-07-09

### `dynobox` (CLI)

- Fixed `command.called(...)` normalization so subshell `(...)` and brace-group
  `{...}` wrappers (common for exit-code capture) yield the same observed
  commands as their ungrouped forms.
- Improved `command.called(...)` failure messages when an executable appears in
  raw shell text but not among normalized commands, including the matching raw
  shell line(s).

---

## dynobox@0.8.0 — 2026-07-07

### `dynobox` (CLI)

- Fixed grouped, quiet, live, and saved-run assertion details so duplicate
  assertion IDs across dyno files resolve against the correct job definition.

---

## dynobox@0.7.1 — 2026-07-02

### `dynobox` (CLI)

- Updated the bundled `@dynobox/sdk` dependency to `0.4.1` so `dynobox run`
  and `dynobox validate` pick up the `defineDyno(...)` authoring defaults fix
  for dynos loaded from published or `npx` SDK paths.

## @dynobox/sdk@0.4.1 — 2026-07-02

### `@dynobox/sdk`

- Fixed `defineDyno(...)` authoring defaults so dynos loaded from published or
  `npx` SDK paths correctly attach adjacent `fixtures/` directories and skill
  `SKILL.md` setup. Caller inference now recognizes the SDK's own installed
  module path as an SDK frame instead of treating it as the dyno file.

## @dynobox/sdk@0.4.0 — 2026-07-02

### `@dynobox/sdk`

- **Breaking:** Renamed `skill.invoked(...)` assertions to
  `skill.referenced(...)`, including the authored config type and compiled IR
  type.
- **Breaking:** Bumped compiled IR to `0.3` and aligned assertion fields with
  authoring: `kind` is now `type`, `toolKind` is now `tool`, shell and command
  matchers use `command`, and path matchers use top-level `path`.
- **Breaking:** Removed unused `headers`, `body`, and `response` endpoint spec
  fields. Endpoint specs now contain only `method` and `url`.

## dynobox@0.7.0 — 2026-07-02

### `dynobox` (CLI)

- **Breaking:** Updated skill assertion evaluation and rendering to use
  `skill.referenced(...)` for observed `SKILL.md` file references.
- **Breaking:** Changed `dynobox run --save-run` uploads to emit run upload
  schema v2.
- **Breaking:** Bumped `dynobox run --reporter json` output to
  `dynobox.report.v2` and changed assertion records from `kind` to `type`.
- Changed failed `command.called(...)` assertions to show a compact match-count
  summary by default and parsed command segments in verbose output.
- Changed `dynobox run --save-run` to verify authentication before local
  execution, retry transient verification failures, and fail fast for invalid
  tokens before running scenarios.

## @dynobox/run-schema@0.1.0 — 2026-06-28

### `@dynobox/run-schema`

- **Breaking:** Replaced run upload schema v1 with schema v2. Upload assertion
  records, definitions, and display children now use `type` instead of `kind`,
  `tool` instead of `toolKind`, unified `command` details, and top-level `path`.

## @dynobox/run-schema@0.0.10 — 2026-06-24

### `@dynobox/run-schema`

- Added full assertion branch definitions for `anyOf` upload metadata.

## @dynobox/run-schema@0.0.9 — 2026-06-20

### `@dynobox/run-schema`

- Added `verify.command` assertion definition fields for command, exit code,
  stdout, and stderr upload metadata.
- Changed verify assertion stdout/stderr matchers to allow empty string
  expectations while keeping other assertion matchers non-empty.

## @dynobox/run-schema@0.0.8 — 2026-06-19

### `@dynobox/run-schema`

- Added normalized command assertion metadata, including executable, parsed
  command matcher args, ordered args, regex args, and original command matching.

## dynobox@0.6.0 — 2026-06-16

### `dynobox` (CLI)

- Added `dynobox validate` to discover, load, and compile dyno configs without
  running harnesses, with text and newline-delimited JSON reporters.
- Added `dynobox discover` to preview discovery-backed dyno selection from the
  CLI.
- Added JSON project config via `dyno.config.json` and `--config <path>`, with
  `ignoredDirectories` support for discovery-backed commands.
- Changed discovery-backed commands to include `.agents` and `.claude` skill
  directories while still skipping other dot directories by default.
- Added `dynobox run --model` for positional model overrides alongside
  `--harness`, and changed targeted harness runs to preserve configured harness
  model and permission metadata.
- Fixed duplicate `--harness`/`--model` pairs so identical selected runs execute
  once instead of producing duplicate job IDs.

## @dynobox/sdk@0.3.0 — 2026-06-13

### `@dynobox/sdk`

- Added optional top-level `target` support to authored configs and compiled IR
  so dynos can name the product or workflow surface used for saved-run grouping.

## dynobox@0.5.0 — 2026-06-13

### `dynobox` (CLI)

- Added `dynobox run --save-run` to upload compact run summaries to the
  dashboard when authenticated, with best-effort upload warnings that do not
  affect run status.
- Added an optional top-level `target` field to dyno files (TypeScript and
  YAML) naming the thing being tested; when omitted it defaults to the dyno
  file's parent directory name.
- Changed `--save-run` uploads to report each dyno (with its target) as its
  own group inside the run payload.

- Added `dynobox --version` (`-V`) to print the installed CLI version.
- Added `dynobox logout` to remove the saved CLI token, noting when
  `DYNOBOX_TOKEN` remains set in the environment.
- Added valid value hints for `--harness` and `--permission-mode` to
  `dynobox run --help` (and `dynobox init --harness`).
- Changed the no-argument `dynobox` invocation to print the starter banner to
  stdout and exit 0 instead of stderr with a non-zero exit.
- Changed `dynobox login` to read the pasted token without echoing it on a
  terminal, while still accepting piped input for CI.
- Changed `dynobox whoami` to report whether the active token came from the
  saved config file or the `DYNOBOX_TOKEN` environment variable.

---

## @dynobox/run-schema@0.0.5 — 2026-06-10

### `@dynobox/run-schema`

- Added harness IDs to target recent-run references so dashboard target history
  can show which harnesses were tested in each run.

## @dynobox/run-schema@0.0.4 — 2026-06-10

### `@dynobox/run-schema`

- **Breaking:** Renamed the run-level `target` field to `inputPath` — it
  records the path the CLI was pointed at, not the thing being tested.
- **Breaking:** Restructured run uploads to group jobs by source dyno: the
  top-level `jobs` array is replaced by `dynos`, where each dyno carries its
  `dynoPath`, optional authored `name`, `target` (the thing being tested),
  per-dyno `status`/`totals`, and its `jobs`.
- Reworked the read types around the target-first hierarchy
  (`Target -> Dyno -> Scenario -> Job -> Assertion`): `RunSummary` gains
  target/dyno/assertion counts, `RunJobDetail` gains its owning `dyno`, and
  new `TargetSummary`, `TargetDynoSummary`, `DynoRunDetail`, and matching
  response types back the target/dyno dashboard endpoints.
- Removed the unused `RunInsertV1`/`RunJobInsertV1`/`RunAssertionInsertV1`
  helper types and the `RunGitHashMetric` metrics from `RunListResponse`.

## @dynobox/run-schema@0.0.3 — 2026-06-09

### `@dynobox/run-schema`

- Added assertion `definition`, `display`, and `evidence` to the run upload
  schema and the matching read types (`RunAssertionDetail`, `RunDetail`),
  letting consumers render rich assertion expectation/observed detail and
  ordered-sequence step breakdowns.

## @dynobox/run-schema@0.0.2 — 2026-06-03

### `@dynobox/run-schema`

- Added a shared run upload contract package with Zod schemas and TypeScript
  types for run totals, jobs, assertions, diagnostics, warnings, and upload
  insert shapes.

## dynobox@0.4.0 — 2026-05-31

### `dynobox` (CLI)

- Added `dynobox login` for saving dashboard-generated CLI tokens to local
  config, with support for `DYNOBOX_TOKEN`, `DYNOBOX_API_URL`, and
  `DYNOBOX_DASHBOARD_URL` overrides.
- Added token validation during `dynobox login`, including clear errors for
  invalid, revoked, expired, unreachable, or unexpected API responses.
- Added `dynobox whoami` for verifying the saved CLI identity and reporting the
  authenticated email when available.
- Documented CLI token authentication and 24-hour token expiry in the npm README.

## dynobox@0.3.0 — 2026-05-25

### `dynobox` (CLI)

- Added `dynobox run --iterations <count>` to repeat selected
  scenario/harness pairs and render sparkline pass-rate matrices.
- Added aggregate matrix data to JSON summary reports.

## @dynobox/sdk@0.2.0 — 2026-05-23

### `@dynobox/sdk`

- Fixed `dyno.here(...).fixtures('subpath')` to resolve subpaths inside the
  adjacent `fixtures/` directory.
- Added path matchers for file-oriented tool assertions such as
  `tool.called('read_file', {path: 'package.json'})`.
- Made `defineDyno(...)` automatically attach an adjacent `fixtures/`
  directory to scenarios that do not explicitly set fixtures.
- Made `defineDyno(...)` automatically copy `SKILL.md` for dynos authored
  under `.agents/skills/<name>/` or `.claude/skills/<name>/`.
- Removed the fixture-aware `dyno.here(...).defineDyno(...)` wrapper so
  `dyno.here(...)` only provides path helpers.

## dynobox@0.2.2 — 2026-05-23

### `dynobox` (CLI)

- Fixed `dynobox run --scenario` so authored scenario IDs still match when
  discovered dyno files use source-prefixed JSON job IDs.
- Replaced the no-args placeholder banner with a starter usage hint.
- Improved failed assertion output so `observed` lines show the actual
  observed evidence instead of repeating the expectation.
- Render path-aware tool assertions in CLI output.
- Covered JS dynos that rely on adjacent fixture auto-copying.

## @dynobox/sdk@0.1.1 — 2026-05-22

### `@dynobox/sdk`

- Updated package metadata and npm README links to use `dynobox.xyz`.
- Removed checkout-only development commands from the npm README.

## dynobox@0.2.1 — 2026-05-22

### `dynobox` (CLI)

- Updated package metadata, CLI follow-along output, and npm README links to
  use `dynobox.xyz`.
- Reworked the npm README around install and usage, moving local checkout
  development commands into `CONTRIBUTING.md`.

## @dynobox/sdk@0.1.0 — 2026-05-22

### `@dynobox/sdk`

- Changed the authoring assertion object shape to use `type`, `tool`, and
  `command` instead of `kind`, `toolKind`, and `matcher`, keeping SDK helper
  output and YAML declarations aligned.
- Added optional scenario and assertion IDs plus assertion labels for stable
  references and clearer output.

## dynobox@0.2.0 — 2026-05-22

### `dynobox` (CLI)

- Updated YAML dyno authoring, starter templates, examples, and docs for the
  shared `type` / `tool` / `command` assertion contract.
- Added assertion labels to text output and JSON reporter assertion records.

## dynobox@0.1.0 — 2026-05-20

### `dynobox` (CLI)

- Added permission-denied warnings for harness tool failures in text and JSON run output.
- Added `dynobox run --scenario` for filtering runs by scenario name or id.
- Added `dynobox run --reporter json` for newline-delimited machine-readable job and summary output.
- Added local HTTP capture and evaluation for `http.called(...)` and `http.notCalled(...)` assertions, including status checks for proxy-observed child-process traffic.
- Fixed directory discovery so explicitly provided hidden roots such as `.agents/skills` are searched while hidden entries below the root remain skipped.

## dynobox@0.0.10 — 2026-05-10

### `dynobox` (CLI)

- Added evaluation and output rendering for `skill.invoked(...)` assertions.
- Added `--permission-mode` for explicit harness permission overrides, with dangerous full-access behavior now opt-in.
- Added debug log paths for raw chat JSONL, normalized tool events, transcripts, and harness stderr when available.

## @dynobox/sdk@0.0.6 — 2026-05-10

### `@dynobox/sdk`

- Added `skill.invoked(...)` for asserting observable skill instruction loading.
- Added `permissionMode` to harness config entries.

## @dynobox/sdk@0.0.5 — 2026-05-09

### `@dynobox/sdk`

- Split authoring, compiler, and IR exports into explicit package entrypoints.
- Tightened SDK helper naming, endpoint key validation, and config path shell quoting.
- Renamed the authoring helper from `defineConfig` to `defineDyno`.

## dynobox@0.0.9 — 2026-05-09

### `dynobox` (CLI)

- Hardened the CLI package as bin-only and reorganized internal rendering helpers without changing command behavior.

## @dynobox/sdk@0.0.4 — 2026-05-08

### `@dynobox/sdk`

- Included SDK formatting updates from the CLI runtime refactor release.

## dynobox@0.0.8 — 2026-05-08

### `dynobox` (CLI)

- Refactored CLI runtime internals into focused modules without changing the public CLI behavior.
- Added focused unit coverage for job building, command execution, option parsing, and render helpers.

## dynobox@0.0.7 — 2026-05-03

### `dynobox` (CLI)

- Added Codex local harness registration.
- Added `--harness` run overrides for selecting config harnesses at runtime.
- Added model-specific harness labels in run output.
- Fixed ordered shell sequence assertions so multiple steps can match one compound shell command.

## @dynobox/sdk@0.0.3 — 2026-05-03

### `@dynobox/sdk`

- Replaced single-harness config fields with `harnesses: [...]` in authored configs and compiled IR.
- Added model-specific harness config entries.

## dynobox@0.0.6 — 2026-05-02

### `dynobox`

- Fixed live progress rendering for multiline shell commands so spinner updates stay on one row.

## @dynobox/sdk@0.0.2 — 2026-05-02

### `@dynobox/sdk`

- Added assertion helpers for negative tool calls, artifacts, transcripts, final messages, and ordered tool sequences.
- Added `dyno` helpers for config-relative fixture paths and shell quoting.

## dynobox@0.0.5 — 2026-05-02

### `dynobox`

- Added rendering for artifact, transcript, final message, negative tool, and ordered sequence assertion results.

## dynobox@0.0.4 — 2026-05-01

### `dynobox`

- Bundled private runner and evaluator workspace packages into the CLI package so `dynobox` installs without unpublished internal dependencies.

## dynobox@0.0.3 — 2026-05-01

### `dynobox`

- Placeholder CLI with `dynobox run <config>` command.
- Local runner integration with Claude Code harness.
- Tool assertion evaluation via `tool.called()`.

## @dynobox/sdk@0.0.1 — 2026-05-01

### `@dynobox/sdk`

- Initial SDK with `defineConfig`, `defineScenario`, `tool`, and `http` helpers.
- IR compiler producing canonical Dynobox IR v0.1.
- Zod-based config validation.
