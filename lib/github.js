import GLib from 'gi://GLib';

import {RestApi} from './api.js';

const PAGE_SIZE = 100;
const OPEN_DETAIL_TTL_MS = 60_000;
const MAX_CACHED_DETAILS = 200;
const STATUS = {
    failure: 'failed',
    startup_failure: 'failed',
    timed_out: 'failed',
    in_progress: 'running',
    queued: 'pending',
    requested: 'pending',
    waiting: 'pending',
    pending: 'pending',
    cancelled: 'canceled',
    stale: 'canceled',
    action_required: 'manual',
    success: 'success',
    neutral: 'skipped',
    skipped: 'skipped',
};
const STATUS_PRIORITY = ['failed', 'running', 'pending', 'canceled', 'manual', 'success', 'skipped'];
const PR_EVENTS = new Set(['pull_request', 'pull_request_target']);

function apiBase(host) {
    const url = host.trim().replace(/\/+$/, '');
    try {
        const uri = GLib.Uri.parse(url, GLib.UriFlags.NONE);
        if (uri.get_scheme() !== 'https' || !uri.get_host() ||
            uri.get_userinfo() !== null || uri.get_query() !== null ||
            uri.get_fragment() !== null || !['', '/api/v3'].includes(uri.get_path()))
            return null;

        const hostname = uri.get_host().toLowerCase();
        if (hostname === 'github.com' || hostname === 'api.github.com')
            return 'https://api.github.com';
        if (hostname.endsWith('.ghe.com'))
            return `https://${hostname.startsWith('api.') ? hostname : `api.${hostname}`}`;
        return uri.get_path() === '/api/v3' ? url : `${url}/api/v3`;
    } catch {
        return null;
    }
}

function repoPath(projectId) {
    return `/repos/${projectId.split('/').map(encodeURIComponent).join('/')}`;
}

function normalizePull(projectId, pull) {
    const project = pull.base.repo.full_name ?? projectId;
    return {
        project_id: project,
        iid: pull.number,
        references: {full: project},
        title: pull.title,
        web_url: pull.html_url,
        sha: pull.head.sha,
        source_branch: pull.head.ref,
        target_branch: pull.base.ref,
        updated_at: pull.updated_at,
        merged_at: pull.merged_at,
        merge_commit_sha: pull.merge_commit_sha,
        headRepoId: pull.head.repo?.id,
        baseRepoId: pull.base.repo.id,
    };
}

function statusOf(run) {
    return STATUS[run.conclusion || run.status] ?? (run.status === 'completed' ? 'skipped' : 'pending');
}

function matchesPull(run, mr) {
    if (PR_EVENTS.has(run.event)) {
        if (run.pull_requests?.length)
            return run.pull_requests.some(pull => pull.number === mr.iid &&
                (pull.base?.repo?.id ?? mr.baseRepoId) === mr.baseRepoId);

        // GitHub can omit the association for runs triggered by a fork.
        return run.head_branch === mr.source_branch &&
            mr.headRepoId != null && run.head_repository?.id === mr.headRepoId;
    }

    return run.event === 'push' && run.head_branch === mr.source_branch &&
        mr.headRepoId === mr.baseRepoId;
}

function preferRun(candidate, current) {
    const candidateIsPr = PR_EVENTS.has(candidate.event);
    const currentIsPr = PR_EVENTS.has(current.event);
    if (candidateIsPr !== currentIsPr)
        return candidateIsPr;
    return candidate.id > current.id ||
        (candidate.id === current.id && candidate.run_attempt > current.run_attempt);
}

function makePipeline(runs, sha) {
    const latest = new Map();
    for (const run of runs) {
        const key = run.workflow_id ?? run.path ?? run.id;
        const current = latest.get(key);
        if (current === undefined || preferRun(run, current))
            latest.set(key, run);
    }
    if (latest.size === 0)
        return [];

    const selected = [...latest.values()].sort((a, b) => a.id - b.id);
    const statuses = new Set(selected.map(statusOf));
    const status = STATUS_PRIORITY.find(state => statuses.has(state));
    const mainRun = selected.find(run => statusOf(run) === status);
    return [{
        id: selected.map(run => `${run.id}.${run.run_attempt ?? 1}`).join(','),
        status,
        terminal: !statuses.has('pending') && !statuses.has('running'),
        web_url: mainRun.html_url,
        sha,
        runs: selected,
    }];
}

function normalizeJob(job, run) {
    const elapsedMs = Date.parse(job.completed_at) - Date.parse(job.started_at);
    return {
        id: job.id,
        name: job.name,
        stage: run.name ?? job.workflow_name ?? 'Workflow',
        status: statusOf(job),
        web_url: job.html_url ?? run.html_url,
        started_at: job.started_at,
        finished_at: job.completed_at,
        duration: Number.isFinite(elapsedMs) ? elapsedMs / 1000 : null,
    };
}

export class GitHubApi extends RestApi {
    constructor(host, token, username = '') {
        const base = apiBase(host);
        super('GitHub', base ?? '', token, {
            Accept: 'application/vnd.github+json',
            'User-Agent': 'GNOME-Pipeline-Profiles',
            'X-GitHub-Api-Version': '2022-11-28',
        });
        this._validHost = base !== null;
        this._username = username.trim();
        this._loginRequest = null;
        this._details = new Map();
    }

    async _request(path, params = {}) {
        if (!this._validHost)
            throw new Error('Enter an HTTPS GitHub server URL, such as https://github.com');
        return super._request(path, params);
    }

    async _author() {
        if (this._username === '') {
            this._loginRequest ??= this.getUser().then(user => user.login).catch(err => {
                this._loginRequest = null;
                throw err;
            });
        }
        const login = this._username || await this._loginRequest;
        if (typeof login !== 'string' || !/^[a-z0-9_-]+(?:\[bot\])?$/i.test(login))
            throw new Error('Enter a valid GitHub username');
        return login;
    }

    async getMergeRequests({state, updated_after: updatedAfter, per_page: perPage = 50}) {
        const merged = state === 'merged';
        const qualifiers = ['is:pr', `author:${await this._author()}`,
            merged ? 'is:merged' : 'is:open'];
        if (merged && updatedAfter)
            qualifiers.push(`merged:>=${updatedAfter}`);

        const result = await this._request('/search/issues', {
            q: qualifiers.join(' '),
            sort: 'updated',
            order: 'desc',
            per_page: perPage,
        });
        if (result.incomplete_results)
            throw new Error('GitHub returned incomplete pull request search results');

        return Promise.all(result.items.map(item => this._pullDetail(item, merged)));
    }

    async _pullDetail(item, merged) {
        const project = item.repository_url.match(/\/repos\/([^/]+\/[^/]+)\/?$/)?.[1];
        if (project === undefined)
            throw new Error(`GitHub did not return a repository for pull request #${item.number}`);
        const path = `${repoPath(project)}/pulls/${item.number}`;
        const cached = this._details.get(path);
        if (cached !== undefined && cached.updatedAt === item.updated_at &&
            (merged || Date.now() - cached.fetchedAt < OPEN_DETAIL_TTL_MS))
            return cached.pull;

        const pull = normalizePull(project, await this._request(path));
        this._details.delete(path);
        this._details.set(path, {updatedAt: item.updated_at, fetchedAt: Date.now(), pull});
        if (this._details.size > MAX_CACHED_DETAILS)
            this._details.delete(this._details.keys().next().value);
        return pull;
    }

    async _list(path, key, params = {}, limit = Infinity) {
        const items = [];
        for (let page = 1; items.length < limit; page++) {
            const data = await this._request(path, {...params, per_page: PAGE_SIZE, page});
            items.push(...data[key]);
            if (data[key].length < PAGE_SIZE || items.length >= data.total_count)
                break;
        }
        return items;
    }

    async getMergeRequestPipelines(projectId, _iid, mr) {
        if (!mr.sha)
            return [];
        const runs = await this._list(`${repoPath(projectId)}/actions/runs`,
            'workflow_runs', {head_sha: mr.sha}, 1000);
        return makePipeline(runs.filter(run => run.head_sha === mr.sha && matchesPull(run, mr)), mr.sha);
    }

    async getTargetPipelines(projectId, sha, branch) {
        if (!sha || !branch)
            return [];
        const runs = await this._list(`${repoPath(projectId)}/actions/runs`,
            'workflow_runs', {head_sha: sha, branch, event: 'push'}, 1000);
        return makePipeline(runs.filter(run =>
            run.head_sha === sha && run.head_branch === branch && run.event === 'push'), sha);
    }

    async getJobs(projectId, _pipelineId, pipeline) {
        const project = repoPath(projectId);
        const jobs = await Promise.all(pipeline.runs.map(async run => {
            const list = await this._list(`${project}/actions/runs/${run.id}/jobs`, 'jobs');
            return list.map(job => normalizeJob(job, run));
        }));
        return jobs.flat();
    }
}
