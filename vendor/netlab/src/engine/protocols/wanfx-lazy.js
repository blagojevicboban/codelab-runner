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
 * IPsec site-to-site VPN (ISAKMP policy, pre-shared keys, transform sets, crypto maps), QoS class counters and PoE.
 *
 * @module     filter_netlab/engine/protocols/wanfx-lazy
 * @copyright  2026 Boban Blagojevic
 * @license    http://www.gnu.org/copyleft/gpl.html GNU GPL v3 or later
 */

import {evaluateAcl} from './acl-lazy.js';

/** Defaults of an ISAKMP policy. */
export const ISAKMP_DEFAULTS = Object.freeze({encryption: 'des', hash: 'sha', authentication: 'rsa-sig', group: 1});

/**
 * The device that owns an IPv4 address, with the interface.
 *
 * @param {object} sim
 * @param {string} ip
 * @returns {{dev: object, iface: object}|null}
 */
function ownerOf(sim, ip) {
    for (const dev of sim.devices.values()) {
        for (const iface of dev.interfaces.values()) {
            if (iface.ip === ip && dev.poweredOn) {
                return {dev, iface};
            }
        }
    }
    return null;
}

/**
 * Whether two ISAKMP policy lists have a policy in common.
 *
 * @param {object} a
 * @param {object} b
 * @returns {boolean}
 */
function policiesMatch(a, b) {
    const norm = (p) => ({...ISAKMP_DEFAULTS, ...p});
    return Object.values(a.isakmpPolicies || {}).some((pa) => Object.values(b.isakmpPolicies || {}).some((pb) => {
        const x = norm(pa);
        const y = norm(pb);
        return ['encryption', 'hash', 'authentication', 'group'].every((k) => x[k] === y[k]);
    }));
}

/**
 * Whether the two devices share a transform set of the given names.
 *
 * @param {object} a
 * @param {object} b
 * @param {string[]} namesA
 * @param {string[]} namesB
 * @returns {boolean}
 */
function transformsMatch(a, b, namesA, namesB) {
    return namesA.some((na) => namesB.some((nb) => {
        const x = a.transformSets?.[na];
        const y = b.transformSets?.[nb];
        return x && y && x.join(' ') === y.join(' ');
    }));
}

/**
 * State of the IPsec tunnel of a crypto map entry: the reason it cannot work, or null when it can.
 *
 * @param {object} sim
 * @param {object} dev Local router
 * @param {object} iface Interface with the crypto map
 * @param {object} entry Crypto map entry
 * @returns {{reason: string|null, peer: object|null, peerEntry: object|null}}
 */
export function cryptoCheck(sim, dev, iface, entry) {
    const fail = (reason) => ({reason, peer: null, peerEntry: null});
    if (!entry.peer) {
        return fail('no peer set in the crypto map');
    }
    if (!entry.transformSets?.length) {
        return fail('no transform set in the crypto map');
    }
    const owner = ownerOf(sim, entry.peer);
    const link = (d, ip) => d.lookupRoute(ip, (x, i) => sim.isLinkUp(x, i));
    if (!owner || !link(dev, entry.peer) || !link(owner.dev, iface.ip)) {
        return fail(`peer ${entry.peer} is not reachable`);
    }
    if (!policiesMatch(dev, owner.dev)) {
        return fail('ISAKMP policies do not match (phase 1)');
    }
    const key = dev.isakmpKeys?.[entry.peer];
    const peerKey = owner.dev.isakmpKeys?.[iface.ip];
    const auth = (p) => p.authentication || ISAKMP_DEFAULTS.authentication;
    const needsKey = Object.values(dev.isakmpPolicies || {}).some((p) => auth(p) === 'pre-share');
    if (!needsKey || key === undefined || key !== peerKey) {
        return fail('pre-shared keys do not match (phase 1)');
    }
    const peerIface = Array.from(owner.dev.interfaces.values()).find((i) => i.cryptoMap && owner.dev.cryptoMaps?.[i.cryptoMap]
        ?.some((e) => e.peer === iface.ip));
    const peerEntry = peerIface ? owner.dev.cryptoMaps[peerIface.cryptoMap].find((e) => e.peer === iface.ip) : null;
    if (!peerEntry) {
        return fail(`peer ${entry.peer} has no crypto map for ${iface.ip}`);
    }
    if (!transformsMatch(dev, owner.dev, entry.transformSets, peerEntry.transformSets || [])) {
        return fail('transform sets do not match (phase 2)');
    }
    return {reason: null, peer: owner.dev, peerEntry};
}

/**
 * Apply the crypto map of an outgoing interface to a packet: traffic that matches the ACL of an entry goes through the
 * tunnel when it can be built, otherwise it is dropped.
 *
 * @param {object} sim
 * @param {object} dev
 * @param {object} outIface
 * @param {object} frame
 * @returns {string|null} reason when the packet is dropped
 */
export function cryptoOutbound(sim, dev, outIface, frame) {
    const entries = outIface.cryptoMap ? dev.cryptoMaps?.[outIface.cryptoMap] : null;
    if (!entries?.length) {
        return null;
    }
    for (const entry of [...entries].sort((a, b) => a.seq - b.seq)) {
        const acl = entry.matchAcl ? dev.acls?.get(String(entry.matchAcl)) : null;
        if (!acl || evaluateAcl(dev, entry.matchAcl, frame).action !== 'permit') {
            continue;
        }
        const state = cryptoCheck(sim, dev, outIface, entry);
        entry.sa = entry.sa || {encaps: 0, decaps: 0, established: false};
        if (state.reason) {
            entry.sa.established = false;
            return `IPsec: tunnel to ${entry.peer} is down, ${state.reason}`;
        }
        entry.sa.established = true;
        entry.sa.encaps += 1;
        state.peerEntry.sa = state.peerEntry.sa || {encaps: 0, decaps: 0, established: false};
        state.peerEntry.sa.established = true;
        state.peerEntry.sa.decaps += 1;
        return null;
    }
    return null;
}

/**
 * Count a packet in the classes of the policy map of an interface (classes with `match access-group`).
 *
 * @param {object} dev
 * @param {object} iface
 * @param {string} direction `input` or `output`
 * @param {object} frame
 */
export function qosCount(dev, iface, direction, frame) {
    const name = iface.servicePolicy?.[direction];
    const policy = name ? dev.policyMaps?.[name] : null;
    if (!policy) {
        return;
    }
    const size = frame.payload?.type?.startsWith?.('echo') ? 100 : 64;
    let matched = false;
    for (const cls of policy.classes) {
        const cmap = dev.classMaps?.[cls.name];
        const hit = Boolean(cmap?.matches.some((m) => m.kind === 'access-group' && dev.acls?.has(String(m.value))
            && evaluateAcl(dev, m.value, frame).action === 'permit'));
        if (hit && !matched) {
            matched = true;
            cls.packets = (cls.packets || 0) + 1;
            cls.bytes = (cls.bytes || 0) + size;
        }
    }
    if (!matched) {
        policy.defaultPackets = (policy.defaultPackets || 0) + 1;
        policy.defaultBytes = (policy.defaultBytes || 0) + size;
    }
}

/**
 * Whether a PoE-powered device (`poeRequired`) has no power because the switch port has `power inline never`.
 *
 * @param {object} dev One end
 * @param {object} iface
 * @param {object} peerDev Other end
 * @param {object} peerIface
 * @returns {boolean}
 */
export function poeStarved(dev, iface, peerDev, peerIface) {
    return (dev.poeRequired && peerIface.poe === 'never') || (peerDev.poeRequired && iface.poe === 'never');
}
