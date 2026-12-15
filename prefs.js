import Adw from 'gi://Adw';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Gtk from 'gi://Gtk';

import {ExtensionPreferences} from 'resource:///org/gnome/Shell/Extensions/js/extensions/prefs.js';

import {GitLabApi} from './lib/api.js';
import {GitHubApi} from './lib/github.js';
import {getProfiles, newProfile, resolveToken, saveProfiles} from './lib/profiles.js';

const PROVIDERS = [
    {id: 'gitlab', name: 'GitLab', host: 'https://gitlab.com'},
    {id: 'github', name: 'GitHub', host: 'https://github.com'},
];

const CREDENTIALS = [
    {id: 'token', name: 'Access token'},
    {id: 'netrc', name: '~/.netrc'},
    {id: 'netrc-or-token', name: '~/.netrc with token fallback'},
];

export default class PipelineProfilesPrefs extends ExtensionPreferences {
    fillPreferencesWindow(window) {
        fillWindow(window, this.getSettings());
    }
}

function addProfiles(window, page, settings) {
    const addButton = new Gtk.Button({label: 'Add Profile', valign: Gtk.Align.CENTER});
    const group = new Adw.PreferencesGroup({
        title: 'Profiles',
        header_suffix: addButton,
    });
    page.add(group);

    let rows = [];
    function renderProfiles() {
        for (const row of rows)
            group.remove(row);
        rows = getProfiles(settings).map(profile => {
            const provider = PROVIDERS.find(option => option.id === profile.provider);
            const author = profile.username ? `@${profile.username}` : 'Connected account';
            const row = new Adw.ActionRow({
                title: profile.name,
                subtitle: `${provider.name} · ${author} · ${profile.host}`,
                use_markup: false,
            });
            const editButton = new Gtk.Button({label: 'Edit…', valign: Gtk.Align.CENTER});
            editButton.connect('clicked', () => editProfile(window, settings, profile, true, renderProfiles));
            row.add_suffix(editButton);
            row.activatable_widget = editButton;
            group.add(row);
            return row;
        });
        group.description = rows.length === 0
            ? 'Add a GitLab or GitHub profile to start watching pipelines.'
            : '';
    }

    addButton.connect('clicked', () => editProfile(window, settings, newProfile(), false, renderProfiles));
    renderProfiles();
}

function optionRow(title, options, id) {
    return new Adw.ComboRow({
        title,
        model: Gtk.StringList.new(options.map(option => option.name)),
        selected: options.findIndex(option => option.id === id),
    });
}

function validHost({host, provider}) {
    try {
        const uri = GLib.Uri.parse(host, GLib.UriFlags.NONE);
        const scheme = uri.get_scheme();
        if (!uri.get_host() || uri.get_userinfo() !== null ||
            uri.get_query() !== null || uri.get_fragment() !== null)
            return false;
        if (provider === 'github')
            return scheme === 'https' && ['', '/api/v3'].includes(uri.get_path());
        return scheme === 'https' || scheme === 'http';
    } catch {
        return false;
    }
}

function editProfile(window, settings, profile, editing, onSaved) {
    const dialog = new Adw.PreferencesDialog({
        title: editing ? 'Edit Profile' : 'Add Profile',
        search_enabled: false,
        content_width: 520,
        content_height: 580,
    });
    const page = new Adw.PreferencesPage();
    dialog.add(page);

    const connection = new Adw.PreferencesGroup({title: 'Connection'});
    const provider = optionRow('Service', PROVIDERS, profile.provider);
    const name = new Adw.EntryRow({title: 'Profile name', text: profile.name});
    const host = new Adw.EntryRow({title: 'Service URL', text: profile.host});
    const credential = optionRow('Credential source', CREDENTIALS, profile.credential);
    const token = new Adw.PasswordEntryRow({
        title: 'Access token',
        text: profile.token,
        visible: profile.credential !== 'netrc',
    });
    for (const row of [provider, name, host, credential, token])
        connection.add(row);
    page.add(connection);

    const author = new Adw.EntryRow({title: 'Author username (optional)', text: profile.username});
    const watching = new Adw.PreferencesGroup({
        title: 'Watched account',
        description: 'Leave the author blank to watch requests from the connected account.',
    });
    watching.add(author);
    page.add(watching);

    let previousProvider = PROVIDERS[provider.selected];
    provider.connect('notify::selected', () => {
        const selected = PROVIDERS[provider.selected];
        if (name.text === previousProvider.name)
            name.text = selected.name;
        host.text = selected.host;
        token.text = '';
        previousProvider = selected;
    });
    credential.connect('notify::selected', () => {
        token.visible = CREDENTIALS[credential.selected].id !== 'netrc';
    });

    const readDraft = () => ({
        id: profile.id,
        name: name.text.trim(),
        provider: PROVIDERS[provider.selected].id,
        host: host.text.trim().replace(/\/+$/, ''),
        username: author.text.trim().replace(/^@/, ''),
        credential: CREDENTIALS[credential.selected].id,
        token: token.text.trim(),
    });
    const toast = title => dialog.add_toast(new Adw.Toast({title}));

    const testRow = new Adw.ActionRow({
        title: 'Connection check',
        subtitle: 'Verifies the URL and credentials.',
    });
    const testButton = new Gtk.Button({label: 'Test', valign: Gtk.Align.CENTER});
    testRow.add_suffix(testButton);
    connection.add(testRow);

    let testingApi = null;
    dialog.connect('closed', () => {
        testingApi?.abort();
        testingApi = null;
    });
    testButton.connect('clicked', async () => {
        const draft = readDraft();
        if (!validHost(draft)) {
            toast('Enter a valid service URL.');
            return;
        }
        const resolvedToken = resolveToken(draft);
        if (resolvedToken === '') {
            toast('No access token found for the selected credential source.');
            return;
        }

        testButton.sensitive = false;
        testButton.label = 'Testing…';
        let api;
        const showResult = message => {
            if (testingApi !== api)
                return;
            const current = readDraft();
            if (draft.provider === current.provider && draft.host === current.host &&
                draft.credential === current.credential && draft.token === current.token)
                toast(message);
        };
        try {
            api = draft.provider === 'github'
                ? new GitHubApi(draft.host, resolvedToken)
                : new GitLabApi(draft.host, resolvedToken);
            testingApi = api;
            const user = await api.getUser();
            showResult(`Connected as @${user.login ?? user.username}`);
        } catch (err) {
            if (api === undefined)
                toast(err.message);
            else
                showResult(err.message);
        } finally {
            if (testingApi === api || api === undefined) {
                api?.abort();
                testingApi = null;
                testButton.label = 'Test';
                testButton.sensitive = true;
            }
        }
    });

    const actions = new Adw.PreferencesGroup();
    const save = new Adw.ButtonRow({title: 'Save Profile', css_classes: ['suggested-action']});
    save.connect('activated', () => {
        const draft = readDraft();
        if (draft.name === '' || !validHost(draft)) {
            toast('Enter a profile name and a valid service URL.');
            return;
        }
        const profiles = getProfiles(settings);
        try {
            saveProfiles(settings, editing
                ? profiles.map(item => item.id === draft.id ? draft : item)
                : [...profiles, draft]);
        } catch (err) {
            toast(err.message);
            return;
        }
        dialog.close();
        onSaved();
    });
    actions.add(save);
    if (editing) {
        const remove = new Adw.ButtonRow({title: 'Remove Profile', css_classes: ['destructive-action']});
        remove.connect('activated', () => {
            const confirm = new Adw.AlertDialog({
                heading: 'Remove this profile?',
                body: 'Its connection settings will be removed.',
            });
            confirm.add_response('cancel', 'Cancel');
            confirm.add_response('remove', 'Remove');
            confirm.set_response_appearance('remove', Adw.ResponseAppearance.DESTRUCTIVE);
            confirm.set_close_response('cancel');
            confirm.set_default_response('cancel');
            confirm.connect('response::remove', () => {
                try {
                    saveProfiles(settings, getProfiles(settings).filter(item => item.id !== profile.id));
                } catch (err) {
                    toast(err.message);
                    return;
                }
                dialog.close();
                onSaved();
            });
            confirm.present(dialog);
        });
        actions.add(remove);
    }
    page.add(actions);
    dialog.present(window);
}

function fillWindow(window, settings) {
    const page = new Adw.PreferencesPage({
        title: 'Pipelines',
        icon_name: 'system-run-symbolic',
    });
    window.add(page);
    addProfiles(window, page, settings);

    //
    // Watching
    //
    const watchGroup = new Adw.PreferencesGroup({title: 'Watching'});
    page.add(watchGroup);

    const intervalRow = new Adw.SpinRow({
        title: 'Refresh every',
        subtitle: 'Seconds between API polls',
        adjustment: new Gtk.Adjustment({
            lower: 10, upper: 3600,
            step_increment: 5, page_increment: 60,
            value: settings.get_int('poll-interval'),
        }),
    });
    settings.bind('poll-interval', intervalRow, 'value', Gio.SettingsBindFlags.DEFAULT);
    watchGroup.add(intervalRow);

    const windowRow = new Adw.SpinRow({
        title: 'Keep tracking merged requests for',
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
        title: 'Fold away open requests idle for',
        subtitle: 'Days without updates before a request stops driving the top-bar icon (0 = never)',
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
        subtitle: 'Number of requests with failing or running pipelines, e.g. ✕ 2',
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
        subtitle: 'A watched pipeline failed',
    });
    settings.bind('notify-on-failure', failureRow, 'active', Gio.SettingsBindFlags.DEFAULT);
    notifGroup.add(failureRow);

    const completionRow = new Adw.SwitchRow({
        title: 'Pipeline finished or request merged',
        subtitle: 'A running pipeline passed or a request was merged',
    });
    settings.bind('notify-on-completion', completionRow, 'active', Gio.SettingsBindFlags.DEFAULT);
    notifGroup.add(completionRow);
}
