/*
 * Preferences dialog: GitLab URL + token, polling/watch window, notifications.
 */

import Adw from 'gi://Adw';
import Gio from 'gi://Gio';
import Gtk from 'gi://Gtk';

import {ExtensionPreferences} from 'resource:///org/gnome/Shell/Extensions/js/extensions/prefs.js';

import {GitLabApi} from './lib/api.js';
import {getTokenForHost, hostnameOf} from './lib/netrc.js';

export default class GitLabMrPipelinesPrefs extends ExtensionPreferences {
    fillPreferencesWindow(window) {
        fillWindow(window, this.getSettings());
    }
}

function fillWindow(window, settings) {
    const page = new Adw.PreferencesPage({
        title: 'GitLab MR Pipelines',
        icon_name: 'system-run-symbolic',
    });
    window.add(page);

    //
    // Connection
    //
    const connGroup = new Adw.PreferencesGroup({
        title: 'Connection',
        description: 'The ~/.netrc password for this host is used and re-read on every refresh (keep the file chmod 600). The token below is only a fallback when netrc has no entry.',
    });
    page.add(connGroup);

    const hostRow = new Adw.EntryRow({
        title: 'GitLab URL',
        text: settings.get_string('host'),
    });
    settings.bind('host', hostRow, 'text', Gio.SettingsBindFlags.DEFAULT);
    connGroup.add(hostRow);

    const tokenRow = new Adw.PasswordEntryRow({
        title: 'Access token (fallback — ~/.netrc takes precedence)',
        text: settings.get_string('token'),
    });
    settings.bind('token', tokenRow, 'text', Gio.SettingsBindFlags.DEFAULT);
    connGroup.add(tokenRow);

    const testRow = new Adw.ActionRow({
        title: 'Connection check',
        subtitle: 'Verifies the URL and token against the GitLab API.',
    });
    const testButton = new Gtk.Button({
        label: 'Test',
        valign: Gtk.Align.CENTER,
    });
    testButton.connect('clicked', () => {
        testButton.sensitive = false;

        const host = hostRow.get_text().trim();
        const explicit = tokenRow.get_text().trim();
        const netrcToken = getTokenForHost(hostnameOf(host));
        const usedNetrc = netrcToken !== null && netrcToken !== '';
        const token = usedNetrc ? netrcToken : explicit; // netrc takes precedence
        if (token === null || token === '') {
            window.add_toast(new Adw.Toast({
                title: 'No ~/.netrc entry for this host and no fallback token set',
            }));
            testButton.sensitive = true;
            return;
        }
        const via = usedNetrc ? ' (via ~/.netrc)' : '';

        const api = new GitLabApi(host, token);
        api.getUser()
            .then(user => {
                window.add_toast(new Adw.Toast({
                    title: `Logged in as ${user.name ?? user.username} (@${user.username})${via}`,
                }));
            })
            .catch(err => {
                window.add_toast(new Adw.Toast({title: `Failed: ${err.message}`}));
            })
            .finally(() => {
                api.abort();
                testButton.sensitive = true;
            });
    });
    testRow.add_suffix(testButton);
    connGroup.add(testRow);

    //
    // Watching
    //
    const watchGroup = new Adw.PreferencesGroup({title: 'Watching'});
    page.add(watchGroup);

    const intervalRow = new Adw.SpinRow({
        title: 'Refresh every',
        subtitle: 'Seconds between GitLab API polls',
        adjustment: new Gtk.Adjustment({
            lower: 10, upper: 3600,
            step_increment: 5, page_increment: 60,
            value: settings.get_int('poll-interval'),
        }),
    });
    settings.bind('poll-interval', intervalRow, 'value', Gio.SettingsBindFlags.DEFAULT);
    watchGroup.add(intervalRow);

    const windowRow = new Adw.SpinRow({
        title: 'Keep tracking merged MRs for',
        subtitle: 'Days after merge (includes watching the target-branch pipeline)',
        adjustment: new Gtk.Adjustment({
            lower: 0, upper: 90,
            step_increment: 1, page_increment: 7,
            value: settings.get_int('merged-window-days'),
        }),
    });
    settings.bind('merged-window-days', windowRow, 'value', Gio.SettingsBindFlags.DEFAULT);
    watchGroup.add(windowRow);

    const staleRow = new Adw.SpinRow({
        title: 'Fold away open MRs idle for',
        subtitle: 'Days without updates; they stop driving the top-bar icon (0 = never)',
        adjustment: new Gtk.Adjustment({
            lower: 0, upper: 365,
            step_increment: 1, page_increment: 7,
            value: settings.get_int('stale-after-days'),
        }),
    });
    settings.bind('stale-after-days', staleRow, 'value', Gio.SettingsBindFlags.DEFAULT);
    watchGroup.add(staleRow);

    //
    // Top bar
    //
    const panelGroup = new Adw.PreferencesGroup({title: 'Top bar'});
    page.add(panelGroup);

    const countRow = new Adw.SwitchRow({
        title: 'Show count next to the icon',
        subtitle: 'How many MRs are failing or running, e.g. ✕ 2',
    });
    settings.bind('show-panel-count', countRow, 'active', Gio.SettingsBindFlags.DEFAULT);
    panelGroup.add(countRow);

    //
    // Notifications
    //
    const notifGroup = new Adw.PreferencesGroup({title: 'Notifications'});
    page.add(notifGroup);

    const failureRow = new Adw.SwitchRow({
        title: 'Pipeline failed',
        subtitle: 'A watched MR or post-merge pipeline turned red',
    });
    settings.bind('notify-on-failure', failureRow, 'active', Gio.SettingsBindFlags.DEFAULT);
    notifGroup.add(failureRow);

    const completionRow = new Adw.SwitchRow({
        title: 'Pipeline finished / MR merged',
        subtitle: 'A running pipeline turned green, or an MR got merged',
    });
    settings.bind('notify-on-completion', completionRow, 'active', Gio.SettingsBindFlags.DEFAULT);
    notifGroup.add(completionRow);
}
