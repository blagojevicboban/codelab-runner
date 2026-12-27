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
 * Routing policy commands: `ip prefix-list`, `route-map`, `ip policy route-map`, `distribute-list` and
 * `redistribute ... route-map`, with the show commands.
 *
 * @module     filter_netlab/cli/ios_n12-lazy
 * @copyright  2026 Boban Blagojevic
 * @license    http://www.gnu.org/copyleft/gpl.html GNU GPL v3 or later
 */

/* eslint-disable complexity */
import {parseIPv4} from '../engine/ip-lazy.js';
import {canonicalInterfaceName} from '../engine/device-lazy.js';

const is = (token, keyword) => Boolean(token) && keyword.startsWith(token.toLowerCase());
const INCOMPLETE = '% Incomplete command.';
const invalid = (token) => `% Invalid input detected at '${token}'`;

/**
 * Parse `a.b.c.d/len` into its parts, or null.
 *
 * @param {string|undefined} text
 * @returns {{network: string, length: number}|null}
 */
function parsePrefix(text) {
    const m = /^(\d+\.\d+\.\d+\.\d+)\/(\d{1,2})$/.exec(text || '');
    if (!m || parseIPv4(m[1]) === null || Number(m[2]) > 32) {
        return null;
    }
    return {network: m[1], length: Number(m[2])};
}

/**
 * `ip prefix-list ...` and `route-map ...` in global configuration.
 *
 * @param {object} session IosSession
 * @param {string[]} args tokens without `no`
 * @param {boolean} negated
 * @returns {string|null} null when the command is not handled here
 */
export function n12Global(session, args, negated) {
    const dev = session.device;
    const done = () => {
        session.sim.converge();
        return '';
    };
    if (is(args[0], 'ip') && is(args[1], 'prefix-list') && args[1].length >= 3) {
        return prefixListCommand(dev, args.slice(2), negated, done);
    }
    if (args[0]?.toLowerCase() === 'route-map') {
        const name = args[1];
        if (!name) {
            return INCOMPLETE;
        }
        dev.routeMaps = dev.routeMaps || {};
        const action = args[2] ? args[2].toLowerCase() : 'permit';
        if (!['permit', 'deny'].includes(action)) {
            return invalid(args[2]);
        }
        const seq = args[3] === undefined ? 10 : Number(args[3]);
        if (!(seq >= 1 && seq <= 65535)) {
            return invalid(args[3]);
        }
        if (negated) {
            if (args[2] === undefined) {
                delete dev.routeMaps[name];
            } else {
                dev.routeMaps[name] = (dev.routeMaps[name] || []).filter((c) => c.seq !== seq);
                if (!dev.routeMaps[name].length) {
                    delete dev.routeMaps[name];
                }
            }
            return done();
        }
        const list = dev.routeMaps[name] = dev.routeMaps[name] || [];
        let clause = list.find((c) => c.seq === seq);
        if (!clause) {
            clause = {seq, action, matchAcl: [], matchPrefix: [], matchInterface: []};
            list.push(clause);
        }
        clause.action = action;
        session.routeMapContext = {name, seq};
        session.mode = 'config-route-map';
        return '';
    }
    return null;
}

/**
 * `ip prefix-list NAME [seq N] permit|deny A.B.C.D/len [ge N] [le N]`, `no ip prefix-list NAME [...]`.
 *
 * @param {object} dev
 * @param {string[]} args tokens after `prefix-list`
 * @param {boolean} negated
 * @param {Function} done
 * @returns {string}
 */
function prefixListCommand(dev, args, negated, done) {
    const name = args[0];
    if (!name) {
        return INCOMPLETE;
    }
    dev.prefixLists = dev.prefixLists || {};
    if (negated && args.length === 1) {
        delete dev.prefixLists[name];
        return done();
    }
    let rest = args.slice(1);
    let seq = null;
    if (is(rest[0], 'seq')) {
        seq = Number(rest[1]);
        if (!(seq >= 1)) {
            return invalid(rest[1] || 'seq');
        }
        rest = rest.slice(2);
    }
    const action = (rest[0] || '').toLowerCase();
    if (!['permit', 'deny'].includes(action)) {
        return rest[0] ? invalid(rest[0]) : INCOMPLETE;
    }
    const prefix = parsePrefix(rest[1]);
    if (!prefix) {
        return rest[1] ? `% Invalid prefix '${rest[1]}'` : INCOMPLETE;
    }
    const entry = {seq, action, network: prefix.network, length: prefix.length};
    for (let i = 2; i < rest.length; i += 2) {
        const key = rest[i].toLowerCase();
        const value = Number(rest[i + 1]);
        if (!['ge', 'le'].includes(key) || !(value >= prefix.length && value <= 32)) {
            return invalid(rest[i + 1] && ['ge', 'le'].includes(key) ? rest[i + 1] : rest[i]);
        }
        entry[key] = value;
    }
    const list = dev.prefixLists[name] = dev.prefixLists[name] || [];
    if (negated) {
        const same = (e) => e.action === action && e.network === entry.network && e.length === entry.length
            && e.ge === entry.ge && e.le === entry.le;
        dev.prefixLists[name] = list.filter((e) => !same(e));
        if (!dev.prefixLists[name].length) {
            delete dev.prefixLists[name];
        }
        return done();
    }
    entry.seq = seq ?? (Math.max(0, ...list.map((e) => e.seq)) + 5);
    if (list.some((e) => e.seq === entry.seq)) {
        return '% Sequence number already exists';
    }
    list.push(entry);
    return done();
}

/**
 * Commands inside `route-map NAME permit|deny SEQ`.
 *
 * @param {object} session IosSession
 * @param {string[]} tokens
 * @returns {string}
 */
export function n12RouteMap(session, tokens) {
    const dev = session.device;
    const negated = tokens[0]?.toLowerCase() === 'no';
    const args = negated ? tokens.slice(1) : tokens;
    const word = (args[0] || '').toLowerCase();
    const ctx = session.routeMapContext || {};
    const clause = dev.routeMaps?.[ctx.name]?.find((c) => c.seq === ctx.seq);
    const done = () => {
        session.sim.converge();
        return '';
    };
    if (word === 'exit' || word === 'end') {
        session.mode = word === 'exit' ? 'config' : 'priv';
        return '';
    }
    if (!clause) {
        return '% The route-map clause no longer exists';
    }
    if (is(word, 'match')) {
        return matchCommand(clause, args.slice(1), negated, done);
    }
    if (is(word, 'set')) {
        return setCommand(dev, clause, args.slice(1), negated, done);
    }
    return invalid(args[0] || tokens[0]);
}

/**
 * `match ip address [prefix-list] ...` and `match interface ...`.
 *
 * @param {object} clause
 * @param {string[]} args
 * @param {boolean} negated
 * @param {Function} done
 * @returns {string}
 */
function matchCommand(clause, args, negated, done) {
    if (is(args[0], 'ip') && is(args[1], 'address')) {
        const prefixList = is(args[2], 'prefix-list') && args[2].length >= 3;
        const names = args.slice(prefixList ? 3 : 2);
        if (!names.length) {
            return INCOMPLETE;
        }
        const key = prefixList ? 'matchPrefix' : 'matchAcl';
        clause[key] = negated ? clause[key].filter((n) => !names.includes(n)) : [...new Set([...clause[key], ...names])];
        return done();
    }
    if (is(args[0], 'interface')) {
        const names = args.slice(1).map((n) => canonicalInterfaceName(n));
        if (!names.length) {
            return INCOMPLETE;
        }
        clause.matchInterface = negated ? clause.matchInterface.filter((n) => !names.includes(n))
            : [...new Set([...clause.matchInterface, ...names])];
        return done();
    }
    return args[0] ? invalid(args[0]) : INCOMPLETE;
}

/**
 * `set ip next-hop`, `set interface`, `set metric`, `set local-preference`, `set tag`.
 *
 * @param {object} dev
 * @param {object} clause
 * @param {string[]} args
 * @param {boolean} negated
 * @param {Function} done
 * @returns {string}
 */
function setCommand(dev, clause, args, negated, done) {
    if (is(args[0], 'ip') && is(args[1], 'next-hop')) {
        if (!negated && parseIPv4(args[2]) === null) {
            return args[2] ? '% Invalid IP address' : INCOMPLETE;
        }
        clause.setNextHop = negated ? null : args[2];
        return done();
    }
    if (is(args[0], 'interface')) {
        const name = canonicalInterfaceName(args[1] || '');
        if (!negated && !dev.getInterface(name)) {
            return args[1] ? `% Invalid interface '${args[1]}'` : INCOMPLETE;
        }
        clause.setInterface = negated ? null : name;
        return done();
    }
    const key = {metric: 'setMetric', 'local-preference': 'setLocalPref', tag: 'setTag'}[(args[0] || '').toLowerCase()];
    if (key) {
        const value = Number(args[1]);
        if (!negated && !(value >= 0)) {
            return args[1] ? invalid(args[1]) : INCOMPLETE;
        }
        clause[key] = negated ? null : value;
        return done();
    }
    return args[0] ? invalid(args[0]) : INCOMPLETE;
}

/**
 * `ip policy route-map NAME` on an interface.
 *
 * @param {object} session IosSession
 * @param {object} iface
 * @param {string[]} args tokens without `no`
 * @param {boolean} negated
 * @returns {string|null} null when the command is not handled here
 */
export function n12Interface(session, iface, args, negated) {
    if (!(is(args[0], 'ip') && is(args[1], 'policy'))) {
        return null;
    }
    if (!is(args[2], 'route-map')) {
        return args[2] ? invalid(args[2]) : INCOMPLETE;
    }
    if (negated) {
        iface.policyRoute = null;
    } else if (!args[3]) {
        return INCOMPLETE;
    } else if (!session.device.routeMaps?.[args[3]]) {
        return `% route-map ${args[3]} does not exist`;
    } else {
        iface.policyRoute = args[3];
    }
    session.sim.converge();
    return '';
}

/**
 * Router configuration: `distribute-list` and `redistribute static|connected route-map NAME`.
 *
 * @param {object} session IosSession
 * @param {string[]} tokens
 * @returns {string|null} null when the command is not handled here
 */
export function n12Router(session, tokens) {
    const negated = tokens[0].toLowerCase() === 'no';
    const args = negated ? tokens.slice(1) : tokens;
    const cfg = session.device[session.activeRouterProto];
    const word = (args[0] || '').toLowerCase();
    if (!cfg || !['ospf', 'eigrp', 'rip'].includes(session.activeRouterProto)) {
        return null;
    }
    const done = () => {
        session.sim.converge();
        return '';
    };
    if (is(word, 'distribute-list') && word.length >= 3) {
        const prefix = is(args[1], 'prefix') && args[1].length >= 2;
        const name = args[prefix ? 2 : 1];
        const direction = (args[prefix ? 3 : 2] || '').toLowerCase();
        if (!name || !direction) {
            return INCOMPLETE;
        }
        if (!['in', 'out'].includes(direction)) {
            return invalid(args[prefix ? 3 : 2]);
        }
        const iface = args[prefix ? 4 : 3] ? canonicalInterfaceName(args[prefix ? 4 : 3]) : null;
        const key = direction === 'in' ? 'distributeIn' : 'distributeOut';
        const entry = {kind: prefix ? 'prefix' : 'acl', name, iface};
        const same = (f) => f.kind === entry.kind && f.name === name && f.iface === iface;
        cfg[key] = (cfg[key] || []).filter((f) => !same(f));
        if (!negated) {
            cfg[key].push(entry);
        }
        return done();
    }
    if (is(word, 'redistribute') && word.length >= 3 && args.some((a) => a.toLowerCase() === 'route-map')) {
        const source = ['static', 'connected'].find((k) => is(args[1], k));
        const name = args[args.findIndex((a) => a.toLowerCase() === 'route-map') + 1];
        if (!source) {
            return args[1] ? `% Redistribution of '${args[1]}' is not supported in this simulator` : INCOMPLETE;
        }
        if (!name) {
            return INCOMPLETE;
        }
        if (!negated && !session.device.routeMaps?.[name]) {
            return `% route-map ${name} does not exist`;
        }
        cfg.redistributeMap = cfg.redistributeMap || {};
        const list = new Set(cfg.redistribute || []);
        if (negated) {
            delete cfg.redistributeMap[source];
        } else {
            list.add(source);
            cfg.redistributeMap[source] = name;
        }
        cfg.redistribute = [...list];
        return done();
    }
    return null;
}

/**
 * Interface lines of the running configuration.
 *
 * @param {object} iface
 * @returns {string[]}
 */
export function n12InterfaceConfig(iface) {
    return iface.policyRoute ? [` ip policy route-map ${iface.policyRoute}`] : [];
}

/**
 * Router lines of the running configuration: `distribute-list`.
 *
 * @param {object} cfg
 * @returns {string[]}
 */
export function n12RouterConfig(cfg) {
    const lines = [];
    for (const [key, word] of [['distributeIn', 'in'], ['distributeOut', 'out']]) {
        for (const f of cfg[key] || []) {
            lines.push(` distribute-list ${f.kind === 'prefix' ? 'prefix ' : ''}${f.name} ${word}${f.iface ? ` ${f.iface}` : ''}`);
        }
    }
    return lines;
}

/**
 * Global lines of the running configuration: prefix lists and route maps.
 *
 * @param {object} dev
 * @returns {string[]}
 */
export function n12GlobalConfig(dev) {
    const lines = [];
    for (const [name, list] of Object.entries(dev.prefixLists || {})) {
        for (const e of [...list].sort((a, b) => a.seq - b.seq)) {
            lines.push(`ip prefix-list ${name} seq ${e.seq} ${e.action} ${e.network}/${e.length}`
                + `${e.ge !== undefined ? ` ge ${e.ge}` : ''}${e.le !== undefined ? ` le ${e.le}` : ''}`);
        }
    }
    for (const [name, clauses] of Object.entries(dev.routeMaps || {})) {
        for (const c of [...clauses].sort((a, b) => a.seq - b.seq)) {
            lines.push(`route-map ${name} ${c.action} ${c.seq}`, ...clauseLines(c).map((l) => ` ${l}`), '!');
        }
    }
    return lines;
}

/**
 * Match and set lines of a route-map clause.
 *
 * @param {object} c
 * @returns {string[]}
 */
function clauseLines(c) {
    const lines = [];
    if (c.matchAcl?.length) {
        lines.push(`match ip address ${c.matchAcl.join(' ')}`);
    }
    if (c.matchPrefix?.length) {
        lines.push(`match ip address prefix-list ${c.matchPrefix.join(' ')}`);
    }
    if (c.matchInterface?.length) {
        lines.push(`match interface ${c.matchInterface.join(' ')}`);
    }
    if (c.setNextHop) {
        lines.push(`set ip next-hop ${c.setNextHop}`);
    }
    if (c.setInterface) {
        lines.push(`set interface ${c.setInterface}`);
    }
    for (const [key, word] of [['setMetric', 'metric'], ['setLocalPref', 'local-preference'], ['setTag', 'tag']]) {
        if (c[key] !== undefined && c[key] !== null) {
            lines.push(`set ${word} ${c[key]}`);
        }
    }
    return lines;
}

/**
 * `show ip prefix-list [name]`, `show route-map [name]`, `show ip policy`.
 *
 * @param {object} session IosSession
 * @param {string[]} args tokens after `show`
 * @returns {string|null} null when the command is not handled here
 */
export function n12Show(session, args) {
    const dev = session.device;
    if (is(args[0], 'ip') && is(args[1], 'prefix-list') && args[1].length >= 3) {
        const names = args[2] ? [args[2]] : Object.keys(dev.prefixLists || {});
        if (args[2] && !dev.prefixLists?.[args[2]]) {
            return `% Prefix-list ${args[2]} not found`;
        }
        return names.map((name) => {
            const list = [...dev.prefixLists[name]].sort((a, b) => a.seq - b.seq);
            const rows = list.map((e) => `   seq ${e.seq} ${e.action} ${e.network}/${e.length}`
                + `${e.ge !== undefined ? ` ge ${e.ge}` : ''}${e.le !== undefined ? ` le ${e.le}` : ''}`
                + `${e.hits ? ` (hit count: ${e.hits})` : ''}`);
            return [`ip prefix-list ${name}: ${list.length} entries`, ...rows].join('\n');
        }).join('\n');
    }
    if (args[0]?.toLowerCase() === 'route-map' || (is(args[0], 'route-map') && args[0].length >= 3)) {
        if (args[1] && !dev.routeMaps?.[args[1]]) {
            return `% route-map ${args[1]} not found`;
        }
        const names = args[1] ? [args[1]] : Object.keys(dev.routeMaps || {});
        return names.flatMap((name) => [...dev.routeMaps[name]].sort((a, b) => a.seq - b.seq).flatMap((c) => {
            const match = clauseLines(c).filter((l) => l.startsWith('match')).map((l) => `    ${l.replace('match ', '')}`);
            const set = clauseLines(c).filter((l) => l.startsWith('set')).map((l) => `    ${l.replace('set ', '')}`);
            return [`route-map ${name}, ${c.action}, sequence ${c.seq}`, '  Match clauses:', ...match, '  Set clauses:', ...set,
                `  Policy routing matches: ${c.hits || 0} packets, 0 bytes`];
        })).join('\n');
    }
    if (is(args[0], 'ip') && is(args[1], 'policy')) {
        const lines = ['Interface      Route map'];
        for (const i of dev.interfaces.values()) {
            if (i.policyRoute) {
                const short = i.name.replace('GigabitEthernet', 'Gi').replace('FastEthernet', 'Fa').replace('Serial', 'Se');
                lines.push(`${short.padEnd(15)}${i.policyRoute}`);
            }
        }
        return lines.join('\n');
    }
    return null;
}
