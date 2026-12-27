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
 * Line protocol of serial links: HDLC and PPP with PAP or CHAP authentication.
 *
 * @module     filter_netlab/engine/ppp-lazy
 * @copyright  2026 Boban Blagojevic
 * @license    http://www.gnu.org/copyleft/gpl.html GNU GPL v3 or later
 */

import {logMessage} from './diagnostics-lazy.js';

/**
 * Encapsulation of an interface (`hdlc` is the default of serial interfaces).
 *
 * @param {object} iface
 * @returns {string}
 */
export function encapsulationOf(iface) {
    return iface.encapsulation || 'hdlc';
}

/**
 * Check whether `auth` (the side that asks) accepts the peer, by CHAP or PAP.
 *
 * @param {object} authDev Device that has `ppp authentication` on the interface
 * @param {object} authIface
 * @param {object} peerDev Device that must prove who it is
 * @param {object} peerIface
 * @returns {{ok: boolean, method: string, reason: string}}
 */
function authenticate(authDev, authIface, peerDev, peerIface) {
    const methods = authIface.pppAuth || [];
    const reasons = [];
    for (const method of methods) {
        if (method === 'chap') {
            // CHAP: the peer answers with its host name; both sides must hold the same secret.
            const mine = authDev.users[peerDev.hostname];
            const theirs = peerDev.users[authDev.hostname];
            if (mine !== undefined && mine === theirs) {
                return {ok: true, method: 'CHAP', reason: ''};
            }
            reasons.push(mine === undefined || theirs === undefined
                ? `no username/secret pair for ${mine === undefined ? peerDev.hostname : authDev.hostname}`
                : 'passwords differ');
        } else {
            // PAP: the peer sends the name and password set by `ppp pap sent-username`.
            const sent = peerIface.pppPapSent;
            if (sent && authDev.users[sent.user] !== undefined && authDev.users[sent.user] === sent.password) {
                return {ok: true, method: 'PAP', reason: ''};
            }
            reasons.push(sent ? 'username or password not accepted' : 'peer sends no PAP name (ppp pap sent-username)');
        }
    }
    return {ok: false, method: methods.map((m) => m.toUpperCase()).join('/'), reason: reasons.join('; ')};
}

/**
 * State of the line protocol of a serial interface whose physical link is up.
 *
 * @param {object} dev
 * @param {object} iface
 * @param {object} peerDev
 * @param {object} peerIface
 * @returns {{ok: boolean, encapsulation: string, lcp: boolean, auth: string, failed: string}}
 */
export function serialProtocol(dev, iface, peerDev, peerIface) {
    const encapsulation = encapsulationOf(iface);
    const result = {ok: true, encapsulation, lcp: true, auth: '', failed: ''};
    if (encapsulation !== encapsulationOf(peerIface)) {
        // HDLC against PPP: the keepalives and the frames of the other side are not understood.
        return {...result, ok: false, lcp: false, failed: 'encapsulation mismatch'};
    }
    if (encapsulation !== 'ppp') {
        return result;
    }
    const methods = [];
    for (const [d, i, pd, pi] of [[dev, iface, peerDev, peerIface], [peerDev, peerIface, dev, iface]]) {
        if (!i.pppAuth?.length) {
            continue;
        }
        const verdict = authenticate(d, i, pd, pi);
        if (!verdict.ok) {
            return {...result, ok: false, auth: verdict.method, failed: `${d.hostname} rejects ${pd.hostname}: ${verdict.reason}`};
        }
        methods.push(verdict.method);
    }
    result.auth = methods[0] || '';
    return result;
}

/**
 * The device and interface at the other end of a serial link, when the physical link is up.
 *
 * @param {object} sim
 * @param {object} dev
 * @param {object} iface
 * @returns {{dev: object, iface: object}|null}
 */
export function peerOf(sim, dev, iface) {
    if (!iface.linkId || !sim.isLinkUp(dev, iface, true)) {
        return null;
    }
    const link = sim.links.get(iface.linkId);
    const end = link.a.deviceId === dev.id && link.a.iface === iface.name ? link.b : link.a;
    const peerDev = sim.getDevice(end.deviceId);
    const peerIface = peerDev?.getInterface(end.iface);
    return peerIface ? {dev: peerDev, iface: peerIface} : null;
}

/**
 * Debug lines of `debug ppp authentication` for the link of an interface.
 *
 * @param {object} sim
 * @param {object} dev
 * @param {object} iface
 * @returns {string[]}
 */
export function pppDebugLines(sim, dev, iface) {
    const peer = iface.media === 'serial' && encapsulationOf(iface) === 'ppp' ? peerOf(sim, dev, iface) : null;
    if (!peer) {
        return [];
    }
    const name = iface.name.replace('Serial', 'Se');
    const state = serialProtocol(dev, iface, peer.dev, peer.iface);
    const lines = [];
    for (const method of iface.pppAuth || []) {
        const what = method === 'chap' ? 'CHALLENGE' : 'REQUEST';
        lines.push(`${name} ${method.toUpperCase()}: O ${what} id 1 len 28 from "${dev.hostname}"`);
    }
    for (const method of peer.iface.pppAuth || []) {
        const what = method === 'chap' ? 'RESPONSE' : 'REQUEST';
        lines.push(`${name} ${method.toUpperCase()}: I ${what} id 1 len 28 from "${peer.dev.hostname}"`);
    }
    lines.push(state.ok ? `${name} PPP: Phase is UP` : `${name} PPP: Phase is TERMINATING (${state.failed})`);
    return lines;
}

/**
 * After a convergence: log the PPP authentication steps of a serial link when its state changes and
 * `debug ppp authentication` is on.
 *
 * @param {object} sim
 */
export function convergePpp(sim) {
    for (const dev of sim.devices.values()) {
        for (const iface of dev.interfaces.values()) {
            if (iface.media !== 'serial') {
                continue;
            }
            const lines = pppDebugLines(sim, dev, iface);
            const signature = lines.join('|');
            const changed = iface.lastPppSignature !== undefined && iface.lastPppSignature !== signature;
            iface.lastPppSignature = signature;
            if (changed && dev.debugFlags?.has('ppp-auth')) {
                lines.forEach((text) => logMessage(dev, sim.now, text, true));
            }
        }
    }
}
