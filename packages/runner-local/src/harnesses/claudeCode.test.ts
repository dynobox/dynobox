import {mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';

import {afterEach, describe, expect, it} from 'vitest';

import {
  buildClaudeCodeArgs,
  ClaudeCodeHarness,
  createClaudeCodeLineParser,
  parseClaudeCodeStreamJson,
  parseClaudeCodeStreamJsonLine,
} from './claudeCode.js';
import type {HarnessRunOutput, ToolEvent} from './types.js';

const scratchRoots: string[] = [];

function createScratchRoot(): string {
  const scratchRoot = mkdtempSync(join(tmpdir(), 'dynobox-claude-test-'));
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

describe('ClaudeCodeHarness', () => {
  it('has the claude-code harness id', () => {
    expect(new ClaudeCodeHarness().id).toBe('claude-code');
  });

  it('captures a custom executable version once', async () => {
    const scratchRoot = createScratchRoot();
    const executable = join(scratchRoot, 'fake-claude');
    const probeLog = join(scratchRoot, 'version-probes.log');
    writeFileSync(
      executable,
      `#!/bin/sh
if [ "$1" = "--version" ]; then
  printf '%s\\n' '2.1.4 (Claude Code)'
  printf 'probe\\n' >> '${probeLog}'
  exit 0
fi
`,
      {mode: 0o755},
    );
    const harness = new ClaudeCodeHarness({executable});

    await expect(
      Promise.all([harness.version(), harness.version()]),
    ).resolves.toEqual(['2.1.4', '2.1.4']);
    expect(readFileSync(probeLog, 'utf8')).toBe('probe\n');
  });

  it('returns null for an unparsable executable version', async () => {
    const scratchRoot = createScratchRoot();
    const executable = join(scratchRoot, 'fake-claude');
    writeFileSync(
      executable,
      `#!/bin/sh
if [ "$1" = "--version" ]; then
  printf '%s\\n' 'version unknown'
  exit 0
fi
`,
      {mode: 0o755},
    );

    await expect(new ClaudeCodeHarness({executable}).version()).resolves.toBe(
      null,
    );
  });

  it('returns null when the executable is unavailable', async () => {
    const scratchRoot = createScratchRoot();

    await expect(
      new ClaudeCodeHarness({
        executable: join(scratchRoot, 'missing-claude'),
      }).version(),
    ).resolves.toBe(null);
  });

  it('builds non-interactive stream-json arguments', () => {
    expect(
      buildClaudeCodeArgs(
        'Say hello.',
        ['--permission-mode', 'plan'],
        'sonnet',
      ),
    ).toEqual([
      '-p',
      '--verbose',
      '--output-format',
      'stream-json',
      '--include-hook-events',
      '--model',
      'sonnet',
      '--permission-mode',
      'plan',
      '--',
      'Say hello.',
    ]);
  });

  it('adds bypass permissions only in dangerous permission mode', () => {
    expect(
      buildClaudeCodeArgs('Say hello.', [], undefined, 'dangerous'),
    ).toEqual([
      '-p',
      '--verbose',
      '--output-format',
      'stream-json',
      '--include-hook-events',
      '--permission-mode',
      'bypassPermissions',
      '--',
      'Say hello.',
    ]);
  });

  it('resumes a session by ID', () => {
    expect(
      buildClaudeCodeArgs('Next.', [], 'haiku', undefined, 'session-1'),
    ).toEqual([
      '-p',
      '--verbose',
      '--output-format',
      'stream-json',
      '--include-hook-events',
      '--resume',
      'session-1',
      '--model',
      'haiku',
      '--',
      'Next.',
    ]);
  });

  it('extractResult reports the session ID for resuming', () => {
    const result = new ClaudeCodeHarness().extractResult({
      exitCode: 0,
      durationMs: 1,
      stderr: '',
      stdout: jsonl(
        {type: 'system', subtype: 'init', session_id: 'session-1'},
        {type: 'result', result: 'Done.', session_id: 'session-1'},
      ),
    });

    expect(result.sessionId).toBe('session-1');
  });

  it('extractResult returns transcript, final message, and tool events', () => {
    const harness = new ClaudeCodeHarness();
    const stdout = jsonl(
      {
        hook_event_name: 'PreToolUse',
        tool_name: 'Bash',
        tool_input: {command: 'pnpm test'},
      },
      {
        type: 'result',
        result: 'Tests passed.',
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
        rawName: 'Bash',
        input: {command: 'pnpm test'},
        command: 'pnpm test',
      },
    ]);
  });

  it('ignores stdin and emits tool events while run streams stdout', async () => {
    const scratchRoot = createScratchRoot();
    const executable = join(scratchRoot, 'fake-claude');
    const stdinLog = join(scratchRoot, 'stdin.log');
    writeFileSync(
      executable,
      `#!/bin/sh
if IFS= read -r _; then
  printf 'input' > '${stdinLog}'
else
  printf 'eof' > '${stdinLog}'
fi
cat <<'JSONL'
{"hook_event_name":"PreToolUse","tool_name":"Bash","tool_input":{"command":"pnpm test"}}
{"type":"result","result":"Tests passed."}
JSONL
`,
      {mode: 0o755},
    );
    const harness = new ClaudeCodeHarness({executable});
    const toolEvents: ToolEvent[] = [];

    const result = await harness.run({
      prompt: 'Run tests.',
      workDir: scratchRoot,
      env: {},
      onToolEvent: (toolEvent) => toolEvents.push(toolEvent),
    });

    expect(result.exitCode).toBe(0);
    expect(readFileSync(stdinLog, 'utf8')).toBe('eof');
    expect(result.stdout).toContain('Tests passed.');
    expect(toolEvents).toEqual([
      {
        kind: 'shell',
        rawName: 'Bash',
        input: {command: 'pnpm test'},
        command: 'pnpm test',
      },
    ]);
  });
});

describe('parseClaudeCodeStreamJson', () => {
  it('extracts final message from a result event', () => {
    const parsed = parseClaudeCodeStreamJson(
      jsonl(
        {
          type: 'assistant',
          message: {content: [{type: 'text', text: 'Interim message.'}]},
        },
        {type: 'result', result: 'Final result.'},
      ),
    );

    expect(parsed.finalMessage).toBe('Final result.');
  });

  it('parses a single stream line for incremental consumers', () => {
    const parsed = parseClaudeCodeStreamJsonLine(
      JSON.stringify({
        hook_event_name: 'PreToolUse',
        tool_name: 'Bash',
        tool_input: {command: 'cat package.json'},
      }),
    );

    expect(parsed.toolEvents).toEqual([
      {
        kind: 'shell',
        rawName: 'Bash',
        input: {command: 'cat package.json'},
        command: 'cat package.json',
      },
    ]);
  });

  it('falls back to the last assistant text when no result event exists', () => {
    const parsed = parseClaudeCodeStreamJson(
      jsonl(
        {
          type: 'assistant',
          message: {content: [{type: 'text', text: 'First.'}]},
        },
        {
          type: 'assistant',
          message: {content: [{type: 'text', text: 'Second.'}]},
        },
      ),
    );

    expect(parsed.finalMessage).toBe('Second.');
  });

  it('preserves raw tool names and raw inputs', () => {
    const parsed = parseClaudeCodeStreamJson(
      jsonl({
        hook_event_name: 'PreToolUse',
        tool_name: 'Edit',
        tool_input: {file_path: 'src/index.ts', old_string: 'a'},
      }),
    );

    expect(parsed.toolEvents).toEqual([
      {
        kind: 'edit_file',
        rawName: 'Edit',
        input: {file_path: 'src/index.ts', old_string: 'a'},
      },
    ]);
  });

  it('normalizes representative Claude Code tool names', () => {
    const parsed = parseClaudeCodeStreamJson(
      jsonl(
        {
          hook_event_name: 'PreToolUse',
          tool_name: 'Bash',
          tool_input: {command: 'pnpm test'},
        },
        {
          hook_event_name: 'PreToolUse',
          tool_name: 'Edit',
          tool_input: {file_path: 'src/index.ts'},
        },
        {
          hook_event_name: 'PreToolUse',
          tool_name: 'MultiEdit',
          tool_input: {file_path: 'src/index.ts'},
        },
        {
          hook_event_name: 'PreToolUse',
          tool_name: 'mcp__github__search',
          tool_input: {query: 'dynobox'},
        },
        {
          hook_event_name: 'PreToolUse',
          tool_name: 'WebSearch',
          tool_input: {query: 'typescript'},
        },
        {
          hook_event_name: 'PreToolUse',
          tool_name: 'Skill',
          tool_input: {skill: 'show-me'},
        },
        {
          hook_event_name: 'PreToolUse',
          tool_name: 'UnexpectedTool',
          tool_input: {value: true},
        },
      ),
    );

    expect(parsed.toolEvents.map((event) => event.kind)).toEqual([
      'shell',
      'edit_file',
      'edit_file',
      'mcp',
      'web_search',
      'skill',
      'unknown',
    ]);
    expect(parsed.toolEvents.map((event) => event.rawName)).toEqual([
      'Bash',
      'Edit',
      'MultiEdit',
      'mcp__github__search',
      'WebSearch',
      'Skill',
      'UnexpectedTool',
    ]);
  });

  it('adds shell command text to shell events', () => {
    const parsed = parseClaudeCodeStreamJson(
      jsonl({
        hook_event_name: 'PreToolUse',
        tool_name: 'Bash',
        tool_input: {command: 'pnpm test'},
      }),
    );

    expect(parsed.toolEvents[0]).toMatchObject({
      kind: 'shell',
      command: 'pnpm test',
    });
  });

  it('extracts tool events from assistant tool_use stream content', () => {
    const parsed = parseClaudeCodeStreamJson(
      jsonl({
        type: 'assistant',
        message: {
          content: [
            {
              type: 'tool_use',
              id: 'toolu_123',
              name: 'Bash',
              input: {command: 'pwd', description: 'Print working directory'},
            },
          ],
        },
      }),
    );

    expect(parsed.toolEvents).toEqual([
      {
        kind: 'shell',
        rawName: 'Bash',
        input: {command: 'pwd', description: 'Print working directory'},
        command: 'pwd',
      },
    ]);
  });

  it('maps the Agent subagent tool to the task kind', () => {
    // Claude Code 2.1.335 names its subagent tool `Agent`; older versions
    // used `Task`. Both must satisfy `tool.called('task')`.
    const input = {
      description: 'List files in current directory',
      subagent_type: 'general-purpose',
      prompt: 'Run `ls` and report the file names.',
    };
    const parsed = parseClaudeCodeStreamJson(
      jsonl({
        type: 'assistant',
        message: {
          content: [
            {type: 'tool_use', id: 'toolu_1', name: 'Agent', input},
            {type: 'tool_use', id: 'toolu_2', name: 'Task', input},
          ],
        },
      }),
    );

    expect(
      parsed.toolEvents.map((event) => [event.rawName, event.kind]),
    ).toEqual([
      ['Agent', 'task'],
      ['Task', 'task'],
    ]);
  });

  it('sets status on post-use hook events', () => {
    const parsed = parseClaudeCodeStreamJson(
      jsonl(
        {
          hook_event_name: 'PostToolUse',
          tool_name: 'Bash',
          tool_input: {command: 'pnpm test'},
        },
        {
          hook_event_name: 'PostToolUseFailure',
          tool_name: 'Bash',
          tool_input: {command: 'pnpm build'},
          message: 'Permission denied',
        },
      ),
    );

    expect(parsed.toolEvents).toEqual([
      {
        kind: 'shell',
        rawName: 'Bash',
        input: {command: 'pnpm test'},
        status: 'success',
        command: 'pnpm test',
      },
      {
        kind: 'shell',
        rawName: 'Bash',
        input: {command: 'pnpm build'},
        status: 'failure',
        message: 'Permission denied',
        command: 'pnpm build',
      },
    ]);
  });

  it('sets the status of a tool_use event from its later tool_result', () => {
    const parsed = parseClaudeCodeStreamJson(
      jsonl(
        {
          type: 'assistant',
          message: {
            content: [
              {
                type: 'tool_use',
                id: 'toolu_fetch_ok',
                name: 'WebFetch',
                input: {url: 'https://past.dev/SKILL.md', prompt: 'Read it'},
              },
              {
                type: 'tool_use',
                id: 'toolu_fetch_bad',
                name: 'WebFetch',
                input: {url: 'https://past.dev/missing', prompt: 'Read it'},
              },
            ],
          },
        },
        {
          type: 'user',
          message: {
            role: 'user',
            content: [
              {
                type: 'tool_result',
                tool_use_id: 'toolu_fetch_ok',
                content: 'Fetched https://past.dev/SKILL.md (HTTP 200 OK)',
              },
              {
                type: 'tool_result',
                tool_use_id: 'toolu_fetch_bad',
                is_error: true,
                content: [
                  {type: 'text', text: 'Request failed with status code 404'},
                ],
              },
            ],
          },
        },
      ),
    );

    expect(parsed.toolEvents).toEqual([
      {
        kind: 'web_fetch',
        rawName: 'WebFetch',
        input: {url: 'https://past.dev/SKILL.md', prompt: 'Read it'},
        status: 'success',
      },
      {
        kind: 'web_fetch',
        rawName: 'WebFetch',
        input: {url: 'https://past.dev/missing', prompt: 'Read it'},
        status: 'failure',
        message: 'Request failed with status code 404',
      },
    ]);
  });

  it('keeps no status for a tool_use event with no tool_result', () => {
    const parsed = parseClaudeCodeStreamJson(
      jsonl(
        {
          type: 'assistant',
          message: {
            content: [
              {
                type: 'tool_use',
                id: 'toolu_1',
                name: 'Bash',
                input: {command: 'pwd'},
              },
            ],
          },
        },
        {
          type: 'user',
          message: {
            content: [
              {type: 'tool_result', tool_use_id: 'toolu_other', is_error: true},
            ],
          },
        },
      ),
    );

    expect(parsed.toolEvents).toHaveLength(1);
    expect(parsed.toolEvents[0]?.status).toBeUndefined();
  });

  it('extracts server_tool_use and mcp_tool_use blocks and pairs assistant tool results', () => {
    const parsed = parseClaudeCodeStreamJson(
      jsonl(
        {
          type: 'assistant',
          message: {
            content: [
              {
                type: 'server_tool_use',
                id: 'srvtoolu_1',
                name: 'web_search',
                input: {query: 'dynobox'},
              },
              {
                type: 'web_search_tool_result',
                tool_use_id: 'srvtoolu_1',
                content: [{type: 'web_search_result', title: 'Dynobox'}],
              },
              {
                type: 'server_tool_use',
                id: 'srvtoolu_2',
                name: 'web_fetch',
                input: {url: 'https://example.com'},
              },
              {
                type: 'web_fetch_tool_result',
                tool_use_id: 'srvtoolu_2',
                content: {
                  type: 'web_fetch_tool_result_error',
                  error_code: 'unavailable',
                },
              },
              {
                type: 'mcp_tool_use',
                id: 'mcptoolu_1',
                server_name: 'tracker',
                name: 'get_issue',
                input: {id: 'DYNO-1'},
              },
              {
                type: 'mcp_tool_result',
                tool_use_id: 'mcptoolu_1',
                is_error: false,
                content: [{type: 'text', text: '{"id":"DYNO-1"}'}],
              },
            ],
          },
        },
        {type: 'result', result: 'Done.'},
      ),
    );

    expect(parsed.toolEvents).toEqual([
      {
        kind: 'web_search',
        rawName: 'web_search',
        input: {query: 'dynobox'},
        status: 'success',
      },
      {
        kind: 'web_fetch',
        rawName: 'web_fetch',
        input: {url: 'https://example.com'},
        status: 'failure',
        message: 'unavailable',
      },
      {
        kind: 'mcp',
        rawName: 'get_issue',
        input: {id: 'DYNO-1'},
        status: 'success',
      },
    ]);
  });

  it('throws a clear error for malformed JSONL', () => {
    expect(() =>
      parseClaudeCodeStreamJson('{"type":"assistant"}\nnope'),
    ).toThrow(/Failed to parse Claude Code stream JSON line 2/);
  });
});

describe('createClaudeCodeLineParser', () => {
  it('sets the status on the event it returned for an earlier line', () => {
    const parseLine = createClaudeCodeLineParser();
    const [toolEvent] = parseLine(
      JSON.stringify({
        type: 'assistant',
        message: {
          content: [
            {
              type: 'tool_use',
              id: 'toolu_1',
              name: 'Bash',
              input: {command: 'pnpm build'},
            },
          ],
        },
      }),
    ).toolEvents;
    expect(toolEvent?.status).toBeUndefined();

    const resultLine = parseLine(
      JSON.stringify({
        type: 'user',
        message: {
          content: [
            {
              type: 'tool_result',
              tool_use_id: 'toolu_1',
              is_error: true,
              content: 'Exit code 1',
            },
          ],
        },
      }),
    );

    expect(resultLine.toolEvents).toEqual([]);
    expect(toolEvent).toMatchObject({
      status: 'failure',
      message: 'Exit code 1',
    });
  });

  it('pairs server_tool_use with a *_tool_result on a later assistant line', () => {
    const parseLine = createClaudeCodeLineParser();
    const [toolEvent] = parseLine(
      JSON.stringify({
        type: 'assistant',
        message: {
          content: [
            {
              type: 'server_tool_use',
              id: 'srvtoolu_1',
              name: 'web_search',
              input: {query: 'dynobox'},
            },
          ],
        },
      }),
    ).toolEvents;
    expect(toolEvent).toEqual({
      kind: 'web_search',
      rawName: 'web_search',
      input: {query: 'dynobox'},
    });

    const resultLine = parseLine(
      JSON.stringify({
        type: 'assistant',
        message: {
          content: [
            {
              type: 'web_search_tool_result',
              tool_use_id: 'srvtoolu_1',
              content: [{type: 'web_search_result', title: 'Dynobox'}],
            },
          ],
        },
      }),
    );

    expect(resultLine.toolEvents).toEqual([]);
    expect(toolEvent?.status).toBe('success');
  });
});
