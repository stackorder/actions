import { type ChildProcess, spawn, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';

interface CompositeStep {
  id?: string;
  run?: string;
  uses?: string;
  env?: Record<string, string>;
  with?: Record<string, string>;
}

interface ActionMetadata {
  name?: string;
  description?: string;
  author?: string;
  branding?: {
    icon?: string;
    color?: string;
  };
  inputs?: Record<string, unknown>;
  outputs?: Record<string, unknown>;
  runs?: {
    using?: string;
    main?: string;
    steps?: CompositeStep[];
  };
}

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');

function readAction(relativePath: string): ActionMetadata {
  return parse(readFileSync(resolve(repoRoot, relativePath), 'utf8')) as ActionMetadata;
}

describe('root action.yml', () => {
  const rootAction = readAction('action.yml');
  const setupAction = readAction('setup/action.yml');

  it('has valid GitHub Marketplace metadata', () => {
    expect(rootAction.name).toBe('Set up Stackorder');
    expect(rootAction.description).toBeTruthy();
    expect(rootAction.description?.length).toBeLessThanOrEqual(125);
    expect(rootAction.author).toBe('Stackorder');
    expect(rootAction.branding).toEqual(setupAction.branding);
    expect(rootAction.branding).toEqual({ icon: 'layers', color: 'orange' });
  });

  it('matches setup/action.yml inputs, outputs and runtime', () => {
    expect(rootAction.inputs).toEqual(setupAction.inputs);
    expect(rootAction.outputs).toEqual(setupAction.outputs);
    expect(rootAction.runs?.using).toBe(setupAction.runs?.using);
  });

  it('resolves to the same built entrypoint as setup/action.yml', () => {
    const rootMain = resolve(repoRoot, rootAction.runs?.main ?? '');
    const setupMain = resolve(repoRoot, 'setup', setupAction.runs?.main ?? '');

    expect(rootMain).toBe(setupMain);
    expect(existsSync(rootMain)).toBe(true);
  });
});

describe('plan/action.yml', () => {
  const plan = readAction('plan/action.yml');

  it('uploads the plan file and the plan files archive in one artifact', () => {
    const upload = plan.runs?.steps?.find((step) => step.uses?.startsWith('actions/upload-artifact@'));
    expect(upload?.with?.name).toBe('${{ steps.plan.outputs.artifact }}');
    expect((upload?.with?.path ?? '').trim().split('\n')).toEqual([
      '${{ steps.plan.outputs.plan-file }}',
      '${{ steps.plan.outputs.plan-files }}',
    ]);
    expect(upload?.with?.['if-no-files-found']).toBe('error');
  });

  it('fails before the upload when the plan file is missing', () => {
    const steps = plan.runs?.steps ?? [];
    const uploadIndex = steps.findIndex((step) => step.uses?.startsWith('actions/upload-artifact@'));
    const check = steps[uploadIndex - 1];
    expect(check?.env?.PLAN_FILE).toBe('${{ steps.plan.outputs.plan-file }}');
    expect(check?.run).toContain('[ ! -f "$PLAN_FILE" ]');
    expect(check?.run).toContain('exit 1');
  });

  it('passes the plan files archive on as an output', () => {
    expect(plan.outputs?.['plan-files']).toMatchObject({ value: '${{ steps.plan.outputs.plan-files }}' });
  });
});

describe.each(['plan', 'drift', 'resolve'])('%s/action.yml', (action) => {
  it('passes github-token to the CLI as STACKORDER_GITHUB_TOKEN, never as GITHUB_TOKEN', () => {
    const step = readAction(`${action}/action.yml`).runs?.steps?.find((candidate) => candidate.id === action);
    expect(step?.env?.STACKORDER_GITHUB_TOKEN).toBe('${{ inputs.github-token }}');
    expect(step?.env).not.toHaveProperty('GITHUB_TOKEN');
  });
});

const posixSignals = process.platform !== 'win32';

const signalStub = `#!/usr/bin/env bash
stop() { echo "$1" >> "$SIGNAL_LOG"; sleep 0.5; echo done >> "$SIGNAL_LOG"; exit "$2"; }
trap 'stop INT 130' INT
trap 'stop TERM 143' TERM
: > "$READY_FILE"
for _ in $(seq 1 30); do sleep 0.1; done
echo none >> "$SIGNAL_LOG"
exit 0
`;

interface StepFixture {
  dir: string;
  script: string;
  env: NodeJS.ProcessEnv;
  signalLog: string;
  readyFile: string;
  output: string;
}

function stepFixture(action: string, stub: string): StepFixture {
  const step = readAction(`${action}/action.yml`).runs?.steps?.find((candidate) => candidate.id === action);
  if (step?.run === undefined) {
    throw new Error(`${action}/action.yml has no run step with id ${action}`);
  }
  const dir = mkdtempSync(join(tmpdir(), `stackorder-${action}-`));
  const bin = join(dir, 'bin');
  mkdirSync(bin);
  writeFileSync(join(bin, 'stackorder'), stub);
  chmodSync(join(bin, 'stackorder'), 0o755);
  const script = join(dir, 'step.sh');
  writeFileSync(script, step.run);
  const output = join(dir, 'output');
  writeFileSync(output, '');
  const signalLog = join(dir, 'signals');
  const readyFile = join(dir, 'ready');
  return {
    dir,
    script,
    signalLog,
    readyFile,
    output,
    env: {
      PATH: `${bin}${delimiter}${process.env.PATH ?? ''}`,
      GITHUB_OUTPUT: output,
      STACK: 'stacks/app',
      RUN_ID: '00000000-0000-4000-8000-000000000001',
      SERVER_URL: 'https://stackorder.invalid',
      PLAN_FILE: join(dir, 'plan.tfplan'),
      SIGNAL_LOG: signalLog,
      READY_FILE: readyFile,
    },
  };
}

async function waitFor(condition: () => boolean, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) {
      throw new Error(`condition not met within ${String(timeoutMs)}ms`);
    }
    await new Promise((done) => setTimeout(done, 20));
  }
}

function startStep(fixture: StepFixture): ChildProcess {
  return spawn('bash', ['--noprofile', '--norc', '-eo', 'pipefail', fixture.script], {
    env: fixture.env,
    stdio: 'ignore',
    detached: true,
  });
}

function stopStep(child: ChildProcess | undefined): void {
  if (child?.pid === undefined) {
    return;
  }
  try {
    process.kill(-child.pid, 'SIGKILL');
  } catch {
    return;
  }
}

describe.skipIf(!posixSignals)('cancelling a composite action step', () => {
  for (const [action, signal, wantStatus] of [
    ['plan', 'INT', 130],
    ['apply', 'INT', 130],
    ['drift', 'TERM', 143],
  ] as const) {
    it(`${action} passes the runner's SIGINT on to the CLI and waits for it to finish`, async () => {
      const fixture = stepFixture(action, signalStub);
      let child: ChildProcess | undefined;
      try {
        const step = startStep(fixture);
        child = step;
        const exited = new Promise<number | null>((done) => step.on('exit', (code) => done(code)));
        await waitFor(() => existsSync(fixture.readyFile), 5000);
        step.kill('SIGINT');
        const code = await exited;
        expect(readFileSync(fixture.signalLog, 'utf8')).toBe(`${signal}\ndone\n`);
        expect(code).toBe(wantStatus);
        if (action === 'drift') {
          expect(readFileSync(fixture.output, 'utf8')).toBe(`exit-code=${String(wantStatus)}\n`);
        }
      } finally {
        stopStep(child);
        rmSync(fixture.dir, { recursive: true, force: true });
      }
    }, 10000);
  }
});

const oneSignalStub = `#!/usr/bin/env bash
trap 'echo TERM >> "$SIGNAL_LOG"; caught=1' TERM
: > "$READY_FILE"
for _ in $(seq 1 50); do [ -z "\${caught:-}" ] || break; sleep 0.1; done
if [ -z "\${caught:-}" ]; then echo none >> "$SIGNAL_LOG"; exit 0; fi
sleep 1
echo done >> "$SIGNAL_LOG"
exit 143
`;

const twoSignalStub = `#!/usr/bin/env bash
trap 'echo TERM >> "$SIGNAL_LOG"; caught=$((\${caught:-0} + 1))' TERM
: > "$READY_FILE"
for _ in $(seq 1 50); do [ "\${caught:-0}" -lt 2 ] || break; sleep 0.1; done
echo done >> "$SIGNAL_LOG"
exit 143
`;

describe.skipIf(!posixSignals)('cancelling the drift step through the runner escalation', () => {
  it('forwards the SIGTERM that follows the SIGINT and still waits for the CLI', async () => {
    const fixture = stepFixture('drift', twoSignalStub);
    let child: ChildProcess | undefined;
    try {
      const step = startStep(fixture);
      child = step;
      const exited = new Promise<number | null>((done) => step.on('exit', (code) => done(code)));
      await waitFor(() => existsSync(fixture.readyFile), 5000);
      step.kill('SIGINT');
      await waitFor(() => existsSync(fixture.signalLog) && readFileSync(fixture.signalLog, 'utf8') !== '', 5000);
      step.kill('SIGTERM');
      const code = await exited;
      expect(readFileSync(fixture.signalLog, 'utf8')).toBe('TERM\nTERM\ndone\n');
      expect(code).toBe(143);
      expect(readFileSync(fixture.output, 'utf8')).toBe('exit-code=143\n');
    } finally {
      stopStep(child);
      rmSync(fixture.dir, { recursive: true, force: true });
    }
  }, 10000);
});

describe.skipIf(!posixSignals)('cancelling the drift step as it starts the CLI', () => {
  it('forwards a signal that arrives before the CLI pid is known', async () => {
    const fixture = stepFixture('drift', oneSignalStub);
    const script = readFileSync(fixture.script, 'utf8');
    const launch = '&\npid=$!\n';
    if (!script.includes(launch)) {
      throw new Error('drift step no longer assigns pid right after starting the CLI');
    }
    writeFileSync(
      fixture.script,
      script.replace(launch, () => '&\nuntil [ -e "$READY_FILE" ]; do sleep 0.05; done\nkill -TERM $$\npid=$!\n'),
    );
    let child: ChildProcess | undefined;
    try {
      const step = startStep(fixture);
      child = step;
      const code = await new Promise<number | null>((done) => step.on('exit', (status) => done(status)));
      expect(readFileSync(fixture.signalLog, 'utf8')).toBe('TERM\ndone\n');
      expect(code).toBe(143);
      expect(readFileSync(fixture.output, 'utf8')).toBe('exit-code=143\n');
    } finally {
      stopStep(child);
      rmSync(fixture.dir, { recursive: true, force: true });
    }
  }, 10000);
});

describe('drift exit codes', () => {
  const stub = `#!/usr/bin/env bash
exit "$STUB_EXIT"
`;
  for (const [stubExit, wantStatus] of [[0, 0], [1, 1], [2, 0], [3, 3]] as const) {
    it(`maps stackorder exit code ${String(stubExit)} to step status ${String(wantStatus)}`, () => {
      const fixture = stepFixture('drift', stub);
      try {
        const result = spawnSync('bash', ['--noprofile', '--norc', '-eo', 'pipefail', fixture.script], {
          env: { ...fixture.env, STUB_EXIT: String(stubExit) },
          encoding: 'utf8',
        });
        expect(result.status).toBe(wantStatus);
        expect(readFileSync(fixture.output, 'utf8')).toBe(`exit-code=${String(stubExit)}\n`);
      } finally {
        rmSync(fixture.dir, { recursive: true, force: true });
      }
    });
  }
});
