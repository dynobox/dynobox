import {mkdtempSync, realpathSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';

import {describe, expect, it, vi} from 'vitest';

import {
  runStreamingHarness,
  ToolEventLineStream,
  type ToolEventLineStreamOptions,
} from './runStreamingHarness.js';
import type {ToolEvent} from './types.js';

function createStream(
  options: {
    shouldEmit?: (event: ToolEvent, line: string) => boolean;
  } = {},
): {
  events: ToolEvent[];
  lineNumbers: number[];
  lines: string[];
  stream: ToolEventLineStream;
} {
  const events: ToolEvent[] = [];
  const lineNumbers: number[] = [];
  const lines: string[] = [];
  const streamOptions: ToolEventLineStreamOptions = {
    parseLine: (line: string, lineNumber: number) => {
      lines.push(line);
      lineNumbers.push(lineNumber);
      if (line === 'throw') throw new Error('malformed line');
      return {
        toolEvents: [{kind: 'unknown', rawName: 'TestTool', input: line}],
      };
    },
    onToolEvent: (event: ToolEvent) => events.push(event),
    ...(options.shouldEmit === undefined
      ? {}
      : {shouldEmit: options.shouldEmit}),
  };

  return {
    events,
    lineNumbers,
    lines,
    stream: new ToolEventLineStream(streamOptions),
  };
}

describe('ToolEventLineStream', () => {
  it('buffers chunked lines and handles LF and CRLF delimiters', () => {
    const {events, lineNumbers, lines, stream} = createStream();

    stream.write(' first');
    stream.write(' line\nsecond line\r\n');

    expect(lines).toEqual(['first line', 'second line']);
    expect(lineNumbers).toEqual([1, 2]);
    expect(events.map((event) => event.input)).toEqual([
      'first line',
      'second line',
    ]);
  });

  it('flushes a final unterminated line once', () => {
    const {events, stream} = createStream();

    stream.write('final line');
    stream.flush();
    stream.flush();

    expect(events.map((event) => event.input)).toEqual(['final line']);
  });

  it('ignores blank lines and parse errors during streaming', () => {
    const {events, lineNumbers, lines, stream} = createStream();

    stream.write('\nthrow\nok\n');

    expect(lines).toEqual(['throw', 'ok']);
    expect(lineNumbers).toEqual([1, 2]);
    expect(events.map((event) => event.input)).toEqual(['ok']);
  });

  it('allows adapters to suppress emitted tool events', () => {
    const {events, stream} = createStream({
      shouldEmit: (event) => event.input !== 'duplicate',
    });

    stream.write('keep\nduplicate\n');

    expect(events.map((event) => event.input)).toEqual(['keep']);
  });
});

describe('runStreamingHarness', () => {
  it('sets PWD to the job workDir, not the directory dynobox started in', async () => {
    const workDir = realpathSync(mkdtempSync(join(tmpdir(), 'dynobox-pwd-')));
    try {
      const output = await runStreamingHarness({
        executable: process.execPath,
        args: ['-e', 'process.stdout.write(process.env.PWD ?? "")'],
        input: {prompt: '', workDir, env: {PWD: '/not/the/job'}},
        parseLine: () => ({toolEvents: []}),
      });
      expect(output.stdout).toBe(workDir);
    } finally {
      rmSync(workDir, {recursive: true, force: true});
    }
  });

  it.each([false, true])(
    'stops harness children on cancellation (ignore SIGTERM: %s)',
    async (ignoreTerm) => {
      const abort = new AbortController();
      let childStarted!: (pid: number) => void;
      const started = new Promise<number>((resolve) => {
        childStarted = resolve;
      });
      const child = `${ignoreTerm ? 'process.on("SIGTERM", () => {});' : ''}
        console.log(process.pid); setTimeout(() => {}, 3000);`;
      const parent = `require("node:child_process").spawn(
        process.execPath, ["-e", ${JSON.stringify(child)}], {stdio: "inherit"}
      ); setTimeout(() => {}, 3000);`;
      const pending = runStreamingHarness({
        executable: process.execPath,
        args: ['-e', parent],
        input: {
          prompt: '',
          workDir: process.cwd(),
          env: {},
          signal: abort.signal,
          onToolEvent: (event) => childStarted(Number(event.input)),
        },
        parseLine: (line) => ({
          toolEvents: [
            {kind: 'unknown', rawName: 'child.started', input: line},
          ],
        }),
      });
      const childPid = await started;
      const cancelledAt = Date.now();
      abort.abort();
      const output = await pending;
      expect(output.exitCode).not.toBe(0);
      expect(Date.now() - cancelledAt).toBeLessThan(2500);
      await vi.waitFor(() => expect(() => process.kill(childPid, 0)).toThrow());
    },
  );

  it('stops the harness process when the run is cancelled', async () => {
    const abort = new AbortController();
    const started = Date.now();
    const pending = runStreamingHarness({
      executable: process.execPath,
      args: ['-e', 'setInterval(() => {}, 1000)'],
      input: {
        prompt: '',
        workDir: process.cwd(),
        env: {},
        signal: abort.signal,
      },
      parseLine: () => ({toolEvents: []}),
    });
    setTimeout(() => abort.abort(), 50);
    const output = await pending;
    expect(output.exitCode).not.toBe(0);
    expect(Date.now() - started).toBeLessThan(5000);
  });

  it('marks timed-out processes and skips flushing an incomplete trailing line', async () => {
    const events: ToolEvent[] = [];
    const output = await runStreamingHarness({
      executable: process.execPath,
      args: [
        '-e',
        'process.stdout.write("complete\\npartial"); setInterval(() => {}, 1000);',
      ],
      input: {
        prompt: '',
        workDir: process.cwd(),
        env: {},
        timeoutMs: 1000,
        onToolEvent: (event) => events.push(event),
      },
      parseLine: (line) => ({
        toolEvents: [{kind: 'unknown', rawName: 'line', input: line}],
      }),
    });

    expect(output.timedOut).toBe(true);
    expect(output.stdout).toContain('partial');
    expect(events.map((event) => event.input)).toEqual(['complete']);
  });
});
