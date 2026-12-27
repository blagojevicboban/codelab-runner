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
 * IPv6 additions: DHCPv6 pools and clients, router advertisement flags, OSPFv3 and EIGRP for IPv6, `show ipv6 interface`.
 *
 * @module     filter_netlab/cli/ios_n11-lazy
 * @copyright  2026 Boban Blagojevic
 * @license    http://www.gnu.org/copyleft/gpl.html GNU GPL v3 or later
 */

/* eslint-disable complexity */
import {parseIPv4} from '../engine/ip-lazy.js';
import {parseIPv6, parseIPv6CIDR} from '../engine/ipv6-lazy.js';

const is = (token, keyword) => Boolean(token) && keyword.startsWith(token.toLowerCase());
const INCOMPLETE = '% Incomplete command.';
const upper = (text) => String(text || '').toUpperCase();
const invalid = (token) => `% Invalid input detected at '${token}'`;

/**
 * `ipv6 dhcp pool`, `ipv6 router ospf|eigrp` in global configuration.
 *
 * @param {object} session IosSession
 * @param {string[]} args tokens after `ipv6`
 * @param {boolean} negated
 * @returns {string|null} null when the command is not handled here
 */
export function n11Global(session, args, negated) {
    const dev = session.device;
    const done = () => {
        session.sim.converge();
        return '';
    };
    if (is(args[0], 'dhcp') && is(args[1], 'pool')) {
        if (!args[2]) {
            return INCOMPLETE;
        }
        dev.dhcpv6Pools = dev.dhcpv6Pools || {};
        if (negated) {
            delete dev.dhcpv6Pools[args[2]];
            return done();
        }
        dev.dhcpv6Pools[args[2]] = dev.dhcpv6Pools[args[2]] || {prefix: null, dns: [], domain: null};
        session.v6Context = {kind: 'pool', name: args[2]};
        session.mode = 'config-v6';
        return '';
    }
    if (is(args[0], 'router') && (is(args[1], 'ospf') || is(args[1], 'eigrp'))) {
        const number = Number(args[2]);
        if (!(number >= 1 && number <= 65535)) {
            return args[2] ? invalid(args[2]) : INCOMPLETE;
        }
        const ospf = is(args[1], 'ospf');
        if (negated) {
            dev[ospf ? 'ospfv3' : 'eigrpv6'] = null;
            return done();
        }
        if (ospf) {
            dev.ospfv3 = dev.ospfv3 || {processId: number};
        } else {
            // EIGRP for IPv6 starts shut down, `no shutdown` is needed.
            dev.eigrpv6 = dev.eigrpv6 || {asNumber: number, routerId: null, shutdown: true};
        }
        session.v6Context = {kind: ospf ? 'ospf' : 'eigrp'};
        session.mode = 'config-v6';
        return done();
    }
    return null;
}

/**
 * Commands inside `ipv6 dhcp pool` and `ipv6 router ...`.
 *
 * @param {object} session IosSession
 * @param {string[]} tokens
 * @returns {string}
 */
export function n11Config(session, tokens) {
    const dev = session.device;
    const negated = tokens[0]?.toLowerCase() === 'no';
    const args = negated ? tokens.slice(1) : tokens;
    const word = (args[0] || '').toLowerCase();
    const ctx = session.v6Context || {};
    const done = () => {
        session.sim.converge();
        return '';
    };
    if (word === 'exit' || word === 'end') {
        session.mode = word === 'exit' ? 'config' : 'priv';
        return '';
    }
    if (ctx.kind === 'pool') {
        const pool = dev.dhcpv6Pools?.[ctx.name];
        if (word === 'address' && is(args[1], 'prefix')) {
            if (!args[2]) {
                return INCOMPLETE;
            }
            if (!negated && !parseIPv6CIDR(args[2])) {
                return '% Invalid IPv6 prefix';
            }
            pool.prefix = negated ? null : args[2];
            return done();
        }
        if (word === 'dns-server' && args[1]) {
            if (!negated && parseIPv6(args[1]) === null) {
                return '% Invalid IPv6 address';
            }
            pool.dns = negated ? pool.dns.filter((d) => d !== args[1]) : [...new Set([...pool.dns, args[1]])];
            return done();
        }
        if (word === 'domain-name' && args[1]) {
            pool.domain = negated ? null : args[1];
            return done();
        }
        return invalid(args[0]);
    }
    const proc = ctx.kind === 'ospf' ? dev.ospfv3 : dev.eigrpv6;
    if (proc && word === 'router-id' && args[1]) {
        if (parseIPv4(args[1]) === null) {
            return '% Invalid router ID';
        }
        proc.routerId = negated ? null : args[1];
        return done();
    }
    if (proc && ctx.kind === 'eigrp' && word === 'shutdown') {
        proc.shutdown = !negated;
        return done();
    }
    if (proc && ['passive-interface', 'auto-cost', 'log-adjacency-changes', 'maximum-paths'].includes(word)) {
        return '';
    }
    return invalid(args[0] || tokens[0]);
}

/**
 * Interface commands: RA flags, DHCPv6, `ipv6 address dhcp|autoconfig`, `ipv6 ospf`, `ipv6 eigrp`.
 *
 * @param {object} session IosSession
 * @param {object} iface
 * @param {string[]} args tokens without `no`
 * @param {boolean} negated
 * @returns {string|null} null when the command is not handled here
 */
export function n11Interface(session, iface, args, negated) {
    if (!is(args[0], 'ipv6') || args[0].length < 3) {
        return null;
    }
    const done = () => {
        session.sim.converge();
        return '';
    };
    const sub = (args[1] || '').toLowerCase();
    if (is(sub, 'nd') && sub.length >= 2) {
        const flag = (args[2] || '').toLowerCase();
        if (flag === 'ra' && is(args[3], 'suppress')) {
            iface.raSuppress = !negated;
            return done();
        }
        if (flag === 'managed-config-flag' || flag === 'other-config-flag') {
            iface[flag === 'managed-config-flag' ? 'raManaged' : 'raOther'] = !negated;
            return done();
        }
        return args[2] ? null : INCOMPLETE;
    }
    if (is(sub, 'dhcp') && sub.length >= 2 && is(args[2], 'server')) {
        if (negated) {
            iface.dhcpv6Server = null;
            return done();
        }
        if (!args[3]) {
            return INCOMPLETE;
        }
        if (!session.device.dhcpv6Pools?.[args[3]]) {
            return `% DHCPv6 pool ${args[3]} does not exist`;
        }
        iface.dhcpv6Server = args[3];
        return done();
    }
    if (is(sub, 'address') && ['dhcp', 'autoconfig'].includes((args[2] || '').toLowerCase())) {
        const key = args[2].toLowerCase() === 'dhcp' ? 'ipv6Dhcp' : 'ipv6Autoconfig';
        iface[key] = !negated;
        if (negated) {
            iface.setIPv6(null);
        }
        return done();
    }
    if (is(sub, 'ospf') && sub.length >= 2) {
        const number = Number(args[2]);
        if (negated) {
            iface.ipv6Ospf = null;
            return done();
        }
        if (!(number >= 1) || !is(args[3], 'area') || args[4] === undefined) {
            return args[2] ? INCOMPLETE : INCOMPLETE;
        }
        if (!session.device.ospfv3) {
            session.device.ospfv3 = {processId: number};
        }
        iface.ipv6Ospf = {processId: number, area: Number(args[4]) || 0};
        return done();
    }
    if (is(sub, 'eigrp') && sub.length >= 2) {
        const number = Number(args[2]);
        if (negated) {
            iface.ipv6Eigrp = null;
            return done();
        }
        if (!(number >= 1)) {
            return args[2] ? invalid(args[2]) : INCOMPLETE;
        }
        if (!session.device.eigrpv6) {
            session.device.eigrpv6 = {asNumber: number, routerId: null, shutdown: true};
        }
        iface.ipv6Eigrp = number;
        return done();
    }
    return null;
}

/**
 * Running-configuration lines of an interface.
 *
 * @param {object} iface
 * @returns {string[]}
 */
export function n11InterfaceConfig(iface) {
    const lines = [];
    const add = (cond, text) => {
        if (cond) {
            lines.push(` ${text}`);
        }
    };
    add(iface.ipv6Dhcp, 'ipv6 address dhcp');
    add(iface.ipv6Autoconfig && !iface.ipv6Dhcp, 'ipv6 address autoconfig');
    add(iface.raSuppress, 'ipv6 nd ra suppress');
    add(iface.raManaged, 'ipv6 nd managed-config-flag');
    add(iface.raOther, 'ipv6 nd other-config-flag');
    add(iface.dhcpv6Server, `ipv6 dhcp server ${iface.dhcpv6Server}`);
    add(iface.ipv6Ospf, `ipv6 ospf ${iface.ipv6Ospf?.processId} area ${iface.ipv6Ospf?.area}`);
    add(iface.ipv6Eigrp, `ipv6 eigrp ${iface.ipv6Eigrp}`);
    return lines;
}

/**
 * Global running-configuration lines: DHCPv6 pools and the IPv6 routing processes.
 *
 * @param {object} dev
 * @returns {string[]}
 */
export function n11GlobalConfig(dev) {
    const lines = [];
    for (const [name, pool] of Object.entries(dev.dhcpv6Pools || {})) {
        lines.push(`ipv6 dhcp pool ${name}`);
        if (pool.prefix) {
            lines.push(` address prefix ${pool.prefix}`);
        }
        pool.dns.forEach((d) => lines.push(` dns-server ${d}`));
        if (pool.domain) {
            lines.push(` domain-name ${pool.domain}`);
        }
        lines.push('!');
    }
    if (dev.ospfv3) {
        lines.push(`ipv6 router ospf ${dev.ospfv3.processId}`);
        if (dev.ospfv3.routerId) {
            lines.push(` router-id ${dev.ospfv3.routerId}`);
        }
        lines.push('!');
    }
    if (dev.eigrpv6) {
        lines.push(`ipv6 router eigrp ${dev.eigrpv6.asNumber}`);
        if (dev.eigrpv6.routerId) {
            lines.push(` router-id ${dev.eigrpv6.routerId}`);
        }
        lines.push(dev.eigrpv6.shutdown ? ' shutdown' : ' no shutdown', '!');
    }
    return lines;
}

/**
 * Interface status word as Cisco prints it.
 *
 * @param {object} iface
 * @param {boolean} physical
 * @returns {string}
 */
function statusWord(iface, physical) {
    if (!iface.adminUp) {
        return 'administratively down';
    }
    return physical ? 'up' : 'down';
}

/**
 * Text of one interface for `show ipv6 interface`.
 *
 * @param {object} session
 * @param {object} iface
 * @returns {string[]}
 */
function interfaceBlock(session, iface) {
    const up = session.sim.isLinkUp(session.device, iface);
    const physical = session.sim.isLinkUp(session.device, iface, true);
    const lines = [`${iface.name} is ${statusWord(iface, physical)}, line protocol is ${up ? 'up' : 'down'}`];
    if (!iface.ipv6 && !iface.ipv6Enabled && !iface.ipv6Autoconfig && !iface.ipv6Dhcp) {
        lines.push('  IPv6 is not enabled');
        return lines;
    }
    lines.push(`  IPv6 is ${up ? 'enabled' : 'tentative'}, link-local address is ${upper(iface.ipv6LinkLocal)}`,
        '  No Virtual link-local address(es):');
    if (iface.ipv6) {
        const cidr = parseIPv6CIDR(`${iface.ipv6}/${iface.ipv6Prefix}`);
        const subnet = `${upper(cidr?.network)}/${iface.ipv6Prefix}`;
        const tag = iface.ipv6Dhcp ? ' [DHCP]' : '';
        lines.push('  Global unicast address(es):', `    ${upper(iface.ipv6)}, subnet is ${subnet}${tag}`);
    }
    lines.push('  Joined group address(es):', '    FF02::1');
    if (session.device.ipv6Routing && !session.device.isHost()) {
        lines.push('    FF02::2');
    }
    lines.push(`  MTU is ${iface.mtu || 1500} bytes`);
    if (session.device.isHost()) {
        return lines;
    }
    if (iface.raSuppress) {
        lines.push('  ND router advertisements are suppressed');
    } else {
        lines.push('  ND router advertisements are sent every 200 seconds');
        if (iface.raManaged) {
            lines.push('  Hosts use DHCP to obtain routable addresses.');
        } else if (iface.raOther) {
            lines.push('  Hosts use stateless autoconfig for addresses.', '  Hosts use DHCP to obtain other configuration.');
        } else {
            lines.push('  Hosts use stateless autoconfig for addresses.');
        }
    }
    return lines;
}

/**
 * `show ipv6 interface [brief|<name>]`, `show ipv6 dhcp pool|binding`, `show ipv6 eigrp|ospf neighbors`.
 *
 * @param {object} session IosSession
 * @param {string[]} args tokens after `show`
 * @returns {string|null} null when the command is not handled here
 */
export function n11Show(session, args) {
    if (!is(args[0], 'ipv6') || args[0].length < 3) {
        return null;
    }
    const dev = session.device;
    const sub = (args[1] || '').toLowerCase();
    if (is(sub, 'interface')) {
        const list = Array.from(dev.interfaces.values());
        if (is(args[2], 'brief')) {
            return list.map((i) => {
                const up = session.sim.isLinkUp(dev, i);
                const state = `[${statusWord(i, session.sim.isLinkUp(dev, i, true))}/${up ? 'up' : 'down'}]`;
                const enabled = i.ipv6 || i.ipv6Enabled || i.ipv6Autoconfig;
                const addrs = [enabled ? upper(i.ipv6LinkLocal) : '', upper(i.ipv6)].filter(Boolean);
                const shown = addrs.length ? addrs.map((a) => `    ${a}`) : ['    unassigned'];
                return [`${i.name.padEnd(23)}${state}`, ...shown].join('\n');
            }).join('\n');
        }
        const wanted = args.slice(2).join('').toLowerCase();
        const chosen = wanted ? list.filter((i) => i.name.toLowerCase().replace(/^(\w)\w*?(\d)/, '$1$2').startsWith(wanted)
            || i.name.toLowerCase() === wanted) : list;
        if (!chosen.length) {
            return `% Invalid interface '${args.slice(2).join(' ')}'`;
        }
        return chosen.map((i) => interfaceBlock(session, i).join('\n')).join('\n');
    }
    if (is(sub, 'dhcp')) {
        return showDhcp(dev, args.slice(2));
    }
    if (is(sub, 'eigrp') || is(sub, 'ospf')) {
        const eigrp = is(sub, 'eigrp');
        const list = (eigrp ? dev.eigrpv6Neighbors : dev.ospfv3Neighbors) || [];
        if (!(dev[eigrp ? 'eigrpv6' : 'ospfv3'])) {
            return '% IPv6 routing protocol is not configured';
        }
        const lines = eigrp ? [`EIGRP-IPv6 Neighbors for AS(${dev.eigrpv6.asNumber})`, 'H   Address                   Interface']
            : ['Neighbor ID     Pri   State           Dead Time   Interface'];
        list.forEach((n, i) => lines.push(eigrp
            ? `${String(i).padEnd(4)}${upper(n.address).padEnd(26)}${n.iface}`
            : `${n.routerId.padEnd(16)}1     FULL/ -         00:00:36    ${n.iface}`));
        return lines.join('\n');
    }
    return null;
}

/**
 * `show ipv6 dhcp pool` and `show ipv6 dhcp binding`.
 *
 * @param {object} dev
 * @param {string[]} args
 * @returns {string}
 */
function showDhcp(dev, args) {
    if (is(args[0], 'pool')) {
        const names = Object.keys(dev.dhcpv6Pools || {});
        if (!names.length) {
            return '';
        }
        return names.map((name) => {
            const pool = dev.dhcpv6Pools[name];
            const users = (dev.dhcpv6Bindings || []).filter((b) => b.pool === name).length;
            const alloc = `  Address allocation prefix: ${pool.prefix} valid 172800 preferred 86400 (${users} in use)`;
            return [`DHCPv6 pool: ${name}`, pool.prefix ? alloc : '',
                ...pool.dns.map((d) => `  DNS server: ${upper(d)}`), pool.domain ? `  Domain name: ${pool.domain}` : '',
                `  Active clients: ${users}`].filter(Boolean).join('\n');
        }).join('\n');
    }
    if (is(args[0], 'binding')) {
        const lines = [];
        for (const b of dev.dhcpv6Bindings || []) {
            const duid = String(b.mac || '').replace(/[:.]/g, '').toUpperCase();
            lines.push(`Client: ${b.duid}`, `  DUID: ${duid}`, `  Pool: ${b.pool}`,
                `    IA NA: IA ID 0x00040001, T1 43200, T2 69120`, `      Address: ${upper(b.address)}`,
                '        preferred lifetime 86400, valid lifetime 172800');
        }
        return lines.join('\n');
    }
    return args[0] ? invalid(args[0]) : INCOMPLETE;
}
