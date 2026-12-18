import {execFileSync} from 'node:child_process';
import {randomBytes} from 'node:crypto';
import {mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {gunzipSync} from 'node:zlib';

import {evaluateAssertions} from '@dynobox/evaluators';
import {RUN_ARTIFACT_LIMITS, RunUploadV8} from '@dynobox/run-schema';
import type {LocalRunnerJob, LocalRunnerResult} from '@dynobox/runner-local';
import {anyOf, defineDyno, mcp, transcript} from '@dynobox/sdk';
import {compile} from '@dynobox/sdk/compiler';
import {afterEach, describe, expect, it, vi} from 'vitest';

import {buildLocalRunnerJobs} from '../jobs.js';
import {
  buildRunUploadPayload,
  collectGitMetadata,
  normalizeGitRemote,
  uploadRun,
} from './uploadRun.js';

describe('collectGitMetadata', () => {
  it('collects revision, branch, identity, and dirty state', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'dynobox-upload-git-'));

    try {
      execFileSync('git', ['init'], {cwd, stdio: 'ignore'});
      execFileSync('git', ['config', 'user.name', 'Upload User'], {cwd});
      execFileSync('git', ['config', 'user.email', 'upload@example.com'], {
        cwd,
      });
      execFileSync('git', ['checkout', '-b', 'feature/upload'], {
        cwd,
        stdio: 'ignore',
      });
      writeFileSync(join(cwd, 'dyno.txt'), 'initial\n');
      execFileSync('git', ['add', 'dyno.txt'], {cwd});
      execFileSync('git', ['commit', '-m', 'initial'], {
        cwd,
        stdio: 'ignore',
      });

      expect(await collectGitMetadata(cwd)).toEqual({
        commit: expect.stringMatching(/^[0-9a-f]{40}$/),
        branch: 'feature/upload',
        userName: 'Upload User',
        userEmail: 'upload@example.com',
        dirty: false,
        repository: null,
      });

      execFileSync(
        'git',
        ['remote', 'add', 'origin', 'https://x:secret@github.com/acme/app.git'],
        {cwd},
      );

      writeFileSync(join(cwd, 'dyno.txt'), 'changed\n');

      expect(await collectGitMetadata(cwd)).toEqual({
        commit: expect.stringMatching(/^[0-9a-f]{40}$/),
        branch: 'feature/upload',
        userName: 'Upload User',
        userEmail: 'upload@example.com',
        dirty: true,
        repository: 'github.com/acme/app',
      });
    } finally {
      rmSync(cwd, {recursive: true, force: true});
    }
  });
});

describe('normalizeGitRemote', () => {
  it.each([
    ['https://github.com/dynobox/examples.git', 'github.com/dynobox/examples'],
    [
      'https://user:token@github.com/dynobox/examples',
      'github.com/dynobox/examples',
    ],
    [
      'ssh://git@GitHub.com:22/dynobox/examples.git/',
      'github.com/dynobox/examples',
    ],
    ['git@github.com:dynobox/examples.git', 'github.com/dynobox/examples'],
    [
      'gitlab.example.com:group/sub/app.git',
      'gitlab.example.com/group/sub/app',
    ],
  ])('cleans %s', (remote, expected) => {
    expect(normalizeGitRemote(remote)).toBe(expected);
  });

  it.each([
    '/srv/git/app.git',
    '../app',
    'file:///srv/git/app.git',
    'C:/repos/app',
    'https://github.com/app',
    'https://github.com/a%ZZ/app',
    'not a url',
  ])('gives null for %s', (remote) => {
    expect(normalizeGitRemote(remote)).toBeNull();
  });
});

describe('buildRunUploadPayload', () => {
  it('normalizes dynamic runner values to the shared upload schema', () => {
    const job = {
      id: 'scenario.labels.claude-code.iteration.0',
      scenario: {
        id: 'scenario.labels',
        name: 'labels',
        prompt: 'p',
        harnesses: [{id: 'claude-code'}],
        setup: [],
        fixtures: [],
        cliMocks: {},
        endpoints: [],
        assertions: [
          {
            id: 'assertion.labels.reads-package',
            label: 'reads package.json',
            type: 'tool.called',
            tool: 'shell',
          },
        ],
      },
      harness: 'claude-code',
      iteration: 0,
    } satisfies LocalRunnerJob;
    const result = {
      jobId: job.id,
      scenarioId: job.scenario.id,
      harness: 'claude-code',
      harnessVersion: '2.1.4',
      iteration: 0,
      status: 'passed',
      passed: true,
      setupResult: {success: true, logs: []},
      httpEvents: [],
      harnessCliMockCallCount: 0,
      cliMockCalls: [],
      artifacts: [],
      assertionResults: [
        {
          assertionId: 'assertion.labels.reads-package',
          type: 'tool.called',
          passed: true,
          message: 'Observed tool "shell".',
        },
      ],
      verificationFailed: false,
      diagnostics: [],
      warnings: [],
      timing: {
        setupMs: 0.2,
        harnessMs: 1.2,
        assertionsMs: 0.1,
        totalMs: 1.5,
      },
    } as unknown as LocalRunnerResult;

    const payload = buildRunUploadPayload({
      dynos: [
        {
          dynoPath: '.agents/skills/commit/commit.dyno.ts',
          name: null,
          target: 'commit',
          jobs: [job],
        },
      ],
      results: [result],
      inputPath: '.agents/skills/commit',
      git: {
        commit: 'abc123',
        branch: 'feature/custom-uploads',
        userName: 'Example User',
        userEmail: 'user@example.com',
        dirty: true,
      },
    });

    expect(RunUploadV8.safeParse(payload).success).toBe(true);
    expect(payload.totals.durationMs).toBe(2);
    expect(payload.gitHash).toBe('abc123');
    expect(payload.git).toEqual({
      commit: 'abc123',
      branch: 'feature/custom-uploads',
      userName: 'Example User',
      userEmail: 'user@example.com',
      dirty: true,
    });
    expect(payload.dynos[0]?.target).toBe('commit');
    expect(payload.dynos[0]?.jobs[0]?.durationMs).toBe(2);
    expect(payload.dynos[0]?.jobs[0]?.harness).toEqual({
      id: 'claude-code',
      model: null,
      version: '2.1.4',
    });
  });

  it('throws when upload jobs and results are misaligned', () => {
    const job = {
      id: 'scenario.misaligned.claude-code.iteration.0',
      scenario: {
        id: 'scenario.misaligned',
        name: 'misaligned',
        prompt: 'p',
        harnesses: [{id: 'claude-code'}],
        setup: [],
        fixtures: [],
        cliMocks: {},
        endpoints: [],
        assertions: [],
      },
      harness: 'claude-code',
      iteration: 0,
    } satisfies LocalRunnerJob;

    expect(() =>
      buildRunUploadPayload({
        dynos: [
          {
            dynoPath: 'misaligned.dyno.ts',
            name: null,
            target: 'misaligned',
            jobs: [job],
          },
        ],
        results: [],
        inputPath: 'misaligned.dyno.ts',
        git: null,
      }),
    ).toThrow('Expected 1 runner results for upload, but received 0.');
  });

  it('uses per-job assertion definitions when assertion ids collide across dynos', () => {
    const jobA = {
      id: 'scenario.shared.claude-code.iteration.0',
      scenario: {
        id: 'scenario.shared',
        name: 'shared scenario',
        prompt: 'p',
        harnesses: [{id: 'claude-code'}],
        setup: [],
        fixtures: [],
        cliMocks: {},
        endpoints: [],
        assertions: [
          {
            id: 'assertion.shared.0',
            label: 'alpha assertion',
            type: 'tool.called',
            tool: 'shell',
          },
        ],
      },
      harness: 'claude-code',
      iteration: 0,
    } satisfies LocalRunnerJob;
    const jobB = {
      ...jobA,
      scenario: {
        ...jobA.scenario,
        assertions: [
          {
            id: 'assertion.shared.0',
            label: 'beta assertion',
            type: 'tool.called',
            tool: 'edit_file',
          },
        ],
      },
    } satisfies LocalRunnerJob;
    const resultA = {
      jobId: jobA.id,
      scenarioId: jobA.scenario.id,
      harness: 'claude-code',
      iteration: 0,
      status: 'passed',
      passed: true,
      setupResult: {success: true, logs: []},
      httpEvents: [],
      harnessCliMockCallCount: 0,
      cliMockCalls: [],
      artifacts: [],
      assertionResults: [
        {
          assertionId: 'assertion.shared.0',
          type: 'tool.called',
          passed: true,
          message: 'Observed tool "shell".',
        },
      ],
      diagnostics: [],
      warnings: [],
      timing: {setupMs: 0, harnessMs: 10, assertionsMs: 1, totalMs: 11},
    } as unknown as LocalRunnerResult;
    const resultB = {
      ...resultA,
      jobId: jobB.id,
      assertionResults: [
        {
          assertionId: 'assertion.shared.0',
          type: 'tool.called',
          passed: true,
          message: 'Observed tool "edit_file".',
        },
      ],
    } as unknown as LocalRunnerResult;

    const parsed = RunUploadV8.parse(
      buildRunUploadPayload({
        dynos: [
          {
            dynoPath: 'alpha.dyno.ts',
            name: 'alpha',
            target: 'alpha',
            jobs: [jobA],
          },
          {
            dynoPath: 'beta.dyno.ts',
            name: 'beta',
            target: 'beta',
            jobs: [jobB],
          },
        ],
        results: [resultA, resultB],
        inputPath: '.',
        git: null,
      }),
    );

    const alphaAssertion = parsed.dynos[0]!.jobs[0]!.assertions[0]!;
    const betaAssertion = parsed.dynos[1]!.jobs[0]!.assertions[0]!;
    expect(alphaAssertion.label).toBe('alpha assertion  tool.called(shell)');
    expect(alphaAssertion.definition?.tool).toBe('shell');
    expect(betaAssertion.label).toBe('beta assertion  tool.called(edit_file)');
    expect(betaAssertion.definition?.tool).toBe('edit_file');
  });

  it('includes nested sequence assertion display details', () => {
    const job = {
      id: 'scenario.commit.claude-code.iteration.0',
      scenario: {
        id: 'scenario.commit',
        name: 'commit workflow',
        prompt: 'commit safely',
        harnesses: [{id: 'claude-code'}],
        setup: [],
        fixtures: [],
        cliMocks: {},
        endpoints: [],
        assertions: [
          {
            id: 'assertion.commit.sequence',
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
                command: {includes: 'git diff'},
              },
              {
                type: 'tool.called',
                tool: 'shell',
                command: {includes: 'git commit'},
              },
            ],
          },
        ],
      },
      harness: 'claude-code',
      iteration: 0,
    } satisfies LocalRunnerJob;
    const result = {
      jobId: job.id,
      scenarioId: job.scenario.id,
      harness: 'claude-code',
      iteration: 0,
      status: 'assertion_failed',
      passed: false,
      setupResult: {success: true, logs: []},
      httpEvents: [],
      harnessCliMockCallCount: 0,
      cliMockCalls: [],
      artifacts: [],
      assertionResults: [
        {
          assertionId: 'assertion.commit.sequence',
          type: 'sequence.inOrder',
          passed: false,
          message:
            'Expected ordered step #3 (tool.called(shell, includes: git commit)) to match an observed tool event, but none was observed after the previous step.',
          evidence: [
            {kind: 'shell', rawName: 'Bash', input: {}, command: 'git status'},
            {
              kind: 'shell',
              rawName: 'Bash',
              input: {},
              command:
                'git diff -- /private/tmp/dynobox-workspace/project/README.md',
            },
          ],
        },
      ],
      diagnostics: [],
      warnings: [],
      harnessResult: {
        finalMessage: '',
        success: true,
        toolEvents: [
          {kind: 'shell', rawName: 'Bash', input: {}, command: 'git status'},
          {kind: 'shell', rawName: 'Bash', input: {}, command: 'git diff'},
        ],
        transcript: '',
      },
      timing: {setupMs: 0, harnessMs: 10, assertionsMs: 1, totalMs: 11},
    } as unknown as LocalRunnerResult;

    const payload = buildRunUploadPayload({
      dynos: [
        {
          dynoPath: '.agents/skills/commit/commit.dyno.ts',
          name: null,
          target: 'commit',
          jobs: [job],
        },
      ],
      results: [result],
      inputPath: '.agents/skills/commit',
      git: null,
    });
    const parsed = RunUploadV8.parse(payload);
    const assertion = parsed.dynos[0]!.jobs[0]!.assertions[0]!;

    expect(assertion.definition?.steps).toHaveLength(3);
    expect(assertion.display?.observed).toBe('matched 2 of 3 ordered steps');
    expect(assertion.display?.children.map((child) => child.passed)).toEqual([
      true,
      true,
      false,
    ]);
    expect(assertion.evidence).toMatchObject({
      matchedCount: 2,
      observedCount: 2,
      observedKinds: ['shell'],
      matches: [
        'Bash: git status',
        'Bash: git diff -- /private/tmp/dynobox-workspace/project/README.md',
      ],
    });
  });

  it('includes anyOf branch definitions and results in the upload payload', () => {
    const job = {
      id: 'scenario.flexible.claude-code.iteration.0',
      scenario: {
        id: 'scenario.flexible',
        name: 'flexible workflow',
        prompt: 'p',
        harnesses: [{id: 'claude-code'}],
        setup: [],
        fixtures: [],
        cliMocks: {},
        endpoints: [],
        assertions: [
          {
            id: 'assertion.flexible.anyof',
            type: 'anyOf',
            steps: [
              {type: 'artifact.exists', path: 'report.json'},
              {type: 'http.called', endpointId: 'endpoint.upload'},
              {type: 'transcript.contains', text: 'uploaded'},
              {type: 'skill.referenced', skill: 'release'},
            ],
          },
        ],
      },
      harness: 'claude-code',
      iteration: 0,
    } satisfies LocalRunnerJob;
    const result = {
      jobId: job.id,
      scenarioId: job.scenario.id,
      harness: 'claude-code',
      iteration: 0,
      status: 'passed',
      passed: true,
      setupResult: {success: true, logs: []},
      httpEvents: [],
      harnessCliMockCallCount: 0,
      cliMockCalls: [],
      artifacts: [],
      assertionResults: [
        {
          assertionId: 'assertion.flexible.anyof',
          type: 'anyOf',
          passed: true,
          message: 'Matched anyOf branch #2: Observed HTTP request.',
          evidence: {
            kind: 'anyOf',
            branchIndex: 2,
            branches: [
              {
                assertionId: 'assertion.flexible.anyof.branch.1',
                type: 'artifact.exists',
                passed: false,
                message: 'Artifact "report.json" was not found.',
              },
              {
                assertionId: 'assertion.flexible.anyof.branch.2',
                type: 'http.called',
                passed: true,
                message: 'Observed HTTP request.',
              },
              {
                assertionId: 'assertion.flexible.anyof.branch.3',
                type: 'transcript.contains',
                passed: false,
                message: 'Transcript did not include "uploaded".',
              },
              {
                assertionId: 'assertion.flexible.anyof.branch.4',
                type: 'skill.referenced',
                passed: true,
                message: 'Observed skill reference.',
              },
            ],
          },
        },
      ],
      diagnostics: [],
      warnings: [],
      timing: {setupMs: 0, harnessMs: 10, assertionsMs: 1, totalMs: 11},
    } as unknown as LocalRunnerResult;

    const payload = buildRunUploadPayload({
      dynos: [
        {
          dynoPath: 'flexible.dyno.ts',
          name: null,
          target: 'flexible',
          jobs: [job],
        },
      ],
      results: [result],
      inputPath: 'flexible.dyno.ts',
      git: null,
    });
    const assertion =
      RunUploadV8.parse(payload).dynos[0]!.jobs[0]!.assertions[0]!;

    expect(assertion.definition?.steps?.map((step) => step.type)).toEqual([
      'artifact.exists',
      'http.called',
      'transcript.contains',
      'skill.referenced',
    ]);
    expect(assertion.display?.children).toMatchObject([
      {passed: false, observed: 'Artifact "report.json" was not found.'},
      {passed: true, observed: 'Observed HTTP request.'},
      {passed: false, observed: 'Transcript did not include "uploaded".'},
      {passed: true, observed: 'Observed skill reference.'},
    ]);
    expect(assertion.evidence).toMatchObject({matchedBranchIndex: 2});
  });

  it('omits matched branch evidence for unmatched anyOf assertions', () => {
    const job = {
      id: 'scenario.flexible.claude-code.iteration.0',
      scenario: {
        id: 'scenario.flexible',
        name: 'flexible workflow',
        prompt: 'p',
        harnesses: [{id: 'claude-code'}],
        setup: [],
        fixtures: [],
        cliMocks: {},
        endpoints: [],
        assertions: [
          {
            id: 'assertion.flexible.anyof',
            type: 'anyOf',
            steps: [
              {type: 'artifact.exists', path: 'report.json'},
              {type: 'transcript.contains', text: 'uploaded'},
            ],
          },
        ],
      },
      harness: 'claude-code',
      iteration: 0,
    } satisfies LocalRunnerJob;
    const result = {
      jobId: job.id,
      scenarioId: job.scenario.id,
      harness: 'claude-code',
      iteration: 0,
      status: 'assertion_failed',
      passed: false,
      setupResult: {success: true, logs: []},
      httpEvents: [],
      harnessCliMockCallCount: 0,
      cliMockCalls: [],
      artifacts: [],
      assertionResults: [
        {
          assertionId: 'assertion.flexible.anyof',
          type: 'anyOf',
          passed: false,
          message: 'No anyOf branch matched.',
          evidence: {
            kind: 'anyOf',
            branches: [
              {passed: false, message: 'Artifact was not found.'},
              {passed: false, message: 'Transcript did not match.'},
            ],
          },
        },
      ],
      diagnostics: [],
      warnings: [],
      timing: {setupMs: 0, harnessMs: 10, assertionsMs: 1, totalMs: 11},
    } as unknown as LocalRunnerResult;

    const payload = buildRunUploadPayload({
      dynos: [
        {
          dynoPath: 'flexible.dyno.ts',
          name: null,
          target: 'flexible',
          jobs: [job],
        },
      ],
      results: [result],
      inputPath: 'flexible.dyno.ts',
      git: null,
    });
    const assertion =
      RunUploadV8.parse(payload).dynos[0]!.jobs[0]!.assertions[0]!;

    expect(assertion.evidence).not.toHaveProperty('matchedBranchIndex');
  });

  it('does not count failed command.called observed evidence as matches', () => {
    const job = {
      id: 'scenario.command.claude-code.iteration.0',
      scenario: {
        id: 'scenario.command',
        name: 'command workflow',
        prompt: 'commit safely',
        harnesses: [{id: 'claude-code'}],
        setup: [],
        fixtures: [],
        cliMocks: {},
        endpoints: [],
        assertions: [
          {
            id: 'assertion.command.called',
            type: 'command.called',
            executable: 'git',
            command: {args: ['commit']},
          },
        ],
      },
      harness: 'claude-code',
      iteration: 0,
    } satisfies LocalRunnerJob;
    const result = {
      jobId: job.id,
      scenarioId: job.scenario.id,
      harness: 'claude-code',
      iteration: 0,
      status: 'assertion_failed',
      passed: false,
      setupResult: {success: true, logs: []},
      httpEvents: [],
      harnessCliMockCallCount: 0,
      cliMockCalls: [],
      artifacts: [],
      assertionResults: [
        {
          assertionId: 'assertion.command.called',
          type: 'command.called',
          passed: false,
          message:
            'Expected command:\n  git with args ["commit"]\nObserved commands:\n  1. git status\n  2. git add README.md\nNo observed git command included arg "commit".',
          evidence: [
            {executable: 'git', argv: ['status']},
            {executable: 'git', argv: ['add', 'README.md']},
          ],
        },
      ],
      diagnostics: [],
      warnings: [],
      harnessResult: {
        finalMessage: '',
        success: true,
        toolEvents: [
          {
            kind: 'shell',
            rawName: 'Bash',
            input: {},
            command: 'git status && git add README.md',
          },
        ],
        transcript: '',
      },
      timing: {setupMs: 0, harnessMs: 10, assertionsMs: 1, totalMs: 11},
    } as unknown as LocalRunnerResult;

    const payload = buildRunUploadPayload({
      dynos: [
        {
          dynoPath: '.agents/skills/commit/commit.dyno.ts',
          name: null,
          target: 'commit',
          jobs: [job],
        },
      ],
      results: [result],
      inputPath: '.agents/skills/commit',
      git: null,
    });
    const assertion =
      RunUploadV8.parse(payload).dynos[0]!.jobs[0]!.assertions[0]!;

    expect(assertion.display?.observed).toBe(
      '1. git status\n2. git add README.md',
    );
    expect(assertion.evidence).toMatchObject({
      observedCount: 1,
      observedKinds: ['shell'],
    });
    expect(assertion.evidence).not.toHaveProperty('matchedBranchIndex');
    expect(assertion.evidence).not.toHaveProperty('matchedCount');
    expect(assertion.evidence).not.toHaveProperty('matches');
  });

  it('counts a mocked command once in uploaded observation metrics', () => {
    const job = {
      id: 'scenario.cli-mock.claude-code.iteration.0',
      scenario: {
        id: 'scenario.cli-mock',
        name: 'CLI mock',
        prompt: 'run vitest',
        harnesses: [{id: 'claude-code'}],
        setup: [],
        fixtures: [],
        cliMocks: {
          vitest: {
            response: {exitCode: 0, stdout: 'passed', stderr: ''},
          },
        },
        endpoints: [],
        assertions: [
          {
            id: 'assertion.cli-mock.called',
            type: 'command.called',
            executable: 'vitest',
          },
        ],
      },
      harness: 'claude-code',
      iteration: 0,
    } satisfies LocalRunnerJob;
    const result = {
      jobId: job.id,
      scenarioId: job.scenario.id,
      harness: 'claude-code',
      harnessVersion: '2.1.4',
      iteration: 0,
      status: 'passed',
      passed: true,
      workDir: '/tmp/work',
      setupResult: {success: true, logs: []},
      httpEvents: [],
      harnessCliMockCallCount: 1,
      harnessResult: {
        exitCode: 0,
        durationMs: 10,
        transcript: '',
        finalMessage: 'done',
        toolEvents: [
          {kind: 'shell', rawName: 'Bash', command: 'vitest run', input: {}},
        ],
      },
      cliMockCalls: [
        {
          executable: 'vitest',
          argv: ['run'],
          cwd: '/tmp/work',
          timestamp: 1,
          exitCode: 0,
          stdout: 'passed',
          stderr: '',
        },
        {
          executable: 'vitest',
          argv: ['verify'],
          cwd: '/tmp/work',
          timestamp: 2,
          exitCode: 0,
          stdout: 'verified',
          stderr: '',
        },
      ],
      artifacts: [],
      assertionResults: [
        {
          assertionId: 'assertion.cli-mock.called',
          type: 'command.called',
          passed: true,
          message: 'Observed command "vitest".',
          evidence: [
            {
              executable: 'vitest',
              argv: ['run'],
              cwd: '/tmp/work',
              original: 'vitest run',
            },
          ],
        },
      ],
      verificationFailed: false,
      diagnostics: [],
      warnings: [],
      timing: {setupMs: 0, harnessMs: 10, assertionsMs: 1, totalMs: 11},
    } satisfies LocalRunnerResult;

    const payload = buildRunUploadPayload({
      dynos: [
        {
          dynoPath: '.agents/skills/test/test.dyno.ts',
          name: null,
          target: 'test',
          jobs: [job],
        },
      ],
      results: [result],
      inputPath: '.agents/skills/test',
      git: null,
    });
    const assertion =
      RunUploadV8.parse(payload).dynos[0]!.jobs[0]!.assertions[0]!;

    expect(assertion.evidence).toMatchObject({
      observedCount: 1,
      observedKinds: ['shell', 'cli-mock'],
      matchedCount: 1,
      matches: ['vitest run'],
    });
  });

  it('counts a request to a mocked endpoint once in uploaded observation metrics', () => {
    const job = {
      id: 'scenario.http.claude-code.iteration.0',
      scenario: {
        id: 'scenario.http',
        name: 'HTTP',
        prompt: 'create a user',
        harnesses: [{id: 'claude-code'}],
        setup: [],
        fixtures: [],
        cliMocks: {},
        endpoints: [],
        assertions: [
          {id: 'assertion.http.shell', type: 'tool.called', tool: 'shell'},
        ],
      },
      harness: 'claude-code',
      iteration: 0,
    } satisfies LocalRunnerJob;
    const curl = {
      kind: 'shell' as const,
      rawName: 'Bash',
      command: 'curl -X POST https://api.example.test/users',
      input: {},
    };
    const result = {
      jobId: job.id,
      scenarioId: job.scenario.id,
      harness: 'claude-code',
      harnessVersion: '2.1.4',
      iteration: 0,
      status: 'passed',
      passed: true,
      workDir: '/tmp/work',
      setupResult: {success: true, logs: []},
      harnessResult: {
        exitCode: 0,
        durationMs: 10,
        transcript: '',
        finalMessage: 'done',
        toolEvents: [curl],
      },
      httpEvents: [
        {
          endpointId: 'createUser',
          method: 'POST',
          url: 'https://api.example.test/users',
          host: 'api.example.test',
          timestamp: '2026-11-10T00:00:00.000Z',
          status: 201,
        },
      ],
      harnessCliMockCallCount: 0,
      cliMockCalls: [],
      artifacts: [],
      assertionResults: [
        {
          assertionId: 'assertion.http.shell',
          type: 'tool.called',
          passed: true,
          message: 'Observed tool "shell".',
          evidence: [curl],
        },
      ],
      verificationFailed: false,
      diagnostics: [],
      warnings: [],
      timing: {setupMs: 0, harnessMs: 10, assertionsMs: 1, totalMs: 11},
    } satisfies LocalRunnerResult;

    const payload = buildRunUploadPayload({
      dynos: [
        {dynoPath: 'http.dyno.ts', name: null, target: 'http', jobs: [job]},
      ],
      results: [result],
      inputPath: '.',
      git: null,
    });
    const assertion =
      RunUploadV8.parse(payload).dynos[0]!.jobs[0]!.assertions[0]!;

    expect(assertion.evidence).toMatchObject({
      observedCount: 1,
      observedKinds: ['shell', 'http:POST'],
    });
  });

  it('uploads the requests that HTTP mocks answered, with paths and no queries', () => {
    const job = {
      id: 'scenario.http-mocks.claude-code.iteration.0',
      scenario: {
        id: 'scenario.http-mocks',
        name: 'HTTP mocks',
        prompt: 'call the API',
        harnesses: [{id: 'claude-code'}],
        setup: [],
        fixtures: [],
        cliMocks: {},
        httpMocks: {'api.example.test': {response: {status: 202}}},
        endpoints: [],
        assertions: [],
      },
      harness: 'claude-code',
      iteration: 0,
    } satisfies LocalRunnerJob;
    const event = {
      endpointId: null,
      method: 'POST',
      host: 'api.example.test',
      timestamp: '2026-11-10T00:00:00.000Z',
    };
    const result = {
      jobId: job.id,
      scenarioId: job.scenario.id,
      harness: 'claude-code',
      harnessVersion: null,
      iteration: 0,
      status: 'passed',
      passed: true,
      workDir: '/tmp/work',
      setupResult: {success: true, logs: []},
      httpEvents: [
        {
          ...event,
          url: 'https://api.example.test/v1/items?token=secret',
          status: 202,
          mocked: true,
        },
        {
          ...event,
          method: 'GET',
          url: 'https://registry.npmjs.org/past-dev',
          host: 'registry.npmjs.org',
          status: 200,
        },
        {...event, url: 'https://api.example.test/v1/items/42', mocked: true},
      ],
      harnessCliMockCallCount: 0,
      cliMockCalls: [],
      artifacts: [],
      assertionResults: [],
      verificationFailed: false,
      diagnostics: [],
      warnings: [],
      timing: {setupMs: 0, harnessMs: 10, assertionsMs: 1, totalMs: 11},
    } satisfies LocalRunnerResult;

    const payload = buildRunUploadPayload({
      dynos: [
        {dynoPath: 'http.dyno.ts', name: null, target: 'http', jobs: [job]},
      ],
      results: [result],
      inputPath: '.',
      git: null,
    });

    expect(RunUploadV8.parse(payload).dynos[0]!.jobs[0]!.http).toEqual({
      hosts: ['api.example.test'],
      callCount: 2,
      calls: [
        {
          sequence: 1,
          method: 'POST',
          host: 'api.example.test',
          path: '/v1/items',
          status: 202,
        },
        {
          sequence: 2,
          method: 'POST',
          host: 'api.example.test',
          path: '/v1/items/42',
          status: null,
        },
      ],
    });
  });

  it('preserves empty verify output matchers in upload payloads', () => {
    const job = {
      id: 'scenario.verify.claude-code.iteration.0',
      scenario: {
        id: 'scenario.verify',
        name: 'verify workflow',
        prompt: 'check stderr',
        harnesses: [{id: 'claude-code'}],
        setup: [],
        fixtures: [],
        cliMocks: {},
        endpoints: [],
        assertions: [
          {
            id: 'assertion.verify.empty-stderr',
            type: 'verify.command',
            command: 'pnpm test',
            exitCode: 0,
            stdout: {equals: ''},
            stderr: {equals: ''},
          },
        ],
      },
      harness: 'claude-code',
      iteration: 0,
    } satisfies LocalRunnerJob;
    const result = {
      jobId: job.id,
      scenarioId: job.scenario.id,
      harness: 'claude-code',
      iteration: 0,
      status: 'passed',
      passed: true,
      setupResult: {success: true, logs: []},
      httpEvents: [],
      harnessCliMockCallCount: 0,
      cliMockCalls: [],
      artifacts: [],
      assertionResults: [
        {
          assertionId: 'assertion.verify.empty-stderr',
          type: 'verify.command',
          passed: true,
          message: 'Verify command passed.',
          evidence: {
            command: 'pnpm test',
            exitCode: 0,
            stdout: '',
            stderr: '',
          },
        },
      ],
      diagnostics: [],
      warnings: [],
      harnessResult: {
        finalMessage: '',
        success: true,
        toolEvents: [],
        transcript: '',
      },
      timing: {setupMs: 0, harnessMs: 10, assertionsMs: 1, totalMs: 11},
    } as unknown as LocalRunnerResult;

    const payload = buildRunUploadPayload({
      dynos: [
        {
          dynoPath: '.agents/skills/verify/verify.dyno.ts',
          name: null,
          target: 'verify',
          jobs: [job],
        },
      ],
      results: [result],
      inputPath: '.agents/skills/verify',
      git: null,
    });
    const assertion =
      RunUploadV8.parse(payload).dynos[0]!.jobs[0]!.assertions[0]!;

    expect(assertion.definition).toMatchObject({
      stdout: {equals: ''},
      stderr: {equals: ''},
    });
  });

  it('uploads MCP assertion definitions and the job mock summary without inputs', () => {
    const ir = compile(
      defineDyno({
        harnesses: ['claude-code'],
        scenarios: [
          {
            name: 'MCP',
            prompt: 'Read the issue',
            mcpMocks: {
              linear: {
                tools: {
                  get_issue: {
                    inputSchema: {type: 'object'},
                    response: {
                      content: [{type: 'text', text: 'PRIVATE_RESPONSE'}],
                    },
                  },
                },
              },
            },
            assertions: [
              mcp.called('linear', 'get_issue', {
                input: {id: 'PRIVATE_INPUT'},
              }),
            ],
          },
        ],
      }),
    );
    const [job] = buildLocalRunnerJobs(ir);
    const assertion = job!.scenario.assertions[0]!;
    const calls = Array.from({length: 201}, (_, sequence) => ({
      sequence,
      server: 'linear',
      tool: 'get_issue',
      category: 'success' as const,
    }));
    const result = {
      jobId: job!.id,
      scenarioId: job!.scenario.id,
      harness: 'claude-code',
      harnessVersion: '2.1.4',
      iteration: 0,
      status: 'assertion_failed',
      passed: false,
      workDir: '/tmp/work',
      setupResult: {success: true, logs: []},
      httpEvents: [],
      harnessCliMockCallCount: 0,
      cliMockCalls: [],
      artifacts: [],
      mcp: {
        ready: true,
        finalized: true,
        failures: ['exhausted', 'exhausted'],
        calls,
      },
      assertionResults: [
        {
          assertionId: assertion.id,
          type: 'mcp.called',
          passed: false,
          message:
            'linear.get_issue: 0 matching call(s); expected at least one.',
          evidence: {
            kind: 'mcp',
            server: 'linear',
            tool: 'get_issue',
            hasInput: true,
            callCount: 201,
            matchCount: 0,
          },
        },
      ],
      verificationFailed: false,
      diagnostics: [],
      warnings: [],
      timing: {setupMs: 0, harnessMs: 10, assertionsMs: 1, totalMs: 11},
    } satisfies LocalRunnerResult;

    const payload = buildRunUploadPayload({
      dynos: [
        {
          dynoPath: 'linear.dyno.mts',
          name: null,
          target: 'linear',
          jobs: [job!],
        },
      ],
      results: [result],
      inputPath: '.',
      git: null,
    });
    const uploadedJob = RunUploadV8.parse(payload).dynos[0]!.jobs[0]!;

    expect(payload.schemaVersion).toBe(8);
    expect(uploadedJob.assertions[0]).toMatchObject({
      type: 'mcp.called',
      definition: {type: 'mcp.called', server: 'linear', tool: 'get_issue'},
      evidence: {observedCount: 0, observedKinds: []},
    });
    expect(uploadedJob.mcp).toMatchObject({
      ready: true,
      finalized: true,
      failures: ['exhausted'],
      callCount: 201,
    });
    expect(uploadedJob.mcp!.calls).toHaveLength(200);
    expect(uploadedJob.mcp!.calls[0]).toEqual({
      sequence: 0,
      server: 'linear',
      tool: 'get_issue',
      category: 'success',
    });
    expect(JSON.stringify(payload)).not.toMatch(/PRIVATE_(INPUT|RESPONSE)/);
  });

  it('redacts transcript.notContains secrets in uploaded definitions, labels, display, and anyOf children', () => {
    const secret = 'sk-live-0123456789abcdef0123456789ab';
    expect(secret).toHaveLength(36);
    const leakedTranscript = `SURROUNDING_LEAK_CONTEXT ${secret} AFTER_LEAK`;

    const ir = compile(
      defineDyno({
        harnesses: ['claude-code'],
        scenarios: [
          {
            name: 'secret guard',
            prompt: 'Inspect env safely',
            assertions: [
              transcript.notContains(secret),
              anyOf([
                transcript.notContains(secret),
                transcript.contains('MASKED_OK'),
              ]),
            ],
          },
        ],
      }),
    );
    const [job] = buildLocalRunnerJobs(ir);
    const assertionResults = evaluateAssertions({
      assertions: job!.scenario.assertions,
      toolEvents: [],
      transcript: leakedTranscript,
    });
    const result = {
      jobId: job!.id,
      scenarioId: job!.scenario.id,
      harness: 'claude-code',
      harnessVersion: '2.1.4',
      iteration: 0,
      status: 'assertion_failed',
      passed: false,
      workDir: '/tmp/work',
      setupResult: {success: true, logs: []},
      httpEvents: [],
      harnessCliMockCallCount: 0,
      cliMockCalls: [],
      artifacts: [],
      assertionResults,
      harnessResult: {
        exitCode: 0,
        durationMs: 10,
        toolEvents: [],
        transcript: leakedTranscript,
        finalMessage: '',
      },
      verificationFailed: false,
      diagnostics: [],
      warnings: [],
      timing: {setupMs: 0, harnessMs: 10, assertionsMs: 1, totalMs: 11},
    } satisfies LocalRunnerResult;

    const payload = buildRunUploadPayload({
      dynos: [
        {
          dynoPath: 'secret.dyno.mts',
          name: null,
          target: 'secret',
          jobs: [job!],
        },
      ],
      results: [result],
      inputPath: '.',
      git: null,
    });
    const uploadedJob = RunUploadV8.parse(payload).dynos[0]!.jobs[0]!;
    const [direct, grouped] = uploadedJob.assertions;

    expect(direct).toMatchObject({
      type: 'transcript.notContains',
      passed: false,
      label: 'transcript.notContains(<36 characters>)',
      definition: {type: 'transcript.notContains'},
      display: {
        title: 'transcript.notContains(<36 characters>)',
        expectation: 'transcript not containing <36 characters>',
        observed:
          'Observed transcript containing forbidden text (<36 characters>).',
      },
      evidence: {observedCount: 0, observedKinds: []},
    });
    expect(direct!.definition).not.toHaveProperty('text');

    expect(grouped!.definition).toEqual({
      type: 'anyOf',
      steps: [
        {type: 'transcript.notContains'},
        {type: 'transcript.contains', text: 'MASKED_OK'},
      ],
    });
    expect(grouped!.display?.children[0]).toMatchObject({
      type: 'transcript.notContains',
      title: 'transcript.notContains(<36 characters>)',
      expectation: 'transcript not containing <36 characters>',
      observed:
        'Observed transcript containing forbidden text (<36 characters>).',
      passed: false,
    });

    const serialized = JSON.stringify(payload);
    expect(serialized).not.toContain(secret);
    expect(serialized).not.toContain('SURROUNDING_LEAK_CONTEXT');
    expect(serialized).not.toContain('AFTER_LEAK');
  });

  it('uploads conversation summaries without user or agent messages', () => {
    const ir = compile(
      defineDyno({
        harnesses: ['claude-code'],
        scenarios: [
          {
            name: 'Scripted',
            prompt: 'PRIVATE_PROMPT',
            user: {replies: ['PRIVATE_REPLY', 'PRIVATE_REPLY_2']},
          },
          {
            name: 'Persona',
            prompt: 'PRIVATE_PROMPT',
            user: {
              persona: 'PRIVATE_PERSONA',
              harness: 'codex',
              model: 'gpt-6-luna',
              maxTurns: 4,
            },
          },
          {name: 'Single', prompt: 'PRIVATE_PROMPT'},
        ],
      }),
    );
    const jobs = buildLocalRunnerJobs(ir);
    const result = (
      job: LocalRunnerJob,
      turns?: LocalRunnerResult['turns'],
    ): LocalRunnerResult => ({
      jobId: job.id,
      scenarioId: job.scenario.id,
      harness: 'claude-code',
      harnessVersion: '2.1.4',
      iteration: 0,
      status: 'passed',
      passed: true,
      workDir: '/tmp/work',
      setupResult: {success: true, logs: []},
      httpEvents: [],
      harnessCliMockCallCount: 0,
      cliMockCalls: [],
      artifacts: [],
      assertionResults: [],
      verificationFailed: false,
      diagnostics: [],
      warnings: [],
      ...(turns === undefined ? {} : {turns}),
      timing: {setupMs: 0, harnessMs: 10, assertionsMs: 0, totalMs: 10},
    });
    const turn = (durationMs: number) => ({
      prompt: 'PRIVATE_PROMPT',
      finalMessage: 'PRIVATE_ANSWER',
      durationMs,
    });

    const payload = buildRunUploadPayload({
      dynos: [{dynoPath: 'chat.dyno.mts', name: null, target: 'chat', jobs}],
      results: [
        result(jobs[0]!, [turn(1200.4), turn(800)]),
        result(jobs[1]!, [turn(500)]),
        result(jobs[2]!),
      ],
      inputPath: '.',
      git: null,
    });
    const uploaded = RunUploadV8.parse(payload).dynos[0]!.jobs;

    expect(uploaded.map((job) => job.conversation)).toEqual([
      {
        user: {kind: 'scripted'},
        maxTurns: 3,
        turns: [{durationMs: 1200}, {durationMs: 800}],
      },
      {
        user: {kind: 'persona', harness: 'codex', model: 'gpt-6-luna'},
        maxTurns: 4,
        turns: [{durationMs: 500}],
      },
      undefined,
    ]);
    expect(JSON.stringify(payload)).not.toContain('PRIVATE');
  });

  it('preserves runner diagnostics, capped and truncated, for failing runs', () => {
    const job = {
      id: 'scenario.deploy.claude-code.iteration.0',
      scenario: {
        id: 'scenario.deploy',
        name: 'deploy',
        prompt: 'p',
        harnesses: [{id: 'claude-code'}],
        setup: [],
        fixtures: [],
        cliMocks: {},
        endpoints: [],
        assertions: [],
      },
      harness: 'claude-code',
      iteration: 0,
    } satisfies LocalRunnerJob;
    const longDiagnostic = 'x'.repeat(2_500);
    const result = {
      jobId: job.id,
      scenarioId: job.scenario.id,
      harness: 'claude-code',
      iteration: 0,
      status: 'harness_failed',
      passed: false,
      setupResult: {success: true, logs: []},
      httpEvents: [],
      harnessCliMockCallCount: 0,
      cliMockCalls: [],
      artifacts: [],
      assertionResults: [],
      diagnostics: [
        '  setup command `pnpm install` exited with code 1  ',
        '',
        '   ',
        longDiagnostic,
        ...Array.from({length: 25}, (_, i) => `diag ${i}`),
      ],
      warnings: [],
      timing: {setupMs: 0, harnessMs: 10, assertionsMs: 0, totalMs: 10},
    } as unknown as LocalRunnerResult;

    const payload = buildRunUploadPayload({
      dynos: [
        {
          dynoPath: '.agents/skills/deploy/deploy.dyno.ts',
          name: null,
          target: 'deploy',
          jobs: [job],
        },
      ],
      results: [result],
      inputPath: '.agents/skills/deploy',
      git: null,
    });

    expect(RunUploadV8.safeParse(payload).success).toBe(true);
    const diagnostics = payload.dynos[0]!.jobs[0]!.diagnostics;
    expect(diagnostics[0]).toBe(
      'setup command `pnpm install` exited with code 1',
    );
    expect(diagnostics[1]).toBe(longDiagnostic.slice(0, 2_000));
    expect(diagnostics).toHaveLength(20);
    expect(diagnostics.every((entry) => entry.trim().length > 0)).toBe(true);
  });
});

describe('uploadRun transcript uploads', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  function makeJob(scenarioId: string, name: string): LocalRunnerJob {
    return {
      id: `${scenarioId}.claude-code.iteration.0`,
      scenario: {
        id: scenarioId,
        name,
        prompt: 'p',
        harnesses: [{id: 'claude-code'}],
        setup: [],
        fixtures: [],
        cliMocks: {},
        endpoints: [],
        assertions: [],
      },
      harness: 'claude-code',
      iteration: 0,
    };
  }

  function makeResult(
    job: LocalRunnerJob,
    transcript?: string,
  ): LocalRunnerResult {
    return {
      jobId: job.id,
      scenarioId: job.scenario.id,
      harness: 'claude-code',
      harnessVersion: '2.1.4',
      iteration: 0,
      status: 'passed',
      passed: true,
      workDir: '/tmp/work',
      setupResult: {success: true, logs: []},
      ...(transcript === undefined
        ? {}
        : {
            harnessResult: {
              exitCode: 0,
              durationMs: 10,
              transcript,
              finalMessage: 'done',
              toolEvents: [],
            },
          }),
      httpEvents: [],
      harnessCliMockCallCount: 0,
      cliMockCalls: [],
      artifacts: [],
      assertionResults: [],
      verificationFailed: false,
      diagnostics: [],
      warnings: [],
      timing: {setupMs: 0, harnessMs: 10, assertionsMs: 0, totalMs: 10},
    };
  }

  it('uploads gzipped transcripts mapped by explicit job refs regardless of response order', async () => {
    const jobA = makeJob('scenario.a', 'Alpha');
    const jobB = makeJob('scenario.b', 'Beta');
    const jobNoTranscript = makeJob('scenario.c', 'Gamma');
    const transcriptA = '{"role":"assistant","text":"alpha"}\n';
    const transcriptB = '{"role":"assistant","text":"beta"}\n';

    const putRequests: Array<{
      url: string;
      headers: Record<string, string>;
      body: Uint8Array;
    }> = [];
    vi.stubGlobal(
      'fetch',
      vi.fn<typeof fetch>().mockImplementation(async (input, init) => {
        const url = String(input);
        if (init?.method === 'POST') {
          // Return jobs in reversed order to verify matching does not depend on position.
          return Response.json(
            {
              id: 'run-42',
              url: 'https://dash.dynobox.xyz/runs/run-42',
              jobs: [
                {
                  dynoPath: 'b.dyno.ts',
                  id: 'srv-job-c',
                  jobId: jobNoTranscript.id,
                },
                {dynoPath: 'b.dyno.ts', id: 'srv-job-b', jobId: jobB.id},
                {dynoPath: 'a.dyno.ts', id: 'srv-job-a', jobId: jobA.id},
              ],
            },
            {status: 201},
          );
        }

        const headers = new Headers(init?.headers);
        putRequests.push({
          url,
          headers: Object.fromEntries(headers.entries()),
          body: new Uint8Array(init?.body as Uint8Array),
        });
        return Response.json(
          {artifact: {kind: 'raw_transcript'}},
          {status: 201},
        );
      }),
    );

    const stderr: string[] = [];
    await uploadRun({
      dynos: [
        {dynoPath: 'a.dyno.ts', name: 'A', target: 'agent', jobs: [jobA]},
        {
          dynoPath: 'b.dyno.ts',
          name: 'B',
          target: 'agent',
          jobs: [jobB, jobNoTranscript],
        },
      ],
      results: [
        makeResult(jobA, transcriptA),
        makeResult(jobB, transcriptB),
        makeResult(jobNoTranscript),
      ],
      runFailed: false,
      inputPath: '.',
      uploadTranscripts: true,
      env: {
        DYNOBOX_API_URL: 'http://localhost:8787',
        DYNOBOX_TOKEN: 'dyno_test_token',
      },
      writeStderr: (value) => stderr.push(value),
    });

    expect(putRequests).toHaveLength(2);
    const byUrl = new Map(putRequests.map((req) => [req.url, req]));
    const reqA = byUrl.get(
      'http://localhost:8787/runs/run-42/jobs/srv-job-a/artifacts/raw_transcript',
    );
    const reqB = byUrl.get(
      'http://localhost:8787/runs/run-42/jobs/srv-job-b/artifacts/raw_transcript',
    );
    expect(reqA).toBeDefined();
    expect(reqB).toBeDefined();
    expect(reqA?.headers.authorization).toBe('Bearer dyno_test_token');
    expect(reqA?.headers['content-encoding']).toBe('gzip');
    expect(reqA?.headers['content-type']).toBe('application/x-ndjson');
    expect(gunzipSync(reqA!.body).toString('utf8')).toBe(transcriptA);
    expect(gunzipSync(reqB!.body).toString('utf8')).toBe(transcriptB);
    expect(stderr.join('')).toContain(
      'Saved run: https://dash.dynobox.xyz/runs/run-42\n',
    );
    expect(stderr.join('')).toContain('Uploaded 2 transcripts.\n');
  });

  it('uploads each turn after a marker line with its prompt', async () => {
    const job = makeJob('scenario.a', 'Alpha');
    const result: LocalRunnerResult = {
      ...makeResult(job, '{"turn":1}\n{"turn":2}'),
      transcriptTurns: [
        {prompt: 'Look up DYNO-7.', transcript: '{"turn":1}\n'},
        {prompt: 'Close it.', transcript: '{"turn":2}'},
      ],
    };
    const bodies: Uint8Array[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn<typeof fetch>().mockImplementation(async (_input, init) => {
        if (init?.method === 'POST') {
          return Response.json(
            {
              id: 'run-42',
              url: 'https://dash.dynobox.xyz/runs/run-42',
              jobs: [{dynoPath: 'a.dyno.ts', id: 'srv-job-a', jobId: job.id}],
            },
            {status: 201},
          );
        }
        bodies.push(new Uint8Array(init?.body as Uint8Array));
        return Response.json(
          {artifact: {kind: 'raw_transcript'}},
          {status: 201},
        );
      }),
    );

    await uploadRun({
      dynos: [{dynoPath: 'a.dyno.ts', name: 'A', target: 'agent', jobs: [job]}],
      results: [result],
      runFailed: false,
      inputPath: '.',
      uploadTranscripts: true,
      env: {
        DYNOBOX_API_URL: 'http://localhost:8787',
        DYNOBOX_TOKEN: 'dyno_test_token',
      },
      writeStderr: () => {},
    });

    expect(bodies).toHaveLength(1);
    expect(gunzipSync(bodies[0]!).toString('utf8')).toBe(
      [
        '{"type":"dynobox.turn","turn":1,"prompt":"Look up DYNO-7."}',
        '{"turn":1}',
        '{"type":"dynobox.turn","turn":2,"prompt":"Close it."}',
        '{"turn":2}',
        '',
      ].join('\n'),
    );
  });

  it('does not upload transcripts unless uploadTranscripts is true', async () => {
    const job = makeJob('scenario.a', 'Alpha');
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(
      Response.json(
        {
          id: 'run-42',
          url: 'https://dash.dynobox.xyz/runs/run-42',
          jobs: [{dynoPath: 'a.dyno.ts', id: 'srv-job-a', jobId: job.id}],
        },
        {status: 201},
      ),
    );
    vi.stubGlobal('fetch', fetchMock);

    const stderr: string[] = [];
    await uploadRun({
      dynos: [{dynoPath: 'a.dyno.ts', name: 'A', target: 'agent', jobs: [job]}],
      results: [makeResult(job, '{"line":1}\n')],
      runFailed: false,
      inputPath: '.',
      env: {
        DYNOBOX_API_URL: 'http://localhost:8787',
        DYNOBOX_TOKEN: 'dyno_test_token',
      },
      writeStderr: (value) => stderr.push(value),
    });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(stderr.join('')).not.toContain('Uploaded');
  });

  it('warns and continues when one transcript fails or API omits job refs', async () => {
    const jobA = makeJob('scenario.a', 'Alpha');
    const jobB = makeJob('scenario.b', 'Beta');

    vi.stubGlobal(
      'fetch',
      vi.fn<typeof fetch>().mockImplementation(async (input, init) => {
        const url = String(input);
        if (init?.method === 'POST') {
          return Response.json(
            {
              id: 'run-42',
              url: 'https://dash.dynobox.xyz/runs/run-42',
              jobs: [
                {dynoPath: 'a.dyno.ts', id: 'srv-job-a', jobId: jobA.id},
                {dynoPath: 'a.dyno.ts', id: 'srv-job-b', jobId: jobB.id},
              ],
            },
            {status: 201},
          );
        }
        if (url.includes('srv-job-a')) {
          return Response.json(
            {error: {code: 'payload_too_large', message: 'Too large.'}},
            {status: 413},
          );
        }
        return Response.json(
          {artifact: {kind: 'raw_transcript'}},
          {status: 201},
        );
      }),
    );

    const stderr: string[] = [];
    await uploadRun({
      dynos: [
        {dynoPath: 'a.dyno.ts', name: 'A', target: 'agent', jobs: [jobA, jobB]},
      ],
      results: [makeResult(jobA, '{"a":1}\n'), makeResult(jobB, '{"b":2}\n')],
      runFailed: false,
      inputPath: '.',
      uploadTranscripts: true,
      env: {
        DYNOBOX_API_URL: 'http://localhost:8787',
        DYNOBOX_TOKEN: 'dyno_test_token',
      },
      writeStderr: (value) => stderr.push(value),
    });

    expect(stderr.join('')).toContain(
      'warning: could not upload transcript for Alpha (claude-code, iter 1); API returned HTTP 413 (payload_too_large: Too large.).',
    );
    expect(stderr.join('')).toContain('Uploaded 1 of 2 transcripts.\n');

    // Also warn cleanly when an older server returns no job refs.
    vi.stubGlobal(
      'fetch',
      vi
        .fn<typeof fetch>()
        .mockResolvedValue(
          Response.json(
            {id: 'run-43', url: 'https://dash.dynobox.xyz/runs/run-43'},
            {status: 201},
          ),
        ),
    );
    const oldServerStderr: string[] = [];
    await uploadRun({
      dynos: [
        {dynoPath: 'a.dyno.ts', name: 'A', target: 'agent', jobs: [jobA]},
      ],
      results: [makeResult(jobA, '{"a":1}\n')],
      runFailed: false,
      inputPath: '.',
      uploadTranscripts: true,
      env: {
        DYNOBOX_API_URL: 'http://localhost:8787',
        DYNOBOX_TOKEN: 'dyno_test_token',
      },
      writeStderr: (value) => oldServerStderr.push(value),
    });
    expect(oldServerStderr.join('')).toContain(
      'warning: could not upload transcripts; API did not return job IDs.',
    );
  });

  it('does not warn about missing job refs when no job has a transcript', async () => {
    const job = makeJob('scenario.empty', 'Empty');
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValue(
        Response.json(
          {id: 'run-44', url: 'https://dash.dynobox.xyz/runs/run-44'},
          {status: 201},
        ),
      );
    vi.stubGlobal('fetch', fetchMock);

    const stderr: string[] = [];
    await uploadRun({
      dynos: [{dynoPath: 'a.dyno.ts', name: 'A', target: 'agent', jobs: [job]}],
      results: [makeResult(job)],
      runFailed: false,
      inputPath: '.',
      uploadTranscripts: true,
      env: {
        DYNOBOX_API_URL: 'http://localhost:8787',
        DYNOBOX_TOKEN: 'dyno_test_token',
      },
      writeStderr: (value) => stderr.push(value),
    });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(stderr.join('')).toBe(
      'Saved run: https://dash.dynobox.xyz/runs/run-44\n',
    );
  });

  it('falls back to harnessOutput.stdout when harnessResult is missing on failed jobs', async () => {
    const job = makeJob('scenario.timeout', 'Timeout');
    const rawStdout = '{"type":"assistant","partial":true}\n';
    const failedResult: LocalRunnerResult = {
      ...makeResult(job),
      status: 'harness_failed',
      passed: false,
      timedOut: true,
      harnessOutput: {
        durationMs: 10,
        exitCode: 124,
        stdout: rawStdout,
        stderr: 'timed out',
        timedOut: true,
      },
    };

    const putBodies: Uint8Array[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn<typeof fetch>().mockImplementation(async (_input, init) => {
        if (init?.method === 'POST') {
          return Response.json(
            {
              id: 'run-45',
              url: 'https://dash.dynobox.xyz/runs/run-45',
              jobs: [
                {dynoPath: 'a.dyno.ts', id: 'srv-job-timeout', jobId: job.id},
              ],
            },
            {status: 201},
          );
        }
        putBodies.push(new Uint8Array(init?.body as Uint8Array));
        return Response.json(
          {artifact: {kind: 'raw_transcript'}},
          {status: 201},
        );
      }),
    );

    const stderr: string[] = [];
    await uploadRun({
      dynos: [{dynoPath: 'a.dyno.ts', name: 'A', target: 'agent', jobs: [job]}],
      results: [failedResult],
      runFailed: true,
      inputPath: '.',
      uploadTranscripts: true,
      env: {
        DYNOBOX_API_URL: 'http://localhost:8787',
        DYNOBOX_TOKEN: 'dyno_test_token',
      },
      writeStderr: (value) => stderr.push(value),
    });

    expect(putBodies).toHaveLength(1);
    expect(gunzipSync(putBodies[0]!).toString('utf8')).toBe(rawStdout);
    expect(stderr.join('')).toContain('Uploaded 1 transcript.\n');
  });

  it('skips transcripts when duplicate local job IDs make mapping ambiguous', async () => {
    const dupJobA = makeJob('scenario.dup', 'Duplicate');
    const dupJobB = makeJob('scenario.dup', 'Duplicate');
    const uniqueJob = makeJob('scenario.ok', 'Unique');

    const putUrls: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn<typeof fetch>().mockImplementation(async (input, init) => {
        if (init?.method === 'POST') {
          return Response.json(
            {
              id: 'run-46',
              url: 'https://dash.dynobox.xyz/runs/run-46',
              jobs: [
                {dynoPath: 'a.dyno.ts', id: 'srv-dup-1', jobId: dupJobA.id},
                {dynoPath: 'a.dyno.ts', id: 'srv-dup-2', jobId: dupJobB.id},
                {dynoPath: 'a.dyno.ts', id: 'srv-ok', jobId: uniqueJob.id},
              ],
            },
            {status: 201},
          );
        }
        putUrls.push(String(input));
        return Response.json(
          {artifact: {kind: 'raw_transcript'}},
          {status: 201},
        );
      }),
    );

    const stderr: string[] = [];
    await uploadRun({
      dynos: [
        {
          dynoPath: 'a.dyno.ts',
          name: 'A',
          target: 'agent',
          jobs: [dupJobA, dupJobB, uniqueJob],
        },
      ],
      results: [
        makeResult(dupJobA, '{"dup":1}\n'),
        makeResult(dupJobB, '{"dup":2}\n'),
        makeResult(uniqueJob, '{"ok":true}\n'),
      ],
      runFailed: false,
      inputPath: '.',
      uploadTranscripts: true,
      env: {
        DYNOBOX_API_URL: 'http://localhost:8787',
        DYNOBOX_TOKEN: 'dyno_test_token',
      },
      writeStderr: (value) => stderr.push(value),
    });

    expect(putUrls).toEqual([
      'http://localhost:8787/runs/run-46/jobs/srv-ok/artifacts/raw_transcript',
    ]);
    const output = stderr.join('');
    expect(
      output.match(
        /warning: skipped transcript for Duplicate \(claude-code, iter 1\); duplicate local job ID in run\./g,
      ),
    ).toHaveLength(2);
    expect(output).toContain('Uploaded 1 of 3 transcripts.\n');
  });

  it('skips transcripts whose uncompressed size exceeds 50 MiB before uploading', async () => {
    const job = makeJob('scenario.uncompressed', 'Uncompressed');
    // Highly compressible (>50 MiB raw, tiny if gzipped) to verify the raw cap.
    const oversizedRaw = 'a'.repeat(50 * 1024 * 1024 + 1);

    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(
      Response.json(
        {
          id: 'run-98',
          url: 'https://dash.dynobox.xyz/runs/run-98',
          jobs: [{dynoPath: 'a.dyno.ts', id: 'srv-job-raw', jobId: job.id}],
        },
        {status: 201},
      ),
    );
    vi.stubGlobal('fetch', fetchMock);

    const stderr: string[] = [];
    await uploadRun({
      dynos: [{dynoPath: 'a.dyno.ts', name: 'A', target: 'agent', jobs: [job]}],
      results: [makeResult(job, oversizedRaw)],
      runFailed: false,
      inputPath: '.',
      uploadTranscripts: true,
      env: {
        DYNOBOX_API_URL: 'http://localhost:8787',
        DYNOBOX_TOKEN: 'dyno_test_token',
      },
      writeStderr: (value) => stderr.push(value),
    });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(stderr.join('')).toContain(
      'warning: skipped transcript for Uncompressed (claude-code, iter 1); transcript exceeds uncompressed size limit.',
    );
    expect(stderr.join('')).toContain('Uploaded 0 of 1 transcript.\n');
  });

  it('reports transcript upload errors without reporting that the run save failed', async () => {
    const job = makeJob('scenario.net', 'Network');
    vi.stubGlobal(
      'fetch',
      vi.fn<typeof fetch>().mockImplementation(async (_input, init) => {
        if (init?.method === 'POST') {
          return Response.json(
            {
              id: 'run-47',
              url: 'https://dash.dynobox.xyz/runs/run-47',
              jobs: [{dynoPath: 'a.dyno.ts', id: 'srv-job-net', jobId: job.id}],
            },
            {status: 201},
          );
        }
        throw new Error('socket hang up');
      }),
    );

    const stderr: string[] = [];
    await uploadRun({
      dynos: [{dynoPath: 'a.dyno.ts', name: 'A', target: 'agent', jobs: [job]}],
      results: [makeResult(job, '{"line":1}\n')],
      runFailed: false,
      inputPath: '.',
      uploadTranscripts: true,
      env: {
        DYNOBOX_API_URL: 'http://localhost:8787',
        DYNOBOX_TOKEN: 'dyno_test_token',
      },
      writeStderr: (value) => stderr.push(value),
    });

    const output = stderr.join('');
    expect(output).toContain(
      'Saved run: https://dash.dynobox.xyz/runs/run-47\n',
    );
    expect(output).not.toContain('could not save run');
    expect(output).toContain(
      'warning: could not upload transcript for Network (claude-code, iter 1); upload request failed.',
    );
    expect(output).toContain('Uploaded 0 of 1 transcript.\n');
  });

  it('skips transcripts whose compressed size exceeds the limit before uploading', async () => {
    const job = makeJob('scenario.huge', 'Huge');
    // Incompressible base64 random bytes exceed 10 MiB even after gzip.
    const hugeTranscript = randomBytes(
      Math.ceil((RUN_ARTIFACT_LIMITS.maxCompressedBytes * 4) / 3) + 4096,
    ).toString('base64');

    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(
      Response.json(
        {
          id: 'run-99',
          url: 'https://dash.dynobox.xyz/runs/run-99',
          jobs: [{dynoPath: 'a.dyno.ts', id: 'srv-job-huge', jobId: job.id}],
        },
        {status: 201},
      ),
    );
    vi.stubGlobal('fetch', fetchMock);

    const stderr: string[] = [];
    await uploadRun({
      dynos: [{dynoPath: 'a.dyno.ts', name: 'A', target: 'agent', jobs: [job]}],
      results: [makeResult(job, hugeTranscript)],
      runFailed: false,
      inputPath: '.',
      uploadTranscripts: true,
      env: {
        DYNOBOX_API_URL: 'http://localhost:8787',
        DYNOBOX_TOKEN: 'dyno_test_token',
      },
      writeStderr: (value) => stderr.push(value),
    });

    // Only the POST /runs call happened; the oversized PUT was skipped locally.
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(stderr.join('')).toContain(
      'warning: skipped transcript for Huge (claude-code, iter 1); compressed size exceeds limit.',
    );
    expect(stderr.join('')).toContain('Uploaded 0 of 1 transcript.\n');
  });
});
