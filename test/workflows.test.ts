import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { parse, parseAllDocuments } from 'yaml';

interface Step {
  id?: string;
  name?: string;
  if?: string;
  uses?: string;
  shell?: string;
  'working-directory'?: string;
  'continue-on-error'?: boolean;
  with?: Record<string, string>;
  env?: Record<string, string>;
  run?: string;
}

interface Workflow {
  on: {
    workflow_call: {
      inputs: Record<string, unknown>;
      secrets?: Record<string, { required?: boolean }>;
      outputs?: Record<string, { value: string }>;
    };
  };
  jobs: Record<string, { steps: Step[] }>;
}

interface Context {
  github: { sha: string; event: Record<string, unknown>; run_attempt?: number; server_url?: string; repository_owner?: string; token?: string };
  inputs?: Record<string, unknown>;
  matrix?: Record<string, unknown>;
  secrets?: Record<string, unknown>;
  job?: Record<string, unknown>;
  strategy?: Record<string, unknown>;
  steps?: Record<string, unknown>;
  needs?: Record<string, unknown>;
}

interface StepResult {
  outputs: Record<string, string>;
  stdout: string;
}

interface StepRun {
  status: number | null;
  outputs: Record<string, string>;
  env: string;
  stdout: string;
  stderr: string;
}

const MERGE_SHA = '1111111111111111111111111111111111111111';
const HEAD_SHA = '2222222222222222222222222222222222222222';
const PUSH_SHA = '3333333333333333333333333333333333333333';

const DEFAULT_ROLE = 'arn:aws:iam::123456789012:role/default';
const PLAN_ROLE = 'arn:aws:iam::123456789012:role/plan';
const PREFIX_ROLE = 'arn:aws:iam::123456789012:role/prefix';
const INSTANCE_ROLE = 'arn:aws:iam::123456789012:role/instance';
const EXACT_ROLE = 'arn:aws:iam::123456789012:role/exact';

function readWorkflow(name: string): Workflow {
  return parse(readFileSync(new URL(`../.github/workflows/${name}`, import.meta.url), 'utf8')) as Workflow;
}

function lookup(context: Context, path: string): unknown {
  return path
    .split('.')
    .reduce<unknown>(
      (value, key) => (value !== null && typeof value === 'object' ? (value as Record<string, unknown>)[key] : undefined),
      context,
    );
}

function evaluate(template: string | undefined, context: Context): string {
  if (template === undefined) {
    return '';
  }
  const expression = /^\$\{\{\s*(.+?)\s*\}\}$/.exec(template)?.[1];
  if (expression === undefined) {
    return template;
  }
  const notEmpty = /^([\w-]+(?:\.[\w-]+)*) != ''$/.exec(expression)?.[1];
  if (notEmpty !== undefined) {
    const value = lookup(context, notEmpty);
    return String(value !== undefined && value !== null && value !== '');
  }
  const empty = /^([\w-]+(?:\.[\w-]+)*) == ''$/.exec(expression)?.[1];
  if (empty !== undefined) {
    const value = lookup(context, empty);
    return String(value === undefined || value === null || value === '');
  }
  for (const operand of expression.split('||').map((part) => part.trim())) {
    const literal = /^'([^']*)'$/.exec(operand)?.[1];
    if (literal !== undefined) {
      return literal;
    }
    if (!/^[\w-]+(\.[\w-]+)*$/.test(operand)) {
      throw new Error(`unsupported expression: ${template}`);
    }
    const value = lookup(context, operand);
    if (typeof value === 'number') {
      return String(value);
    }
    if (typeof value === 'string' && value !== '') {
      return value;
    }
  }
  return '';
}

function findUses(workflow: Workflow, job: string, action: string): Step {
  const step = workflow.jobs[job]?.steps.find((candidate) => candidate.uses?.startsWith(`${action}@`));
  if (step === undefined) {
    throw new Error(`job ${job} has no ${action} step`);
  }
  return step;
}

function checkedOutCommit(workflow: Workflow, job: string, context: Context): string {
  return evaluate(findUses(workflow, job, 'actions/checkout').with?.ref, context) || context.github.sha;
}

function findStep(workflow: Workflow, job: string, name: string): Step {
  const step = workflow.jobs[job]?.steps.find((candidate) => candidate.name === name);
  if (step?.run === undefined) {
    throw new Error(`job ${job} has no run step named ${name}`);
  }
  return step;
}

function execStep(
  workflow: Workflow,
  job: string,
  name: string,
  context: Context,
  extraEnv: Record<string, string> = {},
  cwd?: string,
): StepRun {
  const step = findStep(workflow, job, name);
  const dir = mkdtempSync(join(tmpdir(), 'stackorder-step-'));
  try {
    const output = join(dir, 'output');
    const githubEnv = join(dir, 'env');
    writeFileSync(output, '');
    writeFileSync(githubEnv, '');
    const env = Object.fromEntries(
      Object.entries(step.env ?? {}).map(([key, value]) => [key, evaluate(value, context)]),
    );
    const result = spawnSync('bash', ['--noprofile', '--norc', '-eo', 'pipefail', '-c', step.run ?? ''], {
      env: { PATH: process.env.PATH, GITHUB_OUTPUT: output, GITHUB_ENV: githubEnv, ...extraEnv, ...env },
      encoding: 'utf8',
      cwd,
    });
    const lines = readFileSync(output, 'utf8').split('\n').filter((line) => line !== '');
    const outputs = Object.fromEntries(
      lines.map((line) => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)]),
    );
    return { status: result.status, outputs, env: readFileSync(githubEnv, 'utf8'), stdout: result.stdout, stderr: result.stderr };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function runStep(workflow: Workflow, job: string, name: string, context: Context): StepResult {
  const result = execStep(workflow, job, name, context);
  if (result.status !== 0) {
    throw new Error(`step ${name} exited ${String(result.status)}: ${result.stdout}${result.stderr}`);
  }
  return { outputs: result.outputs, stdout: result.stdout };
}

function applyContext(roleMap: Record<string, string>, key: string, instance = ''): Context {
  const [stack = key] = key.split(':');
  return {
    github: { sha: PUSH_SHA, event: {} },
    inputs: {
      mode: 'apply',
      'aws-role-arn-map': JSON.stringify(roleMap),
      'aws-role-arn': DEFAULT_ROLE,
      'aws-plan-role-arn': PLAN_ROLE,
    },
    matrix: { key, stack, instance, workspace: '' },
  };
}

function withInputs(context: Context, inputs: Record<string, unknown>): Context {
  return { ...context, inputs: { ...context.inputs, ...inputs } };
}

describe('plan.yml', () => {
  const workflow = readWorkflow('plan.yml');

  it('scans the pull request head in the resolve job, the commit plan jobs check out', () => {
    const context: Context = {
      github: {
        sha: MERGE_SHA,
        event: { pull_request: { head: { sha: HEAD_SHA, repo: { fork: false } } } },
      },
    };

    const scanned = checkedOutCommit(workflow, 'resolve', context);
    const planned = checkedOutCommit(workflow, 'plan', { ...context, matrix: { sha: HEAD_SHA } });

    expect(scanned).toBe(HEAD_SHA);
    expect(planned).toBe(scanned);
  });

  it("scans the event's commit in the resolve job outside pull requests", () => {
    const context: Context = { github: { sha: PUSH_SHA, event: {} } };

    expect(checkedOutCommit(workflow, 'resolve', context)).toBe(PUSH_SHA);
  });
});

describe('run.yml per-stack concurrency', () => {
  it('queues every job of a stack in order and cancels none of them', () => {
    const run = readWorkflow('run.yml');
    const runJob = run.jobs.run as { concurrency?: Record<string, unknown> };
    expect(runJob.concurrency).toEqual({
      group: 'stackorder-stack-${{ matrix.key }}',
      'cancel-in-progress': false,
      queue: 'max',
    });
  });

  it('keeps pull request plans out of the per-stack group', () => {
    const plan = readWorkflow('plan.yml');
    const planJob = plan.jobs.plan as { concurrency?: unknown };
    expect(planJob.concurrency).toBeUndefined();
  });
});

describe('resolve the stackorder version once per run', () => {
  const run = readWorkflow('run.yml');
  const plan = readWorkflow('plan.yml');
  const jobOutput = (workflow: Workflow, job: string, name: string): string | undefined =>
    (workflow.jobs as Record<string, { outputs?: Record<string, string> }>)[job]?.outputs?.[name];

  it('run.yml resolves once in a version job and every stack installs that version', () => {
    const resolve = findUses(run, 'version', 'stackorder/actions/setup');
    expect(resolve.with?.['resolve-only']).toBe('true');
    expect(resolve.with?.version).toBe('${{ inputs.stackorder-version }}');
    expect(jobOutput(run, 'version', 'stackorder-version')).toBe('${{ steps.setup.outputs.version }}');

    const runJob = run.jobs.run as { needs?: string | string[] };
    expect([runJob.needs].flat()).toContain('version');
    expect(findUses(run, 'run', 'stackorder/actions/setup').with?.version).toBe(
      '${{ needs.version.outputs.stackorder-version }}',
    );
  });

  it('plan.yml resolves once in the resolve job and every stack installs that version', () => {
    expect(jobOutput(plan, 'resolve', 'stackorder-version')).toBe('${{ steps.setup.outputs.version }}');
    expect(findUses(plan, 'plan', 'stackorder/actions/setup').with?.version).toBe(
      '${{ needs.resolve.outputs.stackorder-version }}',
    );
  });
});

describe('Select AWS role', () => {
  const run = readWorkflow('run.yml');
  const plan = readWorkflow('plan.yml');
  const selectedRole = (context: Context): string => runStep(run, 'run', 'Select AWS role', context).outputs.arn ?? '';

  it('runs the same script in run.yml and plan.yml', () => {
    expect(findStep(plan, 'plan', 'Select AWS role').run).toBe(findStep(run, 'run', 'Select AWS role').run);
  });

  it('matches a prefix on whole path segments', () => {
    expect(selectedRole(applyContext({ 'stacks/prod/': PREFIX_ROLE }, 'stacks/prod/vpc'))).toBe(PREFIX_ROLE);
    expect(selectedRole(applyContext({ 'stacks/prod': PREFIX_ROLE }, 'stacks/prod/vpc'))).toBe(PREFIX_ROLE);
    expect(selectedRole(applyContext({ 'stacks/pro': PREFIX_ROLE }, 'stacks/prod/vpc'))).toBe(DEFAULT_ROLE);
  });

  it('prefers the longest matching prefix', () => {
    const roleMap = { 'stacks/': DEFAULT_ROLE.replace('default', 'stacks'), 'stacks/prod/': PREFIX_ROLE };

    expect(selectedRole(applyContext(roleMap, 'stacks/prod/vpc'))).toBe(PREFIX_ROLE);
  });

  it('prefers an exact key, then :instance, then the longest prefix', () => {
    const roleMap = { 'infra/': PREFIX_ROLE, ':production': INSTANCE_ROLE, 'infra/kyc:production': EXACT_ROLE };

    expect(selectedRole(applyContext(roleMap, 'infra/kyc:production', 'production'))).toBe(EXACT_ROLE);
    expect(selectedRole(applyContext(roleMap, 'infra/dns:production', 'production'))).toBe(INSTANCE_ROLE);
    expect(selectedRole(applyContext(roleMap, 'infra/kyc:staging', 'staging'))).toBe(PREFIX_ROLE);
  });

  it('matches :instance in every directory', () => {
    const roleMap = { ':staging': INSTANCE_ROLE };

    expect(selectedRole(applyContext(roleMap, 'infra/kyc:staging', 'staging'))).toBe(INSTANCE_ROLE);
    expect(selectedRole(applyContext(roleMap, 'infra/dns:staging', 'staging'))).toBe(INSTANCE_ROLE);
    expect(selectedRole(applyContext(roleMap, 'infra/kyc:production', 'production'))).toBe(DEFAULT_ROLE);
  });

  it('reads the workspace as the instance of an entry without one', () => {
    const context = applyContext({ ':blue': INSTANCE_ROLE }, 'stacks/sandbox/blue:blue');

    expect(selectedRole({ ...context, matrix: { ...context.matrix, workspace: 'blue' } })).toBe(INSTANCE_ROLE);
  });

  it('falls back to aws-role-arn, then to no role, when no key matches', () => {
    const context = applyContext({ 'stacks/prod/': PREFIX_ROLE }, 'stacks/staging/vpc');
    const none = runStep(run, 'run', 'Select AWS role', withInputs(context, { 'aws-role-arn': '' }));

    expect(selectedRole(context)).toBe(DEFAULT_ROLE);
    expect(none.outputs.arn).toBe('');
    expect(none.stdout).toContain('::notice::No AWS role for stacks/staging/vpc');
  });

  it.each(['plan', 'drift'])('ignores the map for %s dispatches and assumes the plan role', (mode) => {
    const context = withInputs(applyContext({ 'infra/kyc:production': EXACT_ROLE }, 'infra/kyc:production', 'production'), { mode });

    expect(selectedRole(context)).toBe(PLAN_ROLE);
    expect(selectedRole(withInputs(context, { 'aws-plan-role-arn': '' }))).toBe(DEFAULT_ROLE);
  });

  it('uses the map for pull request plans', () => {
    const context = applyContext({ ':production': INSTANCE_ROLE }, 'infra/kyc:production', 'production');

    expect(runStep(plan, 'plan', 'Select AWS role', context).outputs.arn).toBe(INSTANCE_ROLE);
  });
});

describe('Select AWS role session name', () => {
  const run = readWorkflow('run.yml');
  const plan = readWorkflow('plan.yml');
  const sessionName = (workflow: Workflow, job: string, mode: string, name: string): string =>
    runStep(workflow, job, 'Select AWS role session name', {
      github: { sha: PUSH_SHA, event: {} },
      inputs: { mode, 'aws-role-session-name': name },
    }).outputs.name ?? '';

  it('runs the same script in run.yml and plan.yml', () => {
    expect(findStep(plan, 'plan', 'Select AWS role session name').run).toBe(
      findStep(run, 'run', 'Select AWS role session name').run,
    );
  });

  it('passes a plain name through for every mode', () => {
    for (const mode of ['plan', 'apply', 'drift']) {
      expect(sessionName(run, 'run', mode, 'stackorder-kyc')).toBe('stackorder-kyc');
    }
    expect(sessionName(plan, 'plan', '', 'stackorder-kyc')).toBe('stackorder-kyc');
  });

  it('picks the name for the mode from a JSON object, drift falling back to plan', () => {
    const names = JSON.stringify({ plan: 'kyc-plan', apply: 'kyc-apply' });

    expect(sessionName(run, 'run', 'plan', names)).toBe('kyc-plan');
    expect(sessionName(run, 'run', 'apply', names)).toBe('kyc-apply');
    expect(sessionName(run, 'run', 'drift', names)).toBe('kyc-plan');
    expect(sessionName(run, 'run', 'drift', JSON.stringify({ plan: 'kyc-plan', drift: 'kyc-drift' }))).toBe('kyc-drift');
    expect(sessionName(plan, 'plan', 'apply', names)).toBe('kyc-plan');
    expect(sessionName(run, 'run', 'apply', JSON.stringify({ plan: 'kyc-plan' }))).toBe('');
  });

  it('replaces characters outside [\\w+=,.@-] and cuts the name to 64 characters', () => {
    expect(sessionName(run, 'run', 'apply', 'stackorder infra/kyc:production')).toBe('stackorder-infra-kyc-production');
    expect(sessionName(run, 'run', 'apply', 'café')).toBe('caf--');
    expect(sessionName(run, 'run', 'apply', 'a+b=c,d.e@f_g-h')).toBe('a+b=c,d.e@f_g-h');
    expect(sessionName(run, 'run', 'apply', 'x'.repeat(100))).toBe('x'.repeat(64));
  });

  it('is empty when the input is empty, so configure-aws-credentials keeps its default', () => {
    expect(sessionName(run, 'run', 'apply', '')).toBe('');
  });

  it.each([
    { workflow: run, job: 'run', mode: 'apply', name: 'x' },
    { workflow: run, job: 'run', mode: 'apply', name: '/' },
    { workflow: run, job: 'run', mode: 'drift', name: JSON.stringify({ plan: 'x' }) },
    { workflow: plan, job: 'plan', mode: 'plan', name: 'x' },
  ])('fails on a one-character name for $job $mode from $name', ({ workflow, job, mode, name }) => {
    expect(() => sessionName(workflow, job, mode, name)).toThrow(/aws-role-session-name must be 2 to 64 characters/);
  });

  it('accepts a two-character name', () => {
    expect(sessionName(run, 'run', 'apply', 'xy')).toBe('xy');
  });
});

describe('Select AWS role session duration', () => {
  const run = readWorkflow('run.yml');
  const plan = readWorkflow('plan.yml');
  const context = (mode: string, seconds: string): Context => ({
    github: { sha: PUSH_SHA, event: {} },
    inputs: { mode, 'aws-role-duration-seconds': seconds },
  });
  const duration = (workflow: Workflow, job: string, mode: string, seconds: string): string =>
    runStep(workflow, job, 'Select AWS role session duration', context(mode, seconds)).outputs.seconds ?? '';

  it('runs the same script in run.yml and plan.yml', () => {
    expect(findStep(plan, 'plan', 'Select AWS role session duration').run).toBe(
      findStep(run, 'run', 'Select AWS role session duration').run,
    );
  });

  it('passes a plain duration through for every mode', () => {
    for (const mode of ['plan', 'apply', 'drift']) {
      expect(duration(run, 'run', mode, '10800')).toBe('10800');
    }
    expect(duration(plan, 'plan', '', '7200')).toBe('7200');
  });

  it('picks the duration for the mode from a JSON object, drift falling back to plan', () => {
    const durations = JSON.stringify({ plan: 1800, apply: 10800 });

    expect(duration(run, 'run', 'plan', durations)).toBe('1800');
    expect(duration(run, 'run', 'apply', durations)).toBe('10800');
    expect(duration(run, 'run', 'drift', durations)).toBe('1800');
    expect(duration(run, 'run', 'drift', JSON.stringify({ plan: 1800, drift: 5400 }))).toBe('5400');
    expect(duration(run, 'run', 'apply', JSON.stringify({ apply: '10800' }))).toBe('10800');
    expect(duration(plan, 'plan', 'apply', durations)).toBe('1800');
  });

  it('is empty when the input or the value for the mode is empty, so configure-aws-credentials keeps its one-hour default', () => {
    expect(duration(run, 'run', 'apply', '')).toBe('');
    expect(duration(run, 'run', 'plan', JSON.stringify({ apply: 10800 }))).toBe('');
    expect(duration(run, 'run', 'drift', JSON.stringify({ apply: 10800 }))).toBe('');
    expect(duration(run, 'run', 'apply', JSON.stringify({ apply: null }))).toBe('');
    expect(duration(run, 'run', 'drift', JSON.stringify({ plan: 1800, drift: null }))).toBe('1800');
    expect(duration(plan, 'plan', 'plan', JSON.stringify({ apply: 10800 }))).toBe('');
    expect(duration(run, 'run', 'apply', JSON.stringify({ apply: '' }))).toBe('');
    expect(duration(run, 'run', 'apply', '{}')).toBe('');
  });

  it('accepts the bounds AWS allows and drops leading zeros', () => {
    expect(duration(run, 'run', 'apply', '900')).toBe('900');
    expect(duration(run, 'run', 'apply', '43200')).toBe('43200');
    expect(duration(run, 'run', 'apply', '03600')).toBe('3600');
    expect(duration(run, 'run', 'apply', '000900')).toBe('900');
    expect(duration(run, 'run', 'apply', JSON.stringify({ apply: '0010800' }))).toBe('10800');
  });

  it.each([
    { workflow: run, job: 'run', mode: 'apply', seconds: '899' },
    { workflow: run, job: 'run', mode: 'apply', seconds: '43201' },
    { workflow: run, job: 'run', mode: 'apply', seconds: '0' },
    { workflow: run, job: 'run', mode: 'apply', seconds: '-3600' },
    { workflow: run, job: 'run', mode: 'apply', seconds: '3600.5' },
    { workflow: run, job: 'run', mode: 'apply', seconds: '3h' },
    { workflow: run, job: 'run', mode: 'apply', seconds: ' 3600' },
    { workflow: run, job: 'run', mode: 'apply', seconds: '1000000000000000000000' },
    { workflow: run, job: 'run', mode: 'apply', seconds: JSON.stringify({ apply: 100000 }) },
    { workflow: run, job: 'run', mode: 'apply', seconds: JSON.stringify({ apply: true }) },
    { workflow: run, job: 'run', mode: 'apply', seconds: JSON.stringify({ apply: false }) },
    { workflow: run, job: 'run', mode: 'apply', seconds: JSON.stringify({ apply: '3600\n' }) },
    { workflow: run, job: 'run', mode: 'apply', seconds: JSON.stringify({ apply: ' 3600' }) },
    { workflow: run, job: 'run', mode: 'apply', seconds: '0000000900000' },
    { workflow: run, job: 'run', mode: 'drift', seconds: JSON.stringify({ plan: 10800, drift: false }) },
    { workflow: run, job: 'run', mode: 'drift', seconds: JSON.stringify({ plan: false }) },
    { workflow: run, job: 'run', mode: 'drift', seconds: JSON.stringify({ plan: 60 }) },
    { workflow: plan, job: 'plan', mode: 'plan', seconds: JSON.stringify({ plan: false }) },
    { workflow: plan, job: 'plan', mode: 'plan', seconds: '86400' },
  ])('fails on $seconds for $job $mode, naming the input', ({ workflow, job, mode, seconds }) => {
    const result = execStep(workflow, job, 'Select AWS role session duration', context(mode, seconds));

    expect(result.status).not.toBe(0);
    expect(result.stdout).toContain('::error::aws-role-duration-seconds must be a whole number of seconds from 900 to 43200');
    expect(result.outputs).not.toHaveProperty('seconds');
  });

  it.each(['{"apply": 10800', '{} {"apply": 10800}', '{} {}'])('fails on %s, which is not one JSON object, naming the input', (seconds) => {
    const result = execStep(run, 'run', 'Select AWS role session duration', context('apply', seconds));

    expect(result.status).not.toBe(0);
    expect(result.stdout).toContain('::error::aws-role-duration-seconds is not a valid JSON object');
    expect(result.outputs).not.toHaveProperty('seconds');
  });
});

describe('AWS credentials and plugin cache steps', () => {
  const run = readWorkflow('run.yml');
  const plan = readWorkflow('plan.yml');

  it.each(['aws-actions/configure-aws-credentials', 'actions/cache'])('%s has the same inputs in run.yml and plan.yml', (action) => {
    const inRun = findUses(run, 'run', action);
    const inPlan = findUses(plan, 'plan', action);

    expect(inPlan.uses).toBe(inRun.uses);
    expect(inPlan.if).toBe(inRun.if);
    expect(inPlan.with).toEqual(inRun.with);
  });

  it.each([
    { workflow: run, job: 'run' },
    { workflow: plan, job: 'plan' },
  ])('$job keys the cache on the lock file under working-directory and passes the role session name and duration', ({ workflow, job }) => {
    expect(findUses(workflow, job, 'actions/cache').with?.key).toContain(
      "hashFiles(format('{0}/{1}/.terraform.lock.hcl', inputs.working-directory, matrix.stack))",
    );
    expect(findUses(workflow, job, 'aws-actions/configure-aws-credentials').with?.['role-session-name']).toBe(
      '${{ steps.session.outputs.name }}',
    );
    expect(findUses(workflow, job, 'aws-actions/configure-aws-credentials').with?.['role-duration-seconds']).toBe(
      '${{ steps.duration.outputs.seconds }}',
    );
  });

  it.each([
    { workflow: run, job: 'run' },
    { workflow: plan, job: 'plan' },
  ])('$job caches plugins only for a stack with a lock file', ({ workflow, job }) => {
    expect(findUses(workflow, job, 'actions/cache').if).toBe(
      "hashFiles(format('{0}/{1}/.terraform.lock.hcl', inputs.working-directory, matrix.stack)) != ''",
    );
  });

  it.each([
    { workflow: run, job: 'run' },
    { workflow: plan, job: 'plan' },
  ])('$job restores only the entry of the exact lock-file hash', ({ workflow, job }) => {
    expect(findUses(workflow, job, 'actions/cache').with).not.toHaveProperty('restore-keys');
  });
});

describe('Export env', () => {
  const run = readWorkflow('run.yml');
  const plan = readWorkflow('plan.yml');
  const exportEnv = (input: string, secret = ''): StepRun =>
    execStep(run, 'run', 'Export env', {
      github: { sha: PUSH_SHA, event: {} },
      inputs: { env: input },
      secrets: { env: secret },
    });

  it('runs the same script in run.yml and plan.yml', () => {
    expect(findStep(plan, 'plan', 'Export env').run).toBe(findStep(run, 'run', 'Export env').run);
    expect(findStep(plan, 'plan', 'Export env').env).toEqual(findStep(run, 'run', 'Export env').env);
  });

  it.each([
    { workflow: run, job: 'run' },
    { workflow: plan, job: 'plan' },
  ])('runs in $job after stackorder is installed and before AWS credentials', ({ workflow, job }) => {
    const steps = workflow.jobs[job]?.steps ?? [];
    const index = steps.findIndex((step) => step.name === 'Export env');
    const setup = steps.findIndex((step) => step.uses?.startsWith('stackorder/actions/setup@'));
    const credentials = steps.findIndex((step) => step.uses?.startsWith('aws-actions/configure-aws-credentials@'));

    expect(setup).toBeGreaterThanOrEqual(0);
    expect(index).toBeGreaterThan(setup);
    expect(index).toBeLessThan(credentials);
  });

  it('is not in the resolve job', () => {
    expect(plan.jobs.resolve?.steps.some((step) => step.name === 'Export env')).toBe(false);
  });

  it.each([
    { workflow: run, name: 'run.yml' },
    { workflow: plan, name: 'plan.yml' },
  ])('declares an optional env input and env secret in $name', ({ workflow }) => {
    expect(workflow.on.workflow_call.inputs.env).toMatchObject({ type: 'string', default: '' });
    expect(workflow.on.workflow_call.secrets?.env?.required).toBe(false);
  });

  it('exports nothing when both are empty', () => {
    const result = exportEnv('');

    expect(result.status).toBe(0);
    expect(result.env).toBe('');
    expect(result.stdout).toBe('');
  });

  it('exports KEY=VALUE lines, skipping blank lines, and keeps = and << in values', () => {
    const result = exportEnv('TF_VAR_region=eu-west-1\n\n  \nTF_LOG=\nQUERY=a=b<<c\r\n');

    expect(result.status).toBe(0);
    expect(result.env).toBe('TF_VAR_region=eu-west-1\nTF_LOG=\nQUERY=a=b<<c\n');
    expect(result.stdout).toBe('');
  });

  it('exports a multi-line value with its delimiter', () => {
    const pem = '-----BEGIN PRIVATE KEY-----\nMIIEvQ==\n-----END PRIVATE KEY-----';
    const result = exportEnv(`TLS_KEY<<EOF\n${pem}\nEOF\nNEXT=1`);

    expect(result.status).toBe(0);
    expect(result.env).toBe(`TLS_KEY<<EOF\n${pem}\nEOF\nNEXT=1\n`);
  });

  it('keeps empty and blank lines inside a multi-line value, and accepts an empty one', () => {
    const result = exportEnv('A<<X=Y\n\nline\n\nX=Y\nB<<EOF\nEOF');

    expect(result.status).toBe(0);
    expect(result.env).toBe('A<<X=Y\n\nline\n\nX=Y\nB<<EOF\nEOF\n');
  });

  it('exports the input before the secret, so the secret wins for the same name', () => {
    const result = exportEnv('TF_VAR_token=public', 'TF_VAR_token=private');

    expect(result.env).toBe('TF_VAR_token=public\nTF_VAR_token=private\n');
  });

  it('masks every value line of the secret, escaping %, and nothing of the input', () => {
    const result = exportEnv('VISIBLE=plain', 'CLOUDFLARE_API_TOKEN=abc%0Adef\nEMPTY=\nKEY<<EOF\nline one\n\nline two\nEOF');

    expect(result.status).toBe(0);
    expect(result.stdout).toBe('::add-mask::abc%250Adef\n::add-mask::line one\n::add-mask::line two\n');
    expect(result.env).toBe('VISIBLE=plain\nCLOUDFLARE_API_TOKEN=abc%0Adef\nEMPTY=\nKEY<<EOF\nline one\n\nline two\nEOF\n');
  });

  it('exports the GitHub provider\'s variables in any letter case', () => {
    const pem = '-----BEGIN RSA PRIVATE KEY-----\nMIIEow==\n-----END RSA PRIVATE KEY-----';
    const result = exportEnv(
      'GITHUB_OWNER=acme\nGITHUB_BASE_URL=https://github.acme.example/\nGITHUB_APP_ID=123456\ngithub_app_installation_id=7890',
      `GITHUB_TOKEN=ghp_token\nGITHUB_APP_PEM_FILE<<EOF\n${pem}\nEOF`,
    );

    expect(result.status).toBe(0);
    expect(result.env).toBe(
      'GITHUB_OWNER=acme\nGITHUB_BASE_URL=https://github.acme.example/\nGITHUB_APP_ID=123456\ngithub_app_installation_id=7890\n' +
        `GITHUB_TOKEN=ghp_token\nGITHUB_APP_PEM_FILE<<EOF\n${pem}\nEOF\n`,
    );
  });

  it.each([
    'GITHUB_OUTPUT',
    'GITHUB_API_URL',
    'GITHUB_TOKENS',
    'GITHUB_APP_PRIVATE_KEY',
    'github_path',
    'RUNNER_TEMP',
    'ACTIONS_ID_TOKEN_REQUEST_URL',
    'STACKORDER_RUN_ID',
    'STACKORDER_TOOL',
    'STACKORDER_GITHUB_TOKEN',
    'stackorder_plan_dir',
    'PATH',
    'Path',
    'HOME',
    'NODE_OPTIONS',
    'BASH_ENV',
    'BASHOPTS',
    'SHELLOPTS',
    'PS4',
    'LD_PRELOAD',
    'ld_library_path',
  ])('refuses %s, naming it, and exports nothing', (name) => {
    const result = exportEnv(`TF_VAR_ok=1\n${name}=x`);

    expect(result.status).toBe(1);
    expect(result.stdout).toContain(`::error::The env input sets ${name}, a reserved name`);
    expect(result.env).toBe('');
  });

  it('refuses a reserved name that starts a multi-line value in the secret, masking the value', () => {
    const result = exportEnv('', 'PATH<<EOF\n/tmp/evil\nEOF');

    expect(result.status).toBe(1);
    expect(result.stdout).toContain('::add-mask::/tmp/evil\n');
    expect(result.stdout).toContain('::error::The env secret sets PATH, a reserved name');
    expect(result.env).toBe('');
  });

  it('reports every reserved name, from both sources', () => {
    const result = exportEnv('HOME=/root', 'GITHUB_ENV=x');

    expect(result.status).toBe(1);
    expect(result.stdout).toContain('::error::The env input sets HOME');
    expect(result.stdout).toContain('::error::The env secret sets GITHUB_ENV');
  });

  it.each([
    { text: 'no separator here', error: 'Line 1 of the env secret is neither KEY=VALUE nor KEY<<DELIMITER' },
    { text: 'OK=1\n1BAD=x', error: 'Line 2 of the env secret does not start with a variable name' },
    { text: 'MY VAR=x', error: 'Line 1 of the env secret does not start with a variable name' },
    { text: '=x', error: 'Line 1 of the env secret does not start with a variable name' },
    { text: 'KEY<<', error: 'Line 1 of the env secret starts a multi-line value with no delimiter' },
    { text: 'OK=1\nKEY<<EOF\nsecret line', error: 'The multi-line value that starts on line 2 of the env secret has no closing delimiter line' },
  ])('fails on $text without echoing the line', ({ text, error }) => {
    const result = exportEnv('', text);

    expect(result.status).toBe(1);
    expect(result.stdout).toContain(`::error::${error}`);
    expect(result.stdout).not.toMatch(/::error::.*(no separator|secret line|1BAD|MY VAR)/);
    expect(result.env).toBe('');
  });

  it('masks a secret value split at a carriage return, and its trimmed form', () => {
    const result = exportEnv('', 'A=abc\rdef\nB= padded \nC<<EOF\n\tindented\nEOF');

    expect(result.status).toBe(0);
    expect(result.stdout).toBe(
      '::add-mask::abc\n::add-mask::def\n::add-mask:: padded \n::add-mask::padded\n::add-mask::\tindented\n::add-mask::indented\n',
    );
    expect(result.env).toBe('A=abc\rdef\nB= padded \nC<<EOF\n\tindented\nEOF\n');
  });

  it('masks nothing for a value or multi-line value line of only whitespace', () => {
    const result = exportEnv('', 'BLANK=   \nKEY<<EOF\n \t \nline\nEOF');

    expect(result.status).toBe(0);
    expect(result.stdout).toBe('::add-mask::line\n');
    expect(result.env).toBe('BLANK=   \nKEY<<EOF\n \t \nline\nEOF\n');
  });

  it('masks the lines of an unterminated multi-line secret value', () => {
    const result = exportEnv('', 'KEY<<EOF\nsecret line');

    expect(result.stdout).toContain('::add-mask::secret line\n');
  });
});

describe('git credentials for modules', () => {
  const run = readWorkflow('run.yml');
  const plan = readWorkflow('plan.yml');
  const APP_TOKEN = 'ghs_apptoken0123456789';
  const PAT = 'github_pat_11ABCDEFG0123456789_abcdef';

  const select = (inputs: Record<string, string>, secrets: Record<string, string>): StepRun =>
    execStep(run, 'run', 'Select git credentials', {
      github: { sha: PUSH_SHA, event: {} },
      inputs,
      secrets,
    });

  const configure = (
    token: string,
    extraEnv: Record<string, string> = {},
    serverUrl = 'https://github.com',
  ): StepRun =>
    execStep(
      run,
      'run',
      'Configure git credentials',
      {
        github: { sha: PUSH_SHA, event: {}, server_url: serverUrl, repository_owner: 'acme' },
        secrets: { 'git-token': token },
        steps: {},
      },
      extraEnv,
    );

  const parseEnv = (text: string): Record<string, string> =>
    Object.fromEntries(
      text
        .split('\n')
        .filter((line) => line !== '')
        .map((line) => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)]),
    );

  const rewrite = (url: string, env: Record<string, string>): string => {
    const home = mkdtempSync(join(tmpdir(), 'stackorder-git-'));
    try {
      const result = spawnSync('git', ['ls-remote', '--get-url', url], {
        env: { PATH: process.env.PATH, HOME: home, GIT_CONFIG_NOSYSTEM: '1', ...env },
        encoding: 'utf8',
      });
      if (result.status !== 0) {
        throw new Error(`git ls-remote exited ${String(result.status)}: ${result.stderr}`);
      }
      return result.stdout.trim();
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  };

  const checkoutHeader = (url: string, env: Record<string, string>): string => {
    const repo = mkdtempSync(join(tmpdir(), 'stackorder-checkout-'));
    try {
      const gitEnv = { PATH: process.env.PATH, HOME: repo, GIT_CONFIG_NOSYSTEM: '1' };
      spawnSync('git', ['init', '-q', repo], { env: gitEnv });
      spawnSync('git', ['config', '--local', 'http.https://github.com/.extraheader', 'AUTHORIZATION: basic Y2hlY2tvdXQ='], { cwd: repo, env: gitEnv });
      const result = spawnSync('git', ['config', '--get-urlmatch', 'http.extraheader', url], {
        cwd: repo,
        env: { ...gitEnv, ...env },
        encoding: 'utf8',
      });
      if (result.status !== 0) {
        throw new Error(`git config exited ${String(result.status)}: ${result.stderr}`);
      }
      return result.stdout.trim();
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  };

  const stepIndex = (workflow: Workflow, job: string, match: (step: Step) => boolean): number =>
    (workflow.jobs[job]?.steps ?? []).findIndex(match);

  it.each(['Select git credentials', 'Configure git credentials'])('runs the same %s script in run.yml and plan.yml', (name) => {
    expect(findStep(plan, 'plan', name).run).toBe(findStep(run, 'run', name).run);
    expect(findStep(plan, 'plan', name).env).toEqual(findStep(run, 'run', name).env);
    expect(findStep(plan, 'plan', name).if).toBe(findStep(run, 'run', name).if);
  });

  it('mints the same read-only App token in run.yml and plan.yml, for the caller\'s owner and the listed repositories', () => {
    const inRun = findUses(run, 'run', 'actions/create-github-app-token');
    const inPlan = findUses(plan, 'plan', 'actions/create-github-app-token');

    expect(inPlan).toEqual(inRun);
    expect(inRun.uses).toBe('actions/create-github-app-token@v3');
    expect(inRun.id).toBe('git-app');
    expect(inRun.if).toBe("steps.git.outputs.source == 'app'");
    expect(inRun.with).toEqual({
      'client-id': '${{ inputs.git-app-client-id }}',
      'private-key': '${{ secrets.git-app-private-key }}',
      owner: '${{ github.repository_owner }}',
      repositories: '${{ inputs.git-repositories }}',
      'permission-contents': 'read',
    });
    expect(findStep(run, 'run', 'Configure git credentials').if).toBe("steps.git.outputs.source != ''");
  });

  it.each([
    { workflow: run, job: 'run' },
    { workflow: plan, job: 'plan' },
  ])('runs in $job after Export env and before AWS credentials', ({ workflow, job }) => {
    const exportEnv = stepIndex(workflow, job, (step) => step.name === 'Export env');
    const selected = stepIndex(workflow, job, (step) => step.name === 'Select git credentials');
    const minted = stepIndex(workflow, job, (step) => step.uses?.startsWith('actions/create-github-app-token@') ?? false);
    const configured = stepIndex(workflow, job, (step) => step.name === 'Configure git credentials');
    const credentials = stepIndex(workflow, job, (step) => step.uses?.startsWith('aws-actions/configure-aws-credentials@') ?? false);

    expect(exportEnv).toBeGreaterThanOrEqual(0);
    expect(selected).toBeGreaterThan(exportEnv);
    expect(minted).toBeGreaterThan(selected);
    expect(configured).toBeGreaterThan(minted);
    expect(credentials).toBeGreaterThan(configured);
  });

  it('is not in the resolve job', () => {
    expect(plan.jobs.resolve?.steps.some((step) => step.name?.includes('git credentials'))).toBe(false);
  });

  it.each([
    { workflow: run, name: 'run.yml' },
    { workflow: plan, name: 'plan.yml' },
  ])('declares optional git inputs and secrets in $name', ({ workflow }) => {
    const { inputs, secrets } = workflow.on.workflow_call;
    expect(inputs['git-app-client-id']).toMatchObject({ type: 'string', default: '' });
    expect(inputs['git-repositories']).toMatchObject({ type: 'string', default: '' });
    expect(secrets?.['git-app-private-key']?.required).toBe(false);
    expect(secrets?.['git-token']?.required).toBe(false);
  });

  it.each([
    { inputs: {}, secrets: {}, source: '' },
    { inputs: { 'git-repositories': 'terraform-modules' }, secrets: {}, source: '' },
    { inputs: { 'git-app-client-id': 'Iv23liabcdef' }, secrets: { 'git-app-private-key': 'pem' }, source: 'app' },
    { inputs: {}, secrets: { 'git-token': PAT }, source: 'token' },
  ])('selects "$source" for inputs $inputs and secrets $secrets', ({ inputs, secrets, source }) => {
    const result = select(inputs, secrets);

    expect(result.status).toBe(0);
    expect(result.outputs.source).toBe(source);
    expect(result.stdout).toBe('');
  });

  it('prefers the App to git-token, with a notice', () => {
    const result = select({ 'git-app-client-id': 'Iv23liabcdef' }, { 'git-app-private-key': 'pem', 'git-token': PAT });

    expect(result.status).toBe(0);
    expect(result.outputs.source).toBe('app');
    expect(result.stdout).toContain("::notice::Both git-app-private-key and git-token are set; git uses the GitHub App's token");
  });

  it('fails when git-app-client-id has no private key, saying to pass it by name', () => {
    const result = select({ 'git-app-client-id': 'Iv23liabcdef' }, { 'git-token': PAT });

    expect(result.status).toBe(1);
    expect(result.stdout).toContain('::error::git-app-client-id is set but the git-app-private-key secret is empty; pass it by name');
    expect(result.outputs.source).toBeUndefined();
  });

  it('fails when the private key has no git-app-client-id', () => {
    const result = select({}, { 'git-app-private-key': 'pem' });

    expect(result.status).toBe(1);
    expect(result.stdout).toContain('::error::The git-app-private-key secret is set but git-app-client-id is empty');
  });

  it('uses the App token when there is one, else git-token', () => {
    const env = findStep(run, 'run', 'Configure git credentials').env ?? {};
    const github = { sha: PUSH_SHA, event: {} };

    expect(evaluate(env.TOKEN, { github, steps: { 'git-app': { outputs: { token: APP_TOKEN } } }, secrets: { 'git-token': PAT } })).toBe(APP_TOKEN);
    expect(evaluate(env.TOKEN, { github, steps: {}, secrets: { 'git-token': PAT } })).toBe(PAT);
  });

  it("rewrites the caller's owner on the host, over HTTPS and SSH, to an HTTPS URL with the token, and leaves other owners alone", () => {
    const result = configure(PAT);
    const env = parseEnv(result.env);

    expect(result.status).toBe(0);
    expect(result.stdout).toBe(`::add-mask::${PAT}\n`);
    expect(env.GIT_CONFIG_COUNT).toBe('4');
    const authenticated = `https://x-access-token:${PAT}@github.com/acme/terraform-modules.git`;
    expect(rewrite('https://github.com/acme/terraform-modules.git', env)).toBe(authenticated);
    expect(rewrite('ssh://git@github.com/acme/terraform-modules.git', env)).toBe(authenticated);
    expect(rewrite('git@github.com:acme/terraform-modules.git', env)).toBe(authenticated);
    expect(rewrite('https://github.com/acme-labs/modules.git', env)).toBe('https://github.com/acme-labs/modules.git');
    expect(rewrite('https://github.com/hashicorp/modules.git', env)).toBe('https://github.com/hashicorp/modules.git');
    expect(rewrite('https://gitlab.com/acme/modules.git', env)).toBe('https://gitlab.com/acme/modules.git');
  });

  it("keeps actions/checkout's GITHUB_TOKEN header, which git ls-remote reads inside the checkout, off the rewritten URLs only", () => {
    const env = parseEnv(configure(PAT).env);

    expect(checkoutHeader(rewrite('https://github.com/acme/terraform-modules.git', env), env)).toBe('');
    expect(checkoutHeader('https://github.com/hashicorp/modules.git', env)).toBe('AUTHORIZATION: basic Y2hlY2tvdXQ=');
    expect(checkoutHeader('https://github.com/acme/terraform-modules.git', {})).toBe('AUTHORIZATION: basic Y2hlY2tvdXQ=');
  });

  it('takes the host from github.server_url, for GitHub Enterprise Server', () => {
    const env = parseEnv(configure(PAT, {}, 'https://github.acme.example').env);

    expect(rewrite('git@github.acme.example:acme/modules.git', env)).toBe(
      `https://x-access-token:${PAT}@github.acme.example/acme/modules.git`,
    );
    expect(rewrite('https://github.com/acme/modules.git', env)).toBe('https://github.com/acme/modules.git');
  });

  it('appends to git configuration the env input or secret already set through GIT_CONFIG_COUNT', () => {
    const own = {
      GIT_CONFIG_COUNT: '1',
      GIT_CONFIG_KEY_0: 'url.https://mirror.acme.example/.insteadOf',
      GIT_CONFIG_VALUE_0: 'https://gitlab.com/',
    };
    const result = configure(PAT, own);
    const env = { ...own, ...parseEnv(result.env) };

    expect(result.status).toBe(0);
    expect(env.GIT_CONFIG_COUNT).toBe('5');
    expect(Object.keys(parseEnv(result.env))).not.toContain('GIT_CONFIG_KEY_0');
    expect(rewrite('https://gitlab.com/acme/modules.git', env)).toBe('https://mirror.acme.example/acme/modules.git');
    expect(rewrite('https://github.com/acme/modules.git', env)).toBe(`https://x-access-token:${PAT}@github.com/acme/modules.git`);
  });

  it('drops whitespace around the token, as a pasted secret often has', () => {
    const result = configure(`  ${PAT}\n`);

    expect(result.status).toBe(0);
    expect(result.stdout).toBe(`::add-mask::${PAT}\n`);
    expect(rewrite('https://github.com/acme/modules.git', parseEnv(result.env))).toBe(
      `https://x-access-token:${PAT}@github.com/acme/modules.git`,
    );
  });

  it.each([
    { name: 'a line break', token: `${PAT}\nNODE_OPTIONS=--require=/tmp/evil.js` },
    { name: 'URL syntax', token: 'abc@evil.example/x' },
    { name: 'only whitespace', token: ' \n' },
  ])('refuses a token with $name without echoing it, and exports nothing', ({ token }) => {
    const result = configure(token);

    expect(result.status).toBe(1);
    expect(result.stdout).toBe('::error::The git token is empty or holds characters other than letters, digits, _, ., ~ and -\n');
    expect(result.env).toBe('');
  });

  it('refuses a GIT_CONFIG_COUNT that is not a number', () => {
    const result = configure(PAT, { GIT_CONFIG_COUNT: '1; rm -rf /' });

    expect(result.status).toBe(1);
    expect(result.stdout).toContain('::error::GIT_CONFIG_COUNT from the env input or secret is not a number');
    expect(result.env).toBe('');
  });

  it.each(['git version 2.30.9', 'git version 1.9.5', 'not git'])('refuses a runner whose git says "%s", which ignores GIT_CONFIG_COUNT', (version) => {
    const bin = mkdtempSync(join(tmpdir(), 'stackorder-old-git-'));
    try {
      writeFileSync(join(bin, 'git'), `#!/bin/sh\necho '${version}'\n`, { mode: 0o755 });
      const result = configure(PAT, { PATH: `${bin}:${process.env.PATH ?? ''}` });

      expect(result.status).toBe(1);
      expect(result.stdout).toBe('::error::Git credentials for modules need git 2.31 or later on the runner, which reads GIT_CONFIG_COUNT\n');
      expect(result.env).toBe('');
    } finally {
      rmSync(bin, { recursive: true, force: true });
    }
  });

  it.each(['git version 2.31.0', 'git version 2.54.0 (Apple Git-157)', 'git version 3.0.0'])('accepts a runner whose git says "%s"', (version) => {
    const bin = mkdtempSync(join(tmpdir(), 'stackorder-new-git-'));
    try {
      writeFileSync(join(bin, 'git'), `#!/bin/sh\necho '${version}'\n`, { mode: 0o755 });
      const result = configure(PAT, { PATH: `${bin}:${process.env.PATH ?? ''}` });

      expect(result.status).toBe(0);
      expect(parseEnv(result.env).GIT_CONFIG_COUNT).toBe('4');
    } finally {
      rmSync(bin, { recursive: true, force: true });
    }
  });
});

describe('checkout of submodules and Git LFS objects', () => {
  const run = readWorkflow('run.yml');
  const plan = readWorkflow('plan.yml');
  const CHECKOUT_TOKEN = 'github_pat_11CHECKOUT0123456789_abcdef';
  const JOB_TOKEN = 'ghs_jobtoken0123456789';

  const checkouts = (workflow: Workflow): { job: string; step: Step }[] =>
    Object.entries(workflow.jobs).flatMap(([job, { steps }]) =>
      steps.filter((step) => step.uses?.startsWith('actions/checkout@')).map((step) => ({ job, step })),
    );

  const checkSubmodules = (workflow: Workflow, job: string, submodules: string): StepRun =>
    execStep(workflow, job, 'Check submodules', { github: { sha: PUSH_SHA, event: {} }, inputs: { submodules } });

  it.each([
    { workflow: run, name: 'run.yml' },
    { workflow: plan, name: 'plan.yml' },
  ])('declares the submodules and lfs inputs and an optional checkout-token secret in $name, defaulting to a plain checkout', ({ workflow }) => {
    expect(workflow.on.workflow_call.inputs.submodules).toMatchObject({ type: 'string', default: 'false' });
    expect(workflow.on.workflow_call.inputs.lfs).toMatchObject({ type: 'boolean', default: false });
    expect(workflow.on.workflow_call.secrets?.['checkout-token']?.required).toBe(false);
  });

  it('covers every checkout of both workflows, the resolve job\'s included', () => {
    expect(checkouts(plan).map(({ job }) => job)).toEqual(['resolve', 'plan']);
    expect(checkouts(run).map(({ job }) => job)).toEqual(['run']);
  });

  it.each([...checkouts(plan), ...checkouts(run)])('passes submodules, lfs and the checkout token to the checkout of $job', ({ step }) => {
    expect(step.with).toMatchObject({
      submodules: '${{ inputs.submodules }}',
      lfs: '${{ inputs.lfs }}',
      token: '${{ secrets.checkout-token || github.token }}',
      'persist-credentials': "${{ secrets.checkout-token == '' }}",
    });
  });

  it.each([...checkouts(plan), ...checkouts(run)])('keeps the job token, persisted, for $job when checkout-token is unset', ({ step }) => {
    const context: Context = { github: { sha: PUSH_SHA, event: {}, token: JOB_TOKEN }, secrets: {} };

    expect(evaluate(step.with?.token, context)).toBe(JOB_TOKEN);
    expect(evaluate(step.with?.['persist-credentials'], context)).toBe('true');
  });

  it.each([...checkouts(plan), ...checkouts(run)])('uses checkout-token for $job and leaves it out of the git configuration', ({ step }) => {
    const context: Context = { github: { sha: PUSH_SHA, event: {}, token: JOB_TOKEN }, secrets: { 'checkout-token': CHECKOUT_TOKEN } };

    expect(evaluate(step.with?.token, context)).toBe(CHECKOUT_TOKEN);
    expect(evaluate(step.with?.['persist-credentials'], context)).toBe('false');
  });

  it('runs the same Check submodules script in plan.yml and run.yml', () => {
    expect(findStep(plan, 'resolve', 'Check submodules').run).toBe(findStep(run, 'run', 'Check submodules').run);
    expect(findStep(plan, 'resolve', 'Check submodules').env).toEqual(findStep(run, 'run', 'Check submodules').env);
  });

  it.each([
    { workflow: plan, job: 'resolve' },
    { workflow: run, job: 'run' },
  ])('checks submodules in $job before the checkout', ({ workflow, job }) => {
    const steps = workflow.jobs[job]?.steps ?? [];
    const check = steps.findIndex((step) => step.name === 'Check submodules');
    const checkout = steps.findIndex((step) => step.uses?.startsWith('actions/checkout@'));

    expect(check).toBeGreaterThanOrEqual(0);
    expect(check).toBeLessThan(checkout);
    expect(steps[check]?.if).toBeUndefined();
  });

  it.each(['false', 'true', 'recursive', 'TRUE', 'Recursive', 'False'])('accepts submodules "%s"', (submodules) => {
    const result = checkSubmodules(run, 'run', submodules);

    expect(result.status).toBe(0);
    expect(result.stdout).toBe('');
  });

  it.each(['', 'yes', '1', 'true\nrecursive'])('fails on submodules %j, which actions/checkout would quietly treat as false', (submodules) => {
    const result = checkSubmodules(plan, 'resolve', submodules);

    expect(result.status).toBe(1);
    expect(result.stdout).toContain('::error::submodules must be false, true or recursive, got ');
  });

  it.each(['recursİve', 'RECURSİVE'])('fails on submodules %j under a Turkish runner locale, which actions/checkout would treat as false', (submodules) => {
    const result = execStep(run, 'run', 'Check submodules', { github: { sha: PUSH_SHA, event: {} }, inputs: { submodules } }, { LC_ALL: 'tr_TR.UTF-8', LANG: 'tr_TR.UTF-8' });

    expect(result.status).toBe(1);
    expect(result.stdout).toContain('::error::submodules must be false, true or recursive, got ');
  });

  it.each(['recursive ', 'recursive\n', ' true', 'false\n\n'])('fails on submodules %j, since only a bare keyword is accepted', (submodules) => {
    const result = checkSubmodules(run, 'run', submodules);

    expect(result.status).toBe(1);
    expect(result.stdout).toContain('::error::submodules must be false, true or recursive, got ');
  });

  describe('LFS files inside submodules', () => {
    const PACKAGE = 'real lambda package';
    const POINTER = `version https://git-lfs.github.com/spec/v1\noid sha256:${createHash('sha256').update(PACKAGE).digest('hex')}\nsize ${String(PACKAGE.length)}\n`;
    const CHECK = 'Check LFS files in submodules';
    const LAMBDA = 'modules/shared/lambda.zip';
    const LAYER = 'modules/shared/nested/layer.zip';
    let home = '';
    let top = '';

    const git = (cwd: string, ...args: string[]): void => {
      const result = spawnSync('git', args, {
        cwd,
        env: {
          PATH: process.env.PATH,
          HOME: home,
          GIT_CONFIG_NOSYSTEM: '1',
          GIT_AUTHOR_NAME: 'acme',
          GIT_AUTHOR_EMAIL: 'ci@acme.example',
          GIT_COMMITTER_NAME: 'acme',
          GIT_COMMITTER_EMAIL: 'ci@acme.example',
        },
        encoding: 'utf8',
      });
      if (result.status !== 0) {
        throw new Error(`git ${args.join(' ')} exited ${String(result.status)}: ${result.stderr}`);
      }
    };

    const lfsRepo = (dir: string, file: string): void => {
      mkdirSync(dir, { recursive: true });
      git(dir, 'init', '-q');
      writeFileSync(join(dir, '.gitattributes'), '*.zip filter=lfs diff=lfs merge=lfs -text\n');
      writeFileSync(join(dir, file), POINTER);
      git(dir, 'add', '.');
      git(dir, 'commit', '-q', '-m', 'add package');
    };

    beforeAll(() => {
      home = mkdtempSync(join(tmpdir(), 'stackorder-lfs-'));
      lfsRepo(join(home, 'nested'), 'layer.zip');
      lfsRepo(join(home, 'shared'), 'lambda.zip');
      git(join(home, 'shared'), '-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', '../nested', 'nested');
      git(join(home, 'shared'), 'commit', '-q', '-m', 'add nested');
      top = join(home, 'infra');
      mkdirSync(top);
      git(top, 'init', '-q');
      git(top, '-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', '../shared', 'modules/shared');
      git(top, '-c', 'protocol.file.allow=always', 'submodule', 'update', '-q', '--init', '--recursive');
    }, 60_000);

    afterAll(() => {
      rmSync(home, { recursive: true, force: true });
    });

    const check = (workflow: Workflow, job: string, submodules: string, files: { lambda: string; layer: string }): StepRun => {
      writeFileSync(join(top, LAMBDA), files.lambda);
      writeFileSync(join(top, LAYER), files.layer);
      return execStep(workflow, job, CHECK, { github: { sha: PUSH_SHA, event: {} }, inputs: { submodules, lfs: true } }, {}, top);
    };

    it('runs the same check in plan.yml and run.yml, only with lfs, right after the checkout', () => {
      expect(findStep(plan, 'plan', CHECK).run).toBe(findStep(run, 'run', CHECK).run);
      expect(findStep(plan, 'plan', CHECK).env).toEqual(findStep(run, 'run', CHECK).env);
      for (const [workflow, job] of [
        [plan, 'plan'],
        [run, 'run'],
      ] as const) {
        const steps = workflow.jobs[job]?.steps ?? [];
        const at = steps.findIndex((step) => step.name === CHECK);

        expect(steps[at]?.if).toBe('inputs.lfs');
        expect(steps[at - 1]?.uses).toMatch(/^actions\/checkout@/);
      }
    });

    it.each([
      { workflow: plan, job: 'plan' },
      { workflow: run, job: 'run' },
    ])('fails $job before Terraform runs when a file inside a submodule is still an LFS pointer', ({ workflow, job }) => {
      const result = check(workflow, job, 'recursive', { lambda: POINTER, layer: PACKAGE });

      expect(result.status).toBe(1);
      expect(result.stdout).toContain(`::error::${LAMBDA} inside a submodule is still a Git LFS pointer`);
      expect(result.stdout).not.toContain('layer.zip');
      expect(result.stdout).toContain('git lfs install --system');
    }, 30_000);

    it('fails on a pointer inside a nested submodule', () => {
      const result = check(run, 'run', 'RECURSIVE', { lambda: PACKAGE, layer: POINTER });

      expect(result.status).toBe(1);
      expect(result.stdout).toContain(`::error::${LAYER} inside a submodule is still a Git LFS pointer`);
    }, 30_000);

    it('passes when every LFS file inside the submodules holds its content', () => {
      const result = check(run, 'run', 'true', { lambda: PACKAGE, layer: PACKAGE });

      expect(result.status).toBe(0);
      expect(result.stdout).toBe('');
    }, 30_000);

    it('checks nothing when submodules is false', () => {
      const result = check(run, 'run', 'False', { lambda: POINTER, layer: POINTER });

      expect(result.status).toBe(0);
      expect(result.stdout).toBe('');
    }, 30_000);
  });
});

describe('run.yml results', () => {
  const run = readWorkflow('run.yml');
  const RUN_ID = '0f8e7d6c-5b4a-4392-8170-6f5e4d3c2b1a';
  const PLAN_SUMMARY = { adds: 1, changes: 0, destroys: 0, replaces: 0, added: ['aws_s3_bucket.logs'] };
  const APPLY_SUMMARY = { adds: 0, changes: 2, destroys: 0, replaces: 0, changed: ['aws_iam_role.a', 'aws_iam_role.b'] };
  const EMPTY_SUMMARY = { adds: 0, changes: 0, destroys: 0, replaces: 0 };
  const NAMESPACE = '0a1b2c3d4e5f6071';

  interface Job {
    name?: string;
    needs?: string | string[];
    if?: string;
    environment?: unknown;
    permissions?: unknown;
    'runs-on'?: string;
    outputs?: Record<string, string>;
    steps: Step[];
  }

  interface Entry {
    key: string;
    environment: string;
    mode: string;
    wave: string;
    outcome: string;
    drifted: boolean;
    has_changes: boolean;
    unconfirmed: boolean;
    summary: Record<string, unknown> | null;
  }

  interface JobRun {
    mode: string;
    key: string;
    environment?: string;
    index: number;
    status: string;
    wave?: string;
    attempt?: number;
    namespace?: string;
    died?: boolean;
    steps?: Record<string, { outputs: Record<string, string> }>;
  }

  const jobs = run.jobs as unknown as Record<string, Job>;

  function stepContext(job: JobRun): Context {
    return {
      github: { sha: PUSH_SHA, event: {}, run_attempt: job.attempt ?? 1 },
      inputs: { mode: job.mode, wave: job.wave ?? '1' },
      matrix: { key: job.key, environment: job.environment ?? 'production' },
      strategy: { 'job-index': job.index },
      job: { status: job.status },
      steps: job.steps ?? {},
      needs: { version: { outputs: { 'results-namespace': job.namespace ?? NAMESPACE } } },
    };
  }

  function saveSummary(job: JobRun, temp: string): void {
    const step = findStep(run, 'run', 'Save summary');
    const [command = '', ...args] = (step.shell ?? '').split(' ');
    const script = join(temp, 'script');
    writeFileSync(script, evaluate(step.run, stepContext(job)));
    const result = spawnSync(command, args.map((arg) => arg.replace('{0}', script)), { cwd: temp, encoding: 'utf8' });
    if (result.status !== 0) {
      throw new Error(`Save summary exited ${String(result.status)}: ${result.stderr}`);
    }
  }

  function recordJob(job: JobRun, downloads: string): StepRun {
    const temp = mkdtempSync(join(tmpdir(), 'stackorder-runner-'));
    try {
      saveSummary(job, temp);
      const result = execStep(run, 'run', 'Record result', stepContext(job), { RUNNER_TEMP: temp });
      if (result.status === 0) {
        const artifact = join(downloads, result.outputs.artifact ?? '');
        mkdirSync(artifact, { recursive: true });
        writeFileSync(join(artifact, 'result.json'), readFileSync(result.outputs.path ?? '', 'utf8'));
      }
      return result;
    } finally {
      rmSync(temp, { recursive: true, force: true });
    }
  }

  function markJob(job: JobRun, downloads: string): StepRun {
    const temp = mkdtempSync(join(tmpdir(), 'stackorder-runner-'));
    try {
      const result = execStep(run, 'run', 'Mark result unknown', stepContext(job), { RUNNER_TEMP: temp });
      if (result.status !== 0) {
        throw new Error(`Mark result unknown exited ${String(result.status)}: ${result.stdout}${result.stderr}`);
      }
      const artifact = join(downloads, result.outputs.artifact ?? '');
      mkdirSync(artifact, { recursive: true });
      writeFileSync(join(artifact, 'result.json'), readFileSync(result.outputs.path ?? '', 'utf8'));
      return result;
    } finally {
      rmSync(temp, { recursive: true, force: true });
    }
  }

  function collect(
    stacks: unknown,
    recorded: JobRun[],
    options: {
      mode?: string;
      runResult?: string;
      serverUrl?: string;
      attempt?: number;
      versionAttempt?: string;
      files?: Record<string, string>;
    } = {},
  ): StepRun & { results: Entry[] } {
    const temp = mkdtempSync(join(tmpdir(), 'stackorder-runner-'));
    try {
      const downloads = join(temp, 'stackorder-results');
      mkdirSync(downloads);
      for (const job of recorded) {
        const result = job.died ? markJob(job, downloads) : recordJob(job, downloads);
        if (result.status !== 0) {
          throw new Error(`Record result exited ${String(result.status)}: ${result.stdout}${result.stderr}`);
        }
      }
      for (const [path, content] of Object.entries(options.files ?? {})) {
        mkdirSync(join(downloads, path, '..'), { recursive: true });
        writeFileSync(join(downloads, path), content);
      }
      const context: Context = {
        github: { sha: PUSH_SHA, event: {}, run_attempt: options.attempt ?? 1 },
        inputs: {
          stacks: typeof stacks === 'string' ? stacks : JSON.stringify(stacks),
          mode: options.mode ?? 'apply',
          wave: '1',
          'run-id': RUN_ID,
          'server-url': options.serverUrl ?? 'https://stackorder.acme.example/',
        },
        needs: {
          version: { outputs: { attempt: options.versionAttempt ?? '1' } },
          run: { result: options.runResult ?? 'success' },
        },
      };
      const result = execStep(run, 'results', 'Collect results', context, { RUNNER_TEMP: temp });
      if (result.status !== 0) {
        throw new Error(`Collect results exited ${String(result.status)}: ${result.stdout}${result.stderr}`);
      }
      return { ...result, results: JSON.parse(result.outputs.results ?? 'null') as Entry[] };
    } finally {
      rmSync(temp, { recursive: true, force: true });
    }
  }

  const entry = (key: string, environment = 'production'): Record<string, unknown> => ({
    stack: key.split(':')[0],
    key,
    environment,
    wave: 1,
  });

  const applied = (key: string, index: number, summary: unknown = APPLY_SUMMARY, status = 'success'): JobRun => ({
    mode: 'apply',
    key,
    index,
    status,
    steps: { apply: { outputs: { summary: JSON.stringify(summary) } } },
  });

  it('declares every output of the results job as a workflow output', () => {
    const outputs = run.on.workflow_call.outputs ?? {};
    const names = ['results', 'failed', 'failed-stacks', 'drifted', 'drifted-stacks', 'run-url'];

    expect(Object.keys(outputs).sort()).toEqual([...names].sort());
    for (const name of names) {
      expect(outputs[name]?.value).toBe(`\${{ jobs.results.outputs.${name} }}`);
      expect(jobs.results?.outputs?.[name]).toBe(`\${{ steps.collect.outputs.${name} }}`);
    }
  });

  it('runs the results job after every run job, whatever their result, with no environment and no token permissions', () => {
    const results = jobs.results;

    expect(results?.name).toBe('results ()');
    expect([results?.needs].flat()).toEqual(['version', 'run']);
    expect(jobs.version?.outputs?.attempt).toBe('${{ github.run_attempt }}');
    expect(results?.if).toBe('always()');
    expect(results?.environment).toBeUndefined();
    expect(results?.permissions).toEqual({});
    expect(results?.['runs-on']).toBe(jobs.run?.['runs-on']);
    expect(findUses(run, 'results', 'actions/download-artifact')).toMatchObject({
      'continue-on-error': true,
      with: {
        pattern: 'stackorder-result-${{ needs.version.outputs.results-namespace }}-*',
        path: '${{ runner.temp }}/stackorder-results',
      },
    });
    expect(findUses(run, 'results', 'actions/download-artifact').with).not.toHaveProperty('merge-multiple');
  });

  it('records the result of every run job, even a failed or cancelled one, without failing the job', () => {
    const steps = jobs.run?.steps ?? [];
    const save = findStep(run, 'run', 'Save summary');
    const record = findStep(run, 'run', 'Record result');
    const upload = steps.at(-1);

    expect(steps.slice(-3)).toEqual([save, record, upload]);
    expect(upload?.uses).toBe('actions/upload-artifact@v4');
    for (const step of [save, record]) {
      expect(step.if).toBe('always()');
      expect(step['continue-on-error']).toBe(true);
    }
    expect(save['working-directory']).toBe('${{ runner.temp }}');
    expect(save.shell).toBe('cp {0} stackorder-summary.json');
    expect(record.env?.OUTCOME).toBe('${{ job.status }}');
    expect(upload?.if).toBe("always() && steps.result.outcome == 'success'");
    expect(upload?.['continue-on-error']).toBe(true);
    expect(upload?.with).toEqual({
      name: '${{ steps.result.outputs.artifact }}',
      path: '${{ steps.result.outputs.path }}',
      'if-no-files-found': 'error',
      'retention-days': 30,
      overwrite: true,
    });
  });

  it('marks the stack unknown under its result artifact before anything else in a re-run job', () => {
    const steps = jobs.run?.steps ?? [];
    const mark = findStep(run, 'run', 'Mark result unknown');
    const record = findStep(run, 'run', 'Record result');

    expect(steps.slice(0, 2)).toEqual([mark, expect.objectContaining({ uses: 'actions/upload-artifact@v4' })]);
    expect(mark.id).toBe('mark');
    expect(mark.if).toBe("github.run_attempt != '1'");
    expect(mark['continue-on-error']).toBe(true);
    expect(steps[1]).toMatchObject({
      if: "steps.mark.outcome == 'success'",
      'continue-on-error': true,
      with: {
        name: '${{ steps.mark.outputs.artifact }}',
        path: '${{ steps.mark.outputs.path }}',
        'if-no-files-found': 'error',
        'retention-days': 30,
        overwrite: true,
      },
    });
    for (const name of ['STACK_KEY', 'ENVIRONMENT', 'MODE', 'WAVE', 'JOB_INDEX', 'NAMESPACE', 'ATTEMPT']) {
      expect(mark.env?.[name]).toBe(record.env?.[name]);
    }
    const downloads = mkdtempSync(join(tmpdir(), 'stackorder-downloads-'));
    try {
      const job = { ...applied('stacks/prod/a:b', 3), wave: 'wave 2/3', attempt: 2 };
      const marked = markJob(job, downloads);

      expect(marked.outputs.artifact).toBe(recordJob(job, downloads).outputs.artifact);
      expect(marked.outputs.artifact).toBe(`stackorder-result-${NAMESPACE}-wave-2-3-3`);
    } finally {
      rmSync(downloads, { recursive: true, force: true });
    }
  });

  it.each(['plan', 'apply', 'drift'])('reads the outputs of the %s step by its id', (mode) => {
    const step = (jobs.run?.steps ?? []).find((candidate) => candidate.uses?.startsWith(`stackorder/actions/${mode}@`));

    expect(step?.id).toBe(mode);
    expect(step?.if).toBe(`inputs.mode == '${mode}'`);
  });

  it('names each result artifact after the call, the wave and the job index, so keys that slug alike never collide', () => {
    const downloads = mkdtempSync(join(tmpdir(), 'stackorder-downloads-'));
    try {
      const first = recordJob(applied('stacks/prod/a-b', 0), downloads);
      const second = recordJob({ ...applied('stacks/prod/a:b', 1), wave: 'wave 2/3' }, downloads);
      const otherCall = recordJob({ ...applied('stacks/prod/a-b', 0), namespace: 'f0e1d2c3b4a59687' }, downloads);

      expect(first.outputs.artifact).toBe(`stackorder-result-${NAMESPACE}-1-0`);
      expect(second.outputs.artifact).toBe(`stackorder-result-${NAMESPACE}-wave-2-3-1`);
      expect(recordJob({ ...applied('stacks/prod/a', 4), wave: '' }, downloads).outputs.artifact).toBe(
        `stackorder-result-${NAMESPACE}-0-4`,
      );
      expect(otherCall.outputs.artifact).toBe('stackorder-result-f0e1d2c3b4a59687-1-0');
    } finally {
      rmSync(downloads, { recursive: true, force: true });
    }
  });

  it('picks a new result namespace for every call of run.yml', () => {
    const context: Context = { github: { sha: PUSH_SHA, event: {} } };
    const first = runStep(run, 'version', 'Pick the result namespace', context).outputs.id;
    const second = runStep(run, 'version', 'Pick the result namespace', context).outputs.id;

    expect(jobs.version?.outputs?.['results-namespace']).toBe('${{ steps.namespace.outputs.id }}');
    expect(findStep(run, 'version', 'Pick the result namespace').id).toBe('namespace');
    expect(first).toMatch(/^[0-9a-f]{16}$/);
    expect(second).toMatch(/^[0-9a-f]{16}$/);
    expect(first).not.toBe(second);
  });

  it('reports each stack in the order of the stacks input with its outcome, changes and summary', () => {
    const { results, outputs } = collect(
      [entry('stacks/prod/vpc'), entry('stacks/prod/eks'), entry('stacks/prod/dns')],
      [applied('stacks/prod/eks', 1, EMPTY_SUMMARY), applied('stacks/prod/vpc', 0), applied('stacks/prod/dns', 2)],
    );

    expect(results).toEqual([
      {
        key: 'stacks/prod/vpc',
        environment: 'production',
        mode: 'apply',
        wave: '1',
        outcome: 'success',
        drifted: false,
        has_changes: true,
        unconfirmed: false,
        summary: APPLY_SUMMARY,
      },
      expect.objectContaining({ key: 'stacks/prod/eks', outcome: 'success', has_changes: false, summary: EMPTY_SUMMARY }),
      expect.objectContaining({ key: 'stacks/prod/dns', outcome: 'success', has_changes: true }),
    ]);
    expect(outputs).toEqual({
      results: JSON.stringify(results),
      failed: 'false',
      'failed-stacks': '[]',
      drifted: 'false',
      'drifted-stacks': '[]',
      'run-url': `https://stackorder.acme.example/runs/${RUN_ID}`,
    });
  });

  it('marks a stack whose job left no result unknown, and fails on it and on failed or cancelled stacks', () => {
    const { results, outputs } = collect(
      [entry('stacks/prod/vpc'), entry('stacks/prod/eks'), entry('stacks/prod/dns'), entry('stacks/prod/iam', 'prod-iam')],
      [applied('stacks/prod/vpc', 0), applied('stacks/prod/eks', 1, null, 'failure'), applied('stacks/prod/dns', 2, null, 'cancelled')],
      { runResult: 'failure' },
    );

    expect(results.map((result) => [result.key, result.outcome])).toEqual([
      ['stacks/prod/vpc', 'success'],
      ['stacks/prod/eks', 'failure'],
      ['stacks/prod/dns', 'cancelled'],
      ['stacks/prod/iam', 'unknown'],
    ]);
    expect(results[3]).toEqual({
      key: 'stacks/prod/iam',
      environment: 'prod-iam',
      mode: 'apply',
      wave: '1',
      outcome: 'unknown',
      drifted: false,
      has_changes: false,
      unconfirmed: false,
      summary: null,
    });
    expect(outputs.failed).toBe('true');
    expect(JSON.parse(outputs['failed-stacks'] ?? '')).toEqual(['stacks/prod/eks', 'stacks/prod/dns', 'stacks/prod/iam']);
  });

  it('marks every stack unknown when no result was downloaded, as when the version job failed', () => {
    const { results, outputs } = collect([entry('stacks/prod/vpc'), entry('stacks/prod/eks')], [], { runResult: 'skipped' });

    expect(results.map((result) => result.outcome)).toEqual(['unknown', 'unknown']);
    expect(outputs.failed).toBe('true');
    expect(JSON.parse(outputs['failed-stacks'] ?? '')).toEqual(['stacks/prod/vpc', 'stacks/prod/eks']);
  });

  it('reports drift, which never fails a job, as drifted without failing', () => {
    const drift = (key: string, index: number, drifted: boolean): JobRun => ({
      mode: 'drift',
      key,
      index,
      status: 'success',
      environment: 'default',
      steps: { drift: { outputs: { drifted: String(drifted), summary: JSON.stringify(drifted ? PLAN_SUMMARY : EMPTY_SUMMARY) } } },
    });
    const { results, outputs } = collect(
      [entry('stacks/prod/vpc', 'default'), entry('stacks/prod/eks', 'default')],
      [drift('stacks/prod/vpc', 0, false), drift('stacks/prod/eks', 1, true)],
      { mode: 'drift' },
    );

    expect(results[1]).toEqual({
      key: 'stacks/prod/eks',
      environment: 'default',
      mode: 'drift',
      wave: '1',
      outcome: 'success',
      drifted: true,
      has_changes: true,
      unconfirmed: false,
      summary: PLAN_SUMMARY,
    });
    expect(results[0]).toMatchObject({ drifted: false, has_changes: false });
    expect(outputs.failed).toBe('false');
    expect(outputs.drifted).toBe('true');
    expect(outputs['drifted-stacks']).toBe('["stacks/prod/eks"]');
  });

  it('takes has_changes and unconfirmed of a plan from the plan step', () => {
    const plan: JobRun = {
      mode: 'plan',
      key: 'stacks/prod/vpc',
      index: 0,
      status: 'success',
      steps: { plan: { outputs: { 'has-changes': 'true', unconfirmed: 'true', summary: JSON.stringify(PLAN_SUMMARY) } } },
    };
    const { results } = collect([entry('stacks/prod/vpc')], [plan], { mode: 'plan' });

    expect(results[0]).toMatchObject({ mode: 'plan', has_changes: true, unconfirmed: true, drifted: false, summary: PLAN_SUMMARY });
  });

  it('records a null summary when the step wrote none or not a JSON object', () => {
    const { results } = collect(
      [entry('stacks/prod/vpc'), entry('stacks/prod/eks'), entry('stacks/prod/dns')],
      [
        { mode: 'apply', key: 'stacks/prod/vpc', index: 0, status: 'failure' },
        applied('stacks/prod/eks', 1, ['aws_s3_bucket.logs']),
        { ...applied('stacks/prod/dns', 2), steps: { apply: { outputs: { summary: '{"adds": 1' } } } },
      ],
    );

    expect(results.map((result) => [result.summary, result.has_changes])).toEqual([
      [null, false],
      [null, false],
      [null, false],
    ]);
  });

  it('passes a summary larger than an environment variable can hold through a file', () => {
    const added = Array.from({ length: 4000 }, (_, i) => `module.buckets.aws_s3_bucket.this["acme-logs-${String(i)}"]`);
    const big = { ...PLAN_SUMMARY, adds: added.length, added };
    expect(JSON.stringify(big).length).toBeGreaterThan(131072);

    const { results } = collect([entry('stacks/prod/vpc')], [applied('stacks/prod/vpc', 0, big)]);

    expect(results[0]?.summary).toEqual(big);
  });

  it('leaves the addresses out of every summary when the results would not fit in a job output', () => {
    const added = Array.from({ length: 9000 }, (_, i) => `module.buckets.aws_s3_bucket.this["acme-logs-${String(i)}"]`);
    const big = { ...PLAN_SUMMARY, adds: added.length, added, changed: ['aws_iam_role.a'] };
    const { results, outputs, stdout } = collect(
      [entry('stacks/prod/vpc'), entry('stacks/prod/eks'), entry('stacks/prod/dns')],
      [applied('stacks/prod/vpc', 0, big), applied('stacks/prod/eks', 1, big), applied('stacks/prod/dns', 2, APPLY_SUMMARY)],
    );

    expect(stdout).toContain('::warning::The results exceed what a job output holds');
    expect(results[0]?.summary).toEqual({ adds: 9000, changes: 0, destroys: 0, replaces: 0 });
    expect(results[2]?.summary).toEqual({ adds: 0, changes: 2, destroys: 0, replaces: 0 });
    expect(results[2]?.has_changes).toBe(true);
    expect((outputs.results ?? '').length).toBeLessThan(1000);
  });

  it('counts the results in UTF-16, as GitHub does, so ASCII results over half a megabyte lose their addresses', () => {
    const added = (count: number) =>
      Array.from({ length: count }, (_, i) => `module.buckets.aws_s3_bucket.this["acme-logs-${String(i)}"]`);
    const keys = ['stacks/prod/vpc', 'stacks/prod/eks'];
    const run = (count: number) => {
      const big = { ...PLAN_SUMMARY, adds: count, added: added(count) };
      return collect(
        keys.map((key) => entry(key)),
        keys.map((key, index) => applied(key, index, big)),
      );
    };

    const over = run(5500);
    expect(over.stdout).toContain('::warning::The results exceed what a job output holds');
    expect(over.results[0]?.summary).toEqual({ adds: 5500, changes: 0, destroys: 0, replaces: 0 });

    const under = run(4000);
    expect((under.outputs.results ?? '').length).toBeGreaterThan(400000);
    expect(under.stdout).not.toContain('::warning::');
    expect(under.results[0]?.summary).toMatchObject({ added: added(4000) });
  });

  it('reports a stack unknown when a re-run failed and only an earlier attempt left it a success', () => {
    const { results, outputs } = collect(
      [entry('stacks/prod/vpc'), entry('stacks/prod/eks')],
      [{ ...applied('stacks/prod/vpc', 0), attempt: 1 }, { ...applied('stacks/prod/eks', 1), attempt: 2 }],
      { attempt: 2, runResult: 'failure' },
    );

    expect(results.map((result) => [result.key, result.outcome])).toEqual([
      ['stacks/prod/vpc', 'unknown'],
      ['stacks/prod/eks', 'success'],
    ]);
    expect(results[1]).not.toHaveProperty('attempt');
    expect(outputs.failed).toBe('true');
    expect(JSON.parse(outputs['failed-stacks'] ?? '')).toEqual(['stacks/prod/vpc']);
  });

  it('keeps the results of earlier attempts for the jobs a re-run of the failed jobs did not retry', () => {
    const failedRerun = collect(
      [entry('stacks/prod/vpc'), entry('stacks/prod/eks')],
      [{ ...applied('stacks/prod/vpc', 0), attempt: 1 }, { ...applied('stacks/prod/eks', 1, null, 'failure'), attempt: 2 }],
      { attempt: 2, runResult: 'failure' },
    );
    const greenRerun = collect(
      [entry('stacks/prod/vpc'), entry('stacks/prod/eks')],
      [{ ...applied('stacks/prod/vpc', 0), attempt: 1 }, { ...applied('stacks/prod/eks', 1), attempt: 2 }],
      { attempt: 2 },
    );

    expect(failedRerun.results.map((result) => [result.key, result.outcome])).toEqual([
      ['stacks/prod/vpc', 'success'],
      ['stacks/prod/eks', 'failure'],
    ]);
    expect(failedRerun.results[0]).toMatchObject({ summary: APPLY_SUMMARY, has_changes: true });
    expect(JSON.parse(failedRerun.outputs['failed-stacks'] ?? '')).toEqual(['stacks/prod/eks']);
    expect(greenRerun.results.map((result) => result.outcome)).toEqual(['success', 'success']);
    expect(greenRerun.outputs.failed).toBe('false');
  });

  it('reports a stack unknown when its re-run job left no result, even when another stack kept an earlier failure', () => {
    const stacks = [entry('stacks/prod/vpc'), entry('stacks/prod/eks'), entry('stacks/prod/dns')];
    const earlier = [
      { ...applied('stacks/prod/vpc', 0), attempt: 1 },
      { ...applied('stacks/prod/eks', 1, null, 'failure'), attempt: 1 },
      { ...applied('stacks/prod/dns', 2), attempt: 1 },
    ];
    const retried = { ...applied('stacks/prod/vpc', 0, EMPTY_SUMMARY), attempt: 2 };
    const died = collect(stacks, [...earlier, { ...retried, died: true }], { attempt: 2, runResult: 'failure' });
    const recorded = collect(stacks, [...earlier, { ...retried, died: true }, retried], { attempt: 2, runResult: 'failure' });

    expect(died.results.map((result) => [result.key, result.outcome])).toEqual([
      ['stacks/prod/vpc', 'unknown'],
      ['stacks/prod/eks', 'failure'],
      ['stacks/prod/dns', 'success'],
    ]);
    expect(died.results[0]).toEqual({
      key: 'stacks/prod/vpc',
      environment: 'production',
      mode: 'apply',
      wave: '1',
      outcome: 'unknown',
      drifted: false,
      has_changes: false,
      unconfirmed: false,
      summary: null,
    });
    expect(JSON.parse(died.outputs['failed-stacks'] ?? '')).toEqual(['stacks/prod/vpc', 'stacks/prod/eks']);
    expect(recorded.results[0]).toMatchObject({ outcome: 'success', has_changes: false, summary: EMPTY_SUMMARY });
  });

  it('reports a stack unknown when a re-run of all jobs left it only a result from an earlier attempt, whatever the others report', () => {
    const stacks = [entry('stacks/prod/vpc'), entry('stacks/prod/eks')];
    const recorded = [
      { ...applied('stacks/prod/vpc', 0), attempt: 1 },
      { ...applied('stacks/prod/eks', 1, null, 'failure'), attempt: 2 },
    ];
    const rerunAll = collect(stacks, recorded, { attempt: 2, versionAttempt: '2', runResult: 'failure' });
    const versionFailed = collect(stacks, recorded, { attempt: 2, versionAttempt: '', runResult: 'failure' });

    for (const { results, outputs } of [rerunAll, versionFailed]) {
      expect(results.map((result) => [result.key, result.outcome])).toEqual([
        ['stacks/prod/vpc', 'unknown'],
        ['stacks/prod/eks', 'failure'],
      ]);
      expect(JSON.parse(outputs['failed-stacks'] ?? '')).toEqual(['stacks/prod/vpc', 'stacks/prod/eks']);
    }
  });

  it('ignores a corrupt result file, and results for keys the stacks input does not hold', () => {
    const { results, outputs } = collect(
      [entry('stacks/prod/vpc'), entry('stacks/prod/eks')],
      [applied('stacks/prod/vpc', 0), applied('stacks/other/x', 7, APPLY_SUMMARY, 'failure')],
      { files: { [`stackorder-result-${NAMESPACE}-1-1/result.json`]: '{"key": "stacks/prod/eks", "outcome": ' } },
    );

    expect(results.map((result) => [result.key, result.outcome])).toEqual([
      ['stacks/prod/vpc', 'success'],
      ['stacks/prod/eks', 'unknown'],
    ]);
    expect(JSON.parse(outputs['failed-stacks'] ?? '')).toEqual(['stacks/prod/eks']);
  });

  it('fails when every stack succeeded but the run job did not', () => {
    const { outputs } = collect([entry('stacks/prod/vpc')], [applied('stacks/prod/vpc', 0)], { runResult: 'failure' });

    expect(outputs.failed).toBe('true');
    expect(outputs['failed-stacks']).toBe('[]');
  });

  it.each(['', 'not json', '{"key": "stacks/prod/vpc"}', '[]'])('fails with no results for the stacks input %j', (stacks) => {
    const { results, outputs, stdout } = collect(stacks, [], { runResult: 'failure' });

    expect(results).toEqual([]);
    expect(outputs.failed).toBe('true');
    if (stacks !== '[]') {
      expect(stdout).toContain('::warning::The stacks input is not a JSON array of matrix entries');
    }
  });

  it('builds run-url from server-url without a doubled slash, and leaves it empty without a server', () => {
    expect(collect([entry('stacks/prod/vpc')], [], { serverUrl: 'https://stackorder.acme.example' }).outputs['run-url']).toBe(
      `https://stackorder.acme.example/runs/${RUN_ID}`,
    );
    expect(collect([entry('stacks/prod/vpc')], [], { serverUrl: '' }).outputs['run-url']).toBe('');
  });
});

describe('README', () => {
  it('has YAML examples that parse', () => {
    const readme = readFileSync(new URL('../README.md', import.meta.url), 'utf8');
    const blocks = [...readme.matchAll(/```ya?ml\n([\s\S]*?)```/g)].map((match) => match[1] ?? '');

    expect(blocks.length).toBeGreaterThan(0);
    for (const block of blocks) {
      expect(parseAllDocuments(block).flatMap((doc) => doc.errors.map((error) => error.message))).toEqual([]);
    }
  });
});
