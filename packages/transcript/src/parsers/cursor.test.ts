import {readFileSync} from 'node:fs';

import {describe, expect, it} from 'vitest';

import type {
  ToolCallEvent,
  Transcript,
  TranscriptEvent,
  TranscriptEventType,
} from '../types.js';
import {parseCursor} from './cursor.js';

function fixture(name: string): string {
  return readFileSync(
    new URL(`./fixtures/cursor/${name}`, import.meta.url),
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

function toolNamed(list: TranscriptEvent[], name: string): ToolCallEvent[] {
  return ofType(list, 'tool_call').filter((event) => event.name === name);
}

function jsonl(...lines: unknown[]): string {
  return lines
    .map((line) => (typeof line === 'string' ? line : JSON.stringify(line)))
    .join('\n');
}

const SESSION = 'af9acd97-7857-4466-831c-b8ed15f37244';

const init = {
  type: 'system',
  subtype: 'init',
  session_id: 's1',
  model: 'Composer 2.5',
};

function toolCall(
  subtype: 'started' | 'completed',
  callId: string,
  call: Record<string, unknown>,
) {
  return {
    type: 'tool_call',
    subtype,
    call_id: callId,
    tool_call: {...call, toolCallId: callId},
    session_id: 's1',
  };
}

describe('parseCursor: multi-turn MCP fixture', () => {
  const transcript = parseCursor(fixture('multi-turn-mcp.jsonl'));
  const all = events(transcript);

  it('starts a turn per invocation of the resumed session', () => {
    expect(transcript.harness).toBe('cursor');
    expect(transcript.model).toBe('Composer 2.5');
    expect(transcript.cwd).toBe('/tmp/dynobox-job');
    expect(transcript.warnings).toEqual([]);
    expect(
      transcript.turns.map((turn) => [turn.index, turn.sessionId, turn.model]),
    ).toEqual([
      [0, SESSION, 'Composer 2.5'],
      [1, SESSION, 'Composer 2.5'],
    ]);
    expect(
      transcript.turns.map((turn) => ofType(turn.events, 'notice')[0]?.text),
    ).toEqual([
      'Session started · Composer 2.5 · cwd /tmp/dynobox-job',
      'Session resumed · Composer 2.5 · cwd /tmp/dynobox-job',
    ]);
    expect(ofType(all, 'notice').every((event) => event.routine)).toBe(true);
  });

  it('maps every known line type, without raw events', () => {
    expect(ofType(all, 'raw')).toEqual([]);
    expect(
      transcript.turns.map((turn) => turn.events.map((e) => e.type)),
    ).toEqual([
      [
        'notice',
        'user_message',
        'thinking',
        'assistant_message',
        'tool_call',
        'thinking',
        'tool_call',
        'thinking',
        'assistant_message',
      ],
      [
        'notice',
        'user_message',
        'thinking',
        'tool_call',
        'tool_call',
        'thinking',
        'assistant_message',
      ],
    ]);
  });

  it('includes the prompt of each turn', () => {
    expect(ofType(all, 'user_message').map((event) => event.text)).toEqual([
      'Our team mascot is an osprey. Use the tracker MCP get_issue tool to read DYNO-7 and tell me its status. Do not close it yet. Ask me whether to close it, then stop and wait.',
      'Yes, close DYNO-7 with the close_issue tool. Then remind me, in one word, what our team mascot is.',
    ]);
  });

  it('merges thinking deltas into one event per block', () => {
    const thinking = ofType(transcript.turns[0]!.events, 'thinking');
    expect(thinking.map((event) => event.text)).toEqual([
      'The user wants me to use the tracker MCP get_issue tool to read issue DYNO-7 and tell them its status.\n\nI will ask whether to close the issue and then stop and wait.\n\nI am checking the get_issue tool schema.',
      'I have the schema - I need to pass id: "DYNO-7"',
      'I got the issue. Status is "In Review".\n\nThe title is "Resume sessions between turns".\n\nI will ask whether to close the issue, then stop and wait.',
    ]);
    expect(thinking[0]).toMatchObject({
      line: 3,
      timestamp: '2026-12-03T18:27:59.541Z',
    });
    expect(thinking[0]?.redacted).toBeUndefined();
  });

  it('names MCP calls by the mock server Dynobox registered', () => {
    const [getIssue] = toolNamed(all, 'mcp__tracker__get_issue');
    expect(getIssue).toMatchObject({
      callId:
        'call-13314091-5b6d-41c2-81e9-2fa7c72f0352-composer_call_jTlp3aWy\nfc_01093d42-38bb-902f-80d8-b4c218b84c2b_0',
      kind: 'mcp',
      mcp: {server: 'tracker', tool: 'get_issue'},
      input: {id: 'DYNO-7'},
      status: 'success',
      output:
        '{"id":"DYNO-7","title":"Resume sessions between turns","status":"In Review"}',
      durationMs: 159,
      line: 15,
    });
    const [closeIssue] = toolNamed(all, 'mcp__tracker__close_issue');
    expect(closeIssue).toMatchObject({
      mcp: {server: 'tracker', tool: 'close_issue'},
      input: {id: 'DYNO-7'},
      status: 'success',
      output: '{"success":true}',
    });
  });

  it('keeps MCP schema lookups apart from MCP calls', () => {
    const lookups = toolNamed(all, 'getMcpTools');
    expect(lookups).toHaveLength(2);
    expect(lookups[0]?.kind).toBe('unknown');
    expect(lookups[0]?.mcp).toBeUndefined();
    expect(lookups[0]?.status).toBe('success');
    expect(lookups[0]?.output).toContain('"tool":"get_issue"');
  });

  it('records the final reply, outcome and usage of each turn', () => {
    expect(
      ofType(transcript.turns[1]!.events, 'assistant_message').at(-1)?.text,
    ).toBe('DYNO-7 is closed.\n\n**Osprey**');
    expect(
      transcript.turns.map((turn) => [turn.status, turn.durationMs]),
    ).toEqual([
      ['success', 6827],
      ['success', 3006],
    ]);
    expect(transcript.turns[0]?.usage).toEqual({
      inputTokens: 8392,
      outputTokens: 281,
      cachedInputTokens: 29760,
      cacheWriteTokens: 0,
    });
  });
});

describe('parseCursor: tdd-bugfix fixture', () => {
  const transcript = parseCursor(fixture('tdd-bugfix.jsonl'));
  const all = events(transcript);
  const calls = ofType(all, 'tool_call');

  it('maps the run to one turn without raw events', () => {
    expect(transcript.turns).toHaveLength(1);
    expect(transcript.turns[0]?.sessionId).toBe(
      '9327dd65-47a2-44ee-9a59-690a4815f3e1',
    );
    expect(ofType(all, 'raw')).toEqual([]);
    expect(transcript.warnings).toEqual([]);
    expect(ofType(all, 'thinking')).toHaveLength(5);
    expect(calls.map((call) => [call.name, call.kind, call.status])).toEqual([
      ['read', 'read_file', 'success'],
      ['read', 'read_file', 'success'],
      ['glob', 'search_files', 'success'],
      ['read', 'read_file', 'success'],
      ['glob', 'search_files', 'success'],
      ['edit', 'edit_file', 'success'],
      ['shell', 'shell', 'failure'],
      ['edit', 'edit_file', 'success'],
      ['shell', 'shell', 'success'],
    ]);
  });

  it('records shell commands, output and exit codes', () => {
    const [red, green] = toolNamed(all, 'shell');
    expect(red).toMatchObject({
      command: 'cd /tmp/dynobox-job && node --test --test-reporter=tap 2>&1',
      status: 'failure',
      exitCode: 1,
      durationMs: 957,
    });
    expect(red?.output).toMatch(
      /^TAP version 13\n# Subtest: parses composite hour and minute duration\nnot ok 1 /,
    );
    expect(red?.error).toBeUndefined();
    expect(green).toMatchObject({status: 'success', exitCode: 0});
    expect(green?.output).toContain('# pass 4\n# fail 0\n');
  });

  it('promotes glob patterns and lists matched files', () => {
    expect(toolNamed(all, 'glob')[0]).toMatchObject({
      query: '**/*duration*',
      path: '/tmp/dynobox-job',
      output: 'src/duration.test.js\nsrc/duration.js',
    });
  });

  it('records file reads', () => {
    const read = toolNamed(all, 'read').find(
      (call) => call.path === '/tmp/dynobox-job/src/duration.js',
    );
    expect(read?.output).toMatch(
      /^const MINUTES_PER_UNIT = \{ h: 60, m: 1 \};\n\n\/\*\*\n/,
    );
  });

  it('fills file changes from the edit result', () => {
    const [create, update] = toolNamed(all, 'edit');
    expect(create?.fileChanges).toEqual([
      {
        path: '/tmp/dynobox-job/src/duration.regression.test.js',
        kind: 'add',
        newText:
          'import { test } from "node:test";\nimport assert from "node:assert/strict";\nimport { parseDuration } from "./duration.js";\n\ntest("parses composite hour and minute duration", () => {\n  assert.equal(parseDuration("1h30m"), 90);\n});',
        patch: expect.stringMatching(
          /^--- \/dev\/null\n\+\+\+ b\/\/tmp\/dynobox-job\/src\/duration\.regression\.test\.js\n@@ -1,0 \+1,7 @@\n/,
        ) as string,
      },
    ]);
    expect(update?.path).toBe('/tmp/dynobox-job/src/duration.js');
    const change = update?.fileChanges?.[0];
    expect(change?.kind).toBe('update');
    expect(change?.oldText).toContain(
      '  const match = /(\\d+)([hm])/.exec(input.trim());\n',
    );
    expect(change?.newText).toContain(
      '  let total = 0;\n  let match;\n  let found = false;\n',
    );
    expect(change?.patch).toContain(
      '@@ -4,9 +4,17 @@\n  * Parses a duration like "2h", "45m" or "1h30m" into minutes.\n',
    );
  });

  it('ends with the final reply and the turn usage', () => {
    const replies = ofType(all, 'assistant_message');
    expect(replies).toHaveLength(4);
    expect(replies[0]?.text).toBe(
      'Following the TDD skill and inspecting the duration parsing code and tests.\n\n\n',
    );
    expect(replies.at(-1)?.text).toMatch(/^## Cause\n\n`parseDuration` used/);
    expect(transcript.turns[0]).toMatchObject({
      status: 'success',
      durationMs: 8936,
      usage: {
        inputTokens: 10940,
        outputTokens: 1424,
        cachedInputTokens: 60416,
        cacheWriteTokens: 0,
      },
    });
  });
});

describe('parseCursor: ask-question fixture', () => {
  const transcript = parseCursor(fixture('ask-question.jsonl'));
  const all = events(transcript);

  it('folds the question interaction into the askQuestion call', () => {
    expect(ofType(all, 'raw')).toEqual([]);
    expect(ofType(all, 'notice')).toHaveLength(2);
    expect(toolNamed(all, 'askQuestion')).toEqual([
      expect.objectContaining({
        kind: 'unknown',
        status: 'failure',
        error:
          'Questions skipped by the user, continue with the information you already have',
        input: expect.objectContaining({title: 'App config format'}) as object,
      }),
    ]);
  });

  it('records the file written in the second turn', () => {
    const [write] = toolNamed(transcript.turns[1]!.events, 'edit');
    expect(write?.fileChanges).toEqual([
      expect.objectContaining({
        path: '/tmp/dynobox-job/config.yaml',
        kind: 'add',
        newText: 'name: dyno',
      }),
    ]);
  });
});

describe('parseCursor: edge cases', () => {
  it('returns no turns for empty output', () => {
    expect(parseCursor('').turns).toEqual([]);
  });

  it('keeps unknown lines as raw events', () => {
    const transcript = parseCursor(
      jsonl(init, {type: 'future_event', data: 1}, 'plain text'),
    );
    expect(transcript.warnings).toEqual([]);
    expect(ofType(events(transcript), 'raw')).toEqual([
      {id: '0:1', type: 'raw', line: 2, value: {type: 'future_event', data: 1}},
      {id: '0:2', type: 'raw', line: 3, value: 'plain text'},
    ]);
  });

  it('warns about a truncated last line and keeps its text', () => {
    const transcript = parseCursor(jsonl(init, '{"type":"tool_call","sub'));
    expect(transcript.warnings).toEqual([
      {line: 2, message: 'Line is not valid JSON (truncated?).'},
    ]);
    expect(events(transcript).at(-1)).toMatchObject({
      type: 'raw',
      value: '{"type":"tool_call","sub',
    });
  });

  it('leaves a call without a completion pending', () => {
    const transcript = parseCursor(
      jsonl(
        init,
        toolCall('started', 'c1', {
          shellToolCall: {args: {command: 'sleep 100'}},
        }),
      ),
    );
    expect(toolNamed(events(transcript), 'shell')).toEqual([
      expect.objectContaining({
        callId: 'c1',
        command: 'sleep 100',
        status: 'pending',
      }),
    ]);
  });

  it('shows fetched pages as text and drops approved interactions', () => {
    const query = {
      id: 0,
      webFetchRequestQuery: {args: {url: 'https://past.dev/SKILL.md'}},
    };
    const transcript = parseCursor(
      jsonl(
        init,
        {
          type: 'interaction_query',
          subtype: 'request',
          query_type: 'webFetchRequestQuery',
          query,
        },
        {
          type: 'interaction_query',
          subtype: 'response',
          query_type: 'webFetchRequestQuery',
          response: {id: 0, webFetchRequestResponse: {approved: {}}},
        },
        toolCall('completed', 'c3', {
          webFetchToolCall: {
            args: {url: 'https://past.dev/SKILL.md'},
            result: {
              success: {
                url: 'https://past.dev/SKILL.md',
                markdown: '# Set up\n\nStep 1',
              },
            },
          },
        }),
        {
          type: 'interaction_query',
          subtype: 'response',
          query_type: 'webFetchRequestQuery',
          response: {
            id: 1,
            webFetchRequestResponse: {rejected: {reason: 'blocked host'}},
          },
        },
      ),
    );
    const list = events(transcript);
    expect(toolNamed(list, 'webFetch')).toEqual([
      expect.objectContaining({output: '# Set up\n\nStep 1'}),
    ]);
    expect(ofType(list, 'notice').map((event) => event.text)).toEqual([
      'Session started · Composer 2.5',
      'Interaction response: webFetchRequestQuery (blocked host)',
    ]);
  });

  it('reports a failed tool and a completion without a start', () => {
    const transcript = parseCursor(
      jsonl(
        init,
        toolCall('completed', 'c2', {
          readToolCall: {
            args: {path: '/tmp/missing.txt'},
            result: {error: {errorMessage: 'File not found'}},
          },
        }),
      ),
    );
    expect(toolNamed(events(transcript), 'read')).toEqual([
      expect.objectContaining({
        path: '/tmp/missing.txt',
        status: 'failure',
        error: 'File not found',
      }),
    ]);
  });

  it('joins adjacent assistant segments into one message', () => {
    const transcript = parseCursor(
      jsonl(
        init,
        {type: 'assistant', message: {content: [{type: 'text', text: 'A'}]}},
        {type: 'assistant', message: {content: [{type: 'text', text: 'B'}]}},
        {type: 'thinking', subtype: 'delta', text: 'hm'},
        {type: 'assistant', message: {content: [{type: 'text', text: 'C'}]}},
      ),
    );
    expect(
      events(transcript)
        .slice(1)
        .map((event) => ('text' in event ? event.text : event.type)),
    ).toEqual(['AB', 'hm', 'C']);
  });

  it('shows todo updates as a todo list', () => {
    const transcript = parseCursor(
      jsonl(
        init,
        toolCall('started', 'c3', {
          updateTodosToolCall: {
            args: {
              todos: [
                {
                  id: '1',
                  content: 'Write test',
                  status: 'TODO_STATUS_COMPLETED',
                },
                {
                  id: '2',
                  content: 'Fix bug',
                  status: 'TODO_STATUS_IN_PROGRESS',
                },
              ],
              merge: false,
            },
          },
        }),
      ),
    );
    expect(ofType(events(transcript), 'todo_list')[0]?.items).toEqual([
      {text: 'Write test', status: 'completed'},
      {text: 'Fix bug', status: 'in_progress'},
    ]);
  });

  it('records a failed turn', () => {
    const transcript = parseCursor(
      jsonl(init, {
        type: 'result',
        subtype: 'error',
        is_error: true,
        result: 'Model unavailable',
        duration_ms: 40,
      }),
    );
    expect(transcript.turns[0]).toMatchObject({
      status: 'error',
      error: 'Model unavailable',
      durationMs: 40,
    });
    expect(ofType(events(transcript), 'error')[0]?.message).toBe(
      'Model unavailable',
    );
  });
});
