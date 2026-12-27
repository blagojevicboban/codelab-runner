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
 * RIPv2 (Distance-Vector, Hop Count, AD 120) and eBGP (Autonomous Systems, AD 20)
 * dynamic routing convergence engines.
 *
 * @module     filter_netlab/engine/protocols/rip_bgp-lazy
 * @copyright  2026 Boban Blagojevic
 * @license    http://www.gnu.org/copyleft/gpl.html GNU GPL v3 or later
 */

/* eslint-disable complexity, max-depth */
import {sameSubnet, subnetInfo} from '../ip-lazy.js';

export const AD_RIP = 120;
export const AD_EBGP = 20;

/**
 * Find directly adjacent L3 router peers on a router's active interface.
 *
 * @param {object} sim
 * @param {object} dev
 * @param {object} iface
 * @returns {Array<{device: object, iface: object}>}
 */
function directRouterPeers(sim, dev, iface) {
    if (!iface.linkId || !sim.isLinkUp(dev, iface)) {
        return [];
    }
    const visited = new Set([`${dev.id}:${iface.name}`]);
    const queue = [{d: dev, i: iface}];
    const peers = [];

    while (queue.length > 0) {
        const {d, i} = queue.shift();
        if (!i.linkId || !sim.isLinkUp(d, i)) {
            continue;
        }
        const link = sim.links.get(i.linkId);
        const end = link.a.deviceId === d.id && link.a.iface === i.name ? link.b : link.a;
        const pd = sim.getDevice(end.deviceId);
        if (!pd || !pd.poweredOn) {
            continue;
        }
        const pi = pd.getInterface(end.iface);
        if (!pi || !pi.adminUp) {
            continue;
        }
        const key = `${pd.id}:${pi.name}`;
        if (visited.has(key)) {
            continue;
        }
        visited.add(key);

        if (pd.type === 'hub' || pd.type === 'switch' || pd.type === 'sniffer') {
            for (const p of pd.interfaces.values()) {
                if (p.name !== pi.name && sim.isLinkUp(pd, p) && p.stpState !== 'blocking') {
                    queue.push({d: pd, i: p});
                }
            }
        } else if (pd.id !== dev.id && pd.ipRouting) {
            peers.push({device: pd, iface: pi});
        }
    }
    return peers;
}

/**
 * Converge RIPv2 (Bellman-Ford hop count, max 15 hops) across all RIP-enabled routers.
 *
 * @param {object} sim
 */
export function convergeRip(sim) {
    for (const d of sim.devices.values()) {
        d.dynamicRoutes = d.dynamicRoutes.filter((r) => r.type !== 'R');
    }
    const routers = Array.from(sim.devices.values()).filter(
        (d) => d.poweredOn && d.ipRouting && d.rip && (d.rip.networks?.length > 0)
    );
    if (routers.length === 0) {
        return;
    }

    // Seed each RIP router with its directly connected networks matching RIP `network` statements.
    const tables = new Map(); // Map of routerId -> Map<"net/prefix", route>.
    for (const r of routers) {
        const map = new Map();
        for (const iface of r.interfaces.values()) {
            if (!iface.ip || !sim.isLinkUp(r, iface)) {
                continue;
            }
            const info = subnetInfo(iface.ip, iface.prefix);
            if (!info) {
                continue;
            }
            const matched = r.rip.networks.some((n) => sameSubnet(iface.ip, n, 8) || sameSubnet(iface.ip, n, info.prefix));
            if (matched) {
                map.set(`${info.network}/${info.prefix}`, {
                    type: 'C-RIP',
                    network: info.network,
                    prefix: info.prefix,
                    mask: info.mask,
                    nextHop: null,
                    iface: iface.name,
                    ad: AD_RIP,
                    metric: 0,
                });
            }
        }
        tables.set(r.id, map);
    }

    // Relax distance vectors up to 15 hops.
    for (let iter = 0; iter < 15; iter++) {
        let changed = false;
        for (const r of routers) {
            const rTable = tables.get(r.id);
            for (const iface of r.interfaces.values()) {
                if (!iface.ip || !sim.isLinkUp(r, iface)) {
                    continue;
                }
                const peers = directRouterPeers(sim, r, iface);
                for (const {device: peer, iface: peerIf} of peers) {
                    if (!tables.has(peer.id) || !peerIf.ip) {
                        continue;
                    }
                    if (!sameSubnet(iface.ip, peerIf.ip, iface.prefix)) {
                        continue;
                    }
                    const pTable = tables.get(peer.id);
                    for (const [key, rt] of rTable.entries()) {
                        const nextMetric = rt.metric + 1;
                        if (nextMetric >= 16) {
                            continue;
                        }
                        const existing = pTable.get(key);
                        if (!existing || nextMetric < existing.metric) {
                            pTable.set(key, {
                                type: 'R',
                                network: rt.network,
                                prefix: rt.prefix,
                                mask: rt.mask,
                                nextHop: iface.ip,
                                iface: peerIf.name,
                                ad: AD_RIP,
                                metric: nextMetric,
                            });
                            changed = true;
                        }
                    }
                }
            }
        }
        if (!changed) {
            break;
        }
    }

    // Install learned RIP routes (metric > 0) into each router's dynamicRoutes.
    for (const r of routers) {
        for (const rt of tables.get(r.id).values()) {
            if (rt.type === 'R') {
                r.dynamicRoutes.push(rt);
            }
        }
    }
}

/**
 * Converge eBGP (Autonomous Systems, AS-Path loop prevention, AD 20) across BGP routers.
 *
 * @param {object} sim
 */
export function convergeBgp(sim) {
    for (const d of sim.devices.values()) {
        d.dynamicRoutes = d.dynamicRoutes.filter((r) => r.type !== 'B');
        d.bgpPeers = [];
    }
    const routers = Array.from(sim.devices.values()).filter(
        (d) => d.poweredOn && d.ipRouting && d.bgp && d.bgp.asNumber
    );
    if (routers.length === 0) {
        return;
    }

    // Seed each router's BGP RIB with its originated `networks`.
    const ribs = new Map(); // Map of routerId -> Map<"net/prefix", entry>.
    for (const r of routers) {
        const rib = new Map();
        for (const net of (r.bgp.networks || [])) {
            const info = subnetInfo(net.network, net.mask ?? net.prefix ?? 24);
            if (!info) {
                continue;
            }
            rib.set(`${info.network}/${info.prefix}`, {
                network: info.network,
                prefix: info.prefix,
                mask: info.mask,
                nextHop: null,
                asPath: [r.bgp.asNumber],
                local: true,
            });
        }
        ribs.set(r.id, rib);
    }

    // Build established eBGP sessions between mutually configured neighbors.
    const sessions = [];
    for (const r of routers) {
        for (const n of (r.bgp.neighbors || [])) {
            const peer = routers.find(
                (other) => other.id !== r.id
                    && other.bgp.asNumber === Number(n.remoteAs)
                    && other.findInterfaceByIp(n.ip, (d, i) => sim.isLinkUp(d, i))
            );
            if (!peer) {
                continue;
            }
            const rtToPeer = r.lookupRoute(n.ip, (d, i) => sim.isLinkUp(d, i));
            if (!rtToPeer) {
                continue;
            }
            const localIf = r.getInterface(rtToPeer.outIface);
            if (!localIf?.ip) {
                continue;
            }
            const peerRecip = (peer.bgp.neighbors || []).some(
                (pn) => pn.ip === localIf.ip && Number(pn.remoteAs) === r.bgp.asNumber
            );
            if (!peerRecip) {
                continue;
            }
            r.bgpPeers.push({neighborIp: n.ip, remoteAs: Number(n.remoteAs), state: 'Established', deviceId: peer.id});
            sessions.push({from: r, to: peer, fromIp: localIf.ip, toIp: n.ip});
        }
    }

    // Propagate BGP routes with AS-Path loop detection.
    for (let iter = 0; iter < routers.length + 2; iter++) {
        let changed = false;
        for (const s of sessions) {
            const fromRib = ribs.get(s.from.id);
            const toRib = ribs.get(s.to.id);
            for (const [key, entry] of fromRib.entries()) {
                // Loop prevention: drop if receiver's own AS is already in AS-Path.
                if (entry.asPath.includes(s.to.bgp.asNumber)) {
                    continue;
                }
                const newPath = [s.to.bgp.asNumber, ...entry.asPath];
                const existing = toRib.get(key);
                if (!existing || (!existing.local && newPath.length < existing.asPath.length)) {
                    toRib.set(key, {
                        network: entry.network,
                        prefix: entry.prefix,
                        mask: entry.mask,
                        nextHop: s.fromIp,
                        asPath: newPath,
                        local: false,
                    });
                    changed = true;
                }
            }
        }
        if (!changed) {
            break;
        }
    }

    // Install learned eBGP routes into dynamicRoutes.
    for (const r of routers) {
        for (const entry of ribs.get(r.id).values()) {
            if (!entry.local && entry.nextHop) {
                r.dynamicRoutes.push({
                    type: 'B',
                    network: entry.network,
                    prefix: entry.prefix,
                    mask: entry.mask,
                    nextHop: entry.nextHop,
                    iface: null,
                    ad: AD_EBGP,
                    metric: entry.asPath.length,
                    asPath: entry.asPath,
                });
            }
        }
    }
}
