import {describe, expect, it} from 'vitest';

import {
  evaluateCommandCalledAssertion,
  evaluateCommandNotCalledAssertion,
  extractObservedCommands,
} from './commandAssertions.js';
import type {CliMockCall, ToolEvent} from './types.js';

function shellEvent(command: string): ToolEvent {
  return {
    kind: 'shell',
    rawName: 'Bash',
    input: {command},
    command,
  };
}

function observedSummary(
  commands: ReturnType<typeof extractObservedCommands>,
): Array<{executable: string; argv: string[]}> {
  return commands.map((command) => ({
    executable: command.executable,
    argv: command.argv,
  }));
}

function cliMockCall(
  executable: string,
  argv: string[],
  cwd = '/workdir',
): CliMockCall {
  return {
    executable,
    argv,
    cwd,
    timestamp: 1,
    exitCode: 0,
    stdout: '',
    stderr: '',
  };
}

describe('extractObservedCommands shell grouping', () => {
  it('unwraps subshell wrappers and splits compound commands inside them', () => {
    const command =
      '(npx dynobox validate tmp/failing.dyno.yaml 2>&1; echo "EXIT: $?")';

    expect(
      observedSummary(extractObservedCommands([shellEvent(command)])),
    ).toEqual([
      {
        executable: 'npx',
        argv: ['dynobox', 'validate', 'tmp/failing.dyno.yaml'],
      },
      {
        executable: 'echo',
        argv: ['EXIT: $?'],
      },
    ]);
  });

  it('unwraps brace-group wrappers and splits compound commands inside them', () => {
    const command =
      '{ npx dynobox validate tmp/failing.dyno.yaml; echo "EXIT: $?"; }';

    expect(
      observedSummary(extractObservedCommands([shellEvent(command)])),
    ).toEqual([
      {
        executable: 'npx',
        argv: ['dynobox', 'validate', 'tmp/failing.dyno.yaml'],
      },
      {
        executable: 'echo',
        argv: ['EXIT: $?'],
      },
    ]);
  });

  it('unwraps groups that are followed only by redirections', () => {
    expect(
      observedSummary(
        extractObservedCommands([
          shellEvent('{ npx dynobox validate tmp/x; echo "EXIT: $?"; } 2>&1'),
        ]),
      ),
    ).toEqual([
      {
        executable: 'npx',
        argv: ['dynobox', 'validate', 'tmp/x'],
      },
      {
        executable: 'echo',
        argv: ['EXIT: $?'],
      },
    ]);

    expect(
      observedSummary(
        extractObservedCommands([
          shellEvent('(npx dynobox validate; echo done) >out'),
        ]),
      ),
    ).toEqual([
      {
        executable: 'npx',
        argv: ['dynobox', 'validate'],
      },
      {
        executable: 'echo',
        argv: ['done'],
      },
    ]);
  });

  it('keeps outer compound separators while unwrapping grouped segments', () => {
    const command = 'echo start && (git status; git diff) && echo done';

    expect(
      observedSummary(extractObservedCommands([shellEvent(command)])),
    ).toEqual([
      {executable: 'echo', argv: ['start']},
      {executable: 'git', argv: ['status']},
      {executable: 'git', argv: ['diff']},
      {executable: 'echo', argv: ['done']},
    ]);
  });

  it('does not split on separators inside quotes even with grouping markers', () => {
    const command = 'git commit -m "fix: (a; b) {c}"';

    expect(
      observedSummary(extractObservedCommands([shellEvent(command)])),
    ).toEqual([
      {
        executable: 'git',
        argv: ['commit', '-m', 'fix: (a; b) {c}'],
      },
    ]);
  });

  it('does not unwrap a group when non-redirection text follows the closer', () => {
    // Adjacent groups are one segment; do not strip only the first pair.
    expect(
      observedSummary(
        extractObservedCommands([shellEvent('(echo a) (echo b)')]),
      ),
    ).toEqual([]);
  });
});

describe('extractObservedCommands shell control flow', () => {
  it('parses condition, then, and else commands inside an if block wrapped in zsh -c', () => {
    const command =
      "/bin/zsh -c \"if rg -q '^PAST_API_KEY=.' .env; then npx -y past-dev@latest recall 'checkout timeouts' --identity test@dynobox.xyz; else printf 'No PAST_API_KEY configured in .env.\\n'; fi\"";

    expect(
      observedSummary(extractObservedCommands([shellEvent(command)])),
    ).toEqual([
      {executable: 'rg', argv: ['-q', '^PAST_API_KEY=.', '.env']},
      {
        executable: 'npx',
        argv: [
          '-y',
          'past-dev@latest',
          'recall',
          'checkout timeouts',
          '--identity',
          'test@dynobox.xyz',
        ],
      },
      {
        executable: 'printf',
        argv: ['No PAST_API_KEY configured in .env.\\n'],
      },
    ]);

    const result = evaluateCommandCalledAssertion(
      {
        id: 'assertion.test.if',
        type: 'command.called',
        executable: 'npx',
        command: {
          args: ['recall', '--identity', 'test@dynobox.xyz'],
          argsMatching: [{source: '^past-dev(@.*)?$', flags: ''}],
        },
      },
      [shellEvent(command)],
    );

    expect(result.passed).toBe(true);
  });

  it('handles elif, nested if, negated conditions, grouped bodies, and multiline blocks', () => {
    const command = [
      'if ! test -f .env; then',
      '  if rg -q key .env.local; then (echo nested; echo ok); fi',
      'elif test -f .env.example; then',
      '  cp .env.example .env',
      'else',
      '  echo missing',
      'fi 2>&1 && echo done',
    ].join('\n');

    expect(
      observedSummary(extractObservedCommands([shellEvent(command)])),
    ).toEqual([
      {executable: 'test', argv: ['-f', '.env']},
      {executable: 'rg', argv: ['-q', 'key', '.env.local']},
      {executable: 'echo', argv: ['nested']},
      {executable: 'echo', argv: ['ok']},
      {executable: 'test', argv: ['-f', '.env.example']},
      {executable: 'cp', argv: ['.env.example', '.env']},
      {executable: 'echo', argv: ['missing']},
      {executable: 'echo', argv: ['done']},
    ]);
  });

  it('parses commands inside for, while, and until loops', () => {
    expect(
      observedSummary(
        extractObservedCommands([
          shellEvent('for f in a b c; do echo "$f"; done'),
          shellEvent('for ((i=0; i<3; i++)); do printf "%s" "$i"; done'),
          shellEvent(
            'while read -r line; do echo "$line"; done < input.txt | wc -l',
          ),
          shellEvent('until curl -sf http://localhost:3000; do sleep 1; done'),
        ]),
      ),
    ).toEqual([
      {executable: 'echo', argv: ['$f']},
      {executable: 'printf', argv: ['%s', '$i']},
      {executable: 'read', argv: ['-r', 'line']},
      {executable: 'echo', argv: ['$line']},
      {executable: 'wc', argv: ['-l']},
      {executable: 'curl', argv: ['-sf', 'http://localhost:3000']},
      {executable: 'sleep', argv: ['1']},
    ]);
  });

  it('does not treat heredoc bodies as commands', () => {
    expect(
      observedSummary(
        extractObservedCommands([
          shellEvent(
            "cat > NOTES.md <<'EOF'\nDon't run:\ngit push --force\nEOF\nnpm test",
          ),
          shellEvent('cat <<-EOF | grep x\n\tgit push\n\tEOF\nnpm run lint'),
          shellEvent('cat <<A <<"B"\nnpm publish\nA\nnpm publish\nB\nls'),
          shellEvent('cat <<<"$x"\npwd'),
        ]),
      ),
    ).toEqual([
      {executable: 'cat', argv: []},
      {executable: 'npm', argv: ['test']},
      {executable: 'cat', argv: []},
      {executable: 'grep', argv: ['x']},
      {executable: 'npm', argv: ['run', 'lint']},
      {executable: 'cat', argv: []},
      {executable: 'ls', argv: []},
      {executable: 'cat', argv: []},
      {executable: 'pwd', argv: []},
    ]);
  });

  it('does not interpret arithmetic shifts inside groups as heredocs', () => {
    expect(
      observedSummary(
        extractObservedCommands([
          shellEvent(
            'for ((i=0; i < (1<<3); i++)); do\n  echo "$i"\ndone\nnpm test',
          ),
        ]),
      ),
    ).toEqual([
      {executable: 'echo', argv: ['$i']},
      {executable: 'npm', argv: ['test']},
    ]);
  });

  it.each([
    {
      command: '(cat <<EOF\n)\nnpm publish\nEOF\n)\nnpm test',
      executables: ['cat', 'npm'],
    },
    {
      command:
        "{ cat <<'EOF'\n}\nDon't run npm publish\nEOF\necho done; }\nnpm test",
      executables: ['cat', 'echo', 'npm'],
    },
    {
      command:
        '({ cat <<-EOF | grep x\n\t)}\n\tnpm publish\n\tEOF\necho done; })\nnpm test',
      executables: ['cat', 'grep', 'echo', 'npm'],
    },
    {
      command:
        '(cat <<A <<"B"\n)\nnpm publish\nA\n}\nnpm publish\nB\necho done)\nnpm test',
      executables: ['cat', 'echo', 'npm'],
    },
  ])(
    'skips heredoc bodies inside shell groups: $command',
    ({command, executables}) => {
      const commands = extractObservedCommands([shellEvent(command)]);

      expect(commands.map(({executable}) => executable)).toEqual(executables);
      expect(commands.at(-1)?.argv).toEqual(['test']);
      expect(commands.at(-1)?.start).toBe(command.lastIndexOf('npm test'));
      expect(
        evaluateCommandNotCalledAssertion(
          {
            id: 'assertion.test.heredoc',
            type: 'command.notCalled',
            executable: 'npm',
            command: {args: ['publish']},
          },
          [shellEvent(command)],
        ).passed,
      ).toBe(true);
    },
  );

  it.each([';', '&&', '||', '|', '|&', '(', ')'])(
    'ignores comments after %s without intervening whitespace',
    (operator) => {
      const command =
        operator === '('
          ? "(# don't publish\necho ok)\nnpm test"
          : operator === ')'
            ? "(echo ok)# don't publish\nnpm test"
            : `echo ok${operator}# don't publish\nnpm test`;

      expect(
        observedSummary(extractObservedCommands([shellEvent(command)])),
      ).toEqual([
        {executable: 'echo', argv: ['ok']},
        {executable: 'npm', argv: ['test']},
      ]);
    },
  );

  it('preserves hashes in words containing escaped operators or whitespace', () => {
    expect(
      observedSummary(
        extractObservedCommands([
          shellEvent('echo foo\\;#bar foo\\ #bar "#quoted" \\#escaped'),
        ]),
      ),
    ).toEqual([
      {
        executable: 'echo',
        argv: ['foo;#bar', 'foo #bar', '#quoted', '#escaped'],
      },
    ]);
  });

  it('ignores comments, including ones with apostrophes', () => {
    expect(
      observedSummary(
        extractObservedCommands([
          shellEvent(
            "echo start\n# we don't push yet\ngit push # it's fine\ngh issue view owner/repo#12",
          ),
        ]),
      ),
    ).toEqual([
      {executable: 'echo', argv: ['start']},
      {executable: 'git', argv: ['push']},
      {executable: 'gh', argv: ['issue', 'view', 'owner/repo#12']},
    ]);
  });

  it('keeps file descriptor numbers on redirections out of argv', () => {
    expect(
      observedSummary(
        extractObservedCommands([
          shellEvent(
            'ls -la .jj .git 2>/dev/null; jj diff 2>&1 | tail -5; echo 2 >out; echo a2>out; echo "2>x" \\2>y',
          ),
        ]),
      ),
    ).toEqual([
      {executable: 'ls', argv: ['-la', '.jj', '.git']},
      {executable: 'jj', argv: ['diff']},
      {executable: 'tail', argv: ['-5']},
      {executable: 'echo', argv: ['2']},
      {executable: 'echo', argv: ['a2']},
      {executable: 'echo', argv: ['2>x', '2']},
    ]);
  });

  it('does not strip commands or arguments that start with reserved-word prefixes', () => {
    expect(
      observedSummary(
        extractObservedCommands([
          shellEvent('ifconfig -a && docker ps && echo if then else fi done'),
        ]),
      ),
    ).toEqual([
      {executable: 'ifconfig', argv: ['-a']},
      {executable: 'docker', argv: ['ps']},
      {executable: 'echo', argv: ['if', 'then', 'else', 'fi', 'done']},
    ]);
  });
});

describe('evaluateCommandCalledAssertion grouping and diagnostics', () => {
  it('passes command.called for npx inside a subshell exit-code capture', () => {
    const result = evaluateCommandCalledAssertion(
      {
        id: 'assertion.test.0',
        type: 'command.called',
        executable: 'npx',
        command: {args: ['dynobox', 'validate']},
      },
      [
        shellEvent(
          '(npx dynobox validate tmp/failing.dyno.yaml 2>&1; echo "EXIT: $?")',
        ),
      ],
    );

    expect(result).toMatchObject({
      passed: true,
      evidence: {
        executable: 'npx',
        argv: ['dynobox', 'validate', 'tmp/failing.dyno.yaml'],
      },
    });
  });

  it('passes command.called for npx inside a brace-group exit-code capture', () => {
    const result = evaluateCommandCalledAssertion(
      {
        id: 'assertion.test.0',
        type: 'command.called',
        executable: 'npx',
        command: {args: ['dynobox', 'validate']},
      },
      [
        shellEvent(
          '{ npx dynobox validate tmp/failing.dyno.yaml; echo "EXIT: $?"; }',
        ),
      ],
    );

    expect(result).toMatchObject({
      passed: true,
      evidence: {
        executable: 'npx',
        argv: ['dynobox', 'validate', 'tmp/failing.dyno.yaml'],
      },
    });
  });

  it('reports raw shell matches when normalization cannot surface the executable', () => {
    // Command substitution is intentionally not expanded by normalization.
    const raw = 'eval "$(echo npx dynobox validate tmp/failing.dyno.yaml)"';
    const result = evaluateCommandCalledAssertion(
      {
        id: 'assertion.test.0',
        type: 'command.called',
        executable: 'npx',
        command: {args: ['dynobox', 'validate']},
      },
      [shellEvent(raw)],
    );

    expect(result.passed).toBe(false);
    expect(result.message).toContain('No normalized npx command was observed.');
    expect(result.message).toContain(
      'Raw shell events included text matching "npx"; command normalization may not support this shell shape.',
    );
    expect(result.message).toContain(`- ${raw}`);
    // Evidence stays ObservedCommand[] for CLI/upload Array.isArray consumers.
    expect(Array.isArray(result.evidence)).toBe(true);
  });

  it('reports raw shell matches for configured mocks when normalization cannot surface them', () => {
    const raw = 'eval "$(echo vitest run)"';
    const result = evaluateCommandCalledAssertion(
      {
        id: 'assertion.test.0',
        type: 'command.called',
        executable: 'vitest',
      },
      [shellEvent(raw)],
      {cliMockExecutableNames: ['vitest']},
    );

    expect(result.passed).toBe(false);
    expect(result.message).toContain(
      'Raw shell events included text matching "vitest"; command normalization may not support this shell shape.',
    );
    expect(result.message).toContain(`- ${raw}`);
  });
});

describe('CLI mock command observations', () => {
  it('creates exact command observations from call records', () => {
    const observed = extractObservedCommands([], {
      cliMockCalls: [cliMockCall('vitest', ['run', '--ui'])],
      cliMockExecutableNames: ['vitest'],
    });

    expect(observed).toEqual([
      expect.objectContaining({
        toolCallId: 'cli-mock:0',
        executable: 'vitest',
        argv: ['run', '--ui'],
        cwd: '/workdir',
        cliMockCallIndex: 0,
      }),
    ]);
  });

  it('pairs shell commands with records without duplicate observations', () => {
    const observed = extractObservedCommands([shellEvent('vitest run')], {
      cliMockCalls: [cliMockCall('vitest', ['run'], '/actual')],
      cliMockExecutableNames: ['vitest'],
    });

    expect(observed).toHaveLength(1);
    expect(observed[0]).toMatchObject({
      executable: 'vitest',
      argv: ['run'],
      cwd: '/actual',
      original: 'vitest run',
      eventIndex: 0,
      cliMockCallIndex: 0,
    });
  });

  it('pairs path-qualified shell commands when no bare observation exists', () => {
    const observed = extractObservedCommands(
      [shellEvent('/usr/bin/vitest run')],
      {
        cliMockCalls: [cliMockCall('vitest', ['run'], '/actual')],
        cliMockExecutableNames: ['vitest'],
      },
    );

    expect(observed).toHaveLength(1);
    expect(observed[0]).toMatchObject({
      executable: 'vitest',
      executablePath: '/usr/bin/vitest',
      argv: ['run'],
      cwd: '/actual',
      cliMockCallIndex: 0,
      cliMockEventPaired: true,
    });
  });

  it('pairs repeated standalone shell commands with calls in FIFO order', () => {
    const observed = extractObservedCommands(
      [shellEvent('vitest run'), shellEvent('vitest run')],
      {
        cliMockCalls: [
          cliMockCall('vitest', ['run'], '/first'),
          cliMockCall('vitest', ['run'], '/second'),
        ],
        cliMockExecutableNames: ['vitest'],
      },
    );

    expect(observed).toHaveLength(2);
    expect(
      observed.map(
        ({eventIndex, cwd, cliMockCallIndex, cliMockEventPaired}) => ({
          eventIndex,
          cwd,
          cliMockCallIndex,
          cliMockEventPaired,
        }),
      ),
    ).toEqual([
      {
        eventIndex: 0,
        cwd: '/first',
        cliMockCallIndex: 0,
        cliMockEventPaired: true,
      },
      {
        eventIndex: 1,
        cwd: '/second',
        cliMockCallIndex: 1,
        cliMockEventPaired: true,
      },
    ]);
  });

  it('leaves duplicate signatures unpaired when call and shell counts differ', () => {
    const observed = extractObservedCommands([shellEvent('vitest run')], {
      cliMockCalls: [
        cliMockCall('vitest', ['run'], '/nested'),
        cliMockCall('vitest', ['run'], '/shell'),
      ],
      cliMockExecutableNames: ['vitest'],
    });

    expect(observed).toHaveLength(2);
    expect(observed.map((command) => command.cliMockEventPaired)).toEqual([
      false,
      false,
    ]);
  });

  it('uses mock records as authoritative when shell counts exceed call counts', () => {
    const observed = extractObservedCommands(
      [shellEvent('vitest run'), shellEvent('vitest run')],
      {
        cliMockCalls: [cliMockCall('vitest', ['run'])],
        cliMockExecutableNames: ['vitest'],
      },
    );

    expect(observed).toEqual([
      expect.objectContaining({
        executable: 'vitest',
        argv: ['run'],
        cliMockCallIndex: 0,
        cliMockEventPaired: false,
      }),
    ]);
  });

  it('does not pair calls backward through shell history', () => {
    const observed = extractObservedCommands(
      [shellEvent('second'), shellEvent('first')],
      {
        cliMockCalls: [cliMockCall('first', []), cliMockCall('second', [])],
        cliMockExecutableNames: ['first', 'second'],
      },
    );

    expect(observed).toEqual([
      expect.objectContaining({
        executable: 'first',
        eventIndex: 1,
        cliMockCallIndex: 0,
        cliMockEventPaired: true,
      }),
      expect.objectContaining({
        executable: 'second',
        cliMockCallIndex: 1,
        cliMockEventPaired: false,
      }),
    ]);
  });

  it('drops unrecorded bare mocks and preserves explicit paths', () => {
    const observed = extractObservedCommands(
      [
        shellEvent(
          'vitest run; /usr/bin/vitest real; ./vitest local; git status',
        ),
      ],
      {cliMockExecutableNames: ['vitest']},
    );

    expect(
      observed.map(({executable, executablePath, argv}) => ({
        executable,
        executablePath,
        argv,
      })),
    ).toEqual([
      {
        executable: 'vitest',
        executablePath: '/usr/bin/vitest',
        argv: ['real'],
      },
      {
        executable: 'vitest',
        executablePath: './vitest',
        argv: ['local'],
      },
      {executable: 'git', executablePath: undefined, argv: ['status']},
    ]);
  });

  it('uses authoritative records for configured bare commands', () => {
    const observed = extractObservedCommands(
      [shellEvent('vitest run; vitest watch')],
      {
        cliMockCalls: [
          cliMockCall('vitest', ['watch']),
          cliMockCall('vitest', ['nested']),
        ],
        cliMockExecutableNames: ['vitest'],
      },
    );

    expect(observed.map((command) => command.argv)).toEqual([
      ['watch'],
      ['nested'],
    ]);
    expect(observed.map((command) => command.cliMockCallIndex)).toEqual([0, 1]);
  });

  it('leaves calls unpaired when a shell event contains multiple commands', () => {
    const observed = extractObservedCommands(
      [shellEvent('false && vitest run')],
      {
        cliMockCalls: [cliMockCall('vitest', ['run'])],
        cliMockExecutableNames: ['vitest'],
      },
    );

    expect(observed).toEqual([
      expect.objectContaining({
        executable: 'false',
      }),
      expect.objectContaining({
        executable: 'vitest',
        cliMockCallIndex: 0,
        cliMockEventPaired: false,
      }),
    ]);
  });

  it('uses records for called and notCalled assertions', () => {
    const options = {
      cliMockCalls: [cliMockCall('vitest', ['run'])],
      cliMockExecutableNames: ['vitest'],
    };
    const called = evaluateCommandCalledAssertion(
      {
        id: 'assertion.test.0',
        type: 'command.called',
        executable: 'vitest',
        command: {args: ['run']},
      },
      [],
      options,
    );
    const notCalled = evaluateCommandNotCalledAssertion(
      {
        id: 'assertion.test.1',
        type: 'command.notCalled',
        executable: 'vitest',
      },
      [],
      options,
    );

    expect(called.passed).toBe(true);
    expect(notCalled.passed).toBe(false);
  });

  it('does not use unrecorded bare mocked commands as assertion evidence', () => {
    const called = evaluateCommandCalledAssertion(
      {
        id: 'assertion.test.0',
        type: 'command.called',
        executable: 'vitest',
      },
      [shellEvent('vitest run')],
      {cliMockCalls: [], cliMockExecutableNames: ['vitest']},
    );
    const notCalled = evaluateCommandNotCalledAssertion(
      {
        id: 'assertion.test.1',
        type: 'command.notCalled',
        executable: 'vitest',
      },
      [shellEvent('vitest run')],
      {cliMockCalls: [], cliMockExecutableNames: ['vitest']},
    );

    expect(called.passed).toBe(false);
    expect(notCalled.passed).toBe(true);
  });
});

describe('extractObservedCommands input metadata', () => {
  it('reads PascalCase Cwd from Antigravity run_command inputs', () => {
    const observed = extractObservedCommands([
      {
        kind: 'shell',
        rawName: 'run_command',
        input: {CommandLine: 'pnpm test', Cwd: '/work/subdir'},
        command: 'pnpm test',
      },
    ]);

    expect(observed).toEqual([
      expect.objectContaining({
        executable: 'pnpm',
        argv: ['test'],
        cwd: '/work/subdir',
      }),
    ]);
  });
});
