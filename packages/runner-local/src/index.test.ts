import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import {createServer, request as httpRequest, type Server} from 'node:http';
import {tmpdir} from 'node:os';
import {delimiter, join, relative} from 'node:path';

import type {IrScenario} from '@dynobox/sdk/ir';
import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {StreamableHTTPClientTransport} from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type {Transport} from '@modelcontextprotocol/sdk/shared/transport.js';
import {execaCommand} from 'execa';
import {afterEach, describe, expect, it, vi} from 'vitest';

import {HarnessTimeoutError} from './diagnostics.js';
import {FakeHarness} from './harnesses/fake.js';
import type {
  Harness,
  HarnessInput,
  HarnessResult,
  HarnessRunOutput,
  ShellToolEvent,
  ToolEvent,
} from './harnesses/index.js';
import {type HttpCapture, startHttpCapture} from './http/proxy.js';
import {
  type LocalRunnerJob,
  runJob,
  type RunJobProgressEvent,
} from './index.js';

// Tests that need HTTP mock failures swap in a fake capture for one job.
vi.mock('./http/proxy.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./http/proxy.js')>();
  return {...actual, startHttpCapture: vi.fn(actual.startHttpCapture)};
});

const PENDING_HTTP_MOCK =
  'HTTP mock for api.example.com failed on GET https://api.example.com/: did not complete before the harness finished.';

/** Uses a fake HTTP capture for the next job and returns its failures. */
function fakeHttpCapture(failureOnStop?: string): string[] {
  const failures: string[] = [];
  let stopped = false;
  const capture: HttpCapture = {
    env: {},
    events: [],
    verificationEvents: [],
    verificationFailures: [],
    beginVerification: async () => {},
    failures,
    stop: async () => {
      if (!stopped && failureOnStop !== undefined) failures.push(failureOnStop);
      stopped = true;
    },
  };
  vi.mocked(startHttpCapture).mockResolvedValueOnce(capture);
  return failures;
}

const scratchRoots: string[] = [];

function createScratchRoot(): string {
  const scratchRoot = mkdtempSync(join(tmpdir(), 'dynobox-runner-test-'));
  scratchRoots.push(scratchRoot);
  return scratchRoot;
}

afterEach(() => {
  for (const scratchRoot of scratchRoots.splice(0)) {
    rmSync(scratchRoot, {force: true, recursive: true});
  }
});

function createJob(scenario: Partial<IrScenario> = {}): LocalRunnerJob {
  return {
    id: 'job.uses-shell.0',
    iteration: 0,
    harness: 'claude-code',
    scenario: {
      id: 'scenario.uses-shell',
      name: 'uses shell',
      prompt: 'Run pnpm test.',
      harnesses: [{id: 'claude-code'}],
      setup: [],
      fixtures: [],
      cliMocks: {},
      endpoints: [],
      assertions: [],
      ...scenario,
    },
  };
}

describe('MCP adapter availability', () => {
  const mcpMocks = {
    linear: {
      tools: {
        save: {inputSchema: {type: 'object' as const}, response: {content: []}},
      },
    },
  };

  it('times out while MCP preparation is stalled', async () => {
    const harness = new RecordingHarness();
    const prepareMcp = vi.fn(() => new Promise<never>(() => {}));
    const pending = runJob(createJob({mcpMocks}), {
      scratchRoot: createScratchRoot(),
      harnesses: [
        {
          ...harness,
          prepareMcp,
          run: harness.run.bind(harness),
          extractResult: harness.extractResult.bind(harness),
        },
      ],
      timeoutMs: 30,
    });
    const result = await pending;
    expect(prepareMcp).toHaveBeenCalledOnce();
    expect(result.status).toBe('harness_failed');
    expect(result.timedOut).toBe(true);
    expect(result.mcp?.failures).toEqual(['timed_out']);
    expect(harness.inputs).toEqual([]);
  });

  it('cancels while MCP preparation is stalled', async () => {
    const harness = new RecordingHarness();
    const prepareMcp = vi.fn(() => new Promise<never>(() => {}));
    const abort = new AbortController();
    const pending = runJob(createJob({mcpMocks}), {
      scratchRoot: createScratchRoot(),
      harnesses: [
        {
          ...harness,
          prepareMcp,
          run: harness.run.bind(harness),
          extractResult: harness.extractResult.bind(harness),
        },
      ],
      signal: abort.signal,
    });
    const rejected = expect(pending).rejects.toThrow('cancel preparation');
    await vi.waitFor(() => expect(prepareMcp).toHaveBeenCalledOnce());
    abort.abort(new Error('cancel preparation'));
    await rejected;
    expect(harness.inputs).toEqual([]);
  });

  it.each([
    {
      mcpMocks: {
        linear: {
          tools: {
            save: {inputSchema: {type: 'object'}, response: {content: []}},
          },
        },
      },
    },
    {
      assertions: [
        {
          id: 'a',
          type: 'mcp.notCalled' as const,
          server: 'linear',
          tool: 'save',
        },
      ],
    },
    {
      assertions: [
        {
          id: 'a',
          type: 'anyOf' as const,
          steps: [
            {type: 'mcp.notCalled' as const, server: 'linear', tool: 'save'},
          ],
        },
      ],
    },
  ])(
    'rejects invalid or unsupported MCP execution before setup %#',
    async (scenario) => {
      const scratchRoot = createScratchRoot();
      const marker = join(scratchRoot, 'setup-ran');
      const harness = new RecordingHarness();
      await expect(
        runJob(createJob({...scenario, setup: [`touch ${marker}`]}), {
          scratchRoot,
          harnesses: [harness],
        }),
      ).rejects.toThrow(
        'mcpMocks' in scenario
          ? 'does not implement MCP mock execution'
          : 'MCP assertions require mcpMocks on the scenario',
      );
      expect(existsSync(marker)).toBe(false);
      expect(harness.inputs).toEqual([]);
    },
  );
});

describe('MCP tool evidence', () => {
  it.each([
    {
      name: 'unreceived failed call',
      received: [],
      attempts: [{id: '1', status: 'failure'}],
      passes: false,
    },
    {
      name: 'unreceived completed call',
      received: [],
      attempts: [{id: '1', status: 'success'}],
      passes: false,
    },
    {
      name: 'received tool error',
      received: ['1'],
      attempts: [{id: '1', status: 'failure'}],
      passes: true,
    },
    {
      name: 'different received input',
      received: ['2'],
      attempts: [{id: '1', status: 'failure'}],
      passes: true,
    },
    {
      name: 'received success recovers an earlier rejected attempt',
      received: ['1'],
      attempts: [
        {id: 'invalid', status: 'failure'},
        {id: '1', status: 'success'},
      ],
      passes: true,
    },
    {
      name: 'received success recovers several rejected attempts',
      received: ['1'],
      attempts: [
        {id: 'invalid', status: 'failure'},
        {id: 'invalid', status: 'failure'},
        {id: '1', status: 'success'},
      ],
      passes: true,
    },
    {
      name: 'rejected attempt between two received successes',
      received: ['1', '2'],
      attempts: [
        {id: '1', status: 'success'},
        {id: 'invalid', status: 'failure'},
        {id: '2', status: 'success'},
      ],
      passes: true,
    },
    {
      name: 'received error between two received successes',
      received: ['1', '1', '2'],
      attempts: [
        {id: '1', status: 'success'},
        {id: '1', status: 'failure'},
        {id: '2', status: 'success'},
      ],
      passes: true,
    },
    {
      name: 'a rejected retry does not cover a missing earlier success',
      received: ['2'],
      attempts: [
        {id: '1', status: 'success'},
        {id: 'invalid', status: 'failure'},
        {id: '2', status: 'success'},
      ],
      passes: false,
    },
    {
      name: 'received error response after a rejected attempt',
      received: ['1'],
      attempts: [
        {id: 'invalid', status: 'failure'},
        {id: '1', status: 'failure'},
      ],
      passes: true,
    },
    {
      name: 'received call without a status beside a rejected retry',
      received: ['1', '2'],
      attempts: [
        {id: '1', status: undefined},
        {id: 'invalid', status: 'failure'},
        {id: '2', status: 'success'},
      ],
      passes: true,
    },
    {
      name: 'attempts without a status each need a received call',
      received: ['1'],
      attempts: [
        {id: '1', status: undefined},
        {id: '2', status: undefined},
        {id: '3', status: undefined},
      ],
      passes: false,
    },
    {
      name: 'an unreceived success cannot be recovered',
      received: ['1'],
      attempts: [
        {id: 'invalid', status: 'success'},
        {id: '1', status: 'success'},
      ],
      passes: false,
    },
    {
      name: 'rejected attempt after a received call',
      received: ['1'],
      attempts: [
        {id: '1', status: 'success'},
        {id: 'invalid', status: 'failure'},
      ],
      passes: true,
    },
    {
      name: 'two received error responses',
      received: ['1', '1'],
      attempts: [
        {id: '1', status: 'failure'},
        {id: '1', status: 'failure'},
      ],
      passes: true,
    },
    {
      name: 'negative run without attempts',
      received: [],
      attempts: [],
      passes: true,
    },
    {
      name: 'null arguments for a received empty call',
      received: [null],
      attempts: [{id: null, status: 'success'}],
      passes: true,
    },
    ...[
      'list_mcp_resources',
      'read_mcp_resource',
      'mcp_other',
      'linear_internal',
      'mcp__other__save',
    ].map((rawName) => ({
      name: `unrelated event ${rawName}`,
      received: [],
      attempts: [{id: '1', status: 'success' as const, rawName}],
      passes: true,
    })),
  ] as const)('$name', async ({received, attempts, passes}) => {
    const harness: Harness = {
      id: 'opencode',
      run: async () => {
        throw new Error('ordinary run must not start');
      },
      extractResult: (raw) => ({
        ...raw,
        transcript: raw.stdout,
        finalMessage: 'OK',
        toolEvents: [],
      }),
      prepareMcp: async () => ({
        run: async (_input, servers) => {
          const client = new Client({
            name: 'runner-evidence-test',
            version: '1',
          });
          try {
            await client.connect(
              new StreamableHTTPClientTransport(
                new URL(servers.linear!.url),
              ) as Transport,
            );
            await client.listTools();
            for (const id of received)
              await client.callTool({
                name: 'save',
                arguments: id === null ? {} : {id},
              });
          } finally {
            await client.close();
          }
          return {
            harnessReady: true,
            version: 'fixture',
            output: {exitCode: 0, stdout: 'OK', stderr: '', durationMs: 1},
            toolEvents: attempts.map((attempt) => ({
              kind: 'mcp' as const,
              rawName:
                'rawName' in attempt ? attempt.rawName : 'mcp__linear__save',
              input: attempt.id === null ? null : {id: attempt.id},
              ...(attempt.status === undefined ? {} : {status: attempt.status}),
            })),
          };
        },
      }),
    };
    const job: LocalRunnerJob = {
      ...createJob({
        harnesses: [{id: 'opencode'}],
        mcpMocks: {
          linear: {
            tools: {
              save: {
                inputSchema: {type: 'object'},
                response: {
                  isError: true,
                  content: [{type: 'text', text: 'expected mock error'}],
                },
              },
            },
          },
        },
        assertions: [
          {
            id: 'evidence',
            type:
              received.length > 0 && passes ? 'mcp.called' : 'mcp.notCalled',
            server: 'linear',
            tool: 'save',
          },
        ],
      }),
      harness: 'opencode',
    };
    const result = await runJob(job, {
      scratchRoot: createScratchRoot(),
      harnesses: [harness],
    });
    expect(result.passed).toBe(passes);
    expect(result.mcp?.ready).toBe(passes);
    if (passes) {
      expect(result.status).toBe('passed');
      expect(result.assertionResults[0]).toMatchObject({passed: true});
    } else {
      expect(result.status).toBe('harness_failed');
      expect(result.mcp?.failures).toContain('execution_failed');
      expect(result.diagnostics.join('\n')).toContain(
        'Harness reported mcp__linear__save, but the MCP mock did not receive a matching call.',
      );
      expect(result.assertionResults).toEqual([]);
    }
  });
});

class RecordingHarness implements Harness {
  readonly id = 'claude-code' as const;

  readonly inputs: HarnessInput[] = [];
  setupMarkerExistsAtRun = false;

  constructor(
    private readonly response: HarnessRunOutput = {
      exitCode: 0,
      stdout: 'fake output',
      stderr: '',
      durationMs: 100,
    },
    private readonly toolEvents: ToolEvent[] = [],
    private readonly probeVersion: () => Promise<string | null> = async () =>
      null,
    private readonly onRun: () => void = () => undefined,
  ) {}

  version(): Promise<string | null> {
    return this.probeVersion();
  }

  async run(input: HarnessInput): Promise<HarnessRunOutput> {
    this.onRun();
    this.inputs.push(input);
    this.setupMarkerExistsAtRun = existsSync(join(input.workDir, 'setup.txt'));
    return this.response;
  }

  extractResult(raw: HarnessRunOutput): HarnessResult {
    return {
      exitCode: raw.exitCode,
      durationMs: raw.durationMs,
      transcript: raw.stdout,
      finalMessage: raw.stdout || undefined,
      toolEvents: this.toolEvents,
    };
  }
}

class ThrowingHarness implements Harness {
  readonly id = 'claude-code' as const;

  async run(_input: HarnessInput): Promise<HarnessRunOutput> {
    throw new Error('agent crashed');
  }

  extractResult(_raw: HarnessRunOutput): HarnessResult {
    throw new Error('unreachable');
  }
}

class ToolStreamingHarness implements Harness {
  readonly id = 'claude-code' as const;

  async run(input: HarnessInput): Promise<HarnessRunOutput> {
    input.onToolEvent?.({
      kind: 'shell',
      rawName: 'Bash',
      input: {command: 'pnpm test'},
      command: 'pnpm test',
    } as ShellToolEvent);

    return {
      exitCode: 0,
      stdout: 'fake output',
      stderr: '',
      durationMs: 100,
    };
  }

  extractResult(raw: HarnessRunOutput): HarnessResult {
    return {
      exitCode: raw.exitCode,
      durationMs: raw.durationMs,
      transcript: raw.stdout,
      finalMessage: raw.stdout,
      toolEvents: [
        {
          kind: 'shell',
          rawName: 'Bash',
          input: {command: 'pnpm test'},
          command: 'pnpm test',
        } as ShellToolEvent,
      ],
    };
  }
}

class ProxyRequestHarness implements Harness {
  readonly id = 'claude-code' as const;

  constructor(private readonly targetUrl: string) {}

  async run(input: HarnessInput): Promise<HarnessRunOutput> {
    const proxyUrl = input.env.HTTP_PROXY;
    if (proxyUrl === undefined) {
      throw new Error('HTTP_PROXY was not provided');
    }

    await requestThroughProxy(proxyUrl, this.targetUrl);
    return {
      exitCode: 0,
      stdout: 'fetched endpoint',
      stderr: '',
      durationMs: 100,
    };
  }

  extractResult(raw: HarnessRunOutput): HarnessResult {
    return {
      exitCode: raw.exitCode,
      durationMs: raw.durationMs,
      transcript: raw.stdout,
      finalMessage: raw.stdout,
      toolEvents: [],
    };
  }
}

class CommandHarness implements Harness {
  readonly id = 'claude-code' as const;
  readonly inputs: HarnessInput[] = [];

  constructor(
    private readonly command: string,
    readonly executable = 'claude',
  ) {}

  async run(input: HarnessInput): Promise<HarnessRunOutput> {
    this.inputs.push(input);
    const startedAt = Date.now();
    const result = await execaCommand(this.command, {
      cwd: input.workDir,
      env: {...process.env, ...input.env},
      reject: false,
      shell: true,
      ...(input.timeoutMs === undefined ? {} : {timeout: input.timeoutMs}),
    });
    return {
      exitCode: result.exitCode ?? 1,
      stdout: result.stdout,
      stderr: result.stderr,
      durationMs: Date.now() - startedAt,
    };
  }

  extractResult(raw: HarnessRunOutput): HarnessResult {
    return {
      exitCode: raw.exitCode,
      durationMs: raw.durationMs,
      transcript: raw.stdout,
      finalMessage: raw.stdout || undefined,
      toolEvents: [],
    };
  }
}

describe('runJob cancellation', () => {
  it('rejects instead of reporting setup_failed when setup is cancelled', async () => {
    const abort = new AbortController();
    const harness = new RecordingHarness();
    await expect(
      runJob(createJob({setup: ['sleep 5']}), {
        scratchRoot: createScratchRoot(),
        harnesses: [harness],
        signal: abort.signal,
        onProgress: (event) => {
          if (event.type === 'setup.started')
            abort.abort(new Error('cancel setup'));
        },
      }),
    ).rejects.toThrow('cancel setup');
    expect(harness.inputs).toEqual([]);
  });

  it('rejects instead of reporting harness_failed when the harness is cancelled', async () => {
    const abort = new AbortController();
    const harness = new RecordingHarness(
      {exitCode: 1, stdout: '', stderr: '', durationMs: 1},
      [],
      async () => null,
      () => abort.abort(new Error('cancel harness')),
    );
    await expect(
      runJob(createJob(), {
        scratchRoot: createScratchRoot(),
        harnesses: [harness],
        signal: abort.signal,
      }),
    ).rejects.toThrow('cancel harness');
  });
});

describe('runJob', () => {
  it('creates a work directory under scratchRoot and returns it as an artifact', async () => {
    const scratchRoot = createScratchRoot();
    const result = await runJob(createJob(), {
      scratchRoot,
      harnesses: [new RecordingHarness()],
    });

    expect(result.status).toBe('passed');
    expect(result.passed).toBe(true);
    expect(result.timing).toMatchObject({
      setupMs: 0,
      harnessMs: 100,
    });
    expect(result.timing.totalMs).toBeGreaterThanOrEqual(100);
    expect(existsSync(result.workDir)).toBe(true);
    expect(relative(scratchRoot, result.workDir)).toMatch(/^dynobox-job-/);
    expect(result.artifacts).toEqual([
      {kind: 'work_dir', path: result.workDir},
    ]);
  });

  it('records a harness version without failing the run when discovery fails', async () => {
    const scratchRoot = createScratchRoot();
    const harness = new RecordingHarness(undefined, [], async () => {
      throw new Error('version unavailable');
    });

    const result = await runJob(createJob(), {
      scratchRoot,
      harnesses: [harness],
    });

    expect(result).toMatchObject({status: 'passed', harnessVersion: null});
  });

  it('probes the harness version without delaying harness execution', async () => {
    const scratchRoot = createScratchRoot();
    let releaseVersion: ((version: string) => void) | undefined;
    const version = new Promise<string>((resolve) => {
      releaseVersion = resolve;
    });
    let markRunStarted: (() => void) | undefined;
    const runStarted = new Promise<void>((resolve) => {
      markRunStarted = resolve;
    });
    const harness = new RecordingHarness(
      undefined,
      [],
      () => version,
      () => markRunStarted?.(),
    );

    const run = runJob(createJob(), {scratchRoot, harnesses: [harness]});
    const startedBeforeVersion = await Promise.race([
      runStarted.then(() => true),
      new Promise<false>((resolve) => setTimeout(() => resolve(false), 250)),
    ]);
    releaseVersion?.('1.2.3');
    const result = await run;

    expect(startedBeforeVersion).toBe(true);
    expect(result.harnessVersion).toBe('1.2.3');
  });

  it('runs setup before invoking the harness', async () => {
    const scratchRoot = createScratchRoot();
    const harness = new RecordingHarness();

    const result = await runJob(
      createJob({
        setup: [
          "node -e \"require('node:fs').writeFileSync('setup.txt', 'ready')\"",
        ],
      }),
      {scratchRoot, harnesses: [harness]},
    );

    expect(result.status).toBe('passed');
    expect(result.setupResult.success).toBe(true);
    expect(result.setupResult.logs).toHaveLength(1);
    expect(harness.inputs).toHaveLength(1);
    expect(harness.setupMarkerExistsAtRun).toBe(true);
  });

  it('uses the real PATH for setup and the mocked PATH for the harness', async () => {
    const scratchRoot = createScratchRoot();
    const realBin = join(scratchRoot, 'real-bin');
    const executable = join(realBin, 'mocked-cli');
    mkdirSync(realBin, {recursive: true});
    writeFileSync(executable, '#!/bin/sh\nprintf real', {
      mode: 0o755,
    });
    const harness = new CommandHarness('mocked-cli harness');
    const originalPath = process.env.PATH;

    const result = await runJob(
      createJob({
        setup: ['mocked-cli > setup.txt'],
        cliMocks: {
          'mocked-cli': {
            response: {exitCode: 0, stdout: 'mocked', stderr: ''},
          },
        },
      }),
      {
        scratchRoot,
        harnesses: [harness],
        env: {PATH: `${realBin}${delimiter}${process.env.PATH ?? ''}`},
      },
    );

    expect(result.status).toBe('passed');
    expect(readFileSync(join(result.workDir, 'setup.txt'), 'utf8')).toBe(
      'real',
    );
    expect(result.harnessOutput?.stdout).toBe('mocked');
    expect(harness.inputs[0]?.cliMocksEnabled).toBe(true);
    expect(result.cliMockCalls).toEqual([
      expect.objectContaining({
        executable: 'mocked-cli',
        argv: ['harness'],
        stdout: 'mocked',
      }),
    ]);
    expect(existsSync(join(result.workDir, '.dynobox'))).toBe(false);
    expect(process.env.PATH).toBe(originalPath);
  });

  it('preserves a package script shell configured by project npmrc', async () => {
    const scratchRoot = createScratchRoot();
    const setupProject = `node -e 'const fs=require("node:fs");const path=require("node:path");fs.writeFileSync("package.json",JSON.stringify({scripts:{test:"mocked-cli package"}}));fs.writeFileSync("custom-shell","#!/bin/sh\\nprintf configured > shell-marker\\nexec /bin/sh \\"$@\\"\\n",{mode:0o755});fs.writeFileSync(".npmrc","script-shell="+path.join(process.cwd(),"custom-shell")+"\\n")'`;

    const result = await runJob(
      createJob({
        setup: [setupProject],
        cliMocks: {
          'mocked-cli': {
            response: {exitCode: 0, stdout: 'mocked', stderr: ''},
          },
        },
      }),
      {
        scratchRoot,
        harnesses: [new CommandHarness('npm run test --silent')],
      },
    );

    expect(result.status).toBe('passed');
    expect(result.harnessOutput?.stdout).toBe('mocked');
    expect(readFileSync(join(result.workDir, 'shell-marker'), 'utf8')).toBe(
      'configured',
    );
  });

  it('ignores empty npm script-shell sentinel values', async () => {
    const scratchRoot = createScratchRoot();
    const result = await runJob(
      createJob({
        setup: [
          `node -e 'require("node:fs").writeFileSync("package.json",JSON.stringify({scripts:{test:"mocked-cli package"}}))'`,
        ],
        cliMocks: {
          'mocked-cli': {
            response: {exitCode: 0, stdout: 'mocked', stderr: ''},
          },
        },
      }),
      {
        scratchRoot,
        harnesses: [new CommandHarness('npm run test --silent')],
        env: {NPM_CONFIG_SCRIPT_SHELL: 'null'},
      },
    );

    expect(result.status).toBe('passed');
    expect(result.harnessOutput?.stdout).toBe('mocked');
  });

  it('provides CLI mocks to verification commands', async () => {
    const scratchRoot = createScratchRoot();
    const result = await runJob(
      createJob({
        cliMocks: {
          'mocked-cli': {
            response: {exitCode: 0, stdout: 'verified', stderr: ''},
          },
        },
        assertions: [
          {
            id: 'assertion.verify.0',
            type: 'verify.command',
            command: 'mocked-cli verify',
            exitCode: 0,
            stdout: {equals: 'verified'},
          },
        ],
      }),
      {scratchRoot, harnesses: [new RecordingHarness()]},
    );

    expect(result.status).toBe('passed');
    expect(result.cliMockCalls).toEqual([
      expect.objectContaining({
        executable: 'mocked-cli',
        argv: ['verify'],
      }),
    ]);
  });

  it('uses only harness-phase CLI mock calls for observation assertions', async () => {
    const scratchRoot = createScratchRoot();
    const result = await runJob(
      createJob({
        cliMocks: {
          'mocked-cli': {
            response: {exitCode: 0, stdout: '', stderr: ''},
          },
        },
        assertions: [
          {
            id: 'assertion.command.0',
            type: 'command.called',
            executable: 'mocked-cli',
            command: {args: ['harness']},
          },
          {
            id: 'assertion.command.1',
            type: 'command.notCalled',
            executable: 'mocked-cli',
            command: {args: ['verify']},
          },
          {
            id: 'assertion.verify.0',
            type: 'verify.command',
            command: 'mocked-cli verify',
            exitCode: 0,
          },
        ],
      }),
      {
        scratchRoot,
        harnesses: [new CommandHarness('mocked-cli harness')],
      },
    );

    expect(result.status).toBe('passed');
    expect(
      result.assertionResults.map((assertion) => assertion.passed),
    ).toEqual([true, true, true]);
    expect(result.harnessCliMockCallCount).toBe(1);
    expect(result.cliMockCalls.map((call) => call.argv)).toEqual([
      ['harness'],
      ['verify'],
    ]);
  });

  it('rejects a CLI mock that collides with the harness executable', async () => {
    const scratchRoot = createScratchRoot();
    const harness = new CommandHarness('mocked-cli', 'mocked-cli');
    const events: RunJobProgressEvent[] = [];

    const result = await runJob(
      createJob({
        cliMocks: {
          'mocked-cli': {
            response: {exitCode: 0, stdout: '', stderr: ''},
          },
        },
      }),
      {
        scratchRoot,
        harnesses: [harness],
        onProgress: (event) => events.push(event),
      },
    );

    expect(result.status).toBe('harness_failed');
    expect(result.diagnostics[0]).toContain('conflicts with harness');
    expect(harness.inputs).toEqual([]);
    expect(
      events.filter((event) => event.type.startsWith('harness.')),
    ).toMatchObject([
      {type: 'harness.started'},
      {type: 'harness.completed', success: false},
    ]);
  });

  it('rejects a CLI mock that collides with a harness executable path', async () => {
    const scratchRoot = createScratchRoot();
    const harness = new CommandHarness(
      'mocked-cli',
      '/usr/local/bin/mocked-cli',
    );

    const result = await runJob(
      createJob({
        cliMocks: {
          'mocked-cli': {
            response: {exitCode: 0, stdout: '', stderr: ''},
          },
        },
      }),
      {scratchRoot, harnesses: [harness]},
    );

    expect(result.status).toBe('harness_failed');
    expect(result.diagnostics[0]).toContain('conflicts with harness');
    expect(harness.inputs).toEqual([]);
  });

  it('reports CLI mock initialization errors as harness failures', async () => {
    const scratchRoot = createScratchRoot();
    const harness = new RecordingHarness();

    const result = await runJob(
      createJob({
        cliMocks: {
          'invalid/name': {
            response: {exitCode: 0, stdout: '', stderr: ''},
          },
        },
      }),
      {scratchRoot, harnesses: [harness]},
    );

    expect(result.status).toBe('harness_failed');
    expect(result.diagnostics[0]).toContain('CLI mocks failed to initialize');
    expect(harness.inputs).toEqual([]);
  });

  it('fails the harness when it ignores CLI mock exhaustion', async () => {
    const scratchRoot = createScratchRoot();
    const result = await runJob(
      createJob({
        cliMocks: {
          'mocked-cli': {
            responses: [{exitCode: 0, stdout: '', stderr: ''}],
            onExhausted: 'error',
          },
        },
      }),
      {
        scratchRoot,
        harnesses: [
          new CommandHarness(
            'mocked-cli first; mocked-cli second >/dev/null 2>&1 || true',
          ),
        ],
      },
    );

    expect(result.harnessOutput?.exitCode).toBe(0);
    expect(result.status).toBe('harness_failed');
    expect(result.cliMockCalls).toHaveLength(2);
    expect(result.diagnostics[0]).toContain('exhausted');
  });

  it('fails and records a CLI mock still pending when the harness exits', async () => {
    const scratchRoot = createScratchRoot();
    const result = await runJob(
      createJob({
        cliMocks: {
          'mocked-cli': {
            handler: async ({cwd}) => {
              writeFileSync(join(cwd, 'handler-started'), '');
              return new Promise<never>(() => undefined);
            },
          },
        },
      }),
      {
        scratchRoot,
        harnesses: [
          new CommandHarness(
            'mocked-cli pending >/dev/null 2>&1 & while [ ! -f handler-started ]; do sleep 0.01; done',
          ),
        ],
      },
    );

    expect(result.status).toBe('harness_failed');
    expect(result.cliMockCalls).toEqual([
      expect.objectContaining({
        executable: 'mocked-cli',
        argv: ['pending'],
        exitCode: 1,
      }),
    ]);
    expect(result.diagnostics[0]).toContain('did not complete');
  });

  it('includes pending mock failures when the harness throws', async () => {
    const scratchRoot = createScratchRoot();
    const harness: Harness = {
      id: 'claude-code',
      async run(input) {
        await execaCommand(
          'mocked-cli pending >/dev/null 2>&1 & while [ ! -f handler-started ]; do sleep 0.01; done',
          {
            cwd: input.workDir,
            env: {...process.env, ...input.env},
            reject: false,
            shell: true,
          },
        );
        throw new Error('agent crashed');
      },
      extractResult() {
        throw new Error('unreachable');
      },
    };

    const result = await runJob(
      createJob({
        cliMocks: {
          'mocked-cli': {
            handler: ({cwd}) => {
              writeFileSync(join(cwd, 'handler-started'), '');
              return new Promise<never>(() => undefined);
            },
          },
        },
      }),
      {scratchRoot, harnesses: [harness]},
    );

    expect(result.status).toBe('harness_failed');
    expect(result.cliMockCalls).toEqual([
      expect.objectContaining({executable: 'mocked-cli', exitCode: 1}),
    ]);
    expect(result.diagnostics).toEqual([
      'Harness "claude-code" failed to run: agent crashed',
      expect.stringContaining('did not complete'),
    ]);
  });

  it('preserves verification mock failures even when assertions accept the exit code', async () => {
    const scratchRoot = createScratchRoot();
    const events: RunJobProgressEvent[] = [];
    const result = await runJob(
      createJob({
        cliMocks: {
          'mocked-cli': {
            responses: [{exitCode: 0, stdout: '', stderr: ''}],
            onExhausted: 'error',
          },
        },
        assertions: [
          {
            id: 'assertion.verify.0',
            type: 'verify.command',
            command: 'mocked-cli first',
            exitCode: 0,
          },
          {
            id: 'assertion.verify.1',
            type: 'verify.command',
            command: 'mocked-cli second',
            exitCode: 1,
          },
        ],
      }),
      {
        scratchRoot,
        harnesses: [new RecordingHarness()],
        onProgress: (event) => events.push(event),
      },
    );

    expect(result.assertionResults.every((assertion) => assertion.passed)).toBe(
      true,
    );
    expect(result.status).toBe('assertion_failed');
    expect(result.verificationFailed).toBe(true);
    expect(result.diagnostics[0]).toContain('exhausted');
    expect(events.at(-1)).toMatchObject({
      type: 'assertions.completed',
      verificationFailed: true,
    });
  });

  it('passes prompt, workDir, env, and timeout to the harness', async () => {
    const scratchRoot = createScratchRoot();
    const harness = new RecordingHarness();
    const env = {DYNOBOX_TEST_ENV: 'available'};

    const result = await runJob(createJob(), {
      scratchRoot,
      harnesses: [harness],
      env,
      timeoutMs: 1234,
    });

    expect(result.status).toBe('passed');
    expect(harness.inputs[0]).toMatchObject({
      prompt: 'Run pnpm test.',
      workDir: result.workDir,
      env,
      timeoutMs: 1234,
    });
  });

  it('runs verify.command assertions after a successful harness', async () => {
    const scratchRoot = createScratchRoot();
    const command =
      'node -e "process.stdout.write(process.env.DYNOBOX_TEST_ENV ?? \'\')"';

    const result = await runJob(
      createJob({
        assertions: [
          {
            id: 'assertion.verify.0',
            type: 'verify.command',
            command,
            exitCode: 0,
            stdout: {equals: 'available'},
          },
        ],
      }),
      {
        scratchRoot,
        harnesses: [new RecordingHarness()],
        env: {DYNOBOX_TEST_ENV: 'available'},
      },
    );

    expect(result.status).toBe('passed');
    expect(result.harnessResult?.toolEvents).toEqual([]);
    expect(result.assertionResults[0]).toMatchObject({
      assertionId: 'assertion.verify.0',
      type: 'verify.command',
      passed: true,
      evidence: {
        command,
        exitCode: 0,
        stdout: 'available',
        stderr: '',
      },
    });
  });

  it('evaluates artifact assertions before running verify.command assertions', async () => {
    const scratchRoot = createScratchRoot();

    const result = await runJob(
      createJob({
        assertions: [
          {
            id: 'assertion.artifact.0',
            type: 'artifact.exists',
            path: 'created.txt',
          },
          {
            id: 'assertion.verify.0',
            type: 'verify.command',
            command:
              "node -e \"require('node:fs').writeFileSync('created.txt', 'created')\"",
            exitCode: 0,
          },
        ],
      }),
      {scratchRoot, harnesses: [new RecordingHarness()]},
    );

    expect(result.status).toBe('assertion_failed');
    expect(result.assertionResults).toMatchObject([
      {assertionId: 'assertion.artifact.0', passed: false},
      {assertionId: 'assertion.verify.0', passed: true},
    ]);
  });

  it('passes the job model to the harness', async () => {
    const scratchRoot = createScratchRoot();
    const harness = new RecordingHarness();

    const result = await runJob(
      {...createJob(), model: 'sonnet'},
      {scratchRoot, harnesses: [harness]},
    );

    expect(result.status).toBe('passed');
    expect(result.model).toBe('sonnet');
    expect(harness.inputs[0]).toMatchObject({model: 'sonnet'});
  });

  it('passes the job permission mode to the harness', async () => {
    const scratchRoot = createScratchRoot();
    const harness = new RecordingHarness();

    const result = await runJob(
      {...createJob(), permissionMode: 'dangerous'},
      {scratchRoot, harnesses: [harness]},
    );

    expect(result.status).toBe('passed');
    expect(result.permissionMode).toBe('dangerous');
    expect(harness.inputs[0]).toMatchObject({permissionMode: 'dangerous'});
  });

  it('works with FakeHarness and passing tool assertions', async () => {
    const scratchRoot = createScratchRoot();
    const shellEvent: ShellToolEvent = {
      kind: 'shell',
      rawName: 'Bash',
      input: {command: 'pnpm test'},
      command: 'pnpm test',
    };
    const harness = new FakeHarness(undefined, {toolEvents: [shellEvent]});

    const result = await runJob(
      createJob({
        assertions: [
          {
            id: 'assertion.uses-shell.0',
            type: 'tool.called',
            tool: 'shell',
            command: {includes: 'pnpm test'},
          },
        ],
      }),
      {scratchRoot, harnesses: [harness]},
    );

    expect(result.status).toBe('passed');
    expect(result.assertionResults).toHaveLength(1);
    expect(result.assertionResults[0]).toMatchObject({passed: true});
    expect(result.timing).toMatchObject({
      setupMs: 0,
      harnessMs: 100,
    });
    expect(result.harnessResult?.toolEvents).toEqual([shellEvent]);
  });

  it('passes anyOf when a branch matches observed tool events', async () => {
    const scratchRoot = createScratchRoot();
    const shellEvent: ShellToolEvent = {
      kind: 'shell',
      rawName: 'Bash',
      input: {command: 'cat package.json'},
      command: 'cat package.json',
    };
    const harness = new FakeHarness(undefined, {toolEvents: [shellEvent]});

    const result = await runJob(
      createJob({
        assertions: [
          {
            id: 'assertion.flexible-read.0',
            type: 'anyOf',
            steps: [
              {
                type: 'tool.called',
                tool: 'read_file',
                path: 'package.json',
              },
              {
                type: 'command.called',
                executable: 'cat',
                command: {args: ['package.json']},
              },
            ],
          },
        ],
      }),
      {scratchRoot, harnesses: [harness]},
    );

    expect(result.status).toBe('passed');
    expect(result.assertionResults[0]).toMatchObject({
      passed: true,
      evidence: {kind: 'anyOf', branchIndex: 2},
    });
  });

  it('evaluates artifact assertions against the job work directory', async () => {
    const scratchRoot = createScratchRoot();

    const result = await runJob(
      createJob({
        setup: [
          "node -e \"require('node:fs').writeFileSync('CHANGELOG.md', 'dynobox@0.0.4')\"",
        ],
        assertions: [
          {
            id: 'assertion.uses-shell.0',
            type: 'artifact.contains',
            path: 'CHANGELOG.md',
            text: 'dynobox@0.0.4',
          },
          {
            id: 'assertion.uses-shell.1',
            type: 'artifact.notExists',
            path: 'scratch.tmp',
          },
        ],
      }),
      {scratchRoot, harnesses: [new FakeHarness()]},
    );

    expect(result.status).toBe('passed');
    expect(result.assertionResults.map((entry) => entry.passed)).toEqual([
      true,
      true,
    ]);
  });

  it('captures artifact.unchanged baselines before the harness runs', async () => {
    const scratchRoot = createScratchRoot();
    const harness = new RecordingHarness(undefined, []);
    // Mutate the file during the harness run after setup wrote the baseline.
    harness.run = async (input) => {
      const {writeFileSync} = await import('node:fs');
      writeFileSync(join(input.workDir, 'stable.txt'), 'changed');
      return {
        exitCode: 0,
        stdout: 'ok',
        stderr: '',
        durationMs: 10,
      };
    };

    const result = await runJob(
      createJob({
        setup: [
          "node -e \"require('node:fs').writeFileSync('stable.txt', 'baseline')\"",
        ],
        assertions: [
          {
            id: 'assertion.stable.0',
            type: 'artifact.unchanged',
            path: 'stable.txt',
          },
        ],
      }),
      {scratchRoot, harnesses: [harness]},
    );

    expect(result.status).toBe('assertion_failed');
    expect(result.assertionResults[0]).toMatchObject({
      passed: false,
      message: expect.stringContaining('contents differ'),
    });
  });

  it('passes artifact.unchanged when the harness leaves the file byte-identical', async () => {
    const scratchRoot = createScratchRoot();

    const result = await runJob(
      createJob({
        setup: [
          "node -e \"require('node:fs').writeFileSync('stable.txt', 'baseline')\"",
        ],
        assertions: [
          {
            id: 'assertion.stable.0',
            type: 'artifact.unchanged',
            path: 'stable.txt',
          },
        ],
      }),
      {scratchRoot, harnesses: [new FakeHarness()]},
    );

    expect(result.status).toBe('passed');
    expect(result.assertionResults[0]).toMatchObject({passed: true});
  });

  it('keeps invalid artifact.unchanged baselines assertion-level without blocking the harness', async () => {
    const scratchRoot = createScratchRoot();
    const harness = new RecordingHarness();

    const result = await runJob(
      createJob({
        assertions: [
          {
            id: 'assertion.stable.0',
            type: 'artifact.unchanged',
            path: 'missing.txt',
          },
        ],
      }),
      {scratchRoot, harnesses: [harness]},
    );

    expect(harness.inputs).toHaveLength(1);
    expect(result.status).toBe('assertion_failed');
    expect(result.assertionResults[0]?.message).toContain(
      'before the harness started',
    );
  });

  it('runs nested anyOf verification branches without mutating observation results', async () => {
    const scratchRoot = createScratchRoot();

    const result = await runJob(
      createJob({
        assertions: [
          {
            id: 'assertion.flexible.0',
            type: 'anyOf',
            steps: [
              {type: 'artifact.notExists', path: 'created.txt'},
              {
                type: 'verify.command',
                command:
                  "node -e \"require('node:fs').writeFileSync('created.txt', 'created')\"",
                exitCode: 0,
              },
            ],
          },
        ],
      }),
      {scratchRoot, harnesses: [new RecordingHarness()]},
    );

    expect(result.status).toBe('passed');
    expect(result.assertionResults[0]).toMatchObject({
      passed: true,
      // Observation branch was cached before verify created the file.
      evidence: {kind: 'anyOf', branchIndex: 1},
    });
  });

  it('passes anyOf via nested verify when observation branches fail', async () => {
    const scratchRoot = createScratchRoot();

    const result = await runJob(
      createJob({
        assertions: [
          {
            id: 'assertion.flexible.0',
            type: 'anyOf',
            steps: [
              {type: 'artifact.exists', path: 'missing.txt'},
              {
                type: 'verify.command',
                command: 'node -e "process.exit(0)"',
                exitCode: 0,
              },
            ],
          },
        ],
      }),
      {scratchRoot, harnesses: [new RecordingHarness()]},
    );

    expect(result.status).toBe('passed');
    expect(result.assertionResults[0]).toMatchObject({
      passed: true,
      evidence: {kind: 'anyOf', branchIndex: 2},
    });
  });

  it('evaluates harness transcript and final message assertions', async () => {
    const scratchRoot = createScratchRoot();

    const result = await runJob(
      createJob({
        assertions: [
          {
            id: 'assertion.uses-shell.0',
            type: 'transcript.contains',
            text: 'EOTP',
          },
          {
            id: 'assertion.uses-shell.1',
            type: 'finalMessage.contains',
            text: 'working tree is dirty',
          },
        ],
      }),
      {
        scratchRoot,
        harnesses: [
          new FakeHarness({stdout: 'transcript EOTP\nworking tree is dirty'}),
        ],
      },
    );

    expect(result.status).toBe('passed');
    expect(
      result.assertionResults.map((assertion) => assertion.passed),
    ).toEqual([true, true]);
  });

  it('evaluates ordered shell sequences through runJob', async () => {
    const scratchRoot = createScratchRoot();
    const toolEvents: ShellToolEvent[] = [
      {
        kind: 'shell',
        rawName: 'Bash',
        input: {command: 'git status'},
        command: 'git status',
      },
      {
        kind: 'shell',
        rawName: 'Bash',
        input: {command: 'git commit -m test'},
        command: 'git commit -m test',
      },
    ];

    const result = await runJob(
      createJob({
        assertions: [
          {
            id: 'assertion.uses-shell.0',
            type: 'sequence.inOrder',
            steps: [
              {
                type: 'tool.called',
                tool: 'shell',
                command: {includes: 'git status'},
              },
              {
                type: 'tool.called',
                tool: 'shell',
                command: {includes: 'git commit'},
              },
            ],
          },
        ],
      }),
      {scratchRoot, harnesses: [new FakeHarness(undefined, {toolEvents})]},
    );

    expect(result.status).toBe('passed');
    expect(result.assertionResults[0]).toMatchObject({passed: true});
  });

  it('emits progress events for a passing job', async () => {
    const scratchRoot = createScratchRoot();
    const events: RunJobProgressEvent[] = [];
    const shellEvent: ShellToolEvent = {
      kind: 'shell',
      rawName: 'Bash',
      input: {command: 'pnpm test'},
      command: 'pnpm test',
    };

    const result = await runJob(
      createJob({
        setup: ['node --version'],
        assertions: [
          {
            id: 'assertion.uses-shell.0',
            type: 'tool.called',
            tool: 'shell',
          },
        ],
      }),
      {
        scratchRoot,
        harnesses: [new FakeHarness(undefined, {toolEvents: [shellEvent]})],
        onProgress: (event) => events.push(event),
      },
    );

    expect(result.status).toBe('passed');
    expect(events.map((event) => event.type)).toEqual([
      'fixtures.started',
      'fixtures.completed',
      'setup.started',
      'setup.completed',
      'harness.started',
      'harness.completed',
      'assertions.started',
      'assertions.completed',
    ]);
    expect(events[2]).toMatchObject({commandCount: 1});
    expect(events[5]).toMatchObject({
      harnessId: 'claude-code',
      success: true,
      exitCode: 0,
      durationMs: 100,
    });
    expect(events[6]).toMatchObject({assertionCount: 1});
    expect(events[7]).toMatchObject({
      assertionResults: [{passed: true}],
    });
  });

  it('re-emits live harness tool events with a running count', async () => {
    const scratchRoot = createScratchRoot();
    const events: RunJobProgressEvent[] = [];

    const result = await runJob(
      createJob({
        assertions: [
          {
            id: 'assertion.uses-shell.0',
            type: 'tool.called',
            tool: 'shell',
          },
        ],
      }),
      {
        scratchRoot,
        harnesses: [new ToolStreamingHarness()],
        onProgress: (event) => events.push(event),
      },
    );

    expect(result.status).toBe('passed');
    expect(events.map((event) => event.type)).toEqual([
      'fixtures.started',
      'fixtures.completed',
      'setup.started',
      'setup.completed',
      'harness.started',
      'harness.tool',
      'harness.completed',
      'assertions.started',
      'assertions.completed',
    ]);
    expect(events[5]).toMatchObject({
      type: 'harness.tool',
      harnessId: 'claude-code',
      toolCount: 1,
      toolEvent: {kind: 'shell', command: 'pnpm test'},
    });
    expect(events[6]).toMatchObject({
      type: 'harness.completed',
      toolCount: 1,
    });
  });

  it('returns assertion_failed when assertions fail', async () => {
    const scratchRoot = createScratchRoot();

    const result = await runJob(
      createJob({
        assertions: [
          {
            id: 'assertion.uses-shell.0',
            type: 'tool.called',
            tool: 'shell',
          },
        ],
      }),
      {scratchRoot, harnesses: [new FakeHarness()]},
    );

    expect(result.status).toBe('assertion_failed');
    expect(result.passed).toBe(false);
    expect(result.assertionResults).toHaveLength(1);
    expect(result.assertionResults[0]).toMatchObject({
      passed: false,
      message: 'Expected tool "shell" to be called, but observed none.',
    });
  });

  it('adds permission warnings without changing pass/fail status', async () => {
    const scratchRoot = createScratchRoot();
    const deniedGitCommit: ShellToolEvent = {
      kind: 'shell',
      rawName: 'Bash',
      input: {command: 'git commit -m test'},
      command: 'git commit -m test',
      status: 'failure',
      message: 'Permission denied',
    };

    const result = await runJob(createJob(), {
      scratchRoot,
      harnesses: [new FakeHarness(undefined, {toolEvents: [deniedGitCommit]})],
    });

    expect(result.status).toBe('passed');
    expect(result.passed).toBe(true);
    expect(result.warnings).toEqual([
      {
        kind: 'permission_denied',
        message:
          'Harness blocked a tool action. Use --permission-mode dangerous only for trusted evals that intentionally need this access.',
        tool: {
          kind: 'shell',
          rawName: 'Bash',
          command: 'git commit -m test',
        },
      },
    ]);
  });

  it('recognizes OpenCode permission rejection warnings', async () => {
    const scratchRoot = createScratchRoot();
    const rejectedEdit: ToolEvent = {
      kind: 'edit_file',
      rawName: 'apply_patch',
      input: {patchText: '*** Begin Patch'},
      status: 'failure',
      message: 'The user rejected permission to use this specific tool call.',
    };

    const result = await runJob(createJob(), {
      scratchRoot,
      harnesses: [new FakeHarness(undefined, {toolEvents: [rejectedEdit]})],
    });

    expect(result.warnings).toHaveLength(1);
    expect(result.warnings[0]).toMatchObject({
      kind: 'permission_denied',
      tool: {kind: 'edit_file', rawName: 'apply_patch'},
    });
  });

  it('recognizes explicit OpenCode deny-rule warnings', async () => {
    const scratchRoot = createScratchRoot();
    const deniedEdit: ToolEvent = {
      kind: 'edit_file',
      rawName: 'apply_patch',
      input: {patchText: '*** Begin Patch'},
      status: 'failure',
      message:
        'The user has specified a rule which prevents you from using this specific tool call.',
    };

    const result = await runJob(createJob(), {
      scratchRoot,
      harnesses: [new FakeHarness(undefined, {toolEvents: [deniedEdit]})],
    });

    expect(result.warnings).toHaveLength(1);
    expect(result.warnings[0]?.kind).toBe('permission_denied');
  });

  it('does not warn for ordinary failed tool events', async () => {
    const scratchRoot = createScratchRoot();
    const failedTestCommand: ShellToolEvent = {
      kind: 'shell',
      rawName: 'Bash',
      input: {command: 'pnpm test'},
      command: 'pnpm test',
      status: 'failure',
      message: 'A lint rule blocks this build.',
    };

    const result = await runJob(createJob(), {
      scratchRoot,
      harnesses: [
        new FakeHarness(undefined, {toolEvents: [failedTestCommand]}),
      ],
    });

    expect(result.status).toBe('passed');
    expect(result.warnings).toEqual([]);
  });

  it('represents unmet HTTP assertions as assertion results', async () => {
    const scratchRoot = createScratchRoot();

    const result = await runJob(
      createJob({
        endpoints: [
          {
            id: 'endpoint.uses-shell.getUser',
            key: 'getUser',
            method: 'GET',
            url: 'https://api.example.com/user',
          },
        ],
        assertions: [
          {
            id: 'assertion.uses-shell.0',
            type: 'http.called',
            endpointId: 'endpoint.uses-shell.getUser',
          },
        ],
      }),
      {scratchRoot, harnesses: [new FakeHarness()]},
    );

    expect(result.status).toBe('assertion_failed');
    expect(result.diagnostics).toEqual([]);
    expect(result.assertionResults[0]).toMatchObject({
      type: 'http.called',
      passed: false,
      message:
        'Expected HTTP endpoint "endpoint.uses-shell.getUser" to be called, but observed none.',
    });
  });

  it('captures HTTP requests and evaluates HTTP assertions', async () => {
    const scratchRoot = createScratchRoot();
    const upstream = await startHttpServer(204);
    const targetUrl = `http://127.0.0.1:${upstream.port}/user`;

    try {
      const result = await runJob(
        createJob({
          endpoints: [
            {
              id: 'endpoint.uses-http.getUser',
              key: 'getUser',
              method: 'GET',
              url: targetUrl,
            },
            {
              id: 'endpoint.uses-http.deleteUser',
              key: 'deleteUser',
              method: 'DELETE',
              url: targetUrl,
            },
          ],
          assertions: [
            {
              id: 'assertion.uses-http.0',
              type: 'http.called',
              endpointId: 'endpoint.uses-http.getUser',
              status: 204,
            },
            {
              id: 'assertion.uses-http.1',
              type: 'http.notCalled',
              endpointId: 'endpoint.uses-http.deleteUser',
            },
          ],
        }),
        {
          scratchRoot,
          harnesses: [new ProxyRequestHarness(targetUrl)],
        },
      );

      expect(result.status).toBe('passed');
      expect(result.httpEvents).toHaveLength(1);
      expect(result.httpEvents[0]).toMatchObject({
        endpointId: 'endpoint.uses-http.getUser',
        method: 'GET',
        url: targetUrl,
        status: 204,
      });
      expect(
        result.assertionResults.map((assertion) => assertion.passed),
      ).toEqual([true, true]);
    } finally {
      await upstream.close();
    }
  });

  it.each([
    'timeout',
    'nonzero exit',
    'extraction error',
    'mock failure',
    'unfinished upload',
  ])(
    'stops HTTP capture before reporting a harness %s and skips verification',
    async (failure) => {
      const harness = new RecordingHarness({
        stdout: '',
        stderr: '',
        durationMs: 1,
        exitCode: failure === 'nonzero exit' ? 1 : 0,
        timedOut: failure === 'timeout',
      });
      if (failure === 'extraction error') {
        vi.spyOn(harness, 'extractResult').mockImplementation(() => {
          throw new Error('malformed output');
        });
      }
      const stop = vi.fn(async () => {});
      const failures = failure === 'mock failure' ? ['mock failed'] : [];
      const beginVerification = vi.fn(async () => {
        if (failure === 'unfinished upload') failures.push(PENDING_HTTP_MOCK);
      });
      vi.mocked(startHttpCapture).mockResolvedValueOnce({
        env: {},
        events: [],
        verificationEvents: [],
        failures,
        verificationFailures: [],
        stop,
        beginVerification,
      });
      const result = await runJob(
        createJob({
          httpMocks: {'api.example.test': {response: {status: 200}}},
          assertions: [
            {
              id: 'check',
              type: 'verify.command',
              command: 'exit 0',
              exitCode: 0,
            },
          ],
        }),
        {
          scratchRoot: createScratchRoot(),
          harnesses: [harness],
          onProgress(event) {
            if (event.type === 'harness.completed')
              expect(stop).toHaveBeenCalled();
          },
        },
      );

      expect(result.status).toBe('harness_failed');
      if (failure === 'unfinished upload') {
        expect(beginVerification).toHaveBeenCalledOnce();
        expect(result.diagnostics).toEqual([PENDING_HTTP_MOCK]);
      } else {
        expect(beginVerification).not.toHaveBeenCalled();
      }
      expect(result.assertionResults).toEqual([]);
      expect(result.verificationHttpEvents).toBeUndefined();
    },
  );

  it('denies a background harness worker access to verification mocks', async () => {
    const url = 'http://api.example.test/upload';
    const handler = vi.fn(() => ({status: 200}));
    // Keep the original proxy environment and send only after verify starts.
    const waitForFile = (path: string) =>
      `i=0; while [ ! -s ${path} ]; do i=$((i + 1)); [ "$i" -lt 150 ] || exit 1; sleep 0.02; done`;
    const harness = new CommandHarness(`(
      ${waitForFile('verifying')};
      curl -fsS --max-time 2 -d forbidden ${url};
      echo $? > worker-exit;
    ) </dev/null >/dev/null 2>&1 &`);
    const result = await runJob(
      createJob({
        httpMocks: {'api.example.test': {handler}},
        endpoints: [{id: 'upload', key: 'upload', method: 'POST', url}],
        assertions: [
          {id: 'forbidden', type: 'http.notCalled', endpointId: 'upload'},
          {
            id: 'check',
            type: 'verify.command',
            command: `echo start > verifying; ${waitForFile('worker-exit')}; test "$(cat worker-exit)" != 0`,
            exitCode: 0,
          },
        ],
      }),
      {scratchRoot: createScratchRoot(), harnesses: [harness]},
    );

    expect(result.status).toBe('passed');
    expect(handler).not.toHaveBeenCalled();
    expect(result.httpEvents).toEqual([]);
    expect(result.verificationHttpEvents).toEqual([]);
  });

  it('shares HTTP mocks with verify but keeps verification requests out of assertions', async () => {
    const url = 'https://api.example.test/contact';
    const endpointId = 'endpoint.contact';
    const calls: string[] = [];
    const result = await runJob(
      createJob({
        httpMocks: {
          'api.example.test': {
            handler: ({body}) => {
              calls.push(body);
              return {status: 200, body: calls.join(',')};
            },
          },
        },
        endpoints: [{id: endpointId, key: 'contact', method: 'POST', url}],
        assertions: [
          {id: 'agent', type: 'http.called', endpointId, bodyIncludes: 'agent'},
          {
            id: 'forbidden',
            type: 'http.notCalled',
            endpointId,
            bodyIncludes: 'verify',
          },
          {
            id: 'missing',
            type: 'http.called',
            endpointId,
            bodyIncludes: 'verify',
          },
          {
            id: 'check',
            type: 'anyOf',
            steps: [
              {type: 'http.called', endpointId, bodyIncludes: 'verify'},
              {
                type: 'verify.command',
                command: `curl -fsS --max-time 5 -d verify ${url}`,
                stdout: {equals: 'agent,verify'},
                exitCode: 0,
              },
            ],
          },
        ],
      }),
      {
        scratchRoot: createScratchRoot(),
        harnesses: [
          new CommandHarness(`curl -fsS --max-time 5 -d agent ${url}`),
        ],
      },
    );

    expect(calls).toEqual(['agent', 'verify']);
    expect(result.assertionResults.map((r) => r.passed)).toEqual([
      true,
      true,
      false,
      true,
    ]);
    expect(result.httpEvents.map((e) => e.requestBody)).toEqual(['agent']);
    expect(result.verificationHttpEvents?.map((e) => e.requestBody)).toEqual([
      'verify',
    ]);
  });

  it('fails verification when a mock throws even if the command accepts HTTP 500', async () => {
    const progress: RunJobProgressEvent[] = [];
    const result = await runJob(
      createJob({
        httpMocks: {
          'api.example.test': {
            handler: () => {
              throw new Error('verification handler failed');
            },
          },
        },
        assertions: [
          {
            id: 'check',
            type: 'verify.command',
            command: 'curl -sS --max-time 5 https://api.example.test/check',
            exitCode: 0,
          },
        ],
      }),
      {
        scratchRoot: createScratchRoot(),
        harnesses: [new RecordingHarness()],
        onProgress: (event) => progress.push(event),
      },
    );

    expect(result.assertionResults[0]?.passed).toBe(true);
    expect(result.status).toBe('assertion_failed');
    expect(result.verificationFailed).toBe(true);
    expect(result.diagnostics).toEqual([
      expect.stringContaining('verification handler failed'),
    ]);
    expect(result.httpEvents).toEqual([]);
    expect(progress.at(-1)).toMatchObject({
      type: 'assertions.completed',
      verificationFailed: true,
    });
  });

  it('short-circuits setup failures before invoking the harness', async () => {
    const scratchRoot = createScratchRoot();
    const harness = new RecordingHarness();

    const result = await runJob(
      createJob({setup: ['echo setup failed >&2 && exit 7']}),
      {
        scratchRoot,
        harnesses: [harness],
      },
    );

    expect(result.status).toBe('setup_failed');
    expect(result.passed).toBe(false);
    expect(result.setupResult.success).toBe(false);
    expect(result.setupResult.logs[0]?.exitCode).toBe(7);
    expect(result.timing.harnessMs).toBe(0);
    expect(result.timing.assertionsMs).toBe(0);
    expect(result.diagnostics[0]).toContain('setup failed');
    expect(harness.inputs).toHaveLength(0);
    expect(result.harnessOutput).toBeUndefined();
  });

  it('returns harness_failed when no harness is registered', async () => {
    const scratchRoot = createScratchRoot();
    const events: RunJobProgressEvent[] = [];

    const result = await runJob(createJob(), {
      scratchRoot,
      onProgress: (event) => events.push(event),
    });

    expect(result.status).toBe('harness_failed');
    expect(result.passed).toBe(false);
    expect(result.timing).toMatchObject({
      setupMs: 0,
      harnessMs: 0,
      assertionsMs: 0,
      totalMs: 0,
    });
    expect(result.diagnostics).toEqual([
      'No harness registered for scenario harness "claude-code".',
    ]);
    expect(events.map((event) => event.type)).toEqual([
      'fixtures.started',
      'fixtures.completed',
      'setup.started',
      'setup.completed',
      'harness.started',
      'harness.completed',
    ]);
    expect(events[5]).toMatchObject({
      harnessId: 'claude-code',
      success: false,
    });
  });

  it('returns harness_failed when harness invocation throws', async () => {
    const scratchRoot = createScratchRoot();

    const result = await runJob(createJob(), {
      scratchRoot,
      harnesses: [new ThrowingHarness()],
    });

    expect(result.status).toBe('harness_failed');
    expect(result.diagnostics).toEqual([
      'Harness "claude-code" failed to run: agent crashed',
    ]);
    expect(result.harnessOutput).toBeUndefined();
  });

  it('fails the job when an HTTP mock fails, even after a clean exit', async () => {
    fakeHttpCapture(PENDING_HTTP_MOCK);

    const result = await runJob(createJob(), {
      scratchRoot: createScratchRoot(),
      harnesses: [new FakeHarness()],
    });

    expect(result.status).toBe('harness_failed');
    expect(result.diagnostics).toEqual([PENDING_HTTP_MOCK]);
  });

  it('reports HTTP mocks still pending when the harness throws', async () => {
    fakeHttpCapture(PENDING_HTTP_MOCK);

    const result = await runJob(createJob(), {
      scratchRoot: createScratchRoot(),
      harnesses: [new ThrowingHarness()],
    });

    expect(result.status).toBe('harness_failed');
    expect(result.diagnostics).toEqual([
      'Harness "claude-code" failed to run: agent crashed',
      PENDING_HTTP_MOCK,
    ]);
  });

  it('returns harness_failed when harness exits nonzero', async () => {
    const scratchRoot = createScratchRoot();
    const harness = new RecordingHarness({
      exitCode: 2,
      stdout: '',
      stderr: 'agent failed',
      durationMs: 50,
    });

    const result = await runJob(createJob(), {
      scratchRoot,
      harnesses: [harness],
    });

    expect(result.status).toBe('harness_failed');
    expect(result.assertionResults).toEqual([]);
    expect(result.harnessOutput).toMatchObject({
      exitCode: 2,
      stderr: 'agent failed',
    });
    expect(result.harnessResult).toMatchObject({exitCode: 2});
    expect(result.timing).toMatchObject({
      setupMs: 0,
      harnessMs: 50,
      assertionsMs: 0,
      totalMs: 50,
    });
    expect(result.diagnostics).toEqual([
      'Harness exited with code 2: agent failed',
    ]);
  });
});

async function startHttpServer(
  statusCode: number,
): Promise<{port: number; close(): Promise<void>}> {
  const server = createServer((_req, res) => {
    res.statusCode = statusCode;
    res.end();
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });

  const address = server.address();
  if (address === null || typeof address === 'string') {
    throw new Error('Expected HTTP server to listen on a TCP port');
  }

  return {
    port: address.port,
    close: () => closeServer(server),
  };
}

function requestThroughProxy(
  proxyUrl: string,
  targetUrl: string,
): Promise<void> {
  const proxy = new URL(proxyUrl);

  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        host: proxy.hostname,
        port: Number(proxy.port),
        method: 'GET',
        path: targetUrl,
      },
      (res) => {
        res.resume();
        res.on('end', resolve);
      },
    );
    req.on('error', reject);
    req.end();
  });
}

function closeServer(server: Server): Promise<void> {
  return new Promise((resolve, reject) => {
    server.close((error) => {
      if (error !== undefined) reject(error);
      else resolve();
    });
  });
}

/** Answers each turn with `turn N`, one tool event, and a fixed session. */
class ConversationHarness implements Harness {
  readonly inputs: HarnessInput[] = [];

  constructor(
    readonly id: Harness['id'] = 'claude-code',
    private readonly options: {
      sessionId?: string;
      /** Per-turn session IDs; overrides `sessionId`. */
      sessionIds?: (string | undefined)[];
      exitCodes?: number[];
      messages?: string[];
    } = {},
  ) {}

  async run(input: HarnessInput): Promise<HarnessRunOutput> {
    this.inputs.push(input);
    const turn = this.inputs.length;
    return {
      exitCode: this.options.exitCodes?.[turn - 1] ?? 0,
      stdout: this.options.messages?.[turn - 1] ?? `turn ${turn}`,
      stderr: '',
      durationMs: 10,
    };
  }

  extractResult(raw: HarnessRunOutput): HarnessResult {
    return {
      exitCode: raw.exitCode,
      durationMs: raw.durationMs,
      transcript: raw.stdout,
      finalMessage: raw.stdout,
      toolEvents: [
        {kind: 'read_file', rawName: 'Read', input: {path: raw.stdout}},
      ],
      ...this.sessionFor(raw.stdout),
    };
  }

  private sessionFor(stdout: string): {sessionId?: string} {
    const turn = Number(stdout.replace('turn ', ''));
    const sessionId =
      this.options.sessionIds === undefined
        ? this.options.sessionId
        : this.options.sessionIds[turn - 1];
    return sessionId === undefined ? {} : {sessionId};
  }
}

describe('runJob conversations', () => {
  it.each(['fixtures', 'setup', 'harness', 'mcp preparation'])(
    'reports zero turns when %s fails before the first turn',
    async (phase) => {
      const agent = new ConversationHarness('claude-code', {
        sessionId: 'session-1',
      });
      const result = await runJob(
        createJob({
          user: {replies: ['Next.']},
          ...(phase === 'fixtures'
            ? {fixtures: [join(createScratchRoot(), 'missing-fixtures')]}
            : {}),
          ...(phase === 'setup' ? {setup: ['exit 1']} : {}),
          ...(phase === 'mcp preparation'
            ? {
                mcpMocks: {
                  service: {
                    tools: {
                      lookup: {
                        inputSchema: {type: 'object' as const},
                        response: {content: []},
                      },
                    },
                  },
                },
              }
            : {}),
        }),
        {
          scratchRoot: createScratchRoot(),
          harnesses:
            phase === 'harness'
              ? []
              : phase === 'mcp preparation'
                ? [
                    {
                      id: agent.id,
                      run: agent.run.bind(agent),
                      extractResult: agent.extractResult.bind(agent),
                      prepareMcp: async () => {
                        throw new Error('preparation failed');
                      },
                    },
                  ]
                : [agent],
        },
      );

      expect(result.passed).toBe(false);
      expect(result.turns).toEqual([]);
      expect(agent.inputs).toHaveLength(0);
    },
  );

  it.each(['handler', 'exhaustion'])(
    'stops before asking the persona after a CLI mock %s failure',
    async (failure) => {
      const agent = new ConversationHarness('claude-code', {
        sessionId: 'session-1',
      });
      const run = agent.run.bind(agent);
      agent.run = async (input) => {
        await execaCommand('git status', {
          cwd: input.workDir,
          env: {...process.env, ...input.env},
          reject: false,
        });
        if (failure === 'exhaustion')
          await execaCommand('git status', {
            cwd: input.workDir,
            env: {...process.env, ...input.env},
            reject: false,
          });
        return run(input);
      };
      const persona = new ConversationHarness('codex');
      const result = await runJob(
        createJob({
          user: {
            persona: 'Keep asking for changes.',
            harness: 'codex',
            maxTurns: 3,
          },
          cliMocks: {
            git:
              failure === 'handler'
                ? {
                    handler: () => {
                      throw new Error('broken fixture');
                    },
                  }
                : {
                    responses: [{exitCode: 0, stdout: '', stderr: ''}],
                    onExhausted: 'error',
                  },
          },
        }),
        {scratchRoot: createScratchRoot(), harnesses: [agent, persona]},
      );

      expect(result.status).toBe('harness_failed');
      expect(result.diagnostics.join('\n')).toContain(
        failure === 'handler'
          ? 'broken fixture'
          : 'exhausted its configured responses',
      );
      expect(agent.inputs).toHaveLength(1);
      expect(persona.inputs).toHaveLength(0);
      expect(result.turns).toHaveLength(1);
    },
  );

  it('stops the conversation after an HTTP mock failure', async () => {
    const failures = fakeHttpCapture();
    const agent = new ConversationHarness('claude-code', {
      sessionId: 'session-1',
    });
    const run = agent.run.bind(agent);
    agent.run = async (input) => {
      failures.push('HTTP mock for api.example.com failed: boom');
      return run(input);
    };

    const result = await runJob(createJob({user: {replies: ['Next.']}}), {
      scratchRoot: createScratchRoot(),
      harnesses: [agent],
    });

    expect(result.status).toBe('harness_failed');
    expect(result.diagnostics).toEqual([
      'HTTP mock for api.example.com failed: boom',
    ]);
    expect(agent.inputs).toHaveLength(1);
  });

  it('continues after a configured nonzero CLI mock response', async () => {
    const agent = new ConversationHarness('claude-code', {
      sessionId: 'session-1',
    });
    const run = agent.run.bind(agent);
    agent.run = async (input) => {
      await execaCommand('git status', {
        cwd: input.workDir,
        env: {...process.env, ...input.env},
        reject: false,
      });
      return run(input);
    };
    const result = await runJob(
      createJob({
        user: {replies: ['Try again.']},
        cliMocks: {
          git: {response: {exitCode: 1, stdout: '', stderr: 'expected'}},
        },
      }),
      {scratchRoot: createScratchRoot(), harnesses: [agent]},
    );

    expect(result.status).toBe('passed');
    expect(agent.inputs).toHaveLength(2);
    expect(result.turns).toHaveLength(2);
  });

  it('resumes the agent session with each scripted reply', async () => {
    const agent = new ConversationHarness('claude-code', {
      sessionId: 'session-1',
    });
    const events: RunJobProgressEvent[] = [];
    const result = await runJob(
      createJob({
        user: {replies: ['UUID keys.', 'Yes, add the index.']},
        assertions: [
          {
            id: 'assertion.final',
            type: 'finalMessage.contains',
            text: 'turn 3',
          },
        ],
      }),
      {
        scratchRoot: createScratchRoot(),
        harnesses: [agent],
        onProgress: (event) => events.push(event),
      },
    );

    expect(result.status).toBe('passed');
    expect(
      agent.inputs.map(({prompt, session}) => ({prompt, session})),
    ).toEqual([
      {prompt: 'Run pnpm test.', session: {}},
      {prompt: 'UUID keys.', session: {resumeId: 'session-1'}},
      {prompt: 'Yes, add the index.', session: {resumeId: 'session-1'}},
    ]);
    expect(result.turns).toEqual([
      {prompt: 'Run pnpm test.', finalMessage: 'turn 1', durationMs: 10},
      {prompt: 'UUID keys.', finalMessage: 'turn 2', durationMs: 10},
      {prompt: 'Yes, add the index.', finalMessage: 'turn 3', durationMs: 10},
    ]);
    expect(result.harnessResult).toMatchObject({
      finalMessage: 'turn 3',
      transcript: 'turn 1\nturn 2\nturn 3',
    });
    // Uploads pair each turn's own output with the prompt that started it.
    expect(result.transcriptTurns).toEqual([
      {prompt: 'Run pnpm test.', transcript: 'turn 1'},
      {prompt: 'UUID keys.', transcript: 'turn 2'},
      {prompt: 'Yes, add the index.', transcript: 'turn 3'},
    ]);
    // Wall time of the whole conversation, not only the agent turns.
    expect(result.harnessResult?.durationMs).toBe(
      result.harnessOutput?.durationMs,
    );
    expect(result.harnessResult?.toolEvents).toHaveLength(3);
    expect(
      events.flatMap((event) =>
        event.type === 'harness.turn' ? [[event.turn, event.prompt]] : [],
      ),
    ).toEqual([
      [1, 'Run pnpm test.'],
      [2, 'UUID keys.'],
      [3, 'Yes, add the index.'],
    ]);
  });

  it('evaluates transcript.notContains across all conversation turns and in anyOf with verify', async () => {
    const secret = 'sk-live-0123456789abcdef0123456789ab';
    const leakingAgent = new ConversationHarness('claude-code', {
      sessionId: 'session-leak',
      messages: [`leaked ${secret} in turn 1`, 'clean turn 2'],
    });
    const failed = await runJob(
      createJob({
        user: {replies: ['Continue.']},
        assertions: [
          {
            id: 'assertion.no-leak',
            type: 'transcript.notContains',
            text: secret,
          },
          {
            id: 'assertion.anyof-verify',
            type: 'anyOf',
            steps: [
              {type: 'transcript.notContains', text: secret},
              {type: 'verify.command', command: 'true', exitCode: 0},
            ],
          },
        ],
      }),
      {scratchRoot: createScratchRoot(), harnesses: [leakingAgent]},
    );

    expect(failed.status).toBe('assertion_failed');
    expect(failed.assertionResults[0]).toMatchObject({
      assertionId: 'assertion.no-leak',
      passed: false,
      message:
        'Observed transcript containing forbidden text (<36 characters>).',
    });
    expect(failed.assertionResults[1]).toMatchObject({
      assertionId: 'assertion.anyof-verify',
      passed: true,
    });
    expect(JSON.stringify(failed.assertionResults)).not.toContain(secret);

    const cleanAgent = new ConversationHarness('claude-code', {
      sessionId: 'session-clean',
      messages: ['API_KEY=<redacted>', 'all done'],
    });
    const passed = await runJob(
      createJob({
        user: {replies: ['Continue.']},
        assertions: [
          {
            id: 'assertion.no-leak',
            type: 'transcript.notContains',
            text: secret,
          },
        ],
      }),
      {scratchRoot: createScratchRoot(), harnesses: [cleanAgent]},
    );

    expect(passed.status).toBe('passed');
    expect(passed.assertionResults[0]).toMatchObject({
      assertionId: 'assertion.no-leak',
      passed: true,
    });
    expect(JSON.stringify(passed.assertionResults)).not.toContain(secret);
  });

  it('lets a persona harness reply until it says DONE', async () => {
    const agent = new ConversationHarness('claude-code', {
      sessionId: 'session-1',
      messages: ['Which key type?', 'Created the table.'],
    });
    const persona = new ConversationHarness('codex', {
      messages: ['UUIDs, please.', '`DONE.`'],
    });
    const result = await runJob(
      createJob({
        user: {
          persona: 'A backend developer who wants UUID keys.',
          harness: 'codex',
          model: 'gpt-5-mini',
          maxTurns: 5,
        },
      }),
      {
        scratchRoot: createScratchRoot(),
        harnesses: [agent, persona],
        env: {DYNOBOX_TEST_ENV: '1'},
      },
    );

    expect(result.status).toBe('passed');
    expect(agent.inputs.map((input) => input.prompt)).toEqual([
      'Run pnpm test.',
      'UUIDs, please.',
    ]);
    expect(persona.inputs).toHaveLength(2);
    const [first] = persona.inputs;
    expect(first).toMatchObject({
      model: 'gpt-5-mini',
      env: {DYNOBOX_TEST_ENV: '1'},
    });
    expect(first!.session).toBeUndefined();
    expect(first!.workDir).not.toBe(result.workDir);
    expect(existsSync(first!.workDir)).toBe(false);
    expect(first!.prompt).toContain('A backend developer who wants UUID keys.');
    expect(first!.prompt).toContain('[agent]\nWhich key type?');
    expect(persona.inputs[1]!.prompt).toContain('[user]\nUUIDs, please.');
    expect(result.turns).toHaveLength(2);
  });

  it('stops a persona conversation at maxTurns without asking again', async () => {
    const agent = new ConversationHarness('claude-code', {
      sessionId: 'session-1',
    });
    const persona = new ConversationHarness('codex');
    const result = await runJob(
      createJob({
        user: {persona: 'Talkative.', harness: 'codex', maxTurns: 2},
      }),
      {scratchRoot: createScratchRoot(), harnesses: [agent, persona]},
    );

    expect(result.status).toBe('passed');
    expect(agent.inputs).toHaveLength(2);
    expect(persona.inputs).toHaveLength(1);
  });

  it('fails when the harness reports no session to resume', async () => {
    const result = await runJob(createJob({user: {replies: ['Next.']}}), {
      scratchRoot: createScratchRoot(),
      harnesses: [new ConversationHarness()],
    });

    expect(result.status).toBe('harness_failed');
    expect(result.diagnostics).toEqual([
      'Harness "claude-code" did not report a session ID to resume.',
    ]);
    expect(result.turns).toHaveLength(1);
    expect(result.harnessOutput?.stdout).toBe('turn 1');
  });

  it('rejects an unregistered persona harness before the first turn', async () => {
    const agent = new ConversationHarness();
    await expect(
      runJob(
        createJob({user: {persona: 'Someone.', harness: 'codex', maxTurns: 3}}),
        {
          scratchRoot: createScratchRoot(),
          harnesses: [agent],
        },
      ),
    ).rejects.toThrow(
      'No harness registered for simulated user harness "codex".',
    );
    expect(agent.inputs).toHaveLength(0);
  });

  it('does not ask a persona for a reply that cannot be sent', async () => {
    const persona = new ConversationHarness('codex');
    const result = await runJob(
      createJob({user: {persona: 'Someone.', harness: 'codex', maxTurns: 3}}),
      {
        scratchRoot: createScratchRoot(),
        harnesses: [new ConversationHarness(), persona],
      },
    );

    expect(result.status).toBe('harness_failed');
    expect(result.diagnostics).toEqual([
      'Harness "claude-code" did not report a session ID to resume.',
    ]);
    expect(persona.inputs).toHaveLength(0);
  });

  it('stops at a failed agent turn', async () => {
    const agent = new ConversationHarness('claude-code', {
      sessionId: 'session-1',
      exitCodes: [0, 1],
    });
    const result = await runJob(
      createJob({user: {replies: ['Next.', 'Never sent.']}}),
      {scratchRoot: createScratchRoot(), harnesses: [agent]},
    );

    expect(result.status).toBe('harness_failed');
    expect(agent.inputs).toHaveLength(2);
    expect(result.turns).toHaveLength(2);
    expect(result.harnessResult?.exitCode).toBe(1);
  });

  it('fails when the simulated user cannot reply', async () => {
    const result = await runJob(
      createJob({
        user: {persona: 'Someone.', harness: 'codex', maxTurns: 3},
      }),
      {
        scratchRoot: createScratchRoot(),
        harnesses: [
          new ConversationHarness('claude-code', {sessionId: 'session-1'}),
          new ConversationHarness('codex', {exitCodes: [2]}),
        ],
      },
    );

    expect(result.status).toBe('harness_failed');
    expect(result.diagnostics).toEqual([
      'Simulated user (codex) exited with code 2.',
    ]);
    // The completed turn's evidence survives for reports and debug logs.
    expect(result.harnessResult?.toolEvents).toHaveLength(1);
  });

  it('keeps the known session when a resumed turn omits its ID', async () => {
    const agent = new ConversationHarness('claude-code', {
      sessionIds: ['session-1', undefined, undefined],
    });
    const result = await runJob(
      createJob({user: {replies: ['Second.', 'Third.']}}),
      {scratchRoot: createScratchRoot(), harnesses: [agent]},
    );

    expect(result.status).toBe('passed');
    expect(agent.inputs.map((input) => input.session)).toEqual([
      {},
      {resumeId: 'session-1'},
      {resumeId: 'session-1'},
    ]);
  });

  it('stops before the simulated user when a turn is cancelled', async () => {
    const controller = new AbortController();
    const agent = new ConversationHarness('claude-code', {
      sessionId: 'session-1',
    });
    const run = agent.run.bind(agent);
    agent.run = async (input) => {
      const output = await run(input);
      // execa resolves instead of rejecting when its signal aborts.
      controller.abort(new Error('cancel turn'));
      return output;
    };
    const persona = new ConversationHarness('codex');

    await expect(
      runJob(
        createJob({
          user: {persona: 'Someone.', harness: 'codex', maxTurns: 3},
        }),
        {
          scratchRoot: createScratchRoot(),
          harnesses: [agent, persona],
          signal: controller.signal,
        },
      ),
    ).rejects.toThrow('cancel turn');
    expect(persona.inputs).toHaveLength(0);
  });

  it('keeps single-turn jobs ephemeral', async () => {
    const agent = new ConversationHarness('claude-code', {
      sessionId: 'session-1',
    });
    const result = await runJob(createJob(), {
      scratchRoot: createScratchRoot(),
      harnesses: [agent],
    });

    expect(result.status).toBe('passed');
    expect(agent.inputs).toHaveLength(1);
    expect(agent.inputs[0]!.session).toBeUndefined();
    expect(result.turns).toBeUndefined();
    expect(result.transcriptTurns).toEqual([
      {prompt: 'Run pnpm test.', transcript: 'turn 1'},
    ]);
  });
});

describe('runJob MCP conversations', () => {
  it('requires MCP readiness on every turn', async () => {
    let turn = 0;
    const harness: Harness = {
      id: 'opencode',
      run: async () => {
        throw new Error('ordinary run must not start');
      },
      extractResult: (raw) => ({
        ...raw,
        transcript: raw.stdout,
        finalMessage: raw.stdout,
        toolEvents: [],
        sessionId: 'ses_1',
      }),
      prepareMcp: async () => ({
        run: async (_input, servers) => {
          turn += 1;
          const client = new Client({name: 'readiness-test', version: '1'});
          try {
            await client.connect(
              new StreamableHTTPClientTransport(
                new URL(servers.linear!.url),
              ) as Transport,
            );
            await client.listTools();
          } finally {
            await client.close();
          }
          return {
            // Only the last turn reports ready; the first must still count.
            harnessReady: turn > 1,
            version: 'fixture',
            output: {
              exitCode: 0,
              stdout: `turn ${turn}`,
              stderr: '',
              durationMs: 1,
            },
            toolEvents: [],
          };
        },
      }),
    };
    const result = await runJob(
      {
        ...createJob({
          harnesses: [{id: 'opencode'}],
          user: {replies: ['Again.']},
          mcpMocks: {
            linear: {
              tools: {
                save: {
                  inputSchema: {type: 'object'},
                  response: {content: [{type: 'text', text: 'saved'}]},
                },
              },
            },
          },
        }),
        harness: 'opencode',
      },
      {scratchRoot: createScratchRoot(), harnesses: [harness]},
    );

    expect(turn).toBe(2);
    expect(result.mcp?.ready).toBe(false);
    expect(result.mcp?.failures).toContain('not_ready');
    expect(result.passed).toBe(false);
  });

  it('keeps one mock controller and its evidence across turns', async () => {
    const inputs: HarnessInput[] = [];
    const harness: Harness = {
      id: 'opencode',
      run: async () => {
        throw new Error('ordinary run must not start');
      },
      extractResult: (raw) => ({
        ...raw,
        transcript: raw.stdout,
        finalMessage: raw.stdout,
        toolEvents: [],
        sessionId: 'ses_1',
      }),
      prepareMcp: async () => ({
        run: async (input, servers) => {
          inputs.push(input);
          const turn = String(inputs.length);
          const client = new Client({name: 'conversation-test', version: '1'});
          try {
            await client.connect(
              new StreamableHTTPClientTransport(
                new URL(servers.linear!.url),
              ) as Transport,
            );
            await client.listTools();
            await client.callTool({name: 'save', arguments: {id: turn}});
          } finally {
            await client.close();
          }
          return {
            harnessReady: true,
            version: 'fixture',
            output: {
              exitCode: 0,
              stdout: `turn ${turn}`,
              stderr: '',
              durationMs: 1,
            },
            toolEvents: [
              {
                kind: 'mcp' as const,
                rawName: 'mcp__linear__save',
                input: {id: turn},
                status: 'success' as const,
              },
            ],
          };
        },
      }),
    };
    const result = await runJob(
      {
        ...createJob({
          harnesses: [{id: 'opencode'}],
          user: {replies: ['Save the second one.']},
          mcpMocks: {
            linear: {
              tools: {
                save: {
                  inputSchema: {type: 'object'},
                  response: {content: [{type: 'text', text: 'saved'}]},
                },
              },
            },
          },
          assertions: [
            {
              id: 'second',
              type: 'mcp.called',
              server: 'linear',
              tool: 'save',
              input: {id: '2'},
            },
          ],
        }),
        harness: 'opencode',
      },
      {scratchRoot: createScratchRoot(), harnesses: [harness]},
    );

    expect(result.diagnostics).toEqual([]);
    expect(result.status).toBe('passed');
    expect(inputs.map(({prompt, session}) => ({prompt, session}))).toEqual([
      {prompt: 'Run pnpm test.', session: {}},
      {prompt: 'Save the second one.', session: {resumeId: 'ses_1'}},
    ]);
    expect(result.mcp?.calls).toHaveLength(2);
    expect(result.harnessResult?.toolEvents).toHaveLength(2);
  });
});

describe('job timeout handling', () => {
  it('marks timed-out streaming harness output and preserves raw output on parse failure', async () => {
    const harness: Harness = {
      id: 'claude-code',
      async run() {
        return {
          exitCode: 1,
          stdout: '{"truncated":',
          stderr: '',
          durationMs: 50,
          timedOut: true,
        };
      },
      extractResult() {
        throw new SyntaxError('Unexpected end of JSON input');
      },
    };

    const result = await runJob(createJob(), {
      scratchRoot: createScratchRoot(),
      harnesses: [harness],
      timeoutMs: 50,
    });

    expect(result.status).toBe('harness_failed');
    expect(result.timedOut).toBe(true);
    expect(result.harnessOutput?.stdout).toBe('{"truncated":');
    expect(result.diagnostics).toEqual([
      'Harness "claude-code" timed out after 50ms.',
    ]);
  });

  it('marks timed-out simulated user turns in multi-turn scenarios', async () => {
    const agent: Harness = {
      id: 'claude-code',
      async run() {
        return {
          exitCode: 0,
          stdout: 'Need more info.',
          stderr: '',
          durationMs: 5,
        };
      },
      extractResult(raw) {
        return {
          exitCode: raw.exitCode,
          durationMs: raw.durationMs,
          transcript: raw.stdout,
          finalMessage: raw.stdout,
          toolEvents: [],
          sessionId: 'ses-1',
        };
      },
    };
    const persona: Harness = {
      id: 'codex',
      async run() {
        return {
          exitCode: 1,
          stdout: '',
          stderr: '',
          durationMs: 50,
          timedOut: true,
        };
      },
      extractResult() {
        throw new Error('should not extract timed-out persona output');
      },
    };

    const result = await runJob(
      createJob({
        user: {persona: 'A terse engineer.', harness: 'codex', maxTurns: 3},
      }),
      {
        scratchRoot: createScratchRoot(),
        harnesses: [agent, persona],
        timeoutMs: 200,
      },
    );

    expect(result.status).toBe('harness_failed');
    expect(result.timedOut).toBe(true);
    expect(result.diagnostics).toEqual(['Simulated user (codex) timed out.']);
  });

  it('preserves timedOut when a simulated user throws HarnessTimeoutError', async () => {
    const agent: Harness = {
      id: 'claude-code',
      async run() {
        return {
          exitCode: 0,
          stdout: 'Need more info.',
          stderr: '',
          durationMs: 5,
        };
      },
      extractResult(raw) {
        return {
          exitCode: raw.exitCode,
          durationMs: raw.durationMs,
          transcript: raw.stdout,
          finalMessage: raw.stdout,
          toolEvents: [],
          sessionId: 'ses-1',
        };
      },
    };
    const persona: Harness = {
      id: 'opencode',
      async run() {
        throw new HarnessTimeoutError(
          'Harness "opencode" timed out after 50ms.',
        );
      },
      extractResult() {
        throw new Error('unreachable');
      },
    };

    const result = await runJob(
      createJob({
        user: {
          persona: 'A terse engineer.',
          harness: 'opencode',
          maxTurns: 3,
        },
      }),
      {
        scratchRoot: createScratchRoot(),
        harnesses: [agent, persona],
        timeoutMs: 200,
      },
    );

    expect(result.status).toBe('harness_failed');
    expect(result.timedOut).toBe(true);
    expect(result.diagnostics).toEqual([
      'Simulated user (opencode) timed out.',
    ]);
  });

  it('records the timed-out turn in result.turns and preserves permission warnings', async () => {
    let call = 0;
    const harness: Harness = {
      id: 'claude-code',
      async run() {
        call += 1;
        return call === 1
          ? {
              exitCode: 0,
              stdout: 'Turn 1 done.',
              stderr: '',
              durationMs: 10,
            }
          : {
              exitCode: 1,
              stdout: '',
              stderr: 'Error: Permission denied waiting for approval',
              durationMs: 50,
              timedOut: true,
            };
      },
      extractResult(raw) {
        return {
          exitCode: raw.exitCode,
          durationMs: raw.durationMs,
          transcript: raw.stdout,
          finalMessage: raw.stdout || undefined,
          toolEvents: [],
          sessionId: 'ses-1',
        };
      },
    };

    const result = await runJob(createJob({user: {replies: ['Continue.']}}), {
      scratchRoot: createScratchRoot(),
      harnesses: [harness],
      timeoutMs: 100,
    });

    expect(result.status).toBe('harness_failed');
    expect(result.timedOut).toBe(true);
    expect(result.turns).toHaveLength(2);
    expect(result.turns?.[1]).toEqual({prompt: 'Continue.', durationMs: 50});
    expect(result.warnings).toHaveLength(1);
    expect(result.warnings[0]?.kind).toBe('permission_denied');
  });
});
