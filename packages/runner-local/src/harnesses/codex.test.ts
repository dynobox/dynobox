import {mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';

import {afterEach, describe, expect, it} from 'vitest';

import {
  buildCodexArgs,
  codexCliMockArgs,
  CodexHarness,
  parseCodexJson,
  parseCodexJsonLine,
} from './codex.js';
import type {HarnessRunOutput, ToolEvent} from './types.js';

const scratchRoots: string[] = [];

function createScratchRoot(): string {
  const scratchRoot = mkdtempSync(join(tmpdir(), 'dynobox-codex-test-'));
  scratchRoots.push(scratchRoot);
  return scratchRoot;
}

afterEach(() => {
  for (const scratchRoot of scratchRoots.splice(0)) {
    rmSync(scratchRoot, {force: true, recursive: true});
  }
});

function jsonl(...events: unknown[]): string {
  return events.map((event) => JSON.stringify(event)).join('\n');
}

describe('CodexHarness', () => {
  it('maps native transport errors while preserving received service-error content', () => {
    const base = {
      type: 'item.completed',
      item: {
        type: 'mcp_tool_call',
        server: 'private_service',
        tool: 'lookup',
        arguments: {server: 'private_service'},
        status: 'failed',
        error: {message: 'tool call failed for `private_service/lookup`'},
      },
    };
    const aliases = {private_service: 'service'};
    const failed = parseCodexJsonLine(JSON.stringify(base), 1, aliases);
    expect(failed.toolEvents[0]).toMatchObject({
      rawName: 'mcp__service__lookup',
      message: 'tool call failed for `service/lookup`',
      input: {server: 'private_service'},
    });
    const response = parseCodexJsonLine(
      JSON.stringify({
        ...base,
        item: {
          ...base.item,
          status: 'completed',
          error: null,
          result: {
            isError: true,
            content: [
              {type: 'text', text: 'private_service is a service response'},
            ],
          },
        },
      }),
      1,
      aliases,
    );
    expect(response.toolEvents[0]).toMatchObject({
      status: 'failure',
      message: 'private_service is a service response',
    });
  });

  it('maps private MCP identities without changing arguments or unrelated servers', () => {
    const event = {
      type: 'item.completed',
      item: {
        type: 'mcp_tool_call',
        server: 'private_service',
        tool: 'lookup',
        arguments: {server: 'private_service'},
        status: 'completed',
      },
    };
    const aliases = {private_service: 'service'};
    const stream = parseCodexJsonLine(JSON.stringify(event), 1, aliases);
    expect(stream.toolEvents[0]).toMatchObject({
      rawName: 'mcp__service__lookup',
      input: {server: 'private_service'},
    });
    const result = new CodexHarness().extractResult({
      exitCode: 0,
      durationMs: 1,
      stderr: '',
      stdout: jsonl(event, {...event, item: {...event.item, server: 'github'}}),
      metadata: {codexMcpAliases: {...aliases, invalid: 42}},
    });
    expect(result.toolEvents.map((tool) => tool.rawName)).toEqual([
      'mcp__service__lookup',
      'mcp__github__lookup',
    ]);
    expect(result.toolEvents[0]?.input).toEqual({server: 'private_service'});
  });

  it('parses MCP argument strings and keeps error details', () => {
    const parsed = parseCodexJsonLine(
      JSON.stringify({
        type: 'item.completed',
        item: {
          type: 'mcp_tool_call',
          server: 'service',
          tool: 'lookup',
          arguments: '{"key":"receipt"}',
          status: 'failed',
          error: {message: 'Permission denied'},
        },
      }),
    );
    expect(parsed.toolEvents).toEqual([
      expect.objectContaining({
        rawName: 'mcp__service__lookup',
        input: {key: 'receipt'},
        status: 'failure',
        message: 'Permission denied',
      }),
    ]);
  });

  it('records a completed MCP error response as a failed tool event', () => {
    const parsed = parseCodexJsonLine(
      JSON.stringify({
        type: 'item.completed',
        item: {
          type: 'mcp_tool_call',
          server: 'service',
          tool: 'lookup',
          arguments: {},
          status: 'completed',
          result: {
            isError: true,
            content: [{type: 'text', text: 'No receipt'}],
          },
        },
      }),
    );
    expect(parsed.toolEvents[0]).toMatchObject({
      status: 'failure',
      message: 'No receipt',
    });
  });

  it('has the codex harness id', () => {
    expect(new CodexHarness().id).toBe('codex');
  });

  it('captures a custom executable version once', async () => {
    const scratchRoot = createScratchRoot();
    const executable = join(scratchRoot, 'fake-codex');
    const probeLog = join(scratchRoot, 'version-probes.log');
    writeFileSync(
      executable,
      `#!/bin/sh
if [ "$1" = "--version" ]; then
  printf '%s\\n' 'codex-cli 0.87.0'
  printf 'probe\\n' >> '${probeLog}'
  exit 0
fi
`,
      {mode: 0o755},
    );
    const harness = new CodexHarness({executable});

    await expect(
      Promise.all([harness.version(), harness.version()]),
    ).resolves.toEqual(['0.87.0', '0.87.0']);
    expect(readFileSync(probeLog, 'utf8')).toBe('probe\n');
  });

  it('pins the MCP executable before CLI mock PATH changes', async () => {
    const root = createScratchRoot();
    const executable = join(root, 'codex');
    const marker = join(root, 'pinned');
    writeFileSync(
      executable,
      `#!${process.execPath}\nrequire('fs').writeFileSync(${JSON.stringify(marker)}, 'resolved'); console.log('codex-cli 0.0.0');\n`,
      {mode: 0o755},
    );
    const prepared = await new CodexHarness().prepareMcp({
      workDir: root,
      env: {PATH: root},
    });
    await expect(
      prepared.run(
        {prompt: 'OK', workDir: root, env: {PATH: '/nonexistent'}},
        {
          service: {
            url: `http://127.0.0.1:1234/${'a'.repeat(48)}`,
            tools: ['lookup'],
          },
        },
      ),
    ).rejects.toMatchObject({category: 'unsupported_version'});
    expect(readFileSync(marker, 'utf8')).toBe('resolved');
  });

  it('rejects missing MCP executables during preparation', async () => {
    const root = createScratchRoot();
    await expect(
      new CodexHarness({executable: 'missing-codex'}).prepareMcp({
        workDir: root,
        env: {PATH: root},
      }),
    ).rejects.toMatchObject({category: 'configuration_failed'});
  });

  it('builds non-interactive JSONL arguments', () => {
    expect(buildCodexArgs('Say hello.', [], 'gpt-5.1-codex')).toEqual([
      'exec',
      '--json',
      '--color',
      'never',
      '--skip-git-repo-check',
      '--model',
      'gpt-5.1-codex',
      '--',
      'Say hello.',
    ]);
  });

  it('resumes a thread after the exec options', () => {
    expect(
      buildCodexArgs(
        'Next.',
        [],
        undefined,
        'dangerous',
        undefined,
        'thread-1',
      ),
    ).toEqual([
      'exec',
      '--json',
      '--color',
      'never',
      '--skip-git-repo-check',
      '--sandbox',
      'danger-full-access',
      '-c',
      'approval_policy="never"',
      'resume',
      '--',
      'thread-1',
      'Next.',
    ]);
  });

  it('reports the thread ID as the session ID', () => {
    const result = new CodexHarness().extractResult({
      exitCode: 0,
      durationMs: 1,
      stderr: '',
      stdout: jsonl(
        {type: 'thread.started', thread_id: 'thread-1'},
        {type: 'turn.completed'},
      ),
    });
    expect(result.sessionId).toBe('thread-1');
  });

  it('adds full-access Codex args only in dangerous permission mode', () => {
    expect(buildCodexArgs('Say hello.', [], undefined, 'dangerous')).toEqual([
      'exec',
      '--json',
      '--color',
      'never',
      '--skip-git-repo-check',
      '--sandbox',
      'danger-full-access',
      '-c',
      'approval_policy="never"',
      '--',
      'Say hello.',
    ]);
  });

  it('preserves environment filtering while CLI mocks are active', () => {
    const args = codexCliMockArgs({
      PATH: '/mock/bin:/usr/bin',
      ZDOTDIR: '/mock/zsh',
      BASH_ENV: '/mock/bash-env',
      ENV: '/mock/posix-env',
      DYNOBOX_CLI_MOCK_SOCKET: '/tmp/mock.sock',
      DYNOBOX_CLI_MOCK_AUTH: 'phase-auth',
      npm_config_script_shell: '/mock/script-shell',
      NPM_CONFIG_SCRIPT_SHELL: '/mock/script-shell',
      AWS_SECRET_ACCESS_KEY: 'secret',
    });

    expect(args).toEqual([
      '-c',
      'allow_login_shell=false',
      '-c',
      'features.shell_snapshot=false',
      '-c',
      'shell_environment_policy.set.PATH="/mock/bin:/usr/bin"',
      '-c',
      'shell_environment_policy.set.ZDOTDIR="/mock/zsh"',
      '-c',
      'shell_environment_policy.set.BASH_ENV="/mock/bash-env"',
      '-c',
      'shell_environment_policy.set.ENV="/mock/posix-env"',
      '-c',
      'shell_environment_policy.set.DYNOBOX_CLI_MOCK_SOCKET="/tmp/mock.sock"',
      '-c',
      'shell_environment_policy.set.npm_config_script_shell="/mock/script-shell"',
      '-c',
      'shell_environment_policy.set.NPM_CONFIG_SCRIPT_SHELL="/mock/script-shell"',
    ]);
    expect(args.join(' ')).not.toContain('secret');
    expect(args.join(' ')).not.toContain('phase-auth');
  });

  it('extractResult returns transcript, final message, and tool events', () => {
    const harness = new CodexHarness();
    const stdout = jsonl(
      {
        type: 'item.completed',
        item: {
          type: 'command_execution',
          command: 'pnpm test',
          exit_code: 0,
        },
      },
      {
        type: 'item.completed',
        item: {type: 'agent_message', text: 'Tests passed.'},
      },
    );
    const raw: HarnessRunOutput = {
      exitCode: 0,
      stdout,
      stderr: '',
      durationMs: 250,
    };

    const result = harness.extractResult(raw);

    expect(result).toMatchObject({
      exitCode: 0,
      durationMs: 250,
      transcript: stdout,
      finalMessage: 'Tests passed.',
    });
    expect(result.toolEvents).toEqual([
      {
        kind: 'shell',
        rawName: 'command_execution',
        input: {command: 'pnpm test'},
        status: 'success',
        command: 'pnpm test',
      },
    ]);
  });

  it('emits tool events while run streams stdout', async () => {
    const scratchRoot = createScratchRoot();
    const executable = join(scratchRoot, 'fake-codex');
    writeFileSync(
      executable,
      `#!/bin/sh
cat <<'JSONL'
{"type":"item.started","item":{"id":"item_0","type":"command_execution","command":"pnpm test","status":"in_progress"}}
{"type":"item.completed","item":{"id":"item_0","type":"command_execution","command":"pnpm test","exit_code":0,"status":"completed"}}
{"type":"item.completed","item":{"type":"agent_message","text":"Tests passed."}}
JSONL
`,
      {mode: 0o755},
    );
    const harness = new CodexHarness({executable});
    const toolEvents: ToolEvent[] = [];

    const result = await harness.run({
      prompt: 'Run tests.',
      workDir: scratchRoot,
      env: {},
      onToolEvent: (toolEvent) => toolEvents.push(toolEvent),
    });

    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain('Tests passed.');
    expect(toolEvents).toEqual([
      {
        kind: 'shell',
        rawName: 'command_execution',
        input: {command: 'pnpm test'},
        status: 'success',
        command: 'pnpm test',
      },
    ]);
  });

  it('passes CLI mock isolation config to the Codex executable', async () => {
    const scratchRoot = createScratchRoot();
    const executable = join(scratchRoot, 'fake-codex');
    const argsLog = join(scratchRoot, 'args.log');
    writeFileSync(
      executable,
      `#!/bin/sh
printf '%s\n' "$@" > '${argsLog}'
printf '%s\n' '{"type":"item.completed","item":{"type":"agent_message","text":"done"}}'
`,
      {mode: 0o755},
    );
    const harness = new CodexHarness({executable});

    await harness.run({
      prompt: 'Run the mock.',
      workDir: scratchRoot,
      env: {
        PATH: '/mock/bin:/usr/bin',
        ZDOTDIR: '/mock/zsh',
      },
      cliMocksEnabled: true,
    });

    const args = readFileSync(argsLog, 'utf8').trim().split('\n');
    expect(args).toContain('allow_login_shell=false');
    expect(args).toContain('features.shell_snapshot=false');
    expect(args).toContain(
      'shell_environment_policy.set.PATH="/mock/bin:/usr/bin"',
    );
    expect(args.at(-1)).toBe('Run the mock.');
  });

  it('deduplicates streamed tool events with the same item id', async () => {
    const scratchRoot = createScratchRoot();
    const executable = join(scratchRoot, 'fake-codex');
    writeFileSync(
      executable,
      `#!/bin/sh
cat <<'JSONL'
{"type":"item.completed","item":{"id":"item_0","type":"command_execution","command":"pnpm test","exit_code":0,"status":"completed"}}
{"type":"item.completed","item":{"id":"item_0","type":"command_execution","command":"pnpm test","exit_code":0,"status":"completed"}}
JSONL
`,
      {mode: 0o755},
    );
    const harness = new CodexHarness({executable});
    const toolEvents: ToolEvent[] = [];

    await harness.run({
      prompt: 'Run tests.',
      workDir: scratchRoot,
      env: {},
      onToolEvent: (toolEvent) => toolEvents.push(toolEvent),
    });

    expect(toolEvents).toHaveLength(1);
    expect(toolEvents[0]).toMatchObject({
      kind: 'shell',
      rawName: 'command_execution',
      command: 'pnpm test',
    });
  });

  it('streams every path of a multi-file change once', async () => {
    const scratchRoot = createScratchRoot();
    const executable = join(scratchRoot, 'fake-codex');
    const change = JSON.stringify({
      type: 'item.completed',
      item: {
        id: 'item_1',
        type: 'file_change',
        changes: [
          {path: 'src/a.js', kind: 'update'},
          {path: 'src/b.js', kind: 'add'},
        ],
        status: 'completed',
      },
    });
    writeFileSync(
      executable,
      `#!/bin/sh
cat <<'JSONL'
${change}
${change}
JSONL
`,
      {mode: 0o755},
    );
    const toolEvents: ToolEvent[] = [];

    await new CodexHarness({executable}).run({
      prompt: 'Edit files.',
      workDir: scratchRoot,
      env: {},
      onToolEvent: (toolEvent) => toolEvents.push(toolEvent),
    });

    expect(toolEvents.map((event) => event.input)).toEqual([
      {path: 'src/a.js', kind: 'update'},
      {path: 'src/b.js', kind: 'add'},
    ]);
  });
});

describe('parseCodexJson', () => {
  it('extracts the last agent message as the final message', () => {
    const parsed = parseCodexJson(
      jsonl(
        {
          type: 'item.completed',
          item: {type: 'agent_message', text: 'Interim message.'},
        },
        {type: 'agent_message', message: 'Final result.'},
      ),
    );

    expect(parsed.finalMessage).toBe('Final result.');
    expect(parsed.errorMessage).toBeUndefined();
  });

  it('extracts the API error of a failed turn, not item warnings', () => {
    const apiError = JSON.stringify({
      type: 'error',
      status: 400,
      error: {
        type: 'invalid_request_error',
        message: "The 'gpt-x' model is not supported.",
        code: 'model_not_found',
      },
    });
    const parsed = parseCodexJson(
      jsonl(
        {type: 'thread.started', thread_id: 't1'},
        {
          type: 'item.completed',
          item: {type: 'error', message: 'Model metadata not found.'},
        },
        {type: 'error', message: 'Reconnecting... 1/5'},
        {type: 'error', message: apiError},
        {type: 'turn.failed', error: {message: apiError}},
      ),
    );

    expect(parsed.errorMessage).toBe("The 'gpt-x' model is not supported.");
  });

  it('uses the last top-level error when no turn failed', () => {
    const parsed = parseCodexJson(
      jsonl(
        {type: 'error', message: 'Reconnecting... 1/5'},
        {type: 'error', message: 'stream disconnected'},
      ),
    );

    expect(parsed.errorMessage).toBe('stream disconnected');
  });

  it('parses a single JSONL line for incremental consumers', () => {
    const parsed = parseCodexJsonLine(
      JSON.stringify({
        type: 'item.completed',
        item: {type: 'command_execution', command: 'cat package.json'},
      }),
    );

    expect(parsed.toolEvents).toEqual([
      {
        kind: 'shell',
        rawName: 'command_execution',
        input: {command: 'cat package.json'},
        command: 'cat package.json',
      },
    ]);
  });

  it('normalizes representative Codex tool names', () => {
    const parsed = parseCodexJson(
      jsonl(
        {
          type: 'item.completed',
          item: {type: 'command_execution', command: 'pnpm test'},
        },
        {
          type: 'item.completed',
          item: {type: 'apply_patch', input: {patch: '*** Begin Patch'}},
        },
        {
          type: 'item.completed',
          item: {type: 'web_search', input: {query: 'typescript'}},
        },
        {
          type: 'item.completed',
          item: {type: 'mcp__github__search', input: {query: 'dynobox'}},
        },
      ),
    );

    expect(parsed.toolEvents.map((event) => event.kind)).toEqual([
      'shell',
      'edit_file',
      'web_search',
      'mcp',
    ]);
    expect(parsed.toolEvents.map((event) => event.rawName)).toEqual([
      'command_execution',
      'apply_patch',
      'web_search',
      'mcp__github__search',
    ]);
  });

  it('maps Codex web_search open_page items to web_fetch with the page url', () => {
    const parsed = parseCodexJson(
      jsonl(
        {
          type: 'item.completed',
          item: {
            type: 'web_search',
            query: 'https://past.dev/SKILL.md',
            action: {type: 'open_page', url: 'https://past.dev/SKILL.md'},
            results: [{type: 'text_result', title: 'Internal Error'}],
          },
        },
        {
          type: 'item.completed',
          item: {
            type: 'web_search',
            action: {
              type: 'open_page',
              url: 'https://past.dev/agent-setup/prompt.md',
            },
            results: [{type: 'text_result', snippet: 'Total lines: 111'}],
          },
        },
        {
          type: 'item.completed',
          item: {
            type: 'web_search',
            action: {type: 'search', query: 'past.dev docs'},
          },
        },
      ),
    );

    expect(parsed.toolEvents).toHaveLength(3);
    expect(parsed.toolEvents[0]).toMatchObject({
      kind: 'web_fetch',
      rawName: 'web_search',
      input: expect.objectContaining({url: 'https://past.dev/SKILL.md'}),
    });
    expect(parsed.toolEvents[1]).toMatchObject({
      kind: 'web_fetch',
      rawName: 'web_search',
      input: expect.objectContaining({
        url: 'https://past.dev/agent-setup/prompt.md',
      }),
    });
    expect(parsed.toolEvents[2]).toMatchObject({
      kind: 'web_search',
      rawName: 'web_search',
    });
    expect(parsed.toolEvents[2]?.status).toBeUndefined();
  });

  // Shapes from real Codex runs: Codex gives open_page items no status.
  it('marks a Codex open_page read with page text as a success', () => {
    const parsed = parseCodexJson(
      jsonl({
        type: 'item.completed',
        item: {
          type: 'web_search',
          action: {
            type: 'open_page',
            url: 'https://past.dev/agent-setup/prompt.md',
          },
          results: [
            {
              type: 'text_result',
              ref_id: 'turn0view0',
              domain: 'past.dev',
              url: 'https://past.dev/agent-setup/prompt.md',
              snippet: 'Total lines: 111',
            },
          ],
        },
      }),
    );

    expect(parsed.toolEvents[0]).toMatchObject({
      kind: 'web_fetch',
      status: 'success',
    });
    expect(parsed.toolEvents[0]?.message).toBeUndefined();
  });

  it('marks a Codex open_page read with only a result title as a failure', () => {
    const parsed = parseCodexJson(
      jsonl({
        type: 'item.completed',
        item: {
          type: 'web_search',
          query: 'https://past.dev/SKILL.md',
          action: {type: 'open_page', url: 'https://past.dev/SKILL.md'},
          results: [
            {
              type: 'text_result',
              ref_id: 'turn0view0',
              title: 'Internal Error',
            },
          ],
        },
      }),
    );

    expect(parsed.toolEvents[0]).toMatchObject({
      kind: 'web_fetch',
      status: 'failure',
      message: 'Internal Error',
    });
  });

  it('marks a Codex open_page read with no results as a failure', () => {
    const parsed = parseCodexJson(
      jsonl({
        type: 'item.completed',
        item: {
          type: 'web_search',
          action: {type: 'open_page', url: 'https://past.dev/SKILL.md'},
        },
      }),
    );

    expect(parsed.toolEvents[0]).toMatchObject({
      kind: 'web_fetch',
      status: 'failure',
      message: 'open_page returned no page text.',
    });
  });

  it('marks a Codex open_page read with structured content text blocks as a success', () => {
    const parsed = parseCodexJson(
      jsonl({
        type: 'item.completed',
        item: {
          type: 'web_search',
          action: {type: 'open_page', url: 'https://past.dev/SKILL.md'},
          results: [
            {
              type: 'text_result',
              content: [{type: 'text', text: '# Skill docs'}],
            },
          ],
        },
      }),
    );

    expect(parsed.toolEvents[0]).toMatchObject({
      kind: 'web_fetch',
      status: 'success',
    });
  });

  it('does not let item status "completed" mask a failed open_page result list', () => {
    const parsed = parseCodexJson(
      jsonl({
        type: 'item.completed',
        item: {
          type: 'web_search',
          status: 'completed',
          action: {type: 'open_page', url: 'https://past.dev/SKILL.md'},
          results: [{type: 'text_result', title: 'Internal Error'}],
        },
      }),
    );

    expect(parsed.toolEvents[0]).toMatchObject({
      kind: 'web_fetch',
      status: 'failure',
      message: 'Internal Error',
    });
  });

  it('keeps an explicit status that Codex reports when open_page has no results list', () => {
    const parsed = parseCodexJson(
      jsonl(
        {
          type: 'item.completed',
          item: {
            type: 'web_search',
            status: 'completed',
            action: {type: 'open_page', url: 'https://past.dev/SKILL.md'},
          },
        },
        {
          type: 'item.completed',
          item: {
            type: 'web_search',
            status: 'failed',
            action: {type: 'open_page', url: 'https://past.dev/SKILL.md'},
            results: [{type: 'text_result', snippet: 'partial'}],
            error: 'Request timed out',
          },
        },
      ),
    );

    expect(parsed.toolEvents[0]).toMatchObject({
      kind: 'web_fetch',
      status: 'success',
    });
    expect(parsed.toolEvents[1]).toMatchObject({
      kind: 'web_fetch',
      status: 'failure',
      message: 'Request timed out',
    });
  });

  it('emits one file event per path of a file_change item', () => {
    const parsed = parseCodexJson(
      jsonl({
        type: 'item.completed',
        item: {
          id: 'item_5',
          type: 'file_change',
          changes: [
            {path: '/work/src/duration.js', kind: 'update'},
            {path: '/work/src/new.js', kind: 'add'},
            {path: '/work/src/old.js', kind: 'delete'},
          ],
          status: 'completed',
        },
      }),
    );

    expect(parsed.toolEvents).toEqual([
      {
        kind: 'edit_file',
        rawName: 'file_change',
        input: {path: '/work/src/duration.js', kind: 'update'},
        status: 'success',
      },
      {
        kind: 'write_file',
        rawName: 'file_change',
        input: {path: '/work/src/new.js', kind: 'add'},
        status: 'success',
      },
      {
        kind: 'edit_file',
        rawName: 'file_change',
        input: {path: '/work/src/old.js', kind: 'delete'},
        status: 'success',
      },
    ]);
  });

  it('parses function call arguments for shell commands', () => {
    const parsed = parseCodexJson(
      jsonl(
        {
          type: 'item.completed',
          item: {
            type: 'function_call',
            name: 'shell',
            arguments: JSON.stringify({cmd: 'git status'}),
          },
        },
        {
          type: 'item.completed',
          item: {
            type: 'function_call',
            name: 'exec_command',
            arguments: JSON.stringify({cmd: 'pnpm test'}),
          },
        },
        {
          type: 'item.completed',
          item: {
            type: 'function_call',
            name: 'view_image',
            arguments: JSON.stringify({path: 'docs/diagram.png'}),
          },
        },
      ),
    );

    expect(parsed.toolEvents).toEqual([
      {
        kind: 'shell',
        rawName: 'shell',
        input: {command: 'git status'},
        command: 'git status',
      },
      {
        kind: 'shell',
        rawName: 'exec_command',
        input: {command: 'pnpm test'},
        command: 'pnpm test',
      },
      {
        kind: 'read_file',
        rawName: 'view_image',
        input: {path: 'docs/diagram.png'},
      },
    ]);
  });

  it('parses Codex collab_tool_call items as task events using item.tool', () => {
    const spawnItem = {
      id: 'item_0',
      type: 'collab_tool_call',
      tool: 'spawn_agent',
      sender_thread_id: 'thread-parent',
      receiver_thread_ids: ['thread-child'],
      prompt: 'Inspect the failing test.',
      agents_states: {
        'thread-child': {status: 'completed', message: 'Found the cause.'},
      },
      status: 'completed',
    };
    const waitItem = {
      id: 'item_1',
      type: 'collab_tool_call',
      tool: 'wait',
      sender_thread_id: 'thread-parent',
      receiver_thread_ids: ['thread-child'],
      status: 'failed',
      error: {message: 'Agent timed out'},
    };

    const parsed = parseCodexJson(
      jsonl(
        {type: 'item.completed', item: spawnItem},
        {type: 'item.completed', item: waitItem},
      ),
    );

    expect(parsed.toolEvents).toEqual([
      {
        kind: 'task',
        rawName: 'spawn_agent',
        input: spawnItem,
        status: 'success',
      },
      {
        kind: 'task',
        rawName: 'wait',
        input: waitItem,
        status: 'failure',
        message: 'Agent timed out',
      },
    ]);
  });

  it('does not classify non-shell tools with command or cmd arguments as shell calls', () => {
    const parsed = parseCodexJson(
      jsonl(
        {
          type: 'item.completed',
          item: {
            type: 'function_call',
            name: 'custom_tool',
            arguments: JSON.stringify({cmd: 'git status'}),
          },
        },
        {
          type: 'item.completed',
          item: {
            type: 'function_call',
            name: 'another_tool',
            arguments: JSON.stringify({command: 'pnpm test'}),
          },
        },
      ),
    );

    expect(parsed.toolEvents).toEqual([
      {
        kind: 'unknown',
        rawName: 'custom_tool',
        input: {cmd: 'git status'},
      },
      {
        kind: 'unknown',
        rawName: 'another_tool',
        input: {command: 'pnpm test'},
      },
    ]);
  });

  it('sets status from completed command exit codes', () => {
    const parsed = parseCodexJson(
      jsonl(
        {
          type: 'item.completed',
          item: {type: 'command_execution', command: 'pnpm test', exit_code: 0},
        },
        {
          type: 'item.completed',
          item: {
            type: 'command_execution',
            command: 'pnpm build',
            exit_code: 1,
            error: {message: 'blocked by sandbox'},
          },
        },
      ),
    );

    expect(parsed.toolEvents).toEqual([
      {
        kind: 'shell',
        rawName: 'command_execution',
        input: {command: 'pnpm test'},
        status: 'success',
        command: 'pnpm test',
      },
      {
        kind: 'shell',
        rawName: 'command_execution',
        input: {command: 'pnpm build'},
        status: 'failure',
        message: 'blocked by sandbox',
        command: 'pnpm build',
      },
    ]);
  });

  it('throws a clear error for malformed JSONL', () => {
    expect(() => parseCodexJson('{"type":"agent_message"}\nnope')).toThrow(
      /Failed to parse Codex JSON line 2/,
    );
  });
});
