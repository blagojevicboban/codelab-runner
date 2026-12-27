// This file is part of Moodle - http://moodle.org/
//
// Moodle is free software: you can redistribute it and/or modify
// it under the terms of the GNU General Public License as published by
// the Free Software Foundation, either version 3 of the License, or
// (at your option) any later version.
//
// Moodle is distributed in the hope that it will be useful,
// but WITHOUT ANY WARRANTY; without even the implied warranty of
// MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
// GNU General Public License for more details.
//
// You should have received a copy of the GNU General Public License
// along with Moodle.  If not, see <http://www.gnu.org/licenses/>.

/**
 * Load test of a web server, a deterministic subset of Apache Bench.
 *
 * One real request gives the status and the network round trip; the queue of `-c` concurrent clients is then computed
 * from the workers, the service time and the backlog of the server (or of the upstreams of a reverse proxy).
 *
 * @module     filter_netlab/engine/loadtest-lazy
 * @copyright  2026 Boban Blagojevic
 * @license    http://www.gnu.org/copyleft/gpl.html GNU GPL v3 or later
 */

export const DEFAULT_CAPACITY = {workers: 4, serviceMs: 20, backlog: 100};

/**
 * Capacity behind a server address: its own, or the sum of the upstreams of its proxy rule for the path.
 *
 * @param {object} sim
 * @param {object} server
 * @param {string} path
 * @returns {{workers: number, serviceMs: number, backlog: number}}
 */
export function capacityOf(sim, server, path) {
    const own = {...DEFAULT_CAPACITY};
    for (const key of Object.keys(own)) {
        if (Number(server.http?.[key]) > 0) {
            own[key] = Number(server.http[key]);
        }
    }
    const rule = (server.http?.proxy || []).find((p) => path.startsWith(p.path || '/'));
    if (!rule) {
        return own;
    }
    const behind = (rule.upstreams || [])
        .map((ip) => Array.from(sim.devices.values())
            .find((d) => d.poweredOn && d.http?.enabled && Array.from(d.interfaces.values()).some((i) => i.ip === ip)))
        .filter(Boolean)
        .map((d) => capacityOf(sim, d, ''));
    if (!behind.length) {
        return own;
    }
    return {
        workers: behind.reduce((sum, c) => sum + c.workers, 0),
        serviceMs: Math.max(...behind.map((c) => c.serviceMs)),
        backlog: own.backlog,
    };
}

/**
 * Run the queue of a closed load: each client sends its next request when the previous one is answered.
 *
 * @param {object} capacity
 * @param {number} requests
 * @param {number} concurrency
 * @param {number} rtt network round trip in ms
 * @returns {{completed: number, failed: number, meanMs: number, maxMs: number, totalMs: number, rps: number}}
 */
export function queueLoad(capacity, requests, concurrency, rtt) {
    const workers = new Array(capacity.workers).fill(0);
    const clients = new Array(Math.min(concurrency, requests)).fill(0);
    let failed = 0;
    let sum = 0;
    let maxMs = 0;
    let totalMs = 0;
    const refused = new Set(clients.map((c, i) => i).filter((i) => i >= capacity.workers + capacity.backlog));
    for (let sent = 0; sent < requests; sent++) {
        const client = clients.indexOf(Math.min(...clients));
        const start = clients[client];
        if (refused.has(client)) {
            failed++;
            clients[client] = start + rtt;
            totalMs = Math.max(totalMs, clients[client]);
            continue;
        }
        const worker = workers.indexOf(Math.min(...workers));
        const begin = Math.max(start + rtt / 2, workers[worker]);
        workers[worker] = begin + capacity.serviceMs;
        clients[client] = workers[worker] + rtt / 2;
        const taken = clients[client] - start;
        sum += taken;
        maxMs = Math.max(maxMs, taken);
        totalMs = Math.max(totalMs, clients[client]);
    }
    const completed = requests - failed;
    return {
        completed,
        failed,
        meanMs: completed ? Math.round((sum / completed) * 10) / 10 : 0,
        maxMs: Math.round(maxMs * 10) / 10,
        totalMs: Math.round(totalMs * 10) / 10,
        rps: totalMs ? Math.round((completed / totalMs) * 100000) / 100 : 0,
    };
}
