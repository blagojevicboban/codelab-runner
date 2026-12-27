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
 * IPsec site-to-site VPN, QoS (class-map, policy-map, service-policy), voice VLAN and PoE commands with their show commands.
 *
 * @module     filter_netlab/cli/ios_n12c-lazy
 * @copyright  2026 Boban Blagojevic
 * @license    http://www.gnu.org/copyleft/gpl.html GNU GPL v3 or later
 */

/* eslint-disable complexity, max-len, no-nested-ternary */
import {parseIPv4} from '../engine/ip-lazy.js';
import {canonicalInterfaceName} from '../engine/device-lazy.js';
import {ISAKMP_DEFAULTS, cryptoCheck} from '../engine/protocols/wanfx-lazy.js';

const is = (token, keyword) => Boolean(token) && keyword.startsWith(token.toLowerCase());
const INCOMPLETE = '% Incomplete command.';
const invalid = (token) => `% Invalid input detected at '${token}'`;
const MODES = {
    isakmp: 'config-isakmp', transform: 'cfg-crypto-trans', cryptomap: 'config-crypto-map', cmap: 'config-cmap',
    pmap: 'config-pmap', pmapc: 'config-pmap-c',
};
const short = (name) => name.replace('GigabitEthernet', 'Gi').replace('FastEthernet', 'Fa').replace('Serial', 'Se');

/**
 * Prompt text of the sub-mode (without the host name).
 *
 * @param {object|null} ctx
 * @returns {string}
 */
export function n12cPrompt(ctx) {
    return `(${MODES[ctx?.kind] || 'config'})#`;
}

/**
 * Global commands: `crypto isakmp|ipsec|map`, `class-map`, `policy-map`.
 *
 * @param {object} session IosSession
 * @param {string[]} args tokens without `no`
 * @param {boolean} negated
 * @returns {string|null} null when the command is not handled here
 */
export function n12cGlobal(session, args, negated) {
    const dev = session.device;
    const word = (args[0] || '').toLowerCase();
    const done = () => {
        session.sim.converge();
        return '';
    };
    const enter = (ctx) => {
        session.n12cContext = ctx;
        session.mode = 'config-n12c';
        return '';
    };
    if (word === 'crypto' && is(args[1], 'isakmp') && args[1].length >= 2) {
        return isakmpGlobal(dev, args, negated, done, enter);
    }
    if (word === 'crypto' && is(args[1], 'ipsec') && args[1].length >= 2 && is(args[2], 'transform-set')) {
        const name = args[3];
        if (!name) {
            return INCOMPLETE;
        }
        dev.transformSets = dev.transformSets || {};
        if (negated) {
            delete dev.transformSets[name];
            return done();
        }
        const parts = args.slice(4).map((p) => p.toLowerCase());
        const bad = parts.findIndex((p) => !/^(esp-|ah-)/.test(p));
        if (!parts.length || bad >= 0) {
            return parts.length ? invalid(args[4 + bad]) : INCOMPLETE;
        }
        dev.transformSets[name] = parts;
        return enter({kind: 'transform', name});
    }
    if (word === 'crypto' && is(args[1], 'map') && args[1].length >= 2 && args[2]) {
        const seq = Number(args[3]);
        dev.cryptoMaps = dev.cryptoMaps || {};
        if (!(seq >= 1)) {
            return args[3] ? invalid(args[3]) : INCOMPLETE;
        }
        if (negated) {
            dev.cryptoMaps[args[2]] = (dev.cryptoMaps[args[2]] || []).filter((e) => e.seq !== seq);
            if (!dev.cryptoMaps[args[2]].length) {
                delete dev.cryptoMaps[args[2]];
            }
            return done();
        }
        if (!is(args[4], 'ipsec-isakmp') && !is(args[4], 'ipsec-manual')) {
            return args[4] ? invalid(args[4]) : INCOMPLETE;
        }
        const list = dev.cryptoMaps[args[2]] = dev.cryptoMaps[args[2]] || [];
        if (!list.some((e) => e.seq === seq)) {
            list.push({seq, peer: null, transformSets: [], matchAcl: null});
        }
        return enter({kind: 'cryptomap', name: args[2], seq});
    }
    if (word === 'class-map') {
        const keyword = ['match-any', 'match-all'].find((k) => (args[1] || '').toLowerCase() === k);
        const name = keyword ? args[2] : args[1];
        if (!name) {
            return INCOMPLETE;
        }
        dev.classMaps = dev.classMaps || {};
        if (negated) {
            delete dev.classMaps[name];
            return done();
        }
        dev.classMaps[name] = dev.classMaps[name] || {mode: keyword || 'match-all', matches: []};
        return enter({kind: 'cmap', name});
    }
    if (word === 'policy-map' && args[1]) {
        dev.policyMaps = dev.policyMaps || {};
        if (negated) {
            delete dev.policyMaps[args[1]];
            return done();
        }
        dev.policyMaps[args[1]] = dev.policyMaps[args[1]] || {classes: []};
        return enter({kind: 'pmap', name: args[1]});
    }
    return null;
}

/**
 * `crypto isakmp policy N` and `crypto isakmp key KEY address A`.
 *
 * @param {object} dev
 * @param {string[]} args
 * @param {boolean} negated
 * @param {Function} done
 * @param {Function} enter
 * @returns {string}
 */
function isakmpGlobal(dev, args, negated, done, enter) {
    dev.isakmpPolicies = dev.isakmpPolicies || {};
    dev.isakmpKeys = dev.isakmpKeys || {};
    if (is(args[2], 'policy')) {
        const n = Number(args[3]);
        if (!(n >= 1 && n <= 10000)) {
            return args[3] ? invalid(args[3]) : INCOMPLETE;
        }
        if (negated) {
            delete dev.isakmpPolicies[n];
            return done();
        }
        dev.isakmpPolicies[n] = dev.isakmpPolicies[n] || {};
        return enter({kind: 'isakmp', number: n});
    }
    if (is(args[2], 'key')) {
        const address = args.findIndex((a) => a.toLowerCase() === 'address');
        const ip = args[address + 1];
        if (address < 4 || parseIPv4(ip) === null) {
            return ip ? '% Invalid peer address' : INCOMPLETE;
        }
        if (negated) {
            delete dev.isakmpKeys[ip];
        } else {
            dev.isakmpKeys[ip] = args[3];
        }
        return done();
    }
    return args[2] ? invalid(args[2]) : INCOMPLETE;
}

/**
 * Commands inside the crypto, class-map and policy-map sub-modes.
 *
 * @param {object} session IosSession
 * @param {string[]} tokens
 * @returns {string}
 */
export function n12cConfig(session, tokens) {
    const dev = session.device;
    const negated = tokens[0]?.toLowerCase() === 'no';
    const args = negated ? tokens.slice(1) : tokens;
    const word = (args[0] || '').toLowerCase();
    const ctx = session.n12cContext || {};
    const done = () => {
        session.sim.converge();
        return '';
    };
    if (word === 'end') {
        session.mode = 'priv';
        return '';
    }
    if (word === 'exit') {
        if (ctx.kind === 'pmapc') {
            session.n12cContext = {kind: 'pmap', name: ctx.name};
        } else {
            session.mode = 'config';
        }
        return '';
    }
    if (ctx.kind === 'isakmp') {
        const policy = dev.isakmpPolicies?.[ctx.number];
        const values = {
            encryption: ['des', '3des', 'aes'], hash: ['sha', 'md5', 'sha256'], authentication: ['pre-share', 'rsa-sig'],
            group: ['1', '2', '5', '14'],
        };
        if (values[word]) {
            const value = (args[1] || '').toLowerCase();
            if (!values[word].includes(value)) {
                return args[1] ? invalid(args[1]) : INCOMPLETE;
            }
            policy[word] = negated ? ISAKMP_DEFAULTS[word] : (word === 'group' ? Number(value) : value);
            return done();
        }
        return word === 'lifetime' ? '' : invalid(args[0]);
    }
    if (ctx.kind === 'transform') {
        return word === 'mode' ? '' : invalid(args[0]);
    }
    if (ctx.kind === 'cryptomap') {
        const entry = dev.cryptoMaps?.[ctx.name]?.find((e) => e.seq === ctx.seq);
        return entry ? cryptoMapCommand(dev, entry, args, negated, done) : '% The crypto map entry no longer exists';
    }
    if (ctx.kind === 'cmap') {
        return classMapCommand(dev.classMaps[ctx.name], args, negated, done);
    }
    if (ctx.kind === 'pmap' || ctx.kind === 'pmapc') {
        return policyMapCommand(session, dev.policyMaps[ctx.name], ctx, args, negated, done);
    }
    return invalid(args[0] || tokens[0]);
}

/**
 * `set peer`, `set transform-set`, `match address` in a crypto map entry.
 *
 * @param {object} dev
 * @param {object} entry
 * @param {string[]} args
 * @param {boolean} negated
 * @param {Function} done
 * @returns {string}
 */
function cryptoMapCommand(dev, entry, args, negated, done) {
    const word = (args[0] || '').toLowerCase();
    if (word === 'set' && is(args[1], 'peer')) {
        if (!negated && parseIPv4(args[2]) === null) {
            return args[2] ? '% Invalid peer address' : INCOMPLETE;
        }
        entry.peer = negated ? null : args[2];
        return done();
    }
    if (word === 'set' && is(args[1], 'transform-set')) {
        const names = args.slice(2);
        if (!names.length) {
            return INCOMPLETE;
        }
        const missing = names.find((n) => !dev.transformSets?.[n]);
        if (missing && !negated) {
            return `% Transform set ${missing} does not exist`;
        }
        entry.transformSets = negated ? entry.transformSets.filter((n) => !names.includes(n)) : names;
        return done();
    }
    if (word === 'match' && is(args[1], 'address')) {
        entry.matchAcl = negated ? null : (args[2] || null);
        return args[2] || negated ? done() : INCOMPLETE;
    }
    if (word === 'set' && (is(args[1], 'pfs') || is(args[1], 'security-association'))) {
        return '';
    }
    return invalid(args[0]);
}

/**
 * `match access-group|dscp|protocol|input-interface` in a class map.
 *
 * @param {object} cmap
 * @param {string[]} args
 * @param {boolean} negated
 * @param {Function} done
 * @returns {string}
 */
function classMapCommand(cmap, args, negated, done) {
    if (!is(args[0], 'match') || args[0].length < 2) {
        return invalid(args[0]);
    }
    let kind = (args[1] || '').toLowerCase();
    let rest = args.slice(2);
    if (kind === 'ip' && is(rest[0], 'dscp')) {
        kind = 'dscp';
        rest = rest.slice(1);
    }
    if (is(kind, 'access-group') && kind.length >= 3) {
        kind = 'access-group';
        if (is(rest[0], 'name')) {
            rest = rest.slice(1);
        }
    }
    if (!['access-group', 'dscp', 'protocol', 'input-interface'].includes(kind)) {
        return args[1] ? invalid(args[1]) : INCOMPLETE;
    }
    if (!rest.length) {
        return INCOMPLETE;
    }
    const value = rest.join(' ');
    cmap.matches = cmap.matches.filter((m) => !(m.kind === kind && m.value === value));
    if (!negated) {
        cmap.matches.push({kind, value});
    }
    return done();
}

/**
 * `class NAME` in a policy map and the actions of a class (`priority`, `bandwidth`, `police`, `set`, ...).
 *
 * @param {object} session
 * @param {object} pmap
 * @param {object} ctx
 * @param {string[]} args
 * @param {boolean} negated
 * @param {Function} done
 * @returns {string}
 */
function policyMapCommand(session, pmap, ctx, args, negated, done) {
    const word = (args[0] || '').toLowerCase();
    if (word === 'class') {
        const name = args[1];
        if (!name) {
            return INCOMPLETE;
        }
        if (name !== 'class-default' && !session.device.classMaps?.[name]) {
            return `% Class-map ${name} does not exist`;
        }
        if (negated) {
            pmap.classes = pmap.classes.filter((c) => c.name !== name);
            return done();
        }
        if (!pmap.classes.some((c) => c.name === name)) {
            pmap.classes.push({name, actions: []});
        }
        session.n12cContext = {kind: 'pmapc', name: ctx.name, cls: name};
        return '';
    }
    if (ctx.kind === 'pmapc') {
        const cls = pmap.classes.find((c) => c.name === ctx.cls);
        if (!['priority', 'bandwidth', 'police', 'set', 'shape', 'queue-limit', 'random-detect', 'fair-queue'].includes(word)) {
            return invalid(args[0]);
        }
        const text = args.join(' ');
        const key = word === 'set' ? `set ${args[1]}` : word;
        cls.actions = cls.actions.filter((a) => (a.startsWith('set ') ? a.split(' ').slice(0, 2).join(' ') : a.split(' ')[0]) !== key);
        if (!negated) {
            cls.actions.push(text);
        }
        return done();
    }
    return invalid(args[0]);
}

/**
 * Interface commands: `crypto map`, `service-policy`, `switchport voice vlan`, `power inline`.
 *
 * @param {object} session IosSession
 * @param {object} iface
 * @param {string[]} args tokens without `no`
 * @param {boolean} negated
 * @returns {string|null} null when the command is not handled here
 */
export function n12cInterface(session, iface, args, negated) {
    const dev = session.device;
    const word = (args[0] || '').toLowerCase();
    const done = () => {
        session.sim.converge();
        return '';
    };
    if (word === 'crypto' && is(args[1], 'map')) {
        if (negated) {
            iface.cryptoMap = null;
            return done();
        }
        if (!args[2]) {
            return INCOMPLETE;
        }
        if (!dev.cryptoMaps?.[args[2]]) {
            return `% Crypto map ${args[2]} does not exist`;
        }
        iface.cryptoMap = args[2];
        return done();
    }
    if (is(word, 'service-policy') && word.length >= 3) {
        return servicePolicy(session, iface, args, negated, done);
    }
    if (word === 'switchport' && is(args[1], 'voice') && is(args[2], 'vlan')) {
        const value = (args[3] || '').toLowerCase();
        if (negated || value === 'none') {
            iface.voiceVlan = null;
        } else if (/^\d+$/.test(value) && Number(value) >= 1 && Number(value) <= 4094) {
            iface.voiceVlan = Number(value);
        } else if (['dot1p', 'untagged'].includes(value)) {
            iface.voiceVlan = value;
        } else {
            return args[3] ? invalid(args[3]) : INCOMPLETE;
        }
        return done();
    }
    if (word === 'power' && is(args[1], 'inline')) {
        const mode = (args[2] || '').toLowerCase();
        if (negated) {
            iface.poe = null;
        } else if (['auto', 'never', 'static'].includes(mode)) {
            iface.poe = mode === 'auto' ? null : mode;
        } else {
            return args[2] ? invalid(args[2]) : INCOMPLETE;
        }
        return done();
    }
    return null;
}

/**
 * `service-policy input|output NAME`.
 *
 * @param {object} session
 * @param {object} iface
 * @param {string[]} args
 * @param {boolean} negated
 * @param {Function} done
 * @returns {string}
 */
function servicePolicy(session, iface, args, negated, done) {
    const direction = (args[1] || '').toLowerCase();
    if (!['input', 'output'].includes(direction)) {
        return args[1] ? invalid(args[1]) : INCOMPLETE;
    }
    if (negated) {
        if (iface.servicePolicy) {
            delete iface.servicePolicy[direction];
            iface.servicePolicy = Object.keys(iface.servicePolicy).length ? iface.servicePolicy : null;
        }
        return done();
    }
    if (!args[2]) {
        return INCOMPLETE;
    }
    if (!session.device.policyMaps?.[args[2]]) {
        return `% Policy map ${args[2]} does not exist`;
    }
    iface.servicePolicy = {...(iface.servicePolicy || {}), [direction]: args[2]};
    return done();
}

/**
 * Global running-configuration lines of IPsec and QoS.
 *
 * @param {object} dev
 * @returns {string[]}
 */
export function n12cGlobalConfig(dev) {
    const lines = [];
    for (const [n, p] of Object.entries(dev.isakmpPolicies || {})) {
        lines.push(`crypto isakmp policy ${n}`);
        for (const key of ['encryption', 'hash', 'authentication', 'group']) {
            if (p[key] !== undefined && p[key] !== ISAKMP_DEFAULTS[key]) {
                lines.push(` ${key} ${p[key]}`);
            }
        }
        lines.push('!');
    }
    for (const [ip, key] of Object.entries(dev.isakmpKeys || {})) {
        lines.push(`crypto isakmp key ${key} address ${ip}`);
    }
    for (const [name, parts] of Object.entries(dev.transformSets || {})) {
        lines.push(`crypto ipsec transform-set ${name} ${parts.join(' ')}`, ' mode tunnel', '!');
    }
    for (const [name, list] of Object.entries(dev.cryptoMaps || {})) {
        for (const e of [...list].sort((a, b) => a.seq - b.seq)) {
            lines.push(`crypto map ${name} ${e.seq} ipsec-isakmp`);
            if (e.peer) {
                lines.push(` set peer ${e.peer}`);
            }
            if (e.transformSets?.length) {
                lines.push(` set transform-set ${e.transformSets.join(' ')}`);
            }
            if (e.matchAcl) {
                lines.push(` match address ${e.matchAcl}`);
            }
            lines.push('!');
        }
    }
    for (const [name, c] of Object.entries(dev.classMaps || {})) {
        lines.push(`class-map ${c.mode} ${name}`, ...c.matches.map((m) => ` match ${m.kind === 'dscp' ? 'ip dscp' : m.kind} ${m.value}`), '!');
    }
    for (const [name, p] of Object.entries(dev.policyMaps || {})) {
        lines.push(`policy-map ${name}`);
        for (const c of p.classes) {
            lines.push(` class ${c.name}`, ...c.actions.map((a) => `  ${a}`));
        }
        lines.push('!');
    }
    return lines;
}

/**
 * Interface running-configuration lines.
 *
 * @param {object} iface
 * @returns {string[]}
 */
export function n12cInterfaceConfig(iface) {
    const lines = [];
    if (iface.voiceVlan) {
        lines.push(` switchport voice vlan ${iface.voiceVlan}`);
    }
    if (iface.poe) {
        lines.push(` power inline ${iface.poe}`);
    }
    if (iface.cryptoMap) {
        lines.push(` crypto map ${iface.cryptoMap}`);
    }
    for (const dir of ['input', 'output']) {
        if (iface.servicePolicy?.[dir]) {
            lines.push(` service-policy ${dir} ${iface.servicePolicy[dir]}`);
        }
    }
    return lines;
}

/**
 * Show commands of this phase.
 *
 * @param {object} session IosSession
 * @param {string[]} args tokens after `show`
 * @returns {string|null} null when the command is not handled here
 */
export function n12cShow(session, args) {
    const dev = session.device;
    const word = (args[0] || '').toLowerCase();
    if (is(word, 'crypto') && word.length >= 3) {
        return showCrypto(session, args.slice(1));
    }
    if (word === 'class-map') {
        const names = args[1] ? [args[1]] : Object.keys(dev.classMaps || {});
        return names.filter((n) => dev.classMaps?.[n]).map((n) => {
            const c = dev.classMaps[n];
            return [` Class Map ${c.mode} ${n} (id 1)`, ...c.matches.map((m) => `   Match ${m.kind === 'dscp' ? 'ip dscp' : m.kind} ${m.value}`)].join('\n');
        }).join('\n');
    }
    if (word === 'policy-map') {
        if (is(args[1], 'interface')) {
            return showPolicyInterface(session, args.slice(2));
        }
        if (args[1] && !dev.policyMaps?.[args[1]]) {
            return `Policy Map ${args[1]} does not exist`;
        }
        const names = args[1] ? [args[1]] : Object.keys(dev.policyMaps || {});
        return names.map((n) => [` Policy Map ${n}`, ...dev.policyMaps[n].classes.flatMap((c) => [`    Class ${c.name}`, ...c.actions.map((a) => `      ${a}`)])]
            .join('\n')).join('\n');
    }
    if (word === 'power' && is(args[1], 'inline')) {
        return showPower(session);
    }
    return null;
}

/**
 * `show crypto isakmp sa|policy`, `show crypto ipsec sa|transform-set`, `show crypto map`.
 *
 * @param {object} session
 * @param {string[]} args
 * @returns {string}
 */
function showCrypto(session, args) {
    const dev = session.device;
    const entries = [];
    for (const iface of dev.interfaces.values()) {
        for (const e of (iface.cryptoMap ? dev.cryptoMaps?.[iface.cryptoMap] || [] : [])) {
            entries.push({iface, e, state: cryptoCheck(session.sim, dev, iface, e)});
        }
    }
    if (is(args[0], 'isakmp') && is(args[1], 'sa')) {
        const lines = ['IPv4 Crypto ISAKMP SA', 'dst             src             state          conn-id status'];
        entries.filter((x) => x.e.sa?.established && !x.state.reason).forEach((x, i) => lines.push(
            `${x.e.peer.padEnd(16)}${x.iface.ip.padEnd(16)}${'QM_IDLE'.padEnd(15)}${String(1001 + i).padStart(7)} ACTIVE`));
        return lines.join('\n');
    }
    if (is(args[0], 'isakmp') && is(args[1], 'policy')) {
        return Object.entries(dev.isakmpPolicies || {}).map(([n, p]) => {
            const v = {...ISAKMP_DEFAULTS, ...p};
            return ['Global IKE policy', `Protection suite of priority ${n}`, `\tencryption algorithm:\t${v.encryption}`,
                `\thash algorithm:\t\t${v.hash.toUpperCase()}`,
                `\tauthentication method:\t${v.authentication === 'pre-share' ? 'Pre-Shared Key' : 'Rivest-Shamir-Adleman Signature'}`,
                `\tDiffie-Hellman group:\t#${v.group}`, '\tlifetime:\t\t86400 seconds, no volume limit'].join('\n');
        }).join('\n');
    }
    if (is(args[0], 'ipsec') && is(args[1], 'sa')) {
        return entries.map((x) => {
            const status = x.state.reason ? `DOWN (${x.state.reason})` : (x.e.sa?.established ? 'ACTIVE' : 'no SA yet, waiting for traffic');
            return [`interface: ${x.iface.name}`, `    Crypto map tag: ${x.iface.cryptoMap}, local addr ${x.iface.ip}`, '',
                `   current_peer ${x.e.peer} port 500`, `    #pkts encaps: ${x.e.sa?.encaps || 0}, #pkts encrypt: ${x.e.sa?.encaps || 0}`,
                `    #pkts decaps: ${x.e.sa?.decaps || 0}, #pkts decrypt: ${x.e.sa?.decaps || 0}`,
                `    local ident (addr/mask/prot/port): ${x.e.matchAcl ? `ACL ${x.e.matchAcl}` : 'none'}`, `    status: ${status}`].join('\n');
        }).join('\n\n');
    }
    if (is(args[0], 'ipsec') && is(args[1], 'transform-set')) {
        return Object.entries(dev.transformSets || {}).map(([n, p]) => `Transform set ${n}: { ${p.join(' ')} }\n   will negotiate = { Tunnel, },`).join('\n');
    }
    if (is(args[0], 'map')) {
        return Object.entries(dev.cryptoMaps || {}).flatMap(([name, list]) => [...list].sort((a, b) => a.seq - b.seq).map((e) => [
            `Crypto Map "${name}" ${e.seq} ipsec-isakmp`, `        Peer = ${e.peer || ''}`, `        Extended IP access list ${e.matchAcl || ''}`,
            `        Current peer: ${e.peer || ''}`, `        Transform sets={ ${(e.transformSets || []).join(', ')}, }`,
            `        Interfaces using crypto map ${name}:`,
            ...Array.from(dev.interfaces.values()).filter((i) => i.cryptoMap === name).map((i) => `                ${i.name}`)].join('\n'))).join('\n');
    }
    return args[0] ? invalid(args[0]) : INCOMPLETE;
}

/**
 * `show policy-map interface [name]`.
 *
 * @param {object} session
 * @param {string[]} args
 * @returns {string}
 */
function showPolicyInterface(session, args) {
    const dev = session.device;
    const wanted = args.length ? canonicalInterfaceName(args.join('')) : '';
    const lines = [];
    for (const iface of dev.interfaces.values()) {
        if (!iface.servicePolicy || (wanted && iface.name !== wanted)) {
            continue;
        }
        lines.push(` ${iface.name}`, '');
        for (const dir of ['input', 'output']) {
            const policy = dev.policyMaps?.[iface.servicePolicy[dir]];
            if (!policy) {
                continue;
            }
            lines.push(`  Service-policy ${dir}: ${iface.servicePolicy[dir]}`, '');
            for (const c of policy.classes.filter((x) => x.name !== 'class-default')) {
                const cmap = dev.classMaps?.[c.name];
                lines.push(`    Class-map: ${c.name} (${cmap?.mode || 'match-all'})`, `      ${c.packets || 0} packets, ${c.bytes || 0} bytes`,
                    ...(cmap?.matches || []).map((m) => `      Match: ${m.kind} ${m.value}`), ...c.actions.map((a) => `      ${a}`), '');
            }
            lines.push('    Class-map: class-default (match-any)', `      ${policy.defaultPackets || 0} packets, ${policy.defaultBytes || 0} bytes`, '');
        }
    }
    return lines.join('\n').trim();
}

/**
 * The device at the other end of an interface.
 *
 * @param {object} sim
 * @param {object} dev
 * @param {object} iface
 * @returns {object|null}
 */
function peerDevice(sim, dev, iface) {
    if (!iface.linkId) {
        return null;
    }
    const link = sim.links.get(iface.linkId);
    const end = link.a.deviceId === dev.id && link.a.iface === iface.name ? link.b : link.a;
    return sim.getDevice(end.deviceId) || null;
}

/**
 * `show power inline`: a PoE-powered device on a port that is not `never` draws 15.4 W.
 *
 * @param {object} session
 * @returns {string}
 */
function showPower(session) {
    const dev = session.device;
    if (!dev.isSwitch()) {
        return 'Power over Ethernet is not supported on this device.';
    }
    const rows = [];
    let used = 0;
    for (const iface of dev.interfaces.values()) {
        if (iface.name.startsWith('Vlan') || iface.parentInterface) {
            continue;
        }
        const peer = peerDevice(session.sim, dev, iface);
        const admin = iface.poe || 'auto';
        const on = Boolean(peer && admin !== 'never' && (peer.type === 'ap' || peer.type === 'ipphone' || peer.poeRequired));
        const watts = on ? 15.4 : 0;
        used += watts;
        const device = on ? peer.type.toUpperCase() : 'n/a';
        rows.push(`${short(iface.name).padEnd(10)}${admin.padEnd(7)}${(on ? 'on' : 'off').padEnd(11)}${watts.toFixed(1).padEnd(8)}${device.padEnd(20)}${on ? '3' : 'n/a'}`);
    }
    return [`Available:370.0(w)  Used:${used.toFixed(1)}(w)  Remaining:${(370 - used).toFixed(1)}(w)`, '',
        'Interface Admin  Oper       Power   Device              Class', '                                   (Watts)',
        '--------- ------ ---------- ------- ------------------- -----', ...rows].join('\n');
}
