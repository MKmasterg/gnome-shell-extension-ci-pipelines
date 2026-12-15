/*
 * Shared status taxonomy, sorting and small formatting helpers.
 */

// Pipeline statuses that can still change on their own.
export const ACTIVE_STATUSES = new Set([
    'created', 'waiting_for_resource', 'preparing', 'pending',
    'running', 'scheduled',
]);

// Statuses a pipeline will not leave without human action
// ('manual' can be triggered, but will not progress by itself).
export const TERMINAL_STATUSES = new Set([
    'success', 'failed', 'canceled', 'skipped', 'manual',
]);

// Fake statuses used for entries that have no pipeline (yet).
//   'waiting-main' — merged MR whose target-branch pipeline has not been created
//   'none'         — open MR without a pipeline
export function entryStatus(entry) {
    if (entry.pipeline)
        return entry.pipeline.status;
    if (entry.kind === 'merged')
        return entry.mainState === 'waiting' ? 'waiting-main' : 'none';
    return 'none';
}

// Lower value = more attention. Used for entry ordering and the panel icon.
const STATUS_PRIORITY = {
    failed: 0,
    running: 1,
    pending: 2, created: 2, preparing: 2, waiting_for_resource: 2, scheduled: 2,
    'waiting-main': 3,
    manual: 4,
    success: 5, canceled: 5, skipped: 5,
    none: 6,
};

export function statusPriority(status) {
    return STATUS_PRIORITY[status] ?? 6;
}

export function compareEntries(a, b) {
    const d = statusPriority(entryStatus(a)) - statusPriority(entryStatus(b));
    return d !== 0 ? d : b.updatedAt - a.updatedAt;
}

// Panel-level bucket for a single status (priority index -> state).
const PANEL_STATES = ['failed', 'running', 'pending', 'pending', 'idle', 'success', 'idle'];

export function panelState(status) {
    return PANEL_STATES[statusPriority(status)] ?? 'idle';
}

// One panel state for everything being watched.
export function aggregateState(entries) {
    let best = 6;
    for (const e of entries)
        best = Math.min(best, statusPriority(entryStatus(e)));
    return PANEL_STATES[best];
}

// {failed, running, pending, success, idle} -> number of entries
export function countByState(entries) {
    const counts = {failed: 0, running: 0, pending: 0, success: 0, idle: 0};
    for (const e of entries) {
        const status = entryStatus(e);
        const state = panelState(status);
        // canceled/skipped share success's priority but are not "passed"
        counts[state === 'success' && status !== 'success' ? 'idle' : state]++;
    }
    return counts;
}

// Every icon here must exist in Adwaita for all supported shell versions
// (emblem-synchronizing / appointment were dropped and render blank).
const STATUS_META = {
    success: {icon: 'object-select-symbolic', color: 'success', label: 'passed'},
    failed: {icon: 'window-close-symbolic', color: 'failed', label: 'failed'},
    warning: {icon: 'dialog-warning-symbolic', color: 'canceled', label: 'failed (allowed)'},
    canceled: {icon: 'media-playback-stop-symbolic', color: 'canceled', label: 'canceled'},
    skipped: {icon: 'media-skip-forward-symbolic', color: 'muted', label: 'skipped'},
    running: {icon: 'media-playback-start-symbolic', color: 'running', label: 'running'},
    pending: {icon: 'content-loading-symbolic', color: 'pending', label: 'pending'},
    created: {icon: 'content-loading-symbolic', color: 'pending', label: 'created'},
    preparing: {icon: 'content-loading-symbolic', color: 'pending', label: 'preparing'},
    waiting_for_resource: {icon: 'content-loading-symbolic', color: 'pending', label: 'waiting for runner'},
    scheduled: {icon: 'task-due-symbolic', color: 'pending', label: 'scheduled'},
    manual: {icon: 'system-run-symbolic', color: 'manual', label: 'manual'},
    'waiting-main': {icon: 'task-due-symbolic', color: 'muted', label: 'waiting for pipeline'},
    none: {icon: 'radio-symbolic', color: 'muted', label: 'no pipeline'},
};

export function statusMeta(status) {
    return STATUS_META[status] ?? STATUS_META.none;
}

export function formatDuration(seconds) {
    if (seconds === null || seconds === undefined || Number.isNaN(seconds))
        return '';
    const s = Math.round(seconds);
    if (s < 60)
        return `${s}s`;
    const m = Math.floor(s / 60);
    if (m < 60)
        return `${m}m${String(s % 60).padStart(2, '0')}s`;
    return `${Math.floor(m / 60)}h${String(m % 60).padStart(2, '0')}m`;
}

export function truncate(text, max) {
    return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

// 'divar/post-quality/spammers!154' → 'divar/post-quality/spammers'
export function projectOf(mr) {
    if (mr.references?.full)
        return mr.references.full.replace(/!\d+$/, '');
    return mr.web_url.split('/-/')[0].replace(/^https?:\/\//, '');
}

// Effective status of one job: an allowed failure is a warning, not a red X.
export function jobStatus(job) {
    return job.status === 'failed' && job.allow_failure ? 'warning' : job.status;
}

const PENDINGISH = new Set(['pending', 'created', 'preparing', 'waiting_for_resource', 'scheduled']);

// Stage rollup, same precedence GitLab's mini pipeline graph uses.
function rollup(statuses) {
    if (statuses.includes('failed'))
        return 'failed';
    if (statuses.includes('running'))
        return 'running';
    if (statuses.some(s => PENDINGISH.has(s)))
        return 'pending';
    if (statuses.includes('canceled'))
        return 'canceled';
    if (statuses.every(s => s === 'skipped'))
        return 'skipped';
    if (statuses.every(s => s === 'manual' || s === 'skipped'))
        return 'manual';
    if (statuses.includes('warning'))
        return 'warning';
    return 'success';
}

// Jobs (sorted by id) -> [{name, status, jobs}] in pipeline order.
export function groupStages(jobs) {
    const stages = [];
    const byName = new Map();
    for (const job of jobs ?? []) {
        let stage = byName.get(job.stage);
        if (stage === undefined) {
            stage = {name: job.stage, status: 'success', jobs: []};
            byName.set(job.stage, stage);
            stages.push(stage);
        }
        stage.jobs.push(job);
    }
    for (const stage of stages)
        stage.status = rollup(stage.jobs.map(jobStatus));
    return stages;
}

// Wall-clock span of a pipeline from its jobs; running pipelines count to now.
export function pipelineElapsed(jobs, nowMs = Date.now()) {
    let start = Infinity;
    let end = 0;
    let open = false;
    for (const j of jobs ?? []) {
        const s = Date.parse(j.started_at);
        if (!Number.isNaN(s))
            start = Math.min(start, s);
        const f = Date.parse(j.finished_at);
        if (!Number.isNaN(f))
            end = Math.max(end, f);
        else if (!Number.isNaN(s))
            open = true;
    }
    if (start === Infinity)
        return null;
    return ((open ? nowMs : end) - start) / 1000;
}

// Seconds a job has been running; GitLab's `duration` is frozen at fetch time.
export function jobElapsed(job, nowMs = Date.now()) {
    if (job.status === 'running' && job.started_at) {
        const s = Date.parse(job.started_at);
        if (!Number.isNaN(s))
            return (nowMs - s) / 1000;
    }
    return job.duration;
}

export function relativeTime(ms, nowMs = Date.now()) {
    if (!ms)
        return '';
    const s = Math.max(0, Math.round((nowMs - ms) / 1000));
    if (s < 10)
        return 'just now';
    if (s < 60)
        return `${s}s ago`;
    const m = Math.floor(s / 60);
    if (m < 60)
        return `${m}m ago`;
    const h = Math.floor(m / 60);
    if (h < 24)
        return `${h}h ago`;
    return `${Math.floor(h / 24)}d ago`;
}

// 'divar/post-quality/spammers' -> 'post-quality/spammers'
export function shortProject(path) {
    const parts = path.split('/');
    return parts.length > 2 ? parts.slice(-2).join('/') : path;
}
