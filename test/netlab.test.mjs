// This file is part of CodeLab runner, the interactive server of the CodeLab plugins for Moodle.
//
// CodeLab runner is free software: you can redistribute it and/or modify it under the terms of the GNU General Public
// License as published by the Free Software Foundation, either version 3 of the License, or (at your option) any later
// version. It is distributed WITHOUT ANY WARRANTY; see <http://www.gnu.org/licenses/>.

/**
 * Tests of the checks of NetLab topologies (POST /netlab/grade, lib/netlab.js).
 *
 * @copyright  2026 Boban Blagojević
 * @license    http://www.gnu.org/copyleft/gpl.html GNU GPL v3 or later
 */
import {after, before, test} from 'node:test';
import assert from 'node:assert/strict';
import {createHmac, randomBytes} from 'node:crypto';
import {gradeNetLab, NETLAB_BODY_MAX, NETLAB_VERSION} from '../lib/netlab.js';

const SECRET = 'a-secret-only-for-tests';
const SITE = '0123456789ab';

const pc = (id, ip) => ({id, type: 'pc', hostname: id, x: 100, y: 100,
    interfaces: [{name: 'FastEthernet0', ip, mask: '255.255.255.0', shutdown: false}]});
// Two computers on a switch.
const lan = (second = '192.168.1.20') => ({schema: 'netlab/v1',
    devices: [pc('PC1', '192.168.1.10'), pc('PC2', second), {id: 'SW1', type: 'switch', hostname: 'SW1', x: 200, y: 100}],
    links: [{id: 'l1', from: 'PC1:FastEthernet0', to: 'SW1:FastEthernet0/1', cable: 'straight'},
        {id: 'l2', from: 'PC2:FastEthernet0', to: 'SW1:FastEthernet0/2', cable: 'straight'}]});
const ping = (id = 'T1') => ({id, type: 'ping', src: 'PC1', dst: '192.168.1.20', expectSuccess: true});

let runner;
let base;
let allowed = true;
const runs = [];

before(async() => {
    const {startServer} = await import('../server.js');
    runner = await startServer({port: 0, host: '127.0.0.1', secret: SECRET, onRun: (run) => runs.push(run),
        authorize: () => (allowed ? {ok: true} : {ok: false, code: 403, reason: 'quota'})});
    base = `http://127.0.0.1:${runner.address().port}`;
});
after(() => runner?.close());

/** Send a request signed as qtype_netlab signs it. */
const post = async(data, {secret = SECRET, nonce = randomBytes(16).toString('hex')} = {}) => {
    const body = typeof data === 'string' ? data : JSON.stringify(data);
    const time = String(Math.floor(Date.now() / 1000));
    const res = await fetch(`${base}/netlab/grade`, {method: 'POST', body, headers: {
        'Content-Type': 'application/json', 'X-CodeLab-Site': SITE, 'X-CodeLab-Time': time, 'X-CodeLab-Nonce': nonce,
        'X-CodeLab-Signature': createHmac('sha256', secret).update(`${time}\n${nonce}\n${body}`).digest('base64url')}});
    return {code: res.status, data: await res.json()};
};

test('a signed request gives the results of the simulation, in the order of the checks', async() => {
    const {code, data} = await post({topology: lan(), tests: [ping('A'), {...ping('B'), dst: '192.168.1.99'}]});
    assert.equal(code, 200);
    assert.equal(data.ok, true);
    assert.equal(data.version, NETLAB_VERSION);
    assert.deepEqual(data.results.map(({id, passed}) => [id, passed]), [['A', true], ['B', false]]);
    assert.deepEqual(runs.at(-1), {type: 'batch', site: SITE});
});

test('the results come from the topology, whatever else is sent', async() => {
    const {data} = await post({topology: lan('10.0.0.20'), tests: [ping()], grade: {results: [{id: 'T1', passed: true}]}});
    assert.equal(data.results[0].passed, false);
});

test('a wrong signature, a replayed request and a refused site get no results', async() => {
    const request = {topology: lan(), tests: [ping()]};
    assert.equal((await post(request, {secret: 'another-secret-for-tests'})).code, 401);
    const nonce = randomBytes(16).toString('hex');
    assert.equal((await post(request, {nonce})).code, 200);
    assert.equal((await post(request, {nonce})).code, 401);
    allowed = false;
    try {
        assert.deepEqual(await post(request), {code: 403, data: {ok: false, error: 'quota'}});
    } finally {
        allowed = true;
    }
});

test('bad and too large requests are refused', async() => {
    assert.equal((await post('{')).code, 400);
    assert.equal((await post(' '.repeat(NETLAB_BODY_MAX + 1))).code, 413);
    for (const request of [null, {}, {topology: lan()}, {topology: 'x', tests: []}, {topology: lan(), tests: [null]},
        {topology: lan(), tests: new Array(201).fill(ping())}]) {
        assert.equal((await gradeNetLab(request)).ok, false);
    }
});

test('/health says which simulator is used', async() => {
    assert.match(NETLAB_VERSION, /^\d+\.\d+\.\d+$/);
    assert.equal((await (await fetch(`${base}/health`)).json()).netlab, NETLAB_VERSION);
});

test('a damaged topology fails its checks and is not a failure of the runner', async() => {
    for (const topology of [[], {devices: [{}], links: [{}]}, {devices: 5}, {...lan(), links: [{from: 'PC1', to: 7}]}]) {
        const result = await gradeNetLab({topology, tests: [ping(), {type: 'ping', src: 'PC2', dst: '192.168.1.10'}]});
        assert.equal(result.ok, true);
        assert.deepEqual(result.results.map(({id, passed}) => [id, passed]), [['T1', false], ['T2', false]]);
    }
});

test('a kind of check the simulator does not know is marked', async() => {
    const {results} = await gradeNetLab({topology: lan(), tests: [{id: 'N', type: 'from_the_future'}, ping()]});
    assert.equal(results[0].unsupported, true);
    assert.equal(results[1].unsupported, undefined);
    assert.equal(results[1].passed, true);
});

const thread = (code) => new URL(`data:text/javascript,${encodeURIComponent(
    `import {parentPort} from 'node:worker_threads'; ${code}`)}`);

test('a simulation without an end or out of memory fails the checks, and the server goes on', async() => {
    const ready = "parentPort.once('message', () => { WORK }); parentPort.postMessage({ready: true});";
    const endless = await gradeNetLab({topology: lan(), tests: [ping()]},
        {worker: thread(ready.replace('WORK', 'for (;;);')), timeoutMs: 200});
    assert.deepEqual([endless.ok, endless.results[0].passed], [true, false]);
    assert.match(endless.results[0].detail, /too long/);
    const memory = await gradeNetLab({topology: lan(), tests: [ping()]},
        {worker: thread(ready.replace('WORK', 'const a = []; for (;;) { a.push(new Array(1000).fill({})); }')),
            memoryMb: 16, timeoutMs: 20000});
    assert.deepEqual([memory.ok, memory.results[0].passed], [true, false]);
    assert.equal((await post({topology: lan(), tests: [ping()]})).data.results[0].passed, true);
});

test('a simulator that does not start is a failure of the runner', async() => {
    assert.equal((await gradeNetLab({topology: lan(), tests: [ping()]}, {worker: thread("throw new Error('x');")})).ok, false);
});
