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
 * Interface, global, routing-process and named ACL commands that Cisco courses use daily: duplex and speed,
 * OSPF timers, PortFast and BPDU Guard, DTP, `interface range`, named ACLs, CDP/LLDP switches, host names.
 *
 * @module     filter_netlab/cli/ios_n7-lazy
 * @copyright  2026 Boban Blagojevic
 * @license    http://www.gnu.org/copyleft/gpl.html GNU GPL v3 or later
 */

/* eslint-disable complexity */
import {parseIPv4} from '../engine/ip-lazy.js';
import {n12RouterConfig} from './ios_n12-lazy.js';
import {canonicalInterfaceName} from '../engine/device-lazy.js';

/**
 * Check whether `token` abbreviates `keyword`.
 *
 * @param {string|undefined} token
 * @param {string} keyword
 * @returns {boolean}
 */
const is = (token, keyword) => Boolean(token) && keyword.startsWith(token.toLowerCase());

/**
 * Parse a positive integer within bounds.
 *
 * @param {string|undefined} text
 * @param {number} min
 * @param {number} max
 * @returns {number|null}
 */
function intIn(text, min, max) {
    const n = Number(text);
    return /^\d+$/.test(text || '') && n >= min && n <= max ? n : null;
}

const INCOMPLETE = '% Incomplete command.';

/**
 * Expand `f0/1 - 4`, `f0/1 - f0/4` or a comma list into interface names.
 *
 * @param {string[]} words tokens after `range`
 * @returns {string[]|null} canonical names, or null when the text is not understood
 */
export function expandInterfaceRange(words) {
    const names = [];
    for (const part of words.join(' ').split(',')) {
        const seg = part.replace(/\s+/g, '');
        const m = seg.match(/^(.*?)(\d+)-(?:.*?\/)?(\d+)$/);
        if (m) {
            const [first, last] = [Number(m[2]), Number(m[3])];
            if (last < first || last - first > 47) {
                return null;
            }
            for (let i = first; i <= last; i++) {
                names.push(canonicalInterfaceName(`${m[1]}${i}`));
            }
        } else if (seg) {
            names.push(canonicalInterfaceName(seg));
        } else {
            return null;
        }
    }
    return names.length ? names : null;
}

/**
 * Global configuration commands handled here.
 *
 * @param {object} session IosSession
 * @param {string[]} args tokens without `no`
 * @param {boolean} negated
 * @returns {string|null} null when the command is not handled here
 */
export function n7Global(session, args, negated) {
    const dev = session.device;
    const word = args[0]?.toLowerCase() || '';
    if ((word === 'cdp' || word === 'lldp') && is(args[1], 'run')) {
        dev[`${word}Run`] = !negated;
        session.sim.converge();
        return '';
    }
    if (is(word, 'interface') && is(args[1], 'range')) {
        const names = expandInterfaceRange(args.slice(2));
        const bad = names?.find((n) => !dev.getInterface(n));
        if (!names || bad) {
            return `% Invalid interface range '${args.slice(2).join(' ')}'`;
        }
        session.rangeIfaces = names.map((n) => dev.getInterface(n));
        session.currentIface = session.rangeIfaces[0];
        session.mode = 'config-if';
        return '';
    }
    if (word === 'boot' && is(args[1], 'system') && args[2]) {
        dev.bootSystem = negated ? null : args.slice(2).join(' ');
        return '';
    }
    if (!is(word, 'ip') || word.length < 2) {
        return null;
    }
    return n7GlobalIp(session, args.slice(1), negated);
}

/**
 * `ip ...` global commands handled here.
 *
 * @param {object} session
 * @param {string[]} args tokens after `ip`
 * @param {boolean} negated
 * @returns {string|null}
 */
function n7GlobalIp(session, args, negated) {
    const dev = session.device;
    const word = args[0]?.toLowerCase() || '';
    if (word === 'domain-lookup') {
        dev.domainLookup = !negated;
        return '';
    }
    if (word === 'classless') {
        dev.ipClassless = !negated;
        return '';
    }
    if (word === 'http' && (is(args[1], 'server') || is(args[1], 'secure-server'))) {
        dev[is(args[1], 'server') ? 'httpServer' : 'httpsServer'] = !negated;
        return '';
    }
    if (word === 'host' && args[1]) {
        dev.hosts = dev.hosts || {};
        if (negated) {
            delete dev.hosts[args[1]];
        } else if (parseIPv4(args[2]) !== null) {
            dev.hosts[args[1]] = args[2];
        } else {
            return '% Invalid IP address';
        }
        return '';
    }
    if (word === 'name-server') {
        const list = args.slice(1);
        if (list.length === 0 || list.some((a) => parseIPv4(a) === null)) {
            return list.length ? '% Invalid IP address' : INCOMPLETE;
        }
        const current = dev.nameServers || [];
        dev.nameServers = negated ? current.filter((n) => !list.includes(n)) : [...new Set([...current, ...list])];
        return '';
    }
    if (is(word, 'access-list') && word.length >= 8) {
        return enterNamedAcl(session, args.slice(1), negated);
    }
    return null;
}

/**
 * `ip access-list standard|extended NAME`.
 *
 * @param {object} session
 * @param {string[]} args tokens after `access-list`
 * @param {boolean} negated
 * @returns {string}
 */
function enterNamedAcl(session, args, negated) {
    const type = ['standard', 'extended'].find((t) => is(args[0], t)) || null;
    if (!type || !args[1]) {
        return args[0] ? INCOMPLETE : '% Incomplete command. Use: ip access-list standard|extended NAME';
    }
    const name = args[1];
    if (/^\d+$/.test(name)) {
        return '% Use a name, or the access-list command for numbered lists';
    }
    if (negated) {
        session.device.acls.delete(name);
        return '';
    }
    const existing = session.device.acls.get(name);
    if (existing && existing.type !== type) {
        return `% ACL ${name} is already an ${existing.type} access list`;
    }
    if (!existing) {
        session.device.acls.set(name, {id: name, type, rules: [], implicitDenyHits: 0, named: true});
    }
    session.currentAcl = {name, type};
    session.mode = type === 'standard' ? 'config-std-nacl' : 'config-ext-nacl';
    return '';
}

/**
 * Commands of a named ACL (`(config-ext-nacl)#`).
 *
 * @param {object} session
 * @param {string[]} tokens
 * @returns {string}
 */
export function n7NamedAcl(session, tokens) {
    const negated = tokens[0].toLowerCase() === 'no';
    let words = negated ? tokens.slice(1) : tokens;
    const {name, type} = session.currentAcl;
    const acl = session.device.acls.get(name);
    const first = words[0]?.toLowerCase();
    if (first === 'exit' || first === 'end') {
        session.mode = first === 'exit' ? 'config' : 'priv';
        session.currentAcl = null;
        return '';
    }
    if (first === 'remark') {
        return '';
    }
    if (negated && /^\d+$/.test(first || '')) {
        const at = acl.rules.findIndex((r) => r.seq === Number(first));
        if (at < 0) {
            return '% Invalid sequence number';
        }
        acl.rules.splice(at, 1);
        return '';
    }
    let seq = null;
    if (/^\d+$/.test(first || '')) {
        seq = Number(first);
        words = words.slice(1);
    }
    if (!['permit', 'deny'].includes(words[0]?.toLowerCase())) {
        return `% Invalid input detected at '${tokens[0]}'`;
    }
    return negated
        ? removeRule(session, acl, type, words)
        : addRule(session, acl, type, words, seq);
}

/**
 * Add a rule to a named ACL, keeping the list ordered by sequence number (10, 20, 30 by default).
 *
 * @param {object} session
 * @param {object} acl
 * @param {string} type
 * @param {string[]} words
 * @param {number|null} seq
 * @returns {string}
 */
function addRule(session, acl, type, words, seq) {
    const before = acl.rules.length;
    const out = session.execAccessList([acl.id, ...words], false, type);
    if (acl.rules.length > before) {
        const rule = acl.rules[acl.rules.length - 1];
        rule.seq = seq ?? (before ? Math.max(...acl.rules.slice(0, before).map((r) => r.seq || 0)) + 10 : 10);
        acl.rules.sort((a, b) => (a.seq || 0) - (b.seq || 0));
    }
    return out;
}

/**
 * Remove the rule that equals the typed one (`no permit tcp any any eq 80`).
 *
 * @param {object} session
 * @param {object} acl
 * @param {string} type
 * @param {string[]} words
 * @returns {string}
 */
function removeRule(session, acl, type, words) {
    const probeId = '__n7probe';
    session.device.acls.delete(probeId);
    const out = session.execAccessList([probeId, ...words], false, type);
    const probe = session.device.acls.get(probeId)?.rules[0];
    session.device.acls.delete(probeId);
    if (!probe) {
        return out;
    }
    const strip = (r) => JSON.stringify({...r, hits: 0, seq: 0});
    const at = acl.rules.findIndex((r) => strip(r) === strip(probe));
    if (at < 0) {
        return '% Access rule not found';
    }
    acl.rules.splice(at, 1);
    return '';
}

/**
 * Interface commands handled here.
 *
 * @param {object} session
 * @param {object} iface
 * @param {string[]} args tokens without `no`
 * @param {boolean} negated
 * @returns {string|null}
 */
export function n7Interface(session, iface, args, negated) {
    const dev = session.device;
    const word = args[0]?.toLowerCase() || '';
    const sub = args[1]?.toLowerCase() || '';
    const done = () => {
        session.sim.converge();
        return '';
    };
    if (word === 'duplex' && args[1]) {
        if (!['full', 'half', 'auto'].includes(sub)) {
            return `% Invalid input detected at '${args[1]}'`;
        }
        iface.duplexAuto = sub === 'auto' || negated;
        iface.duplex = sub === 'auto' || negated ? 'full' : sub;
        return done();
    }
    if (word === 'speed' && args[1]) {
        const mbit = sub === 'auto' ? 0 : intIn(sub, 10, 100000);
        if (mbit === null) {
            return `% Invalid input detected at '${args[1]}'`;
        }
        iface.speedAuto = mbit === 0 || negated;
        if (mbit > 0 && !negated) {
            iface.speed = mbit;
        }
        return done();
    }
    if (word === 'bandwidth' && (args[1] || negated)) {
        iface.bandwidth = negated ? null : intIn(args[1], 1, 10000000);
        return iface.bandwidth === null && !negated ? '% Invalid bandwidth (1-10000000 kbit/s)' : done();
    }
    if (word === 'clock' && is(args[1], 'rate') && args[2]) {
        if (!iface.name.startsWith('Serial')) {
            return '% Unable to set clock rate on non-serial interface';
        }
        iface.clockRate = negated ? null : intIn(args[2], 1200, 8000000);
        return iface.clockRate === null && !negated ? '% Invalid clock rate' : '';
    }
    if (word === 'mtu' && args[1]) {
        iface.mtu = negated ? null : intIn(args[1], 64, 9216);
        return iface.mtu === null && !negated ? '% Invalid MTU (64-9216)' : '';
    }
    if (word === 'mdix' || (word === 'cdp' && is(args[1], 'enable')) || (word === 'lldp' && args[1])) {
        if (word === 'cdp') {
            iface.cdpEnabled = !negated;
            return done();
        }
        return '';
    }
    if (word === 'ip') {
        return n7InterfaceIp(session, iface, args.slice(1), negated);
    }
    if (word === 'ipv6' && is(args[1], 'enable')) {
        iface.ipv6Enabled = !negated;
        return '';
    }
    if (word === 'spanning-tree' && dev.isSwitch()) {
        return n7Stp(iface, args.slice(1), negated, done);
    }
    if (word === 'switchport' && dev.isSwitch()) {
        return n7Switchport(iface, args.slice(1), negated, done);
    }
    return null;
}

/**
 * `ip ...` interface commands handled here.
 *
 * @param {object} session
 * @param {object} iface
 * @param {string[]} args tokens after `ip`
 * @param {boolean} negated
 * @returns {string|null}
 */
function n7InterfaceIp(session, iface, args, negated) {
    const word = args[0]?.toLowerCase() || '';
    if (is(word, 'ospf') && word.length >= 3 && (is(args[1], 'hello-interval') || is(args[1], 'dead-interval'))) {
        const key = is(args[1], 'hello-interval') ? 'ospfHello' : 'ospfDead';
        iface[key] = negated ? null : intIn(args[2], 1, 65535);
        if (iface[key] === null && !negated) {
            return '% Invalid interval (1-65535 seconds)';
        }
        session.sim.converge();
        return '';
    }
    if (word === 'mtu' && args[1]) {
        iface.mtu = negated ? null : intIn(args[1], 64, 9216);
        return iface.mtu === null && !negated ? '% Invalid MTU (64-9216)' : '';
    }
    if (is(word, 'address') && is(args[1], 'dhcp')) {
        if (negated) {
            iface.dhcpClient = false;
            iface.setIPv4(null);
            session.sim.converge();
            return '';
        }
        iface.dhcpClient = true;
        const res = session.sim.requestDhcp(session.device.id, iface.name);
        return res.success
            ? `%DHCP-6-ADDRESS_ASSIGN: Interface ${iface.name} assigned DHCP address ${res.lease.ip}`
            : '';
    }
    return null;
}

/**
 * `spanning-tree ...` interface commands.
 *
 * @param {object} iface
 * @param {string[]} args tokens after `spanning-tree`
 * @param {boolean} negated
 * @param {Function} done converge and return ''
 * @returns {string}
 */
function n7Stp(iface, args, negated, done) {
    const word = args[0]?.toLowerCase() || '';
    if (is(word, 'portfast') && word.length >= 2) {
        iface.portfast = !negated && args[1]?.toLowerCase() !== 'disable';
        return done();
    }
    if (is(word, 'bpduguard') && word.length >= 4) {
        if (!negated && !['enable', 'disable'].includes(args[1]?.toLowerCase())) {
            return INCOMPLETE;
        }
        iface.bpduGuard = !negated && args[1].toLowerCase() === 'enable';
        return done();
    }
    if (is(word, 'guard') && args[1]) {
        iface.guardRoot = !negated && is(args[1], 'root');
        return '';
    }
    if (is(word, 'link-type') && args[1]) {
        iface.linkType = negated ? null : args[1].toLowerCase();
        return '';
    }
    return `% Invalid input detected at '${args[0] || ''}'`;
}

/**
 * `switchport mode|nonegotiate|trunk encapsulation` interface commands.
 *
 * @param {object} iface
 * @param {string[]} args tokens after `switchport`
 * @param {boolean} negated
 * @param {Function} done converge and return ''
 * @returns {string|null}
 */
function n7Switchport(iface, args, negated, done) {
    const word = args[0]?.toLowerCase() || '';
    if (is(word, 'mode') && args[1]) {
        const mode = args[1].toLowerCase();
        if (is(mode, 'dynamic')) {
            const kind = ['desirable', 'auto'].find((k) => is(args[2], k));
            if (!kind) {
                return args[2] ? `% Invalid input detected at '${args[2]}'` : INCOMPLETE;
            }
            iface.dtp = negated ? null : kind;
            return done();
        }
        if (is(mode, 'access') || is(mode, 'trunk')) {
            iface.dtp = null;
            iface.mode = is(mode, 'access') ? 'access' : 'trunk';
            return done();
        }
        return null;
    }
    if (is(word, 'nonegotiate') && word.length >= 3) {
        iface.nonegotiate = !negated;
        return done();
    }
    if (is(word, 'trunk') && is(args[1], 'encapsulation')) {
        return ['dot1q', 'isl', 'negotiate'].some((k) => is(args[2], k)) ? '' : INCOMPLETE;
    }
    return null;
}

/**
 * Routing-process commands handled here (OSPF, EIGRP and RIP).
 *
 * @param {object} session
 * @param {string[]} tokens
 * @returns {string|null}
 */
export function n7Router(session, tokens) {
    const negated = tokens[0].toLowerCase() === 'no';
    const args = negated ? tokens.slice(1) : tokens;
    const proto = session.activeRouterProto;
    const dev = session.device;
    const cfg = dev[proto];
    const word = args[0]?.toLowerCase() || '';
    if (!cfg || !['ospf', 'eigrp', 'rip'].includes(proto)) {
        return null;
    }
    const done = () => {
        session.sim.converge();
        return '';
    };
    if (is(word, 'default-information') && is(args[1], 'originate')) {
        cfg.defaultOriginate = !negated;
        cfg.defaultAlways = !negated && args.slice(2).some((a) => is(a, 'always'));
        return done();
    }
    if (is(word, 'redistribute') && word.length >= 3) {
        const source = ['static', 'connected'].find((k) => is(args[1], k));
        if (!source) {
            return args[1] ? `% Redistribution of '${args[1]}' is not supported in this simulator` : INCOMPLETE;
        }
        const list = new Set(cfg.redistribute || []);
        list[negated ? 'delete' : 'add'](source);
        cfg.redistribute = [...list];
        return done();
    }
    if (word === 'auto-summary' || word === 'maximum-paths' || word === 'variance' || word === 'distance') {
        return setNumber(cfg, word, args, negated, done);
    }
    if (proto === 'ospf') {
        return n7Ospf(cfg, args, negated, done);
    }
    if (proto === 'eigrp' && word === 'network' && args[1]) {
        if (parseIPv4(args[1]) === null) {
            return '% Invalid network address';
        }
        cfg.networks = (cfg.networks || []).filter((n) => (n.network || n) !== args[1]);
        if (!negated) {
            cfg.networks.push(args[2] ? {network: args[1], wildcard: args[2]} : {network: args[1]});
        }
        return done();
    }
    return null;
}

/**
 * Numeric and flag options shared by the routing processes.
 *
 * @param {object} cfg
 * @param {string} word
 * @param {string[]} args
 * @param {boolean} negated
 * @param {Function} done
 * @returns {string}
 */
function setNumber(cfg, word, args, negated, done) {
    if (word === 'auto-summary') {
        cfg.autoSummary = !negated;
        return done();
    }
    const limits = {'maximum-paths': [1, 32], variance: [1, 128], distance: [1, 255]};
    const key = {'maximum-paths': 'maximumPaths', variance: 'variance', distance: 'distance'}[word];
    if (negated) {
        cfg[key] = null;
        return done();
    }
    const value = intIn(args[1], ...limits[word]);
    if (value === null) {
        return args[1] ? `% Invalid value (${limits[word].join('-')})` : INCOMPLETE;
    }
    cfg[key] = value;
    return done();
}

/**
 * OSPF-only router subcommands.
 *
 * @param {object} cfg
 * @param {string[]} args
 * @param {boolean} negated
 * @param {Function} done
 * @returns {string|null}
 */
function n7Ospf(cfg, args, negated, done) {
    const word = args[0]?.toLowerCase() || '';
    if (word === 'auto-cost' && is(args[1], 'reference-bandwidth')) {
        const mbit = negated ? 100 : intIn(args[2], 1, 4294967);
        if (mbit === null) {
            return '% Invalid reference bandwidth (1-4294967 Mbit/s)';
        }
        cfg.referenceBandwidth = mbit;
        return done();
    }
    if (word === 'area' && args[1] && (is(args[2], 'stub') || is(args[2], 'nssa'))) {
        cfg.areaTypes = cfg.areaTypes || {};
        if (negated) {
            delete cfg.areaTypes[args[1]];
        } else {
            cfg.areaTypes[args[1]] = args[2].toLowerCase() === 'stub' ? 'stub' : 'nssa';
        }
        return '';
    }
    if (word === 'log-adjacency-changes') {
        cfg.logAdjacency = !negated;
        return '';
    }
    return null;
}

/**
 * Global running-config lines for the settings of this module.
 *
 * @param {object} dev
 * @returns {string[]}
 */
export function n7GlobalConfig(dev) {
    const lines = [];
    if (dev.domainLookup === false) {
        lines.push('no ip domain-lookup');
    }
    for (const [name, ip] of Object.entries(dev.hosts || {})) {
        lines.push(`ip host ${name} ${ip}`);
    }
    if ((dev.nameServers || []).length) {
        lines.push(`ip name-server ${dev.nameServers.join(' ')}`);
    }
    if (dev.cdpRun === false) {
        lines.push('no cdp run');
    }
    if (dev.lldpRun !== false && dev.lldpRun !== undefined) {
        lines.push('lldp run');
    }
    if (dev.ipClassless === false) {
        lines.push('no ip classless');
    }
    if (dev.httpServer) {
        lines.push('ip http server');
    }
    if (dev.bootSystem) {
        lines.push(`boot system ${dev.bootSystem}`);
    }
    return lines;
}

/**
 * Interface running-config lines for the settings of this module.
 *
 * @param {object} iface
 * @returns {string[]}
 */
export function n7InterfaceConfig(iface) {
    const lines = [];
    const add = (cond, text) => {
        if (cond) {
            lines.push(` ${text}`);
        }
    };
    add(iface.dtp, `switchport mode dynamic ${iface.dtp}`);
    add(iface.nonegotiate, 'switchport nonegotiate');
    add(iface.bandwidth, `bandwidth ${iface.bandwidth}`);
    add(iface.clockRate, `clock rate ${iface.clockRate}`);
    add(iface.mtu, `mtu ${iface.mtu}`);
    add(iface.speedAuto === false, `speed ${iface.speed}`);
    add(iface.duplexAuto === false, `duplex ${iface.duplex}`);
    add(iface.portfast, 'spanning-tree portfast');
    add(iface.bpduGuard, 'spanning-tree bpduguard enable');
    add(iface.guardRoot, 'spanning-tree guard root');
    add(iface.linkType, `spanning-tree link-type ${iface.linkType}`);
    add(iface.dhcpClient, 'ip address dhcp');
    add(iface.ipv6Enabled, 'ipv6 enable');
    add(iface.ospfHello, `ip ospf hello-interval ${iface.ospfHello}`);
    add(iface.ospfDead, `ip ospf dead-interval ${iface.ospfDead}`);
    add(iface.cdpEnabled === false, 'no cdp enable');
    return lines;
}

/**
 * Extra lines of a routing process (`router ospf|eigrp|rip`).
 *
 * @param {object} cfg
 * @param {string} proto
 * @returns {string[]}
 */
export function n7RouterConfig(cfg, proto) {
    const lines = [];
    if (proto === 'ospf' && cfg.referenceBandwidth && cfg.referenceBandwidth !== 100) {
        lines.push(` auto-cost reference-bandwidth ${cfg.referenceBandwidth}`);
    }
    for (const [area, kind] of Object.entries(cfg.areaTypes || {})) {
        lines.push(` area ${area} ${kind}`);
    }
    if (cfg.autoSummary === false) {
        lines.push(' no auto-summary');
    }
    for (const source of (cfg.redistribute || [])) {
        const map = cfg.redistributeMap?.[source] ? ` route-map ${cfg.redistributeMap[source]}` : '';
        lines.push(` redistribute ${source}${proto === 'ospf' && source !== 'connected' ? ' subnets' : ''}${map}`);
    }
    lines.push(...n12RouterConfig(cfg));
    if (cfg.defaultOriginate) {
        lines.push(` default-information originate${cfg.defaultAlways ? ' always' : ''}`);
    }
    if (cfg.maximumPaths) {
        lines.push(` maximum-paths ${cfg.maximumPaths}`);
    }
    if (cfg.variance) {
        lines.push(` variance ${cfg.variance}`);
    }
    if (cfg.distance) {
        lines.push(` distance ${cfg.distance}`);
    }
    return lines;
}
