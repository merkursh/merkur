import contextlib
import io
import unittest
from unittest import mock
import runner_wait
from runner_wait import awaits_runner


def job(name, conclusion, runner=7, steps=1):
    return dict(name=name, conclusion=conclusion, runner_id=runner, steps=[{}] * steps)


FAILED = {'conclusion': 'failure'}
UNPLACED = job('build / daemon (macos-26, darwin-arm64)', 'cancelled', runner=0, steps=0)


class RunnerWaitTests(unittest.TestCase):
    def test_a_job_no_runner_took_is_queued_again(self):
        self.assertTrue(awaits_runner(FAILED, [
            job('validate', 'success'), UNPLACED, job('sign', 'skipped', runner=0, steps=0)]))

    def test_the_verdict_that_follows_from_it_does_not_count(self):
        self.assertTrue(awaits_runner(FAILED, [UNPLACED, job('checks / CI required', 'failure')]))

    def test_a_job_that_ran_and_failed_ends_the_wait(self):
        for conclusion in ['failure', 'timed_out', 'cancelled']:
            self.assertFalse(awaits_runner(FAILED, [UNPLACED, job('checks / transport (5)', conclusion)]))

    def test_a_cancelled_run_stays_cancelled(self):
        self.assertFalse(awaits_runner({'conclusion': 'cancelled'}, [UNPLACED]))

    def test_nothing_unplaced_is_nothing_to_wait_for(self):
        self.assertFalse(awaits_runner({'conclusion': 'success'}, [job('validate', 'success')]))
        self.assertFalse(awaits_runner(FAILED, [job('CI required', 'failure')]))


class FollowTests(unittest.TestCase):
    """`main` against a GitHub that finds no runner for the first `misses` attempts."""

    def follow(self, misses, path='.github/workflows/release.yml', head='a', ticks=()):
        attempt, calls = 1, []

        def gh(path_, *options):
            nonlocal attempt
            missing = attempt <= misses
            if 'POST' in options:
                calls.append(path_)
                attempt += path_.endswith('rerun-failed-jobs')
                return None
            if path_.startswith('git/ref'):
                return {'object': {'sha': 'a'}}
            if '/jobs' in path_:
                jobs = [UNPLACED if missing else job('daemon', 'success')]
                return {'jobs': jobs, 'total_count': len(jobs)}
            return dict(path=path, head_sha=head, run_attempt=attempt,
                        status='in_progress' if ticks else 'completed',
                        conclusion='failure' if missing else 'success')

        with mock.patch.object(runner_wait, 'gh', gh), \
                mock.patch.object(runner_wait.sys, 'argv', ['', '5']), \
                mock.patch.object(runner_wait.time, 'sleep'), \
                mock.patch.object(runner_wait.time, 'monotonic', side_effect=ticks or None, return_value=0), \
                contextlib.redirect_stdout(io.StringIO()):
            runner_wait.main()
        return calls

    def test_queues_the_job_until_a_runner_takes_it(self):
        self.assertEqual(self.follow(3), ['actions/runs/5/rerun-failed-jobs'] * 3)

    def test_a_ci_run_main_has_left_is_not_run_again(self):
        ci = '.github/workflows/ci.yml'
        self.assertEqual(self.follow(1, ci, 'a'), ['actions/runs/5/rerun-failed-jobs'])
        self.assertEqual(self.follow(1, ci, 'b'), [])

    def test_hands_over_before_its_own_job_ends(self):
        calls = self.follow(0, ticks=(0, 60, runner_wait.HAND_OVER_SECONDS + 1))
        self.assertEqual(calls, ['actions/workflows/runner-wait.yml/dispatches'])


if __name__ == '__main__':
    unittest.main()
