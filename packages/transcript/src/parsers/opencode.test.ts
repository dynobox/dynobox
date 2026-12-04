import {readFileSync} from 'node:fs';

import {describe, expect, it} from 'vitest';

import type {ToolCallEvent, Transcript, TranscriptEvent} from '../types.js';
import {parseOpencode} from './opencode.js';

function fixture(name: string): string {
  return readFileSync(
    new URL(`./fixtures/opencode/${name}`, import.meta.url),
    'utf8',
  );
}

function jsonl(...lines: unknown[]): string {
  return lines
    .map((line) => (typeof line === 'string' ? line : JSON.stringify(line)))
    .join('\n');
}

function events(transcript: Transcript): TranscriptEvent[] {
  return transcript.turns.flatMap((turn) => turn.events);
}

function tools(transcript: Transcript): ToolCallEvent[] {
  return events(transcript).filter(
    (event): event is ToolCallEvent => event.type === 'tool_call',
  );
}

const SESSION = 'ses_1';

function stepStart(message: string, sessionID = SESSION) {
  return {
    type: 'step_start',
    timestamp: 1000,
    sessionID,
    part: {
      id: `prt_${message}`,
      sessionID,
      messageID: message,
      type: 'step-start',
    },
  };
}

function stepFinish(
  message: string,
  reason: string,
  sessionID = SESSION,
  timestamp = 2000,
) {
  return {
    type: 'step_finish',
    timestamp,
    sessionID,
    part: {
      id: `prt_${message}_end`,
      sessionID,
      messageID: message,
      type: 'step-finish',
      reason,
      cost: 0.01,
      tokens: {
        input: 10,
        output: 5,
        reasoning: 1,
        cache: {read: 100, write: 2},
      },
    },
  };
}

function textPart(
  id: string,
  message: string,
  text: string,
  type: 'text' | 'reasoning' = 'text',
) {
  return {
    type,
    timestamp: 1500,
    sessionID: SESSION,
    part: {id, sessionID: SESSION, messageID: message, type, text},
  };
}

function toolUse(
  callId: string,
  tool: string,
  state: Record<string, unknown>,
  sessionID = SESSION,
) {
  return {
    type: 'tool_use',
    timestamp: 1500,
    sessionID,
    part: {
      partID: `prt_${callId}`,
      sessionID,
      messageID: 'msg_1',
      type: 'tool',
      id: callId,
      tool,
      state,
    },
  };
}

describe('parseOpencode fixtures', () => {
  it('parses a resumed multi-turn MCP run', () => {
    const transcript = parseOpencode(fixture('multi-turn-mcp.jsonl'));
    const sessionId = 'ses_dc2d63de1ffe9AINOijp1rMXju';

    expect(transcript.harness).toBe('opencode');
    expect(transcript.model).toBeUndefined();
    expect(transcript.warnings).toEqual([]);
    expect(transcript.turns.map((turn) => turn.sessionId)).toEqual([
      sessionId,
      sessionId,
    ]);
    expect(transcript.turns.map((turn) => turn.status)).toEqual([
      'success',
      'success',
    ]);
    expect(transcript.turns.map((turn) => turn.durationMs)).toEqual([
      1628, 1099,
    ]);
    expect(transcript.turns[0]?.usage).toEqual({
      inputTokens: 9852,
      outputTokens: 52,
      reasoningTokens: 0,
      cachedInputTokens: 9600,
      cacheWriteTokens: 0,
      costUsd: 0,
    });

    const [getIssue, closeIssue] = tools(transcript);
    expect(getIssue).toMatchObject({
      id: '0:0',
      line: 2,
      callId: 'call_264c826bafb54a18ab5f82b5fda80aa0',
      name: 'tracker_get_issue',
      kind: 'mcp',
      mcp: {server: 'tracker', tool: 'get_issue'},
      input: {id: 'DYNO-7'},
      status: 'success',
      output:
        '{"id":"DYNO-7","title":"Resume sessions between turns","status":"In Review"}',
      durationMs: 237,
      timestamp: '2026-12-03T18:27:58.291Z',
    });
    expect(closeIssue).toMatchObject({
      id: '1:0',
      mcp: {server: 'tracker', tool: 'close_issue'},
      output: '{"success":true}',
    });
    expect(transcript.turns[0]?.events[1]).toMatchObject({
      type: 'assistant_message',
      text: 'DYNO-7, “Resume sessions between turns,” is **In Review**. Would you like me to close it?',
    });
    expect(transcript.turns[1]?.events.at(-1)).toMatchObject({
      type: 'assistant_message',
      text: 'Osprey',
    });
  });

  it('keeps a failed question and a patch with its diff', () => {
    const transcript = parseOpencode(fixture('persona-patch.jsonl'));
    const [question, listing, patch] = tools(transcript);

    expect(transcript.turns).toHaveLength(2);
    expect(question).toMatchObject({
      name: 'question',
      kind: 'unknown',
      status: 'failure',
      error:
        'This non-interactive run cannot ask the user questions, so the question was cancelled. Continue without an answer; make reasonable assumptions and state them.',
    });
    expect(question?.output).toBeUndefined();
    expect(listing).toMatchObject({
      kind: 'shell',
      command: 'ls -la',
      status: 'success',
      exitCode: 0,
    });
    expect(patch).toMatchObject({
      name: 'patch',
      kind: 'edit_file',
      status: 'success',
      path: 'config.yaml',
      output: 'Success. Updated the following files:\nA config.yaml',
      fileChanges: [
        {
          path: 'config.yaml',
          kind: 'add',
          patch:
            'Index: /tmp/dynobox-job/config.yaml\n===================================================================\n--- /tmp/dynobox-job/config.yaml\n+++ /tmp/dynobox-job/config.yaml\n@@ -0,0 +1,1 @@\n+name: dyno\n',
        },
      ],
    });
    expect(patch?.input).toEqual({
      patchText:
        '*** Begin Patch\n*** Add File: config.yaml\n+name: dyno\n*** End Patch\n',
    });
  });

  it('parses a read/glob/shell run with rejected patches', () => {
    const transcript = parseOpencode(fixture('tdd-bugfix.jsonl'));
    const calls = tools(transcript);

    expect(transcript.turns).toHaveLength(1);
    expect(transcript.turns[0]?.status).toBe('success');
    expect(calls.map((call) => `${call.name}:${call.kind}`)).toEqual([
      'skill:skill',
      'read:read_file',
      'read:read_file',
      'glob:search_files',
      'glob:search_files',
      'read:read_file',
      'shell:shell',
      'patch:edit_file',
      'shell:shell',
      'patch:edit_file',
      'shell:shell',
    ]);
    expect(calls[1]).toMatchObject({
      path: 'src/duration.js',
      status: 'success',
    });
    expect(calls[3]).toMatchObject({
      query: 'GLOSSARY.md',
      output: 'No files found',
    });
    expect(calls[8]).toMatchObject({status: 'failure', exitCode: 1});
    expect(calls[8]?.output).toContain(
      'not ok 1 - parses combined hours and minutes',
    );
    // A rejected patch has no metadata; its files come from the patch text.
    expect(calls[9]).toMatchObject({
      status: 'failure',
      error:
        'This non-interactive run cannot ask the user for permission, so the request was rejected. Continue without this action.',
      path: 'src/duration.js',
      fileChanges: [{path: 'src/duration.js', kind: 'update'}],
    });
    expect(calls[9]?.fileChanges?.[0]?.patch).toMatch(
      /^\*\*\* Update File: src\/duration\.js\n@@\n export function parseDuration/,
    );
    expect(calls[10]).toMatchObject({status: 'success', exitCode: 0});
    expect(events(transcript).at(-1)?.type).toBe('assistant_message');
  });

  it('turns every known line type into events, not raw', () => {
    for (const name of [
      'multi-turn-mcp.jsonl',
      'persona-patch.jsonl',
      'tdd-bugfix.jsonl',
    ]) {
      const transcript = parseOpencode(fixture(name));
      expect(
        events(transcript).filter((event) => event.type === 'raw'),
      ).toEqual([]);
      expect(transcript.warnings).toEqual([]);
    }
  });
});

describe('parseOpencode edge cases', () => {
  it('returns no turns for empty output', () => {
    expect(parseOpencode('').turns).toEqual([]);
  });

  it('keeps unknown events as raw', () => {
    const unknown = {type: 'permission_asked', sessionID: SESSION};
    const transcript = parseOpencode(jsonl(stepStart('msg_1'), unknown));

    expect(transcript.turns[0]?.events).toEqual([
      {type: 'raw', line: 2, value: unknown, id: '0:0'},
    ]);
  });

  it('keeps a truncated last line as raw text with a warning', () => {
    const transcript = parseOpencode(
      jsonl(
        stepStart('msg_1'),
        textPart('prt_t', 'msg_1', 'Hi'),
        '{"type":"st',
      ),
    );

    expect(transcript.turns[0]?.events.map((event) => event.type)).toEqual([
      'assistant_message',
      'raw',
    ]);
    expect(transcript.warnings).toEqual([
      {
        line: 3,
        message: 'Line is not valid JSON (truncated?); kept as raw text.',
      },
    ]);
    expect(transcript.turns[0]?.status).toBeUndefined();
  });

  it('merges text parts of one message and keeps messages apart', () => {
    const transcript = parseOpencode(
      jsonl(
        textPart('prt_a', 'msg_1', 'Final '),
        textPart('prt_b', 'msg_1', 'result.'),
        textPart('prt_a', 'msg_1', 'Fine '),
        textPart('prt_c', 'msg_1', ''),
        textPart('prt_d', 'msg_2', 'Next.'),
        textPart('prt_e', 'msg_2', '', 'reasoning'),
      ),
    );

    expect(transcript.turns[0]?.events).toEqual([
      {
        type: 'assistant_message',
        line: 1,
        text: 'Fine result.',
        timestamp: '1970-01-01T00:00:01.500Z',
        id: '0:0',
      },
      {
        type: 'assistant_message',
        line: 5,
        text: 'Next.',
        timestamp: '1970-01-01T00:00:01.500Z',
        id: '0:1',
      },
      {
        type: 'thinking',
        line: 6,
        text: '',
        redacted: true,
        timestamp: '1970-01-01T00:00:01.500Z',
        id: '0:2',
      },
    ]);
  });

  it('updates a pending tool part when it completes', () => {
    const running = toolUse('call_1', 'bash', {
      status: 'running',
      input: {command: 'pnpm test'},
    });
    const done = toolUse('call_1', 'bash', {
      status: 'completed',
      input: {command: 'pnpm test'},
      output: 'test failed',
      metadata: {exit: 1},
      time: {start: 1000, end: 1400},
    });

    const pending = parseOpencode(jsonl(running));
    expect(tools(pending)).toEqual([
      {
        type: 'tool_call',
        id: '0:0',
        line: 1,
        timestamp: '1970-01-01T00:00:01.500Z',
        callId: 'call_1',
        name: 'bash',
        kind: 'shell',
        input: {command: 'pnpm test'},
        command: 'pnpm test',
        status: 'pending',
      },
    ]);

    const completed = parseOpencode(jsonl(running, done));
    expect(tools(completed)).toHaveLength(1);
    expect(tools(completed)[0]).toMatchObject({
      line: 1,
      status: 'failure',
      exitCode: 1,
      output: 'test failed',
      durationMs: 400,
    });
  });

  it('treats a killed shell (exit null) as a failure', () => {
    const transcript = parseOpencode(
      jsonl(
        toolUse('call_1', 'shell', {
          status: 'completed',
          input: {command: 'sleep 999'},
          output: 'shell tool terminated command after exceeding timeout',
          metadata: {metadata: {exit: null}},
        }),
      ),
    );

    expect(tools(transcript)[0]).toMatchObject({status: 'failure'});
    expect(tools(transcript)[0]?.exitCode).toBeUndefined();
  });

  it('reports an error event as a failed turn and starts the next turn', () => {
    const error = {
      type: 'error',
      timestamp: 3000,
      sessionID: SESSION,
      error: {
        name: 'ProviderModelNotFoundError',
        data: {message: 'Model fake/model was not found.'},
      },
    };
    const transcript = parseOpencode(
      jsonl(
        stepStart('msg_1'),
        error,
        stepStart('msg_2'),
        stepFinish('msg_2', 'stop'),
      ),
    );

    expect(transcript.turns).toHaveLength(2);
    expect(transcript.turns[0]).toMatchObject({
      status: 'error',
      error: 'Model fake/model was not found.',
      durationMs: 2000,
      events: [
        {
          type: 'error',
          line: 2,
          message: 'Model fake/model was not found.',
          timestamp: '1970-01-01T00:00:03.000Z',
        },
      ],
    });
    expect(transcript.turns[1]?.status).toBe('success');
  });

  it('sums step usage and notes an unusual finish reason', () => {
    const transcript = parseOpencode(
      jsonl(
        stepStart('msg_1'),
        stepFinish('msg_1', 'tool-calls'),
        stepStart('msg_2'),
        stepFinish('msg_2', 'length', SESSION, 4500),
      ),
    );
    const turn = transcript.turns[0];

    expect(transcript.turns).toHaveLength(1);
    expect(turn?.usage).toEqual({
      inputTokens: 20,
      outputTokens: 10,
      reasoningTokens: 2,
      cachedInputTokens: 200,
      cacheWriteTokens: 4,
      costUsd: 0.02,
    });
    expect(turn?.durationMs).toBe(3500);
    expect(turn?.status).toBe('success');
    expect(turn?.events).toMatchObject([
      {type: 'notice', line: 4, text: 'Step finished: length'},
    ]);
  });

  it('maps todowrite to a todo list', () => {
    const transcript = parseOpencode(
      jsonl(
        toolUse('call_1', 'todowrite', {
          status: 'completed',
          input: {
            todos: [
              {content: 'Write test', status: 'completed', priority: 'high'},
              {content: 'Fix bug', status: 'in_progress', priority: 'high'},
              {content: 'Refactor', status: 'pending', priority: 'low'},
            ],
          },
          output: '[]',
        }),
      ),
    );

    expect(transcript.turns[0]?.events).toEqual([
      {
        type: 'todo_list',
        line: 1,
        timestamp: '1970-01-01T00:00:01.500Z',
        id: '0:0',
        items: [
          {text: 'Write test', status: 'completed'},
          {text: 'Fix bug', status: 'in_progress'},
          {text: 'Refactor', status: 'pending'},
        ],
      },
    ]);
  });

  it('fills edit and write file changes from the tool input', () => {
    const transcript = parseOpencode(
      jsonl(
        toolUse('call_1', 'edit', {
          status: 'completed',
          input: {filePath: 'src/a.ts', oldString: 'a = 1', newString: 'a = 2'},
          output: 'Edit applied successfully.',
          metadata: {diff: '--- src/a.ts\n+++ src/a.ts\n-a = 1\n+a = 2\n'},
        }),
        toolUse('call_2', 'write', {
          status: 'completed',
          input: {filePath: 'src/b.ts', content: 'export {};\n'},
          metadata: {exists: false},
        }),
      ),
    );
    const [edit, write] = tools(transcript);

    expect(edit).toMatchObject({
      kind: 'edit_file',
      path: 'src/a.ts',
      fileChanges: [
        {
          path: 'src/a.ts',
          kind: 'update',
          oldText: 'a = 1',
          newText: 'a = 2',
          patch: '--- src/a.ts\n+++ src/a.ts\n-a = 1\n+a = 2\n',
        },
      ],
    });
    expect(write).toMatchObject({
      kind: 'write_file',
      path: 'src/b.ts',
      fileChanges: [{path: 'src/b.ts', kind: 'add', newText: 'export {};\n'}],
    });
  });

  it('nests child session work under the task call that ran it', () => {
    const transcript = parseOpencode(
      jsonl(
        stepStart('msg_1'),
        toolUse(
          'call_child',
          'read',
          {status: 'completed', input: {filePath: 'README.md'}, output: '# Hi'},
          'ses_child',
        ),
        toolUse('call_task', 'task', {
          status: 'completed',
          input: {description: 'Explore', prompt: 'Read the README'},
          output: 'Done.',
          metadata: {metadata: {sessionId: 'ses_child'}},
        }),
        stepFinish('msg_1', 'tool-calls'),
        stepStart('msg_2'),
        stepFinish('msg_2', 'stop'),
      ),
    );
    const [child, task] = tools(transcript);

    expect(transcript.turns).toHaveLength(1);
    expect(transcript.turns[0]?.sessionId).toBe(SESSION);
    expect(task).toMatchObject({kind: 'task', callId: 'call_task'});
    expect(task?.parentCallId).toBeUndefined();
    expect(child).toMatchObject({
      kind: 'read_file',
      path: 'README.md',
      parentCallId: 'call_task',
    });
  });

  it('starts a new turn for a new session after the last one ended', () => {
    const transcript = parseOpencode(
      jsonl(
        stepStart('msg_1'),
        stepFinish('msg_1', 'stop'),
        stepStart('msg_2', 'ses_2'),
        stepFinish('msg_2', 'stop', 'ses_2'),
      ),
    );

    expect(transcript.turns.map((turn) => turn.sessionId)).toEqual([
      SESSION,
      'ses_2',
    ]);
  });
});
