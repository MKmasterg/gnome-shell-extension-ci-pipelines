/*
 * Minimal async REST client for GitLab (libsoup 3).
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

export class GitLabApi {
    constructor(baseUrl, token) {
        this._baseUrl = (baseUrl ?? '').trim().replace(/\/+$/, '');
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

    _request(path, params = {}) {
        return new Promise((resolve, reject) => {
            if (this._baseUrl === '' || this._token === '') {
                reject(new Error('GitLab URL or token is not configured'));
                return;
            }

            const query = buildQuery(params);
            const url = `${this._baseUrl}/api/v4${path}${query ? `?${query}` : ''}`;

            const msg = Soup.Message.new('GET', url);
            if (msg === null) {
                reject(new Error(`Invalid GitLab URL: ${url}`));
                return;
            }
            msg.request_headers.append('Authorization', `Bearer ${this._token}`);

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
                            reject(new Error(
                                `GitLab API ${status}: ${String(detail).slice(0, 200)}`));
                            return;
                        }
                        resolve(JSON.parse(body));
                    } catch (err) {
                        reject(err instanceof GLib.Error ? new Error(err.message) : err);
                    }
                });
        });
    }

    getUser() {
        return this._request('/user');
    }

    getMergeRequests(params) {
        return this._request('/merge_requests', params);
    }

    getPipelines(projectId, params) {
        return this._request(`/projects/${projectId}/pipelines`, params);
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

    abort() {
        if (this._session !== null) {
            this._session.abort();
            this._session = null;
        }
    }
}
