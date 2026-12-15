import GLib from 'gi://GLib';

import {getTokenForHost, hostnameOf} from './netrc.js';

const LEGACY_ID = 'legacy-gitlab';

export function getProfiles(settings) {
    const saved = settings.get_user_value('profiles');
    if (saved === null) {
        return [{
            id: LEGACY_ID,
            name: 'GitLab',
            provider: 'gitlab',
            host: settings.get_string('host').trim(),
            username: '',
            credential: 'netrc-or-token',
            token: settings.get_string('token').trim(),
        }];
    }

    return saved.deepUnpack();
}

export function saveProfiles(settings, profiles) {
    if (!settings.set_value('profiles', new GLib.Variant('aa{ss}', profiles)))
        throw new Error('Could not save profiles');

    settings.reset('token');
}

export function getActiveProfile(settings, profiles = getProfiles(settings)) {
    const activeId = settings.get_string('active-profile');
    return profiles.find(profile => profile.id === activeId) ?? profiles[0] ?? null;
}

export function newProfile(provider = 'gitlab') {
    const github = provider === 'github';
    return {
        id: GLib.uuid_string_random(),
        name: github ? 'GitHub' : 'GitLab',
        provider,
        host: github ? 'https://github.com' : 'https://gitlab.com',
        username: '',
        credential: 'token',
        token: '',
    };
}

export function resolveToken(profile) {
    if (profile.credential === 'token')
        return profile.token.trim();

    const hostname = hostnameOf(profile.host);
    const netrc = hostname === null ? null : getTokenForHost(hostname)?.trim();
    return netrc || (profile.credential === 'netrc-or-token' ? profile.token.trim() : '');
}
