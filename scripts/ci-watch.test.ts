import { describe, expect, test } from 'bun:test';

import { type Job, LINUX_VERDICT, type Run, verdictOf } from './ci-watch';

let nextId = 1;

function job(name: string, conclusion: string | null, overrides: Partial<Job> = {}): Job {
  nextId += 1;
  return {
    id: nextId,
    name,
    status: conclusion === null ? 'in_progress' : 'completed',
    conclusion,
    runner_name: 'GitHub Actions 7',
    labels: ['ubuntu-26.04'],
    ...overrides,
  };
}

function run(path: string, conclusion: string | null): Run {
  nextId += 1;
  return {
    id: nextId,
    name: path,
    path: `.github/workflows/${path}.yml`,
    event: 'push',
    head_sha: 'a'.repeat(40),
    head_branch: 'main',
    status: conclusion === null ? 'in_progress' : 'completed',
    conclusion,
    html_url: `https://github.example/${path}`,
  };
}

const macos = { labels: ['macos-26'] };
const running = run('ci', null);

describe('verdictOf', () => {
  test('no run yet is waiting', () => {
    expect(verdictOf([], [])).toEqual({ kind: 'waiting', on: [] });
  });

  test('the first failed job is red while the others run', () => {
    const broken = job('test-linux / linux', 'failure');
    const verdict = verdictOf([running], [broken, job('transport (1)', null)]);
    expect(verdict).toEqual({ kind: 'red', jobs: [broken], runs: [] });
  });

  test('a failed workflow beside CI is red', () => {
    const audit = run('dependency-audit', 'failure');
    expect(verdictOf([running, audit], [])).toEqual({ kind: 'red', jobs: [], runs: [audit] });
  });

  test('a macOS test that ran and failed is red', () => {
    const broken = job('test-macos / macos', 'failure', macos);
    expect(verdictOf([running], [broken]).kind).toBe('red');
  });

  test('the Linux verdict is green with macOS still queued, and says so', () => {
    const verdict = verdictOf(
      [running],
      [job(LINUX_VERDICT, 'success'), job('test-macos / macos', null, macos)],
    );
    expect(verdict).toEqual({ kind: 'green', notes: ['still running: test-macos / macos'] });
  });

  test('a Linux job the verdict does not need is waited for', () => {
    const jobs = [job(LINUX_VERDICT, 'success'), job('security-review', null)];
    expect(verdictOf([running], jobs)).toEqual({ kind: 'waiting', on: ['security-review'] });
  });

  test('a macOS job no runner took is named, whatever it did to CI required', () => {
    const verdict = verdictOf(
      [run('ci', 'failure')],
      [
        job(LINUX_VERDICT, 'success'),
        job('test-macos / macos', 'cancelled', { ...macos, runner_name: '' }),
        job('CI required', 'failure'),
      ],
    );
    expect(verdict).toEqual({
      kind: 'green',
      notes: ['test-macos / macos: GitHub had no runner for it'],
    });
  });

  test('a macOS workflow beside CI that no runner took is named, and one that ran is red', () => {
    const artifacts = run('artifacts-macos', 'failure');
    const lost = job('artifacts-macos / build', 'cancelled', { ...macos, runner_name: '' });
    const linux = [job(LINUX_VERDICT, 'success')];
    expect(verdictOf([running, artifacts], linux, new Map([[artifacts.id, [lost]]]))).toEqual({
      kind: 'green',
      notes: ['artifacts-macos: GitHub had no runner for it'],
    });
    const broken = job('artifacts-macos / build', 'failure', macos);
    expect(verdictOf([running, artifacts], linux, new Map([[artifacts.id, [broken]]]))).toEqual({
      kind: 'red',
      jobs: [],
      runs: [artifacts],
    });
  });

  test('a run a newer push cancelled has no verdict of its own', () => {
    const verdict = verdictOf([run('ci', 'cancelled')], [job('transport (1)', 'cancelled')]);
    expect(verdict).toEqual({ kind: 'cancelled' });
  });

  test('a run that ended with no verdict and no failed job is red, naming the cancelled job', () => {
    const ended = run('ci', 'failure');
    const lost = job('transport (1)', 'cancelled');
    expect(verdictOf([ended], [lost, job(LINUX_VERDICT, 'failure')])).toEqual({
      kind: 'red',
      jobs: [lost],
      runs: [ended],
    });
  });
});
