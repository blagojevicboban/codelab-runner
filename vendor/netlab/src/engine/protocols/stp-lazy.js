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
 * Spanning Tree Protocol (IEEE 802.1D / RSTP) convergence engine.
 *
 * Computes Root Bridge, Root Path Cost, and Root/Designated/Blocking port roles
 * across all switches in the topology to prevent L2 loops.
 *
 * @module     filter_netlab/engine/protocols/stp-lazy
 * @copyright  2026 Boban Blagojevic
 * @license    http://www.gnu.org/copyleft/gpl.html GNU GPL v3 or later
 */

/* eslint-disable complexity, max-depth */
/**
 * Compute IEEE 802.1D port path cost from link speed in Mbps.
 *
 * @param {number} speedMbps
 * @returns {number}
 */
export function stpPortCost(speedMbps) {
    if (speedMbps >= 10000) {
        return 2;
    }
    if (speedMbps >= 1000) {
        return 4;
    }
    if (speedMbps >= 100) {
        return 19;
    }
    return 100;
}

/**
 * Compare two Bridge IDs ({priority, mac}). Returns < 0 if a is better (lower) than b.
 *
 * @param {{priority: number, mac: string}} a
 * @param {{priority: number, mac: string}} b
 * @returns {number}
 */
function compareBridgeId(a, b) {
    if (a.priority !== b.priority) {
        return a.priority - b.priority;
    }
    return a.mac.localeCompare(b.mac);
}

/**
 * Converge STP across all switches in the simulator.
 *
 * @param {object} sim NetworkSimulator instance
 * @returns {object} Summary map of switchId -> {rootBridgeId, isRoot, rootCost, rootPort, ports}
 */
export function convergeStp(sim) {
    const switches = Array.from(sim.devices.values()).filter(
        (d) => d.isSwitch() && d.poweredOn && d.stpEnabled !== false
    );

    // Initialize every switch claiming itself as Root Bridge.
    const state = new Map();
    for (const sw of switches) {
        const firstIface = sw.interfaces.values().next().value;
        const bridgeMac = sw.bridgeMac || (firstIface ? firstIface.mac : '02:00:00:00:00:00');
        const bridgeId = {
            priority: sw.stpPriority ?? 32768,
            mac: bridgeMac,
            deviceId: sw.id,
        };
        state.set(sw.id, {
            bridgeId,
            rootId: bridgeId,
            rootCost: 0,
            rootPort: null,
            rootSenderBridgeId: bridgeId,
        });
    }

    // Collect active inter-switch links, grouping EtherChannel (channelGroup) bundles.
    const switchLinks = [];
    const seenBundles = new Set();
    for (const link of sim.links.values()) {
        const devA = sim.getDevice(link.a.deviceId);
        const devB = sim.getDevice(link.b.deviceId);
        if (!devA || !devB || !state.has(devA.id) || !state.has(devB.id)) {
            continue;
        }
        const ifA = devA.getInterface(link.a.iface);
        const ifB = devB.getInterface(link.b.iface);
        if (!ifA || !ifB || !sim.isLinkUp(devA, ifA)) {
            continue;
        }
        // If both ends share an EtherChannel group, treat the bundle as one logical STP link.
        let bundleKey = null;
        if (ifA.channelGroup && ifB.channelGroup) {
            const pair = [devA.id, devB.id].sort().join('--');
            bundleKey = `${pair}:po${ifA.channelGroup}-${ifB.channelGroup}`;
            if (seenBundles.has(bundleKey)) {
                continue;
            }
            seenBundles.add(bundleKey);
        }
        switchLinks.push({link, devA, ifA, devB, ifB, bundleKey});
    }

    // Relax BPDU vectors until convergence (Bellman-Ford style).
    const maxIter = switches.length + 2;
    for (let iter = 0; iter < maxIter; iter++) {
        let changed = false;
        for (const {devA, ifA, devB, ifB} of switchLinks) {
            const pairs = [
                [devA, ifA, devB, ifB],
                [devB, ifB, devA, ifA],
            ];
            for (const [src, , dst, dstIf] of pairs) {
                const sState = state.get(src.id);
                const dState = state.get(dst.id);
                const candCost = sState.rootCost + stpPortCost(dstIf.speed);
                const rootCmp = compareBridgeId(sState.rootId, dState.rootId);

                let better = false;
                if (rootCmp < 0) {
                    better = true;
                } else if (rootCmp === 0) {
                    if (candCost < dState.rootCost) {
                        better = true;
                    } else if (candCost === dState.rootCost) {
                        const senderCmp = compareBridgeId(sState.bridgeId, dState.rootSenderBridgeId);
                        if (senderCmp < 0) {
                            better = true;
                        } else if (senderCmp === 0 && dState.rootPort && dstIf.name < dState.rootPort) {
                            better = true;
                        }
                    }
                }

                if (better) {
                    dState.rootId = sState.rootId;
                    dState.rootCost = candCost;
                    dState.rootPort = dstIf.name;
                    dState.rootSenderBridgeId = sState.bridgeId;
                    changed = true;
                }
            }
        }
        if (!changed) {
            break;
        }
    }

    // Reset all switch ports to Designated + Forwarding by default (covers host-facing ports).
    for (const sw of switches) {
        for (const iface of sw.interfaces.values()) {
            iface.stpRole = 'designated';
            iface.stpState = 'forwarding';
        }
        const st = state.get(sw.id);
        if (st.rootPort) {
            const rp = sw.getInterface(st.rootPort);
            if (rp) {
                rp.stpRole = 'root';
                rp.stpState = 'forwarding';
            }
        }
    }

    // On each inter-switch segment, elect one Designated Port; non-root other side becomes Blocking.
    for (const {devA, ifA, devB, ifB} of switchLinks) {
        const stA = state.get(devA.id);
        const stB = state.get(devB.id);

        // Compare advertised BPDU from A vs B on this segment: lower rootCost, then lower bridgeId, then port name.
        let aWins = false;
        if (stA.rootCost !== stB.rootCost) {
            aWins = stA.rootCost < stB.rootCost;
        } else {
            const cmp = compareBridgeId(stA.bridgeId, stB.bridgeId);
            if (cmp !== 0) {
                aWins = cmp < 0;
            } else {
                aWins = ifA.name < ifB.name;
            }
        }

        if (aWins) {
            if (ifA.stpRole !== 'root') {
                ifA.stpRole = 'designated';
                ifA.stpState = 'forwarding';
            }
            if (ifB.stpRole !== 'root') {
                ifB.stpRole = 'blocking';
                ifB.stpState = 'blocking';
            }
        } else {
            if (ifB.stpRole !== 'root') {
                ifB.stpRole = 'designated';
                ifB.stpState = 'forwarding';
            }
            if (ifA.stpRole !== 'root') {
                ifA.stpRole = 'blocking';
                ifA.stpState = 'blocking';
            }
        }
    }

    // Persist summary on each switch for CLI (`show spanning-tree`) & grading.
    const summary = {};
    for (const sw of switches) {
        const st = state.get(sw.id);
        const isRoot = st.rootId.deviceId === sw.id;
        sw.stpStatus = {
            bridgeId: st.bridgeId,
            rootBridgeId: st.rootId,
            isRoot,
            rootCost: st.rootCost,
            rootPort: st.rootPort,
        };
        summary[sw.id] = {
            ...sw.stpStatus,
            ports: Array.from(sw.interfaces.values())
                .filter((i) => i.linkId && sim.isLinkUp(sw, i))
                .map((i) => ({name: i.name, role: i.stpRole, state: i.stpState, cost: stpPortCost(i.speed)})),
        };
    }
    return summary;
}
