# CI Pipelines for GNOME Shell

Watch GitLab CI and GitHub Actions from the GNOME top bar. The popup has a
tab for each profile. Expand a merge or pull request to see jobs and open
their logs. The top bar and notifications follow the selected profile.

![CI Pipelines popup showing three profile tabs and the jobs for a GitHub pull request](docs/screenshots/profiles.png)

The screenshot uses sample requests and jobs.

## Install

The extension targets GNOME Shell 48, 49, and 50. Authenticate with
`gh auth login` before cloning the private repository.

```sh
gh repo clone MKmasterg/gnome-shell-extension-ci-pipelines
cd gnome-shell-extension-ci-pipelines
./install.sh
```

On Wayland, log out and back in after installation.

## Profiles

Open the gear menu and choose **Add Profile**. Pick a service, enter its URL,
and choose a credential source. Set **Author username** to follow another
user whose requests your token can see. Leave it blank to follow your own
requests. Use **Test** to check the connection, then save the profile.

- **GitLab** uses a token with `read_api` scope.
- **GitHub** uses `https://github.com` or your GitHub Enterprise URL. For a
  fine-grained token, grant **Pull requests: Read** and **Actions: Read** on
  the repositories you want to watch.
- **Credential source** can be an access token, `~/.netrc`, or `~/.netrc` with a
  fallback token. For different accounts on the same host, use a token on
  each profile. The file lookup uses the hostname.

The existing GitLab connection opens as your first profile after an upgrade.
The extension rereads `~/.netrc` on each refresh. `NETRC` overrides the
file path.

## Preferences

| Setting | Default | Meaning |
|---|---|---|
| Refresh every | 30 s | Minimum time between automatic refreshes. GitHub may wait longer to stay within API limits. |
| Keep tracking merged requests for | 7 days | How long merged requests and their target-branch runs stay on the list |
| Show count next to the icon | on | `✕ 2` instead of a bare `✕` in the top bar |
| Fold away open requests idle for | 14 days | Stale open requests collapse into one row and stop driving the top-bar icon (0 = never) |
| Notifications | on | Failure + completion + merge events |

## What the panel watches

On GitLab, an open merge request shows its latest pipeline. A merged request
shows the target-branch pipeline for its merge commit.

On GitHub, an open pull request shows the latest matching run per workflow.
This includes pull request runs in the base repository and branch push runs
for pull requests opened within the same repository. A merged pull request
shows target-branch push workflows on its merge commit. Runs triggered
solely by a push inside a fork can be viewed in that fork's Actions tab.

## Debugging

```sh
journalctl --user -f /usr/bin/gnome-shell | grep gitlab-mr-pipelines
gjs -m tools/test-netrc.js
gjs -m tools/test-github.js
./tools/smoke.sh   # live GitLab API check
```

## Build a ZIP

```sh
gnome-extensions pack --extra-source=lib --extra-source=icons .
```

The bundle is written to `gitlab-mr-pipelines@salehmollazadeh.shell-extension.zip`.
