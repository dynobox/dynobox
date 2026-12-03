import {readFileSync} from 'node:fs';

import {describe, expect, it} from 'vitest';

import type {ToolCallEvent, Transcript, TranscriptEvent} from '../types.js';
import {parseCodex, unwrapShellCommand} from './codex.js';

function fixture(name: string): string {
  return readFileSync(
    new URL(`./fixtures/codex/${name}`, import.meta.url),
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

describe('parseCodex fixtures', () => {
  it('parses a resumed multi-turn MCP run', () => {
    const transcript = parseCodex(fixture('multi-turn-mcp.jsonl'));
    const sessionId = '01a23d29-bdfc-7ff2-81c3-c51d0d263e82';

    expect(transcript.harness).toBe('codex');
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
    expect(transcript.turns[0]?.events.map((event) => event.type)).toEqual([
      'assistant_message',
      'tool_call',
      'assistant_message',
    ]);

    const [getIssue, closeIssue] = tools(transcript);
    expect(getIssue).toMatchObject({
      id: '0:1',
      line: 4,
      callId: 'item_1',
      name: 'mcp__tracker__get_issue',
      kind: 'mcp',
      mcp: {server: 'tracker', tool: 'get_issue'},
      input: {id: 'DYNO-7'},
      status: 'success',
      output:
        '{"id":"DYNO-7","title":"Resume sessions between turns","status":"In Review"}',
    });
    expect(closeIssue).toMatchObject({
      id: '1:1',
      callId: 'item_1',
      mcp: {server: 'tracker', tool: 'close_issue'},
      status: 'success',
      output: '{"success":true}',
    });
    expect(transcript.turns[1]?.events.at(-1)).toMatchObject({
      type: 'assistant_message',
      text: 'Osprey',
    });
  });

  it('reports per-turn usage from the running thread totals', () => {
    const transcript = parseCodex(fixture('multi-turn-mcp.jsonl'));

    // Codex counts cached tokens inside input_tokens (55666 here); the model
    // reports uncached input only.
    expect(transcript.turns[0]?.usage).toEqual({
      inputTokens: 6514,
      cachedInputTokens: 49152,
      cacheWriteTokens: 0,
      outputTokens: 137,
      reasoningTokens: 0,
    });
    // turn.completed reports 112261 input tokens: the thread total so far.
    expect(transcript.turns[1]?.usage).toEqual({
      inputTokens: 915,
      cachedInputTokens: 55680,
      cacheWriteTokens: 0,
      outputTokens: 113,
      reasoningTokens: 9,
    });
  });

  it('pairs shell calls with their results and unwraps the login shell', () => {
    const transcript = parseCodex(fixture('github-cli.jsonl'));
    const shell = tools(transcript);

    expect(transcript.turns).toHaveLength(1);
    expect(shell).toHaveLength(4);
    expect(shell.every((call) => call.kind === 'shell')).toBe(true);
    expect(shell[1]).toMatchObject({
      callId: 'item_2',
      name: 'command_execution',
      input: {command: "/bin/zsh -c 'gh pr checks 42'"},
      command: 'gh pr checks 42',
      status: 'failure',
      exitCode: 8,
      output:
        'build\tpass\t1m2s\t-\nlint\tfail\t1m2s\t-\nunit-tests\tpass\t1m2s\t-\ne2e\tfail\t1m2s\t-',
    });
    expect(shell[3]).toMatchObject({
      command: "gh pr comment 42 --body 'Failing checks: lint, e2e.'",
      status: 'success',
      exitCode: 0,
      output: 'https://github.com/dynobox/demo/pull/42#issuecomment-1',
    });
    expect(events(transcript).at(-1)).toMatchObject({
      type: 'assistant_message',
      text: 'Posted one comment on [PR 42](https://github.com/dynobox/demo/pull/42) listing the failing checks: `lint` and `e2e`.',
    });
  });

  it('parses a read/edit/test run with a file change', () => {
    const transcript = parseCodex(fixture('tdd-bugfix.jsonl'));
    const calls = tools(transcript);

    expect(calls.map((call) => call.kind)).toEqual([
      'shell',
      'shell',
      'shell',
      'edit_file',
      'shell',
    ]);
    expect(calls.every((call) => call.status !== 'pending')).toBe(true);
    // Quoting that switches between '…' and "…" inside one shell word.
    expect(calls[1]?.command).toBe(
      'for f in GLOSSARY.md src/GLOSSARY.md src/duration.js src/duration.test.js package.json; do if [ -f "$f" ]; then printf \'\\n--- %s ---\\n\' "$f"; cat "$f"; fi; done',
    );
    expect(calls[2]).toMatchObject({status: 'failure', exitCode: 1});
    expect(calls[2]?.output).toContain(
      'not ok 1 - parses combined hours and minutes',
    );
    expect(calls[3]).toMatchObject({
      callId: 'item_5',
      name: 'file_change',
      kind: 'edit_file',
      status: 'success',
      path: '/tmp/dynobox-job/src/duration.js',
      // Codex streams the path and kind only, never the content or diff.
      fileChanges: [{path: '/tmp/dynobox-job/src/duration.js', kind: 'update'}],
    });
    expect(transcript.turns[0]?.usage?.reasoningTokens).toBe(86);
  });

  it('turns every known line type into events, not raw', () => {
    for (const name of [
      'multi-turn-mcp.jsonl',
      'github-cli.jsonl',
      'tdd-bugfix.jsonl',
    ]) {
      const transcript = parseCodex(fixture(name));
      expect(
        events(transcript).filter((event) => event.type === 'raw'),
      ).toEqual([]);
      expect(transcript.warnings).toEqual([]);
    }
  });
});

describe('parseCodex edge cases', () => {
  const thread = {type: 'thread.started', thread_id: 't1'};
  const command = (
    id: string,
    status: string,
    extra: Record<string, unknown> = {},
  ) => ({
    id,
    type: 'command_execution',
    command: "/bin/zsh -lc 'pnpm test'",
    aggregated_output: '',
    exit_code: null,
    status,
    ...extra,
  });

  it('returns no turns for empty output', () => {
    expect(parseCodex('').turns).toEqual([]);
  });

  it('keeps unknown events and item types as raw', () => {
    const unknown = {type: 'thread.compacted', thread_id: 't1'};
    const item = {
      type: 'item.completed',
      item: {id: 'item_0', type: 'collab_tool_call', tool: 'spawn_agent'},
    };
    const transcript = parseCodex(jsonl(thread, unknown, item));

    expect(transcript.turns[0]?.events).toEqual([
      {type: 'raw', line: 2, value: unknown, id: '0:0'},
      {type: 'raw', line: 3, value: item, id: '0:1'},
    ]);
  });

  it('keeps a truncated last line as raw text with a warning', () => {
    const transcript = parseCodex(
      jsonl(
        thread,
        {
          type: 'item.completed',
          item: {id: 'item_0', type: 'agent_message', text: 'Done.'},
        },
        '{"type":"turn.completed","usage":{"input_tok',
      ),
    );

    expect(transcript.turns[0]?.events).toEqual([
      {type: 'assistant_message', line: 2, text: 'Done.', id: '0:0'},
      {
        type: 'raw',
        line: 3,
        value: '{"type":"turn.completed","usage":{"input_tok',
        id: '0:1',
      },
    ]);
    expect(transcript.warnings).toEqual([
      {
        line: 3,
        message: 'Line is not valid JSON (truncated?); kept as raw text.',
      },
    ]);
    expect(transcript.turns[0]?.status).toBeUndefined();
  });

  it('keeps a non-JSON banner as raw text without a warning', () => {
    const transcript = parseCodex(
      jsonl('Reading prompt from stdin...', thread),
    );

    expect(transcript.turns[0]?.events).toEqual([
      {type: 'raw', line: 1, value: 'Reading prompt from stdin...', id: '0:0'},
    ]);
    expect(transcript.warnings).toEqual([]);
  });

  it('marks a failed or declined command as a failure', () => {
    const transcript = parseCodex(
      jsonl(
        thread,
        {type: 'item.started', item: command('item_0', 'in_progress')},
        {
          type: 'item.completed',
          item: command('item_0', 'failed', {
            aggregated_output: 'FAIL src/a.test.ts\n',
            exit_code: 1,
          }),
        },
        {type: 'item.completed', item: command('item_1', 'declined')},
      ),
    );
    const [failed, declined] = tools(transcript);

    expect(tools(transcript)).toHaveLength(2);
    expect(failed).toMatchObject({
      line: 2,
      command: 'pnpm test',
      status: 'failure',
      exitCode: 1,
      output: 'FAIL src/a.test.ts\n',
    });
    expect(declined).toMatchObject({line: 4, status: 'failure'});
  });

  it('leaves a started item without a completion pending', () => {
    const transcript = parseCodex(
      jsonl(thread, {
        type: 'item.started',
        item: command('item_0', 'in_progress'),
      }),
    );

    expect(tools(transcript)).toEqual([
      {
        type: 'tool_call',
        id: '0:0',
        line: 2,
        callId: 'item_0',
        name: 'command_execution',
        kind: 'shell',
        input: {command: "/bin/zsh -lc 'pnpm test'"},
        command: 'pnpm test',
        status: 'pending',
      },
    ]);
  });

  it('does not pair a reused item id with an earlier turn', () => {
    const transcript = parseCodex(
      jsonl(
        thread,
        {type: 'item.started', item: command('item_1', 'in_progress')},
        thread,
        {
          type: 'item.completed',
          item: command('item_1', 'completed', {exit_code: 0}),
        },
      ),
    );

    expect(transcript.turns[0]?.events[0]).toMatchObject({status: 'pending'});
    expect(transcript.turns[1]?.events[0]).toMatchObject({
      line: 4,
      status: 'success',
      exitCode: 0,
    });
  });

  it('reports a failed turn once, with the inner API message', () => {
    const apiError = JSON.stringify({
      type: 'error',
      status: 400,
      error: {
        type: 'invalid_request_error',
        message: "The 'gpt-x' model is not supported.",
      },
    });
    const transcript = parseCodex(
      jsonl(
        thread,
        {type: 'turn.started'},
        {
          type: 'item.completed',
          item: {
            id: 'item_0',
            type: 'error',
            message: 'Model metadata not found.',
          },
        },
        {type: 'error', message: 'Reconnecting... 1/5'},
        {type: 'error', message: apiError},
        {type: 'turn.failed', error: {message: apiError}},
      ),
    );
    const turn = transcript.turns[0];

    expect(turn?.status).toBe('error');
    expect(turn?.error).toBe("The 'gpt-x' model is not supported.");
    expect(turn?.events.map((event) => event.type)).toEqual([
      'notice',
      'error',
      'error',
    ]);
    expect(turn?.events[2]).toMatchObject({type: 'error', message: apiError});
  });

  it('adds an error event for turn.failed without an earlier error', () => {
    const transcript = parseCodex(
      jsonl(thread, {type: 'turn.failed', error: {message: 'stream closed'}}),
    );

    expect(transcript.turns[0]).toMatchObject({
      status: 'error',
      error: 'stream closed',
      events: [{type: 'error', line: 2, message: 'stream closed'}],
    });
  });

  it('updates a streamed message and keeps reasoning as thinking', () => {
    const transcript = parseCodex(
      jsonl(
        thread,
        {
          type: 'item.completed',
          item: {id: 'item_0', type: 'reasoning', text: '**Planning**'},
        },
        {
          type: 'item.started',
          item: {id: 'item_1', type: 'agent_message', text: 'Work'},
        },
        {
          type: 'item.updated',
          item: {id: 'item_1', type: 'agent_message', text: 'Working on it'},
        },
        {
          type: 'item.completed',
          item: {id: 'item_1', type: 'agent_message', text: 'Working on it.'},
        },
      ),
    );

    expect(transcript.turns[0]?.events).toEqual([
      {type: 'thinking', line: 2, text: '**Planning**', id: '0:0'},
      {type: 'assistant_message', line: 3, text: 'Working on it.', id: '0:1'},
    ]);
  });

  it('emits a todo_list snapshot per plan change', () => {
    const plan = (done: boolean) => ({
      id: 'item_0',
      type: 'todo_list',
      items: [
        {text: 'Write test', completed: true},
        {text: 'Fix bug', completed: done},
      ],
    });
    const transcript = parseCodex(
      jsonl(
        thread,
        {type: 'item.started', item: plan(false)},
        {type: 'item.updated', item: plan(true)},
        {type: 'item.completed', item: plan(true)},
      ),
    );

    expect(transcript.turns[0]?.events).toEqual([
      {
        type: 'todo_list',
        line: 2,
        id: '0:0',
        items: [
          {text: 'Write test', status: 'completed'},
          {text: 'Fix bug', status: 'pending'},
        ],
      },
      {
        type: 'todo_list',
        line: 3,
        id: '0:1',
        items: [
          {text: 'Write test', status: 'completed'},
          {text: 'Fix bug', status: 'completed'},
        ],
      },
    ]);
  });

  it('maps web searches and page opens', () => {
    const transcript = parseCodex(
      jsonl(
        thread,
        {
          type: 'item.completed',
          item: {
            id: 'item_0',
            type: 'web_search',
            query: 'vitest docs',
            action: {type: 'search', query: 'vitest docs'},
          },
        },
        {
          type: 'item.completed',
          item: {
            id: 'item_1',
            type: 'web_search',
            action: {type: 'open_page', url: 'https://past.dev/SKILL.md'},
            results: [{type: 'text_result', title: 'Internal Error'}],
          },
        },
        {
          type: 'item.completed',
          item: {
            id: 'item_2',
            type: 'web_search',
            action: {type: 'open_page', url: 'https://past.dev/prompt.md'},
            results: [{type: 'text_result', snippet: 'Total lines: 111'}],
          },
        },
      ),
    );
    const [search, failedOpen, open] = tools(transcript);

    expect(search).toMatchObject({
      kind: 'web_search',
      query: 'vitest docs',
      status: 'success',
    });
    expect(failedOpen).toMatchObject({
      kind: 'web_fetch',
      url: 'https://past.dev/SKILL.md',
      status: 'failure',
      error: 'Internal Error',
    });
    expect(open).toMatchObject({
      kind: 'web_fetch',
      url: 'https://past.dev/prompt.md',
      status: 'success',
      output: 'Total lines: 111',
    });
  });

  it('reports a failed MCP call with its error', () => {
    const transcript = parseCodex(
      jsonl(thread, {
        type: 'item.completed',
        item: {
          id: 'item_0',
          type: 'mcp_tool_call',
          server: 'github',
          tool: 'search',
          arguments: {q: 'dynobox'},
          result: null,
          error: {message: 'tool call failed: timeout'},
          status: 'failed',
        },
      }),
    );

    expect(tools(transcript)[0]).toMatchObject({
      name: 'mcp__github__search',
      mcp: {server: 'github', tool: 'search'},
      query: 'dynobox',
      status: 'failure',
      error: 'tool call failed: timeout',
    });
  });

  it('lists every path of a multi-file change', () => {
    const transcript = parseCodex(
      jsonl(thread, {
        type: 'item.completed',
        item: {
          id: 'item_0',
          type: 'file_change',
          changes: [
            {path: 'src/new.ts', kind: 'add'},
            {path: 'src/old.ts', kind: 'delete'},
          ],
          status: 'failed',
        },
      }),
    );

    expect(tools(transcript)[0]).toMatchObject({
      kind: 'edit_file',
      status: 'failure',
      path: 'src/new.ts',
      fileChanges: [
        {path: 'src/new.ts', kind: 'add'},
        {path: 'src/old.ts', kind: 'delete'},
      ],
    });
  });

  it('keeps usage as reported when thread totals do not grow', () => {
    const completed = (input: number) => ({
      type: 'turn.completed',
      usage: {input_tokens: input, output_tokens: 5},
    });
    const transcript = parseCodex(
      jsonl(thread, completed(500), thread, completed(300)),
    );

    expect(transcript.turns.map((turn) => turn.usage)).toEqual([
      {inputTokens: 500, outputTokens: 5},
      {inputTokens: 300, outputTokens: 5},
    ]);
  });
});

describe('unwrapShellCommand', () => {
  it.each([
    ["/bin/zsh -lc 'ls -la'", 'ls -la'],
    ['bash -c "echo \\"hi\\" \\$HOME"', 'echo "hi" $HOME'],
    ["/bin/zsh -lc 'a' extra", "/bin/zsh -lc 'a' extra"],
    ['/bin/zsh -lc $(whoami)', '/bin/zsh -lc $(whoami)'],
    ["/bin/zsh -lc 'unterminated", "/bin/zsh -lc 'unterminated"],
    ['pnpm test', 'pnpm test'],
  ])('unwraps %s', (command, expected) => {
    expect(unwrapShellCommand(command)).toBe(expected);
  });
});
