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
 * Security commands of the network devices: DHCP snooping, ARP inspection, zone firewall and intrusion detection.
 *
 * @module     filter_netlab/cli/ios_security-lazy
 * @copyright  2026 Boban Blagojevic
 * @license    http://www.gnu.org/copyleft/gpl.html GNU GPL v3 or later
 */

import {normalizeMac, parseIPv4} from '../engine/ip-lazy.js';
import {ZONES} from '../engine/protocols/security-lazy.js';

/**
 * A `firewall` command: enable, or a rule `permit|deny <ip|icmp|tcp|udp> <from> <to> [port]`.
 *
 * @param {object} dev
 * @param {string[]} words
 * @param {boolean} negated
 * @returns {string}
 */
function firewall(dev, words, negated) {
    const [action, protocol, from, to, port] = words.map((w) => w.toLowerCase());
    if (!action || action === 'enable') {
        dev.firewall = {rules: [], ...dev.firewall, enabled: !negated};
        return '';
    }
    const zone = (z) => z === 'any' || ZONES.includes(z);
    if (!['permit', 'deny'].includes(action) || !['ip', 'icmp', 'tcp', 'udp'].includes(protocol) || !zone(from) || !zone(to)) {
        return '% Usage: firewall permit|deny ip|icmp|tcp|udp <from-zone> <to-zone> [port]';
    }
    const rule = {action, protocol, from, to, ...(port ? {port: Number(port)} : {})};
    dev.firewall = {enabled: true, ...dev.firewall};
    const others = (dev.firewall.rules || []).filter((r) => JSON.stringify(r) !== JSON.stringify(rule));
    dev.firewall.rules = negated ? others : [...others, rule];
    dev.connections.clear();
    return '';
}

/**
 * Run a global configuration command.
 *
 * @param {object} dev
 * @param {string[]} args without `no`
 * @param {boolean} negated
 * @returns {string|null} null when it is not a security command
 */
export function securityGlobal(dev, args, negated) {
    const words = args.map((a) => a.toLowerCase());
    const line = words.join(' ');
    if (words[0] === 'firewall') {
        return firewall(dev, args.slice(1), negated);
    }
    if (words[0] === 'ids') {
        dev.ids = {enabled: !negated};
        return '';
    }
    if (line.startsWith('ip dhcp snooping')) {
        dev.dhcpSnooping = {...dev.dhcpSnooping, enabled: !negated};
        return '';
    }
    if (line.startsWith('ip arp inspection binding')) {
        const [ip, mac] = [args[4], normalizeMac(args[5] || '')];
        if (parseIPv4(ip || '') === null || !mac) {
            return '% Usage: ip arp inspection binding <ip> <mac>';
        }
        dev.arpInspection = {enabled: true, ...dev.arpInspection};
        const others = (dev.arpInspection.bindings || []).filter((b) => b.ip !== ip);
        dev.arpInspection.bindings = negated ? others : [...others, {ip, mac}];
        return '';
    }
    if (line.startsWith('ip arp inspection')) {
        dev.arpInspection = {...dev.arpInspection, enabled: !negated};
        return '';
    }
    return null;
}

/**
 * Run an interface configuration command.
 *
 * @param {object} dev
 * @param {object} iface
 * @param {string[]} args without `no`
 * @param {boolean} negated
 * @returns {string|null} null when it is not a security command
 */
export function securityInterface(dev, iface, args, negated) {
    const line = args.join(' ').toLowerCase();
    if (line === 'ip dhcp snooping trust') {
        iface.dhcpTrust = !negated;
        return '';
    }
    if (line === 'ip arp inspection trust') {
        iface.arpTrust = !negated;
        return '';
    }
    if (line.startsWith('zone-member')) {
        const zone = (args[1] || '').toLowerCase();
        if (!negated && !ZONES.includes(zone)) {
            return `% Zone is one of: ${ZONES.join(', ')}`;
        }
        iface.zone = negated ? null : zone;
        dev.connections.clear();
        return '';
    }
    return null;
}

/**
 * Run a `show` command.
 *
 * @param {object} dev
 * @param {string[]} args words after `show`
 * @returns {string|null} null when it is not a security command
 */
export function securityShow(dev, args) {
    const line = args.join(' ').toLowerCase();
    const trusted = (key) => Array.from(dev.interfaces.values()).filter((i) => i[key]).map((i) => i.name).join(', ') || 'none';
    if (line === 'ip dhcp snooping' || line === 'ip dhcp snooping binding') {
        return [`DHCP snooping is ${dev.dhcpSnooping?.enabled ? 'enabled' : 'disabled'}`, `Trusted ports: ${trusted('dhcpTrust')}`,
            'IpAddress        MacAddress', ...Array.from(dev.snoopedBindings, ([ip, mac]) => `${ip.padEnd(17)}${mac}`)].join('\n');
    }
    if (line === 'ip arp inspection') {
        return [`ARP inspection is ${dev.arpInspection?.enabled ? 'enabled' : 'disabled'}`, `Trusted ports: ${trusted('arpTrust')}`,
            ...(dev.arpInspection?.bindings || []).map((b) => `static ${b.ip} ${b.mac}`)].join('\n');
    }
    if (line === 'firewall') {
        const zones = Array.from(dev.interfaces.values()).filter((i) => i.zone).map((i) => `${i.name}: ${i.zone}`);
        const rules = (dev.firewall?.rules || []).map((r) => `${r.action} ${r.protocol} ${r.from} ${r.to} ${r.port || ''}`.trim());
        return [`Firewall is ${dev.firewall?.enabled ? 'enabled' : 'disabled'}`, ...zones, 'Rules:', ...rules,
            `Dropped packets: ${dev.firewallDrops}`].join('\n');
    }
    if (line === 'ids') {
        return dev.idsAlerts.map((a) => `${a.time}ms ${a.text}`).join('\n') || 'No alerts.';
    }
    return null;
}

/**
 * Running configuration lines of the global security settings.
 *
 * @param {object} dev
 * @returns {string[]}
 */
export function securityConfig(dev) {
    return [
        ...(dev.dhcpSnooping?.enabled ? ['ip dhcp snooping'] : []),
        ...(dev.arpInspection?.enabled ? ['ip arp inspection'] : []),
        ...(dev.arpInspection?.bindings || []).map((b) => `ip arp inspection binding ${b.ip} ${b.mac}`),
        ...(dev.firewall?.enabled ? ['firewall enable'] : []),
        ...(dev.firewall?.rules || []).map((r) => `firewall ${r.action} ${r.protocol} ${r.from} ${r.to} ${r.port || ''}`.trim()),
        ...(dev.ids?.enabled ? ['ids enable'] : []),
    ];
}

/**
 * Running configuration lines of an interface.
 *
 * @param {object} iface
 * @returns {string[]}
 */
export function securityInterfaceConfig(iface) {
    return [
        ...(iface.dhcpTrust ? [' ip dhcp snooping trust'] : []),
        ...(iface.arpTrust ? [' ip arp inspection trust'] : []),
        ...(iface.zone ? [` zone-member ${iface.zone}`] : []),
    ];
}
