// This file is part of CodeLab runner, the interactive server of the CodeLab plugins for Moodle.
//
// CodeLab runner is free software: you can redistribute it and/or modify it under the terms of the GNU General Public
// License as published by the Free Software Foundation, either version 3 of the License, or (at your option) any later
// version. It is distributed WITHOUT ANY WARRANTY; see <http://www.gnu.org/licenses/>.

/**
 * What the server did and does, for Prometheus (GET /metrics): runs by language and status, their times, the wait for a
 * place, refused requests, and the memory of the language services. The labels never name a site or a user, and their
 * values come from fixed lists, so the number of series stays small.
 *
 * The endpoint is there only with CODELAB_METRICS_TOKEN, and asks for it as a bearer token.
 *
 * @copyright  2026 Boban Blagojević
 * @license    http://www.gnu.org/copyleft/gpl.html GNU GPL v3 or later
 */
import {createHash, timingSafeEqual} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {LANGUAGES} from './sandbox.js';

/** Upper limits of the buckets of the times, in seconds. */
export const BUCKETS = [0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30];

/** Shortest token that is accepted. */
const TOKEN_MIN = 16;

/** The metrics that are counted, by name without the prefix codelab_. */
const COUNTED = {
    runs_total: ['counter', 'Programs that ended, by kind (session, grading, measure, weblab, netlab), language and status.'],
    refused_total: ['counter', 'Requests refused because there was no place (busy) or by the quota of the site (quota).'],
    analysis_requests_total: ['counter', 'Requests to the language services, by language, operation and result.'],
    run_seconds: ['histogram', 'Time of a graded program on the clock, without the compilation (SQL has none).'],
    grading_seconds: ['histogram', 'Time of a whole run for grading, with the compilation, without the wait for a place.'],
    queue_wait_seconds: ['histogram', 'Wait of a run for its place.'],
};

/**
 * The language as a label: one of the runner's, or other, whatever the request says.
 *
 * @param {*} lang
 * @returns {string}
 */
export const languageLabel = (lang) => (typeof lang === 'string' && Object.hasOwn(LANGUAGES, lang) ? lang : 'other');

/**
 * Labels in the text format of Prometheus.
 *
 * @param {Object<string, string>} labels
 * @returns {string} '' without labels
 */
export const labelText = (labels) => {
    const parts = Object.entries(labels).map(([name, value]) =>
        `${name}="${String(value).replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n')}"`);
    return parts.length ? `{${parts.join(',')}}` : '';
};

/**
 * The counters of one server.
 */
export class Metrics {
    constructor() {
        /** @type {Map<string, Map<string, Object>>} the series of each counted metric by their labels */
        this.series = new Map(Object.keys(COUNTED).map((name) => [name, new Map()]));
    }

    /**
     * One more of something.
     *
     * @param {string} name a counter of COUNTED
     * @param {Object<string, string>} labels
     */
    count(name, labels) {
        const all = this.series.get(name);
        const key = labelText(labels);
        const one = all.get(key) || {labels, value: 0};
        one.value++;
        all.set(key, one);
    }

    /**
     * A time.
     *
     * @param {string} name a histogram of COUNTED
     * @param {Object<string, string>} labels
     * @param {number} seconds
     */
    time(name, labels, seconds) {
        if (!Number.isFinite(seconds)) {
            return;
        }
        const all = this.series.get(name);
        const key = labelText(labels);
        const one = all.get(key) || {labels, buckets: BUCKETS.map(() => 0), sum: 0, count: 0};
        BUCKETS.forEach((limit, i) => {
            one.buckets[i] += seconds <= limit ? 1 : 0;
        });
        one.sum += Math.max(0, seconds);
        one.count++;
        all.set(key, one);
    }

    /**
     * A run for grading, a measuring, a WebLab or a NetLab check that ended.
     *
     * @param {string} type grading, measure, weblab or netlab
     * @param {string} lang
     * @param {{status: string, time?: number}} result
     * @param {number} seconds the whole run
     */
    ran(type, lang, result, seconds) {
        const language = languageLabel(lang);
        this.count('runs_total', {type, language, status: result.status});
        if (type === 'grading') {
            this.time('grading_seconds', {language}, seconds);
            this.time('run_seconds', {language}, result.time);
        }
    }

    /**
     * Follow the messages of a session, and count its program once, when it ends.
     *
     * @returns {{start: function(Object): void, sent: function(Object): void, closed: function(): void}}
     */
    session() {
        let language = null;
        let counted = false;
        const end = (status) => {
            if (language && !counted) {
                counted = true;
                this.count('runs_total', {type: 'session', language, status});
            }
        };
        return {
            start: (message) => {
                if (message?.type === 'start' && !language) {
                    language = languageLabel(message.lang);
                }
            },
            sent: (message) => {
                if (message.type === 'exit') {
                    end(message.status);
                } else if (message.type === 'error') {
                    end('error');
                } else if (message.type === 'compile' && message.ok === false) {
                    end('compile');
                }
            },
            // The reader left the page while the program ran.
            closed: () => end('stopped'),
        };
    }

    /**
     * Everything in the text format of Prometheus.
     *
     * @param {Array<{name: string, type?: string, help: string, values: Array<{labels?: Object, value: number}>}>} now
     *     what is measured at the moment of the question; names with their prefix
     * @returns {string}
     */
    text(now = []) {
        const lines = [];
        const head = (name, type, help) => lines.push(`# HELP ${name} ${help}`, `# TYPE ${name} ${type}`);
        for (const {name, type = 'gauge', help, values} of now) {
            if (values.length) {
                head(name, type, help);
                values.forEach(({labels = {}, value}) => lines.push(`${name}${labelText(labels)} ${value}`));
            }
        }
        for (const [short, [type, help]] of Object.entries(COUNTED)) {
            const all = this.series.get(short);
            if (!all.size) {
                continue;
            }
            const name = `codelab_${short}`;
            head(name, type, help);
            for (const one of all.values()) {
                if (type === 'counter') {
                    lines.push(`${name}${labelText(one.labels)} ${one.value}`);
                    continue;
                }
                BUCKETS.forEach((limit, i) =>
                    lines.push(`${name}_bucket${labelText({...one.labels, le: limit})} ${one.buckets[i]}`));
                lines.push(`${name}_bucket${labelText({...one.labels, le: '+Inf'})} ${one.count}`,
                    `${name}_sum${labelText(one.labels)} ${Math.round(one.sum * 1e6) / 1e6}`,
                    `${name}_count${labelText(one.labels)} ${one.count}`);
            }
        }
        return `${lines.join('\n')}\n`;
    }
}

/**
 * The memory of a process and of those it started (the language services run in bubblewrap, whose own process is small).
 *
 * @param {?number} pid
 * @returns {Promise<number>} resident bytes, 0 when the process is gone or the system has no /proc
 */
export const treeMemory = async(pid) => {
    let bytes = 0;
    const seen = new Set();
    const waiting = pid ? [pid] : [];
    while (waiting.length && seen.size < 100) {
        const id = Number(waiting.pop());
        if (seen.has(id)) {
            continue;
        }
        seen.add(id);
        const [status, children] = await Promise.all([`/proc/${id}/status`, `/proc/${id}/task/${id}/children`]
            .map((path) => readFile(path, 'utf8').catch(() => '')));
        bytes += Number(/^VmRSS:\s+(\d+) kB/m.exec(status)?.[1] || 0) * 1024;
        waiting.push(...children.split(' ').filter(Boolean));
    }
    return bytes;
};

/**
 * What the server is doing now.
 *
 * @param {Object} state
 * @param {string} state.version
 * @param {number} state.sessions
 * @param {number} state.maxSessions
 * @param {Object<string, import('./queue.js').BatchQueue>} state.queues by kind of run
 * @param {number} state.analysisConnections
 * @param {Object[]} state.services the language services (Analyzer, ClangdService), each once
 * @returns {Promise<Object[]>} for Metrics.text()
 */
export const currentValues = async({version, sessions, maxSessions, queues, analysisConnections, services}) => {
    const kinds = Object.entries(queues);
    const here = services.filter((s) => s.available());
    const label = (s) => ({service: s.name.replace(/ /g, '_')});
    const memory = await Promise.all(here.map((s) => treeMemory(s.child?.pid)));
    const cpu = process.cpuUsage();
    return [
        {name: 'codelab_info', help: 'Version of the runner.', values: [{labels: {version}, value: 1}]},
        {name: 'codelab_sessions', help: 'Open sessions (Run and Step).', values: [{value: sessions}]},
        {name: 'codelab_sessions_max', help: 'Places for sessions.', values: [{value: maxSessions}]},
        {name: 'codelab_running', help: 'Runs going on now, by kind.',
            values: kinds.map(([type, q]) => ({labels: {type}, value: q.running}))},
        {name: 'codelab_queued', help: 'Runs waiting for a place now, by kind.',
            values: kinds.map(([type, q]) => ({labels: {type}, value: q.queued}))},
        {name: 'codelab_places', help: 'Places for runs, by kind.',
            values: kinds.map(([type, q]) => ({labels: {type}, value: q.max}))},
        {name: 'codelab_analysis_connections', help: 'Editors connected to the language services.',
            values: [{value: analysisConnections}]},
        {name: 'codelab_analysis_up', help: 'Whether a language service of this server is running (it stops when idle).',
            values: here.map((s) => ({labels: label(s), value: s.child ? 1 : 0}))},
        {name: 'codelab_analysis_memory_bytes', help: 'Resident memory of a language service.',
            values: here.map((s, i) => ({labels: label(s), value: memory[i]}))},
        {name: 'process_resident_memory_bytes', help: 'Resident memory of the server itself.',
            values: [{value: process.memoryUsage.rss()}]},
        {name: 'process_cpu_seconds_total', type: 'counter', help: 'CPU time of the server itself, without the programs.',
            values: [{value: (cpu.user + cpu.system) / 1e6}]},
        {name: 'process_start_time_seconds', help: 'When the server started.',
            values: [{value: Math.round(Date.now() / 1000 - process.uptime())}]},
    ];
};

/**
 * Whether a request for the metrics may be answered.
 *
 * @param {string|undefined} authorization header Authorization
 * @param {string} token CODELAB_METRICS_TOKEN
 * @returns {number} 200, 401 (a wrong token or none), or 404 (the metrics are not switched on)
 */
export const metricsAccess = (authorization, token) => {
    if (!token || token.length < TOKEN_MIN) {
        return 404;
    }
    const digest = (text) => createHash('sha256').update(text).digest();
    const given = /^Bearer +(\S+)$/i.exec(String(authorization || ''))?.[1] || '';
    return timingSafeEqual(digest(given), digest(token)) ? 200 : 401;
};
