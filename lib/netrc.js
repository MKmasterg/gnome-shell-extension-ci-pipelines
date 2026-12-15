/*
 * ~/.netrc credential lookup.
 *
 * The extension uses the `password` field of the entry whose `machine`
 * matches the configured GitLab host (a `default` entry is honored as
 * fallback, like curl does). $NETRC can point at another file.
 */

import GLib from 'gi://GLib';

export function netrcPath() {
    const env = GLib.getenv('NETRC');
    if (env !== null && env !== '')
        return env;
    return `${GLib.get_home_dir()}/.netrc`;
}

// 'https://git.divar.cloud' → 'git.divar.cloud'; tolerates missing scheme.
export function hostnameOf(baseUrl) {
    let uri = String(baseUrl ?? '').trim();
    if (uri === '')
        return null;
    if (!/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(uri))
        uri = `https://${uri}`;
    try {
        return GLib.Uri.parse(uri, GLib.UriFlags.NONE).get_host();
    } catch {
        return null;
    }
}

function tokenize(line) {
    // supports quoted values (authinfo style), e.g. password "sp ace"
    const tokens = [];
    const re = /"([^"]*)"|'([^']*)'|(\S+)/g;
    let m;
    while ((m = re.exec(line)) !== null)
        tokens.push(m[1] ?? m[2] ?? m[3]);
    return tokens;
}

function parseNetrc(text) {
    const entries = [];
    let entry = null;
    let inMacro = false;

    for (const raw of text.split(/\r?\n/)) {
        if (inMacro) {
            if (raw.trim() === '')
                inMacro = false;
            continue;
        }
        const hash = raw.indexOf('#');
        const line = hash !== -1 ? raw.slice(0, hash) : raw;

        const tokens = tokenize(line);
        for (let i = 0; i < tokens.length; i++) {
            const t = tokens[i];
            if (t === 'machine' || t === 'default') {
                // entries continue across lines until the next machine/default
                entry = {
                    machine: null,
                    isDefault: t === 'default',
                    login: null,
                    password: null,
                };
                entries.push(entry);
                if (t === 'machine' && i + 1 < tokens.length)
                    entry.machine = tokens[++i];
            } else if (t === 'login' || t === 'account') {
                if (entry !== null && i + 1 < tokens.length)
                    entry.login = tokens[++i];
            } else if (t === 'password') {
                if (entry !== null && i + 1 < tokens.length)
                    entry.password = tokens[++i];
            } else if (t === 'macdef') {
                inMacro = true; // macro body runs until a blank line
                break;
            }
        }
    }
    return entries;
}

// Returns the netrc password for hostname (or null). Machine entries win
// over `default`; first match wins, like curl.
export function getTokenForHost(hostname) {
    if (hostname === null || hostname === '')
        return null;

    let contents;
    try {
        contents = GLib.file_get_contents(netrcPath());
    } catch {
        return null; // missing/unreadable file
    }
    const [ok, data] = contents;
    if (!ok)
        return null;

    const entries = parseNetrc(new TextDecoder().decode(data));
    let fromDefault = null;
    for (const e of entries) {
        if (e.password === null)
            continue;
        if (e.machine === hostname)
            return e.password;
        if (e.isDefault && fromDefault === null)
            fromDefault = e.password;
    }
    return fromDefault;
}
