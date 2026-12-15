import {GitHubApi} from '../lib/github.js';

function equal(actual, expected) {
    if (JSON.stringify(actual) !== JSON.stringify(expected))
        throw new Error(`Expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
}

const repo = 'owner/project';
const updated = '2026-12-10T10:00:00Z';
const issue = {number: 4, repository_url: `https://api.github.com/repos/${repo}`, updated_at: updated};
const pull = {
    number: 4,
    title: 'A pull request',
    html_url: `https://github.com/${repo}/pull/4`,
    updated_at: updated,
    merged_at: null,
    merge_commit_sha: null,
    base: {ref: 'main', repo: {id: 1, full_name: repo}},
    head: {ref: 'feature', sha: 'head', repo: {id: 2}},
};

function run(id, workflow, overrides = {}) {
    return {
        id,
        workflow_id: workflow,
        name: `Workflow ${workflow}`,
        event: 'pull_request',
        head_branch: 'feature',
        head_sha: 'head',
        head_repository: {id: 2},
        pull_requests: [],
        status: 'completed',
        conclusion: 'success',
        html_url: `https://github.com/${repo}/actions/runs/${id}`,
        ...overrides,
    };
}

class FakeGitHub extends GitHubApi {
    constructor(username = '') {
        super('https://github.com', 'fake-token', username);
        this.calls = [];
    }

    async _request(path, params) {
        this.calls.push({path, params});
        if (path === '/user')
            return {login: 'me'};
        if (path === '/search/issues')
            return {items: [issue]};
        if (path.endsWith('/pulls/4'))
            return pull;
        if (path.endsWith('/actions/runs')) {
            const workflow_runs = params.event === 'push' ? [
                run(20, 2, {event: 'push', head_branch: 'main', head_sha: 'merge'}),
                run(21, 2, {event: 'push', head_branch: 'feature', head_sha: 'merge'}),
            ] : [
                run(5, 1),
                run(6, 1, {run_attempt: 2, conclusion: 'failure'}),
                run(7, 2, {status: 'in_progress', conclusion: null}),
                run(8, 3, {head_repository: {id: 3}}),
                run(9, 4, {pull_requests: [{number: 5}]}),
                run(10, 5, {event: 'push'}),
                run(11, 6, {head_sha: 'old'}),
            ];
            return {total_count: workflow_runs.length, workflow_runs};
        }
        if (path.endsWith('/jobs')) {
            const job = {
                id: 1000,
                name: 'Test job',
                status: 'completed',
                conclusion: 'timed_out',
                started_at: '2026-12-10T10:00:00Z',
                completed_at: '2026-12-10T10:01:00Z',
            };
            return {total_count: 101, jobs: params.page === 1 ? Array(100).fill(job) : [job]};
        }
        throw new Error(`Unexpected request to ${path}`);
    }
}

const github = new FakeGitHub();
const [[mr]] = await Promise.all([
    github.getMergeRequests({state: 'opened'}),
    github.getMergeRequests({state: 'merged', updated_after: updated}),
]);
equal(github.calls.filter(call => call.path === '/user').length, 1);
equal(github.calls.filter(call => call.path === '/search/issues').map(call => call.params.q), [
    'is:pr author:me is:open',
    `is:pr author:me is:merged merged:>=${updated}`,
]);
equal([mr.project_id, mr.iid, mr.sha, mr.source_branch, mr.target_branch],
    [repo, 4, 'head', 'feature', 'main']);

const [pipeline] = await github.getMergeRequestPipelines(repo, mr.iid, mr);
equal([pipeline.id, pipeline.status, pipeline.terminal, pipeline.sha],
    ['6.2,7.1', 'failed', false, 'head']);
equal(pipeline.web_url, `https://github.com/${repo}/actions/runs/6`);

const jobs = await github.getJobs(repo, pipeline.id, pipeline);
equal(jobs.length, 202);
equal([jobs[0].name, jobs[0].stage, jobs[0].status, jobs[0].duration],
    ['Test job', 'Workflow 1', 'failed', 60]);
equal(jobs.at(-1).stage, 'Workflow 2');

const [postMerge] = await github.getTargetPipelines(repo, 'merge', 'main');
equal([postMerge.id, postMerge.status, postMerge.terminal], ['20.1', 'success', true]);
equal(github.calls.filter(call => call.path.endsWith('/actions/runs')).at(-1).params,
    {head_sha: 'merge', branch: 'main', event: 'push', per_page: 100, page: 1});

const teammate = new FakeGitHub('teammate');
await teammate.getMergeRequests({state: 'opened'});
await teammate.getMergeRequests({state: 'opened'});
equal(teammate.calls.filter(call => call.path === '/user').length, 0);
equal(teammate.calls.filter(call => call.path.endsWith('/pulls/4')).length, 1);
equal(teammate.calls[0].params.q, 'is:pr author:teammate is:open');

const limited = new GitHubApi('https://github.com', 'fake-token', 'me');
const headers = new Map([
    ['X-RateLimit-Remaining', '0'],
    ['X-RateLimit-Reset', String(Math.ceil(Date.now() / 1000) + 120)],
]);
limited._recordRateLimit({response_headers: {get_one: name => headers.get(name) ?? null}},
    403, 'Rate limit exceeded');
equal(limited.retryAfterMs > 60_000, true);
try {
    await limited.getUser();
    throw new Error('Expected a rate-limit error');
} catch (err) {
    equal(err.message, 'GitHub API rate limit reached');
}
equal(limited.requestCount, 0);

print('GitHub Actions tests passed');
