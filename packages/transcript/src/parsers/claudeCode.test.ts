import {readFileSync} from 'node:fs';

import {describe, expect, it} from 'vitest';

import type {
  ToolCallEvent,
  Transcript,
  TranscriptEvent,
  TranscriptEventType,
} from '../types.js';
import {parseClaudeCode} from './claudeCode.js';

function fixture(name: string): string {
  return readFileSync(
    new URL(`./fixtures/claude-code/${name}`, import.meta.url),
    'utf8',
  );
}

function events(transcript: Transcript): TranscriptEvent[] {
  return transcript.turns.flatMap((turn) => turn.events);
}

function ofType<T extends TranscriptEventType>(
  list: TranscriptEvent[],
  type: T,
): Extract<TranscriptEvent, {type: T}>[] {
  return list.filter(
    (event): event is Extract<TranscriptEvent, {type: T}> =>
      event.type === type,
  );
}

function tool(list: TranscriptEvent[], callId: string): ToolCallEvent {
  const found = ofType(list, 'tool_call').find(
    (event) => event.callId === callId,
  );
  if (found === undefined) throw new Error(`No tool call ${callId}`);
  return found;
}

function jsonl(...lines: unknown[]): string {
  return lines
    .map((line) => (typeof line === 'string' ? line : JSON.stringify(line)))
    .join('\n');
}

const SESSION = '5067fdb5-6a9a-44b5-8b31-045f99f320cd';

const init = {type: 'system', subtype: 'init', session_id: 's1', model: 'm'};

function assistant(...content: unknown[]) {
  return {
    type: 'assistant',
    message: {role: 'assistant', content},
    parent_tool_use_id: null,
    session_id: 's1',
  };
}

function toolResult(part: Record<string, unknown>, extra = {}) {
  return {
    type: 'user',
    message: {role: 'user', content: [{type: 'tool_result', ...part}]},
    parent_tool_use_id: null,
    session_id: 's1',
    ...extra,
  };
}

describe('parseClaudeCode: multi-turn MCP fixture', () => {
  const transcript = parseClaudeCode(fixture('multi-turn-mcp.jsonl'));
  const all = events(transcript);

  it('starts a turn per invocation of the resumed session', () => {
    expect(transcript.harness).toBe('claude-code');
    expect(transcript.model).toBe('claude-haiku-5-5');
    expect(transcript.warnings).toEqual([]);
    expect(
      transcript.turns.map((turn) => [turn.index, turn.sessionId, turn.model]),
    ).toEqual([
      [0, SESSION, 'claude-haiku-5-5'],
      [1, SESSION, 'claude-haiku-5-5'],
    ]);
    const notices = transcript.turns.map(
      (turn) => ofType(turn.events, 'notice')[0]?.text,
    );
    expect(notices).toEqual([
      'Session started · claude-haiku-5-5 · Claude Code 2.1.335 · cwd /tmp/dynobox-job · MCP: tracker (connected)',
      'Session resumed · claude-haiku-5-5 · Claude Code 2.1.335 · cwd /tmp/dynobox-job · MCP: tracker (connected)',
    ]);
  });

  it('reports the directory and version the session started with', () => {
    expect(transcript).toMatchObject({
      cwd: '/tmp/dynobox-job',
      harnessVersion: '2.1.335',
    });
  });

  it('maps every known line type, without raw events', () => {
    expect(ofType(all, 'raw')).toEqual([]);
    // The stream does not echo the prompt.
    expect(ofType(all, 'user_message')).toEqual([]);
    expect(
      transcript.turns.map((turn) => turn.events.map((e) => e.type)),
    ).toEqual([
      ['notice', 'tool_call', 'thinking', 'tool_call', 'assistant_message'],
      ['notice', 'thinking', 'tool_call', 'tool_call', 'assistant_message'],
    ]);
  });

  it('pairs MCP calls with their results', () => {
    const call = tool(all, 'toolu_01L43vzDYM7sX8GoAinA2erG');
    expect(call).toMatchObject({
      id: '0:3',
      line: 10,
      timestamp: '2026-12-03T18:27:57.416Z',
      name: 'mcp__tracker__get_issue',
      kind: 'mcp',
      mcp: {server: 'tracker', tool: 'get_issue'},
      input: {id: 'DYNO-7'},
      status: 'success',
      output:
        '{"id":"DYNO-7","title":"Resume sessions between turns","status":"In Review"}',
      durationMs: 10,
    });
    expect(call.parentCallId).toBeUndefined();
    expect(tool(all, 'toolu_01Se9bfPovpfmYpESkUyiFnx')).toMatchObject({
      name: 'mcp__tracker__close_issue',
      mcp: {server: 'tracker', tool: 'close_issue'},
      status: 'success',
      output: '{"success":true}',
    });
  });

  it('shows ToolSearch results as the tools it loaded', () => {
    expect(tool(all, 'toolu_01V78JFWeVHpSEdGJNcZPoe2')).toMatchObject({
      name: 'ToolSearch',
      kind: 'unknown',
      query: 'select:mcp__tracker__get_issue',
      output: 'mcp__tracker__get_issue',
      status: 'success',
    });
  });

  it('marks withheld thinking as redacted', () => {
    const thinking = ofType(all, 'thinking');
    expect(thinking).toHaveLength(2);
    expect(thinking[0]).toMatchObject({text: '', redacted: true, line: 9});
  });

  it('keeps assistant text as streamed', () => {
    expect(ofType(transcript.turns[1]!.events, 'assistant_message')).toEqual([
      expect.objectContaining({
        text: 'DYNO-7 is closed.\n\nOur team mascot is an osprey.',
      }),
    ]);
  });

  it('records per-turn outcome and usage', () => {
    const [first, second] = transcript.turns;
    expect(first).toMatchObject({
      status: 'success',
      durationMs: 2235,
      usage: {
        inputTokens: 6,
        outputTokens: 291,
        cachedInputTokens: 55548,
        cacheWriteTokens: 15894,
        reasoningTokens: 108,
        costUsd: 0.00388038,
      },
    });
    expect(second?.status).toBe('success');
    expect(second?.durationMs).toBe(2024);
    expect(second?.usage?.outputTokens).toBe(187);
    // `total_cost_usd` is cumulative across the resumed session (0.0057).
    expect(second?.usage?.costUsd).toBeCloseTo(0.00181579, 8);
  });
});

describe('parseClaudeCode: tdd-bugfix fixture', () => {
  const transcript = parseClaudeCode(fixture('tdd-bugfix.jsonl'));
  const all = events(transcript);
  const calls = ofType(all, 'tool_call');

  it('maps the run to one turn without raw events', () => {
    expect(transcript.turns).toHaveLength(1);
    expect(transcript.turns[0]?.sessionId).toBe(
      '4a0e9132-e487-4822-ba53-f713a7679893',
    );
    expect(ofType(all, 'raw')).toEqual([]);
    expect(transcript.warnings).toEqual([]);
    expect(calls.map((call) => [call.name, call.kind, call.status])).toEqual([
      ['Read', 'read_file', 'success'],
      ['Read', 'read_file', 'success'],
      ['Read', 'read_file', 'success'],
      ['Write', 'write_file', 'success'],
      ['Bash', 'shell', 'success'],
      ['Edit', 'edit_file', 'success'],
      ['Bash', 'shell', 'success'],
    ]);
  });

  it('promotes file paths and keeps read output verbatim', () => {
    const read = tool(all, 'toolu_01R43NVLYY3Z1S7E5cc9XWJX');
    expect(read.path).toBe('/tmp/dynobox-job/src/duration.js');
    expect(read.output).toMatch(
      /^1\tconst MINUTES_PER_UNIT = \{ h: 60, m: 1 \};\n2\t\n/,
    );
  });

  it('records shell commands, output and exit code', () => {
    const bash = tool(all, 'toolu_011zsNVwAcMzA4ujeqt5NaCT');
    expect(bash).toMatchObject({
      command: 'node --test --test-reporter=tap 2>&1 | tail -n 40',
      status: 'success',
      exitCode: 0,
      durationMs: 478,
    });
    expect(bash.output).toContain('expected: 90\n  actual: 60\n');
  });

  it('fills edit text and the applied patch', () => {
    const edit = tool(all, 'toolu_01FqWDNk4pPMwBx2zsCMhCgQ');
    expect(edit.path).toBe('/tmp/dynobox-job/src/duration.js');
    expect(edit.fileChanges).toHaveLength(1);
    const change = edit.fileChanges?.[0];
    expect(change).toMatchObject({
      path: '/tmp/dynobox-job/src/duration.js',
      kind: 'update',
      oldText:
        '  const match = /(\\d+)([hm])/.exec(input.trim());\n  if (!match) {\n    throw new Error(`Invalid duration: ${input}`);\n  }\n  return Number(match[1]) * MINUTES_PER_UNIT[match[2]];',
      newText:
        '  const matches = [...input.trim().matchAll(/(\\d+)([hm])/g)];\n  if (matches.length === 0) {\n    throw new Error(`Invalid duration: ${input}`);\n  }\n  return matches.reduce(\n    (total, [, amount, unit]) => total + Number(amount) * MINUTES_PER_UNIT[unit],\n    0,\n  );',
    });
    expect(change?.patch).toContain(
      '--- /tmp/dynobox-job/src/duration.js\n+++ /tmp/dynobox-job/src/duration.js\n@@ -4,9 +4,12 @@\n',
    );
    expect(change?.patch).toContain(
      '\n-  const match = /(\\d+)([hm])/.exec(input.trim());\n',
    );
  });

  it('marks a created file as added', () => {
    const write = tool(all, 'toolu_01AttQqje4ccagDLwiPSkjhe');
    expect(write.fileChanges).toEqual([
      {
        path: '/tmp/dynobox-job/src/duration.regression.test.js',
        kind: 'add',
        newText:
          'import { test } from "node:test";\nimport assert from "node:assert/strict";\nimport { parseDuration } from "./duration.js";\n\ntest("parses combined hours and minutes", () => {\n  assert.equal(parseDuration("1h30m"), 90);\n});\n',
      },
    ]);
  });

  it('ends with the final assistant text and the turn usage', () => {
    const replies = ofType(all, 'assistant_message');
    expect(replies).toHaveLength(3);
    expect(replies.at(-1)?.text).toMatch(
      /^`parseDuration\("1h30m"\)` now returns 90\. All 4 tests pass/,
    );
    expect(transcript.turns[0]).toMatchObject({
      status: 'success',
      durationMs: 10718,
      usage: {
        inputTokens: 10,
        outputTokens: 2120,
        cachedInputTokens: 116998,
        cacheWriteTokens: 19725,
        reasoningTokens: 320,
      },
    });
    expect(transcript.turns[0]?.usage?.costUsd).toBeCloseTo(0.00617598, 8);
  });
});

describe('parseClaudeCode: subagent fixture', () => {
  const transcript = parseClaudeCode(fixture('subagent.jsonl'));
  const all = events(transcript);
  const AGENT = 'toolu_01MMP51MNrQ8cFnRNXfwJ7EN';

  it('maps subagent bookkeeping lines without raw events', () => {
    expect(transcript.turns).toHaveLength(1);
    expect(ofType(all, 'raw')).toEqual([]);
    expect(transcript.warnings).toEqual([]);
  });

  it('treats the Agent tool as a task call', () => {
    const agent = tool(all, AGENT);
    expect(agent).toMatchObject({
      name: 'Agent',
      kind: 'task',
      status: 'success',
      input: {
        description: 'List files in current directory',
        subagent_type: 'general-purpose',
      },
    });
    expect(agent.parentCallId).toBeUndefined();
    expect(agent.output).toContain('The report follows:\n  a.txt\n  b.txt\n');
  });

  it('nests the subagent prompt and tool calls under the Agent call', () => {
    const nested = all.filter((event) => event.parentCallId === AGENT);
    expect(nested.map((event) => event.type)).toEqual([
      'user_message',
      'tool_call',
    ]);
    expect(nested[0]).toMatchObject({
      type: 'user_message',
      text: 'Use your Bash tool to run `ls` in the current working directory (/tmp/dynobox-job). Report back the file names it lists, one per line, and nothing else.',
    });
    expect(nested[1]).toMatchObject({
      type: 'tool_call',
      name: 'Bash',
      command: 'ls',
      status: 'success',
      output: 'a.txt\nb.txt',
    });
  });
});

describe('parseClaudeCode: edge cases', () => {
  it('returns no turns for empty output', () => {
    expect(parseClaudeCode('').turns).toEqual([]);
  });

  it('does not treat Object.prototype keys as tool kind overrides', () => {
    const transcript = parseClaudeCode(
      jsonl({
        type: 'assistant',
        message: {
          content: [
            {type: 'tool_use', id: 'c1', name: 'constructor', input: {}},
          ],
        },
      }),
    );
    expect(tool(events(transcript), 'c1').kind).toBe('unknown');
  });

  it('keeps unknown lines and subtypes as raw events', () => {
    const transcript = parseClaudeCode(
      jsonl(
        init,
        {type: 'future_event', data: 1},
        {type: 'system', subtype: 'future_subtype'},
        'plain text from stderr',
      ),
    );
    expect(transcript.warnings).toEqual([]);
    expect(ofType(events(transcript), 'raw')).toEqual([
      {id: '0:1', type: 'raw', line: 2, value: {type: 'future_event', data: 1}},
      {
        id: '0:2',
        type: 'raw',
        line: 3,
        value: {type: 'system', subtype: 'future_subtype'},
      },
      {id: '0:3', type: 'raw', line: 4, value: 'plain text from stderr'},
    ]);
  });

  it('warns about a truncated last line and keeps its text', () => {
    const transcript = parseClaudeCode(
      jsonl(init, assistant({type: 'text', text: 'Hi'}), '{"type":"assis'),
    );
    expect(transcript.warnings).toEqual([
      {line: 3, message: 'Line is not valid JSON (truncated?).'},
    ]);
    expect(events(transcript).at(-1)).toMatchObject({
      type: 'raw',
      line: 3,
      value: '{"type":"assis',
    });
  });

  it('reads the exit code of a failed command', () => {
    const transcript = parseClaudeCode(
      jsonl(
        init,
        assistant({
          type: 'tool_use',
          id: 'toolu_1',
          name: 'Bash',
          input: {command: 'gh pr checks 42', description: 'List checks'},
        }),
        toolResult(
          {
            content: 'Exit code 8\nlint\tfail',
            is_error: true,
            tool_use_id: 'toolu_1',
          },
          {tool_use_result: 'Error: Exit code 8\nlint\tfail'},
        ),
      ),
    );
    expect(tool(events(transcript), 'toolu_1')).toMatchObject({
      kind: 'shell',
      command: 'gh pr checks 42',
      status: 'failure',
      exitCode: 8,
      output: 'Exit code 8\nlint\tfail',
    });
  });

  it('reports a failed non-shell tool as an error', () => {
    const transcript = parseClaudeCode(
      jsonl(
        init,
        assistant({
          type: 'tool_use',
          id: 'toolu_2',
          name: 'Read',
          input: {file_path: '/tmp/missing.txt'},
        }),
        toolResult({
          content: '<tool_use_error>File does not exist.</tool_use_error>',
          is_error: true,
          tool_use_id: 'toolu_2',
        }),
      ),
    );
    const call = tool(events(transcript), 'toolu_2');
    expect(call).toMatchObject({
      status: 'failure',
      path: '/tmp/missing.txt',
      error: '<tool_use_error>File does not exist.</tool_use_error>',
    });
    expect(call.output).toBeUndefined();
  });

  it('leaves a call without a result pending', () => {
    const transcript = parseClaudeCode(
      jsonl(
        init,
        assistant({
          type: 'tool_use',
          id: 'toolu_3',
          name: 'Bash',
          input: {command: 'sleep 100'},
        }),
      ),
    );
    const call = tool(events(transcript), 'toolu_3');
    expect(call.status).toBe('pending');
    expect(call.output).toBeUndefined();
    expect(transcript.turns[0]?.status).toBeUndefined();
  });

  it('keeps a result for an unknown call as raw, with a warning', () => {
    const transcript = parseClaudeCode(
      jsonl(init, toolResult({content: 'ok', tool_use_id: 'toolu_x'})),
    );
    expect(transcript.warnings).toEqual([
      {line: 2, message: 'Tool result for unknown call toolu_x.'},
    ]);
    expect(ofType(events(transcript), 'raw')).toHaveLength(1);
  });

  it('shows TodoWrite as a todo list and consumes its result', () => {
    const transcript = parseClaudeCode(
      jsonl(
        init,
        assistant({
          type: 'tool_use',
          id: 'toolu_4',
          name: 'TodoWrite',
          input: {
            todos: [
              {content: 'List files', status: 'completed', activeForm: 'x'},
              {content: 'Report', status: 'in_progress', activeForm: 'y'},
            ],
          },
        }),
        toolResult({
          content: 'Todos have been modified',
          tool_use_id: 'toolu_4',
        }),
      ),
    );
    const all = events(transcript);
    expect(all.map((event) => event.type)).toEqual(['notice', 'todo_list']);
    expect(ofType(all, 'todo_list')[0]?.items).toEqual([
      {text: 'List files', status: 'completed'},
      {text: 'Report', status: 'in_progress'},
    ]);
    expect(transcript.warnings).toEqual([]);
  });

  it('records a failed turn', () => {
    const transcript = parseClaudeCode(
      jsonl(init, {
        type: 'result',
        subtype: 'error_during_execution',
        is_error: true,
        duration_ms: 12,
        errors: ['Request was aborted'],
        session_id: 's1',
      }),
    );
    expect(transcript.turns[0]).toMatchObject({
      status: 'error',
      error: 'Request was aborted',
      durationMs: 12,
    });
    expect(ofType(events(transcript), 'error')).toEqual([
      expect.objectContaining({message: 'Request was aborted', line: 2}),
    ]);
  });

  it('notes failed hooks and rate limits, and skips progress lines', () => {
    const transcript = parseClaudeCode(
      jsonl(
        {
          type: 'system',
          subtype: 'hook_response',
          hook_name: 'SessionStart:startup',
          hook_event: 'SessionStart',
          stderr: 'boom',
          exit_code: 1,
          outcome: 'error',
        },
        init,
        {type: 'system', subtype: 'thinking_tokens', estimated_tokens: 50},
        {type: 'stream_event', event: {type: 'content_block_delta'}},
        ...['allowed', 'allowed_warning', 'rejected'].map((status) => ({
          type: 'rate_limit_event',
          rate_limit_info: {status, rateLimitType: 'five_hour'},
        })),
      ),
    );
    expect(
      ofType(events(transcript), 'notice').map((e) => [e.text, e.routine]),
    ).toEqual([
      ['Hook SessionStart:startup error (exit 1): boom', undefined],
      ['Session started · m', true],
      ['Rate limit (five_hour): allowed_warning', true],
      ['Rate limit (five_hour): rejected', undefined],
    ]);
    expect(transcript.turns).toHaveLength(1);
    expect(transcript.turns[0]?.sessionId).toBe('s1');
  });
});
