# GitLab MR Pipelines (GNOME Shell extension)

Top-bar indicator for the CI status of your recent GitLab merge requests.

- **Top bar** — one status glyph for everything (✕ failing, ▶ running,
  … pending, ✓ passed, merge-request glyph when idle) plus a count of how many
  MRs need you (`✕ 2`); toggle the count in settings
- **Popup** — header with a live summary (`1 failing · 2 running · 5 passed ·
  updated 12s ago`) and refresh / settings buttons, then one two-line card per
  MR, failing first:
  - title + a GitLab-style **mini pipeline graph** (one glyph per stage)
  - project `!iid`, the status in words (`failed: unit-tests +1`,
    `running 4/9`, `ready to merge`, `conflicts`), age, and pipeline duration
  - click a card to expand it in place: quick actions (open MR, open
    pipeline, copy branch), then stages — green stages fold into one line,
    failing / running stages list their jobs; click a job to open its log
- Noise control: open MRs idle longer than the stale window, and merged MRs
  whose target-branch pipeline passed, fold into one collapsible row each
- **Open MRs** — the MR's latest pipeline
- **Merged MRs** — follows the pipeline that ran on the target branch (`main`)
  for your merge commit until it succeeds or fails, so you notice when main
  goes red because of you
- **Notifications** when a watched pipeline fails or finishes, and when an MR
  gets merged — click one (or its *Open* button) to jump to the failing job /
  the MR

## Install

The extension targets GNOME Shell 48, 49, and 50. Authenticate with
`gh auth login` before cloning the private repository.

```sh
gh repo clone MKmasterg/gnome-shell-extension-gitlab-mr-pipelines
cd gnome-shell-extension-gitlab-mr-pipelines
./install.sh
```

On Wayland, log out and back in after installation.

## Connect to GitLab

**Token** — precedence:

1. **`~/.netrc`** (preferred, nothing to paste): an entry for your GitLab host,
   chmod 600 — this is the live source of truth here, since instance policy
   expires PATs daily:

   ```
   machine git.divar.cloud
   login anything
   password glpat-…    # PAT with read_api scope
   ```

2. **Settings dialog** (fallback): used only when netrc has no entry for the
   host — e.g. pointing the extension at another GitLab.

A `default` netrc entry is honored as fallback, `macdef` blocks are skipped,
and `$NETRC` can point at another file. netrc is re-read every poll, so a
token refresh applies within one interval — no reload, no relogin.

## Preferences

| Setting | Default | Meaning |
|---|---|---|
| GitLab URL | `https://git.divar.cloud` | Any GitLab instance |
| Refresh every | 30 s | API poll interval |
| Keep tracking merged MRs for | 7 days | How long merged MRs (and their post-merge pipelines) stay on the list |
| Show count next to the icon | on | `✕ 2` instead of a bare `✕` in the top bar |
| Fold away open MRs idle for | 14 days | Stale open MRs collapse into one row and stop driving the top-bar icon (0 = never) |
| Notifications | on | Failure + completion + merge events |

## How it maps to the GitLab API

- Open MRs: `GET /merge_requests?scope=created_by_me&state=opened`, pipeline
  from `GET /projects/:id/merge_requests/:iid/pipelines` (newest whose sha is
  the MR head — the list endpoint does *not* embed `head_pipeline`), jobs from
  `GET /projects/:id/pipelines/:pid/jobs`
- Merged MRs: `GET /merge_requests?scope=created_by_me&state=merged&updated_after=…`,
  then `GET /projects/:id/pipelines?sha=<merge_commit_sha>` preferring
  `ref == target_branch` (falls back to the MR head sha for fast-forward merges)
- Auth is `Authorization: Bearer` (works for PATs and OAuth tokens alike);
  token resolution: `~/.netrc` password for the host → settings token
- Job lists are cached once a pipeline is terminal; only running pipelines are
  re-polled for jobs

## Debugging

```sh
journalctl --user -f /usr/bin/gnome-shell | grep gitlab-mr-pipelines
./tools/smoke.sh   # exercises the API layer standalone with glab's token
```

## Build a ZIP

```sh
gnome-extensions pack --extra-source=lib --extra-source=icons .
```

The bundle is written to `gitlab-mr-pipelines@salehmollazadeh.shell-extension.zip`.
