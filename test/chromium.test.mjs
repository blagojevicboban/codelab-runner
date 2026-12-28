// This file is part of CodeLab runner, the interactive server of the CodeLab plugins for Moodle.
//
// CodeLab runner is free software: you can redistribute it and/or modify it under the terms of the GNU General Public
// License as published by the Free Software Foundation, either version 3 of the License, or (at your option) any later
// version. It is distributed WITHOUT ANY WARRANTY; see <http://www.gnu.org/licenses/>.

/**
 * WebLab checks in a real headless Chromium in the sandbox (skipped without deploy/chromium.sh or bubblewrap).
 *
 * @copyright  2026 Boban Blagojević
 * @license    http://www.gnu.org/copyleft/gpl.html GNU GPL v3 or later
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {bwrapAvailable} from '../lib/analysis.js';
import {browserUse, runWebLabProbes, weblabAvailable} from '../lib/weblab.js';

const skip = bwrapAvailable() && weblabAvailable() ? false : 'no Chromium or bubblewrap';
const good = 'const add = (a, b) => a + b;';
const color = {type: 'css_computed', viewport: 'desktop', selector: '.a', property: 'color'};
const add = {type: 'js_function', viewport: 'mobile', name: 'add', args: [2, 3]};
const run = (js, options = {}, probes = {0: color, 1: add}) =>
    runWebLabProbes({files: {html: '<p class="a">x</p><ul></ul><button id="b">B</button>', css: '.a { color: teal; } ' +
        '@media (max-width: 800px) { .a { color: red; } }', js}, probes}, options);
const quick = {pageTimeoutMs: 1500, timeoutMs: 6000};

test('styles, viewports, functions and clicks are measured', {skip}, async() => {
    const js = `${good} document.querySelector('#b').addEventListener('click', () =>
        document.querySelector('ul').append(document.createElement('li')));`;
    const res = await run(js, {}, {0: color, 1: add, 2: {...color, viewport: 'mobile'},
        3: {type: 'js_interaction', viewport: 'desktop', actions: [{type: 'click', selector: '#b'}], selector: 'li'}});
    assert.deepEqual(res, {ok: true, observations: {0: {value: 'rgb(0, 128, 128)'}, 1: {value: 5}, 2: {value: 'rgb(255, 0, 0)'},
        3: {value: 1}}});
});

const bad = {
    'an endless loop': 'while (true);',
    'going to another address': `${good} setInterval(() => { location.href = 'about:blank'; }, 1);`,
    'loading itself again': `${good} setTimeout(() => location.reload(), 20);`,
    'closing its window': `${good} window.close(); setInterval(() => window.close(), 1);`,
    'taking the memory of arrays': `${good} const a = []; for (;;) { a.push(new Array(1e6).fill(Math.random())); }`,
    'taking the memory of buffers': `${good} const a = []; for (;;) { a.push(new Uint8Array(5e7).fill(1)); }`,
};
for (const [name, js] of Object.entries(bad)) {
    test(`${name} does not send the plugin back to the values of the student`, {skip}, async() => {
        const res = await run(js, quick);
        assert.equal(res.ok, true, JSON.stringify(res));
        assert.deepEqual(Object.keys(res.observations), ['0', '1']);
    });
}

test('a page reaches no server and no file', {skip}, async() => {
    let requests = 0;
    const server = createServer((req, res) => {
        requests++;
        res.end('x');
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const url = `http://127.0.0.1:${server.address().port}/`;
    const js = `var log = []; const add = () => log.join(',');
        const no = (n) => () => log.push(n);
        fetch('${url}').then(() => log.push('FETCH'), no('fetch'));
        const i = new Image(); i.onload = () => log.push('IMAGE'); i.onerror = no('image'); i.src = '${url}a.png';
        const s = document.createElement('script'); s.onload = () => log.push('FILE'); s.onerror = no('file');
        s.src = 'file:///etc/passwd'; document.head.append(s);
        const w = document.createElement('iframe'); w.src = '${url}'; document.body.append(w);
        try { new WebSocket('${url}'.replace('http', 'ws')).onerror = no('ws'); } catch (e) { log.push('ws'); }`;
    const res = await run(js);
    server.close();
    assert.equal(requests, 0);
    assert.doesNotMatch(String(res.observations[1].value), /FETCH|IMAGE|FILE/);
    assert.match(String(res.observations[1].value), /fetch/);
});

test('no process of a browser is left', {skip}, async() => {
    await run('while (true);', {pageTimeoutMs: 500, timeoutMs: 2000});
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.deepEqual(browserUse('codelab-').pids, []);
});
