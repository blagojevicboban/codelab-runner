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
 * Additional N12/N8/N11 IOS commands: VRF-lite, IGMP snooping, `show ip ospf database`,
 * `show ipv6 protocols`, and `show udld neighbors`.
 *
 * @module     filter_netlab/cli/ios_n12d-lazy
 * @copyright  2026 Boban Blagojević
 * @license    http://www.gnu.org/copyleft/gpl.html GNU GPL v3 or later
 */

/* eslint-disable complexity */
import {subnetInfo} from '../engine/ip-lazy.js';
import {udldMode} from '../engine/protocols/switchfx-lazy.js';

const is = (token, keyword) => Boolean(token) && keyword.startsWith(token.toLowerCase());
const INCOMPLETE = '% Incomplete command.';
const invalid = (token) => `% Invalid input detected at '${token}'`;
const shortName = (name) => name.replace('GigabitEthernet', 'Gi').replace('FastEthernet', 'Fa').replace('Serial', 'Se');

/**
 * Global config commands: `ip vrf <name>` and `ip igmp snooping [vlan <id>]`.
 *
 * @param {object} session
 * @param {string[]} args
 * @param {boolean} negated
 * @returns {string|null}
 */
export function n12dGlobal(session, args, negated) {
    const dev = session.device;
    if ((args[0] || '').toLowerCase() !== 'ip') {
        return null;
    }
    const sub = (args[1] || '').toLowerCase();
    if (sub === 'vrf') {
        const name = args[2];
        if (!name) {
            return INCOMPLETE;
        }
        dev.vrfs = dev.vrfs || {};
        if (negated) {
            delete dev.vrfs[name];
            for (const iface of dev.interfaces.values()) {
                if (iface.vrf === name) {
                    iface.vrf = null;
                }
            }
            return '';
        }
        if (!dev.vrfs[name]) {
            dev.vrfs[name] = {rd: null};
        }
        session.mode = 'config-vrf';
        session.vrfName = name;
        return '';
    }
    if (sub === 'igmp' && is(args[2], 'snooping')) {
        if (!dev.isSwitch()) {
            return invalid(args[1]);
        }
        dev.igmpSnooping = dev.igmpSnooping || {enabled: true, vlans: {}};
        if (is(args[3], 'vlan')) {
            const vid = parseInt(args[4], 10);
            if (!Number.isInteger(vid) || vid < 1 || vid > 4094) {
                return args[4] ? invalid(args[4]) : INCOMPLETE;
            }
            dev.igmpSnooping.vlans = dev.igmpSnooping.vlans || {};
            dev.igmpSnooping.vlans[String(vid)] = !negated;
            return '';
        }
        dev.igmpSnooping.enabled = !negated;
        return '';
    }
    return null;
}

/**
 * Commands inside `(config-vrf)#`: `rd <asn:nn>`, `exit`, `end`.
 *
 * @param {object} session
 * @param {string[]} tokens
 * @returns {string}
 */
export function n12dVrfConfig(session, tokens) {
    const first = (tokens[0] || '').toLowerCase();
    if (first === 'exit') {
        session.mode = 'config';
        session.vrfName = null;
        return '';
    }
    if (first === 'end') {
        session.mode = 'privileged';
        session.vrfName = null;
        return '';
    }
    const negated = first === 'no';
    const args = negated ? tokens.slice(1) : tokens;
    const vrf = session.device.vrfs?.[session.vrfName];
    if (!vrf) {
        session.mode = 'config';
        return '% VRF not found.';
    }
    if ((args[0] || '').toLowerCase() === 'rd') {
        if (negated) {
            vrf.rd = null;
            return '';
        }
        const rd = args[1];
        if (!rd || !/^\d+:\d+$/.test(rd)) {
            return rd ? invalid(rd) : INCOMPLETE;
        }
        vrf.rd = rd;
        return '';
    }
    return invalid(args[0] || '');
}

/**
 * Interface config command: `ip vrf forwarding <name>`.
 *
 * @param {object} session
 * @param {object} iface
 * @param {string[]} args
 * @param {boolean} negated
 * @returns {string|null}
 */
export function n12dInterface(session, iface, args, negated) {
    if ((args[0] || '').toLowerCase() !== 'ip' || (args[1] || '').toLowerCase() !== 'vrf') {
        return null;
    }
    if (!is(args[2], 'forwarding')) {
        return args[2] ? invalid(args[2]) : INCOMPLETE;
    }
    if (negated) {
        iface.vrf = null;
        return '';
    }
    const name = args[3];
    if (!name) {
        return INCOMPLETE;
    }
    if (!session.device.vrfs?.[name]) {
        return `% VRF ${name} not configured`;
    }
    iface.vrf = name;
    return '';
}

/**
 * EXEC show commands: `show ip vrf`, `show ip route vrf <name>`, `show ip igmp snooping`,
 * `show ip ospf database`, `show ipv6 protocols`, `show udld neighbors`.
 *
 * @param {object} session
 * @param {string[]} args
 * @returns {string|null}
 */
export function n12dShow(session, args) {
    const dev = session.device;
    const a0 = (args[0] || '').toLowerCase();
    const a1 = (args[1] || '').toLowerCase();
    const a2 = (args[2] || '').toLowerCase();

    if (a0 === 'ip' && a1 === 'vrf') {
        return showIpVrf(dev, a2 === 'interfaces');
    }
    if (a0 === 'ip' && is(a1, 'route') && a2 === 'vrf') {
        return showIpRouteVrf(dev, args[3]);
    }
    if (a0 === 'ip' && a1 === 'igmp' && is(a2, 'snooping')) {
        return showIgmpSnooping(dev, args.slice(3));
    }
    if (a0 === 'ip' && a1 === 'ospf' && is(a2, 'database')) {
        return showOspfDatabase(dev);
    }
    if (a0 === 'ipv6' && is(a1, 'protocols')) {
        return showIpv6Protocols(dev);
    }
    if (a0 === 'udld' && is(a1, 'neighbors')) {
        return showUdldNeighbors(session);
    }
    return null;
}

/**
 * Format `show ip vrf` or `show ip vrf interfaces`.
 *
 * @param {object} dev
 * @param {boolean} interfacesOnly
 * @returns {string}
 */
function showIpVrf(dev, interfacesOnly) {
    const vrfs = dev.vrfs || {};
    const names = Object.keys(vrfs);
    if (!names.length) {
        return 'No VRFs configured.';
    }
    if (interfacesOnly) {
        const lines = ['Interface              IP-Address      VRF                              Protocol'];
        for (const iface of dev.interfaces.values()) {
            if (iface.vrf) {
                lines.push(
                    `${shortName(iface.name).padEnd(23)}${(iface.ip || 'unassigned').padEnd(16)}`
                    + `${iface.vrf.padEnd(33)}${iface.adminUp ? 'up' : 'down'}`
                );
            }
        }
        return lines.join('\n');
    }
    const lines = ['  Name                             Default RD          Interfaces'];
    for (const name of names) {
        const rd = vrfs[name]?.rd || '<not set>';
        const ifaces = Array.from(dev.interfaces.values())
            .filter((i) => i.vrf === name)
            .map((i) => shortName(i.name));
        lines.push(`  ${name.padEnd(33)}${rd.padEnd(20)}${ifaces.join(', ')}`);
    }
    return lines.join('\n');
}

/**
 * Format `show ip route vrf <name>`.
 *
 * @param {object} dev
 * @param {string} name
 * @returns {string}
 */
function showIpRouteVrf(dev, name) {
    if (!name) {
        return INCOMPLETE;
    }
    if (!dev.vrfs?.[name]) {
        return `% VRF ${name} does not exist`;
    }
    const lines = [`Routing Table: ${name}`, 'Codes: C - connected, L - local', ''];
    let count = 0;
    for (const iface of dev.interfaces.values()) {
        if (iface.vrf === name && iface.ip && iface.mask && iface.adminUp) {
            const info = subnetInfo(iface.ip, iface.mask);
            if (info) {
                lines.push(`C    ${info.network}/${info.prefix} is directly connected, ${iface.name}`);
                lines.push(`L    ${iface.ip}/32 is directly connected, ${iface.name}`);
                count++;
            }
        }
    }
    if (!count) {
        lines.push('No active routes in VRF.');
    }
    return lines.join('\n');
}

/**
 * Format `show ip igmp snooping [vlan <id>]`.
 *
 * @param {object} dev
 * @param {string[]} args
 * @returns {string}
 */
function showIgmpSnooping(dev, args) {
    const cfg = dev.igmpSnooping || {enabled: true, vlans: {}};
    const lines = [
        'Global IGMP Snooping configuration:',
        '-------------------------------------------',
        `IGMP snooping                : ${cfg.enabled ? 'Enabled' : 'Disabled'}`,
    ];
    if (is(args[0], 'vlan') && args[1]) {
        const vid = String(parseInt(args[1], 10));
        const vlanEnabled = cfg.vlans?.[vid] ?? cfg.enabled;
        lines.push(`Vlan ${vid}:`, `  IGMP snooping              : ${vlanEnabled ? 'Enabled' : 'Disabled'}`);
        return lines.join('\n');
    }
    const vlans = Object.entries(cfg.vlans || {});
    for (const [vid, enabled] of vlans) {
        lines.push(`Vlan ${vid}: IGMP snooping ${enabled ? 'Enabled' : 'Disabled'}`);
    }
    return lines.join('\n');
}

/**
 * Format `show ip ospf database`.
 *
 * @param {object} dev
 * @returns {string}
 */
function showOspfDatabase(dev) {
    if (!dev.ospf) {
        return '% OSPF is not enabled';
    }
    const rid = dev.ospf.effectiveRouterId || dev.ospf.routerId || dev.id;
    const pid = dev.ospf.processId ?? 1;
    const areas = [...new Set((dev.ospf.networks || []).map((n) => Number(n.area ?? 0)))];
    if (!areas.length) {
        areas.push(0);
    }
    const lines = [`            OSPF Router with ID (${rid}) (Process ID ${pid})`, ''];
    for (const area of areas) {
        lines.push(`                Router Link States (Area ${area})`, '');
        lines.push('Link ID         ADV Router      Age         Seq#       Checksum Link count');
        const linkCount = Math.max(1, (dev.ospfNeighbors || []).length + 1);
        lines.push(`${rid.padEnd(16)}${rid.padEnd(16)}10          0x80000001 0x00A1B2 ${linkCount}`);
        for (const nb of (dev.ospfNeighbors || [])) {
            const nid = String(nb.neighborId || nb.address || '');
            lines.push(`${nid.padEnd(16)}${nid.padEnd(16)}12          0x80000001 0x00C3D4 2`);
        }
        lines.push('');
    }
    return lines.join('\n').trimEnd();
}

/**
 * Format `show ipv6 protocols`.
 *
 * @param {object} dev
 * @returns {string}
 */
function showIpv6Protocols(dev) {
    const lines = [];
    if (dev.ipv6Routing) {
        lines.push('IPv6 Routing Protocol is "connected"', 'IPv6 Routing Protocol is "static"');
    }
    if (dev.ospfv3) {
        lines.push(`IPv6 Routing Protocol is "ospf ${dev.ospfv3.processId ?? 1}"`);
        if (dev.ospfv3.routerId) {
            lines.push(`  Router ID ${dev.ospfv3.routerId}`);
        }
    }
    if (dev.eigrpv6) {
        lines.push(`IPv6 Routing Protocol is "eigrp ${dev.eigrpv6.asNumber}"`);
    }
    return lines.length ? lines.join('\n') : 'No IPv6 routing protocols enabled.';
}

/**
 * Format `show udld neighbors`.
 *
 * @param {object} session
 * @returns {string}
 */
function showUdldNeighbors(session) {
    const dev = session.device;
    const lines = ['Port            Device Name     Device ID       Port ID         Neighbor State'];
    let count = 0;
    for (const link of session.sim.links.values()) {
        const isA = link.a.deviceId === dev.id;
        const isB = link.b.deviceId === dev.id;
        if (!isA && !isB) {
            continue;
        }
        const local = isA ? link.a : link.b;
        const remote = isA ? link.b : link.a;
        const iface = dev.getInterface(local.iface);
        if (!iface || !udldMode(dev, iface)) {
            continue;
        }
        const peer = session.sim.getDevice(remote.deviceId);
        if (!peer) {
            continue;
        }
        const state = link.unidirectional ? 'Unidirectional' : 'Bidirectional';
        lines.push(
            `${shortName(iface.name).padEnd(16)}${peer.hostname.padEnd(16)}`
            + `${peer.id.padEnd(16)}${shortName(remote.iface).padEnd(16)}${state}`
        );
        count++;
    }
    lines.push(`Total number of bidirectional entries displayed: ${count}`);
    return lines.join('\n');
}

/**
 * Global running-config lines for VRF-lite and IGMP snooping.
 *
 * @param {object} dev
 * @returns {string[]}
 */
export function n12dGlobalConfig(dev) {
    const lines = [];
    for (const [name, vrf] of Object.entries(dev.vrfs || {})) {
        lines.push(`ip vrf ${name}`);
        if (vrf?.rd) {
            lines.push(` rd ${vrf.rd}`);
        }
        lines.push('!');
    }
    if (dev.igmpSnooping) {
        if (dev.igmpSnooping.enabled === false) {
            lines.push('no ip igmp snooping');
        }
        for (const [vid, enabled] of Object.entries(dev.igmpSnooping.vlans || {})) {
            lines.push(enabled ? `ip igmp snooping vlan ${vid}` : `no ip igmp snooping vlan ${vid}`);
        }
    }
    return lines;
}

/**
 * Interface running-config lines for VRF forwarding.
 *
 * @param {object} iface
 * @returns {string[]}
 */
export function n12dInterfaceConfig(iface) {
    return iface.vrf ? [` ip vrf forwarding ${iface.vrf}`] : [];
}
