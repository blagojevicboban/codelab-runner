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
 * Routing policy: prefix lists, route maps, policy-based routing, `distribute-list in` and `redistribute ... route-map`.
 *
 * @module     filter_netlab/engine/protocols/policy-lazy
 * @copyright  2026 Boban Blagojevic
 * @license    http://www.gnu.org/copyleft/gpl.html GNU GPL v3 or later
 */

import {evaluateAcl} from './acl-lazy.js';
import {parseIPv4, subnetInfo} from '../ip-lazy.js';

/**
 * Result of a prefix list for a route: `permit`, `deny` or null when the list does not exist.
 *
 * @param {object} dev
 * @param {string} name
 * @param {string} network
 * @param {number} length
 * @returns {string|null}
 */
export function prefixListResult(dev, name, network, length) {
    const list = dev.prefixLists?.[name];
    if (!list) {
        return null;
    }
    const net = parseIPv4(network);
    for (const entry of [...list].sort((a, b) => a.seq - b.seq)) {
        const a = subnetInfo(entry.network, entry.length);
        const inside = net !== null && a !== null && subnetInfo(network, entry.length)?.networkInt === a.networkInt;
        const low = entry.ge ?? entry.length;
        const high = entry.le ?? (entry.ge === undefined ? entry.length : 32);
        if (inside && length >= low && length <= high) {
            entry.hits = (entry.hits || 0) + 1;
            return entry.action;
        }
    }
    return 'deny';
}

/**
 * Whether a standard or extended ACL matches a route (by its network address) or a packet.
 *
 * @param {object} dev
 * @param {string} aclId
 * @param {object} subject {frame} or {route}
 * @returns {boolean}
 */
function aclMatches(dev, aclId, subject) {
    if (!dev.acls?.has(String(aclId))) {
        return false;
    }
    const frame = subject.frame || {l3: {srcIp: subject.route.network, dstIp: subject.route.network, nextProto: 'ip'}};
    return evaluateAcl(dev, aclId, frame).action === 'permit';
}

/**
 * Whether a route-map clause matches the subject.
 *
 * @param {object} dev
 * @param {object} clause
 * @param {object} subject {frame, iface} for a packet or {route} for a route
 * @returns {boolean}
 */
function clauseMatches(dev, clause, subject) {
    if (clause.matchAcl?.length && !clause.matchAcl.some((id) => aclMatches(dev, id, subject))) {
        return false;
    }
    if (clause.matchPrefix?.length) {
        if (!subject.route) {
            return false;
        }
        const {network, prefix} = subject.route;
        const hit = clause.matchPrefix.some((n) => prefixListResult(dev, n, network, prefix) === 'permit');
        if (!hit) {
            return false;
        }
    }
    if (clause.matchInterface?.length) {
        const name = subject.iface || subject.route?.iface;
        if (!clause.matchInterface.includes(name)) {
            return false;
        }
    }
    return true;
}

/**
 * Evaluate a route map: the first clause (by sequence number) that matches decides.
 *
 * @param {object} dev
 * @param {string} name
 * @param {object} subject {frame, iface} for a packet or {route} for a route
 * @returns {{action: string, clause: object}|null} null when there is no such map or no clause matches
 */
export function routeMapResult(dev, name, subject) {
    const clauses = dev.routeMaps?.[name];
    if (!clauses) {
        return null;
    }
    for (const clause of [...clauses].sort((a, b) => a.seq - b.seq)) {
        if (clauseMatches(dev, clause, subject)) {
            return {action: clause.action, clause};
        }
    }
    return null;
}

/**
 * Policy-based routing: the next hop or interface a route map on the ingress interface forces for a packet.
 *
 * @param {object} dev
 * @param {object} inIface
 * @param {object} frame
 * @param {Function} isLinkUp
 * @returns {{route: object, outIface: string, nextHopIp: string}|null} null when normal routing applies
 */
export function policyRoute(dev, inIface, frame, isLinkUp) {
    if (!inIface.policyRoute) {
        return null;
    }
    const result = routeMapResult(dev, inIface.policyRoute, {frame, iface: inIface.name});
    if (!result || result.action !== 'permit') {
        return null;
    }
    const {clause} = result;
    const route = {type: 'PBR', network: '0.0.0.0', prefix: 0, mask: '0.0.0.0', ad: 0, metric: 0};
    let found = null;
    if (clause.setNextHop) {
        const via = dev.lookupRoute(clause.setNextHop, isLinkUp);
        found = via ? {route, outIface: via.outIface, nextHopIp: clause.setNextHop} : null;
    } else if (clause.setInterface) {
        const out = dev.getInterface(clause.setInterface);
        found = out && out.adminUp && isLinkUp(dev, out) ? {route, outIface: out.name, nextHopIp: frame.l3.dstIp} : null;
    }
    if (found) {
        clause.hits = (clause.hits || 0) + 1;
    }
    return found;
}

/**
 * May a redistributed route enter the routing process? Without `route-map` every route may.
 *
 * @param {object} dev
 * @param {object} cfg Routing process (ospf, eigrp or rip) of the device
 * @param {string} source `static` or `connected`
 * @param {object} route {network, prefix, iface}
 * @returns {boolean}
 */
export function redistributionAllowed(dev, cfg, source, route) {
    const name = cfg.redistributeMap?.[source];
    if (!name) {
        return true;
    }
    const result = routeMapResult(dev, name, {route});
    return result?.action === 'permit';
}

/**
 * Verdict of one `distribute-list` entry for a route: `permit`, `deny` or null when the list does not exist.
 *
 * @param {object} dev
 * @param {object} filter {kind, name}
 * @param {object} route
 * @returns {string|null}
 */
function filterVerdict(dev, filter, route) {
    if (filter.kind === 'prefix') {
        return prefixListResult(dev, filter.name, route.network, route.prefix);
    }
    if (!dev.acls?.has(filter.name)) {
        return null;
    }
    return aclMatches(dev, filter.name, {route}) ? 'permit' : 'deny';
}

/** Routing process key to the route type letters it installs. */
const PROTOCOL_TYPES = {ospf: 'O', eigrp: 'D', rip: 'R'};

/**
 * After a convergence: remove the learned routes a `distribute-list ... in` does not permit.
 *
 * @param {object} sim
 */
export function convergePolicy(sim) {
    for (const dev of sim.devices.values()) {
        for (const [key, letter] of Object.entries(PROTOCOL_TYPES)) {
            const filters = dev[key]?.distributeIn || [];
            if (!filters.length) {
                continue;
            }
            dev.dynamicRoutes = dev.dynamicRoutes.filter((r) => {
                if (!r.type.startsWith(letter) || !r.nextHop) {
                    return true;
                }
                return filters.filter((f) => !f.iface || f.iface === r.iface).every((f) => filterVerdict(dev, f, r) !== 'deny');
            });
        }
    }
}
