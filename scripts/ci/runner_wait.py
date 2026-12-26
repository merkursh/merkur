"""Puts a run's jobs back in the queue until GitHub finds each of them a runner.

GitHub cancels a hosted job no runner took within about fifteen minutes, and no setting makes it
wait longer. Such a job ran nothing, so running it again repeats nothing. A run in which a job ran
and did not succeed is left as it ended.
"""
import json
import os
import subprocess
import sys
import time

POLL_SECONDS = 60
# A job on a hosted runner ends after six hours; a fresh one takes over before that.
HAND_OVER_SECONDS = 5 * 60 * 60
# Fails because another job did not succeed, and says nothing of its own.
VERDICT = 'CI required'


def never_ran(job):
    return job['conclusion'] == 'cancelled' and job['runner_id'] == 0 and not job['steps']


def awaits_runner(run, jobs):
    """Whether all that kept a finished run from succeeding is jobs no runner took."""
    # A run somebody or a newer push cancelled ends `cancelled`; its queued jobs look the same.
    if run['conclusion'] != 'failure':
        return False
    unsuccessful = [job for job in jobs
                    if job['conclusion'] not in ('success', 'skipped')
                    and job['name'].split(' / ')[-1] != VERDICT]
    return bool(unsuccessful) and all(never_ran(job) for job in unsuccessful)


def gh(path, *options):
    result = subprocess.run(['gh', 'api', f'repos/{os.environ["GITHUB_REPOSITORY"]}/{path}', *options],
                            text=True, stdout=subprocess.PIPE, check=True)
    return json.loads(result.stdout) if result.stdout.strip() else None


def jobs_of(run_id):
    jobs, page = [], 1
    while True:
        answer = gh(f'actions/runs/{run_id}/jobs?per_page=100&page={page}')
        jobs += answer['jobs']
        if len(jobs) >= answer['total_count'] or not answer['jobs']:
            return jobs
        page += 1


def superseded(run):
    """A push run of a commit `main` has left: running it again would cancel the newer one's."""
    return (run['path'] == '.github/workflows/ci.yml'
            and gh('git/ref/heads/main')['object']['sha'] != run['head_sha'])


def main():
    run_id = int(sys.argv[1])
    started = time.monotonic()
    while True:
        run = gh(f'actions/runs/{run_id}')
        if run['status'] != 'completed':
            if time.monotonic() - started > HAND_OVER_SECONDS:
                gh('actions/workflows/runner-wait.yml/dispatches', '--method', 'POST',
                   '-f', 'ref=main', '-f', f'inputs[run]={run_id}')
                print(f'attempt {run["run_attempt"]} is still going; a fresh job takes over')
                return
            time.sleep(POLL_SECONDS)
            continue
        jobs = jobs_of(run_id)
        if not awaits_runner(run, jobs) or superseded(run):
            print(f'attempt {run["run_attempt"]} ended {run["conclusion"]}; nothing waits for a runner')
            return
        waiting = ', '.join(job['name'] for job in jobs if never_ran(job))
        print(f'attempt {run["run_attempt"]}: no runner for {waiting}; queued again', flush=True)
        # GitHub refuses the fifty-first, which ends this job red.
        gh(f'actions/runs/{run_id}/rerun-failed-jobs', '--method', 'POST')
        while gh(f'actions/runs/{run_id}')['run_attempt'] == run['run_attempt']:
            time.sleep(5)


if __name__ == '__main__':
    main()
