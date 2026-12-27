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
 * Network device, interface, MAC table, ARP table, and routing table models.
 *
 * @module     filter_netlab/engine/device-lazy
 * @copyright  2026 Boban Blagojevic
 * @license    http://www.gnu.org/copyleft/gpl.html GNU GPL v3 or later
 */

import {
    generateMac,
    maskToPrefix,
    networkAddress,
    normalizeMac,
    parseIPv4,
    prefixToMask,
    subnetInfo,
} from './ip-lazy.js';
/* eslint-disable no-bitwise, complexity, quote-props, max-len */
import {
    formatIPv6,
    ipv6PrefixMask,
    macToEui64,
    parseIPv6,
    parseIPv6CIDR,
} from './ipv6-lazy.js';
import {hypervisorPorts} from './virtualization-lazy.js';

/** Interface settings that are saved and restored as they are (set by the CLI or by a preset). */
const INTERFACE_SETTINGS = Object.freeze([
    'portfast', 'bpduGuard', 'guardRoot', 'linkType', 'dtp', 'nonegotiate', 'bandwidth', 'clockRate', 'ospfHello', 'ospfDead',
    'dhcpClient', 'ipv6Enabled', 'mtu', 'speedAuto', 'duplexAuto', 'cdpEnabled', 'encapsulation', 'pppAuth', 'pppPapSent',
    'ipv6Autoconfig', 'ipv6Dhcp', 'raSuppress', 'raManaged', 'raOther', 'dhcpv6Server', 'ipv6Ospf', 'ipv6Eigrp', 'policyRoute', 'stormControl', 'udldPort', 'cryptoMap', 'servicePolicy', 'voiceVlan', 'poe', 'vrf',
]);

/**
 * Copy the listed keys of a settings object that are present.
 *
 * @param {object} source
 * @param {string[]} keys
 * @returns {object}
 */
function pickDefined(source, keys) {
    return Object.fromEntries(keys.filter((k) => source[k] !== undefined).map((k) => [k, source[k]]));
}

/** Interface settings that are on by default: only the value false is saved. */
const INTERFACE_DEFAULT_TRUE = Object.freeze(['speedAuto', 'duplexAuto', 'cdpEnabled']);

/** Device settings saved and restored as they are (plain values, lists and objects). */
const DEVICE_SETTINGS = Object.freeze([
    'cdpRun', 'lldpRun', 'domainLookup', 'hosts', 'nameServers', 'ipClassless', 'ipv6Routing', 'httpServer',
    'httpsServer', 'bootSystem', 'clockBase', 'ntp', 'snmp', 'timestamps', 'logging', 'rsaKeys', 'aaa', 'ipSla',
    'ospfv3', 'eigrpv6', 'dhcpv6Pools', 'prefixLists', 'routeMaps', 'poeRequired', 'vtp', 'spanSessions', 'udld',
    'isakmpPolicies', 'isakmpKeys', 'transformSets', 'cryptoMaps', 'classMaps', 'policyMaps',
    'telephony', 'phone', 'wlans', 'printer', 'vrfs', 'igmpSnooping',
]);

export const DEVICE_TYPES = Object.freeze({
    PC: 'pc',
    LAPTOP: 'laptop',
    SMARTPHONE: 'smartphone',
    SERVER: 'server',
    HUB: 'hub',
    SWITCH: 'switch',
    L3SWITCH: 'l3switch',
    AP: 'ap',
    SNIFFER: 'sniffer',
    IPPHONE: 'ipphone',
    WLC: 'wlc',
    PRINTER: 'printer',
    ROUTER: 'router',
    CLOUD: 'cloud',
    HYPERVISOR: 'hypervisor',
    FIREWALL: 'firewall',
    ATTACKER: 'attacker',
});

export const CABLE_TYPES = Object.freeze({
    STRAIGHT: 'straight',
    CROSSOVER: 'crossover',
    FIBER: 'fiber',
    SERIAL: 'serial',
    CONSOLE: 'console',
    WIRELESS: 'wireless',
    VIRTUAL: 'virtual',
});

export const ADMIN_DISTANCE = Object.freeze({
    CONNECTED: 0,
    STATIC: 1,
    EIGRP: 90,
    OSPF: 110,
    RIP: 120,
    EBGP: 20,
});

export const HARDWARE_MODULES = Object.freeze({
    'HWIC-2T': {
        label: 'HWIC-2T (2x Serial WAN)',
        ports: (slot) => [
            {name: `Serial0/${slot}/0`, speed: 1.544, media: 'serial', adminUp: false},
            {name: `Serial0/${slot}/1`, speed: 1.544, media: 'serial', adminUp: false},
        ],
    },
    'HWIC-4ESW': {
        label: 'HWIC-4ESW (4x FastEthernet Switchport)',
        ports: (slot) => [
            {name: `FastEthernet0/${slot}/0`, speed: 100, media: 'copper', mode: 'access'},
            {name: `FastEthernet0/${slot}/1`, speed: 100, media: 'copper', mode: 'access'},
            {name: `FastEthernet0/${slot}/2`, speed: 100, media: 'copper', mode: 'access'},
            {name: `FastEthernet0/${slot}/3`, speed: 100, media: 'copper', mode: 'access'},
        ],
    },
    'GLC-SX-MMD': {
        label: 'GLC-SX-MMD (1x Gigabit Fiber SFP)',
        ports: (slot) => [
            {name: `GigabitEthernet0/${slot}/0`, speed: 1000, media: 'fiber', adminUp: false},
        ],
    },
    'WIC-1ENET': {
        label: 'WIC-1ENET (1x Copper Ethernet)',
        ports: (slot) => [
            {name: `FastEthernet0/${slot}/0`, speed: 100, media: 'copper', adminUp: false},
        ],
    },
});

export const DEVICE_MODELS = Object.freeze({
    router: {
        '2911': {
            label: 'Cisco 2911 (3x Gi, 2x Ser, 2 Slots)',
            slots: 2,
            allowedModules: ['HWIC-2T', 'HWIC-4ESW', 'GLC-SX-MMD', 'WIC-1ENET'],
            ports: [
                {name: 'GigabitEthernet0/0', speed: 1000, media: 'copper', adminUp: false},
                {name: 'GigabitEthernet0/1', speed: 1000, media: 'copper', adminUp: false},
                {name: 'GigabitEthernet0/2', speed: 1000, media: 'copper', adminUp: false},
                {name: 'Serial0/0/0', speed: 1.544, media: 'serial', adminUp: false},
                {name: 'Serial0/0/1', speed: 1.544, media: 'serial', adminUp: false},
            ],
        },
        '1941': {
            label: 'Cisco 1941 (2x Gi, 2 Slots)',
            slots: 2,
            allowedModules: ['HWIC-2T', 'HWIC-4ESW', 'GLC-SX-MMD', 'WIC-1ENET'],
            ports: [
                {name: 'GigabitEthernet0/0', speed: 1000, media: 'copper', adminUp: false},
                {name: 'GigabitEthernet0/1', speed: 1000, media: 'copper', adminUp: false},
            ],
        },
        '4321': {
            label: 'Cisco ISR 4321 (2x Gi, 1x Fiber, 2 Slots)',
            slots: 2,
            allowedModules: ['HWIC-2T', 'GLC-SX-MMD', 'WIC-1ENET'],
            ports: [
                {name: 'GigabitEthernet0/0', speed: 1000, media: 'copper', adminUp: false},
                {name: 'GigabitEthernet0/1', speed: 1000, media: 'copper', adminUp: false},
                {name: 'GigabitEthernet0/2', speed: 1000, media: 'fiber', adminUp: false},
            ],
        },
    },
    switch: {
        '2960-24TT': {
            label: 'Cisco 2960-24TT (24x Fa, 2x Gi, 1 SFP Slot)',
            slots: 1,
            allowedModules: ['GLC-SX-MMD'],
            ports: [
                ...Array.from({length: 24}, (_, i) => ({name: `FastEthernet0/${i + 1}`, speed: 100, media: 'copper', mode: 'access'})),
                {name: 'GigabitEthernet0/1', speed: 1000, media: 'copper', mode: 'access'},
                {name: 'GigabitEthernet0/2', speed: 1000, media: 'copper', mode: 'access'},
            ],
        },
    },
    l3switch: {
        '3560-24PS': {
            label: 'Cisco 3560-24PS (L3, 24x Fa, 2x Gi, 2 SFP Slots)',
            slots: 2,
            allowedModules: ['GLC-SX-MMD'],
            ports: [
                ...Array.from({length: 24}, (_, i) => ({name: `FastEthernet0/${i + 1}`, speed: 100, media: 'copper', mode: 'access'})),
                {name: 'GigabitEthernet0/1', speed: 1000, media: 'copper', mode: 'access'},
                {name: 'GigabitEthernet0/2', speed: 1000, media: 'copper', mode: 'access'},
            ],
        },
    },
});

const DEFAULT_PORTS = {
    attacker: [
        {name: 'FastEthernet0', speed: 1000, media: 'copper'},
        {name: 'Wireless0', speed: 54, media: 'wireless'},
    ],
    firewall: [
        {name: 'GigabitEthernet0/0', speed: 1000, media: 'copper', adminUp: true, zone: 'outside'},
        {name: 'GigabitEthernet0/1', speed: 1000, media: 'copper', adminUp: true, zone: 'inside'},
        {name: 'GigabitEthernet0/2', speed: 1000, media: 'copper', adminUp: true, zone: 'dmz'},
    ],
    hypervisor: hypervisorPorts(),
    pc: [{name: 'FastEthernet0', speed: 100, media: 'copper'}],
    laptop: [
        {name: 'FastEthernet0', speed: 100, media: 'copper'},
        {name: 'Wireless0', speed: 54, media: 'wireless'},
    ],
    smartphone: [{name: 'Wireless0', speed: 54, media: 'wireless'}],
    ipphone: [{name: 'FastEthernet0', speed: 100, media: 'copper'}],
    wlc: [{name: 'FastEthernet0', speed: 1000, media: 'copper'}],
    printer: [{name: 'FastEthernet0', speed: 100, media: 'copper'}],
    server: [{name: 'FastEthernet0', speed: 1000, media: 'copper'}],
    ap: [
        {name: 'GigabitEthernet0/0', speed: 1000, media: 'copper', mode: 'access'},
        {name: 'Wireless0', speed: 54, media: 'wireless', mode: 'access'},
    ],
    sniffer: [
        {name: 'FastEthernet0/1', speed: 1000, media: 'copper'},
        {name: 'FastEthernet0/2', speed: 1000, media: 'copper'},
    ],
    hub: Array.from({length: 6}, (_, i) => ({name: `FastEthernet0/${i + 1}`, speed: 100, media: 'copper'})),
    switch: [
        ...Array.from({length: 24}, (_, i) => ({name: `FastEthernet0/${i + 1}`, speed: 100, media: 'copper', mode: 'access'})),
        {name: 'GigabitEthernet0/1', speed: 1000, media: 'copper', mode: 'access'},
        {name: 'GigabitEthernet0/2', speed: 1000, media: 'copper', mode: 'access'},
    ],
    l3switch: [
        ...Array.from({length: 24}, (_, i) => ({name: `FastEthernet0/${i + 1}`, speed: 100, media: 'copper', mode: 'access'})),
        {name: 'GigabitEthernet0/1', speed: 1000, media: 'copper', mode: 'access'},
        {name: 'GigabitEthernet0/2', speed: 1000, media: 'copper', mode: 'access'},
    ],
    router: [
        {name: 'GigabitEthernet0/0', speed: 1000, media: 'copper', adminUp: false},
        {name: 'GigabitEthernet0/1', speed: 1000, media: 'copper', adminUp: false},
        {name: 'GigabitEthernet0/2', speed: 1000, media: 'copper', adminUp: false},
        {name: 'Serial0/0/0', speed: 1.544, media: 'serial', adminUp: false},
        {name: 'Serial0/0/1', speed: 1.544, media: 'serial', adminUp: false},
    ],
    cloud: [
        {name: 'GigabitEthernet0/0', speed: 1000, media: 'copper', adminUp: true},
        {name: 'GigabitEthernet0/1', speed: 1000, media: 'copper', adminUp: true},
    ],
};

let macSeedCounter = 1;

/**
 * Reset deterministic MAC generator counter (useful for tests).
 */
export function resetMacCounter() {
    macSeedCounter = 1;
}

/**
 * Normalize Cisco interface abbreviations (e.g. "g0/0", "gi0/0", "fa0/1", "eth0", "s0/0/0")
 * into canonical interface names for lookup.
 *
 * @param {string} name
 * @returns {string}
 */
export function canonicalInterfaceName(name) {
    if (typeof name !== 'string') {
        return '';
    }
    const trimmed = name.trim();
    const match = trimmed.match(/^([a-zA-Z]+)\s*([\d/.]+)$/);
    if (!match) {
        return trimmed;
    }
    const prefix = match[1].toLowerCase();
    const num = match[2];
    if (prefix === 'fa' || prefix === 'fast' || prefix === 'fastethernet' || prefix === 'f') {
        return `FastEthernet${num}`;
    }
    if (prefix === 'gi' || prefix === 'gig' || prefix === 'gigabitethernet' || prefix === 'g') {
        return `GigabitEthernet${num}`;
    }
    if (prefix === 'eth' || prefix === 'e' || prefix === 'ethernet') {
        return `FastEthernet${num}`;
    }
    if (prefix === 'se' || prefix === 'ser' || prefix === 'serial' || prefix === 's') {
        return `Serial${num}`;
    }
    if (prefix === 'vl' || prefix === 'vlan') {
        return `Vlan${num}`;
    }
    if (prefix === 'lo' || prefix === 'loopback') {
        return `Loopback${num}`;
    }
    if (prefix === 'tu' || prefix === 'tun' || prefix === 'tunnel') {
        return `Tunnel${num}`;
    }
    return trimmed;
}

/**
 * Represents a physical or logical (subinterface / SVI) network interface.
 */
export class NetworkInterface {
    /**
     * @param {object} opts
     */
    constructor(opts) {
        this.name = canonicalInterfaceName(opts.name);
        this.mac = opts.mac ? normalizeMac(opts.mac) : generateMac(macSeedCounter++);
        this.speed = opts.speed ?? 100;
        this.duplex = opts.duplex ?? 'full';
        this.media = opts.media ?? 'copper';
        this.adminUp = opts.adminUp !== undefined ? Boolean(opts.adminUp) : true;
        this.linkId = null;

        // L3 IPv4 configuration.
        this.ip = null;
        this.prefix = null;
        this.mask = null;
        if (opts.ip) {
            this.setIPv4(opts.ip, opts.mask ?? opts.prefix ?? 24);
        }

        // L2 Switchport configuration.
        this.mode = opts.mode ?? 'routed'; // 'routed' | 'access' | 'trunk'
        this.accessVlan = opts.accessVlan ?? 1;
        this.nativeVlan = opts.nativeVlan ?? 1;
        this.allowedVlans = opts.allowedVlans ?? 'all';
        this.stpState = opts.stpState ?? 'forwarding';
        this.stpRole = opts.stpRole ?? 'designated';
        this.description = opts.description ?? '';

        // Subinterface (Router-on-a-Stick) & SVI (L3 Switch) fields.
        this.parentInterface = null;
        this.encapsulationVlan = opts.encapsulationVlan ?? null;
        this.isSvi = false;
        this.sviVlan = null;

        const subMatch = this.name.match(/^(.+)\.(\d+)$/);
        if (subMatch) {
            this.parentInterface = subMatch[1];
            if (this.encapsulationVlan === null) {
                this.encapsulationVlan = Number(subMatch[2]);
            }
        }
        const sviMatch = this.name.match(/^Vlan(\d+)$/i);
        if (sviMatch) {
            this.isSvi = true;
            this.sviVlan = Number(sviMatch[1]);
            this.mode = 'routed';
        }

        // L3 CCNA features: ACL, NAT, DHCP Relay, OSPF cost, IPv6, HSRP, Port Security, EtherChannel.
        this.aclIn = opts.aclIn ? String(opts.aclIn) : null;
        this.aclOut = opts.aclOut ? String(opts.aclOut) : null;
        this.natDirection = opts.natDirection ?? null; // 'inside' | 'outside' | null
        this.zone = opts.zone || null; // Firewall zone: 'inside' | 'outside' | 'dmz' | null.
        this.dhcpTrust = Boolean(opts.dhcpTrust);
        this.arpTrust = Boolean(opts.arpTrust);
        this.helperAddress = opts.helperAddress ?? null;
        this.ospfCost = opts.ospfCost ?? null;
        this.channelGroup = opts.channelGroup ?? null;
        this.hsrp = opts.hsrp ? {
            group: opts.hsrp.group ?? 1,
            virtualIp: opts.hsrp.virtualIp || null,
            priority: opts.hsrp.priority ?? 100,
            preempt: Boolean(opts.hsrp.preempt),
            state: 'Init',
            virtualMac: null,
        } : null;
        this.vrrp = opts.vrrp ? {
            group: opts.vrrp.group ?? 1,
            virtualIp: opts.vrrp.virtualIp || null,
            priority: opts.vrrp.priority ?? 100,
            state: 'Init',
            virtualMac: null,
        } : null;
        // Bandwidth in kbit/s (the `bandwidth` command).
        this.bandwidth = opts.bandwidth ?? null;
        this.speedAuto = opts.speedAuto !== false;
        this.duplexAuto = opts.duplexAuto !== false;
        this.clockRate = opts.clockRate ?? null;
        // WAN: `encapsulation ppp` (null = HDLC), `ppp authentication chap|pap` and `ppp pap sent-username`.
        this.encapsulation = opts.encapsulation ?? null;
        this.pppAuth = opts.pppAuth ?? null;
        this.pppPapSent = opts.pppPapSent ?? null;
        // IPv6: DHCPv6 client/server, router advertisements and the routing protocols of the interface.
        this.ipv6Dhcp = Boolean(opts.ipv6Dhcp);
        this.raSuppress = Boolean(opts.raSuppress);
        this.raManaged = Boolean(opts.raManaged);
        this.raOther = Boolean(opts.raOther);
        this.dhcpv6Server = opts.dhcpv6Server ?? null;
        this.ipv6Ospf = opts.ipv6Ospf ?? null;
        this.ipv6Eigrp = opts.ipv6Eigrp ?? null;
        // Policy-based routing: `ip policy route-map <name>`.
        this.policyRoute = opts.policyRoute ?? null;
        // Storm control levels ({broadcast, multicast, unicast, action}) and UDLD (`normal`, `aggressive`, `disable`).
        this.stormControl = opts.stormControl ?? null;
        this.udldPort = opts.udldPort ?? null;
        // IPsec crypto map, QoS service policies ({input, output}), voice VLAN and PoE mode (`auto`, `never`, `static`).
        this.cryptoMap = opts.cryptoMap ?? null;
        this.servicePolicy = opts.servicePolicy ?? null;
        this.voiceVlan = opts.voiceVlan ?? null;
        this.poe = opts.poe ?? null;
        this.ospfHello = opts.ospfHello ?? null;
        this.ospfDead = opts.ospfDead ?? null;
        this.dhcpClient = Boolean(opts.dhcpClient);
        this.ipv6Enabled = Boolean(opts.ipv6Enabled);
        this.mtu = opts.mtu ?? null;
        this.guardRoot = Boolean(opts.guardRoot);
        this.linkType = opts.linkType ?? null;
        this.dtp = opts.dtp ?? null; // 'desirable' | 'auto' | null
        this.nonegotiate = Boolean(opts.nonegotiate);
        this.cdpEnabled = opts.cdpEnabled !== false;
        this.portfast = Boolean(opts.portfast);
        this.bpduGuard = Boolean(opts.bpduGuard);
        this.bpduErrDisabled = false;
        this.ipv6Autoconfig = Boolean(opts.ipv6Autoconfig);
        this.ipv6AclIn = opts.ipv6AclIn ? String(opts.ipv6AclIn) : null;
        this.ipv6AclOut = opts.ipv6AclOut ? String(opts.ipv6AclOut) : null;
        this.portSecurity = opts.portSecurity ? {
            enabled: opts.portSecurity.enabled !== false,
            maximum: opts.portSecurity.maximum ?? 1,
            sticky: Boolean(opts.portSecurity.sticky),
            violation: opts.portSecurity.violation || 'shutdown',
            allowedMacs: Array.isArray(opts.portSecurity.allowedMacs)
                ? opts.portSecurity.allowedMacs.map((m) => normalizeMac(m)).filter(Boolean)
                : [],
            errDisabled: Boolean(opts.portSecurity.errDisabled),
            violationCount: opts.portSecurity.violationCount ?? 0,
        } : null;

        // GRE Tunnel interface fields (e.g. Tunnel0).
        this.isTunnel = /^Tunnel\d+$/i.test(this.name);
        this.tunnelSource = opts.tunnelSource || null;
        this.tunnelDestination = opts.tunnelDestination || null;

        this.ipv6 = null;
        this.ipv6Prefix = null;
        this.ipv6LinkLocal = opts.ipv6LinkLocal
            ? formatIPv6(parseIPv6(opts.ipv6LinkLocal))
            : macToEui64(this.mac, 'fe80::');
        if (opts.ipv6) {
            this.setIPv6(opts.ipv6, opts.ipv6Prefix ?? 64);
        }
    }

    /**
     * Configure IPv6 global unicast address on this interface.
     * Accepts either ("2001:db8::1/64") or ("2001:db8::1", 64).
     *
     * @param {string|null} ip6
     * @param {number} [prefix=64]
     */
    setIPv6(ip6, prefix = 64) {
        if (!ip6) {
            this.ipv6 = null;
            this.ipv6Prefix = null;
            return;
        }
        const cidr = ip6.includes('/') ? parseIPv6CIDR(ip6) : parseIPv6CIDR(`${ip6}/${prefix}`);
        if (!cidr) {
            throw new Error(`Invalid IPv6 configuration: ${ip6} / ${prefix}`);
        }
        this.ipv6 = cidr.ip;
        this.ipv6Prefix = cidr.prefix;
    }

    /**
     * Configure IPv4 address and mask/prefix on this interface.
     *
     * @param {string|null} ip
     * @param {string|number} [maskOrPrefix]
     */
    setIPv4(ip, maskOrPrefix) {
        if (!ip) {
            this.ip = null;
            this.prefix = null;
            this.mask = null;
            return;
        }
        const info = subnetInfo(ip, maskOrPrefix);
        if (!info) {
            throw new Error(`Invalid IPv4 configuration: ${ip} / ${maskOrPrefix}`);
        }
        this.ip = info.ip;
        this.prefix = info.prefix;
        this.mask = info.mask;
    }

    /**
     * Serialize interface configuration.
     *
     * @returns {object}
     */
    toJSON() {
        const out = {
            name: this.name,
            mac: this.mac,
            adminUp: this.adminUp,
        };
        if (this.ip) {
            out.ip = this.ip;
            out.mask = this.mask;
        }
        if (this.mode !== 'routed') {
            out.mode = this.mode;
            out.accessVlan = this.accessVlan;
            if (this.mode === 'trunk') {
                out.nativeVlan = this.nativeVlan;
                out.allowedVlans = this.allowedVlans;
            }
        }
        if (this.description) {
            out.description = this.description;
        }
        if (this.encapsulationVlan !== null) {
            out.encapsulationVlan = this.encapsulationVlan;
        }
        if (this.aclIn) {
            out.aclIn = this.aclIn;
        }
        if (this.aclOut) {
            out.aclOut = this.aclOut;
        }
        if (this.natDirection) {
            out.natDirection = this.natDirection;
        }
        ['zone', 'dhcpTrust', 'arpTrust'].forEach((key) => {
            if (this[key]) {
                out[key] = this[key];
            }
        });
        if (this.helperAddress) {
            out.helperAddress = this.helperAddress;
        }
        if (this.ospfCost !== null) {
            out.ospfCost = this.ospfCost;
        }
        if (this.ipv6) {
            out.ipv6 = `${this.ipv6}/${this.ipv6Prefix}`;
        }
        if (this.channelGroup !== null) {
            out.channelGroup = this.channelGroup;
        }
        if (this.hsrp) {
            out.hsrp = {
                group: this.hsrp.group,
                virtualIp: this.hsrp.virtualIp,
                priority: this.hsrp.priority,
                preempt: this.hsrp.preempt,
            };
        }
        if (this.portSecurity) {
            out.portSecurity = {
                enabled: this.portSecurity.enabled,
                maximum: this.portSecurity.maximum,
                sticky: this.portSecurity.sticky,
                violation: this.portSecurity.violation,
                allowedMacs: [...this.portSecurity.allowedMacs],
            };
        }
        if (this.isTunnel) {
            out.tunnelSource = this.tunnelSource;
            out.tunnelDestination = this.tunnelDestination;
        }
        for (const key of INTERFACE_SETTINGS) {
            const value = this[key];
            const isDefault = INTERFACE_DEFAULT_TRUE.includes(key) ? value === true : (value === null || value === false);
            if (!isDefault) {
                out[key] = this[key];
            }
        }
        if (!this.speedAuto) {
            out.speed = this.speed;
        }
        if (!this.duplexAuto) {
            out.duplex = this.duplex;
        }
        return out;
    }
}

/**
 * Base network device (PC, Laptop, Server, Hub, Switch, L3Switch, Router, Cloud).
 */
export class Device {
    /**
     * @param {object} opts
     */
    constructor(opts) {
        this.id = opts.id;
        this.hostname = opts.hostname || opts.id;
        this.type = opts.type || DEVICE_TYPES.PC;
        const typeModels = DEVICE_MODELS[this.type] || null;
        const defaultModels = {router: '2911', switch: '2960-24TT', l3switch: '3560-24PS'};
        const defaultModel = defaultModels[this.type] || (typeModels ? Object.keys(typeModels)[0] : null);
        this.model = opts.model || defaultModel;
        const modelDef = (typeModels && this.model && typeModels[this.model]) ? typeModels[this.model] : null;
        this.slotCount = modelDef ? modelDef.slots : 0;
        this.modules = {};
        this.x = opts.x ?? 0;
        this.y = opts.y ?? 0;
        this.locked = Boolean(opts.locked);
        this.poweredOn = opts.poweredOn !== undefined ? Boolean(opts.poweredOn) : true;

        // Device-level L3 settings.
        this.defaultGateway = opts.defaultGateway || null;
        this.dnsServer = opts.dnsServer || null;
        this.ipRouting = opts.ipRouting !== undefined
            ? Boolean(opts.ipRouting)
            : [DEVICE_TYPES.ROUTER, DEVICE_TYPES.CLOUD, DEVICE_TYPES.HYPERVISOR, DEVICE_TYPES.FIREWALL].includes(this.type);
        /** @type {object|null} Settings of a virtual machine or container: {host, mode, network, kind, forwards}. */
        this.vm = opts.vm ? JSON.parse(JSON.stringify(opts.vm)) : null;
        const setting = (value) => (value ? JSON.parse(JSON.stringify(value)) : null);
        this.dhcpSnooping = setting(opts.dhcpSnooping);
        this.arpInspection = setting(opts.arpInspection);
        this.firewall = setting(opts.firewall)
            || (this.type === DEVICE_TYPES.FIREWALL ? {enabled: true, rules: []} : null);
        this.ids = setting(opts.ids);
        this.forwardProxy = setting(opts.forwardProxy);
        /** @type {string|null} Address and port of the forward proxy a client uses. */
        this.proxy = opts.proxy || null;
        this.synCookies = Boolean(opts.synCookies);
        this.synBacklog = opts.synBacklog ?? 64;

        // Interfaces.
        this.interfaces = new Map();
        const portDefs = opts.ports || (modelDef ? modelDef.ports : null) || DEFAULT_PORTS[this.type] || DEFAULT_PORTS.pc;
        for (const def of portDefs) {
            const iface = new NetworkInterface(def);
            this.interfaces.set(iface.name, iface);
        }

        // Restore installed hardware modules (slots 1..slotCount).
        if (opts.modules && typeof opts.modules === 'object') {
            this.restoreModules(opts.modules);
        }

        // Apply any explicit interface overrides from opts.interfaces.
        if (opts.interfaces) {
            const entries = Array.isArray(opts.interfaces)
                ? opts.interfaces
                : Object.entries(opts.interfaces).map(([name, cfg]) => ({name, ...cfg}));
            for (const cfg of entries) {
                const canon = canonicalInterfaceName(cfg.name);
                const existing = this.interfaces.get(canon);
                if (existing) {
                    if (cfg.mac) {
                        existing.mac = normalizeMac(cfg.mac);
                    }
                    if (cfg.adminUp !== undefined) {
                        existing.adminUp = Boolean(cfg.adminUp);
                    }
                    if (cfg.ip) {
                        existing.setIPv4(cfg.ip, cfg.mask ?? cfg.prefix ?? 24);
                    }
                    if (cfg.mode) {
                        existing.mode = cfg.mode;
                    }
                    if (cfg.accessVlan !== undefined) {
                        existing.accessVlan = cfg.accessVlan;
                    }
                    if (cfg.nativeVlan !== undefined) {
                        existing.nativeVlan = cfg.nativeVlan;
                    }
                    if (cfg.allowedVlans !== undefined) {
                        existing.allowedVlans = cfg.allowedVlans;
                    }
                    if (cfg.description !== undefined) {
                        existing.description = cfg.description;
                    }
                    if (cfg.encapsulationVlan !== undefined) {
                        existing.encapsulationVlan = cfg.encapsulationVlan;
                    }
                    if (cfg.aclIn !== undefined) {
                        existing.aclIn = cfg.aclIn ? String(cfg.aclIn) : null;
                    }
                    if (cfg.aclOut !== undefined) {
                        existing.aclOut = cfg.aclOut ? String(cfg.aclOut) : null;
                    }
                    if (cfg.natDirection !== undefined) {
                        existing.natDirection = cfg.natDirection;
                    }
                    ['zone', 'dhcpTrust', 'arpTrust'].forEach((key) => {
                        if (cfg[key] !== undefined) {
                            existing[key] = cfg[key];
                        }
                    });
                    if (cfg.helperAddress !== undefined) {
                        existing.helperAddress = cfg.helperAddress;
                    }
                    if (cfg.ospfCost !== undefined) {
                        existing.ospfCost = cfg.ospfCost;
                    }
                    if (cfg.ipv6 !== undefined) {
                        existing.setIPv6(cfg.ipv6, cfg.ipv6Prefix ?? 64);
                    }
                    if (cfg.channelGroup !== undefined) {
                        existing.channelGroup = cfg.channelGroup;
                    }
                    if (cfg.hsrp !== undefined) {
                        existing.hsrp = cfg.hsrp ? {
                            group: cfg.hsrp.group ?? 1,
                            virtualIp: cfg.hsrp.virtualIp || null,
                            priority: cfg.hsrp.priority ?? 100,
                            preempt: Boolean(cfg.hsrp.preempt),
                            state: 'Init',
                            virtualMac: null,
                        } : null;
                    }
                    if (cfg.vrrp !== undefined) {
                        existing.vrrp = cfg.vrrp ? {
                            group: cfg.vrrp.group ?? 1,
                            virtualIp: cfg.vrrp.virtualIp || null,
                            priority: cfg.vrrp.priority ?? 100,
                            state: 'Init',
                            virtualMac: null,
                        } : null;
                    }
                    Object.assign(existing, pickDefined(cfg, [...INTERFACE_SETTINGS, 'speed', 'duplex']));
                    if (cfg.ipv6Autoconfig !== undefined) {
                        existing.ipv6Autoconfig = Boolean(cfg.ipv6Autoconfig);
                    }
                    if (cfg.portSecurity !== undefined) {
                        existing.portSecurity = cfg.portSecurity ? {
                            enabled: cfg.portSecurity.enabled !== false,
                            maximum: cfg.portSecurity.maximum ?? 1,
                            sticky: Boolean(cfg.portSecurity.sticky),
                            violation: cfg.portSecurity.violation || 'shutdown',
                            allowedMacs: Array.isArray(cfg.portSecurity.allowedMacs)
                                ? cfg.portSecurity.allowedMacs.map((m) => normalizeMac(m)).filter(Boolean)
                                : [],
                            errDisabled: Boolean(cfg.portSecurity.errDisabled),
                            violationCount: cfg.portSecurity.violationCount ?? 0,
                        } : null;
                    }
                } else {
                    const created = new NetworkInterface(cfg);
                    this.interfaces.set(created.name, created);
                }
            }
        }

        // Runtime tables.
        /** @type {Map<string, {mac: string, iface: string, expiresAt: number}>} */
        this.arpTable = new Map();
        /** @type {Map<string, {mac: string, iface: string, expiresAt: number}>} */
        this.ndpTable = new Map();
        /** @type {Map<string, {iface: string, vlan: number, expiresAt: number}>} */
        this.macTable = new Map();
        /** @type {Array<object>} Static routes configured by user/CLI. */
        this.staticRoutes = [];
        /** @type {Array<object>} Dynamic routes (OSPF etc.). */
        this.dynamicRoutes = [];
        /** @type {Map<string, Array<{frame: object, outIface: string}>>} Packets waiting for ARP resolution. */
        this.arpQueue = new Map();
        /** @type {Map<string, Array<{frame: object, outIface: string}>>} Packets waiting for NDP resolution. */
        this.ndpQueue = new Map();

        // VLAN database (switches & L3 switches).
        this.vlans = new Map([[1, {id: 1, name: 'default'}]]);
        if (Array.isArray(opts.vlans)) {
            for (const v of opts.vlans) {
                const vid = typeof v === 'number' ? v : Number(v.id);
                const vname = typeof v === 'number' ? `VLAN${String(vid).padStart(4, '0')}` : (v.name || `VLAN${vid}`);
                this.vlans.set(vid, {id: vid, name: vname});
            }
        }

        // STP settings.
        this.stpEnabled = opts.stpEnabled !== undefined ? Boolean(opts.stpEnabled) : true;
        this.stpMode = opts.stpMode || 'pvst'; // 'pvst' | 'rapid-pvst'
        this.stpPriority = opts.stpPriority ?? 32768;
        this.bridgeMac = opts.bridgeMac ? normalizeMac(opts.bridgeMac) : null;
        this.stpStatus = null;
        this.cdpNeighbors = [];
        this.lldpNeighbors = [];

        // EIGRP configuration & runtime neighbors.
        this.eigrp = opts.eigrp ? {
            asNumber: Number(opts.eigrp.asNumber),
            networks: Array.isArray(opts.eigrp.networks) ? opts.eigrp.networks.map((n) => (typeof n === 'string' ? {network: n} : {...n})) : [],
            redistribute: Array.isArray(opts.eigrp.redistribute) ? [...opts.eigrp.redistribute] : [],
            ...JSON.parse(JSON.stringify({...opts.eigrp, networks: undefined, redistribute: undefined})),
        } : null;
        this.eigrpNeighbors = [];

        // OSPFv3 & IPv6 dynamic routes / ACLs.
        this.ospfv3 = opts.ospfv3 ? {processId: opts.ospfv3.processId ?? 1} : null;
        this.ipv6DynamicRoutes = [];
        this.ipv6Acls = new Map();
        if (opts.ipv6Acls) {
            const list = Array.isArray(opts.ipv6Acls)
                ? opts.ipv6Acls
                : Object.entries(opts.ipv6Acls).map(([id, a]) => ({id, ...a}));
            for (const a of list) {
                this.ipv6Acls.set(String(a.id), {id: String(a.id), rules: Array.isArray(a.rules) ? [...a.rules] : []});
            }
        }

        // OSPFv2 configuration & runtime neighbors.
        this.ospf = opts.ospf ? {
            processId: opts.ospf.processId ?? 1,
            routerId: opts.ospf.routerId || null,
            referenceBandwidth: opts.ospf.referenceBandwidth ?? 100,
            networks: Array.isArray(opts.ospf.networks) ? opts.ospf.networks.map((n) => ({...n})) : [],
            passiveInterfaces: Array.isArray(opts.ospf.passiveInterfaces) ? [...opts.ospf.passiveInterfaces] : [],
            // Options set by the CLI: redistribute, defaultOriginate, areaTypes, maximumPaths, distance, ...
            ...JSON.parse(JSON.stringify({...opts.ospf, networks: undefined, passiveInterfaces: undefined,
                effectiveRouterId: undefined, isAbr: undefined})),
        } : null;
        this.ospfNeighbors = [];

        // ACLs: Map<aclId, {id, type, rules}>.
        this.acls = new Map();
        if (opts.acls) {
            const aclList = Array.isArray(opts.acls)
                ? opts.acls
                : Object.entries(opts.acls).map(([id, a]) => ({id, ...a}));
            for (const a of aclList) {
                const key = String(a.id);
                this.acls.set(key, {
                    id: key,
                    type: a.type || (Number(key) >= 100 ? 'extended' : 'standard'),
                    rules: Array.isArray(a.rules) ? a.rules.map((r) => ({hits: 0, ...r})) : [],
                    implicitDenyHits: 0,
                    named: !/^\d+$/.test(key),
                });
            }
        }

        // NAT / PAT configuration & active translations.
        this.nat = opts.nat ? {
            staticRules: Array.isArray(opts.nat.staticRules) ? opts.nat.staticRules.map((r) => ({...r})) : [],
            overloadRules: Array.isArray(opts.nat.overloadRules) ? opts.nat.overloadRules.map((r) => ({...r})) : [],
        } : null;
        this.natTable = [];

        // Application Services (DHCP, DNS, HTTP).
        this.dhcp = opts.dhcp ? {
            enabled: opts.dhcp.enabled !== false,
            excludedAddresses: Array.isArray(opts.dhcp.excludedAddresses) ? [...opts.dhcp.excludedAddresses] : [],
            pools: Array.isArray(opts.dhcp.pools) ? opts.dhcp.pools.map((p) => ({leases: {}, ...p})) : [],
            reservations: Array.isArray(opts.dhcp.reservations) ? opts.dhcp.reservations.map((r) => ({...r})) : [],
        } : null;
        this.dns = opts.dns ? {
            enabled: opts.dns.enabled !== false,
            records: Array.isArray(opts.dns.records) ? opts.dns.records.map((r) => ({...r})) : [],
            recursion: Boolean(opts.dns.recursion),
            rootHints: Array.isArray(opts.dns.rootHints) ? [...opts.dns.rootHints] : [],
        } : null;
        this.http = opts.http ? {
            ...JSON.parse(JSON.stringify(opts.http)),
            enabled: opts.http.enabled !== false,
            pages: opts.http.pages ? {...opts.http.pages} : {'/': '<h1>NetLab Web Server</h1>'},
            files: opts.http.files ? {...opts.http.files} : {},
            log: Array.isArray(opts.http.log) ? [...opts.http.log] : [],
        } : null;

        // IPv6 routing settings.
        this.ipv6Routing = opts.ipv6Routing !== undefined
            ? Boolean(opts.ipv6Routing)
            : (this.type === DEVICE_TYPES.ROUTER || this.type === DEVICE_TYPES.CLOUD);
        this.ipv6DefaultGateway = opts.ipv6DefaultGateway || null;
        this.ipv6StaticRoutes = [];
        if (Array.isArray(opts.ipv6StaticRoutes)) {
            for (const r of opts.ipv6StaticRoutes) {
                this.addIPv6StaticRoute(r.network, r.prefix, r.nextHop ?? null, r.iface ?? null);
            }
        }

        // Wireless (AP / Laptop / Smartphone) and SSH / Device Security settings.
        this.wireless = opts.wireless ? {
            ssid: opts.wireless.ssid || '',
            security: opts.wireless.security || 'open', // 'open' | 'wep' | 'wpa2'
            ...(opts.wireless.mode ? {mode: opts.wireless.mode} : {}),
            ...(opts.wireless.controller ? {controller: opts.wireless.controller} : {}),
            ...(opts.wireless.hidden ? {hidden: true} : {}),
            ...(opts.wireless.macFilter?.length ? {macFilter: [...opts.wireless.macFilter]} : {}),
            passphrase: opts.wireless.passphrase || '',
            associatedAp: null,
        } : null;
        for (const key of DEVICE_SETTINGS) {
            if (opts[key] !== undefined) {
                this[key] = JSON.parse(JSON.stringify(opts[key]));
            }
        }
        this.sshEnabled = Boolean(opts.sshEnabled);
        this.enableSecret = opts.enableSecret || null;
        this.users = opts.users ? {...opts.users} : {};
        this.domainName = opts.domainName || null;
        this.bannerMotd = opts.bannerMotd || null;
        this.servicePasswordEncryption = Boolean(opts.servicePasswordEncryption);
        this.lines = opts.lines ? JSON.parse(JSON.stringify(opts.lines)) : {
            console: {password: null, login: false, loggingSync: false},
            vty: {password: null, login: false, loginLocal: false, transportInput: ['ssh'], loggingSync: false},
        };
        this.startupConfig = opts.startupConfig ? JSON.parse(JSON.stringify(opts.startupConfig)) : null;

        // RIPv2, eBGP, Syslog, TFTP, Mail, and Sniffer capture state.
        this.rip = opts.rip ? {
            version: opts.rip.version ?? 2,
            networks: Array.isArray(opts.rip.networks) ? [...opts.rip.networks] : [],
        } : null;
        this.bgp = opts.bgp ? {
            asNumber: Number(opts.bgp.asNumber),
            neighbors: Array.isArray(opts.bgp.neighbors) ? opts.bgp.neighbors.map((n) => ({...n})) : [],
            networks: Array.isArray(opts.bgp.networks) ? opts.bgp.networks.map((n) => ({...n})) : [],
        } : null;
        this.bgpPeers = [];
        this.syslogServer = opts.syslogServer || null;
        this.syslogEnabled = Boolean(opts.syslogEnabled);
        this.syslogLogs = [];
        this.tftp = opts.tftp ? {
            enabled: opts.tftp.enabled !== false,
            files: opts.tftp.files ? {...opts.tftp.files} : {},
        } : null;
        this.mail = opts.mail ? {
            enabled: opts.mail.enabled !== false,
            domain: opts.mail.domain || 'netlab.local',
            mailboxes: opts.mail.mailboxes ? JSON.parse(JSON.stringify(opts.mail.mailboxes)) : {},
        } : null;
        this.ftp = opts.ftp ? {
            enabled: opts.ftp.enabled !== false,
            anonymous: Boolean(opts.ftp.anonymous),
            users: {...(opts.ftp.users || {})},
            files: {...(opts.ftp.files || {})},
        } : null;
        // Runtime state of the services.
        this.openPorts = new Set();
        /** Runtime state of the defences and of an attack; never saved. */
        this.snoopedBindings = new Map();
        this.idsAlerts = [];
        this.idsMemory = {arp: new Map(), ports: new Map(), syns: new Map(), seen: new Set()};
        this.connections = new Set();
        this.firewallDrops = 0;
        this.halfOpen = 0;
        this.mitm = false;
        this.dnsCache = new Map();
        this.dnsLog = [];
        this.dhcpLog = [];
        this.proxyTurns = new Map();
        this.capturedPackets = [];

        if (Array.isArray(opts.staticRoutes)) {
            for (const r of opts.staticRoutes) {
                this.addStaticRoute(r.network, r.mask ?? r.prefix, r.nextHop ?? null, r.iface ?? null, r.ad ?? ADMIN_DISTANCE.STATIC);
            }
        }
    }

    /**
     * Look up an interface by canonical or abbreviated Cisco name.
     *
     * @param {string} name
     * @returns {NetworkInterface|null}
     */
    getInterface(name) {
        const canon = canonicalInterfaceName(name);
        return this.interfaces.get(canon) || null;
    }

    /**
     * Check if this device owns the given IPv4 address on any up interface.
     *
     * @param {string} ip
     * @param {function} isLinkUpFn
     * @returns {NetworkInterface|null}
     */
    findInterfaceByIp(ip, isLinkUpFn = null) {
        for (const iface of this.interfaces.values()) {
            if (iface.ip === ip && iface.adminUp && (!isLinkUpFn || isLinkUpFn(this, iface))) {
                return iface;
            }
        }
        return null;
    }

    /**
     * Return true if this device is an end-host (PC, Laptop, Server).
     *
     * @returns {boolean}
     */
    isHost() {
        return this.type === DEVICE_TYPES.PC
            || this.type === DEVICE_TYPES.LAPTOP
            || this.type === DEVICE_TYPES.SMARTPHONE
            || this.type === DEVICE_TYPES.SERVER
            || this.type === DEVICE_TYPES.IPPHONE
            || this.type === DEVICE_TYPES.WLC
            || this.type === DEVICE_TYPES.PRINTER
            || this.type === DEVICE_TYPES.ATTACKER;
    }

    /**
     * Return true if this device acts as an L2 switch (or wireless AP bridge).
     *
     * @returns {boolean}
     */
    isSwitch() {
        return this.type === DEVICE_TYPES.SWITCH
            || this.type === DEVICE_TYPES.L3SWITCH
            || this.type === DEVICE_TYPES.HYPERVISOR
            || this.type === DEVICE_TYPES.AP;
    }

    /**
     * Add a static IPv4 route.
     *
     * @param {string} network
     * @param {string|number} maskOrPrefix
     * @param {string|null} nextHop
     * @param {string|null} [iface=null]
     * @param {number} [ad=1]
     */
    addStaticRoute(network, maskOrPrefix, nextHop = null, iface = null, ad = ADMIN_DISTANCE.STATIC) {
        const prefix = typeof maskOrPrefix === 'number' ? maskOrPrefix : maskToPrefix(maskOrPrefix);
        if (prefix === null) {
            throw new Error(`Invalid route mask: ${maskOrPrefix}`);
        }
        const net = networkAddress(network, prefix);
        if (net === null) {
            throw new Error(`Invalid route network: ${network}`);
        }
        const canonIface = iface ? canonicalInterfaceName(iface) : null;
        // Replace duplicate static route if same network/prefix/nextHop.
        this.staticRoutes = this.staticRoutes.filter(
            (r) => !(r.network === net && r.prefix === prefix && r.nextHop === nextHop && r.iface === canonIface)
        );
        this.staticRoutes.push({
            type: 'S',
            network: net,
            prefix,
            mask: prefixToMask(prefix),
            nextHop,
            iface: canonIface,
            ad,
            metric: 0,
        });
    }

    /**
     * Remove a static route.
     *
     * @param {string} network
     * @param {string|number} maskOrPrefix
     * @param {string|null} [nextHop=null]
     */
    removeStaticRoute(network, maskOrPrefix, nextHop = null) {
        const prefix = typeof maskOrPrefix === 'number' ? maskOrPrefix : maskToPrefix(maskOrPrefix);
        const net = networkAddress(network, prefix);
        this.staticRoutes = this.staticRoutes.filter(
            (r) => !(r.network === net && r.prefix === prefix && (nextHop === null || r.nextHop === nextHop))
        );
    }

    /**
     * Build the effective IPv4 routing table (Connected + Static + Dynamic).
     *
     * @param {function} [isLinkUpFn]
     * @returns {Array<object>}
     */
    getRoutingTable(isLinkUpFn = null) {
        const routes = [];

        // 1. Directly connected routes from active interfaces with IPv4 configured.
        for (const iface of this.interfaces.values()) {
            if (!iface.ip || !iface.adminUp) {
                continue;
            }
            if (isLinkUpFn && !isLinkUpFn(this, iface)) {
                continue;
            }
            const info = subnetInfo(iface.ip, iface.prefix);
            if (!info) {
                continue;
            }
            routes.push({
                type: 'C',
                network: info.network,
                prefix: info.prefix,
                mask: info.mask,
                nextHop: null,
                iface: iface.name,
                ad: ADMIN_DISTANCE.CONNECTED,
                metric: 0,
            });
        }

        // 2. Host default gateway acts as a 0.0.0.0/0 static route.
        if ((this.isHost() || this.type === DEVICE_TYPES.HYPERVISOR) && this.defaultGateway) {
            routes.push({
                type: 'S*',
                network: '0.0.0.0',
                prefix: 0,
                mask: '0.0.0.0',
                nextHop: this.defaultGateway,
                iface: null,
                ad: ADMIN_DISTANCE.STATIC,
                metric: 0,
            });
        }

        // 3. Configured static routes.
        for (const r of this.staticRoutes) {
            routes.push({...r});
        }

        // 4. Dynamic routes (e.g. OSPF).
        for (const r of this.dynamicRoutes) {
            routes.push({...r});
        }

        return routes;
    }

    /**
     * Perform Longest Prefix Match (LPM) lookup for a destination IPv4 address.
     * Resolves recursive next-hop to an egress interface when needed.
     *
     * @param {string} dstIp
     * @param {function} [isLinkUpFn]
     * @param {number} [depth=0]
     * @returns {{route: object, outIface: string, nextHopIp: string}|null}
     */
    lookupRoute(dstIp, isLinkUpFn = null, depth = 0) {
        if (depth > 5) {
            return null;
        }
        const dstInt = parseIPv4(dstIp);
        if (dstInt === null) {
            return null;
        }

        const routes = this.getRoutingTable(isLinkUpFn);
        let best = null;

        for (const route of routes) {
            const info = subnetInfo(route.network, route.prefix);
            if (!info) {
                continue;
            }
            if (((dstInt & info.maskInt) >>> 0) !== info.networkInt) {
                continue;
            }
            if (!best) {
                best = route;
            } else if (route.prefix > best.prefix) {
                best = route;
            } else if (route.prefix === best.prefix) {
                if (route.ad < best.ad || (route.ad === best.ad && route.metric < best.metric)) {
                    best = route;
                }
            }
        }

        if (!best) {
            return null;
        }

        // Directly connected route: egress interface is known, nextHop is dstIp itself.
        if (best.type === 'C') {
            return {
                route: best,
                outIface: best.iface,
                nextHopIp: dstIp,
            };
        }

        // Route specifies egress interface directly.
        if (best.iface) {
            const ifaceObj = this.getInterface(best.iface);
            if (!ifaceObj || !ifaceObj.adminUp || (isLinkUpFn && !isLinkUpFn(this, ifaceObj))) {
                return null;
            }
            return {
                route: best,
                outIface: ifaceObj.name,
                nextHopIp: best.nextHop || dstIp,
            };
        }

        // Recursive lookup on nextHop to find egress interface.
        if (best.nextHop) {
            const resolved = this.lookupRoute(best.nextHop, isLinkUpFn, depth + 1);
            if (!resolved) {
                return null;
            }
            return {
                route: best,
                outIface: resolved.outIface,
                nextHopIp: best.nextHop,
            };
        }

        return null;
    }

    /**
     * Learn or refresh an ARP entry.
     *
     * @param {string} ip
     * @param {string} mac
     * @param {string} ifaceName
     * @param {number} now
     * @param {number} [ttlMs=300000]
     */
    learnArp(ip, mac, ifaceName, now, ttlMs = 300000) {
        this.arpTable.set(ip, {
            mac: normalizeMac(mac),
            iface: ifaceName,
            expiresAt: now + ttlMs,
        });
    }

    /**
     * Look up a non-expired ARP entry.
     *
     * @param {string} ip
     * @param {number} now
     * @returns {{mac: string, iface: string, expiresAt: number}|null}
     */
    lookupArp(ip, now) {
        const entry = this.arpTable.get(ip);
        if (!entry) {
            return null;
        }
        if (entry.expiresAt < now) {
            this.arpTable.delete(ip);
            return null;
        }
        return entry;
    }

    /**
     * Learn or refresh a MAC address table (CAM) entry on a switch.
     *
     * @param {string} mac
     * @param {string} ifaceName
     * @param {number} vlan
     * @param {number} now
     * @param {number} [ttlMs=300000]
     */
    learnMac(mac, ifaceName, vlan, now, ttlMs = 300000) {
        const key = `${vlan}:${normalizeMac(mac)}`;
        this.macTable.set(key, {
            mac: normalizeMac(mac),
            iface: ifaceName,
            vlan,
            expiresAt: now + ttlMs,
        });
    }

    /**
     * Look up a MAC address table entry for a given VLAN.
     *
     * @param {string} mac
     * @param {number} vlan
     * @param {number} now
     * @returns {{mac: string, iface: string, vlan: number, expiresAt: number}|null}
     */
    lookupMac(mac, vlan, now) {
        const key = `${vlan}:${normalizeMac(mac)}`;
        const entry = this.macTable.get(key);
        if (!entry) {
            return null;
        }
        if (entry.expiresAt < now) {
            this.macTable.delete(key);
            return null;
        }
        return entry;
    }

    /**
     * Add or update an ACL rule on this device.
     *
     * @param {string|number} aclId
     * @param {'standard'|'extended'} type
     * @param {object} rule
     */
    addAclRule(aclId, type, rule) {
        const key = String(aclId);
        if (!this.acls.has(key)) {
            this.acls.set(key, {id: key, type, rules: [], implicitDenyHits: 0, named: !/^\d+$/.test(key)});
        }
        this.acls.get(key).rules.push({hits: 0, ...rule});
    }

    /**
     * Check whether a VLAN ID is allowed on a trunk interface.
     *
     * @param {NetworkInterface} iface
     * @param {number} vlanId
     * @returns {boolean}
     */
    isVlanAllowedOnTrunk(iface, vlanId) {
        if (iface.allowedVlans === 'all' || !iface.allowedVlans) {
            return true;
        }
        if (Array.isArray(iface.allowedVlans)) {
            return iface.allowedVlans.includes(vlanId);
        }
        return true;
    }

    /**
     * Add a static IPv6 route.
     *
     * @param {string} network
     * @param {number} prefix
     * @param {string|null} nextHop
     * @param {string|null} [iface=null]
     */
    addIPv6StaticRoute(network, prefix, nextHop = null, iface = null) {
        const parsed = network.includes('/') ? parseIPv6CIDR(network) : parseIPv6CIDR(`${network}/${prefix}`);
        if (!parsed) {
            throw new Error(`Invalid IPv6 route: ${network}/${prefix}`);
        }
        this.ipv6StaticRoutes.push({
            type: 'S',
            network: parsed.network,
            prefix: parsed.prefix,
            nextHop: nextHop ? formatIPv6(parseIPv6(nextHop)) : null,
            iface: iface ? canonicalInterfaceName(iface) : null,
            ad: ADMIN_DISTANCE.STATIC,
        });
    }

    /**
     * Find an active interface owning the given IPv6 (GUA or Link-Local) address.
     *
     * @param {string} ip6
     * @param {function} [isLinkUpFn]
     * @returns {NetworkInterface|null}
     */
    findInterfaceByIPv6(ip6, isLinkUpFn = null) {
        const target = parseIPv6(ip6);
        if (target === null) {
            return null;
        }
        const norm = formatIPv6(target);
        for (const iface of this.interfaces.values()) {
            if (!iface.adminUp || (isLinkUpFn && !isLinkUpFn(this, iface))) {
                continue;
            }
            if (iface.ipv6 === norm || iface.ipv6LinkLocal === norm) {
                return iface;
            }
        }
        return null;
    }

    /**
     * Longest Prefix Match IPv6 routing table lookup.
     *
     * @param {string} dstIp6
     * @param {function} [isLinkUpFn]
     * @param {number} [depth=0]
     * @returns {{route: object, outIface: string, nextHopIp: string}|null}
     */
    lookupIPv6Route(dstIp6, isLinkUpFn = null, depth = 0) {
        if (depth > 5) {
            return null;
        }
        const dstBig = parseIPv6(dstIp6);
        if (dstBig === null) {
            return null;
        }
        const normDst = formatIPv6(dstBig);
        const routes = [];

        for (const iface of this.interfaces.values()) {
            if (!iface.adminUp || (isLinkUpFn && !isLinkUpFn(this, iface))) {
                continue;
            }
            if (iface.ipv6) {
                const cidr = parseIPv6CIDR(`${iface.ipv6}/${iface.ipv6Prefix}`);
                if (cidr) {
                    routes.push({
                        type: 'C',
                        network: cidr.network,
                        networkBig: cidr.networkBig,
                        prefix: cidr.prefix,
                        nextHop: null,
                        iface: iface.name,
                        ad: ADMIN_DISTANCE.CONNECTED,
                    });
                }
            }
        }

        if (this.isHost() && this.ipv6DefaultGateway) {
            routes.push({
                type: 'S*',
                network: '::',
                networkBig: 0n,
                prefix: 0,
                nextHop: formatIPv6(parseIPv6(this.ipv6DefaultGateway)),
                iface: null,
                ad: ADMIN_DISTANCE.STATIC,
            });
        }

        for (const r of this.ipv6StaticRoutes) {
            routes.push({
                ...r,
                networkBig: parseIPv6(r.network),
            });
        }
        for (const r of (this.ipv6DynamicRoutes || [])) {
            routes.push({
                ...r,
                networkBig: r.networkBig ?? parseIPv6(r.network),
            });
        }

        let best = null;
        for (const r of routes) {
            const mask = ipv6PrefixMask(r.prefix);
            if ((dstBig & mask) !== r.networkBig) {
                continue;
            }
            if (!best || r.prefix > best.prefix || (r.prefix === best.prefix && r.ad < best.ad)) {
                best = r;
            }
        }

        if (!best) {
            return null;
        }
        if (best.type === 'C') {
            return {route: best, outIface: best.iface, nextHopIp: normDst};
        }
        if (best.iface) {
            return {route: best, outIface: best.iface, nextHopIp: best.nextHop || normDst};
        }
        if (best.nextHop) {
            const resolved = this.lookupIPv6Route(best.nextHop, isLinkUpFn, depth + 1);
            if (!resolved) {
                return null;
            }
            return {route: best, outIface: resolved.outIface, nextHopIp: best.nextHop};
        }
        return null;
    }

    /**
     * Learn an IPv6 Neighbor Discovery (NDP) entry.
     *
     * @param {string} ip6
     * @param {string} mac
     * @param {string} ifaceName
     * @param {number} now
     * @param {number} [ttlMs=300000]
     */
    learnNdp(ip6, mac, ifaceName, now, ttlMs = 300000) {
        const parsed = parseIPv6(ip6);
        if (parsed === null) {
            return;
        }
        this.ndpTable.set(formatIPv6(parsed), {
            mac: normalizeMac(mac),
            iface: ifaceName,
            expiresAt: now + ttlMs,
        });
    }

    /**
     * Look up a non-expired IPv6 NDP entry.
     *
     * @param {string} ip6
     * @param {number} now
     * @returns {{mac: string, iface: string, expiresAt: number}|null}
     */
    lookupNdp(ip6, now) {
        const parsed = parseIPv6(ip6);
        if (parsed === null) {
            return null;
        }
        const key = formatIPv6(parsed);
        const entry = this.ndpTable.get(key);
        if (!entry) {
            return null;
        }
        if (entry.expiresAt < now) {
            this.ndpTable.delete(key);
            return null;
        }
        return entry;
    }

    /**
     * Restore installed hardware expansion modules from serialized JSON.
     *
     * @param {object} modulesMap
     */
    restoreModules(modulesMap) {
        for (const [slotKey, modName] of Object.entries(modulesMap)) {
            const mod = HARDWARE_MODULES[modName];
            if (!mod) {
                continue;
            }
            const slotNum = Number(slotKey);
            this.modules[slotNum] = modName;
            for (const pdef of mod.ports(slotNum)) {
                const canon = canonicalInterfaceName(pdef.name);
                if (!this.interfaces.has(canon)) {
                    this.interfaces.set(canon, new NetworkInterface(pdef));
                }
            }
        }
    }

    /**
     * Install a hardware expansion module into a slot (device must be powered OFF, like Packet Tracer).
     *
     * @param {number} slotNum 1-based slot index
     * @param {string} moduleName Key in HARDWARE_MODULES
     * @returns {{ok: boolean, error?: string, addedPorts?: string[]}}
     */
    installModule(slotNum, moduleName) {
        if (this.poweredOn) {
            return {ok: false, error: 'Cannot install module while device is powered ON. Power off first.'};
        }
        const mod = HARDWARE_MODULES[moduleName];
        if (!mod) {
            return {ok: false, error: `Unknown module: ${moduleName}`};
        }
        if (slotNum < 1 || slotNum > Math.max(this.slotCount, 2)) {
            return {ok: false, error: `Invalid slot ${slotNum}`};
        }
        if (this.modules[slotNum]) {
            this.removeModule(slotNum);
        }
        this.modules[slotNum] = moduleName;
        const addedPorts = [];
        for (const pdef of mod.ports(slotNum)) {
            const iface = new NetworkInterface(pdef);
            this.interfaces.set(iface.name, iface);
            addedPorts.push(iface.name);
        }
        return {ok: true, addedPorts};
    }

    /**
     * Remove a hardware expansion module from a slot (device must be powered OFF).
     *
     * @param {number} slotNum
     * @returns {{ok: boolean, error?: string}}
     */
    removeModule(slotNum) {
        if (this.poweredOn) {
            return {ok: false, error: 'Cannot remove module while device is powered ON. Power off first.'};
        }
        const modName = this.modules[slotNum];
        if (!modName) {
            return {ok: true};
        }
        const mod = HARDWARE_MODULES[modName];
        if (mod) {
            for (const pdef of mod.ports(slotNum)) {
                const canon = canonicalInterfaceName(pdef.name);
                const iface = this.interfaces.get(canon);
                if (iface && iface.linkId) {
                    return {ok: false, error: `Disconnect cable from ${canon} before removing module.`};
                }
                this.interfaces.delete(canon);
            }
        }
        delete this.modules[slotNum];
        return {ok: true};
    }

    /**
     * Serialize device state into netlab/v1 JSON format.
     *
     * @returns {object}
     */
    toJSON() {
        const out = {
            id: this.id,
            hostname: this.hostname,
            type: this.type,
            ...(this.model ? {model: this.model} : {}),
            ...(Object.keys(this.modules).length > 0 ? {modules: {...this.modules}} : {}),
            x: this.x,
            y: this.y,
            locked: this.locked,
            poweredOn: this.poweredOn,
            interfaces: Array.from(this.interfaces.values()).map((i) => i.toJSON()),
        };
        if (this.defaultGateway) {
            out.defaultGateway = this.defaultGateway;
        }
        if (this.dnsServer) {
            out.dnsServer = this.dnsServer;
        }
        if (this.staticRoutes.length > 0) {
            out.staticRoutes = this.staticRoutes.map((r) => ({
                network: r.network,
                mask: r.mask,
                nextHop: r.nextHop,
                iface: r.iface,
                ad: r.ad,
            }));
        }
        if (this.vlans.size > 1) {
            out.vlans = Array.from(this.vlans.values());
        }
        if (this.stpPriority !== 32768) {
            out.stpPriority = this.stpPriority;
        }
        if (this.ospf) {
            out.ospf = {...this.ospf};
        }
        if (this.acls.size > 0) {
            out.acls = Array.from(this.acls.values());
        }
        if (this.nat) {
            // Rules of a hypervisor are rebuilt from its guests.
            const own = (list) => (list || []).filter((r) => !r.auto);
            const nat = {...this.nat, staticRules: own(this.nat.staticRules), overloadRules: own(this.nat.overloadRules)};
            if (this.type !== DEVICE_TYPES.HYPERVISOR || nat.staticRules.length || nat.overloadRules.length) {
                out.nat = nat;
            }
        }
        if (this.vm) {
            out.vm = JSON.parse(JSON.stringify(this.vm));
        }
        ['dhcpSnooping', 'arpInspection', 'firewall', 'ids', 'forwardProxy', 'proxy'].forEach((key) => {
            if (this[key]) {
                out[key] = JSON.parse(JSON.stringify(this[key]));
            }
        });
        if (this.synCookies) {
            out.synCookies = true;
        }
        if (this.synBacklog !== 64) {
            out.synBacklog = this.synBacklog;
        }
        if (this.dhcp) {
            out.dhcp = {...this.dhcp};
        }
        if (this.dns) {
            out.dns = {...this.dns};
        }
        if (this.http) {
            out.http = {...this.http};
        }
        if (this.ipv6DefaultGateway) {
            out.ipv6DefaultGateway = this.ipv6DefaultGateway;
        }
        if (this.ipv6StaticRoutes.length > 0) {
            out.ipv6StaticRoutes = this.ipv6StaticRoutes.map((r) => ({
                network: r.network,
                prefix: r.prefix,
                nextHop: r.nextHop,
                iface: r.iface,
            }));
        }
        if (this.wireless) {
            out.wireless = {
                ssid: this.wireless.ssid,
                security: this.wireless.security,
                passphrase: this.wireless.passphrase,
                ...(this.wireless.mode ? {mode: this.wireless.mode} : {}),
                ...(this.wireless.controller ? {controller: this.wireless.controller} : {}),
                ...(this.wireless.hidden ? {hidden: true} : {}),
                ...(this.wireless.macFilter?.length ? {macFilter: [...this.wireless.macFilter]} : {}),
            };
        }
        if (this.sshEnabled) {
            out.sshEnabled = true;
        }
        if (this.enableSecret) {
            out.enableSecret = this.enableSecret;
        }
        if (Object.keys(this.users).length > 0) {
            out.users = {...this.users};
        }
        if (this.domainName) {
            out.domainName = this.domainName;
        }
        if (this.bannerMotd) {
            out.bannerMotd = this.bannerMotd;
        }
        if (this.servicePasswordEncryption) {
            out.servicePasswordEncryption = true;
        }
        if (this.lines && (this.lines.console?.password || this.lines.console?.login
            || this.lines.vty?.password || this.lines.vty?.login || this.lines.vty?.loginLocal
            || this.lines.vty?.accessClass || this.lines.vty?.execTimeout || this.lines.vty?.loginAuthentication
            || this.lines.console?.execTimeout)) {
            out.lines = JSON.parse(JSON.stringify(this.lines));
        }
        if (this.startupConfig) {
            out.startupConfig = JSON.parse(JSON.stringify(this.startupConfig));
        }
        if (this.eigrp) {
            out.eigrp = JSON.parse(JSON.stringify(this.eigrp));
        }
        for (const key of DEVICE_SETTINGS) {
            if (this[key] !== undefined) {
                out[key] = JSON.parse(JSON.stringify(this[key]));
            }
        }
        if (this.rip) {
            out.rip = {...this.rip};
        }
        if (this.bgp) {
            out.bgp = {...this.bgp};
        }
        if (this.syslogServer) {
            out.syslogServer = this.syslogServer;
        }
        if (this.syslogEnabled) {
            out.syslogEnabled = true;
        }
        if (this.tftp) {
            out.tftp = {...this.tftp};
        }
        if (this.mail) {
            out.mail = {...this.mail};
        }
        if (this.ftp) {
            out.ftp = {...this.ftp};
        }
        return out;
    }
}
