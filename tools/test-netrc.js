/*
 * Unit tests for lib/netrc.js against temp files.
 *
 *   gjs -m tools/test-netrc.js                 # unit tests
 *   NETRC_TEST_HOST=git.divar.cloud \
 *   gjs -m tools/test-netrc.js                 # live check (prints length only)
 */

import GLib from 'gi://GLib';

import {getTokenForHost, hostnameOf} from '../lib/netrc.js';

const liveHost = GLib.getenv('NETRC_TEST_HOST');
if (liveHost !== null) {
    const tok = getTokenForHost(liveHost);
    print(tok === null
        ? `live: no ~/.netrc token for ${liveHost}`
        : `live: ~/.netrc token for ${liveHost} found (${tok.length} chars)`);
} else {
    const dir = GLib.dir_make_tmp('glp-netrc-XXXXXX');
    const path = `${dir}/netrc`;
    GLib.setenv('NETRC', path, true);

    let failed = 0;
    const check = (name, actual, expected) => {
        const ok = actual === expected;
        if (!ok)
            failed++;
        print(`${ok ? '✓' : '✗'} ${name}${ok ? '' : ` — got ${JSON.stringify(actual)}`}`);
    };

    GLib.file_set_contents(path,
        `# comment line
machine one.example login u1 password p1
machine two.example
  login u2
  password p2

machine three.example login u3 password "sp ace"
machine four.example login u4 password 'quo''ted'
default login anyone password pd
machine macro.example macdef
ignore login fake password bogus

machine five.example login u5 password p5
`);
    check('hostnameOf(https://host)', hostnameOf('https://git.divar.cloud'), 'git.divar.cloud');
    check('hostnameOf(no scheme)', hostnameOf('git.divar.cloud'), 'git.divar.cloud');
    check('single-line entry', getTokenForHost('one.example'), 'p1');
    check('multi-line entry', getTokenForHost('two.example'), 'p2');
    check('double-quoted password', getTokenForHost('three.example'), 'sp ace');
    check('machine beats default', getTokenForHost('one.example'), 'p1');
    check('default fallback', getTokenForHost('nothing.example'), 'pd');
    check('macdef body ignored', getTokenForHost('macro.example'), 'pd');
    check('entry after macdef', getTokenForHost('five.example'), 'p5');
    check('unknown host without default', (() => {
        GLib.file_set_contents(path, 'machine only.example password x\n');
        return getTokenForHost('other.example');
    })(), null);
    check('missing file', (() => {
        GLib.setenv('NETRC', `${dir}/nope`, true);
        return getTokenForHost('one.example');
    })(), null);

    print(failed === 0 ? 'all netrc tests passed' : `${failed} test(s) FAILED`);
}
