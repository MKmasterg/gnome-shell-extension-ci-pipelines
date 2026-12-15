/*
 * Async REST transport and GitLab API client (libsoup 3).
 *
 * Uses "Authorization: Bearer" exclusively: GitLab accepts personal access
 * tokens as Bearer tokens, and it is the only header that also works for
 * OAuth tokens (e.g. the ones glab stores when you log in via browser).
 */

import Soup from 'gi://Soup';
import GLib from 'gi://GLib';

function buildQuery(params) {
    const parts = [];
    for (const [k, v] of Object.entries(params)) {
        if (v !== undefined && v !== null && v !== '')
            parts.push(`${encodeURIComponent(k)}=${encodeURIComponent(String(v))}`);
    }
    return parts.join('&');
}

export class RestApi {
    constructor(providerLabel, apiBaseUrl, token, headers = {}) {
        this._providerLabel = providerLabel;
        this._baseUrl = apiBaseUrl;
        this._headers = headers;
        this._aborted = false;
        this._retryAt = 0;
        this.requestCount = 0;
        this._token = (token ?? '').trim();
        this._session = null;
    }

    get session() {
        if (this._session === null) {
            // timeout & max_conns are construct properties in libsoup 3
            this._session = new Soup.Session({timeout: 20, max_conns: 8});
        }
        return this._session;
    }

    get retryAfterMs() {
        return Math.max(0, this._retryAt - Date.now());
    }

    _request(path, params = {}) {
        return new Promise((resolve, reject) => {
            if (this._aborted) {
                reject(new Error('Request canceled'));
                return;
            }

            if (this.retryAfterMs > 0) {
                reject(new Error(`${this._providerLabel} API rate limit reached`));
                return;
            }

            if (!this._baseUrl || this._token === '') {
                reject(new Error(`${this._providerLabel} URL or token is not configured`));
                return;
            }

            const query = buildQuery(params);
            const url = `${this._baseUrl}${path}${query ? `?${query}` : ''}`;

            const msg = Soup.Message.new('GET', url);
            if (msg === null) {
                reject(new Error(`Invalid ${this._providerLabel} URL`));
                return;
            }
            msg.request_headers.append('Authorization', `Bearer ${this._token}`);
            for (const [name, value] of Object.entries(this._headers))
                msg.request_headers.append(name, value);

            this.requestCount++;
            this.session.send_and_read_async(
                msg, GLib.PRIORITY_DEFAULT, null,
                (sess, res) => {
                    try {
                        const bytes = sess.send_and_read_finish(res);
                        const body = new TextDecoder().decode(bytes.get_data());
                        const status = msg.get_status();
                        if (status === 401) {
                            reject(new Error(
                                'Unauthorized (401) — token missing or expired. ' +
                                'Check the extension settings or your ~/.netrc entry.'));
                            return;
                        }
                        if (status !== Soup.Status.OK) {
                            let detail = body;
                            try {
                                detail = JSON.parse(body).message ?? body;
                            } catch {
                                // body was not JSON — keep as is
                            }
                            this._recordRateLimit(msg, status, detail);
                            reject(new Error(
                                `${this._providerLabel} API ${status}: ${String(detail).slice(0, 200)}`));
                            return;
                        }
                        resolve(JSON.parse(body));
                    } catch (err) {
                        reject(err instanceof GLib.Error ? new Error(err.message) : err);
                    }
                });
        });
    }

    _recordRateLimit(msg, status, detail) {
        const headers = msg.response_headers;
        const remaining = headers.get_one('X-RateLimit-Remaining');
        const retryAfter = headers.get_one('Retry-After');
        if (status !== 429 && (status !== 403 ||
            (remaining !== '0' && retryAfter === null && !/rate limit/i.test(String(detail)))))
            return;

        const now = Date.now();
        const delay = /^\d+$/.test(retryAfter ?? '') ? Number(retryAfter) * 1000
            : Math.max(0, Date.parse(retryAfter) - now) || 0;
        const resetAt = remaining === '0' ? Number(headers.get_one('X-RateLimit-Reset')) * 1000 : 0;
        this._retryAt = Math.max(this._retryAt, now + (delay || 60_000), resetAt || 0);
    }

    getUser() {
        return this._request('/user');
    }

    abort() {
        this._aborted = true;
        this._session?.abort();
        this._session = null;
    }
}

export class GitLabApi extends RestApi {
    constructor(baseUrl, token) {
        const host = (baseUrl ?? '').trim().replace(/\/+$/, '');
        super('GitLab', host === '' ? '' : `${host}/api/v4`, token);
    }

    getMergeRequests(params) {
        return this._request('/merge_requests', params);
    }

    getPipelines(projectId, params) {
        return this._request(`/projects/${projectId}/pipelines`, params);
    }

    getTargetPipelines(projectId, sha) {
        return this.getPipelines(projectId, {sha});
    }

    // Newest first. The MR list endpoint does not embed head_pipeline, so
    // this is how open MRs get their pipeline.
    getMergeRequestPipelines(projectId, iid) {
        return this._request(
            `/projects/${projectId}/merge_requests/${iid}/pipelines`, {per_page: 5});
    }

    getJobs(projectId, pipelineId) {
        return this._request(
            `/projects/${projectId}/pipelines/${pipelineId}/jobs`, {per_page: 100});
    }
}
