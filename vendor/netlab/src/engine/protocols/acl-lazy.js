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
 * Standard, Extended, and Named IPv4 Access Control List (ACL) evaluator.
 *
 * @module     filter_netlab/engine/protocols/acl-lazy
 * @copyright  2026 Boban Blagojevic
 * @license    http://www.gnu.org/copyleft/gpl.html GNU GPL v3 or later
 */

/* eslint-disable no-bitwise */
import {parseIPv4} from '../ip-lazy.js';

/**
 * Check if an IPv4 address matches an ACL address specification:
 * 'any', {ip, wildcard}, or a plain IP string (treated as host / wildcard 0.0.0.0).
 *
 * @param {string} ip
 * @param {string|object} spec
 * @returns {boolean}
 */
function matchAddress(ip, spec) {
    if (!spec || spec === 'any') {
        return true;
    }
    const ipInt = parseIPv4(ip);
    if (ipInt === null) {
        return false;
    }
    if (typeof spec === 'string') {
        const targetInt = parseIPv4(spec);
        return targetInt !== null && ipInt === targetInt;
    }
    const netInt = parseIPv4(spec.ip);
    const wcInt = parseIPv4(spec.wildcard ?? '0.0.0.0');
    if (netInt === null || wcInt === null) {
        return false;
    }
    const maskInt = (~wcInt) >>> 0;
    return ((ipInt & maskInt) >>> 0) === ((netInt & maskInt) >>> 0);
}

/**
 * Check if a transport port matches an ACL port condition ({op: 'eq'|'neq'|'gt'|'lt', port}).
 *
 * @param {number|undefined} actualPort
 * @param {object|number|null} cond
 * @returns {boolean}
 */
function matchPort(actualPort, cond) {
    if (cond === null || cond === undefined) {
        return true;
    }
    if (actualPort === null || actualPort === undefined) {
        return false;
    }
    if (typeof cond === 'number') {
        return actualPort === cond;
    }
    switch (cond.op) {
        case 'eq':
            return actualPort === cond.port;
        case 'neq':
            return actualPort !== cond.port;
        case 'gt':
            return actualPort > cond.port;
        case 'lt':
            return actualPort < cond.port;
        default:
            return false;
    }
}

/**
 * Evaluate a named/numbered ACL against an IPv4 frame.
 *
 * @param {object} dev Device holding `dev.acls`
 * @param {string|number} aclId
 * @param {object} frame
 * @returns {{action: 'permit'|'deny', aclId: string, ruleIndex: number|null, reason: string}}
 */
export function evaluateAcl(dev, aclId, frame) {
    const key = String(aclId);
    const acl = dev.acls?.get(key);
    // Cisco behavior: if an interface references a non-existent ACL, traffic is permitted.
    if (!acl || !Array.isArray(acl.rules) || acl.rules.length === 0) {
        return {action: 'permit', aclId: key, ruleIndex: null, reason: 'ACL not defined'};
    }

    const srcIp = frame.l3?.srcIp;
    const dstIp = frame.l3?.dstIp;
    const proto = (frame.l3?.nextProto || 'ip').toLowerCase();
    const srcPort = frame.l4?.srcPort;
    const dstPort = frame.l4?.dstPort;

    for (let i = 0; i < acl.rules.length; i++) {
        const rule = acl.rules[i];
        const ruleProto = (rule.protocol || 'ip').toLowerCase();

        if (ruleProto !== 'ip' && ruleProto !== proto) {
            continue;
        }
        if (!matchAddress(srcIp, rule.src)) {
            continue;
        }
        if (acl.type === 'extended' || rule.dst !== undefined) {
            if (!matchAddress(dstIp, rule.dst)) {
                continue;
            }
            if (!matchPort(srcPort, rule.srcPort)) {
                continue;
            }
            if (!matchPort(dstPort, rule.dstPort)) {
                continue;
            }
            if (rule.established && !(frame.l4?.flags?.includes('ACK') || frame.l4?.flags?.includes('RST'))) {
                continue;
            }
        }

        rule.hits = (rule.hits || 0) + 1;
        return {
            action: rule.action,
            aclId: key,
            ruleIndex: i,
            reason: `Matched ACL ${key} entry ${i + 1} (${rule.action} ${ruleProto})`,
        };
    }

    // Implicit deny any at the end of every Cisco ACL.
    acl.implicitDenyHits = (acl.implicitDenyHits || 0) + 1;
    return {
        action: 'deny',
        aclId: key,
        ruleIndex: null,
        reason: `Dropped by ACL ${key} implicit deny any`,
    };
}
