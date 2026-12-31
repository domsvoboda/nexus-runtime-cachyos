"""Select fast contracts or full source validation. Never consume PR artifacts."""

import json
import os
import re
import subprocess
import urllib.request
from pathlib import Path


def get(path):
    # Public read-only metadata; no extra token scopes, including on forks.
    with urllib.request.urlopen('https://api.github.com/repos/' + path, timeout=10) as response:
        return json.load(response)


def passed(item):
    return item['status'] == 'completed' and item['conclusion'] == 'success'


def verified_run(env, before, parents, tree, request=get):
    repo, sha = env['GITHUB_REPOSITORY'], env['GITHUB_SHA']
    ref = env['GITHUB_WORKFLOW_REF']
    workflow = ref.removeprefix(repo + '/').removesuffix('@refs/heads/main')
    if ref != f'{repo}/{workflow}@refs/heads/main' or not re.fullmatch(r'\.github/workflows/[a-z-]+\.yml', workflow):
        return None
    if len(parents) != 2 or before != parents[0]:
        return None
    head = parents[1]
    # Closed PRs can disappear from workflow_runs[].pull_requests. Bind the
    # merge commit itself, not just a branch name or a successful head SHA.
    pr, = request(f'{repo}/commits/{sha}/pulls')
    if not (pr['merged_at'] and pr['merge_commit_sha'] == sha and
            pr['head']['repo']['full_name'] == pr['base']['repo']['full_name'] == repo and
            pr['head']['ref'] == 'develop' and pr['head']['sha'] == head and
            pr['base']['ref'] == 'main' and pr['base']['sha'] == before):
        return None
    runs = request(f'{repo}/actions/workflows/{Path(workflow).name}/runs?'
                   f'event=pull_request&branch=develop&head_sha={head}&per_page=1')
    if runs['total_count'] != 1:
        return None
    run, = runs['workflow_runs']
    if not (passed(run) and run['event'] == 'pull_request' and run['path'] == workflow and
            run['head_repository']['full_name'] == run['repository']['full_name'] == repo and
            run['head_branch'] == 'develop' and run['head_sha'] == head and
            pr['created_at'] <= run['created_at'] <= run['updated_at'] <= pr['merged_at']):
        return None
    rid, attempt = run['id'], run['run_attempt']
    jobs = request(f'{repo}/actions/runs/{rid}/attempts/{attempt}/jobs')['jobs']
    job, = [j for j in jobs if j['name'] == env['GITHUB_JOB']]
    if not (passed(job) and job['head_sha'] == head and job['run_id'] == rid and
            job['run_attempt'] == attempt):
        return None
    # GitHub reports the PR *head* on the run. The full step is named with
    # the actual refs/pull/N/merge SHA, which may differ from both tips.
    prefix = f"Full source refs/pull/{pr['number']}/merge main "
    marker, = [s for s in job['steps'] if s['name'].startswith(prefix)]
    merge = marker['name'].removeprefix(prefix)
    if not passed(marker) or not re.fullmatch('[0-9a-f]{40}', merge):
        return None
    tested = request(f'{repo}/git/commits/{merge}')
    if (tested['sha'] == merge and tested['tree']['sha'] == tree and
            [p['sha'] for p in tested['parents']] == parents):
        return f'https://github.com/{repo}/actions/runs/{rid}/attempts/{attempt}'
    return None


def select(env, request=get):
    if env['GITHUB_EVENT_NAME'] == 'pull_request':
        if env['GITHUB_BASE_REF'] == 'develop':
            return 'source-only', 'Development contracts only; native source tests not run.'
    elif env['GITHUB_EVENT_NAME'] == 'push' and env['GITHUB_REF'] == 'refs/heads/main':
        try:
            before = json.loads(Path(env['GITHUB_EVENT_PATH']).read_bytes())['before']
            # Read raw headers even with a depth-one checkout.
            raw = subprocess.check_output(['git', 'cat-file', 'commit', 'HEAD']).split(b'\n\n', 1)[0]
            parents = re.findall(r'^parent ([a-f0-9]{40})$', raw.decode(), re.M)
            tree = raw.splitlines()[0].decode().removeprefix('tree ')
            proof = verified_run(env, before, parents, tree, request)
            if proof:
                return 'source-only', f'Full source verified for tree `{tree}`: {proof}'
        except Exception as error:
            print(f'No conclusive PR evidence ({type(error).__name__}); running full checks.')
    return 'full', 'Full source validation required.'


if __name__ == '__main__':
    if subprocess.check_output(['git', 'rev-parse', 'HEAD'], text=True).strip() != os.environ['GITHUB_SHA']:
        raise SystemExit('Source checkout differs from the event SHA')
    mode, note = select(os.environ)
    with open(os.environ['GITHUB_STEP_SUMMARY'], 'a') as summary:
        print(note, file=summary)
    with open(os.environ['GITHUB_OUTPUT'], 'a') as output:
        print('mode=' + mode, file=output)
