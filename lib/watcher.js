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
import {
    ACTIVE_STATUSES, TERMINAL_STATUSES, aggregateState, compareEntries, projectOf,
} from './common.js';
import {getTokenForHost, hostnameOf} from './netrc.js';

const DAY_MS = 24 * 3600 * 1000;

export class Watcher {
    constructor(settings) {
        this._settings = settings;
        this._api = null;
        this._apiHost = null;
        this._apiToken = null;

        this._entries = new Map();     // key -> entry (last good cycle)
        this._prevStatus = new Map();  // key -> {pipelineId, status, kind}
        this._configured = false;

        this._timeoutId = 0;
        this._inFlight = false;
        this._lastError = null;
        this._lastRefreshAt = 0;

        // hooks wired by the extension
        this.onUpdate = null;  // ({entries, aggregate, error, refreshedAt, configured})
        this.onNotify = null;  // (title, body, url)
    }

    start() {
        this._ensureApi();
        this._schedule(1);
    }

    stop() {
        if (this._timeoutId !== 0) {
            GLib.source_remove(this._timeoutId);
            this._timeoutId = 0;
        }
        this._api?.abort();
        this._api = null;
        this._inFlight = false;
    }

    // Called when any setting changed. Recreates the API client only when
    // host/token actually changed; re-arms the timer if idle.
    reconfigure() {
        this._ensureApi();
        if (this._timeoutId === 0 && !this._inFlight)
            this._schedule(1);
    }

    refreshNow() {
        if (this._inFlight)
            return;
        if (this._timeoutId !== 0) {
            GLib.source_remove(this._timeoutId);
            this._timeoutId = 0;
        }
        this._schedule(1);
    }

    _ensureApi() {
        const host = this._settings.get_string('host').trim();
        // ~/.netrc wins when it has an entry for the host — it is the
        // refreshed source of truth (PATs here expire daily by admin policy).
        // The settings token is only a fallback for hosts without an entry.
        // Re-resolved every tick so netrc refreshes apply without reloading.
        const netrcToken = getTokenForHost(hostnameOf(host));
        const explicit = this._settings.get_string('token').trim();
        const token = netrcToken !== null && netrcToken !== ''
            ? netrcToken
            : explicit;

        this._configured = token !== '';
        if (this._api !== null && host === this._apiHost && token === this._apiToken)
            return;
        this._api?.abort();
        this._apiHost = host;
        this._apiToken = token;
        this._api = new GitLabApi(host, token);
    }

    _schedule(delaySeconds = this._interval()) {
        if (this._timeoutId !== 0)
            GLib.source_remove(this._timeoutId);
        this._timeoutId = GLib.timeout_add_seconds(
            GLib.PRIORITY_DEFAULT, Math.max(1, Math.round(delaySeconds)), () => {
                this._timeoutId = 0;
                this._tick().catch(err =>
                    console.error(`[gitlab-mr-pipelines] tick failed: ${err.message}`));
                return GLib.SOURCE_REMOVE;
            });
    }

    _interval() {
        return Math.max(10, this._settings.get_int('poll-interval'));
    }

    async _tick() {
        if (this._inFlight)
            return;
        this._inFlight = true;
        try {
            this._ensureApi();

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

            const [openMrs, mergedRaw] = await Promise.all([
                this._api.getMergeRequests({
                    scope: 'created_by_me', state: 'opened',
                    order_by: 'updated_at', sort: 'desc', per_page: 50,
                }),
                days > 0
                    ? this._api.getMergeRequests({
                        scope: 'created_by_me', state: 'merged',
                        updated_after: cutoffIso,
                        order_by: 'updated_at', sort: 'desc', per_page: 50,
                    })
                    : Promise.resolve([]),
            ]);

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

            await Promise.all([...entries.values()].map(e => this._resolvePipeline(e)));
            await Promise.all([...entries.values()].map(e => this._resolveJobs(e)));

            this._entries = entries;
            this._lastError = null;
            this._lastRefreshAt = Date.now();
            this._emit();
        } catch (err) {
            // keep the last good data on screen, but surface the error
            this._lastError = err.message;
            this._lastRefreshAt = Date.now();
            this._emit();
            console.error(`[gitlab-mr-pipelines] refresh failed: ${err.message}`);
        } finally {
            this._inFlight = false;
            this._schedule();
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
        };

        if (kind === 'open') {
            // Carry the last known pipeline so a failed lookup this tick does
            // not blank the row; _resolvePipeline replaces it when it can.
            if (old !== undefined && old.kind === 'open' && old.pipeline !== null) {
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
    async _resolvePipeline(entry) {
        if (entry.kind === 'open') {
            await this._resolveOpenPipeline(entry);
            return;
        }

        if (entry.pipeline !== null && TERMINAL_STATUSES.has(entry.pipeline.status)) {
            entry.mainState = 'found';
            return;
        }

        const mr = entry.mr;
        const sha = mr.merge_commit_sha || mr.squash_commit_sha || mr.sha;
        if (!sha) {
            entry.mainState = 'none';
            return;
        }
        try {
            let pipes = await this._api.getPipelines(entry.projectId, {sha});
            if (pipes.length === 0 && sha !== mr.sha) {
                // fast-forward merges: the target-branch pipeline may run on
                // the MR head sha instead of a dedicated merge commit
                pipes = await this._api.getPipelines(entry.projectId, {sha: mr.sha});
            }
            pipes.sort((a, b) => b.id - a.id);
            const main = pipes.find(p => p.ref === mr.target_branch) ?? pipes[0] ?? null;
            if (main !== null) {
                entry.pipeline = main;
                entry.pipelineKind = 'main';
                entry.mainState = 'found';
            } else {
                entry.mainState = 'waiting';
            }
        } catch (err) {
            // transient failure — keep waiting, retry next cycle
            entry.mainState = 'waiting';
        }
    }

    async _resolveOpenPipeline(entry) {
        let pipes;
        try {
            pipes = await this._api.getMergeRequestPipelines(entry.projectId, entry.iid);
        } catch (err) {
            return; // transient — keep whatever _seed carried over
        }
        const p = pipes.find(x => x.sha === entry.mr.sha) ?? pipes[0] ?? null;
        if (p === null) {
            entry.pipeline = null;
            entry.pipelineKind = null;
            entry.jobs = null;
            return;
        }
        const prev = entry.pipeline;
        if (prev === null || prev.id !== p.id)
            entry.jobs = null;         // different pipeline: old jobs are wrong
        if (prev === null || prev.id !== p.id || prev.status !== p.status)
            entry.jobsTerminal = false; // retried or progressed: refetch jobs
        entry.pipeline = p;
        entry.pipelineKind = 'mr';
    }

    async _resolveJobs(entry) {
        if (entry.pipeline === null) {
            entry.jobs = null;
            return;
        }
        if (entry.jobs !== null && entry.jobsTerminal)
            return; // final job list already cached
        try {
            const jobs = await this._api.getJobs(entry.projectId, entry.pipeline.id);
            jobs.sort((a, b) => a.id - b.id); // creation order groups stages
            entry.jobs = jobs;
            entry.jobsTerminal = TERMINAL_STATUSES.has(entry.pipeline.status);
        } catch (err) {
            if (entry.jobs === null)
                entry.jobs = [];
        }
    }

    _emit() {
        const list = [...this._entries.values()].sort(compareEntries);
        this._notifyTransitions();
        const aggregate = this._lastError !== null
            ? 'error'
            : aggregateState(list.filter(e => !e.stale));
        this.onUpdate?.({
            entries: list,
            aggregate,
            error: this._lastError,
            refreshedAt: this._lastRefreshAt,
            configured: this._configured,
        });
    }

    _notifyTransitions() {
        const s = this._settings;
        const notifyFailure = s.get_boolean('notify-on-failure');
        const notifyCompletion = s.get_boolean('notify-on-completion');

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
            // forget entries that dropped out of the window
            for (const k of [...this._prevStatus.keys()]) {
                if (!this._entries.has(k))
                    this._prevStatus.delete(k);
            }

            if (cur.kind === 'merged' && prev.kind === 'open' && notifyCompletion) {
                this.onNotify?.(
                    `MR merged: !${e.iid} ${e.title}`,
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
                : `${e.project} · MR pipeline (${e.sourceBranch} → ${e.targetBranch})`;

            if (cur.status === 'failed') {
                if (!notifyFailure)
                    continue;
                const culprit = e.jobs?.find(j => j.status === 'failed');
                this.onNotify?.(
                    `Pipeline failed: !${e.iid} ${e.title}`,
                    culprit ? `${where}\nFirst failing job: ${culprit.name}` : where,
                    culprit?.web_url ?? e.pipeline.web_url);
            } else if (cur.status === 'success' &&
                       prev.status !== null && ACTIVE_STATUSES.has(prev.status)) {
                if (notifyCompletion)
                    this.onNotify?.(`Pipeline passed: !${e.iid} ${e.title}`, where, e.webUrl);
            }
        }
    }
}
