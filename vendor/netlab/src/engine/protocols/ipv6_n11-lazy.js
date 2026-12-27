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
 * IPv6 dynamic routing (OSPFv3 and EIGRP for IPv6) and DHCPv6 (stateful and stateless).
 *
 * @module     filter_netlab/engine/protocols/ipv6_n11-lazy
 * @copyright  2026 Boban Blagojevic
 * @license    http://www.gnu.org/copyleft/gpl.html GNU GPL v3 or later
 */

import {findL3Peers, AD_EIGRP, AD_OSPFV3} from './ccna_ext-lazy.js';
import {formatIPv6, parseIPv6, parseIPv6CIDR} from '../ipv6-lazy.js';

const PROTOCOLS = [
    {key: 'ospfv3', ifaceKey: 'ipv6Ospf', type: 'O', ad: AD_OSPFV3},
    {key: 'eigrpv6', ifaceKey: 'ipv6Eigrp', type: 'D', ad: AD_EIGRP},
];

/**
 * Whether a routing protocol runs on a device (EIGRP for IPv6 is shut down until `no shutdown`).
 *
 * @param {object} dev
 * @param {object} proto
 * @returns {boolean}
 */
function active(dev, proto) {
    return Boolean(dev[proto.key]) && !(proto.key === 'eigrpv6' && dev.eigrpv6.shutdown);
}

/**
 * Whether an interface takes part in a routing protocol. A router configured without any interface command (a preset)
 * uses all of its interfaces.
 *
 * @param {object} dev
 * @param {object} iface
 * @param {object} proto
 * @returns {boolean}
 */
function takesPart(dev, iface, proto) {
    if (!active(dev, proto)) {
        return false;
    }
    const explicit = Array.from(dev.interfaces.values()).some((i) => i[proto.ifaceKey]);
    return explicit ? Boolean(iface[proto.ifaceKey]) : true;
}

/**
 * Whether two routers can be neighbors of this protocol (EIGRP needs the same AS number).
 *
 * @param {object} proto
 * @param {object} a
 * @param {object} b
 * @returns {boolean}
 */
function compatible(proto, a, b) {
    return proto.key !== 'eigrpv6' || a.eigrpv6.asNumber === b.eigrpv6.asNumber;
}

/**
 * The prefixes a router starts with: the connected networks of the interfaces that take part.
 *
 * @param {object} sim
 * @param {object} r
 * @param {object} proto
 * @returns {Map<string, object>}
 */
function seedTable(sim, r, proto) {
    const map = new Map();
    for (const iface of r.interfaces.values()) {
        const cidr = iface.ipv6 && iface.ipv6Prefix && sim.isLinkUp(r, iface) && takesPart(r, iface, proto)
            ? parseIPv6CIDR(`${iface.ipv6}/${iface.ipv6Prefix}`) : null;
        if (cidr) {
            map.set(`${cidr.network}/${cidr.prefix}`, {
                type: 'C6', network: cidr.network, prefix: cidr.prefix, nextHop: null, iface: iface.name, ad: proto.ad, metric: 0,
            });
        }
    }
    return map;
}

/**
 * Take over the routes of a neighbor into the table of a router.
 *
 * @param {Map<string, object>} mine
 * @param {Map<string, object>} theirs
 * @param {object} via {iface, peer, cost, proto}
 * @returns {boolean} true when something changed
 */
function learn(mine, theirs, via) {
    let changed = false;
    for (const [key, rt] of theirs) {
        const old = mine.get(key);
        if (!old || rt.metric + via.cost < old.metric) {
            const metric = rt.metric + via.cost;
            mine.set(key, {...rt, type: via.proto.type, nextHop: via.peer.ipv6, iface: via.iface.name, metric});
            changed = true;
        }
    }
    return changed;
}

/**
 * The neighbors of an interface for a protocol.
 *
 * @param {object} sim
 * @param {object} r
 * @param {object} iface
 * @param {object} proto
 * @param {Map<string, Map>} tables
 * @returns {Array<{device: object, iface: object}>}
 */
function neighborsOn(sim, r, iface, proto, tables) {
    if (!iface.ipv6 || !sim.isLinkUp(r, iface) || !takesPart(r, iface, proto)) {
        return [];
    }
    return findL3Peers(sim, r, iface).filter((p) => p.iface.ipv6 && tables.has(p.device.id)
        && takesPart(p.device, p.iface, proto) && compatible(proto, r, p.device));
}

/**
 * One round: every router takes over the routes of its neighbors.
 *
 * @param {object} sim
 * @param {object[]} routers
 * @param {object} proto
 * @param {Map<string, Map>} tables
 * @param {boolean} first Also note the neighbors (done once)
 * @returns {boolean} true when a table changed
 */
function exchange(sim, routers, proto, tables, first) {
    let changed = false;
    for (const r of routers) {
        for (const iface of r.interfaces.values()) {
            const cost = Math.max(1, Math.round(100 / Math.max(1, iface.speed || 100)));
            for (const p of neighborsOn(sim, r, iface, proto, tables)) {
                if (first) {
                    r[`${proto.key}Neighbors`].push({address: p.iface.ipv6LinkLocal || p.iface.ipv6, iface: iface.name,
                        routerId: p.device.hostname});
                }
                changed = learn(tables.get(r.id), tables.get(p.device.id), {iface, peer: p.iface, cost, proto}) || changed;
            }
        }
    }
    return changed;
}

/**
 * Run one protocol: every router learns the IPv6 prefixes of the interfaces that take part, step by step through neighbors.
 *
 * @param {object} sim
 * @param {object} proto
 * @returns {Map<string, Map<string, object>>} learned routes by device id
 */
function runProtocol(sim, proto) {
    const routers = Array.from(sim.devices.values()).filter((d) => d.poweredOn && d.ipv6Routing && active(d, proto));
    const tables = new Map(routers.map((r) => [r.id, seedTable(sim, r, proto)]));
    for (const r of routers) {
        r[`${proto.key}Neighbors`] = [];
    }
    for (let iter = 0; iter < routers.length + 1; iter++) {
        if (!exchange(sim, routers, proto, tables, iter === 0)) {
            break;
        }
    }
    return tables;
}

/**
 * Converge OSPFv3 and EIGRP for IPv6. The route with the lower administrative distance wins.
 *
 * @param {object} sim
 */
export function convergeIPv6Routing(sim) {
    for (const d of sim.devices.values()) {
        d.ipv6DynamicRoutes = [];
        d.ospfv3Neighbors = [];
        d.eigrpv6Neighbors = [];
    }
    for (const proto of PROTOCOLS) {
        const tables = runProtocol(sim, proto);
        for (const [id, table] of tables) {
            const dev = sim.getDevice(id);
            for (const rt of table.values()) {
                if (rt.type === 'C6') {
                    continue;
                }
                const same = dev.ipv6DynamicRoutes.findIndex((x) => x.network === rt.network && x.prefix === rt.prefix);
                if (same >= 0 && dev.ipv6DynamicRoutes[same].ad <= rt.ad) {
                    continue;
                }
                const route = {...rt, networkBig: parseIPv6(rt.network)};
                if (same >= 0) {
                    dev.ipv6DynamicRoutes[same] = route;
                } else {
                    dev.ipv6DynamicRoutes.push(route);
                }
            }
        }
    }
}

/**
 * The DHCPv6 server of a client interface: a neighbor interface with `ipv6 dhcp server <pool>`.
 *
 * @param {object} sim
 * @param {object} dev
 * @param {object} iface
 * @returns {{device: object, iface: object, pool: object, name: string}|null}
 */
function findServer(sim, dev, iface) {
    for (const p of findL3Peers(sim, dev, iface)) {
        const name = p.iface.dhcpv6Server;
        const pool = name ? p.device.dhcpv6Pools?.[name] : null;
        if (pool && p.device.poweredOn) {
            return {device: p.device, iface: p.iface, pool, name};
        }
    }
    return null;
}

/**
 * Give an address from the pool of the server to a client, the same one every time.
 *
 * @param {object} server
 * @param {object} dev
 * @param {object} iface
 * @returns {string|null} address or null when the pool is not usable
 */
function lease(server, dev, iface) {
    const cidr = parseIPv6CIDR(server.pool.prefix || '');
    if (!cidr) {
        return null;
    }
    const bindings = server.device.dhcpv6Bindings = server.device.dhcpv6Bindings || [];
    const duid = `${dev.hostname}/${iface.name}`;
    let entry = bindings.find((b) => b.duid === duid && b.pool === server.name);
    if (!entry) {
        const used = bindings.filter((b) => b.pool === server.name).length;
        entry = {duid, pool: server.name, address: formatIPv6(cidr.networkBig + BigInt(0x100 + used)), prefix: cidr.prefix,
            mac: iface.mac};
        bindings.push(entry);
    }
    return entry.address;
}

/**
 * Converge DHCPv6: `ipv6 address dhcp` (stateful) and the DNS/domain of stateless clients.
 *
 * @param {object} sim
 */
export function convergeDhcpv6(sim) {
    for (const dev of sim.devices.values()) {
        dev.dhcpv6Bindings = (dev.dhcpv6Bindings || []).filter((b) => {
            const pool = dev.dhcpv6Pools?.[b.pool];
            return pool && parseIPv6CIDR(pool.prefix || '')?.prefix === b.prefix;
        });
    }
    for (const dev of sim.devices.values()) {
        for (const iface of dev.interfaces.values()) {
            const wants = iface.ipv6Dhcp || (iface.ipv6Autoconfig && dev.poweredOn);
            if (!wants || !dev.poweredOn) {
                continue;
            }
            const server = sim.isLinkUp(dev, iface) ? findServer(sim, dev, iface) : null;
            if (iface.ipv6Dhcp) {
                const address = server ? lease(server, dev, iface) : null;
                if (address) {
                    iface.setIPv6(address, server.pool.prefix.split('/')[1] ? Number(server.pool.prefix.split('/')[1]) : 64);
                    iface.dhcpv6Leased = true;
                } else if (iface.dhcpv6Leased) {
                    iface.setIPv6(null);
                    iface.dhcpv6Leased = false;
                }
            }
            if (server) {
                dev.ipv6Dns = server.pool.dns ? [...server.pool.dns] : [];
                dev.ipv6Domain = server.pool.domain || null;
            }
        }
    }
}
