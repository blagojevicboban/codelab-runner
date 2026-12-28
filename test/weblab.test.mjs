// This file is part of CodeLab runner, the interactive server of the CodeLab plugins for Moodle.
//
// CodeLab runner is free software: you can redistribute it and/or modify it under the terms of the GNU General Public
// License as published by the Free Software Foundation, either version 3 of the License, or (at your option) any later
// version. It is distributed WITHOUT ANY WARRANTY; see <http://www.gnu.org/licenses/>.

/**
 * Unit tests for server-side headless WebLab probe verification (lib/weblab.js).
 *
 * @copyright  2026 Boban Blagojević
 * @license    http://www.gnu.org/copyleft/gpl.html GNU GPL v3 or later
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {createHmac, randomBytes} from 'node:crypto';
import {startServer} from '../server.js';
import {buildProbeDocument, buildProbeScript, groupProbes, runWebLabProbes, WEBLAB_CSP} from '../lib/weblab.js';

test('groupProbes groups static checks by viewport and isolates js_interaction', () => {
    const groups = groupProbes({
        0: {type: 'css_computed', viewport: 'desktop', selector: '.grid', property: 'display'},
        1: {type: 'js_function', viewport: 'desktop', name: 'add', args: [1, 2]},
        2: {type: 'css_computed', viewport: 'mobile', selector: '.grid', property: 'display'},
        3: {type: 'js_interaction', viewport: 'desktop', actions: [], check: {selector: 'li'}},
    });
    assert.equal(groups.length, 3);
    assert.equal(groups[0].viewport, 'desktop');
    assert.equal(groups[0].items.length, 2);
    assert.equal(groups[1].viewport, 'mobile');
    assert.equal(groups[2].items[0].probe.type, 'js_interaction');
});

test('buildProbeDocument puts strict CSP first and escapes closing script tags', () => {
    const doc = buildProbeDocument(
        {html: '<div class="grid"></div>', css: '.grid { display: grid; }', js: 'const s = "</script>";'},
        [{index: '0', probe: {type: 'css_computed', selector: '.grid', property: 'display'}}]
    );
    assert.ok(doc.includes(`<head><meta http-equiv="Content-Security-Policy" content="${WEBLAB_CSP}">`));
    assert.ok(!doc.includes('const s = "</script>"'));
    assert.ok(doc.includes('window.__weblabProbeResult = (async function() {'));
});

test('runWebLabProbes runs groups in isolated offline contexts and merges observations', async() => {
    const contexts = [];
    const fakeLaunch = async() => ({
        newContext: async(opts) => {
            contexts.push(opts);
            let lastDoc = '';
            return {
                newPage: async() => ({
                    setDefaultTimeout: () => null,
                    route: async() => null,
                    setContent: async(doc) => {
                        lastDoc = doc;
                    },
                    evaluate: async() => (lastDoc.includes('grid') ? {0: {value: 'grid'}} : {}),
                }),
                close: async() => null,
            };
        },
        close: async() => null,
    });
    const res = await runWebLabProbes({
        files: {html: '<div class="grid"></div>', css: '.grid { display: grid; }', js: ''},
        probes: {0: {type: 'css_computed', viewport: 'tablet', selector: '.grid', property: 'display'}},
    }, {launch: fakeLaunch});
    assert.equal(res.ok, true);
    assert.deepEqual(res.observations, {0: {value: 'grid'}});
    assert.equal(contexts.length, 1);
    assert.equal(contexts[0].offline, true);
    assert.equal(contexts[0].viewport.width, 768);
});

test('runWebLabProbes rejects malformed requests', async() => {
    const res = await runWebLabProbes(null);
    assert.equal(res.ok, false);
});

test('buildProbeScript uses the selector qtype_weblab sends and says what it does not support', () => {
    const script = buildProbeScript([
        {index: '1', probe: {type: 'js_interaction', actions: [{type: 'click', selector: '#b'}], selector: 'li.done'}},
        {index: '2', probe: {type: 'cookie_set', actions: []}},
        {index: '3', probe: {type: 'js_function', name: 'a;b', args: []}},
    ]);
    assert.ok(script.includes('"li.done"'));
    assert.ok(script.includes('out["2"] = {value: null, error: \'unsupported\'}'));
    assert.ok(script.includes('out["3"] = {value: null, error: \'bad name\'}'));
    assert.doesNotThrow(() => new Function(script));
});

/** A browser whose pages answer with evaluate(number of the page). */
const fakeBrowser = (evaluate) => {
    let n = 0;
    return async() => ({
        newContext: async() => ({
            newPage: async() => ({route: async() => null, setContent: async() => null, evaluate: () => evaluate(n++)}),
            close: async() => null,
        }),
        close: async() => null,
    });
};
const two = {files: {html: '', css: '', js: ''}, probes: {
    0: {type: 'css_computed', selector: 'p', property: 'color'},
    1: {type: 'js_interaction', actions: [], selector: 'li'},
}};

test('a page that hangs or does not report fails its checks and leaves the others', async() => {
    const never = new Promise(() => null);
    const hung = await runWebLabProbes(two, {
        launch: fakeBrowser((n) => (n ? Promise.resolve({1: {value: 2}}) : never)), pageTimeoutMs: 50, timeoutMs: 1000,
    });
    assert.deepEqual(hung, {ok: true, observations: {0: {value: null, error: 'timeout'}, 1: {value: 2}}});
    const silent = await runWebLabProbes(two, {launch: fakeBrowser(async() => undefined)});
    assert.deepEqual(silent.observations[0], {value: null, error: 'not measured'});
});

test('running out of the time of all pages is a failure of the runner', async() => {
    const slow = (n) => new Promise((r) => setTimeout(() => r({[n]: {value: 1}}), 60));
    const res = await runWebLabProbes(two, {launch: fakeBrowser(slow), pageTimeoutMs: 200, timeoutMs: 80});
    assert.equal(res.ok, false);
    // Pages that are slow on purpose do not send the plugin back to the values of the student.
    const late = await runWebLabProbes(two, {launch: fakeBrowser(slow), pageTimeoutMs: 90, timeoutMs: 80});
    assert.deepEqual(late, {ok: true, observations: {0: {value: 1}, 1: {value: null, error: 'timeout'}}});
});

test('a page that ends its browser or goes away fails its own checks only', async() => {
    const gone = (n) => (n < 2 ? Promise.reject(new Error('Target crashed')) : Promise.resolve({1: {value: 2}}));
    const res = await runWebLabProbes(two, {launch: fakeBrowser(gone)});
    assert.deepEqual(res, {ok: true, observations: {0: {value: null, error: 'the page ended'}, 1: {value: 2}}});
    const once = await runWebLabProbes(two, {
        launch: fakeBrowser((n) => (n ? Promise.resolve({0: {value: 'red'}, 1: {value: 2}}) : Promise.reject(new Error('x')))),
    });
    assert.deepEqual(once.observations[0], {value: 'red'});
});

test('a browser that does not start is a failure of the runner', async() => {
    const res = await runWebLabProbes(two, {launch: async() => { throw new Error('no browser'); }});
    assert.deepEqual(res, {ok: false, error: 'no browser'});
});

test('POST /weblab/probe follows the plan of the site and checks the signature first', async() => {
    let plan = {ok: false, code: 403, reason: 'expired'};
    const server = await startServer({port: 0, host: '127.0.0.1', secret: 'secret-of-the-weblab-test',
        authorize: () => plan});
    const post = async(secret) => {
        const body = '{"files": {"html": ""}, "probes": {}}';
        const time = String(Math.floor(Date.now() / 1000));
        const nonce = randomBytes(16).toString('hex');
        const res = await fetch(`http://127.0.0.1:${server.address().port}/weblab/probe`, {method: 'POST', body, headers: {
            'X-CodeLab-Site': 'school', 'X-CodeLab-Time': time, 'X-CodeLab-Nonce': nonce,
            'X-CodeLab-Signature': createHmac('sha256', secret).update(`${time}\n${nonce}\n${body}`).digest('base64url')}});
        return [res.status, (await res.json()).error];
    };
    try {
        assert.deepEqual(await post('another-secret-entirely'), [401, 'Unauthorized']);
        assert.deepEqual(await post('secret-of-the-weblab-test'), [403, 'expired']);
        plan = {ok: true};
        // 503 on a machine without the browser.
        assert.ok([200, 503].includes((await post('secret-of-the-weblab-test'))[0]));
    } finally {
        server.close();
    }
});
