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
 * OSPFv2 dynamic routing convergence engine (neighbor discovery + Dijkstra SPF).
 *
 * @module     filter_netlab/engine/protocols/ospf-lazy
 * @copyright  2026 Boban Blagojevic
 * @license    http://www.gnu.org/copyleft/gpl.html GNU GPL v3 or later
 */

/* eslint-disable no-bitwise, complexity, capitalized-comments */
import {parseIPv4, subnetInfo} from '../ip-lazy.js';
import {ADMIN_DISTANCE} from '../device-lazy.js';

/**
 * Check whether an IPv4 address matches an OSPF network + wildcard statement.
 *
 * @param {string} ip
 * @param {string} network
 * @param {string} wildcard
 * @returns {boolean}
 */
export function matchesWildcard(ip, network, wildcard) {
    const ipInt = parseIPv4(ip);
    const netInt = parseIPv4(network);
    const wcInt = parseIPv4(wildcard);
    if (ipInt === null || netInt === null || wcInt === null) {
        return false;
    }
    const maskInt = (~wcInt) >>> 0;
    return ((ipInt & maskInt) >>> 0) === ((netInt & maskInt) >>> 0);
}

/**
 * Compute OSPF cost for an interface.
 *
 * @param {object} iface
 * @param {number} [refBandwidthMbps=100]
 * @returns {number}
 */
export function ospfInterfaceCost(iface, refBandwidthMbps = 100) {
    if (typeof iface.ospfCost === 'number' && iface.ospfCost > 0) {
        return iface.ospfCost;
    }
    const speed = iface.bandwidth > 0 ? iface.bandwidth / 1000 : (iface.speed || 100);
    return Math.max(1, Math.floor(refBandwidthMbps / speed));
}

/**
 * OSPF hello and dead timers of an interface (the dead timer defaults to four hello intervals).
 *
 * @param {object} iface
 * @returns {string}
 */
function ospfTimers(iface) {
    const hello = iface.ospfHello || 10;
    return `${hello}/${iface.ospfDead || (iface.ospfHello ? hello * 4 : 40)}`;
}

/**
 * Determine the Router ID for an OSPF-enabled router.
 *
 * @param {object} dev
 * @returns {string}
 */
function getRouterId(dev) {
    if (dev.ospf?.routerId) {
        return dev.ospf.routerId;
    }
    let bestIp = null;
    let bestInt = -1;
    for (const iface of dev.interfaces.values()) {
        if (!iface.ip || !iface.adminUp) {
            continue;
        }
        const n = parseIPv4(iface.ip);
        if (n !== null && n > bestInt) {
            bestInt = n;
            bestIp = iface.ip;
        }
    }
    return bestIp || '0.0.0.1';
}

/**
 * Find the OSPF area configured for an interface, or null if not participating in OSPF.
 *
 * @param {object} dev
 * @param {object} iface
 * @returns {number|null}
 */
export function getInterfaceOspfArea(dev, iface) {
    if (!dev.ospf || !iface.ip || !iface.adminUp) {
        return null;
    }
    for (const net of (dev.ospf.networks || [])) {
        if (matchesWildcard(iface.ip, net.network, net.wildcard)) {
            return Number(net.area ?? 0);
        }
    }
    return null;
}

/**
 * Find all L3 router peers reachable across an L2 broadcast domain from (dev, iface).
 *
 * @param {object} sim
 * @param {object} startDev
 * @param {object} startIface
 * @returns {Array<{device: object, iface: object}>}
 */
function findL2Peers(sim, startDev, startIface) {
    const visited = new Set([`${startDev.id}:${startIface.name}`]);
    const queue = [{dev: startDev, iface: startIface}];
    const peers = [];

    while (queue.length > 0) {
        const {dev, iface} = queue.shift();
        if (!iface.linkId || !sim.isLinkUp(dev, iface)) {
            continue;
        }
        const link = sim.links.get(iface.linkId);
        const otherEnd = link.a.deviceId === dev.id && link.a.iface === iface.name ? link.b : link.a;
        const peerDev = sim.getDevice(otherEnd.deviceId);
        if (!peerDev || !peerDev.poweredOn) {
            continue;
        }
        const peerIface = peerDev.getInterface(otherEnd.iface);
        if (!peerIface || !peerIface.adminUp) {
            continue;
        }
        const key = `${peerDev.id}:${peerIface.name}`;
        if (visited.has(key)) {
            continue;
        }
        visited.add(key);

        if (peerDev.type === 'hub' || peerDev.type === 'switch') {
            if (peerIface.stpState === 'blocking') {
                continue;
            }
            const vlan = peerIface.accessVlan ?? 1;
            for (const swPort of peerDev.interfaces.values()) {
                if (swPort.name === peerIface.name || !sim.isLinkUp(peerDev, swPort)) {
                    continue;
                }
                if (swPort.stpState === 'blocking') {
                    continue;
                }
                if (swPort.mode === 'access' && swPort.accessVlan !== vlan) {
                    continue;
                }
                queue.push({dev: peerDev, iface: swPort});
            }
        } else if (peerDev.id !== startDev.id) {
            peers.push({device: peerDev, iface: peerIface});
        }
    }

    return peers;
}

/**
 * Converge OSPFv2 across all OSPF-enabled routers in the simulator.
 * Populates `dev.ospfNeighbors` and installs OSPF routes in `dev.dynamicRoutes`.
 *
 * @param {object} sim NetworkSimulator instance
 */
export function convergeOspf(sim) {
    const routers = Array.from(sim.devices.values()).filter(
        (d) => d.poweredOn && d.ipRouting && d.ospf && (d.ospf.networks?.length > 0)
    );

    // Clear previous OSPF dynamic routes and neighbors on all devices.
    for (const dev of sim.devices.values()) {
        dev.dynamicRoutes = dev.dynamicRoutes.filter((r) => r.type !== 'O');
        dev.ospfNeighbors = [];
    }

    if (routers.length === 0) {
        return;
    }

    // 1. Build router metadata & adjacency graph.
    const graph = new Map(); // routerId -> Array<{toId, cost, outIface, nextHopIp, area}>
    const advertisedNetworks = new Map(); // routerId -> Array<{network, prefix, mask, cost, area}>

    for (const r of routers) {
        r.ospf.effectiveRouterId = getRouterId(r);
        graph.set(r.id, []);
        advertisedNetworks.set(r.id, []);
    }

    for (const r of routers) {
        const refBw = r.ospf.referenceBandwidth ?? 100;
        const passiveSet = new Set((r.ospf.passiveInterfaces || []).map((n) => n.toLowerCase()));

        for (const iface of r.interfaces.values()) {
            const area = getInterfaceOspfArea(r, iface);
            if (area === null || !sim.isLinkUp(r, iface)) {
                continue;
            }
            const info = subnetInfo(iface.ip, iface.prefix);
            if (!info) {
                continue;
            }
            const cost = ospfInterfaceCost(iface, refBw);
            advertisedNetworks.get(r.id).push({
                network: info.network,
                prefix: info.prefix,
                mask: info.mask,
                cost,
                area,
            });

            if (passiveSet.has(iface.name.toLowerCase())) {
                continue;
            }

            // Discover OSPF neighbors on this link/segment.
            const peers = findL2Peers(sim, r, iface);
            for (const {device: peer, iface: peerIface} of peers) {
                if (!graph.has(peer.id)) {
                    continue;
                }
                const peerArea = getInterfaceOspfArea(peer, peerIface);
                if (peerArea === null || peerArea !== area) {
                    continue;
                }
                const peerPassive = new Set((peer.ospf.passiveInterfaces || []).map((n) => n.toLowerCase()));
                if (peerPassive.has(peerIface.name.toLowerCase())) {
                    continue;
                }
                const peerInfo = subnetInfo(peerIface.ip, peerIface.prefix);
                if (!peerInfo || peerInfo.network !== info.network || peerInfo.prefix !== info.prefix) {
                    continue;
                }

                if (ospfTimers(iface) !== ospfTimers(peerIface)) {
                    continue;
                }

                // Valid FULL OSPF adjacency!
                r.ospfNeighbors.push({
                    neighborId: peer.ospf.effectiveRouterId,
                    deviceId: peer.id,
                    state: 'FULL',
                    address: peerIface.ip,
                    iface: iface.name,
                    area,
                });
                graph.get(r.id).push({
                    toId: peer.id,
                    cost,
                    outIface: iface.name,
                    nextHopIp: peerIface.ip,
                    area,
                });
            }
        }
    }

    // 2. Run Dijkstra SPF from each router to compute shortest path to every advertised network.
    for (const src of routers) {
        const dist = new Map([[src.id, 0]]);
        const firstHop = new Map(); // nodeId -> {outIface, nextHopIp}
        const visited = new Set();

        let hasNext = true;
        while (hasNext) {
            let u = null;
            let bestD = Infinity;
            for (const [nodeId, d] of dist.entries()) {
                if (!visited.has(nodeId) && d < bestD) {
                    bestD = d;
                    u = nodeId;
                }
            }
            if (u === null) {
                hasNext = false;
                continue;
            }
            visited.add(u);

            for (const edge of (graph.get(u) || [])) {
                const nd = bestD + edge.cost;
                if (nd < (dist.get(edge.toId) ?? Infinity)) {
                    dist.set(edge.toId, nd);
                    firstHop.set(
                        edge.toId,
                        u === src.id
                            ? {outIface: edge.outIface, nextHopIp: edge.nextHopIp}
                            : firstHop.get(u)
                    );
                }
            }
        }

        // Collect best OSPF route per destination network/prefix.
        const bestNetRoute = new Map(); // "net/prefix" -> routeObj
        const ownConnected = new Set(
            src.getRoutingTable((d, i) => sim.isLinkUp(d, i))
                .filter((rt) => rt.type === 'C')
                .map((rt) => `${rt.network}/${rt.prefix}`)
        );

        for (const [nodeId, pathCost] of dist.entries()) {
            if (nodeId === src.id) {
                continue;
            }
            const hop = firstHop.get(nodeId);
            if (!hop) {
                continue;
            }
            for (const net of (advertisedNetworks.get(nodeId) || [])) {
                const key = `${net.network}/${net.prefix}`;
                if (ownConnected.has(key)) {
                    continue;
                }
                const totalMetric = pathCost + net.cost;
                const existing = bestNetRoute.get(key);
                if (!existing || totalMetric < existing.metric) {
                    bestNetRoute.set(key, {
                        type: 'O',
                        network: net.network,
                        prefix: net.prefix,
                        mask: net.mask,
                        nextHop: hop.nextHopIp,
                        iface: hop.outIface,
                        ad: ADMIN_DISTANCE.OSPF,
                        metric: totalMetric,
                    });
                }
            }
        }

        for (const route of bestNetRoute.values()) {
            src.dynamicRoutes.push(route);
        }
    }
}
