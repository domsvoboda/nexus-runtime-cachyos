import json
import unittest
from unittest.mock import patch

import source_mode


class SourceMode(unittest.TestCase):
    def setUp(self):
        repo = 'example/project'
        self.base, self.head, self.merge, self.final, self.tree = [c * 40 for c in 'abcde']
        self.env = dict(GITHUB_REPOSITORY=repo, GITHUB_SHA=self.final, GITHUB_JOB='source',
                        GITHUB_WORKFLOW_REF=repo + '/.github/workflows/checks.yml@refs/heads/main',
                        GITHUB_EVENT_NAME='push', GITHUB_REF='refs/heads/main', GITHUB_EVENT_PATH='event')
        origin = dict(full_name=repo)
        ok = dict(status='completed', conclusion='success')
        self.pr = dict(number=7, merge_commit_sha=self.final, created_at='1', merged_at='4',
                       base=dict(repo=origin, ref='main', sha=self.base),
                       head=dict(repo=origin, ref='develop', sha=self.head))
        self.run = dict(ok, id=12, run_attempt=2, event='pull_request', path='.github/workflows/checks.yml',
                        repository=origin, head_repository=origin, head_branch='develop',
                        head_sha=self.head, created_at='2', updated_at='3')
        self.step = dict(ok, name='Full source refs/pull/7/merge main ' + self.merge)
        self.job = dict(ok, name='source', head_sha=self.head, run_id=12, run_attempt=2, steps=[self.step])
        self.tested = dict(sha=self.merge, tree=dict(sha=self.tree),
                           parents=[dict(sha=self.base), dict(sha=self.head)])

    def push(self):
        raw = f'tree {self.tree}\nparent {self.base}\nparent {self.head}\n\nmessage'.encode()
        responses = iter([[self.pr], dict(total_count=1, workflow_runs=[self.run]), dict(jobs=[self.job]), self.tested])
        with patch.object(source_mode.Path, 'read_bytes', return_value=json.dumps({'before': self.base}).encode()), \
             patch.object(source_mode.subprocess, 'check_output', return_value=raw), patch('builtins.print'):
            return source_mode.select(self.env, lambda path: next(responses))

    def test_only_development_pr_is_fast(self):
        for base, expected in [('develop', 'source-only'), ('main', 'full'), ('other', 'full')]:
            env = dict(self.env, GITHUB_EVENT_NAME='pull_request', GITHUB_BASE_REF=base)
            self.assertEqual(source_mode.select(env)[0], expected)

    def test_successful_full_step_on_identical_merge(self):
        mode, note = self.push()
        self.assertEqual(mode, 'source-only')
        self.assertIn('https://github.com/example/project/actions/runs/12/attempts/2', note)

    def test_unrelated_or_incomplete_evidence_is_not_reusable(self):
        for obj, key, wrong in [
            (self.pr, 'merge_commit_sha', self.head), (self.pr['base'], 'ref', 'develop'),
            (self.pr['head'], 'repo', dict(full_name='fork/project')), (self.run, 'event', 'push'),
            (self.run, 'path', 'other'), (self.run, 'updated_at', '5'), (self.run, 'conclusion', 'failure'),
            (self.run, 'head_sha', self.base), (self.job, 'run_attempt', 1), (self.job, 'conclusion', 'skipped'),
            (self.step, 'conclusion', 'skipped'), (self.step, 'name', 'Source contracts'),
            (self.job, 'steps', [self.step, self.step]), (self.tested['tree'], 'sha', self.head),
            (self.tested['parents'][0], 'sha', self.head), (self.tested, 'sha', self.final),
        ]:
            with self.subTest(key=key, wrong=wrong), patch.dict(obj, {key: wrong}):
                self.assertEqual(self.push()[0], 'full')

    def test_missing_ambiguous_or_unavailable_metadata_forces_full(self):
        for failure in [OSError(), ValueError(), KeyError()]:
            with patch.object(source_mode.Path, 'read_bytes', side_effect=failure), patch('builtins.print'):
                self.assertEqual(source_mode.select(self.env)[0], 'full')
