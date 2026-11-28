import * as fs from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {dirname, join} from 'node:path';

import {afterEach, describe, expect, it, vi} from 'vitest';

import {startMcpMockController} from '../mcpMocks/controller.js';
import {McpHarnessError} from '../mcpMocks/errors.js';
import * as processGroup from '../processGroup.js';
import {
  type ClaudeCodeMcpOptions,
  runClaudeCodeWithMcp,
} from './claudeCodeMcp.js';

const roots: string[] = [];
const controllers: Awaited<ReturnType<typeof startMcpMockController>>[] = [];

const definitions = (text = 'fixture') => ({
  service: {
    tools: {
      lookup: {
        inputSchema: {type: 'object'},
        response: {content: [{type: 'text' as const, text}]},
      },
    },
  },
});

async function fixture(mode = 'negative', text = 'fixture') {
  const root = await fs.mkdtemp(join(tmpdir(), 'dynobox-claude-mcp-test-'));
  roots.push(root);
  const controller = await startMcpMockController(definitions(text));
  controllers.push(controller);
  const executable = join(root, 'claude');
  await fs.writeFile(executable, FAKE_CLAUDE, {mode: 0o755});
  const options: ClaudeCodeMcpOptions = {
    executable,
    input: {
      prompt: 'Perform the task.',
      workDir: root,
      env: {PROBE_LOG: join(root, 'launches.jsonl'), PROBE_MODE: mode},
      timeoutMs: 5000,
    },
    servers: {service: {url: controller.urls.service!, tools: ['lookup']}},
  };
  const launches = async () => {
    const lines = await fs.readFile(options.input.env.PROBE_LOG!, 'utf8');
    return lines
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
  };
  return {root, controller, options, launches};
}

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(
    controllers.splice(0).map((controller) =>
      controller.finalize({
        harnessReady: false,
        harnessSucceeded: false,
      }),
    ),
  );
  await Promise.all(
    roots.splice(0).map((root) => fs.rm(root, {recursive: true, force: true})),
  );
});

describe('selective Claude Code MCP invocation', () => {
  it.each(['plugin_fixture-plugin_service', 'claude_ai_Linear'])(
    'rejects reserved namespace %s before starting or granting tools',
    async (name) => {
      const {options, launches} = await fixture();
      options.servers = {[name]: options.servers.service!};
      options.input.allowedMcpTools = [{server: name, tool: 'lookup'}];
      const start = vi.spyOn(processGroup, 'startOwnedProcess');
      await expect(runClaudeCodeWithMcp(options)).rejects.toMatchObject({
        category: 'configuration_failed',
        message: expect.stringContaining(
          'native plugin or connector tool namespace',
        ),
      });
      expect(start).not.toHaveBeenCalled();
      await expect(launches()).rejects.toThrow();
    },
  );

  it.each([
    ['linear__beta', 'lookup'],
    ['service', 'get__issue'],
  ])(
    'rejects "__" in server %s or tool %s before starting or granting tools',
    async (server, tool) => {
      const {options, launches} = await fixture();
      options.servers = {
        [server]: {...options.servers.service!, tools: [tool]},
      };
      options.input.allowedMcpTools = [{server, tool}];
      const start = vi.spyOn(processGroup, 'startOwnedProcess');
      await expect(runClaudeCodeWithMcp(options)).rejects.toMatchObject({
        category: 'configuration_failed',
        message: expect.stringContaining('contain "__"'),
      });
      expect(start).not.toHaveBeenCalled();
      await expect(launches()).rejects.toThrow();
    },
  );

  it.each([
    ['namespace-collision', 'ser_vice'],
    ['duplicate-server', 'service'],
  ])('rejects ambiguous readiness for %s', async (mode, name) => {
    const {options, controller} = await fixture(mode);
    options.servers = {[name!]: options.servers.service!};
    await expect(runClaudeCodeWithMcp(options)).rejects.toMatchObject({
      category: 'not_ready',
      message: expect.stringContaining('multiple MCP identities'),
    });
    expect(
      await controller.finalize({harnessReady: false, harnessSucceeded: false}),
    ).toMatchObject({ready: false, calls: []});
  });

  it('preserves environment, settings and literal prompt arguments', async () => {
    const {options, launches, controller, root} = await fixture();
    const original = JSON.stringify({
      mcpServers: {inherited: {command: 'never-run'}},
    });
    await fs.writeFile(join(root, '.mcp.json'), original);
    options.input.env = {
      ...options.input.env,
      HOME: root,
      CLAUDE_CONFIG_DIR: join(root, '.claude'),
      ANTHROPIC_API_KEY: 'auth-sentinel',
      NO_PROXY: 'upper.example',
      no_proxy: 'lower.example,upper.example',
      PATH: '/not-a-real-executable-search-path',
    };
    options.input.prompt = '--mcp-config attacker.json $(touch never)';
    options.extraArgs = ['--effort=low'];
    const result = await runClaudeCodeWithMcp(options);
    const [launch] = await launches();
    expect(result.harnessReady).toBe(true);
    expect(result.version).toBe('2.1.263');
    expect(launch.config).toEqual({
      mcpServers: {service: {type: 'http', url: controller.urls.service}},
    });
    expect(launch.cwd).toBe(await fs.realpath(root));
    expect(launch.env).toMatchObject({
      HOME: root,
      CLAUDE_CONFIG_DIR: join(root, '.claude'),
      ANTHROPIC_API_KEY: 'auth-sentinel',
      NO_PROXY: 'upper.example,lower.example,127.0.0.1,localhost,::1',
      no_proxy: 'upper.example,lower.example,127.0.0.1,localhost,::1',
    });
    expect(launch.args.slice(-2)).toEqual(['--', options.input.prompt]);
    expect(launch.args).toEqual(expect.arrayContaining(['--effort=low']));
    expect(launch.args).not.toContain('--strict-mcp-config');
    expect(launch.args).not.toContain('--permission-mode');
    await expect(fs.stat(dirname(launch.path))).rejects.toThrow();
    expect(await fs.readFile(join(root, '.mcp.json'), 'utf8')).toBe(original);
    expect(
      await controller.finalize({harnessReady: true, harnessSucceeded: true}),
    ).toMatchObject({ready: true, calls: [], failures: []});
  });

  it('accepts newer Claude Code releases', async () => {
    const {options} = await fixture('newer');
    const result = await runClaudeCodeWithMcp(options);
    expect(result.version).toBe('2.1.283');
  });

  it('reports a slow supported version probe as a timeout', async () => {
    const {options} = await fixture('probe-timeout');
    options.input.timeoutMs = 15_000;
    await expect(runClaudeCodeWithMcp(options)).rejects.toMatchObject({
      category: 'timed_out',
      message: 'Claude Code version check exceeded its timeout.',
      output: {stdout: '2.1.263 (Claude Code)'},
    });
  }, 10_000);

  it('reports a process timeout even before the clock deadline passes', async () => {
    const root = await fs.mkdtemp(join(tmpdir(), 'dynobox-claude-timeout-'));
    roots.push(root);
    vi.spyOn(Date, 'now').mockReturnValue(1000);
    const start = vi
      .spyOn(processGroup, 'startOwnedProcess')
      .mockImplementation((_executable, args) => {
        const probe = args.includes('--version');
        return Object.assign(
          Promise.resolve({
            failed: !probe,
            timedOut: !probe,
            exitCode: probe ? 0 : undefined,
            stdout: probe ? '2.1.263 (Claude Code)' : 'partial run output',
            stderr: '',
            durationMs: 10,
          }),
          {stop: vi.fn()},
        ) as unknown as ReturnType<typeof processGroup.startOwnedProcess>;
      });

    await expect(
      runClaudeCodeWithMcp({
        executable: 'claude',
        input: {prompt: 'test', workDir: root, env: {}, timeoutMs: 5000},
        servers: {},
      }),
    ).rejects.toMatchObject({
      category: 'timed_out',
      message: 'MCP run exceeded its timeout.',
      output: {stdout: 'partial run output', stderr: '', exitCode: 1},
    });
    expect(start).toHaveBeenCalledTimes(2);
    expect(start.mock.calls[1]![2].timeout).toBe(5000);
  });

  it('adds bypass permissions only when explicitly requested', async () => {
    const {options, launches} = await fixture();
    options.input.permissionMode = 'dangerous';
    await runClaudeCodeWithMcp(options);
    expect((await launches())[0].args).toEqual(
      expect.arrayContaining(['--permission-mode', 'bypassPermissions']),
    );
  });

  it.each([
    [[], ['--allowedTools', 'mcp__service__lookup']],
    [
      ['--allowedTools', 'Read,Bash'],
      ['--allowedTools', 'Read,Bash', 'mcp__service__lookup'],
    ],
    [
      ['--allowed-tools=Read'],
      ['--allowed-tools', 'Read', 'mcp__service__lookup'],
    ],
  ])(
    'merges MCP tool grants into existing allow lists: %j',
    async (extraArgs, expected) => {
      const {options, launches} = await fixture();
      options.extraArgs = extraArgs;
      options.input.allowedMcpTools = [{server: 'service', tool: 'lookup'}];
      await runClaudeCodeWithMcp(options);
      const args: string[] = (await launches())[0].args;
      expect(
        args.slice(
          args.indexOf(expected[0]!),
          args.indexOf(expected[0]!) + expected.length,
        ),
      ).toEqual(expected);
      expect(
        args.filter((arg) => /^--allowed-?[tT]ools/.test(arg)),
      ).toHaveLength(1);
    },
  );

  it('keeps a multi-value allowedTools list attached to the flag', async () => {
    const {options, launches} = await fixture();
    options.extraArgs = ['--allowedTools', 'Bash', 'Read', '--max-turns', '5'];
    options.input.allowedMcpTools = [{server: 'service', tool: 'lookup'}];
    await runClaudeCodeWithMcp(options);
    const args: string[] = (await launches())[0].args;
    expect(
      args.slice(args.indexOf('--allowedTools'), args.indexOf('--max-turns')),
    ).toEqual(['--allowedTools', 'Bash', 'Read', 'mcp__service__lookup']);
    expect(args.slice(-2)).toEqual(['--', options.input.prompt]);
  });

  it('preserves a spaced allowedTools list when no grant is needed', async () => {
    const {options, launches} = await fixture();
    options.extraArgs = ['--allowedTools', 'Bash', 'Read', '--max-turns', '5'];
    await runClaudeCodeWithMcp(options);
    const args: string[] = (await launches())[0].args;
    expect(
      args.slice(args.indexOf('--allowedTools'), args.indexOf('--max-turns')),
    ).toEqual(['--allowedTools', 'Bash', 'Read']);
  });

  it.each([
    [['--mcp-config', 'other.json']],
    [['--strict-mcp-config']],
    [['--allowedTools', 'Read', '--allowed-tools', 'Bash']],
  ])('rejects conflicting extra arguments: %j', async (extraArgs) => {
    const {options, launches} = await fixture();
    options.extraArgs = extraArgs;
    options.input.allowedMcpTools = [{server: 'service', tool: 'lookup'}];
    await expect(runClaudeCodeWithMcp(options)).rejects.toMatchObject({
      category: 'configuration_failed',
    });
    await expect(launches()).rejects.toThrow();
  });

  it.each(['failed', 'denied', 'missing-server', 'missing-tool', 'no-init'])(
    'fails readiness and cleans config for %s',
    async (mode) => {
      const {options, launches, controller} = await fixture(mode);
      await expect(runClaudeCodeWithMcp(options)).rejects.toMatchObject({
        category: 'not_ready',
      });
      await expect(
        fs.stat(dirname((await launches())[0].path)),
      ).rejects.toThrow();
      const observation = await controller.finalize({
        harnessReady: false,
        harnessSucceeded: false,
      });
      // The adapter reported not_ready; the controller saw discovery succeed.
      expect(observation.ready).toBe(false);
      expect(observation.failures).toEqual([]);
    },
  );

  it('allows unrelated servers while checking that declared mocks are usable', async () => {
    const {options} = await fixture('extra-server');
    expect((await runClaudeCodeWithMcp(options)).harnessReady).toBe(true);
  });

  it('cannot use startup listings as controller discovery evidence', async () => {
    const {options, controller} = await fixture('no-discovery');
    const result = await runClaudeCodeWithMcp(options);
    const observation = await controller.finalize({
      harnessReady: result.harnessReady,
      harnessSucceeded: true,
    });
    expect(observation.ready).toBe(false);
    expect(observation.failures).toContain('not_ready');
  });

  it('fails a disconnected controller even for a negative-only run', async () => {
    const {options, controller} = await fixture();
    await controller.finalize({harnessReady: false, harnessSucceeded: false});
    await expect(runClaudeCodeWithMcp(options)).rejects.toBeInstanceOf(
      McpHarnessError,
    );
  });

  it('returns reported attempts even when the mock never receives them', async () => {
    const {options, controller} = await fixture('reported-only');
    const result = await runClaudeCodeWithMcp(options);
    expect(result.toolEvents).toEqual([
      expect.objectContaining({
        kind: 'mcp',
        rawName: 'mcp__service__lookup',
        input: {literal: 'value'},
      }),
    ]);
    const observation = await controller.finalize({
      harnessReady: true,
      harnessSucceeded: true,
    });
    expect(observation.calls).toEqual([]);
  });

  it('populates tool event statuses from matching tool_result lines', async () => {
    const {options} = await fixture('tool-results');
    const result = await runClaudeCodeWithMcp(options);
    expect(result.toolEvents).toEqual([
      {
        kind: 'web_fetch',
        rawName: 'WebFetch',
        input: {url: 'https://past.dev/SKILL.md'},
        status: 'success',
      },
      {
        kind: 'web_fetch',
        rawName: 'WebFetch',
        input: {url: 'https://past.dev/missing'},
        status: 'failure',
        message: 'HTTP 404',
      },
    ]);
  });

  it('keeps concurrent configs, discovery, calls and responses invocation-local', async () => {
    const first = await fixture('call', 'first');
    const second = await fixture('call', 'second');
    // Same executable, as with concurrent calls on the same harness instance.
    second.options.executable = first.options.executable;
    const results = await Promise.all([
      runClaudeCodeWithMcp(first.options),
      runClaudeCodeWithMcp(second.options),
    ]);
    const paths = [
      (await first.launches())[0].path,
      (await second.launches())[0].path,
    ];
    expect(paths[0]).not.toBe(paths[1]);
    for (const [index, entry] of [first, second].entries()) {
      expect(results[index]!.output.stdout).toContain(
        index === 0 ? 'first' : 'second',
      );
      expect(
        await entry.controller.finalize({
          harnessReady: true,
          harnessSucceeded: true,
        }),
      ).toMatchObject({
        ready: true,
        failures: [],
        calls: [
          {
            sequence: 1,
            server: 'service',
            tool: 'lookup',
            input: {literal: 'value'},
            category: 'success',
          },
        ],
      });
    }
  });

  it.each([
    ['unsupported', 'unsupported_version', /requires 2\.1\.263 or newer/],
    ['exit', 'execution_failed', /exited with code 1/],
    ['result-error', 'execution_failed', /unsuccessful result/],
    [
      'permission-denied',
      'execution_failed',
      /denied permission for mock tool mcp__service__lookup/,
    ],
    ['malformed', 'execution_failed', /unparseable/],
    ['hang', 'timed_out', /timeout/],
  ])(
    'reports %s as %s with a readable reason',
    async (mode, category, message) => {
      const {options} = await fixture(mode);
      if (mode === 'hang') options.input.timeoutMs = 500;
      const error = await runClaudeCodeWithMcp(options).catch(
        (caught: unknown) => caught,
      );
      expect(error).toBeInstanceOf(McpHarnessError);
      expect(error).toMatchObject({
        category,
        message: expect.stringMatching(message),
        output: {
          exitCode: expect.any(Number),
          stdout: expect.any(String),
          stderr: expect.any(String),
          durationMs: expect.any(Number),
        },
      });
    },
  );

  it('stops on cancellation and does not launch when already cancelled', async () => {
    const {options, launches} = await fixture('hang');
    const abort = new AbortController();
    options.input.signal = abort.signal;
    const pending = runClaudeCodeWithMcp(options);
    const rejected = expect(pending).rejects.toMatchObject({
      category: 'execution_failed',
    });
    await vi.waitFor(async () => expect((await launches()).length).toBe(1), {
      timeout: 10_000,
    });
    abort.abort();
    await rejected;
    await expect(
      fs.stat(dirname((await launches())[0].path)),
    ).rejects.toThrow();
    await expect(runClaudeCodeWithMcp(options)).rejects.toMatchObject({
      category: 'execution_failed',
    });
    expect((await launches()).length).toBe(1);
  });

  it.skipIf(process.platform === 'win32').each([
    ['probe-child', 'inherit'],
    ['probe-child', 'ignore'],
    ['run-child', 'inherit'],
    ['run-child', 'ignore'],
  ])(
    'stops SIGTERM-resistant children on cancellation (%s, stdio: %s)',
    async (mode, stdio) => {
      const {options, root} = await fixture(mode);
      const abort = new AbortController();
      const pidPath = join(root, 'child.pid');
      options.input.signal = abort.signal;
      options.input.env.CHILD_PID = pidPath;
      options.input.env.CHILD_STDIO = stdio;
      let childPid: number | undefined;
      let outcome: unknown;
      const pending = runClaudeCodeWithMcp(options).catch((error: unknown) => {
        outcome = error;
      });
      try {
        await vi.waitFor(async () => {
          childPid = Number(await fs.readFile(pidPath, 'utf8'));
          expect(childPid).toBeGreaterThan(0);
        });
        abort.abort();
        await vi.waitFor(
          () => expect(outcome).toBeInstanceOf(McpHarnessError),
          {timeout: 2000},
        );
        expect(outcome).toMatchObject({category: 'execution_failed'});
        await vi.waitFor(() =>
          expect(() => process.kill(childPid!, 0)).toThrow(),
        );
      } finally {
        abort.abort();
        if (childPid !== undefined) {
          try {
            process.kill(childPid, 'SIGKILL');
          } catch {
            // The adapter already stopped the child on a successful test.
          }
        }
        await pending;
      }
    },
  );
});

// A child-process test double, not evidence of native Claude routing behavior.
// It uses actual HTTP initialization/discovery/calls against our controller.
const FAKE_CLAUDE = `#!${process.execPath}
import {spawn} from 'node:child_process';
import {appendFileSync, readFileSync} from 'node:fs';
const args = process.argv.slice(2);
const mode = process.env.PROBE_MODE;
if ((mode === 'probe-child' && args.includes('--version')) ||
    (mode === 'run-child' && !args.includes('--version'))) {
  spawn(process.execPath, ['-e', 'process.on("SIGTERM", () => {}); require("node:fs").writeFileSync(process.env.CHILD_PID, String(process.pid)); setInterval(() => {}, 1000);'],
    {stdio: process.env.CHILD_STDIO});
  await new Promise(() => setInterval(() => {}, 1000));
}
if (args.includes('--version')) {
  console.log(mode === 'unsupported' ? '2.1.99 (Claude Code)' : mode === 'newer' ? '2.1.283 (Claude Code)' : '2.1.263 (Claude Code)');
  if (mode === 'probe-timeout') await new Promise(() => setInterval(() => {}, 1000));
  process.exit(0);
}
const path = args[args.indexOf('--mcp-config') + 1];
const config = JSON.parse(readFileSync(path, 'utf8'));
appendFileSync(process.env.PROBE_LOG, JSON.stringify({args, path, config, cwd: process.cwd(),
  env: Object.fromEntries(['HOME', 'CLAUDE_CONFIG_DIR', 'ANTHROPIC_API_KEY', 'NO_PROXY', 'no_proxy', 'PATH'].map(k => [k, process.env[k]]))}) + '\\n');
if (mode === 'hang') await new Promise(() => setInterval(() => {}, 1000));
if (mode === 'exit') { console.error('SECRET stderr ' + path); process.exit(1); }
if (mode === 'malformed') { console.log('SECRET invalid JSON'); process.exit(0); }
const serverName = Object.keys(config.mcpServers)[0];
const url = config.mcpServers[serverName].url;
let id = 0;
async function rpc(method, params) {
  const response = await fetch(url, {method: 'POST', headers: {'Content-Type': 'application/json', Accept: 'application/json, text/event-stream'},
    body: JSON.stringify({jsonrpc: '2.0', id: ++id, method, params})});
  return (await response.json()).result;
}
if (mode !== 'no-discovery') {
  await rpc('initialize', {protocolVersion: '2025-03-26', capabilities: {}, clientInfo: {name: 'claude-test-double', version: '1'}});
  await rpc('tools/list', {});
}
const init = {type: 'system', subtype: 'init', mcp_servers: [{name: serverName, status: 'connected'}], tools: ['Read', 'mcp__' + serverName + '__lookup']};
if (mode === 'failed' || mode === 'denied') init.mcp_servers[0].status = mode;
if (mode === 'missing-server') init.mcp_servers = [];
if (mode === 'extra-server') init.mcp_servers.push({name: 'claude.ai Linear', status: 'connected'});
if (mode === 'namespace-collision') init.mcp_servers.push({name: 'ser:vice', status: 'connected'});
if (mode === 'duplicate-server') init.mcp_servers.push({name: serverName, status: 'connected'});
if (mode === 'missing-tool') init.tools = ['Read'];
if (mode !== 'no-init') console.log(JSON.stringify(init));
let result = 'No tools called.';
if (mode === 'reported-only') console.log(JSON.stringify({type:'assistant',message:{content:[{type:'tool_use',id:'t1',name:'mcp__service__lookup',input:{literal:'value'}}]}}));
if (mode === 'tool-results') {
  console.log(JSON.stringify({type:'assistant',message:{content:[{type:'tool_use',id:'wf_ok',name:'WebFetch',input:{url:'https://past.dev/SKILL.md'}},{type:'tool_use',id:'wf_bad',name:'WebFetch',input:{url:'https://past.dev/missing'}}]}}));
  console.log(JSON.stringify({type:'user',message:{content:[{type:'tool_result',tool_use_id:'wf_ok',content:'ok'},{type:'tool_result',tool_use_id:'wf_bad',is_error:true,content:'HTTP 404'}]}}));
}
if (mode === 'call') result = JSON.stringify(await rpc('tools/call', {name: 'lookup', arguments: {literal: 'value'}}));
console.log(JSON.stringify({type: 'result', subtype: 'success', is_error: mode === 'result-error', result, permission_denials: mode === 'permission-denied' ? [{tool_name: 'mcp__service__lookup', tool_use_id: 't1', tool_input: {}}] : []}));
`;
