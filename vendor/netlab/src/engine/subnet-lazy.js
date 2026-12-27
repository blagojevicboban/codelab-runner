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
 * Subnet calculator and VLSM planner (IPv4).
 *
 * @module     filter_netlab/engine/subnet-lazy
 * @copyright  2026 Boban Blagojevic
 * @license    http://www.gnu.org/copyleft/gpl.html GNU GPL v3 or later
 */

/* eslint-disable no-bitwise */
import {formatIPv4, parseCIDR, parseIPv4, subnetInfo} from './ip-lazy.js';

/**
 * Classful address class of an IPv4 address.
 *
 * @param {string} ip
 * @returns {string|null} 'A', 'B', 'C', 'D' or 'E'; 'loopback' for 127/8, 'this' for 0/8.
 */
export function ipClass(ip) {
    const num = parseIPv4(ip);
    if (num === null) {
        return null;
    }
    const first = num >>> 24;
    const limits = [[1, 'this'], [127, 'A'], [128, 'loopback'], [192, 'B'], [224, 'C'], [240, 'D'], [256, 'E']];
    return limits.find(([limit]) => first < limit)[1];
}

/**
 * Whether an address is public, private (RFC 1918) or reserved for another purpose.
 *
 * @param {string} ip
 * @returns {string|null} 'public', 'private', 'loopback', 'linklocal', 'multicast' or 'reserved'.
 */
export function ipScope(ip) {
    const num = parseIPv4(ip);
    if (num === null) {
        return null;
    }
    const inside = (net, prefix) => (num >>> (32 - prefix)) === (parseIPv4(net) >>> (32 - prefix));
    const ranges = [
        ['10.0.0.0', 8, 'private'],
        ['172.16.0.0', 12, 'private'],
        ['192.168.0.0', 16, 'private'],
        ['127.0.0.0', 8, 'loopback'],
        ['169.254.0.0', 16, 'linklocal'],
        ['224.0.0.0', 4, 'multicast'],
        ['240.0.0.0', 4, 'reserved'],
        ['0.0.0.0', 8, 'reserved'],
    ];
    const hit = ranges.find(([net, prefix]) => inside(net, prefix));
    return hit ? hit[2] : 'public';
}

/**
 * Dotted binary form of an address with a vertical bar at the mask boundary.
 *
 * @param {string} ip
 * @param {number} [prefix]
 * @returns {string}
 */
export function toBinary(ip, prefix = null) {
    const num = parseIPv4(ip);
    if (num === null) {
        return '';
    }
    let out = '';
    for (let i = 0; i < 32; i++) {
        if (prefix !== null && i === prefix) {
            out += '|';
        }
        out += (num >>> (31 - i)) & 1;
        if (i % 8 === 7 && i !== 31) {
            out += '.';
        }
    }
    return out;
}

/**
 * Longest prefix (smallest block) that holds a number of hosts plus network and broadcast address.
 *
 * @param {number} hosts
 * @returns {number|null}
 */
export function neededPrefix(hosts) {
    const wanted = Math.max(1, Math.ceil(Number(hosts) || 0));
    for (let prefix = 30; prefix >= 0; prefix--) {
        if (Math.pow(2, 32 - prefix) - 2 >= wanted) {
            return prefix;
        }
    }
    return null;
}

/**
 * Everything the calculator panel shows about an address and prefix.
 *
 * @param {string} text "192.168.1.10/24" or "192.168.1.10 255.255.255.0"
 * @returns {object|null}
 */
export function describeSubnet(text) {
    const parts = String(text || '').trim().split(/[\s/]+/);
    if (parts.length !== 2) {
        return null;
    }
    const info = /^\d{1,2}$/.test(parts[1]) ? parseCIDR(`${parts[0]}/${parts[1]}`) : subnetInfo(parts[0], parts[1]);
    if (!info) {
        return null;
    }
    return {
        ...info,
        ipClass: ipClass(info.ip),
        scope: ipScope(info.ip),
        wildcard: formatIPv4((~info.maskInt) >>> 0),
        ipBinary: toBinary(info.ip, info.prefix),
        maskBinary: toBinary(info.mask, info.prefix),
    };
}

/**
 * Allocate subnets of different sizes from a block, largest first (VLSM).
 *
 * @param {string} baseCidr
 * @param {Array<{name: string, hosts: number}>} requirements
 * @returns {{fits: boolean, blocks: Array<object>, used: number, total: number}|null}
 */
export function vlsmPlan(baseCidr, requirements) {
    const base = parseCIDR(baseCidr);
    if (!base) {
        return null;
    }
    const sorted = requirements
        .map((r, index) => ({name: r.name || `N${index + 1}`, hosts: Math.max(1, Math.ceil(Number(r.hosts) || 0)), index}))
        .sort((a, b) => b.hosts - a.hosts || a.index - b.index);
    const blocks = [];
    let next = base.networkInt;
    let used = 0;
    let fits = true;
    for (const req of sorted) {
        const prefix = neededPrefix(req.hosts);
        const size = prefix === null ? Infinity : Math.pow(2, 32 - prefix);
        if (prefix === null || next + size - 1 > base.broadcastInt) {
            fits = false;
            blocks.push({name: req.name, hosts: req.hosts, prefix, network: null});
            continue;
        }
        const info = subnetInfo(formatIPv4(next), prefix);
        blocks.push({
            name: req.name,
            hosts: req.hosts,
            prefix,
            mask: info.mask,
            network: info.network,
            firstHost: info.firstHost,
            lastHost: info.lastHost,
            broadcast: info.broadcast,
            capacity: info.hostCount,
        });
        next += size;
        used += size;
    }
    return {fits, blocks, used, total: Math.pow(2, 32 - base.prefix)};
}
