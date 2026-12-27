// This file is part of CodeLab runner, the interactive server of the CodeLab plugins for Moodle.
//
// CodeLab runner is free software: you can redistribute it and/or modify it under the terms of the GNU General Public
// License as published by the Free Software Foundation, either version 3 of the License, or (at your option) any later
// version. It is distributed WITHOUT ANY WARRANTY; see <http://www.gnu.org/licenses/>.

/**
 * Tests of GET /metrics (lib/metrics.js): the format, the token, and the numbers after real runs (Linux with bubblewrap).
 *
 * @copyright  2026 Boban Blagojević
 * @license    http://www.gnu.org/copyleft/gpl.html GNU GPL v3 or later
 */
import {after, before, test} from 'node:test';
import assert from 'node:assert/strict';
import {createHmac, randomBytes} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import WebSocket from 'ws';
import {Analyzer} from '../lib/analysis.js';
import {Metrics, currentValues, labelText, languageLabel, metricsAccess, treeMemory} from '../lib/metrics.js';
import {sign} from '../lib/token.js';
import {startServer} from '../server.js';

const SECRET = 'test-secret-of-sixteen-or-more';
const TOKEN = 'metrics-token-of-sixteen-or-more';
const FAKE = fileURLToPath(new URL('./fixtures/fake-analyzer.mjs', import.meta.url));
let server;
let base;
let kept;

before(async() => {
    kept = process.env.CODELAB_METRICS_TOKEN;
    process.env.CODELAB_METRICS_TOKEN = TOKEN;
    const analyzer = new Analyzer({dll: FAKE, sandbox: false, idleMs: 0, timeoutMs: 2000,
        command: () => ({command: [process.execPath, FAKE], env: {}})});
    server = await startServer({port: 0, host: '127.0.0.1', secret: SECRET, analyzer});
    server.analyzer = analyzer;
    base = `127.0.0.1:${server.address().port}`;
});

after(() => {
    server.analyzer.stop();
    server.close();
    if (kept === undefined) {
        delete process.env.CODELAB_METRICS_TOKEN;
    } else {
        process.env.CODELAB_METRICS_TOKEN = kept;
    }
});

/**
 * Read the text format of Prometheus strictly: every line is a comment or a sample, every sample belongs to the metric
 * named by the TYPE before it, and no series is there twice.
 *
 * @param {string} text
 * @returns {Map<string, number>} value by name and labels
 */
const parse = (text) => {
    assert.ok(text.endsWith('\n'));
    const samples = new Map();
    const types = new Map();
    let current = '';
    for (const line of text.slice(0, -1).split('\n')) {
        const type = /^# TYPE ([a-z_]+) (counter|gauge|histogram)$/.exec(line);
        if (type) {
            assert.ok(!types.has(type[1]), `twice: ${line}`);
            types.set(type[1], type[2]);
            current = type[1];
            continue;
        }
        if (/^# HELP [a-z_]+ \S.*$/.test(line)) {
            continue;
        }
        const sample = /^([a-z_]+)(\{[a-z_]+="(?:[^"\\\n]|\\.)*"(?:,[a-z_]+="(?:[^"\\\n]|\\.)*")*\})? (-?[0-9.]+(?:e[+-]?\d+)?)$/.exec(line);
        assert.ok(sample, `not a sample: ${line}`);
        const name = types.get(current) === 'histogram' ? sample[1].replace(/_(bucket|sum|count)$/, '') : sample[1];
        assert.equal(name, current);
        const key = sample[1] + (sample[2] || '');
        assert.ok(!samples.has(key), `twice: ${key}`);
        samples.set(key, Number(sample[3]));
    }
    return samples;
};

const get = async() => {
    const res = await fetch(`http://${base}/metrics`, {headers: {Authorization: `Bearer ${TOKEN}`}});
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type'), /^text\/plain; version=0\.0\.4/);
    return parse(await res.text());
};

const run = async(request, site = 'secret-site') => {
    const body = JSON.stringify(request);
    const time = String(Math.floor(Date.now() / 1000));
    const nonce = randomBytes(12).toString('base64url');
    const signature = createHmac('sha256', SECRET).update(`${time}\n${nonce}\n${body}`).digest('base64url');
    const res = await fetch(`http://${base}/run`, {method: 'POST', body, headers: {'X-CodeLab-Site': site,
        'X-CodeLab-Time': time, 'X-CodeLab-Nonce': nonce, 'X-CodeLab-Signature': signature}});
    return res.json();
};

const token = (extra = {}) => sign({u: 7, s: 'secret-site', e: Math.floor(Date.now() / 1000) + 60,
    n: randomBytes(9).toString('base64url'), ...extra}, SECRET);

/** Open a socket, send one message, close it at the first message that ends it. */
const talk = (path, grant, message, isEnd) => new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://${base}${path}?token=${token(grant)}`);
    ws.on('open', () => ws.send(JSON.stringify(message)));
    ws.on('message', (data) => isEnd(JSON.parse(data)) && ws.close());
    ws.on('close', () => setTimeout(resolve, 50));
    ws.on('error', reject);
});

test('labels are escaped, and a language that is not the runner\'s is other', () => {
    assert.equal(labelText({}), '');
    assert.equal(labelText({a: 'x"y\\z\n', b: 1}), '{a="x\\"y\\\\z\\n",b="1"}');
    assert.equal(languageLabel('python'), 'python');
    assert.equal(languageLabel('constructor'), 'other');
    assert.equal(languageLabel({}), 'other');
});

test('histograms count upwards, and a run without a time has none', () => {
    const m = new Metrics();
    m.ran('grading', 'c', {status: 'ok', time: 0.07}, 0.3);
    m.ran('grading', 'c', {status: 'time', time: 40}, 40);
    m.ran('grading', 'mysql', {status: 'ok'}, 0.2);
    const s = parse(m.text());
    assert.equal(s.get('codelab_run_seconds_bucket{language="c",le="0.05"}'), 0);
    assert.equal(s.get('codelab_run_seconds_bucket{language="c",le="0.1"}'), 1);
    assert.equal(s.get('codelab_run_seconds_bucket{language="c",le="30"}'), 1);
    assert.equal(s.get('codelab_run_seconds_bucket{language="c",le="+Inf"}'), 2);
    assert.equal(s.get('codelab_run_seconds_sum{language="c"}'), 40.07);
    assert.equal(s.get('codelab_run_seconds_count{language="mysql"}'), undefined);
    assert.equal(s.get('codelab_grading_seconds_count{language="mysql"}'), 1);
});

test('a session is counted once, also when the reader leaves', () => {
    const m = new Metrics();
    const one = m.session();
    one.start({type: 'start', lang: 'c'});
    one.sent({type: 'compile', ok: true});
    one.sent({type: 'exit', status: 'ok'});
    one.closed();
    const left = m.session();
    left.start({type: 'start', lang: 'c'});
    left.closed();
    m.session().closed();
    const s = parse(m.text());
    assert.deepEqual([...s], [['codelab_runs_total{type="session",language="c",status="ok"}', 1],
        ['codelab_runs_total{type="session",language="c",status="stopped"}', 1]]);
});

test('the token: none set or a short one means no page, a wrong one is refused', () => {
    assert.equal(metricsAccess(`Bearer ${TOKEN}`, ''), 404);
    assert.equal(metricsAccess('Bearer short', 'short'), 404);
    assert.equal(metricsAccess(undefined, TOKEN), 401);
    assert.equal(metricsAccess(TOKEN, TOKEN), 401);
    assert.equal(metricsAccess(`Bearer ${TOKEN}x`, TOKEN), 401);
    assert.equal(metricsAccess(`Bearer ${TOKEN}`, TOKEN), 200);
});

test('GET /metrics needs the token, and without the setting it is not there', async() => {
    const none = await fetch(`http://${base}/metrics`);
    assert.equal(none.status, 401);
    assert.equal(await none.text(), '');
    delete process.env.CODELAB_METRICS_TOKEN;
    const plain = await startServer({port: 0, host: '127.0.0.1', secret: SECRET});
    try {
        const res = await fetch(`http://127.0.0.1:${plain.address().port}/metrics`, {headers: {Authorization: 'Bearer '}});
        assert.equal(res.status, 404);
    } finally {
        plain.close();
        process.env.CODELAB_METRICS_TOKEN = TOKEN;
    }
});

test('the memory of a process with its children', {skip: process.platform !== 'linux'}, async() => {
    assert.ok(await treeMemory(process.pid) >= process.memoryUsage.rss() / 2);
    assert.equal(await treeMemory(null), 0);
    assert.equal(await treeMemory(999999999), 0);
});

test('services that are not on the server are left out', async() => {
    const values = await currentValues({version: '1', sessions: 0, maxSessions: 1, queues: {}, analysisConnections: 0,
        services: [{name: 'clangd', available: () => false}]});
    assert.ok(!new Metrics().text(values).includes('codelab_analysis_up'));
});

test('real runs, sessions and language service requests are counted, without the name of the site', async() => {
    const answers = await Promise.all([
        run({lang: 'python', code: 'print(1)'}),
        run({lang: 'python', code: 'while True: pass', cputime: 1}),
        run({lang: 'c', code: 'int main(void) { return x; }'}),
        run({lang: 'no"such', code: 'x'}),
        run({lang: 'python', code: 'print(input())', measure: {template: '{n}', sizes: [1]}}),
    ]);
    assert.deepEqual(answers.map((a) => a.status), ['ok', 'time', 'compile', 'error', 'ok']);
    const ends = (m) => ['exit', 'error'].includes(m.type) || m.ok === false;
    await talk('/session', {}, {type: 'start', lang: 'python', code: 'print(1)', stdin: ''}, ends);
    await talk('/session', {}, {type: 'start', lang: 'python', code: 'print("x", flush=True)\ninput()'}, (m) => m.type === 'out');
    await talk('/analysis', {p: 'analysis', l: 'csharp'}, {id: 1, op: 'hover', code: 'x', line: 1, column: 1}, () => true);
    const s = await get();
    const runs = (type, language, status) => s.get(`codelab_runs_total{type="${type}",language="${language}",status="${status}"}`);
    assert.equal(runs('grading', 'python', 'ok'), 1);
    assert.equal(runs('grading', 'python', 'time'), 1);
    assert.equal(runs('grading', 'c', 'compile'), 1);
    assert.equal(runs('grading', 'other', 'error'), 1);
    assert.equal(runs('measure', 'python', 'ok'), 1);
    assert.equal(runs('session', 'python', 'ok'), 1);
    assert.equal(runs('session', 'python', 'stopped'), 1);
    assert.equal(s.get('codelab_run_seconds_count{language="python"}'), 2);
    assert.equal(s.get('codelab_run_seconds_count{language="c"}'), undefined);
    assert.equal(s.get('codelab_grading_seconds_count{language="c"}'), 1);
    assert.equal(s.get('codelab_queue_wait_seconds_count{type="grading"}'), 4);
    assert.equal(s.get('codelab_analysis_requests_total{language="csharp",operation="hover",result="ok"}'), 1);
    assert.equal(s.get('codelab_analysis_up{service="roslyn"}'), 1);
    assert.ok(process.platform !== 'linux' || s.get('codelab_analysis_memory_bytes{service="roslyn"}') > 1e6);
    assert.equal(s.get('codelab_sessions'), 0);
    assert.equal(s.get('codelab_running{type="grading"}'), 0);
    assert.ok(![...s.keys()].some((key) => key.includes('secret-site')));
});

test('a session over the limit of a user is counted as refused', async() => {
    const open = await Promise.all([1, 2].map(() => new Promise((resolve) => {
        const ws = new WebSocket(`ws://${base}/session?token=${token({u: 9})}`);
        ws.on('open', () => resolve(ws));
    })));
    await new Promise((resolve) => {
        const third = new WebSocket(`ws://${base}/session?token=${token({u: 9})}`);
        third.on('error', resolve);
    });
    const s = await get();
    assert.equal(s.get('codelab_sessions'), 2);
    assert.equal(s.get('codelab_refused_total{type="session",reason="busy"}'), 1);
    open.forEach((ws) => ws.close());
});
