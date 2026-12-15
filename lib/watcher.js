/*
 * Polling state machine.
 *
 * Every tick:
 *   1. fetch your open MRs and MRs merged within the configured window
 *   2. open MRs  -> display the MR's head pipeline
 *      merged MRs -> chase the pipeline that ran on the target branch for the
 *                    merge commit, until it reaches a terminal status
 *   3. fetch job lists for displayed pipelines (cached once terminal)
 *   4. diff against the previous tick and raise notifications on transitions
 */

import GLib from 'gi://GLib';

import {GitLabApi} from './api.js';
import {GitHubApi} from './github.js';
import {
    ACTIVE_STATUSES, TERMINAL_STATUSES, aggregateState, compareEntries, projectOf,
} from './common.js';
import {resolveToken} from './profiles.js';

const DAY_MS = 24 * 3600 * 1000;
const GITHUB_REQUESTS_PER_HOUR = 3000;

export class Watcher {
    constructor(settings, profile) {
        this._settings = settings;
        this._profile = profile;
        this._github = profile.provider === 'github';
        this._api = null;
        this._apiToken = null;

        this._entries = new Map();     // key -> entry (last good cycle)
        this._prevStatus = new Map();  // key -> {pipelineId, status, kind}
        this._configured = false;

        this._timeoutId = 0;
        this._inFlight = false;
        this._running = false;
        this._generation = 0;
        this._lastError = null;
        this._lastRefreshAt = 0;
        this._githubPollDelay = 0;

        // hooks wired by the extension
        this.onUpdate = null;  // ({entries, aggregate, error, refreshedAt, configured})
        this.onNotify = null;  // (title, body, url)
    }

    start() {
        if (this._running)
            return;
        this._running = true;
        this._schedule(1);
    }

    stop() {
        this._running = false;
        this._generation++;
        if (this._timeoutId !== 0) {
            GLib.source_remove(this._timeoutId);
            this._timeoutId = 0;
        }
        this._api?.abort();
        this._api = null;
        this._inFlight = false;
    }

    refreshNow() {
        if (this._running && !this._inFlight)
            this._schedule(1);
    }

    _ensureApi() {
        const {host, username} = this._profile;
        const token = resolveToken(this._profile);
        this._configured = token !== '' && host !== '';
        if (this._api !== null && token === this._apiToken)
            return;
        this._api?.abort();
        this._apiToken = token;
        this._api = this._github
            ? new GitHubApi(host, token, username)
            : new GitLabApi(host, token);
    }

    _schedule(delaySeconds = this._interval()) {
        if (this._timeoutId !== 0)
            GLib.source_remove(this._timeoutId);
        this._timeoutId = GLib.timeout_add_seconds(
            GLib.PRIORITY_DEFAULT,
            Math.max(1, Math.ceil(delaySeconds), Math.ceil((this._api?.retryAfterMs ?? 0) / 1000)),
            () => {
                this._timeoutId = 0;
                this._tick().catch(err =>
                    console.error(`[gitlab-mr-pipelines] tick failed: ${err.message}`));
                return GLib.SOURCE_REMOVE;
            });
    }

    _interval() {
        return Math.max(10, this._settings.get_int('poll-interval'), this._githubPollDelay);
    }

    async _tick() {
        if (!this._running || this._inFlight)
            return;
        const generation = this._generation;
        this._inFlight = true;
        let api;
        let requestCount;
        try {
            this._ensureApi();
            api = this._api;
            requestCount = api.requestCount;

            if (!this._configured) {
                this._lastError = null;
                this._entries = new Map();
                this._lastRefreshAt = Date.now();
                this._emit();
                return;
            }

            const days = Math.max(0, this._settings.get_int('merged-window-days'));
            const cutoffMs = Date.now() - days * DAY_MS;
            const cutoffIso = new Date(cutoffMs).toISOString();

            const author = this._profile.username.trim();
            const authorFilter = !this._github && author !== ''
                ? {scope: 'all', author_username: author}
                : {scope: 'created_by_me'};
            const [openMrs, mergedRaw] = await Promise.all([
                api.getMergeRequests({
                    ...authorFilter, state: 'opened',
                    order_by: 'updated_at', sort: 'desc', per_page: 50,
                }),
                days > 0
                    ? api.getMergeRequests({
                        ...authorFilter, state: 'merged',
                        updated_after: cutoffIso,
                        order_by: 'updated_at', sort: 'desc', per_page: 50,
                    })
                    : Promise.resolve([]),
            ]);

            if (generation !== this._generation)
                return;

            // `updated_after` filters on updated_at; we age out on merged_at.
            const mergedMrs = mergedRaw.filter(
                mr => Date.parse(mr.merged_at) >= cutoffMs);

            const prev = this._entries;
            const entries = new Map();
            for (const mr of openMrs)
                entries.set(`${mr.project_id}!${mr.iid}`, this._seed(mr, 'open', prev));
            for (const mr of mergedMrs)
                entries.set(`${mr.project_id}!${mr.iid}`, this._seed(mr, 'merged', prev));

            // abandoned MRs keep a red pipeline forever; don't let them own the panel
            const staleDays = Math.max(0, this._settings.get_int('stale-after-days'));
            const staleCutoff = Date.now() - staleDays * DAY_MS;
            for (const e of entries.values())
                e.stale = staleDays > 0 && e.kind === 'open' && e.updatedAt < staleCutoff;

            await Promise.all([...entries.values()].map(e => this._resolvePipeline(api, e)));
            if (generation !== this._generation)
                return;
            await Promise.all([...entries.values()].map(e => this._resolveJobs(api, e)));
            if (generation !== this._generation)
                return;

            this._entries = entries;
            this._lastError = api.retryAfterMs > 0
                ? 'Rate limited. Refresh will resume automatically.'
                : null;
            this._lastRefreshAt = Date.now();
            this._emit();
        } catch (err) {
            if (generation !== this._generation)
                return;
            // keep the last good data on screen, but surface the error
            this._lastError = err.message;
            this._lastRefreshAt = Date.now();
            this._emit();
            console.error(`[gitlab-mr-pipelines] refresh failed: ${err.message}`);
        } finally {
            if (generation === this._generation) {
                if (this._github && api)
                    this._githubPollDelay = (api.requestCount - requestCount) * 3600 / GITHUB_REQUESTS_PER_HOUR;
                this._inFlight = false;
                this._schedule();
            }
        }
    }

    _seed(mr, kind, prev) {
        const key = `${mr.project_id}!${mr.iid}`;
        const old = prev.get(key);

        const entry = {
            key,
            kind,
            mr,
            iid: mr.iid,
            requestRef: `${this._github ? '#' : '!'}${mr.iid}`,
            projectId: mr.project_id,
            project: projectOf(mr),
            title: mr.title,
            webUrl: mr.web_url,
            sourceBranch: mr.source_branch,
            targetBranch: mr.target_branch,
            updatedAt: Date.parse(mr.updated_at) || 0,
            pipeline: null,
            pipelineKind: null,
            mainState: 'waiting',  // merged only: 'waiting' | 'found' | 'none'
            jobs: null,
            jobsTerminal: false,   // jobs were fetched while pipeline was terminal
            stale: false,          // open MR untouched for stale-after-days
            lookupError: null,
        };

        if (kind === 'open') {
            // Carry the last known pipeline so a failed lookup this tick does
            // not blank the row; _resolvePipeline replaces it when it can.
            if (old?.kind === 'open' && old.pipeline !== null &&
                (!this._github || old.mr.sha === mr.sha)) {
                entry.pipeline = old.pipeline;
                entry.pipelineKind = 'mr';
                entry.jobs = old.jobs;
                entry.jobsTerminal = old.jobsTerminal;
            }
        } else if (old !== undefined && old.kind === 'merged' && old.pipeline !== null) {
            // keep chasing / keep the finished main pipeline from last cycle
            entry.pipeline = old.pipeline;
            entry.pipelineKind = 'main';
            entry.mainState = 'found';
            entry.jobs = old.jobs;
            entry.jobsTerminal = old.jobsTerminal;
        }
        return entry;
    }

    // Open MRs: the latest MR pipeline (the list endpoint has no
    // head_pipeline). Merged MRs: the pipeline that ran on the target branch
    // for the merge commit, skipped once we already hold a terminal one.
    async _resolvePipeline(api, entry) {
        if (entry.kind === 'open') {
            await this._resolveOpenPipeline(api, entry);
            return;
        }

        if (!this._github && entry.pipeline !== null && TERMINAL_STATUSES.has(entry.pipeline.status)) {
            entry.mainState = 'found';
            return;
        }

        const mr = entry.mr;
        const sha = this._github
            ? mr.merge_commit_sha
            : mr.merge_commit_sha || mr.squash_commit_sha || mr.sha;
        if (!sha) {
            entry.mainState = 'none';
            return;
        }
        try {
            let pipes = await api.getTargetPipelines(entry.projectId, sha, mr.target_branch);
            if (!this._github && pipes.length === 0 && sha !== mr.sha) {
                // fast-forward merges: the target-branch pipeline may run on
                // the MR head sha instead of a dedicated merge commit
                pipes = await api.getTargetPipelines(entry.projectId, mr.sha, mr.target_branch);
            }
            pipes.sort((a, b) => b.id - a.id);
            const main = pipes.find(p => p.ref === mr.target_branch) ?? pipes[0] ?? null;
            if (main !== null) {
                this._setPipeline(entry, main, 'main');
                entry.mainState = 'found';
            } else {
                if (this._github)
                    this._setPipeline(entry, null, null);
                entry.mainState = 'waiting';
            }
        } catch (err) {
            if (this._github)
                entry.lookupError = err.message;
            entry.mainState = 'waiting';
        }
    }

    async _resolveOpenPipeline(api, entry) {
        let pipes;
        try {
            pipes = await api.getMergeRequestPipelines(entry.projectId, entry.iid, entry.mr);
        } catch (err) {
            if (this._github)
                entry.lookupError = err.message;
            return;
        }
        const pipeline = pipes.find(p => p.sha === entry.mr.sha) ?? pipes[0] ?? null;
        this._setPipeline(entry, pipeline, pipeline === null ? null : 'mr');
    }

    _setPipeline(entry, pipeline, kind) {
        const previous = entry.pipeline;
        if (previous?.id !== pipeline?.id || pipeline === null)
            entry.jobs = null;
        if (entry.jobs === null || previous?.status !== pipeline?.status ||
            previous?.terminal !== pipeline?.terminal)
            entry.jobsTerminal = false;
        entry.pipeline = pipeline;
        entry.pipelineKind = kind;
    }

    async _resolveJobs(api, entry) {
        if (entry.pipeline === null) {
            entry.jobs = null;
            return;
        }
        if (entry.jobs !== null && entry.jobsTerminal)
            return; // final job list already cached
        try {
            const jobs = await api.getJobs(entry.projectId, entry.pipeline.id, entry.pipeline);
            jobs.sort((a, b) => a.id - b.id); // creation order groups stages
            entry.jobs = jobs;
            entry.jobsTerminal = entry.pipeline.terminal ?? TERMINAL_STATUSES.has(entry.pipeline.status);
        } catch (err) {
            if (this._github)
                entry.lookupError ??= err.message;
            if (entry.jobs === null)
                entry.jobs = [];
        }
    }

    get data() {
        if (this._lastRefreshAt === 0)
            return null;
        const list = [...this._entries.values()].sort(compareEntries);
        const aggregate = this._lastError !== null
            ? 'error'
            : aggregateState(list.filter(e => !e.stale));
        return {
            entries: list,
            aggregate,
            error: this._lastError,
            refreshedAt: this._lastRefreshAt,
            configured: this._configured,
        };
    }

    _emit() {
        this._notifyTransitions();
        this.onUpdate?.(this.data);
    }

    _notifyTransitions() {
        const s = this._settings;
        const notifyFailure = s.get_boolean('notify-on-failure');
        const notifyCompletion = s.get_boolean('notify-on-completion');
        const requestType = this._github ? 'PR' : 'MR';
        const pipelineType = this._github ? 'Workflow' : 'Pipeline';

        for (const key of this._prevStatus.keys()) {
            if (!this._entries.has(key))
                this._prevStatus.delete(key);
        }

        for (const e of this._entries.values()) {
            const cur = {
                pipelineId: e.pipeline?.id ?? null,
                status: e.pipeline?.status ?? null,
                kind: e.kind,
            };
            const prev = this._prevStatus.get(e.key);
            this._prevStatus.set(e.key, cur);

            // first time we see this entry — just record the baseline
            if (prev === undefined)
                continue;
            if (cur.kind === 'merged' && prev.kind === 'open' && notifyCompletion) {
                this.onNotify?.(
                    `${requestType} merged: ${e.requestRef} ${e.title}`,
                    `${e.project} → watching the ${e.targetBranch} pipeline…`,
                    e.webUrl);
                continue;
            }

            if (cur.status === null)
                continue;
            const unchanged = cur.status === prev.status &&
                cur.pipelineId === prev.pipelineId;
            if (unchanged)
                continue;

            const where = e.pipelineKind === 'main'
                ? `${e.project} · ${e.targetBranch} pipeline`
                : `${e.project} · ${requestType} pipeline (${e.sourceBranch} → ${e.targetBranch})`;

            if (cur.status === 'failed') {
                if (!notifyFailure)
                    continue;
                const culprit = e.jobs?.find(j => j.status === 'failed');
                this.onNotify?.(
                    `${pipelineType} failed: ${e.requestRef} ${e.title}`,
                    culprit ? `${where}\nFirst failing job: ${culprit.name}` : where,
                    culprit?.web_url ?? e.pipeline.web_url);
            } else if (cur.status === 'success' &&
                       prev.status !== null && ACTIVE_STATUSES.has(prev.status)) {
                if (notifyCompletion)
                    this.onNotify?.(`${pipelineType} passed: ${e.requestRef} ${e.title}`, where, e.webUrl);
            }
        }
    }
}
