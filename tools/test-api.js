/*
 * Standalone smoke test for the extension's API layer against a real GitLab.
 *
 *   GLP_HOST=https://git.divar.cloud GLP_TOKEN=… gjs -m tools/test-api.js
 * or just run tools/smoke.sh (pulls the glab keyring token).
 */

import GLib from 'gi://GLib';

import {GitLabApi} from '../lib/api.js';
import {getTokenForHost, hostnameOf} from '../lib/netrc.js';

const host = GLib.getenv('GLP_HOST') ?? 'https://git.divar.cloud';
// GLP_TOKEN if given, otherwise ~/.netrc for the host
const token = GLib.getenv('GLP_TOKEN') ?? getTokenForHost(hostnameOf(host));

const loop = new GLib.MainLoop(null, false);

function main() {
    if (!token)
        throw new Error('No token: set GLP_TOKEN or add a ~/.netrc entry for the host');
    const source = GLib.getenv('GLP_TOKEN') !== null ? 'GLP_TOKEN' : '~/.netrc';

    const api = new GitLabApi(host, token);

    return (async () => {
        const user = await api.getUser();
        print(`✓ authenticated as ${user.username} @ ${host} (token from ${source})`);

        const open = await api.getMergeRequests({
            scope: 'created_by_me', state: 'opened',
            order_by: 'updated_at', sort: 'desc', per_page: 10,
        });
        print(`✓ ${open.length} open MR(s)`);
        for (const mr of open.slice(0, 5)) {
            const p = mr.head_pipeline;
            print(`  !${mr.iid} ${mr.title.slice(0, 50)}` +
                ` — ${p ? `${p.status} (#${p.id}, ${p.ref})` : 'no pipeline'}`);
            if (p) {
                const jobs = await api.getJobs(mr.project_id, p.id);
                print(`    jobs: ${jobs.map(j => `${j.name}:${j.status}`).join(', ')}`);
            }
        }

        const merged = await api.getMergeRequests({
            scope: 'created_by_me', state: 'merged',
            updated_after: new Date(Date.now() - 7 * 86400e3).toISOString(),
            order_by: 'updated_at', sort: 'desc', per_page: 5,
        });
        print(`✓ ${merged.length} MR(s) merged in the last 7 days`);
        for (const mr of merged.slice(0, 3)) {
            const sha = mr.merge_commit_sha || mr.squash_commit_sha || mr.sha;
            const pipes = await api.getPipelines(mr.project_id, {sha});
            const main = pipes.find(p => p.ref === mr.target_branch) ?? pipes[0];
            print(`  !${mr.iid} → ${mr.target_branch}: ` +
                `${main ? `${main.status} (#${main.id})` : 'no pipeline yet'}`);
        }
    })().finally(() => api.abort());
}

main()
    .then(() => loop.quit())
    .catch(err => {
        printerr(`✗ ${err.message}`);
        loop.quit();
    });
loop.run();
