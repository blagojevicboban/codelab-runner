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
 * Generates authentic Cisco-like `show running-config` output directly from a Device model.
 *
 * @module     filter_netlab/cli/running_config-lazy
 * @copyright  2026 Boban Blagojevic
 * @license    http://www.gnu.org/copyleft/gpl.html GNU GPL v3 or later
 */

import {securityConfig, securityInterfaceConfig} from './ios_security-lazy.js';
import {n10InterfaceConfig} from './ios_n10-lazy.js';
import {n11GlobalConfig, n11InterfaceConfig} from './ios_n11-lazy.js';
import {n12GlobalConfig, n12InterfaceConfig} from './ios_n12-lazy.js';
import {n12bGlobalConfig, n12bInterfaceConfig} from './ios_n12b-lazy.js';
import {n12cGlobalConfig, n12cInterfaceConfig} from './ios_n12c-lazy.js';
import {n12dGlobalConfig, n12dInterfaceConfig} from './ios_n12d-lazy.js';
import {n13GlobalConfig} from './ios_n13-lazy.js';
import {n7GlobalConfig, n7InterfaceConfig, n7RouterConfig} from './ios_n7-lazy.js';
import {n9GlobalConfig, n9LineConfig} from './ios_n9-lazy.js';

/* eslint-disable complexity */
/**
 * Format an ACL address specifier back into Cisco IOS syntax.
 *
 * @param {string|object} spec
 * @returns {string}
 */
function formatAclAddr(spec) {
    if (!spec || spec === 'any') {
        return 'any';
    }
    if (typeof spec === 'string') {
        return `host ${spec}`;
    }
    if (!spec.wildcard || spec.wildcard === '0.0.0.0') {
        return `host ${spec.ip}`;
    }
    return `${spec.ip} ${spec.wildcard}`;
}

/**
 * One ACL rule as IOS writes it (`permit tcp any host 10.0.2.50 eq 80`).
 *
 * @param {string} type 'standard' or 'extended'
 * @param {object} rule
 * @returns {string}
 */
export function formatAclRule(type, rule) {
    if (type !== 'extended') {
        return `${rule.action} ${formatAclAddr(rule.src)}`;
    }
    const port = (spec) => (spec ? ` ${spec.op} ${spec.port}` : '');
    return `${rule.action} ${rule.protocol || 'ip'} ${formatAclAddr(rule.src)}${port(rule.srcPort)} `
        + `${formatAclAddr(rule.dst)}${port(rule.dstPort)}${rule.established ? ' established' : ''}`;
}

/**
 * Generate Cisco-like `show running-config` text for a Device.
 *
 * @param {object} dev Device instance
 * @returns {string}
 */
export function generateRunningConfig(dev) {
    const lines = [
        'Building configuration...',
        '',
        'Current configuration :',
        '!',
        ...(dev.servicePasswordEncryption ? ['service password-encryption'] : []),
        `hostname ${dev.hostname}`,
        '!',
    ];

    if (dev.enableSecret) {
        lines.push(`enable secret 5 $1$netlab$${dev.enableSecret.length}`);
    }
    if (dev.domainName) {
        lines.push(`ip domain-name ${dev.domainName}`);
    }
    if (dev.sshEnabled) {
        lines.push('ip ssh version 2');
    }
    for (const [uname, pwd] of Object.entries(dev.users || {})) {
        const shown = dev.servicePasswordEncryption ? `7 0822455D0A16` : pwd;
        lines.push(`username ${uname} secret ${shown}`);
    }
    lines.push(...securityConfig(dev));
    lines.push(...n7GlobalConfig(dev), ...n9GlobalConfig(dev));
    if (dev.syslogServer) {
        lines.push(`logging host ${dev.syslogServer}`);
    }
    if (dev.isSwitch() && dev.defaultGateway) {
        lines.push(`ip default-gateway ${dev.defaultGateway}`);
    }

    if (dev.ipRouting && dev.type === 'l3switch') {
        lines.push('ip routing');
    }
    if (dev.ipv6Routing && (dev.type === 'router' || dev.type === 'l3switch')) {
        lines.push('ipv6 unicast-routing');
    }

    // DHCP excluded addresses & pools.
    if (dev.dhcp?.enabled) {
        for (const ip of (dev.dhcp.excludedAddresses || [])) {
            lines.push(`ip dhcp excluded-address ${ip}`);
        }
        for (const pool of (dev.dhcp.pools || [])) {
            lines.push(`ip dhcp pool ${pool.name}`);
            if (pool.network && pool.mask) {
                lines.push(` network ${pool.network} ${pool.mask}`);
            }
            if (pool.defaultRouter) {
                lines.push(` default-router ${pool.defaultRouter}`);
            }
            if (pool.dnsServer) {
                lines.push(` dns-server ${pool.dnsServer}`);
            }
            lines.push('!');
        }
    }

    // STP priority.
    if (dev.isSwitch() && dev.stpPriority !== 32768) {
        lines.push(`spanning-tree vlan 1 priority ${dev.stpPriority}`);
        lines.push('!');
    }

    // VLAN database (non-default VLANs).
    if (dev.isSwitch() && dev.vlans.size > 1) {
        for (const v of dev.vlans.values()) {
            if (v.id === 1) {
                continue;
            }
            lines.push(`vlan ${v.id}`);
            if (v.name) {
                lines.push(` name ${v.name}`);
            }
        }
        lines.push('!');
    }

    // Interfaces.
    for (const iface of dev.interfaces.values()) {
        const hasConfig = Boolean(
            iface.ip || iface.ipv6 || iface.description || iface.mode === 'trunk'
            || (iface.mode === 'access' && iface.accessVlan !== 1)
            || iface.encapsulationVlan !== null || iface.aclIn || iface.aclOut
            || iface.natDirection || iface.helperAddress || iface.ospfCost !== null
            || iface.isSvi || iface.parentInterface || !iface.adminUp
            || iface.channelGroup || iface.hsrp?.virtualIp || iface.portSecurity?.enabled
            || iface.isTunnel || securityInterfaceConfig(iface).length || n7InterfaceConfig(iface).length
            || n10InterfaceConfig(iface).length || n11InterfaceConfig(iface).length
            || n12InterfaceConfig(iface).length || n12bInterfaceConfig(iface).length
            || n12cInterfaceConfig(iface).length || n12dInterfaceConfig(iface).length
        );
        if (!hasConfig && dev.isSwitch()) {
            continue;
        }
        lines.push(`interface ${iface.name}`);
        lines.push(...securityInterfaceConfig(iface));
        if (iface.description) {
            lines.push(` description ${iface.description}`);
        }
        if (iface.encapsulationVlan !== null) {
            lines.push(` encapsulation dot1Q ${iface.encapsulationVlan}`);
        }
        if (iface.mode === 'trunk') {
            if (!iface.dtp) {
                lines.push(' switchport mode trunk');
            }
            if (iface.nativeVlan && iface.nativeVlan !== 1) {
                lines.push(` switchport trunk native vlan ${iface.nativeVlan}`);
            }
            if (Array.isArray(iface.allowedVlans)) {
                lines.push(` switchport trunk allowed vlan ${iface.allowedVlans.join(',')}`);
            }
        } else if (iface.mode === 'access' && iface.accessVlan !== 1) {
            if (!iface.dtp) {
                lines.push(' switchport mode access');
            }
            lines.push(` switchport access vlan ${iface.accessVlan}`);
        }
        if (iface.channelGroup) {
            lines.push(` channel-group ${iface.channelGroup} mode active`);
        }
        if (iface.portSecurity?.enabled) {
            lines.push(' switchport port-security');
            if (iface.portSecurity.maximum !== 1) {
                lines.push(` switchport port-security maximum ${iface.portSecurity.maximum}`);
            }
            if (iface.portSecurity.sticky) {
                lines.push(' switchport port-security mac-address sticky');
            }
            if (iface.portSecurity.violation && iface.portSecurity.violation !== 'shutdown') {
                lines.push(` switchport port-security violation ${iface.portSecurity.violation}`);
            }
        }
        if (iface.ip && iface.mask) {
            lines.push(` ip address ${iface.ip} ${iface.mask}`);
        }
        if (iface.ipv6 && iface.ipv6Prefix) {
            lines.push(` ipv6 address ${iface.ipv6}/${iface.ipv6Prefix}`);
        }
        if (iface.isTunnel) {
            if (iface.tunnelSource) {
                lines.push(` tunnel source ${iface.tunnelSource}`);
            }
            if (iface.tunnelDestination) {
                lines.push(` tunnel destination ${iface.tunnelDestination}`);
            }
        }
        if (iface.hsrp?.virtualIp) {
            lines.push(` standby ${iface.hsrp.group} ip ${iface.hsrp.virtualIp}`);
            if (iface.hsrp.priority !== 100) {
                lines.push(` standby ${iface.hsrp.group} priority ${iface.hsrp.priority}`);
            }
            if (iface.hsrp.preempt) {
                lines.push(` standby ${iface.hsrp.group} preempt`);
            }
        }
        if (iface.helperAddress) {
            lines.push(` ip helper-address ${iface.helperAddress}`);
        }
        if (iface.natDirection) {
            lines.push(` ip nat ${iface.natDirection}`);
        }
        if (iface.aclIn) {
            lines.push(` ip access-group ${iface.aclIn} in`);
        }
        if (iface.aclOut) {
            lines.push(` ip access-group ${iface.aclOut} out`);
        }
        if (iface.ospfCost !== null) {
            lines.push(` ip ospf cost ${iface.ospfCost}`);
        }
        lines.push(...n7InterfaceConfig(iface), ...n10InterfaceConfig(iface), ...n11InterfaceConfig(iface));
        lines.push(...n12InterfaceConfig(iface), ...n12bInterfaceConfig(iface), ...n12cInterfaceConfig(iface),
            ...n12dInterfaceConfig(iface));
        if (!iface.adminUp) {
            lines.push(' shutdown');
        }
        lines.push('!');
    }

    // OSPFv2.
    if (dev.ospf && (dev.ospf.networks?.length > 0 || dev.ospf.routerId || n7RouterConfig(dev.ospf, 'ospf').length)) {
        lines.push(`router ospf ${dev.ospf.processId ?? 1}`);
        if (dev.ospf.routerId) {
            lines.push(` router-id ${dev.ospf.routerId}`);
        }
        for (const p of (dev.ospf.passiveInterfaces || [])) {
            lines.push(` passive-interface ${p}`);
        }
        for (const net of (dev.ospf.networks || [])) {
            lines.push(` network ${net.network} ${net.wildcard} area ${net.area}`);
        }
        lines.push(...n7RouterConfig(dev.ospf, 'ospf'));
        lines.push('!');
    }

    // EIGRP.
    if (dev.eigrp && Number(dev.eigrp.asNumber) > 0) {
        lines.push(`router eigrp ${dev.eigrp.asNumber}`);
        for (const net of (dev.eigrp.networks || [])) {
            lines.push(` network ${net.network || net}${net.wildcard ? ` ${net.wildcard}` : ''}`);
        }
        lines.push(...n7RouterConfig(dev.eigrp, 'eigrp'));
        lines.push('!');
    }

    // RIPv2.
    if (dev.rip) {
        lines.push('router rip');
        lines.push(` version ${dev.rip.version ?? 2}`);
        for (const net of (dev.rip.networks || [])) {
            lines.push(` network ${net}`);
        }
        lines.push(' no auto-summary');
        lines.push('!');
    }

    // External BGP (eBGP).
    if (dev.bgp) {
        lines.push(`router bgp ${dev.bgp.asNumber}`);
        for (const nb of (dev.bgp.neighbors || [])) {
            lines.push(` neighbor ${nb.ip} remote-as ${nb.remoteAs}`);
        }
        for (const net of (dev.bgp.networks || [])) {
            const maskPart = net.mask ? ` mask ${net.mask}` : '';
            lines.push(` network ${net.network}${maskPart}`);
        }
        lines.push('!');
    }

    // Static IPv4 & IPv6 routes.
    for (const r of dev.staticRoutes) {
        const target = r.nextHop ? r.nextHop : r.iface;
        lines.push(`ip route ${r.network} ${r.mask} ${target}`);
    }
    for (const r of dev.ipv6StaticRoutes) {
        const target = r.nextHop ? r.nextHop : r.iface;
        lines.push(`ipv6 route ${r.network}/${r.prefix} ${target}`);
    }
    lines.push(...n11GlobalConfig(dev), ...n12GlobalConfig(dev), ...n12bGlobalConfig(dev), ...n12cGlobalConfig(dev),
        ...n12dGlobalConfig(dev));
    lines.push(...n13GlobalConfig(dev));

    // NAT rules.
    if (dev.nat) {
        for (const s of (dev.nat.staticRules || [])) {
            lines.push(`ip nat inside source static ${s.insideLocal} ${s.insideGlobal}`);
        }
        for (const o of (dev.nat.overloadRules || [])) {
            lines.push(`ip nat inside source list ${o.aclId} interface ${o.interface}${o.overload !== false ? ' overload' : ''}`);
        }
    }

    // ACLs: numbered ones as `access-list N`, named ones as `ip access-list standard|extended NAME` blocks.
    for (const acl of dev.acls.values()) {
        const prefix = acl.named ? ' ' : `access-list ${acl.id} `;
        if (acl.named) {
            lines.push(`ip access-list ${acl.type} ${acl.id}`);
        }
        for (const rule of acl.rules) {
            lines.push(`${prefix}${formatAclRule(acl.type, rule)}`);
        }
        if (acl.named) {
            lines.push('!');
        }
    }

    if (dev.bannerMotd) {
        lines.push('!');
        lines.push(`banner motd ^C${dev.bannerMotd}^C`);
    }

    if (dev.lines) {
        lines.push('!');
        lines.push('line con 0');
        if (dev.lines.console?.password) {
            lines.push(` password ${dev.servicePasswordEncryption ? '7 0822455D0A16' : dev.lines.console.password}`);
        }
        if (dev.lines.console?.login) {
            lines.push(' login');
        }
        if (dev.lines.console?.loggingSync) {
            lines.push(' logging synchronous');
        }
        lines.push(...n9LineConfig(dev.lines.console));
        lines.push('line vty 0 4');
        if (dev.lines.vty?.password) {
            lines.push(` password ${dev.servicePasswordEncryption ? '7 0822455D0A16' : dev.lines.vty.password}`);
        }
        if (dev.lines.vty?.loginLocal) {
            lines.push(' login local');
        } else if (dev.lines.vty?.login) {
            lines.push(' login');
        }
        if (Array.isArray(dev.lines.vty?.transportInput) && dev.lines.vty.transportInput.length > 0) {
            lines.push(` transport input ${dev.lines.vty.transportInput.join(' ')}`);
        }
        lines.push(...n9LineConfig(dev.lines.vty));
    }

    lines.push('!');
    lines.push('end');
    return lines.join('\n');
}
