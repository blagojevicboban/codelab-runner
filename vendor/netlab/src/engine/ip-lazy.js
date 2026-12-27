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
 * IPv4, CIDR/VLSM subnetting, and MAC address utilities.
 *
 * @module     filter_netlab/engine/ip-lazy
 * @copyright  2026 Boban Blagojevic
 * @license    http://www.gnu.org/copyleft/gpl.html GNU GPL v3 or later
 */

/* eslint-disable no-bitwise, no-nested-ternary */
export const BROADCAST_MAC = 'ff:ff:ff:ff:ff:ff';
export const BROADCAST_IP = '255.255.255.255';

/**
 * Parse a dotted-decimal IPv4 address into an unsigned 32-bit integer.
 *
 * @param {string} ip
 * @returns {number|null}
 */
export function parseIPv4(ip) {
    if (typeof ip !== 'string') {
        return null;
    }
    const parts = ip.trim().split('.');
    if (parts.length !== 4) {
        return null;
    }
    let result = 0;
    for (let i = 0; i < 4; i++) {
        if (!/^\d{1,3}$/.test(parts[i])) {
            return null;
        }
        const octet = Number(parts[i]);
        if (octet < 0 || octet > 255) {
            return null;
        }
        result = ((result << 8) | octet) >>> 0;
    }
    return result;
}

/**
 * Format an unsigned 32-bit integer as dotted-decimal IPv4.
 *
 * @param {number} num
 * @returns {string}
 */
export function formatIPv4(num) {
    const n = num >>> 0;
    return [
        (n >>> 24) & 0xff,
        (n >>> 16) & 0xff,
        (n >>> 8) & 0xff,
        n & 0xff,
    ].join('.');
}

/**
 * Convert CIDR prefix length (0..32) to unsigned 32-bit mask integer.
 *
 * @param {number} prefix
 * @returns {number}
 */
export function prefixToMaskInt(prefix) {
    if (!Number.isInteger(prefix) || prefix < 0 || prefix > 32) {
        throw new RangeError(`Invalid IPv4 prefix length: ${prefix}`);
    }
    if (prefix === 0) {
        return 0;
    }
    return (0xffffffff << (32 - prefix)) >>> 0;
}

/**
 * Convert CIDR prefix length (0..32) to dotted-decimal subnet mask.
 *
 * @param {number} prefix
 * @returns {string}
 */
export function prefixToMask(prefix) {
    return formatIPv4(prefixToMaskInt(prefix));
}

/**
 * Convert dotted-decimal subnet mask to CIDR prefix length, or null if invalid/non-contiguous.
 *
 * @param {string} mask
 * @returns {number|null}
 */
export function maskToPrefix(mask) {
    const num = parseIPv4(mask);
    if (num === null) {
        return null;
    }
    if (num === 0) {
        return 0;
    }
    // Contiguous leading 1-bits iff (~num + 1) is a power of two (or num === 0xffffffff).
    const inv = (~num) >>> 0;
    if ((inv & (inv + 1)) !== 0) {
        return null;
    }
    let prefix = 0;
    let bit = 0x80000000;
    while (bit !== 0 && (num & bit) !== 0) {
        prefix++;
        bit >>>= 1;
    }
    return prefix;
}

/**
 * Check if a dotted-decimal string is a valid contiguous IPv4 subnet mask.
 *
 * @param {string} mask
 * @returns {boolean}
 */
export function isValidMask(mask) {
    return maskToPrefix(mask) !== null;
}

/**
 * Parse CIDR notation (e.g. "192.168.1.10/24") into {ip, ipInt, prefix, mask, network, broadcast}.
 *
 * @param {string} cidr
 * @returns {object|null}
 */
export function parseCIDR(cidr) {
    if (typeof cidr !== 'string') {
        return null;
    }
    const parts = cidr.trim().split('/');
    if (parts.length !== 2) {
        return null;
    }
    const ipInt = parseIPv4(parts[0]);
    if (ipInt === null || !/^\d{1,2}$/.test(parts[1])) {
        return null;
    }
    const prefix = Number(parts[1]);
    if (prefix < 0 || prefix > 32) {
        return null;
    }
    return subnetInfo(parts[0], prefix);
}

/**
 * Compute subnet metadata from IPv4 string and prefix (number) or mask (string).
 *
 * @param {string} ip
 * @param {number|string} prefixOrMask
 * @returns {object|null}
 */
export function subnetInfo(ip, prefixOrMask) {
    const ipInt = parseIPv4(ip);
    if (ipInt === null) {
        return null;
    }
    const prefix = typeof prefixOrMask === 'number' ? prefixOrMask : maskToPrefix(prefixOrMask);
    if (prefix === null || !Number.isInteger(prefix) || prefix < 0 || prefix > 32) {
        return null;
    }
    const maskInt = prefixToMaskInt(prefix);
    const networkInt = (ipInt & maskInt) >>> 0;
    const broadcastInt = (networkInt | ((~maskInt) >>> 0)) >>> 0;
    const totalAddresses = Math.pow(2, 32 - prefix);
    const hostCount = prefix >= 31 ? (prefix === 32 ? 1 : 2) : Math.max(0, totalAddresses - 2);
    const firstHostInt = prefix >= 31 ? networkInt : (networkInt + 1) >>> 0;
    const lastHostInt = prefix >= 31 ? broadcastInt : (broadcastInt - 1) >>> 0;

    return {
        ip: formatIPv4(ipInt),
        ipInt,
        prefix,
        mask: formatIPv4(maskInt),
        maskInt,
        network: formatIPv4(networkInt),
        networkInt,
        broadcast: formatIPv4(broadcastInt),
        broadcastInt,
        firstHost: formatIPv4(firstHostInt),
        lastHost: formatIPv4(lastHostInt),
        hostCount,
    };
}

/**
 * Return the network address string for an IP and prefix/mask.
 *
 * @param {string} ip
 * @param {number|string} prefixOrMask
 * @returns {string|null}
 */
export function networkAddress(ip, prefixOrMask) {
    const info = subnetInfo(ip, prefixOrMask);
    return info ? info.network : null;
}

/**
 * Check whether two IPv4 addresses belong to the same subnet under a given prefix/mask.
 *
 * @param {string} ipA
 * @param {string} ipB
 * @param {number|string} prefixOrMask
 * @returns {boolean}
 */
export function sameSubnet(ipA, ipB, prefixOrMask) {
    const a = subnetInfo(ipA, prefixOrMask);
    const b = subnetInfo(ipB, prefixOrMask);
    if (!a || !b) {
        return false;
    }
    return a.networkInt === b.networkInt;
}

/**
 * Check whether an IPv4 address falls inside a network/prefix.
 *
 * @param {string} ip
 * @param {string} network
 * @param {number|string} prefixOrMask
 * @returns {boolean}
 */
export function ipInSubnet(ip, network, prefixOrMask) {
    return sameSubnet(ip, network, prefixOrMask);
}

/**
 * Check whether two IPv4 subnets overlap (useful for VLSM validation).
 *
 * @param {string} cidrA
 * @param {string} cidrB
 * @returns {boolean}
 */
export function subnetsOverlap(cidrA, cidrB) {
    const a = parseCIDR(cidrA);
    const b = parseCIDR(cidrB);
    if (!a || !b) {
        return false;
    }
    return a.networkInt <= b.broadcastInt && b.networkInt <= a.broadcastInt;
}

/**
 * Normalize a MAC address into lowercase colon-separated form (aa:bb:cc:dd:ee:ff).
 * Accepts colon, hyphen, or Cisco dot notation (aabb.ccdd.eeff).
 *
 * @param {string} mac
 * @returns {string|null}
 */
export function normalizeMac(mac) {
    if (typeof mac !== 'string') {
        return null;
    }
    const hex = mac.trim().toLowerCase().replace(/[:\-.]/g, '');
    if (!/^[0-9a-f]{12}$/.test(hex)) {
        return null;
    }
    return hex.match(/.{2}/g).join(':');
}

/**
 * Check whether a string is a valid MAC address.
 *
 * @param {string} mac
 * @returns {boolean}
 */
export function isValidMac(mac) {
    return normalizeMac(mac) !== null;
}

/**
 * Format a MAC address in Cisco dot notation (aabb.ccdd.eeff).
 *
 * @param {string} mac
 * @returns {string}
 */
export function formatCiscoMac(mac) {
    const norm = normalizeMac(mac);
    if (!norm) {
        return mac;
    }
    const hex = norm.replace(/:/g, '');
    return `${hex.slice(0, 4)}.${hex.slice(4, 8)}.${hex.slice(8, 12)}`;
}

/**
 * Deterministically generate a locally-administered unicast MAC address from a numeric seed.
 *
 * @param {number} seed
 * @returns {string}
 */
export function generateMac(seed) {
    const s = (seed >>> 0) & 0xffffff;
    const b3 = (s >>> 16) & 0xff;
    const b4 = (s >>> 8) & 0xff;
    const b5 = s & 0xff;
    const hex = (n) => n.toString(16).padStart(2, '0');
    return `02:00:5e:${hex(b3)}:${hex(b4)}:${hex(b5)}`;
}
