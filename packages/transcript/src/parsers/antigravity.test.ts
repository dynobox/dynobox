import {readFileSync} from 'node:fs';

import {describe, expect, it} from 'vitest';

import type {ToolCallEvent, Transcript} from '../types.js';
import {parseAntigravity} from './antigravity.js';

function fixture(name: string): string {
  return readFileSync(
    new URL(`./fixtures/antigravity/${name}`, import.meta.url),
    'utf8',
  );
}

function jsonl(...values: unknown[]): string {
  return values.map((value) => JSON.stringify(value)).join('\n');
}

function events(transcript: Transcript) {
  return transcript.turns.flatMap((turn) => turn.events);
}

function tools(transcript: Transcript): ToolCallEvent[] {
  return events(transcript).filter(
    (event): event is ToolCallEvent => event.type === 'tool_call',
  );
}

/** `result.response` of each turn, as the CLI reported it. */
function responses(raw: string): string[] {
  return raw
    .split('\n')
    .filter(Boolean)
    .map(
      (line) =>
        JSON.parse(line) as {event?: string; result?: {response?: string}},
    )
    .filter((value) => value.event === 'result')
    .map((value) => value.result?.response ?? '');
}

const INIT = {
  event: 'init',
  conversation_id: 'c1',
  init: {model: 'gemini-4-hydrogen-low', cwd: '/tmp/w', tools: []},
};

function step(fields: Record<string, unknown>) {
  return {
    event: 'step_update',
    step_update: {conversation_id: 'c1', ...fields},
  };
}

function update(update: Record<string, unknown>) {
  return {
    jsonrpc: '2.0',
    method: 'session/update',
    params: {sessionId: 's1', update},
  };
}

const INITIALIZE = {
  jsonrpc: '2.0',
  result: {protocolVersion: 1, agentCapabilities: {}},
  id: 0,
};

describe('parseAntigravity', () => {
  describe('stream-json multi-turn fixture', () => {
    const raw = fixture('multi-turn-persona.jsonl');
    const transcript = parseAntigravity(raw);
    const [first, second] = transcript.turns;

    it('starts a turn at each init of the resumed conversation', () => {
      expect(transcript.model).toBe('gemini-4-hydrogen-low');
      expect(transcript.cwd).toBe('/tmp/dynobox-job');
      expect(transcript.turns).toHaveLength(2);
      for (const turn of transcript.turns)
        expect(turn).toMatchObject({
          sessionId: '9467af9b-a03e-4e59-91d4-d7cbcb016b9b',
          model: 'gemini-4-hydrogen-low',
          status: 'success',
        });
    });

    it('merges text deltas into one message per step', () => {
      expect(first?.events.map((event) => event.type)).toEqual([
        'thinking',
        'raw',
        'thinking',
        'assistant_message',
      ]);
      expect(second?.events.map((event) => event.type)).toEqual([
        'thinking',
        'tool_call',
        'thinking',
        'tool_call',
        'thinking',
        'assistant_message',
      ]);
      const replies = events(transcript)
        .filter((event) => event.type === 'assistant_message')
        .map((event) => event.text);
      expect(replies).toEqual(responses(raw));
      expect(first?.events[3]).toMatchObject({line: 5});
    });

    it('marks reasoning as withheld and keeps the untyped step raw', () => {
      expect(first?.events[0]).toEqual({
        id: '0:0',
        type: 'thinking',
        line: 3,
        text: '',
        redacted: true,
      });
      expect(first?.events[1]).toMatchObject({
        type: 'raw',
        value: {step_update: {step_type: 'unknown', step_index: 2}},
      });
    });

    it('pairs tool steps and reads the exit code from the output', () => {
      const [write, run] = tools(transcript);
      expect(write).toMatchObject({
        name: 'write_file',
        kind: 'write_file',
        path: '/tmp/dynobox-job/hello.py',
        input: {Path: '/tmp/dynobox-job/hello.py'},
        status: 'success',
        durationMs: 974,
        // The stream carries the path, not the written content.
        fileChanges: [{path: '/tmp/dynobox-job/hello.py', kind: 'unknown'}],
      });
      expect(run).toMatchObject({
        name: 'run_command',
        kind: 'shell',
        command: 'python3 hello.py',
        status: 'success',
        exitCode: 0,
        output: expect.stringMatching(/Command output:\nhi from codex\r\n$/),
      });
    });

    it('reports per-turn usage, not the conversation totals', () => {
      expect(first).toMatchObject({
        usage: {
          inputTokens: 12778,
          outputTokens: 209,
          cachedInputTokens: 8441,
          reasoningTokens: 137,
        },
        durationMs: 4382,
      });
      // The second result reports 19629 input tokens since the first turn.
      expect(second).toMatchObject({
        usage: {
          inputTokens: 6851,
          outputTokens: 351,
          cachedInputTokens: 26856,
          reasoningTokens: 140,
        },
        durationMs: 8281,
      });
    });
  });

  describe('stream-json tool-heavy fixture', () => {
    const raw = fixture('tdd-bugfix.jsonl');
    const transcript = parseAntigravity(raw);
    const [turn] = transcript.turns;
    const calls = tools(transcript);

    it('keeps every known line out of raw events', () => {
      expect(transcript.turns).toHaveLength(1);
      expect(events(transcript).some((event) => event.type === 'raw')).toBe(
        false,
      );
      expect(transcript.warnings).toEqual([]);
      expect(turn?.events.at(-1)).toMatchObject({
        type: 'assistant_message',
        text: responses(raw)[0],
      });
    });

    it('promotes paths, commands and exit codes', () => {
      expect(calls.map((call) => call.name)).toEqual([
        'read_file',
        'read_file',
        'write_file',
        'run_command',
        'edit_file',
        'run_command',
      ]);
      expect(calls[1]).toMatchObject({
        kind: 'read_file',
        path: '/tmp/dynobox-job/src/duration.js',
        // The stream reports a summary, not the file contents.
        output: '12 lines, 332 bytes',
      });
      expect(calls[3]).toMatchObject({
        command: 'node --test --test-reporter=tap',
        // A failing command is still a completed step.
        status: 'success',
        exitCode: 1,
        output: expect.stringContaining('not ok 1 - parseDuration regression'),
        durationMs: 1320,
      });
      expect(calls[4]).toMatchObject({
        kind: 'edit_file',
        fileChanges: [
          {path: '/tmp/dynobox-job/src/duration.js', kind: 'update'},
        ],
      });
      expect(calls[5]).toMatchObject({exitCode: 0});
    });

    it('takes a first turn usage from the result', () => {
      expect(turn).toMatchObject({
        status: 'success',
        durationMs: 21880,
        usage: {
          inputTokens: 24698,
          outputTokens: 1271,
          cachedInputTokens: 52627,
          reasoningTokens: 315,
        },
      });
    });
  });

  describe('ACP multi-turn MCP fixture', () => {
    const transcript = parseAntigravity(fixture('multi-turn-mcp-acp.jsonl'));
    const [first, second] = transcript.turns;

    it('starts a turn at each initialize response', () => {
      expect(transcript.turns).toHaveLength(2);
      for (const turn of transcript.turns)
        expect(turn).toMatchObject({
          sessionId: '1c6d20c0-03f5-4df2-8c02-2cefb39b189a',
          // Set by session/set_model, not the session's default model.
          model: 'gemini-4-hydrogen-low',
          status: 'success',
        });
      expect(events(transcript).some((event) => event.type === 'raw')).toBe(
        false,
      );
    });

    it('names the MCP server and tool of call_mcp_tool', () => {
      const [schemaRead, getIssue] = tools(transcript);
      expect(schemaRead).toMatchObject({
        name: 'read_file',
        kind: 'read_file',
        path: expect.stringMatching(/\/mcp\/tracker\/get_issue\.json$/),
        status: 'success',
      });
      expect(getIssue).toMatchObject({
        callId: 'call_18274300964619165359',
        name: 'call_mcp_tool',
        kind: 'mcp',
        mcp: {server: 'tracker', tool: 'get_issue'},
        status: 'success',
        output:
          '{"id":"DYNO-7","title":"Resume sessions between turns","status":"In Review"}',
      });
      // The MCP tool's own arguments, without the call_mcp_tool wrapper.
      expect(getIssue?.input).toEqual({id: 'DYNO-7'});
    });

    it('merges message chunks and notes the session title once', () => {
      expect(first?.events.map((event) => event.type)).toEqual([
        'notice',
        'tool_call',
        'tool_call',
        'assistant_message',
      ]);
      expect(first?.events[0]).toMatchObject({
        text: 'Session: Check Osprey Tracker Issue DYNO-7',
      });
      expect(first?.events.at(-1)).toMatchObject({
        text: 'Issue `DYNO-7` ("Resume sessions between turns") currently has status **In Review**.\n\nWould you like me to close it?',
      });
      expect(second?.events.map((event) => event.type)).toEqual([
        'tool_call',
        'tool_call',
        'assistant_message',
      ]);
    });

    it('reports usage from the prompt result', () => {
      expect(second?.usage).toEqual({
        inputTokens: 15831,
        outputTokens: 252,
        cachedInputTokens: 18789,
        cacheWriteTokens: 0,
        reasoningTokens: 142,
      });
    });
  });

  it('returns no turns for empty output', () => {
    expect(parseAntigravity('')).toEqual({
      harness: 'antigravity',
      turns: [],
      warnings: [],
    });
  });

  it('keeps unknown events raw and warns on a truncated line', () => {
    const transcript = parseAntigravity(
      `${jsonl(INIT, {event: 'future', x: 1})}\n{"event":"step_upd`,
    );

    expect(transcript.turns[0]?.events).toEqual([
      {type: 'raw', line: 2, value: {event: 'future', x: 1}, id: '0:0'},
      {type: 'raw', line: 3, value: '{"event":"step_upd', id: '0:1'},
    ]);
    expect(transcript.warnings).toEqual([
      {line: 3, message: 'Truncated or invalid JSON line.'},
    ]);
  });

  it('marks a failed tool step with its error', () => {
    const [tool] = tools(
      parseAntigravity(
        jsonl(
          INIT,
          step({
            step_index: 1,
            state: 'ERROR',
            step_type: 'tool',
            tool_name: 'run_command',
            tool_info: {
              name: 'run_command',
              parameters: {CommandLine: 'git push'},
              error: {type: 'PERMISSION_DENIED', message: 'Requires approval'},
            },
          }),
        ),
      ),
    );

    expect(tool).toMatchObject({
      command: 'git push',
      status: 'failure',
      error: 'Requires approval',
    });
  });

  it('leaves a tool step without DONE pending', () => {
    const transcript = parseAntigravity(
      jsonl(
        INIT,
        step({
          step_index: 1,
          state: 'ACTIVE',
          step_type: 'tool',
          tool_name: 'view_file',
          tool_info: {name: 'view_file', parameters: {AbsolutePath: '/a.txt'}},
        }),
      ),
    );

    expect(tools(transcript)).toMatchObject([
      {name: 'view_file', kind: 'read_file', path: '/a.txt', status: 'pending'},
    ]);
  });

  it('reports a failed run and falls back to the result response', () => {
    const transcript = parseAntigravity(
      jsonl(INIT, {
        event: 'result',
        result: {
          status: 'TIMEOUT',
          response: 'Partial answer.',
          error: 'print timeout exceeded',
          num_turns: 1,
        },
      }),
    );

    expect(transcript.turns[0]).toMatchObject({
      status: 'error',
      error: 'print timeout exceeded',
      events: [
        {type: 'error', message: 'print timeout exceeded'},
        {type: 'assistant_message', text: 'Partial answer.'},
      ],
    });
  });

  it('unwraps call_mcp_tool steps to the MCP tool arguments', () => {
    const [tool] = tools(
      parseAntigravity(
        jsonl(
          INIT,
          step({
            step_index: 1,
            state: 'DONE',
            step_type: 'tool',
            tool_name: 'call_mcp_tool',
            tool_info: {
              name: 'call_mcp_tool',
              parameters: {
                Arguments: {id: 'DYNO-7'},
                ServerName: 'my-tracker',
                ToolName: 'close_issue',
              },
              output: '{"success":true}',
            },
          }),
        ),
      ),
    );

    expect(tool).toMatchObject({
      name: 'call_mcp_tool',
      kind: 'mcp',
      mcp: {server: 'my-tracker', tool: 'close_issue'},
      status: 'success',
      output: '{"success":true}',
    });
    expect(tool?.input).toEqual({id: 'DYNO-7'});
  });

  it('keeps older content-carrying write inputs', () => {
    const [tool] = tools(
      parseAntigravity(
        jsonl(
          step({
            step_index: 3,
            state: 'DONE',
            step_type: 'tool',
            tool_name: 'write_to_file',
            tool_info: {
              name: 'write_to_file',
              parameters: {TargetFile: 'report.txt', CodeContent: 'done'},
            },
          }),
        ),
      ),
    );

    expect(tool?.fileChanges).toEqual([
      {path: 'report.txt', kind: 'unknown', newText: 'done'},
    ]);
  });

  it('merges ACP thought chunks, plans and diffs', () => {
    const transcript = parseAntigravity(
      jsonl(
        INITIALIZE,
        {jsonrpc: '2.0', result: {sessionId: 's1'}, id: 1},
        update({
          sessionUpdate: 'agent_thought_chunk',
          content: {type: 'text', text: 'Plan '},
        }),
        update({
          sessionUpdate: 'agent_thought_chunk',
          content: {type: 'text', text: 'first.'},
        }),
        update({
          sessionUpdate: 'plan',
          entries: [
            {content: 'Fix bug', priority: 'high', status: 'in_progress'},
            {content: 'Run tests', priority: 'medium', status: 'pending'},
          ],
        }),
        update({
          sessionUpdate: 'tool_call',
          toolCallId: 't1',
          name: 'edit_file',
          rawInput: {Path: '/w/a.js'},
          status: 'in_progress',
          kind: 'edit',
        }),
        update({
          sessionUpdate: 'tool_call_update',
          toolCallId: 't1',
          status: 'failed',
          content: [
            {type: 'diff', path: '/w/a.js', oldText: 'a', newText: 'b'},
            {type: 'content', content: {type: 'text', text: 'Edit rejected'}},
          ],
        }),
        {
          jsonrpc: '2.0',
          result: {stopReason: 'max_tokens', usage: {inputTokens: 5}},
          id: 3,
        },
      ),
    );

    expect(transcript.turns[0]).toMatchObject({
      sessionId: 's1',
      status: 'error',
      error: 'Antigravity stopped: max_tokens.',
      usage: {inputTokens: 5},
      events: [
        {type: 'thinking', line: 3, text: 'Plan first.'},
        {
          type: 'todo_list',
          items: [
            {text: 'Fix bug', status: 'in_progress'},
            {text: 'Run tests', status: 'pending'},
          ],
        },
        {
          type: 'tool_call',
          callId: 't1',
          kind: 'edit_file',
          path: '/w/a.js',
          status: 'failure',
          output: 'Edit rejected',
          fileChanges: [
            {path: '/w/a.js', kind: 'update', oldText: 'a', newText: 'b'},
          ],
        },
        {type: 'error', message: 'Antigravity stopped: max_tokens.'},
      ],
    });
  });

  it('reports a JSON-RPC error', () => {
    const transcript = parseAntigravity(
      jsonl(INITIALIZE, {
        jsonrpc: '2.0',
        error: {code: -32602, message: 'Unknown model gemini-3.8-flash-low'},
        id: 2,
      }),
    );

    expect(transcript.turns[0]).toMatchObject({
      status: 'error',
      error: 'Unknown model gemini-3.8-flash-low',
      events: [{type: 'error', message: 'Unknown model gemini-3.8-flash-low'}],
    });
  });
});
