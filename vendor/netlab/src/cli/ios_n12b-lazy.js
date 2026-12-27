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
 * Switch commands: VTP, SPAN (`monitor session`), `storm-control` and UDLD, with their show commands.
 *
 * @module     filter_netlab/cli/ios_n12b-lazy
 * @copyright  2026 Boban Blagojevic
 * @license    http://www.gnu.org/copyleft/gpl.html GNU GPL v3 or later
 */

/* eslint-disable complexity, max-len, no-nested-ternary */
import {canonicalInterfaceName} from '../engine/device-lazy.js';
import {udldMode, vtpOf} from '../engine/protocols/switchfx-lazy.js';

const is = (token, keyword) => Boolean(token) && keyword.startsWith(token.toLowerCase());
const INCOMPLETE = '% Incomplete command.';
const invalid = (token) => `% Invalid input detected at '${token}'`;
const shortName = (name) => name.replace('GigabitEthernet', 'Gi').replace('FastEthernet', 'Fa');

/**
 * Global commands: `vtp ...`, `monitor session ...`, `udld ...`.
 *
 * @param {object} session IosSession
 * @param {string[]} args tokens without `no`
 * @param {boolean} negated
 * @returns {string|null} null when the command is not handled here
 */
export function n12bGlobal(session, args, negated) {
    const dev = session.device;
    const word = (args[0] || '').toLowerCase();
    const done = () => {
        session.sim.converge();
        return '';
    };
    if (word === 'vtp') {
        if (!dev.isSwitch()) {
            return invalid('vtp');
        }
        return vtpCommand(dev, args.slice(1), negated, done);
    }
    if (is(word, 'monitor') && word.length >= 3) {
        return monitorCommand(session, args.slice(1), negated, done);
    }
    if (word === 'udld') {
        const sub = (args[1] || '').toLowerCase();
        if (['enable', 'aggressive'].includes(sub)) {
            dev.udld = negated ? null : sub;
            return done();
        }
        if (sub === 'disable' || (negated && !sub)) {
            dev.udld = null;
            return done();
        }
        return ['message', 'recovery'].includes(sub) ? '' : (sub ? invalid(args[1]) : INCOMPLETE);
    }
    return null;
}

/**
 * `vtp mode|domain|password|version|pruning`.
 *
 * @param {object} dev
 * @param {string[]} args
 * @param {boolean} negated
 * @param {Function} done
 * @returns {string}
 */
function vtpCommand(dev, args, negated, done) {
    const vtp = vtpOf(dev);
    const sub = (args[0] || '').toLowerCase();
    if (sub === 'mode') {
        const mode = ['server', 'client', 'transparent', 'off'].find((m) => is(args[1], m));
        if (!mode) {
            return args[1] ? invalid(args[1]) : INCOMPLETE;
        }
        vtp.mode = negated ? 'server' : mode;
        return done();
    }
    if (sub === 'domain') {
        if (!args[1]) {
            return INCOMPLETE;
        }
        if (vtp.domain !== args[1]) {
            vtp.revision = 0;
        }
        vtp.domain = negated ? null : args[1];
        return done();
    }
    if (sub === 'password') {
        vtp.password = negated ? null : (args[1] || null);
        return args[1] || negated ? done() : INCOMPLETE;
    }
    if (sub === 'version') {
        const v = Number(args[1]);
        if (![1, 2, 3].includes(v)) {
            return args[1] ? invalid(args[1]) : INCOMPLETE;
        }
        vtp.version = v;
        return done();
    }
    if (sub === 'pruning') {
        vtp.pruning = !negated;
        return done();
    }
    return sub ? invalid(args[0]) : INCOMPLETE;
}

/**
 * `monitor session N source interface X [, Y] [rx|tx|both]`, `... destination interface Y`, `no monitor session N|all`.
 *
 * @param {object} session
 * @param {string[]} args
 * @param {boolean} negated
 * @param {Function} done
 * @returns {string}
 */
function monitorCommand(session, args, negated, done) {
    const dev = session.device;
    if (!is(args[0], 'session')) {
        return args[0] ? invalid(args[0]) : INCOMPLETE;
    }
    dev.spanSessions = dev.spanSessions || {};
    if (negated && args[1] === 'all') {
        dev.spanSessions = {};
        return done();
    }
    const number = Number(args[1]);
    if (!(number >= 1 && number <= 66)) {
        return args[1] ? invalid(args[1]) : INCOMPLETE;
    }
    const sess = dev.spanSessions[number] = dev.spanSessions[number] || {sources: [], destination: null};
    if (negated && !args[2]) {
        delete dev.spanSessions[number];
        return done();
    }
    const role = (args[2] || '').toLowerCase();
    if (!['source', 'destination'].includes(role) || !is(args[3], 'interface')) {
        return role ? invalid(args[role === 'source' || role === 'destination' ? 3 : 2]) : INCOMPLETE;
    }
    const words = args.slice(4);
    const dirIdx = words.findIndex((w) => ['rx', 'tx', 'both'].includes(w.toLowerCase()));
    const dir = dirIdx >= 0 ? words[dirIdx].toLowerCase() : 'both';
    const names = (dirIdx >= 0 ? words.slice(0, dirIdx) : words).join('').split(',').filter(Boolean).map(canonicalInterfaceName);
    if (!names.length) {
        return INCOMPLETE;
    }
    const bad = names.find((n) => !dev.getInterface(n));
    if (bad) {
        return `% Invalid interface '${bad}'`;
    }
    if (role === 'destination') {
        if (names.length > 1) {
            return '% Only one destination interface is allowed';
        }
        if (sess.sources.some((s) => s.iface === names[0])) {
            return '% Destination interface cannot be a source of the same session';
        }
        sess.destination = negated ? null : names[0];
        return done();
    }
    if (names.includes(sess.destination)) {
        return '% Source interface cannot be the destination of the same session';
    }
    sess.sources = sess.sources.filter((s) => !names.includes(s.iface));
    if (!negated) {
        sess.sources.push(...names.map((iface) => ({iface, dir})));
    }
    return done();
}

/**
 * Interface commands: `storm-control`, `udld port`.
 *
 * @param {object} session IosSession
 * @param {object} iface
 * @param {string[]} args tokens without `no`
 * @param {boolean} negated
 * @returns {string|null} null when the command is not handled here
 */
export function n12bInterface(session, iface, args, negated) {
    const word = (args[0] || '').toLowerCase();
    const done = () => {
        session.sim.converge();
        return '';
    };
    if (word === 'storm-control') {
        const kind = ['broadcast', 'multicast', 'unicast'].find((k) => is(args[1], k));
        iface.stormControl = iface.stormControl || {};
        if (kind) {
            if (negated) {
                delete iface.stormControl[kind];
            } else {
                const level = Number(args[3]);
                if (!is(args[2], 'level') || !(level >= 0 && level <= 100)) {
                    return args[2] ? invalid(args[3] ?? args[2]) : INCOMPLETE;
                }
                iface.stormControl[kind] = level;
            }
        } else if (is(args[1], 'action')) {
            if (negated) {
                delete iface.stormControl.action;
            } else if (['shutdown', 'trap'].includes((args[2] || '').toLowerCase())) {
                iface.stormControl.action = args[2].toLowerCase();
            } else {
                return args[2] ? invalid(args[2]) : INCOMPLETE;
            }
        } else {
            return args[1] ? invalid(args[1]) : INCOMPLETE;
        }
        if (!Object.keys(iface.stormControl).length) {
            iface.stormControl = null;
        }
        return done();
    }
    if (word === 'udld') {
        const sub = (args[1] || '').toLowerCase();
        if (sub === 'port') {
            const aggressive = is(args[2], 'aggressive');
            iface.udldPort = negated ? 'disable' : (aggressive ? 'aggressive' : 'normal');
            return done();
        }
        return sub ? invalid(args[1]) : INCOMPLETE;
    }
    return null;
}

/**
 * Global running-configuration lines of VTP, SPAN and UDLD.
 *
 * @param {object} dev
 * @returns {string[]}
 */
export function n12bGlobalConfig(dev) {
    const lines = [];
    const vtp = dev.vtp;
    if (vtp) {
        if (vtp.mode !== 'server') {
            lines.push(`vtp mode ${vtp.mode}`);
        }
        if (vtp.domain) {
            lines.push(`vtp domain ${vtp.domain}`);
        }
        if (vtp.password) {
            lines.push(`vtp password ${vtp.password}`);
        }
        if (vtp.version !== 1) {
            lines.push(`vtp version ${vtp.version}`);
        }
        if (vtp.pruning) {
            lines.push('vtp pruning');
        }
    }
    if (dev.udld) {
        lines.push(`udld ${dev.udld}`);
    }
    for (const [number, s] of Object.entries(dev.spanSessions || {})) {
        for (const src of s.sources) {
            lines.push(`monitor session ${number} source interface ${src.iface}${src.dir === 'both' ? '' : ` ${src.dir}`}`);
        }
        if (s.destination) {
            lines.push(`monitor session ${number} destination interface ${s.destination}`);
        }
    }
    return lines;
}

/**
 * Interface running-configuration lines.
 *
 * @param {object} iface
 * @returns {string[]}
 */
export function n12bInterfaceConfig(iface) {
    const lines = [];
    for (const kind of ['broadcast', 'multicast', 'unicast']) {
        if (iface.stormControl?.[kind] !== undefined) {
            lines.push(` storm-control ${kind} level ${iface.stormControl[kind].toFixed(2)}`);
        }
    }
    if (iface.stormControl?.action) {
        lines.push(` storm-control action ${iface.stormControl.action}`);
    }
    if (iface.udldPort) {
        lines.push(iface.udldPort === 'disable' ? ' no udld port' : ` udld port${iface.udldPort === 'aggressive' ? ' aggressive' : ''}`);
    }
    return lines;
}

/**
 * `show vtp status|password|counters`, `show monitor`, `show storm-control`, `show udld`.
 *
 * @param {object} session IosSession
 * @param {string[]} args tokens after `show`
 * @returns {string|null} null when the command is not handled here
 */
export function n12bShow(session, args) {
    const dev = session.device;
    const word = (args[0] || '').toLowerCase();
    if (word === 'vtp' && dev.isSwitch()) {
        const vtp = vtpOf(dev);
        if (is(args[1], 'password')) {
            return `VTP Password: ${vtp.password || ''}`;
        }
        if (!is(args[1], 'status')) {
            return args[1] ? invalid(args[1]) : INCOMPLETE;
        }
        const mode = vtp.mode[0].toUpperCase() + vtp.mode.slice(1);
        return ['VTP Version capable             : 1 to 3', `VTP version running             : ${vtp.version}`,
            `VTP Domain Name                 : ${vtp.domain || ''}`, `VTP Pruning Mode                : ${vtp.pruning ? 'Enabled' : 'Disabled'}`,
            'VTP Traps Generation            : Disabled', `Device ID                       : ${dev.mac || '0000.0000.0000'}`, '',
            'Feature VLAN:', '--------------', `VTP Operating Mode                : ${mode}`,
            'Maximum VLANs supported locally   : 255', `Number of existing VLANs          : ${dev.vlans.size}`,
            `Configuration Revision            : ${vtp.revision}`].join('\n');
    }
    if (word === 'monitor' || (is(word, 'monitor') && word.length >= 3)) {
        const entries = Object.entries(dev.spanSessions || {});
        if (!entries.length) {
            return 'No SPAN configuration is present in the system.';
        }
        return entries.map(([number, s]) => [`Session ${number}`, '---------', 'Type                   : Local Session',
            `Source Ports           :`, ...['rx', 'tx', 'both'].map((d) => `    ${(d === 'both' ? 'Both' : d.toUpperCase()).padEnd(6)}`
                + `: ${s.sources.filter((x) => x.dir === d).map((x) => shortName(x.iface)).join(',') || 'None'}`),
            `Destination Ports      : ${s.destination ? shortName(s.destination) : 'None'}`].join('\n')).join('\n\n');
    }
    if (is(word, 'storm-control') && word.length >= 3) {
        const lines = ['Interface  Filter State   Upper        Lower        Current', '---------  -------------  -----------  -----------  -------'];
        for (const i of dev.interfaces.values()) {
            for (const kind of ['broadcast', 'multicast', 'unicast']) {
                if (i.stormControl?.[kind] === undefined || (args[1] && !is(args[1], kind))) {
                    continue;
                }
                const level = `${i.stormControl[kind].toFixed(2)}%`;
                const state = i.stormErrDisabled ? 'Link Down' : ((i.stormCounts?.[kind] || 0) > 0 ? 'Forwarding' : 'Forwarding');
                lines.push(`${shortName(i.name).padEnd(11)}${state.padEnd(15)}${level.padEnd(13)}${level.padEnd(13)}0.00%`);
            }
        }
        return lines.join('\n');
    }
    if (word === 'udld') {
        const lines = [];
        for (const i of dev.interfaces.values()) {
            const mode = udldMode(dev, i);
            if (!mode || (args[1] && !is(args[1], 'neighbors') && canonicalInterfaceName(args.slice(1).join('')) !== i.name)) {
                continue;
            }
            lines.push(`Interface ${i.name}`, '---', `Port enable administrative configuration setting: Enabled${mode === 'aggressive' ? ' / in aggressive mode' : ''}`,
                `Port enable operational state: ${i.udldErrDisabled ? 'Disabled' : 'Enabled'}`,
                `Current bidirectional state: ${i.udldState === 'undetermined' ? 'Unknown' : (i.linkId ? 'Bidirectional' : 'Unknown')}`, '');
        }
        return lines.length ? lines.join('\n').trim() : 'UDLD is not enabled on any interface.';
    }
    return null;
}
