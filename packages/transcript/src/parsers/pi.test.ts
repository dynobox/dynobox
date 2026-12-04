import {readFileSync} from 'node:fs';

import {describe, expect, it} from 'vitest';

import type {ToolCallEvent, Transcript} from '../types.js';
import {parsePi} from './pi.js';

function fixture(name: string): string {
  return readFileSync(
    new URL(`./fixtures/pi/${name}`, import.meta.url),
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

function deltas(raw: string, type: string): string {
  return raw
    .split('\n')
    .filter(Boolean)
    .map(
      (line) =>
        JSON.parse(line) as {
          assistantMessageEvent?: {type: string; delta?: string};
        },
    )
    .filter((value) => value.assistantMessageEvent?.type === type)
    .map((value) => value.assistantMessageEvent?.delta ?? '')
    .join('');
}

const SESSION = {type: 'session', version: 3, id: 'session-1', cwd: '/tmp/w'};

function assistant(content: unknown[], extra: Record<string, unknown> = {}) {
  return {
    type: 'message_end',
    message: {
      role: 'assistant',
      content,
      model: 'claude-haiku-5-5',
      stopReason: 'stop',
      ...extra,
    },
  };
}

describe('parsePi', () => {
  describe('multi-turn MCP fixture', () => {
    const transcript = parsePi(fixture('multi-turn-mcp.jsonl'));
    const [first, second] = transcript.turns;

    it('starts a turn at each session header of the resumed session', () => {
      expect(transcript.model).toBe('claude-haiku-5-5');
      expect(transcript.cwd).toBe('/tmp/dynobox-job');
      expect(transcript.turns).toHaveLength(2);
      for (const turn of transcript.turns) {
        expect(turn).toMatchObject({
          sessionId: '01a23d29-be9d-73f7-9b43-62eb4a8f69bd',
          model: 'claude-haiku-5-5',
          status: 'success',
        });
      }
    });

    it('keeps each message once despite the repeated message state', () => {
      for (const turn of transcript.turns)
        expect(turn.events.map((event) => event.type)).toEqual([
          'user_message',
          'tool_call',
          'assistant_message',
        ]);
      expect(first?.events[0]).toMatchObject({
        type: 'user_message',
        line: 5,
        timestamp: '2026-12-03T18:27:55.975Z',
      });
      expect(second?.events.at(-1)).toMatchObject({
        type: 'assistant_message',
        text: 'DYNO-7 is closed.\n\nOsprey.',
      });
      expect(transcript.warnings).toEqual([]);
      expect(events(transcript).some((event) => event.type === 'raw')).toBe(
        false,
      );
    });

    it('pairs MCP calls with their results', () => {
      const [getIssue, closeIssue] = tools(transcript);
      expect(getIssue).toMatchObject({
        callId: 'toolu_012wXguAyPPJYhXSkiaKmvzd',
        name: 'mcp__tracker__get_issue',
        kind: 'mcp',
        mcp: {server: 'tracker', tool: 'get_issue'},
        status: 'success',
        output:
          '{"id":"DYNO-7","title":"Resume sessions between turns","status":"In Review"}',
        durationMs: 4,
      });
      // Pi passes the MCP tool's own arguments; there is no wrapper.
      expect(getIssue?.input).toEqual({id: 'DYNO-7'});
      expect(closeIssue).toMatchObject({
        mcp: {server: 'tracker', tool: 'close_issue'},
        status: 'success',
        output: '{"success":true}',
      });
    });

    it('sums usage and timing per turn', () => {
      expect(first?.usage).toEqual({
        inputTokens: 6,
        outputTokens: 108,
        cachedInputTokens: 3755,
        cacheWriteTokens: 3856,
        reasoningTokens: 0,
        costUsd: expect.closeTo(0.00057415, 10),
      });
      expect(second?.usage).toMatchObject({
        inputTokens: 6,
        outputTokens: 80,
        cachedInputTokens: 7800,
        cacheWriteTokens: 162,
      });
      // First prompt to the end of the last assistant message.
      expect(first?.durationMs).toBe(2071);
      expect(second?.durationMs).toBe(1457);
    });
  });

  describe('tool-heavy fixture', () => {
    const transcript = parsePi(fixture('tdd-bugfix.jsonl'));
    const [turn] = transcript.turns;
    const [, readSource, , write, redRun, edit, greenRun] = tools(transcript);

    it('orders thinking, text and parallel calls as the model wrote them', () => {
      expect(turn?.events.map((event) => event.type)).toEqual([
        'user_message',
        'thinking',
        'tool_call',
        'tool_call',
        'tool_call',
        'thinking',
        'assistant_message',
        'tool_call',
        'tool_call',
        'thinking',
        'assistant_message',
        'tool_call',
        'tool_call',
        'assistant_message',
      ]);
      expect(turn?.events[1]).toMatchObject({
        type: 'thinking',
        text: expect.stringMatching(/^I need to read the skill file/),
      });
      expect(turn?.events.at(-1)).toMatchObject({
        type: 'assistant_message',
        text: expect.stringMatching(
          /^`parseDuration\("1h30m"\)` now returns 90/,
        ),
      });
      expect(events(transcript).some((event) => event.type === 'raw')).toBe(
        false,
      );
    });

    it('promotes paths and keeps file contents', () => {
      expect(readSource).toMatchObject({
        name: 'read',
        kind: 'read_file',
        path: 'src/duration.js',
        status: 'success',
        output: expect.stringMatching(/^const MINUTES_PER_UNIT/),
      });
      expect(write?.fileChanges).toEqual([
        {
          path: 'src/duration.regression.test.js',
          kind: 'unknown',
          newText: expect.stringContaining('parseDuration("1h30m"), 90'),
        },
      ]);
    });

    it('fills edit changes from the input and the result patch', () => {
      expect(edit).toMatchObject({
        name: 'edit',
        kind: 'edit_file',
        path: 'src/duration.js',
        status: 'success',
        output: 'Successfully replaced 1 block(s) in src/duration.js.',
      });
      expect(edit?.fileChanges).toEqual([
        {
          path: 'src/duration.js',
          kind: 'update',
          oldText: expect.stringContaining('/(\\d+)([hm])/.exec(input.trim())'),
          newText: expect.stringContaining('matchAll(/(\\d+)([hm])/g)'),
          patch: expect.stringMatching(
            /^--- src\/duration\.js\n\+\+\+ src\/duration\.js\n@@ -3,10 \+3,13 @@/,
          ),
        },
      ]);
    });

    it('reports shell exit codes and failures', () => {
      expect(redRun).toMatchObject({
        kind: 'shell',
        command: 'node --test --test-reporter=tap 2>&1 | tail -n 40',
        status: 'success',
        exitCode: 0,
        output: expect.stringContaining('# fail 1'),
      });
      expect(greenRun).toMatchObject({
        command: expect.stringMatching(/^node --test --test-reporter=tap/),
        status: 'failure',
        exitCode: 129,
        output: expect.stringMatching(/Command exited with code 129$/),
        durationMs: 140,
      });
    });

    it('counts reasoning and cost over every model call', () => {
      expect(turn?.usage).toEqual({
        inputTokens: 10,
        outputTokens: 1921,
        cachedInputTokens: 16396,
        cacheWriteTokens: 7656,
        reasoningTokens: 439,
        costUsd: expect.closeTo(0.00208246, 10),
      });
    });
  });

  describe('failing shell fixture with every delta', () => {
    const raw = fixture('github-cli-failing-shell.jsonl');
    const transcript = parsePi(raw);

    it('emits one message and one call however many deltas streamed', () => {
      expect(transcript.turns[0]?.events.map((event) => event.type)).toEqual([
        'user_message',
        'tool_call',
        'assistant_message',
      ]);
      const reply = 'PR #42: 2 failing (e2e, lint)';
      expect(deltas(raw, 'text_delta')).toBe(reply);
      expect(transcript.turns[0]?.events.at(-1)).toMatchObject({text: reply});
      expect(tools(transcript)[0]?.input).toEqual(
        JSON.parse(deltas(raw, 'toolcall_delta')),
      );
    });

    it('keeps the final output, not partial updates', () => {
      expect(tools(transcript)[0]).toMatchObject({
        command: 'gh pr checks 42 --json name,state,bucket 2>&1',
        status: 'failure',
        exitCode: 8,
        output: expect.stringMatching(
          /^\[\{"name":"build".*\n\nCommand exited with code 8$/s,
        ),
      });
    });
  });

  it('returns no turns for empty output', () => {
    expect(parsePi('')).toEqual({harness: 'pi', turns: [], warnings: []});
  });

  it('keeps unknown events and text lines as raw events', () => {
    const transcript = parsePi(
      `${jsonl(SESSION, {type: 'future_event', value: 1})}\nplain text\n`,
    );

    expect(transcript.turns[0]?.events).toEqual([
      {
        type: 'raw',
        line: 2,
        value: {type: 'future_event', value: 1},
        id: '0:0',
      },
      {type: 'raw', line: 3, value: 'plain text', id: '0:1'},
    ]);
    expect(transcript.warnings).toEqual([]);
  });

  it('keeps a truncated last line and warns', () => {
    const transcript = parsePi(
      `${jsonl(SESSION, assistant([{type: 'text', text: 'Done.'}]))}\n{"type":"message_end","mess`,
    );

    expect(transcript.turns[0]?.events).toMatchObject([
      {type: 'assistant_message', text: 'Done.'},
      {type: 'raw', line: 3, value: '{"type":"message_end","mess'},
    ]);
    expect(transcript.warnings).toEqual([
      {line: 3, message: 'Truncated or invalid JSON line.'},
    ]);
  });

  it('marks a failed tool from tool_execution_end', () => {
    const [tool] = tools(
      parsePi(
        jsonl(
          SESSION,
          assistant(
            [
              {
                type: 'toolCall',
                id: 'c1',
                name: 'read',
                arguments: {path: 'x'},
              },
            ],
            {stopReason: 'toolUse'},
          ),
          {
            type: 'tool_execution_end',
            toolCallId: 'c1',
            toolName: 'read',
            result: {content: [{type: 'text', text: 'ENOENT: x'}]},
            isError: true,
            durationMs: 3,
          },
          {
            type: 'message_end',
            message: {
              role: 'toolResult',
              toolCallId: 'c1',
              toolName: 'read',
              content: [{type: 'text', text: 'ignored duplicate'}],
              isError: true,
            },
          },
        ),
      ),
    );

    expect(tool).toMatchObject({
      callId: 'c1',
      path: 'x',
      status: 'failure',
      output: 'ENOENT: x',
      durationMs: 3,
    });
  });

  it('leaves a started tool pending with its latest partial output', () => {
    const transcript = parsePi(
      jsonl(
        SESSION,
        {
          type: 'tool_execution_start',
          toolCallId: 'c1',
          toolName: 'bash',
          args: {command: 'sleep 9'},
        },
        {
          type: 'tool_execution_update',
          toolCallId: 'c1',
          toolName: 'bash',
          args: {command: 'sleep 9'},
          partialResult: {content: [{type: 'text', text: 'still going'}]},
        },
      ),
    );

    expect(tools(transcript)).toMatchObject([
      {
        name: 'bash',
        kind: 'shell',
        command: 'sleep 9',
        status: 'pending',
        output: 'still going',
      },
    ]);
  });

  it('emits what streamed when message_end never arrives', () => {
    const update = (assistantMessageEvent: unknown) => ({
      type: 'message_update',
      usage: {},
      assistantMessageEvent,
    });
    const transcript = parsePi(
      jsonl(
        SESSION,
        {
          type: 'message_start',
          message: {role: 'assistant', content: [], model: 'm1'},
        },
        update({type: 'text_start', contentIndex: 0}),
        update({type: 'text_delta', contentIndex: 0, delta: 'Hel'}),
        update({type: 'text_delta', contentIndex: 0, delta: 'lo'}),
        update({
          type: 'toolcall_start',
          contentIndex: 1,
          id: 'c1',
          toolName: 'bash',
        }),
        update({type: 'toolcall_delta', contentIndex: 1, delta: '{"comm'}),
      ),
    );

    expect(transcript.model).toBe('m1');
    expect(transcript.turns[0]?.events).toMatchObject([
      {type: 'assistant_message', line: 3, text: 'Hello'},
      {
        type: 'tool_call',
        line: 6,
        callId: 'c1',
        name: 'bash',
        input: '{"comm',
        status: 'pending',
      },
    ]);
    expect(transcript.warnings).toEqual([
      {line: 2, message: 'Assistant message ended without message_end.'},
    ]);
  });

  it('reports a provider error, then lets a successful retry decide', () => {
    const failed = jsonl(
      SESSION,
      {type: 'message_end', message: {role: 'user', content: 'Hi'}},
      assistant([], {stopReason: 'error', errorMessage: '529 overloaded'}),
    );
    const failedTurn = parsePi(failed).turns[0];
    expect(failedTurn).toMatchObject({
      status: 'error',
      error: '529 overloaded',
    });
    expect(failedTurn?.events).toMatchObject([
      {type: 'user_message', text: 'Hi'},
      {type: 'error', message: '529 overloaded'},
    ]);

    const retried = parsePi(
      `${failed}\n${jsonl(
        {
          type: 'auto_retry_start',
          attempt: 1,
          maxAttempts: 3,
          delayMs: 2000,
          errorMessage: '529 overloaded',
        },
        assistant([{type: 'text', text: 'Hello.'}]),
        {type: 'auto_retry_end', success: true, attempt: 2},
      )}`,
    ).turns[0];
    expect(retried?.status).toBe('success');
    expect(retried?.error).toBeUndefined();
    expect(retried?.events.map((event) => event.type)).toEqual([
      'user_message',
      'error',
      'notice',
      'assistant_message',
      'notice',
    ]);
  });

  it('pairs tool results only within their own turn', () => {
    const call = (command: string) =>
      assistant(
        [{type: 'toolCall', id: 'c1', name: 'bash', arguments: {command}}],
        {stopReason: 'toolUse'},
      );
    const end = (text: string) => ({
      type: 'tool_execution_end',
      toolCallId: 'c1',
      toolName: 'bash',
      result: {content: [{type: 'text', text}]},
      isError: false,
    });
    const transcript = parsePi(
      jsonl(
        SESSION,
        call('echo one'),
        end('one'),
        SESSION,
        call('echo two'),
        end('two'),
      ),
    );

    expect(tools(transcript)).toMatchObject([
      {command: 'echo one', status: 'success', output: 'one'},
      {command: 'echo two', status: 'success', output: 'two'},
    ]);
    expect(transcript.turns.map((turn) => turn.events.length)).toEqual([1, 1]);
  });

  it('marks withheld thinking as redacted', () => {
    const transcript = parsePi(
      jsonl(
        SESSION,
        assistant([
          {
            type: 'thinking',
            thinking: '',
            thinkingSignature: 'enc',
            redacted: true,
          },
          {type: 'text', text: 'Hi.'},
        ]),
      ),
    );

    expect(transcript.turns[0]?.events).toMatchObject([
      {type: 'thinking', text: '', redacted: true},
      {type: 'assistant_message', text: 'Hi.'},
    ]);
  });
});
