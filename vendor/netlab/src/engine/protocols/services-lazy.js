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
 * DHCPv4 leases: pools, excluded addresses, reservations by MAC address and the lease options.
 *
 * @module     filter_netlab/engine/protocols/services-lazy
 * @copyright  2026 Boban Blagojevic
 * @license    http://www.gnu.org/copyleft/gpl.html GNU GPL v3 or later
 */

/* eslint-disable no-bitwise, complexity */
import {formatIPv4, normalizeMac, parseIPv4, sameSubnet, subnetInfo} from '../ip-lazy.js';

/**
 * Allocate or return an existing DHCPv4 lease from a server/router's DHCP pools.
 *
 * @param {object} dhcpDev Device acting as DHCP server (Server or Router)
 * @param {string} clientMac
 * @param {string|null} gatewayIp Giaddr (from DHCP relay) or server interface IP
 * @returns {object|null} Lease `{ip, mask, prefix, defaultRouter, dnsServer, poolName}`
 */
export function allocateDhcpLease(dhcpDev, clientMac, gatewayIp) {
    if (!dhcpDev.dhcp || !dhcpDev.dhcp.enabled) {
        return null;
    }
    const excluded = new Set(dhcpDev.dhcp.excludedAddresses || []);
    const reserved = (dhcpDev.dhcp.reservations || [])
        .map((r) => ({ip: r.ip, mac: normalizeMac(r.mac)}))
        .filter((r) => r.mac);
    const mine = reserved.find((r) => r.mac === normalizeMac(clientMac));

    for (const pool of (dhcpDev.dhcp.pools || [])) {
        const info = subnetInfo(pool.network, pool.mask ?? pool.prefix ?? 24);
        if (!info) {
            continue;
        }
        if (gatewayIp && !sameSubnet(gatewayIp, info.network, info.prefix)) {
            continue;
        }

        if (!pool.leases) {
            pool.leases = {};
        }
        const offer = (ip) => ({
            ip,
            mask: info.mask,
            prefix: info.prefix,
            defaultRouter: pool.defaultRouter || null,
            dnsServer: pool.dnsServer || null,
            leaseSeconds: pool.leaseSeconds || 86400,
            poolName: pool.name || 'default',
        });
        if (mine && sameSubnet(mine.ip, info.network, info.prefix)) {
            pool.leases[mine.ip] = clientMac;
            return offer(mine.ip);
        }

        // Return existing lease for this MAC if still present.
        const held = Object.entries(pool.leases).find(([, mac]) => mac === clientMac);
        if (held) {
            return offer(held[0]);
        }

        // Find first free IP in pool range.
        const startInt = pool.startIp ? parseIPv4(pool.startIp) : (info.networkInt + 1) >>> 0;
        const endInt = pool.endIp ? parseIPv4(pool.endIp) : (info.broadcastInt - 1) >>> 0;
        const usedIps = new Set([...Object.keys(pool.leases), ...reserved.map((r) => r.ip)]);
        if (pool.defaultRouter) {
            usedIps.add(pool.defaultRouter);
        }
        for (const iface of dhcpDev.interfaces.values()) {
            if (iface.ip) {
                usedIps.add(iface.ip);
            }
        }

        for (let cur = startInt; cur <= endInt; cur++) {
            const candidate = formatIPv4(cur);
            if (excluded.has(candidate) || usedIps.has(candidate)) {
                continue;
            }
            pool.leases[candidate] = clientMac;
            return offer(candidate);
        }
    }

    return null;
}
