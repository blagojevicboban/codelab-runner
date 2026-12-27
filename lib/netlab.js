// This file is part of CodeLab runner, the interactive server of the CodeLab plugins for Moodle.
//
// CodeLab runner is free software: you can redistribute it and/or modify it under the terms of the GNU General Public
// License as published by the Free Software Foundation, either version 3 of the License, or (at your option) any later
// version. It is distributed WITHOUT ANY WARRANTY; see <http://www.gnu.org/licenses/>.

/**
 * Server-side checks of a NetLab topology for qtype_netlab (POST /netlab/grade).
 *
 * Runs the simulator of filter_netlab (vendor/netlab, the same code as in the browser) on the topology a student
 * submitted, so that a quiz does not have to trust the results the browser sent. The topology is data, not a program:
 * no code of the student runs, so there is no sandbox, but each request has a thread of its own with a time and a memory
 * limit.
 *
 * @copyright  2026 Boban Blagojević
 * @license    http://www.gnu.org/copyleft/gpl.html GNU GPL v3 or later
 */
import {readFileSync} from 'node:fs';
import {Worker} from 'node:worker_threads';

/** Largest request; the topologies of the ready labs have some tens of kilobytes. qtype_netlab has the same limit. */
export const NETLAB_BODY_MAX = 2 * 1024 * 1024;

/** Most checks of one request. */
export const NETLAB_TESTS_MAX = 200;

/** Time of one simulation, below the 15 seconds qtype_netlab waits by default. */
const TIMEOUT_MS = 5000;

/** Time to start the thread and load the simulator. */
const START_MS = 5000;

const DETAIL_MAX = 500;
const WORKER = new URL('./netlab-worker.js', import.meta.url);

/** The release of filter_netlab whose simulator is used, or '' when it is not there. */
export const NETLAB_VERSION = (() => {
    try {
        return readFileSync(new URL('../vendor/netlab/VERSION', import.meta.url), 'utf8').trim();
    } catch {
        return '';
    }
})();

/**
 * Simulate in a thread.
 *
 * @param {Object} topology
 * @param {Object[]} tests
 * @param {{timeoutMs: number, startMs: number, memoryMb: number, worker: URL}} options
 * @returns {Promise<{results?: Object[], failed?: string, fault?: boolean}>} failed: the topology could not be simulated;
 *     fault: the server could not try
 */
const simulate = (topology, tests, {timeoutMs, startMs, memoryMb, worker}) => new Promise((resolve) => {
    let thread;
    let timer;
    let ready = false;
    const done = (answer) => {
        clearTimeout(timer);
        thread?.terminate().catch(() => null);
        resolve(answer);
    };
    const broken = (reason) => done(ready ? {failed: reason} : {fault: true});
    try {
        thread = new Worker(worker, {env: {}, execArgv: [], stdout: true, stderr: true,
            resourceLimits: {maxOldGenerationSizeMb: memoryMb}});
    } catch {
        return done({fault: true});
    }
    timer = setTimeout(() => done({fault: true}), startMs);
    thread.on('message', (message) => {
        if (!message.ready) {
            return done({results: message.results});
        }
        ready = true;
        clearTimeout(timer);
        timer = setTimeout(() => done({failed: 'The simulation of the topology took too long'}), timeoutMs);
        thread.postMessage({topology, tests});
    });
    thread.on('error', () => broken('The topology could not be simulated'));
    thread.on('exit', () => broken('The topology could not be simulated'));
});

const isObject = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);

/**
 * Check a topology.
 *
 * A topology that cannot be simulated (damaged, or made to take for ever) fails its checks. It is not a failure of the
 * runner: on those qtype_netlab goes back to the results of the browser, and a student could cause that on purpose.
 *
 * @param {{topology: Object, tests: Object[]}} request
 * @param {Object} [options] limits (for the tests)
 * @returns {Promise<{ok: boolean, version?: string, results?: Array<{id: string, passed: boolean, detail: string,
 *     unsupported?: boolean}>, error?: string}>} unsupported: a kind of check this version of the simulator does not know
 */
export const gradeNetLab = async(request, options = {}) => {
    const tests = request?.tests;
    // PHP writes an empty object as [], so an empty topology is an array.
    if (!request?.topology || typeof request.topology !== 'object' || !Array.isArray(tests) || !tests.every(isObject) ||
        tests.length > NETLAB_TESTS_MAX) {
        return {ok: false, error: 'Bad request'};
    }
    const answer = tests.length ? await simulate(request.topology, tests,
        {timeoutMs: TIMEOUT_MS, startMs: START_MS, memoryMb: 256, worker: WORKER, ...options}) : {results: []};
    if (answer.fault) {
        return {ok: false, error: 'The simulator did not start'};
    }
    return {ok: true, version: NETLAB_VERSION, results: tests.map((test, i) => {
        const {passed = false, detail = answer.failed || ''} = answer.results?.[i] ?? {};
        const unsupported = detail.startsWith('Unknown assertion type');
        return {id: String(test.id ?? `T${i + 1}`), passed, detail: detail.slice(0, DETAIL_MAX),
            ...(unsupported ? {unsupported} : {})};
    })};
};
