import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';

import {afterEach, describe, expect, it} from 'vitest';

import {
  AntigravityHarness,
  buildAntigravityArgs,
  parseAntigravityJson,
  parseAntigravityJsonLine,
  removeDynoboxProjectRecords,
} from './antigravity.js';
import type {HarnessRunOutput, ToolEvent} from './types.js';

const scratchRoots: string[] = [];

function createScratchRoot(): string {
  const scratchRoot = mkdtempSync(join(tmpdir(), 'dynobox-antigravity-test-'));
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

describe('AntigravityHarness', () => {
  it('has the antigravity harness id and agy executable', () => {
    const harness = new AntigravityHarness();

    expect(harness.id).toBe('antigravity');
    expect(harness.executable).toBe('agy');
  });

  it('captures a custom executable version once', async () => {
    const scratchRoot = createScratchRoot();
    const executable = join(scratchRoot, 'fake-agy');
    const probeLog = join(scratchRoot, 'version-probes.log');
    writeFileSync(
      executable,
      `#!/bin/sh
if [ "$1" = "--version" ]; then
  printf '%s\\n' '1.1.14'
  printf 'probe\\n' >> '${probeLog}'
  exit 0
fi
`,
      {mode: 0o755},
    );
    const harness = new AntigravityHarness({executable});

    await expect(
      Promise.all([harness.version(), harness.version()]),
    ).resolves.toEqual(['1.1.14', '1.1.14']);
    expect(readFileSync(probeLog, 'utf8')).toBe('probe\n');
  });

  it('builds isolated headless stream-json arguments', () => {
    expect(
      buildAntigravityArgs(
        '/tmp/work',
        'Say hello.',
        ['--effort', 'high'],
        'gemini-3.5-flash-medium',
      ),
    ).toEqual([
      '--new-project',
      '--add-dir',
      '/tmp/work',
      '-p',
      'Say hello.',
      '--output-format',
      'stream-json',
      '--print-timeout',
      '30m',
      '--model',
      'gemini-3.5-flash-medium',
      '--effort',
      'high',
    ]);
  });

  it('resumes a conversation instead of creating a project', () => {
    expect(
      buildAntigravityArgs(
        '/tmp/work',
        'Next.',
        [],
        undefined,
        undefined,
        undefined,
        {conversation: 'conversation-1'},
      ),
    ).toEqual([
      '--conversation',
      'conversation-1',
      '-p',
      'Next.',
      '--output-format',
      'stream-json',
      '--print-timeout',
      '30m',
    ]);
  });

  it('reports the conversation ID as the session ID', () => {
    const harness = new AntigravityHarness();
    const stdout = jsonl({event: 'init', conversation_id: 'conversation-1'});
    expect(
      harness.extractResult({
        exitCode: 0,
        durationMs: 1,
        stderr: '',
        stdout: stdout,
      }).sessionId,
    ).toBe('conversation-1');
    expect(
      harness.extractResult({
        ...{exitCode: 0, durationMs: 1, stderr: '', stdout: stdout},
        metadata: {antigravitySessionId: 'acp-1'},
      }).sessionId,
    ).toBe('acp-1');
  });

  it('skips all tool permissions only in dangerous mode', () => {
    expect(
      buildAntigravityArgs(
        '/tmp/work',
        'Run tests.',
        [],
        undefined,
        'dangerous',
      ),
    ).toEqual([
      '--new-project',
      '--add-dir',
      '/tmp/work',
      '-p',
      'Run tests.',
      '--output-format',
      'stream-json',
      '--print-timeout',
      '30m',
      '--dangerously-skip-permissions',
    ]);
  });

  it('maps a Dynobox timeout onto Antigravity print-timeout', () => {
    expect(
      buildAntigravityArgs(
        '/tmp/work',
        'Say hello.',
        [],
        undefined,
        undefined,
        90_000,
      ),
    ).toEqual([
      '--new-project',
      '--add-dir',
      '/tmp/work',
      '-p',
      'Say hello.',
      '--output-format',
      'stream-json',
      '--print-timeout',
      '90000ms',
    ]);
  });

  it('selects an owned project for an MCP mock run', () => {
    expect(
      buildAntigravityArgs(
        '/tmp/work',
        'Read the issue.',
        [],
        undefined,
        undefined,
        90_000,
        {project: 'owned-project-id'},
      ),
    ).toEqual([
      '--project',
      'owned-project-id',
      '-p',
      'Read the issue.',
      '--output-format',
      'stream-json',
      '--print-timeout',
      '90000ms',
    ]);
  });

  it('ignores stdin and emits completed tool events while streaming', async () => {
    const scratchRoot = createScratchRoot();
    const executable = join(scratchRoot, 'fake-agy');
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
{"event":"step_update","step_update":{"state":"ACTIVE","step_type":"tool","tool_name":"run_command","tool_info":{"name":"run_command","parameters":{"CommandLine":"pnpm test"}}}}
{"event":"step_update","step_update":{"state":"DONE","step_type":"tool","tool_name":"run_command","tool_info":{"name":"run_command","parameters":{"CommandLine":"pnpm test"},"output":"passed"}}}
JSONL
`,
      {mode: 0o755},
    );
    const toolEvents: ToolEvent[] = [];
    const output = await new AntigravityHarness({executable}).run({
      prompt: 'Run tests.',
      workDir: scratchRoot,
      // Project-record cleanup must not touch the real HOME.
      env: {HOME: scratchRoot},
      onToolEvent: (event) => toolEvents.push(event),
    });

    expect(output.exitCode).toBe(0);
    expect(readFileSync(stdinLog, 'utf8')).toBe('eof');
    expect(toolEvents).toEqual([
      {
        kind: 'shell',
        rawName: 'run_command',
        input: {CommandLine: 'pnpm test', command: 'pnpm test'},
        command: 'pnpm test',
        status: 'success',
        message: 'passed',
      },
    ]);
  });

  it('extracts the terminal response and canonical tool events', () => {
    const stdout = jsonl(
      {
        event: 'init',
        conversation_id: 'conversation-1',
        init: {cwd: '/tmp/work', permission_mode: 'request-review'},
      },
      {
        event: 'step_update',
        step_update: {
          state: 'DONE',
          step_type: 'tool',
          tool_name: 'write_to_file',
          tool_info: {
            name: 'write_to_file',
            parameters: {TargetFile: 'report.txt', CodeContent: 'done'},
            output: 'Wrote report.txt',
          },
        },
      },
      {
        event: 'step_update',
        step_update: {
          state: 'DONE',
          step_type: 'subagent',
          tool_name: 'invoke_subagent',
          subagent_info: {
            subagents: [{type_name: 'researcher', role: 'Find docs'}],
          },
        },
      },
      {
        event: 'result',
        result: {
          status: 'SUCCESS',
          response: 'Wrote report.txt\n',
          conversation_id: 'conversation-1',
        },
      },
    );
    const raw: HarnessRunOutput = {
      exitCode: 0,
      stdout,
      stderr: '',
      durationMs: 250,
    };

    const result = new AntigravityHarness().extractResult(raw);

    expect(result).toMatchObject({
      exitCode: 0,
      durationMs: 250,
      transcript: stdout,
      finalMessage: 'Wrote report.txt\n',
    });
    expect(result.toolEvents).toEqual([
      {
        kind: 'write_file',
        rawName: 'write_to_file',
        input: {TargetFile: 'report.txt', CodeContent: 'done'},
        status: 'success',
        message: 'Wrote report.txt',
      },
      {
        kind: 'task',
        rawName: 'invoke_subagent',
        input: {subagents: [{type_name: 'researcher', role: 'Find docs'}]},
        status: 'success',
      },
    ]);
  });

  it('normalizes Antigravity read_url_content Url parameter to top-level url', () => {
    const parsed = parseAntigravityJson(
      jsonl({
        event: 'step_update',
        step_update: {
          state: 'DONE',
          step_type: 'tool',
          tool_name: 'read_url_content',
          tool_info: {
            name: 'read_url_content',
            parameters: {Url: 'https://past.dev/SKILL.md'},
          },
        },
      }),
    );

    expect(parsed.toolEvents).toEqual([
      {
        kind: 'web_fetch',
        rawName: 'read_url_content',
        input: {
          Url: 'https://past.dev/SKILL.md',
          url: 'https://past.dev/SKILL.md',
        },
        status: 'success',
      },
    ]);
  });

  it('captures failed tools without failing a successful run', () => {
    const parsed = parseAntigravityJson(
      jsonl(
        {
          event: 'step_update',
          step_update: {
            state: 'ERROR',
            step_type: 'tool',
            tool_name: 'run_command',
            tool_info: {
              name: 'run_command',
              parameters: {CommandLine: 'git push'},
              error: {type: 'PERMISSION_DENIED', message: 'Requires approval'},
            },
          },
        },
        {
          event: 'result',
          result: {status: 'SUCCESS', response: 'The command was denied.'},
        },
      ),
    );

    expect(parsed.terminalFailure).toBe(false);
    expect(parsed.toolEvents).toEqual([
      {
        kind: 'shell',
        rawName: 'run_command',
        input: {CommandLine: 'git push', command: 'git push'},
        command: 'git push',
        status: 'failure',
        message: 'Requires approval',
      },
    ]);
  });

  it('fails a non-success result even when Antigravity exits 0', () => {
    const result = new AntigravityHarness().extractResult({
      exitCode: 0,
      stdout: jsonl({
        event: 'result',
        result: {
          status: 'ERROR',
          response: '',
          error: 'authentication required',
        },
      }),
      stderr: 'authentication required',
      durationMs: 50,
    });

    expect(result.exitCode).toBe(1);
    expect(result.finalMessage).toBeUndefined();
    expect(result.errorMessage).toBe('authentication required');
  });

  it('rejects malformed JSON with its line number', () => {
    expect(() => parseAntigravityJson('{not json}\n')).toThrow(
      'Failed to parse Antigravity JSON event 1',
    );
  });

  it('ignores non-tool step updates', () => {
    expect(
      parseAntigravityJsonLine(
        JSON.stringify({
          event: 'step_update',
          step_update: {
            state: 'DONE',
            step_type: 'agent_response',
            text_delta: 'Done.',
          },
        }),
      ).toolEvents,
    ).toEqual([]);
  });

  it('marks output as timedOut when Antigravity exits with a TIMEOUT result', async () => {
    const scratchRoot = createScratchRoot();
    const executable = join(scratchRoot, 'fake-agy');
    writeFileSync(
      executable,
      `#!/bin/sh
printf '%s\\n' '{"event":"result","result":{"status":"TIMEOUT","error":"print timeout exceeded"}}'
exit 1
`,
      {mode: 0o755},
    );
    const harness = new AntigravityHarness({executable});

    const output = await harness.run({
      prompt: 'Hang.',
      workDir: scratchRoot,
      env: {HOME: scratchRoot},
      timeoutMs: 5000,
    });

    expect(output.timedOut).toBe(true);
  });
});

describe('Antigravity ACP transcript', () => {
  const update = (value: Record<string, unknown>) => ({
    jsonrpc: '2.0',
    method: 'session/update',
    params: {sessionId: 'session', update: value},
  });
  const text = (value: string) =>
    update({
      sessionUpdate: 'agent_message_chunk',
      content: {type: 'text', text: value},
    });
  const call = update({
    sessionUpdate: 'tool_call',
    toolCallId: 'call-1',
    name: 'call_mcp_tool',
    rawInput: {
      ServerName: 'linear',
      ToolName: 'get_issue',
      Arguments: {id: '1'},
    },
    status: 'in_progress',
  });
  const done = (status = 'completed') =>
    update({
      sessionUpdate: 'tool_call_update',
      toolCallId: 'call-1',
      status,
      rawOutput: 'service response',
    });
  const end = (stopReason = 'end_turn') => ({
    jsonrpc: '2.0',
    id: 4,
    result: {stopReason},
  });

  it('joins final chunks and reconstructs partial tool updates once', () => {
    const parsed = parseAntigravityJson(
      jsonl(
        text('I will look it up.'),
        call,
        done(),
        done(),
        text('Found '),
        text('it.'),
        end(),
      ),
    );
    expect(parsed).toMatchObject({
      finalMessage: 'Found it.',
      terminalFailure: false,
    });
    expect(parsed.toolEvents).toEqual([
      {
        rawName: 'call_mcp_tool',
        kind: 'mcp',
        input: {
          ServerName: 'linear',
          ToolName: 'get_issue',
          Arguments: {id: '1'},
        },
        status: 'success',
        message: 'service response',
      },
    ]);
  });

  it('does not reuse earlier prose when the final turn contains only a tool', () => {
    const parsed = parseAntigravityJson(
      jsonl(text('Checking.'), call, done(), end()),
    );
    expect(parsed.finalMessage).toBeUndefined();
    expect(parsed.terminalFailure).toBe(false);
    expect(parsed.toolEvents).toHaveLength(1);
  });

  it('retains failed attempts without treating service text as a turn failure', () => {
    const parsed = parseAntigravityJson(
      jsonl(call, done('failed'), text('Done.'), end()),
    );
    expect(parsed.terminalFailure).toBe(false);
    expect(parsed.toolEvents[0]).toMatchObject({
      status: 'failure',
      message: 'service response',
    });
  });

  it.each(['cancelled', 'max_tokens', 'refusal'])(
    'rejects %s turns',
    (reason) => {
      expect(parseAntigravityJson(jsonl(end(reason)))).toMatchObject({
        terminalFailure: true,
      });
    },
  );

  it('rejects a finished turn with an open tool call', () => {
    expect(parseAntigravityJson(jsonl(call, end()))).toMatchObject({
      terminalFailure: true,
      errorMessage: 'Antigravity finished with incomplete tool calls.',
    });
  });

  it('reports native protocol errors', () => {
    expect(
      parseAntigravityJson(
        jsonl({
          jsonrpc: '2.0',
          id: 1,
          error: {code: -32000, message: 'Authentication required'},
        }),
      ),
    ).toMatchObject({
      terminalFailure: true,
      errorMessage: 'Authentication required',
    });
  });
});

describe('removeDynoboxProjectRecords', () => {
  it('removes old dynobox records and the work dir record, keeping others', async () => {
    const home = createScratchRoot();
    const projects = join(home, '.gemini', 'config', 'projects');
    mkdirSync(projects, {recursive: true});
    const workDir = join(home, 'dynobox-job-a');
    const record = (
      file: string,
      name: string,
      folder: string,
      old = false,
    ) => {
      const path = join(projects, file);
      writeFileSync(
        path,
        JSON.stringify({
          id: file,
          name,
          projectResources: {
            resources: [{folderUri: pathToFileURL(folder).href}],
          },
        }),
      );
      if (old) utimesSync(path, new Date(0), new Date(0));
    };
    record('old.json', 'dynobox-job-x', join(home, 'x'), true);
    record('own.json', 'dynobox-job-a', workDir);
    record('prefix.json', 'dynobox-job-ab', `${workDir}b`);
    record('recent.json', 'dynobox-job-y', join(home, 'y'));
    record(
      'mcp.json',
      'dynobox-0b8e6c2a-3f1d-4c5e-9a7b-1d2e3f4a5b6c',
      join(home, 'm'),
      true,
    );
    record('user.json', 'My project', join(home, 'user'), true);
    record('docs.json', 'dynobox-docs', join(home, 'dynobox-docs'), true);
    writeFileSync(join(projects, 'broken.json'), '{');

    await removeDynoboxProjectRecords(home, workDir);

    expect(readdirSync(projects).sort()).toEqual([
      'broken.json',
      'docs.json',
      'prefix.json',
      'recent.json',
      'user.json',
    ]);
  });

  it('ignores a missing HOME or projects directory', async () => {
    await removeDynoboxProjectRecords(undefined);
    await removeDynoboxProjectRecords(createScratchRoot());
  });
});
