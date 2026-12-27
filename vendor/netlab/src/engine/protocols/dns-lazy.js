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
 * DNS: record types, delegation between servers, a recursive resolver with a cache, and a query log.
 *
 * A server answers from its records; a NS record of a parent domain with an address of another server is a referral.
 * A server with `recursion` and `rootHints` follows referrals itself with iterative queries.
 *
 * @module     filter_netlab/engine/protocols/dns-lazy
 * @copyright  2026 Boban Blagojevic
 * @license    http://www.gnu.org/copyleft/gpl.html GNU GPL v3 or later
 */

import {createUdpFrame} from '../packet-lazy.js';
import {parseIPv4} from '../ip-lazy.js';

export const RECORD_TYPES = ['A', 'AAAA', 'CNAME', 'MX', 'NS', 'PTR', 'SOA', 'TXT'];

const MAX_STEPS = 8;

/**
 * Lower case name without the final dot.
 *
 * @param {string} name
 * @returns {string}
 */
export function normalName(name) {
    return String(name || '').trim().toLowerCase().replace(/\.$/, '');
}

/**
 * The name a reverse lookup of an address asks for.
 *
 * @param {string} ip
 * @returns {string}
 */
export function reverseName(ip) {
    return `${ip.split('.').reverse().join('.')}.in-addr.arpa`;
}

/**
 * Records of a name and type, mail exchangers ordered by preference.
 *
 * @param {Array<object>} records
 * @param {string} name
 * @param {string} type
 * @returns {Array<object>}
 */
function matching(records, name, type) {
    const found = records.filter((r) => normalName(r.name) === name && r.type.toUpperCase() === type);
    return type === 'MX' ? found.sort((a, b) => (a.priority ?? 10) - (b.priority ?? 10)) : found;
}

/**
 * Referral to the server a parent domain of the name is delegated to.
 *
 * @param {object} dev
 * @param {Array<object>} records
 * @param {string} name
 * @returns {{zone: string, server: string, ip: string}|null}
 */
function referralFor(dev, records, name) {
    const own = new Set(Array.from(dev.interfaces.values()).map((i) => i.ip).filter(Boolean));
    const labels = name.split('.');
    for (let i = 0; i < labels.length; i++) {
        const zone = labels.slice(i).join('.');
        for (const ns of matching(records, zone, 'NS')) {
            const glue = matching(records, normalName(ns.value), 'A')[0];
            if (glue && !own.has(glue.value)) {
                return {zone, server: normalName(ns.value), ip: glue.value};
            }
        }
    }
    return null;
}

/**
 * Answer a question from the records of one server.
 *
 * @param {object} dev
 * @param {string} hostname
 * @param {string} [recordType='A']
 * @returns {object} {found, hostname, type, value, answers, authoritative, referral}
 */
export function resolveDnsRecord(dev, hostname, recordType = 'A') {
    const type = String(recordType || 'A').toUpperCase();
    const asked = type === 'PTR' && parseIPv4(hostname) !== null ? reverseName(hostname) : normalName(hostname);
    const nothing = {found: false, hostname: asked, type, value: null, answers: [], authoritative: false, referral: null};
    if (!dev.dns || !dev.dns.enabled) {
        return nothing;
    }
    const records = dev.dns.records || [];
    let name = asked;
    for (let hop = 0; hop < MAX_STEPS; hop++) {
        const found = matching(records, name, type);
        if (found.length) {
            return {...nothing, found: true, type, value: found[0].value, authoritative: true, ttl: found[0].ttl,
                answers: found.map((r) => ({value: r.value, ...(type === 'MX' ? {priority: r.priority ?? 10} : {})}))};
        }
        const alias = type === 'CNAME' ? null : matching(records, name, 'CNAME')[0];
        if (!alias) {
            break;
        }
        name = normalName(alias.value);
    }
    return {...nothing, referral: referralFor(dev, records, name)};
}

/**
 * Send a DNS message from a device towards an address.
 *
 * @param {object} sim
 * @param {object} dev
 * @param {object} message {dstIp, srcPort, dstPort, payload, flowId}
 * @returns {boolean}
 */
export function sendDns(sim, dev, message) {
    const {dstIp, srcPort, dstPort, payload, flowId} = message;
    const route = dev.lookupRoute(dstIp, (d, i) => sim.isLinkUp(d, i));
    const out = route ? dev.getInterface(route.outIface) : null;
    if (!out?.ip) {
        return false;
    }
    const frame = createUdpFrame({
        srcMac: out.mac,
        srcIp: out.ip,
        dstIp,
        srcPort,
        dstPort,
        payload: {protocol: 'DNS', ...payload},
        meta: {flowId, originDevice: dev.id, createdAt: sim.now},
    });
    sim.sendIPv4ViaRoute(dev, frame, route);
    return true;
}

/**
 * Remember an answer in the query log of a server.
 *
 * @param {object} sim
 * @param {object} dev
 * @param {object} client {ip, hostname, type}
 * @param {object} result
 */
function logQuery(sim, dev, client, result) {
    let outcome = result.found ? result.value : 'NXDOMAIN';
    if (!result.found && result.referral) {
        outcome = `referral ${result.referral.zone} -> ${result.referral.ip}`;
    }
    dev.dnsLog.push({time: sim.now, client: client.ip, name: client.hostname, type: client.type, result: outcome});
}

/**
 * Reply to the client of a question.
 *
 * @param {object} sim
 * @param {object} dev
 * @param {object} client {ip, port, flowId, hostname, type}
 * @param {object} result
 */
function reply(sim, dev, client, result) {
    logQuery(sim, dev, client, result);
    sendDns(sim, dev, {dstIp: client.ip, srcPort: 53, dstPort: client.port, flowId: client.flowId,
        payload: {op: 'response', ...result, hostname: client.hostname}});
}

/**
 * Ask the next server of a recursive lookup.
 *
 * @param {object} sim
 * @param {object} dev
 * @param {object} job
 * @param {string} serverIp
 */
function ask(sim, dev, job, serverIp) {
    job.steps++;
    const flowId = `${job.client.flowId}|${dev.id}|${job.steps}`;
    sim.dnsJobs.set(flowId, job);
    const sent = sendDns(sim, dev, {dstIp: serverIp, srcPort: sim.ephemeralPortSeq++, dstPort: 53, flowId,
        payload: {op: 'query', hostname: job.client.hostname, recordType: job.client.type, recursion: false}});
    if (!sent) {
        reply(sim, dev, job.client, {found: false, type: job.client.type, value: null, answers: [], referral: null});
    }
}

/**
 * Handle a question that arrived at a server.
 *
 * @param {object} sim
 * @param {object} dev
 * @param {object} frame
 */
export function handleDnsQuery(sim, dev, frame) {
    const {hostname, recordType = 'A', recursion = true} = frame.payload;
    const result = resolveDnsRecord(dev, hostname, recordType);
    const client = {ip: frame.l3.srcIp, port: frame.l4.srcPort, flowId: frame.meta?.flowId, hostname: result.hostname,
        type: result.type};
    const roots = dev.dns?.rootHints || [];
    if (result.found || !recursion || !dev.dns?.recursion) {
        reply(sim, dev, client, result);
        return;
    }
    const key = `${client.hostname}/${client.type}`;
    const cached = dev.dnsCache.get(key);
    if (cached && cached.expiresAt > sim.now) {
        reply(sim, dev, client, {...cached.result, authoritative: false, cached: true});
        return;
    }
    const first = result.referral?.ip || roots[0];
    if (!first) {
        reply(sim, dev, client, result);
        return;
    }
    ask(sim, dev, {client, steps: 0, key}, first);
}

/**
 * Handle an answer: either of an iterative query of a resolver, or for the client that asked.
 *
 * @param {object} sim
 * @param {object} dev
 * @param {object} frame
 */
export function handleDnsResponse(sim, dev, frame) {
    const flowId = frame.meta?.flowId;
    const job = sim.dnsJobs.get(flowId);
    if (!job || !String(flowId).includes(`|${dev.id}|`)) {
        sim.appInbox.push({protocol: 'DNS', deviceId: dev.id, flowId, fromIp: frame.l3.srcIp, ...frame.payload});
        return;
    }
    sim.dnsJobs.delete(flowId);
    const result = {...frame.payload};
    delete result.op;
    delete result.protocol;
    if (!result.found && result.referral && job.steps < MAX_STEPS) {
        ask(sim, dev, job, result.referral.ip);
        return;
    }
    if (result.found) {
        dev.dnsCache.set(job.key, {result, expiresAt: sim.now + (result.ttl ?? 300) * 1000});
    }
    reply(sim, dev, job.client, {...result, authoritative: false});
}
