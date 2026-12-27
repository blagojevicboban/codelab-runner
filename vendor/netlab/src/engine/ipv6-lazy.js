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
 * IPv6 parsing, formatting, prefix matching, and EUI-64 utilities.
 *
 * @module     filter_netlab/engine/ipv6-lazy
 * @copyright  2026 Boban Blagojevic
 * @license    http://www.gnu.org/copyleft/gpl.html GNU GPL v3 or later
 */

/* eslint-disable no-bitwise */
import {normalizeMac} from './ip-lazy.js';

const FULL_MASK_128 = (1n << 128n) - 1n;

/**
 * Parse an IPv6 address string (including :: compression) into a 128-bit BigInt.
 *
 * @param {string} addr
 * @returns {bigint|null}
 */
export function parseIPv6(addr) {
    if (typeof addr !== 'string') {
        return null;
    }
    const raw = addr.trim().toLowerCase();
    if (!raw || raw.includes(':::')) {
        return null;
    }
    const halves = raw.split('::');
    if (halves.length > 2) {
        return null;
    }
    const left = halves[0] ? halves[0].split(':') : [];
    const right = halves.length === 2 && halves[1] ? halves[1].split(':') : [];

    if (halves.length === 1 && left.length !== 8) {
        return null;
    }
    const missing = 8 - (left.length + right.length);
    if (missing < 0) {
        return null;
    }
    const groups = halves.length === 2
        ? [...left, ...Array(missing).fill('0'), ...right]
        : left;

    if (groups.length !== 8) {
        return null;
    }

    let result = 0n;
    for (const g of groups) {
        if (!/^[0-9a-f]{1,4}$/.test(g)) {
            return null;
        }
        result = (result << 16n) | BigInt(parseInt(g, 16));
    }
    return result;
}

/**
 * Format a 128-bit BigInt into RFC 5952 compressed IPv6 notation.
 *
 * @param {bigint} value
 * @returns {string}
 */
export function formatIPv6(value) {
    const groups = [];
    for (let i = 7; i >= 0; i--) {
        const shift = BigInt(i * 16);
        groups.push(Number((value >> shift) & 0xffffn).toString(16));
    }

    // Find longest run of consecutive '0' groups (length >= 2).
    let bestStart = -1;
    let bestLen = 0;
    let curStart = -1;
    let curLen = 0;
    for (let i = 0; i < 8; i++) {
        if (groups[i] === '0') {
            if (curStart === -1) {
                curStart = i;
                curLen = 1;
            } else {
                curLen++;
            }
            if (curLen > bestLen) {
                bestStart = curStart;
                bestLen = curLen;
            }
        } else {
            curStart = -1;
            curLen = 0;
        }
    }

    if (bestLen >= 2) {
        const left = groups.slice(0, bestStart).join(':');
        const right = groups.slice(bestStart + bestLen).join(':');
        return `${left}::${right}`;
    }
    return groups.join(':');
}

/**
 * Compute 128-bit prefix mask BigInt for a prefix length (0..128).
 *
 * @param {number} prefix
 * @returns {bigint}
 */
export function ipv6PrefixMask(prefix) {
    if (!Number.isInteger(prefix) || prefix < 0 || prefix > 128) {
        throw new RangeError(`Invalid IPv6 prefix length: ${prefix}`);
    }
    if (prefix === 0) {
        return 0n;
    }
    return (FULL_MASK_128 << BigInt(128 - prefix)) & FULL_MASK_128;
}

/**
 * Parse IPv6 CIDR notation (e.g. "2001:db8:1::1/64").
 *
 * @param {string} cidr
 * @returns {{ip: string, ipBig: bigint, prefix: number, network: string, networkBig: bigint}|null}
 */
export function parseIPv6CIDR(cidr) {
    if (typeof cidr !== 'string') {
        return null;
    }
    const parts = cidr.trim().split('/');
    if (parts.length !== 2 || !/^\d{1,3}$/.test(parts[1])) {
        return null;
    }
    const ipBig = parseIPv6(parts[0]);
    const prefix = Number(parts[1]);
    if (ipBig === null || prefix < 0 || prefix > 128) {
        return null;
    }
    const mask = ipv6PrefixMask(prefix);
    const networkBig = ipBig & mask;
    return {
        ip: formatIPv6(ipBig),
        ipBig,
        prefix,
        network: formatIPv6(networkBig),
        networkBig,
    };
}

/**
 * Check whether an IPv6 address falls inside a given IPv6 network/prefix.
 *
 * @param {string} ip
 * @param {string} network
 * @param {number} prefix
 * @returns {boolean}
 */
export function ipv6InSubnet(ip, network, prefix) {
    const a = parseIPv6(ip);
    const b = parseIPv6(network);
    if (a === null || b === null) {
        return false;
    }
    const mask = ipv6PrefixMask(prefix);
    return (a & mask) === (b & mask);
}

/**
 * Generate a 64-bit Modified EUI-64 interface identifier from a MAC address,
 * and combine it with a /64 prefix (default link-local fe80::).
 *
 * @param {string} mac
 * @param {string} [prefix64='fe80::']
 * @returns {string|null}
 */
export function macToEui64(mac, prefix64 = 'fe80::') {
    const norm = normalizeMac(mac);
    const prefBig = parseIPv6(prefix64);
    if (!norm || prefBig === null) {
        return null;
    }
    const bytes = norm.split(':').map((b) => parseInt(b, 16));
    // Flip 7th bit (U/L bit) of first byte and insert ff:fe in the middle.
    const euiBytes = [
        bytes[0] ^ 0x02,
        bytes[1],
        bytes[2],
        0xff,
        0xfe,
        bytes[3],
        bytes[4],
        bytes[5],
    ];
    let iid = 0n;
    for (const b of euiBytes) {
        iid = (iid << 8n) | BigInt(b);
    }
    const high = prefBig & ipv6PrefixMask(64);
    return formatIPv6(high | iid);
}
