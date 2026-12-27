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
 * WAN commands: `encapsulation ppp|hdlc`, `ppp authentication`, `ppp pap sent-username`, `show ppp` and the state lines of
 * `show interfaces` for serial links.
 *
 * @module     filter_netlab/cli/ios_n10-lazy
 * @copyright  2026 Boban Blagojevic
 * @license    http://www.gnu.org/copyleft/gpl.html GNU GPL v3 or later
 */

import {encapsulationOf, peerOf, serialProtocol} from '../engine/ppp-lazy.js';

const is = (token, keyword) => Boolean(token) && keyword.startsWith(token.toLowerCase());
const INCOMPLETE = '% Incomplete command.';
const shortName = (name) => name.replace('Serial', 'Se');

/* eslint-disable complexity */
/**
 * Interface commands handled here.
 *
 * @param {object} session IosSession
 * @param {object} iface
 * @param {string[]} args tokens without `no`
 * @param {boolean} negated
 * @returns {string|null} null when the command is not handled here
 */
export function n10Interface(session, iface, args, negated) {
    const word = (args[0] || '').toLowerCase();
    const done = () => {
        session.sim.converge();
        return '';
    };
    const serial = iface.media === 'serial';
    if (word === 'encapsulation' && (is(args[1], 'ppp') || is(args[1], 'hdlc') || negated)) {
        if (!serial) {
            return `% Encapsulation ${args[1] || ''} is not supported on ${iface.name}`.replace('  ', ' ');
        }
        iface.encapsulation = negated || is(args[1], 'hdlc') ? null : 'ppp';
        return done();
    }
    if (word === 'ppp' && is(args[1], 'authentication')) {
        const methods = args.slice(2).map((m) => m.toLowerCase()).filter((m) => ['chap', 'pap'].includes(m));
        if (!negated && (!args[2] || methods.length !== args.length - 2)) {
            return args[2] ? `% Invalid input detected at '${args[2]}'` : INCOMPLETE;
        }
        iface.pppAuth = negated ? null : [...new Set(methods)];
        return done();
    }
    if (word === 'ppp' && is(args[1], 'pap') && is(args[2], 'sent-username')) {
        if (negated) {
            iface.pppPapSent = null;
            return done();
        }
        if (!args[3] || !is(args[4], 'password') || !args[5]) {
            return INCOMPLETE;
        }
        iface.pppPapSent = {user: args[3], password: args[args.length - 1]};
        return done();
    }
    if (word === 'ppp') {
        return `% Invalid input detected at '${args[1] || args[0]}'`;
    }
    return null;
}

/**
 * Interface lines of the running configuration.
 *
 * @param {object} iface
 * @returns {string[]}
 */
export function n10InterfaceConfig(iface) {
    const lines = [];
    if (iface.encapsulation) {
        lines.push(` encapsulation ${iface.encapsulation}`);
    }
    if (iface.pppAuth?.length) {
        lines.push(` ppp authentication ${iface.pppAuth.join(' ')}`);
    }
    if (iface.pppPapSent) {
        lines.push(` ppp pap sent-username ${iface.pppPapSent.user} password ${iface.pppPapSent.password}`);
    }
    return lines;
}

/**
 * Encapsulation lines of `show interfaces` for a serial interface.
 *
 * @param {object} sim
 * @param {object} dev
 * @param {object} iface
 * @returns {string[]}
 */
export function n10InterfaceLines(sim, dev, iface) {
    if (iface.media !== 'serial') {
        return [];
    }
    if (encapsulationOf(iface) === 'hdlc') {
        return ['  Encapsulation HDLC, loopback not set, keepalive set (10 sec)'];
    }
    const peer = peerOf(sim, dev, iface);
    const state = peer ? serialProtocol(dev, iface, peer.dev, peer.iface) : null;
    if (!state) {
        return ['  Encapsulation PPP, LCP Closed, loopback not set, keepalive set (10 sec)'];
    }
    if (!state.ok) {
        return [`  Encapsulation PPP, LCP ${state.lcp ? 'Open' : 'Listen'}, loopback not set, keepalive set (10 sec)`,
            state.auth ? '  LCP Open, authentication failed' : '  LCP not negotiated'];
    }
    return ['  Encapsulation PPP, LCP Open, loopback not set, keepalive set (10 sec)',
        '  Open: IPCP, CDPCP'];
}

/**
 * Text of `show ppp all` and `show ppp interface <name>`.
 *
 * @param {object} session IosSession
 * @param {string[]} args tokens after `show ppp`
 * @returns {string}
 */
export function n10ShowPpp(session, args) {
    const dev = session.device;
    const word = (args[0] || '').toLowerCase();
    if (!word) {
        return INCOMPLETE;
    }
    if (!is(word, 'all') && !is(word, 'interface') && !is(word, 'summary')) {
        return `% Invalid input detected at '${args[0]}'`;
    }
    const rows = [];
    for (const iface of dev.interfaces.values()) {
        if (iface.media !== 'serial' || encapsulationOf(iface) !== 'ppp') {
            continue;
        }
        const peer = peerOf(session.sim, dev, iface);
        if (peer) {
            rows.push({iface, peer, state: serialProtocol(dev, iface, peer.dev, peer.iface)});
        }
    }
    if (!rows.length) {
        return 'No PPP sessions are active.';
    }
    const lines = ['Interface/ID OPEN+ Nego* Fail-     Stage   Peer Address   Peer Name',
        '------------ --------------------- -------- --------------- ------------'];
    for (const {iface, peer, state} of rows) {
        const flags = state.ok ? `LCP+ ${state.auth ? `${state.auth}+ ` : ''}IPCP+ CDPCP+`
            : `LCP${state.lcp ? '+' : '*'} ${state.auth ? `${state.auth}- ` : ''}`.trim();
        lines.push(`${shortName(iface.name).padEnd(13)}${flags.padEnd(24)}${(state.ok ? 'LocalT' : 'Closed').padEnd(9)}`
            + `${(state.ok ? peer.iface.ip || '0.0.0.0' : '0.0.0.0').padEnd(16)}${state.ok ? peer.dev.hostname : ''}`);
    }
    return lines.join('\n');
}
