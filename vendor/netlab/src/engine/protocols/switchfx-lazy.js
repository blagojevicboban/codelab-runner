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
 * Switch features: VTP, SPAN (port mirroring), storm control and UDLD.
 *
 * @module     filter_netlab/engine/protocols/switchfx-lazy
 * @copyright  2026 Boban Blagojevic
 * @license    http://www.gnu.org/copyleft/gpl.html GNU GPL v3 or later
 */

import {BROADCAST_MAC} from '../ip-lazy.js';

const SWITCH_TYPES = ['switch', 'l3switch'];

/**
 * VTP state of a switch (created with the defaults of a new switch: server, no domain, version 1).
 *
 * @param {object} dev
 * @returns {{mode: string, domain: string|null, password: string|null, version: number, pruning: boolean, revision: number}}
 */
export function vtpOf(dev) {
    dev.vtp = dev.vtp || {mode: 'server', domain: null, password: null, version: 1, pruning: false, revision: 0};
    return dev.vtp;
}

/** VTP state of a switch that has none configured (read only). */
const VTP_DEFAULT = Object.freeze({mode: 'server', domain: null, password: null, version: 1, pruning: false, revision: 0});

/**
 * VTP state for reading: the configured one or the defaults of a new switch.
 *
 * @param {object} dev
 * @returns {object}
 */
function vtpPeek(dev) {
    return dev.vtp || VTP_DEFAULT;
}

/**
 * The switch at the other end of a working trunk port, or null.
 *
 * @param {object} sim
 * @param {object} dev
 * @param {object} iface
 * @returns {object|null}
 */
function trunkNeighbor(sim, dev, iface) {
    if (iface.mode !== 'trunk' || !iface.linkId || !sim.isLinkUp(dev, iface)) {
        return null;
    }
    const link = sim.links.get(iface.linkId);
    const end = link.a.deviceId === dev.id && link.a.iface === iface.name ? link.b : link.a;
    const peer = sim.getDevice(end.deviceId);
    const peerIface = peer?.getInterface(end.iface);
    return peer && SWITCH_TYPES.includes(peer.type) && peerIface?.mode === 'trunk' ? peer : null;
}

/**
 * Switches that hear the advertisements of a VTP server: the trunks are followed through switches of the same
 * domain, transparent switches relay but do not take over the VLAN database.
 *
 * @param {object} sim
 * @param {object} source
 * @returns {object[]} switches that can take over the database
 */
function vtpReach(sim, source) {
    const domain = vtpPeek(source).domain;
    const seen = new Set([source.id]);
    const queue = [source];
    const receivers = [];
    while (queue.length) {
        const dev = queue.shift();
        for (const iface of dev.interfaces.values()) {
            const peer = trunkNeighbor(sim, dev, iface);
            if (!peer || seen.has(peer.id)) {
                continue;
            }
            const v = vtpPeek(peer);
            const sameDomain = v.domain === domain || v.domain === null;
            const sameKey = (v.password || null) === (vtpPeek(source).password || null);
            if (v.mode === 'off' || (v.mode !== 'transparent' && (!sameDomain || !sameKey))) {
                continue;
            }
            seen.add(peer.id);
            queue.push(peer);
            if (v.mode !== 'transparent') {
                receivers.push(peer);
            }
        }
    }
    return receivers;
}

/**
 * VTP: the server with the highest configuration revision gives its VLAN database to the clients and servers of the
 * same domain it can reach over trunks. A switch without a domain takes the domain of the first advertisement.
 *
 * @param {object} sim
 */
export function convergeVtp(sim) {
    const switches = Array.from(sim.devices.values()).filter((d) => d.poweredOn && SWITCH_TYPES.includes(d.type));
    if (switches.length < 2) {
        return;
    }
    for (let round = 0; round < switches.length + 1; round++) {
        let changed = false;
        const sources = switches.filter((d) => ['server', 'client'].includes(vtpPeek(d).mode) && vtpPeek(d).domain)
            .sort((a, b) => vtpPeek(b).revision - vtpPeek(a).revision);
        for (const source of sources) {
            const sv = vtpPeek(source);
            for (const peer of vtpReach(sim, source)) {
                const adopt = vtpPeek(peer).domain === null;
                if (sv.revision > vtpPeek(peer).revision || (adopt && sv.revision >= vtpPeek(peer).revision)) {
                    const pv = vtpOf(peer);
                    pv.domain = sv.domain;
                    pv.revision = sv.revision;
                    peer.vlans = new Map(Array.from(source.vlans.values()).map((v) => [v.id, {...v}]));
                    changed = true;
                }
            }
        }
        if (!changed) {
            break;
        }
    }
}

/**
 * Error text when VTP does not allow VLAN changes on this switch, otherwise null.
 *
 * @param {object} dev
 * @returns {string|null}
 */
export function vtpBlock(dev) {
    return vtpOf(dev).mode === 'client' ? 'VTP VLAN configuration not allowed when device is in CLIENT mode.' : null;
}

/**
 * A VLAN was added, removed or renamed: a VTP server raises its configuration revision.
 *
 * @param {object} dev
 */
export function vtpTouch(dev) {
    const v = vtpOf(dev);
    if (v.mode === 'server') {
        v.revision += 1;
    }
}

/**
 * SPAN: copy a frame to the destination port of every monitor session that has this port as a source.
 *
 * @param {object} sim
 * @param {object} sw
 * @param {object} iface Port the frame enters (`rx`) or leaves (`tx`)
 * @param {object} frame
 * @param {string} direction `rx` or `tx`
 * @param {Function} clone
 */
export function spanCopy(sim, sw, iface, frame, direction, clone) {
    for (const session of Object.values(sw.spanSessions || {})) {
        const source = (session.sources || []).find((s) => s.iface === iface.name);
        if (!source || !session.destination || (source.dir !== 'both' && source.dir !== direction)) {
            continue;
        }
        const dest = sw.getInterface(session.destination);
        if (dest && dest.adminUp && sim.isLinkUp(sw, dest)) {
            const copy = clone(frame, true);
            copy.l2.vlanId = null;
            sim.transmit(sw, dest, copy);
        }
    }
}

/**
 * Class of a frame for storm control.
 *
 * @param {object} sw
 * @param {object} frame
 * @param {number} vlan
 * @param {number} now
 * @returns {string|null} `broadcast`, `multicast`, `unicast` (unknown destination) or null for known unicast
 */
function stormClass(sw, frame, vlan, now) {
    const dst = frame.l2.dstMac;
    if (dst === BROADCAST_MAC) {
        return 'broadcast';
    }
    if (parseInt(dst.slice(0, 2), 16) % 2 === 1) {
        return 'multicast';
    }
    return sw.lookupMac(dst, vlan, now) ? null : 'unicast';
}

/**
 * Storm control: more frames of a class per second than the level allows are dropped (the level is a percentage of the
 * line rate with 84-byte frames); with `storm-control action shutdown` the port is also error-disabled.
 *
 * @param {object} sim
 * @param {object} sw
 * @param {object} iface Ingress port
 * @param {object} frame
 * @param {number} vlan
 * @returns {string|null} reason when the frame is dropped
 */
export function stormGuard(sim, sw, iface, frame, vlan) {
    const conf = iface.stormControl;
    if (!conf) {
        return null;
    }
    const kind = stormClass(sw, frame, vlan, sim.now);
    const level = kind ? conf[kind] : undefined;
    if (level === undefined || level === null) {
        return null;
    }
    const windowStart = Math.floor(sim.now / 1000);
    const state = iface.stormState = iface.stormState && iface.stormState.window === windowStart
        ? iface.stormState : {window: windowStart, broadcast: 0, multicast: 0, unicast: 0};
    state[kind] += 1;
    const limit = Math.floor((level / 100) * ((iface.speed || 100) * 1e6) / (8 * 84));
    if (state[kind] <= limit) {
        return null;
    }
    iface.stormCounts = iface.stormCounts || {broadcast: 0, multicast: 0, unicast: 0};
    iface.stormCounts[kind] += 1;
    if (conf.action === 'shutdown') {
        iface.stormErrDisabled = true;
    }
    return `Storm control: ${kind} traffic above ${level.toFixed(2)}% on ${iface.name}`;
}

/**
 * UDLD: a link marked unidirectional (`link.unidirectional`) is detected when UDLD runs on both ends; in aggressive mode
 * the ports are error-disabled, in normal mode they are only reported as undetermined.
 *
 * @param {object} sim
 */
export function convergeUdld(sim) {
    for (const dev of sim.devices.values()) {
        for (const iface of dev.interfaces.values()) {
            iface.udldState = null;
            iface.udldErrDisabled = false;
        }
    }
    for (const link of sim.links.values()) {
        if (!link.unidirectional) {
            continue;
        }
        const ends = [link.a, link.b].map((e) => {
            const dev = sim.getDevice(e.deviceId);
            return {dev, iface: dev?.getInterface(e.iface)};
        });
        const modes = ends.map(({dev, iface}) => (dev && iface ? udldMode(dev, iface) : null));
        if (!modes[0] || !modes[1]) {
            continue;
        }
        const aggressive = modes.includes('aggressive');
        for (const {iface} of ends) {
            iface.udldState = 'undetermined';
            iface.udldErrDisabled = aggressive;
        }
    }
}

/**
 * UDLD mode of a port: `normal`, `aggressive` or null when UDLD is off.
 *
 * @param {object} dev
 * @param {object} iface
 * @returns {string|null}
 */
export function udldMode(dev, iface) {
    if (iface.udldPort === 'disable') {
        return null;
    }
    if (iface.udldPort) {
        return iface.udldPort;
    }
    return dev.udld && iface.media === 'fiber' ? dev.udld : null;
}
