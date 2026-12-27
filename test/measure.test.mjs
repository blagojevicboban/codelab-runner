// This file is part of CodeLab runner, the interactive server of the CodeLab plugins for Moodle.
//
// CodeLab runner is free software: you can redistribute it and/or modify it under the terms of the GNU General Public
// License as published by the Free Software Foundation, either version 3 of the License, or (at your option) any later
// version. It is distributed WITHOUT ANY WARRANTY; see <http://www.gnu.org/licenses/>.

/**
 * Tests of measuring the run time (lib/measure.js) with real programs in the sandbox.
 *
 * @copyright  2026 Boban Blagojević
 * @license    http://www.gnu.org/copyleft/gpl.html GNU GPL v3 or later
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {createHmac} from 'node:crypto';
import {MEASURE, makeInput, normalizeSizes, runMeasure} from '../lib/measure.js';
import {startServer} from '../server.js';

const SECRET = 'a-secret-of-sixteen-or-more';
const READ = '#include <bits/stdc++.h>\nusing namespace std;\nint main() { int n; cin >> n; vector<int> a(n); for (auto &x : a) cin >> x;\n';

test('sizes: sorted, without repeats, within the limits', () => {
    assert.deepEqual(normalizeSizes([50, 10, 50]), [10, 50]);
    for (const wrong of [undefined, [], [0], [1.5], ['10'], [MEASURE.n + 1], Array.from({length: 13}, (_, i) => i + 1)]) {
        assert.equal(normalizeSizes(wrong), null);
    }
});

test('inputs: as in the browser, and never larger than the limit', () => {
    const [n, list] = makeInput('{n}\n{random}', 5).trim().split('\n');
    assert.equal(n, '5');
    const numbers = list.split(' ').map(Number);
    assert.equal(numbers.length, 5);
    assert.ok(numbers.every((x) => x >= 1 && x <= 1000));
    // The numbers of tiny_codelab/complexity for n = 5.
    assert.deepEqual(numbers, [594, 449, 377, 640, 831]);
    assert.deepEqual(makeInput('{sorted}', 5).trim().split(' ').map(Number), [...numbers].sort((x, y) => x - y));
    assert.deepEqual(makeInput('{reversed}', 5).trim().split(' ').map(Number), [...numbers].sort((x, y) => y - x));
    assert.equal(makeInput('{n}', 1e9), '1000000000\n');
    assert.equal(makeInput('{random}', 1e9), null);
    assert.equal(makeInput('{random}'.repeat(100), 100000), null);
});

test('a quadratic program: the time grows, and a slow size ends the measuring', async() => {
    const code = `${READ}for (int i = 0; i < n; i++) for (int j = 0; j + 1 < n - i; j++) if (a[j] > a[j + 1]) swap(a[j], a[j + 1]);\ncout << a[0]; }\n`;
    const r = await runMeasure({lang: 'cpp', code, measure: {template: '{n}\n{random}', sizes: [500, 5000, 50000, 60000]}});
    assert.equal(r.status, 'ok', r.stderr);
    assert.deepEqual(r.points.map((p) => p.n), [500, 5000, 50000, 60000]);
    assert.equal(r.points[0].status, 'ok');
    assert.ok(r.points[1].time > r.points[0].time, JSON.stringify(r.points));
    assert.ok(['ok', 'time'].includes(r.points[2].status));
    assert.deepEqual(r.points[3], {n: 60000, status: 'skipped'});
});

test('an error of one size ends the measuring and is told, the smaller sizes stay', async() => {
    const code = `${READ}if (n > 100) { cerr << "too big"; return 3; } }\n`;
    const r = await runMeasure({lang: 'cpp', code, measure: {template: '{n}\n{random}', sizes: [10, 200, 300]}});
    assert.deepEqual(r.points.map((p) => p.status), ['ok', 'runtime', 'skipped']);
    assert.equal(r.points[1].stderr, 'too big');
    const large = await runMeasure({lang: 'cpp', code: 'int main() {}', measure: {template: '{random}', sizes: [10, 1e8]}});
    assert.deepEqual(large.points.map((p) => p.status), ['ok', 'toolarge']);
});

test('a lot of output does not matter, and args and files are given to the program', async() => {
    const code = 'const fs = require("fs");\nconst n = Number(fs.readFileSync(0, "utf8"));\n' +
        'if (process.argv[2] !== "x" || fs.readFileSync("a.txt", "utf8") !== "b") process.exit(1);\nconsole.log("y".repeat(n));\n';
    const r = await runMeasure({lang: 'javascript', code, args: ['x'], files: [{name: 'a.txt', text: 'b'}],
        measure: {template: '{n}', sizes: [10, 20000000]}});
    assert.deepEqual(r.points.map((p) => p.status), ['ok', 'ok'], JSON.stringify(r));
});

test('requests that are not valid', async() => {
    const measure = {template: '{n}', sizes: [1]};
    assert.equal((await runMeasure({lang: 'mysql', code: 'SELECT 1;', measure})).status, 'error');
    assert.equal((await runMeasure({lang: 'c', code: 'x', measure: {template: '{n}'}})).status, 'error');
    assert.equal((await runMeasure({lang: 'c', code: 'x', measure: {template: 'x'.repeat(3000), sizes: [1]}})).status, 'error');
    const compile = await runMeasure({lang: 'c', code: 'int main( {', measure});
    assert.equal(compile.status, 'compile');
    assert.match(compile.cmpinfo, /error/);
});

test('POST /run with measure, and /health tells it', async() => {
    const server = await startServer({port: 0, host: '127.0.0.1', secret: SECRET});
    const base = `http://127.0.0.1:${server.address().port}`;
    try {
        const health = await (await fetch(`${base}/health`)).json();
        assert.equal(health.measure, true);
        assert.equal(health.maxfiles, 14);
        assert.equal(health.folders, 3);
        const body = JSON.stringify({lang: 'c', code: 'int main(void) { return 0; }', measure: {template: '{n}', sizes: [1, 2, 3]}});
        const time = String(Math.floor(Date.now() / 1000));
        const nonce = 'abcdefghijklmnopqrstuvwx';
        const headers = {'X-CodeLab-Time': time, 'X-CodeLab-Nonce': nonce,
            'X-CodeLab-Signature': createHmac('sha256', SECRET).update(`${time}\n${nonce}\n${body}`).digest('base64url')};
        const data = await (await fetch(`${base}/run`, {method: 'POST', headers, body})).json();
        assert.equal(data.status, 'ok', data.stderr);
        assert.ok(data.points.every((p) => p.status === 'ok' && p.time > 0));
    } finally {
        server.closeAllConnections?.();
        server.close();
    }
});
