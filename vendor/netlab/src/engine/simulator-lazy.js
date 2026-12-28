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
 * Discrete-event network simulator (full CCNA stack: L1–L7, VLAN/802.1Q, STP,
 * Router-on-a-Stick, L3 SVI, OSPFv2, NAT/PAT, ACL, DHCP+Relay, DNS, HTTP/TCP, IPv6/NDP).
 *
 * @module     filter_netlab/engine/simulator-lazy
 * @copyright  2026 Boban Blagojevic
 * @license    http://www.gnu.org/copyleft/gpl.html GNU GPL v3 or later
 */

/* eslint-disable complexity */
import {convergeVirtualization, isolationReason} from './virtualization-lazy.js';
import {firewallDenies, isBlocked, observe, switchGuard} from './protocols/security-lazy.js';
import {convergeWireless} from './wireless-lazy.js';
import {resolveDnsRecord} from './protocols/dns-lazy.js';
import {effectiveCable, linkFault} from './cabling-lazy.js';
import {BROADCAST_IP, BROADCAST_MAC, parseIPv4} from './ip-lazy.js';
import {formatIPv6, parseIPv6} from './ipv6-lazy.js';
import {
    cloneFrame,
    createArpFrame,
    createIPv4Frame,
    createIcmpFrame,
    createIcmpv6Frame,
    createTcpFrame,
    createUdpFrame,
} from './packet-lazy.js';
import {CABLE_TYPES, DEVICE_TYPES, Device, canonicalInterfaceName} from './device-lazy.js';
import {convergePpp, serialProtocol} from './ppp-lazy.js';
import {convergePolicy, policyRoute} from './protocols/policy-lazy.js';
import {cryptoOutbound, poeStarved, qosCount} from './protocols/wanfx-lazy.js';
import {convergeUdld, convergeVtp, spanCopy, stormGuard} from './protocols/switchfx-lazy.js';
import {convergeDhcpv6, convergeIPv6Routing} from './protocols/ipv6_n11-lazy.js';
import {convergeStp} from './protocols/stp-lazy.js';
import {convergeOspf} from './protocols/ospf-lazy.js';
import {convergeHsrp} from './protocols/hsrp-lazy.js';
import {voiceVlanOf, accessPermits, phoneTag} from './protocols/voice-lazy.js';
import {convergeBgp, convergeRip} from './protocols/rip_bgp-lazy.js';
import {
    convergeBpduGuard,
    convergeDtp,
    convergeCdpLldp,
    convergeEigrp,
    convergeIPv6Ext,
    convergeOspfExt,
    convergeVrrp,
} from './protocols/ccna_ext-lazy.js';
import {convergeDiagnostics, observeTrace} from './diagnostics-lazy.js';
import {evaluateAcl} from './protocols/acl-lazy.js';
import {translateInsideToOutside, translateOutsideToInside} from './protocols/nat-lazy.js';
import {allocateDhcpLease} from './protocols/services-lazy.js';
import {handleDnsQuery, handleDnsResponse} from './protocols/dns-lazy.js';
import {proxyTarget, serveHttp, STATUS_TEXT} from './protocols/web-lazy.js';
import {ftpData, listens, serveApp} from './protocols/apps-lazy.js';
import {capacityOf, queueLoad} from './loadtest-lazy.js';

/**
 * The first hop redundancy entry (HSRP Active or VRRP Master) that owns the virtual gateway on an interface.
 *
 * @param {object} iface
 * @returns {?object}
 */
function activeGateway(iface) {
    if (iface.hsrp?.state === 'Active') {
        return iface.hsrp;
    }
    return iface.vrrp?.state === 'Master' ? iface.vrrp : null;
}

const HOST_OR_ROUTER_TYPES = new Set([
    DEVICE_TYPES.PC,
    DEVICE_TYPES.LAPTOP,
    DEVICE_TYPES.SERVER,
    DEVICE_TYPES.ROUTER,
    DEVICE_TYPES.CLOUD,
    DEVICE_TYPES.FIREWALL,
    DEVICE_TYPES.ATTACKER,
]);

const SWITCH_OR_HUB_TYPES = new Set([
    DEVICE_TYPES.HUB,
    DEVICE_TYPES.SWITCH,
    DEVICE_TYPES.L3SWITCH,
]);

/**
 * Check whether a cable type is valid between two device types and interfaces in strict cabling mode.
 *
 * @param {Device} devA
 * @param {object} ifaceA
 * @param {Device} devB
 * @param {object} ifaceB
 * @param {string} cable
 * @returns {{valid: boolean, reason: string|null}}
 */
export function validateCable(devA, ifaceA, devB, ifaceB, cable) {
    if (ifaceA.media === 'serial' || ifaceB.media === 'serial') {
        if (ifaceA.media !== 'serial' || ifaceB.media !== 'serial') {
            return {valid: false, reason: 'Cannot connect a serial port to a non-serial port'};
        }
        if (cable !== CABLE_TYPES.SERIAL) {
            return {valid: false, reason: 'Serial interfaces require a serial cable'};
        }
        return {valid: true, reason: null};
    }

    if (cable === CABLE_TYPES.SERIAL) {
        return {valid: false, reason: 'Serial cable can only connect serial interfaces'};
    }
    if (cable === CABLE_TYPES.FIBER) {
        return {valid: true, reason: null};
    }
    if (cable === CABLE_TYPES.CONSOLE) {
        return {valid: false, reason: 'Console cable does not carry Ethernet data traffic'};
    }

    const aIsEndpoint = HOST_OR_ROUTER_TYPES.has(devA.type);
    const bIsEndpoint = HOST_OR_ROUTER_TYPES.has(devB.type);
    const aIsSwitch = SWITCH_OR_HUB_TYPES.has(devA.type);
    const bIsSwitch = SWITCH_OR_HUB_TYPES.has(devB.type);

    const sameGroup = (aIsEndpoint && bIsEndpoint) || (aIsSwitch && bIsSwitch);
    if (sameGroup && cable !== CABLE_TYPES.CROSSOVER) {
        return {valid: false, reason: 'Like devices require a crossover cable (strict cabling enabled)'};
    }
    if (!sameGroup && cable !== CABLE_TYPES.STRAIGHT) {
        return {valid: false, reason: 'Unlike devices require a straight-through cable (strict cabling enabled)'};
    }
    return {valid: true, reason: null};
}

/**
 * Main discrete-event network simulator.
 */
export class NetworkSimulator {
    /**
     * @param {object} [options]
     */
    constructor(options = {}) {
        this.settings = {
            strictCabling: Boolean(options.strictCabling),
            linkLatencyMs: options.linkLatencyMs ?? 1,
            maxEvents: options.maxEvents ?? 3000,
            ...(options.hideCalculator ? {hideCalculator: true} : {}),
        };
        /** @type {Map<string, Device>} */
        this.devices = new Map();
        /** @type {Array<{id: string, x: number, y: number, text: string}>} */
        this.notes = Array.isArray(options.notes) ? options.notes.map((n) => ({...n})) : [];
        /** @type {Map<string, object>} */
        this.links = new Map();
        this.zones = Array.isArray(options.zones) ? [...options.zones] : [];

        // Discrete-event clock & queue.
        this.now = 0;
        this.eventSeq = 0;
        this.linkSeq = 0;
        this.ephemeralPortSeq = 49152;
        /** @type {Array<object>} */
        this.eventQueue = [];
        /** @type {Array<object>} Ordered trace of all simulation events for UI & grading. */
        this.trace = [];
        /** @type {Array<object>} Received ICMP/ICMPv6 responses for ping/traceroute. */
        this.icmpInbox = [];
        /** @type {Array<object>} Received App responses (DHCP, DNS, HTTP). */
        this.appInbox = [];
        /** @type {Map<string, object>} Recursive lookups of resolvers, by the flow of the pending query. */
        this.dnsJobs = new Map();
        /** @type {Map<string, object>} Requests a reverse proxy is waiting for, by the flow towards the upstream. */
        this.proxyJobs = new Map();
        /** @type {Set<string>} DHCP exchanges whose offer was already accepted. */
        this.dhcpAccepted = new Set();
        this.flowSeq = 0;
        /** @type {Map<string, object>} Probes of an attacker, whose answers are recorded and not continued. */
        this.scans = new Map();
    }

    /**
     * Add a device to the topology.
     *
     * @param {Device|object} deviceOrSpec
     * @returns {Device}
     */
    addDevice(deviceOrSpec) {
        const device = deviceOrSpec instanceof Device ? deviceOrSpec : new Device(deviceOrSpec);
        if (this.devices.has(device.id)) {
            throw new Error(`Device already exists: ${device.id}`);
        }
        this.devices.set(device.id, device);
        return device;
    }

    /**
     * Get a device by ID.
     *
     * @param {string} id
     * @returns {Device|null}
     */
    getDevice(id) {
        return this.devices.get(id) || null;
    }

    /**
     * Remove a device and all its attached links.
     *
     * @param {string} id
     */
    removeDevice(id) {
        for (const [linkId, link] of this.links.entries()) {
            if (link.a.deviceId === id || link.b.deviceId === id) {
                this.disconnect(linkId);
            }
        }
        this.devices.delete(id);
    }

    /**
     * The next free cable ID (L1, L2, ...): cables loaded from a saved topology already have some of them.
     *
     * @returns {string}
     */
    nextLinkId() {
        do {
            this.linkSeq++;
        } while (this.links.has(`L${this.linkSeq}`));
        return `L${this.linkSeq}`;
    }

    /**
     * Connect two device interfaces with a cable.
     *
     * @param {string} devAId
     * @param {string} ifaceAName
     * @param {string} devBId
     * @param {string} ifaceBName
     * @param {string} [cable='straight']
     * @param {object} [opts]
     * @returns {object}
     */
    connect(devAId, ifaceAName, devBId, ifaceBName, cable = CABLE_TYPES.STRAIGHT, opts = {}) {
        const devA = this.getDevice(devAId);
        const devB = this.getDevice(devBId);
        if (!devA || !devB) {
            throw new Error(`Cannot connect unknown device(s): ${devAId}, ${devBId}`);
        }
        const ifaceA = devA.getInterface(ifaceAName);
        const ifaceB = devB.getInterface(ifaceBName);
        if (!ifaceA || !ifaceB) {
            throw new Error(`Cannot connect unknown interface(s): ${devAId}:${ifaceAName}, ${devBId}:${ifaceBName}`);
        }
        if (ifaceA.linkId || ifaceB.linkId) {
            throw new Error(`Interface already connected: ${devAId}:${ifaceA.name} or ${devBId}:${ifaceB.name}`);
        }

        const linkId = opts.id || this.nextLinkId();
        const link = {
            id: linkId,
            a: {deviceId: devA.id, iface: ifaceA.name},
            b: {deviceId: devB.id, iface: ifaceB.name},
            cable,
            locked: Boolean(opts.locked),
            latencyMs: opts.latencyMs ?? this.settings.linkLatencyMs,
            wiring: opts.wiring ? JSON.parse(JSON.stringify(opts.wiring)) : null,
            media: opts.media ? {...opts.media} : null,
            ...(opts.unidirectional ? {unidirectional: true} : {}),
        };
        ifaceA.linkId = linkId;
        ifaceB.linkId = linkId;
        this.links.set(linkId, link);
        return link;
    }

    /**
     * Disconnect a link by ID.
     *
     * @param {string} linkId
     */
    disconnect(linkId) {
        const link = this.links.get(linkId);
        if (!link) {
            return;
        }
        const devA = this.getDevice(link.a.deviceId);
        const devB = this.getDevice(link.b.deviceId);
        if (devA) {
            const ifaceA = devA.getInterface(link.a.iface);
            if (ifaceA) {
                ifaceA.linkId = null;
            }
        }
        if (devB) {
            const ifaceB = devB.getInterface(link.b.iface);
            if (ifaceB) {
                ifaceB.linkId = null;
            }
        }
        this.links.delete(linkId);
    }

    /**
     * Run control-plane convergence for Wireless associations, STP, OSPFv2, and HSRP.
     *
     * @returns {{stp: object, hsrp: Array<object>}}
     */
    converge() {
        convergeWireless(this);
        convergeVirtualization(this);
        convergeDtp(this);
        convergeBpduGuard(this);
        const stp = convergeStp(this);
        convergeOspf(this);
        convergeOspfExt(this);
        convergeEigrp(this);
        convergeRip(this);
        convergeBgp(this);
        convergeIPv6Ext(this);
        convergeDhcpv6(this);
        convergeIPv6Routing(this);
        convergeCdpLldp(this);
        const hsrp = convergeHsrp(this);
        const vrrp = convergeVrrp(this);
        convergePolicy(this);
        convergeUdld(this);
        convergeVtp(this);
        convergePpp(this);
        convergeDiagnostics(this);
        return {stp, hsrp, vrrp};
    }

    /**
     * Check whether a physical, subinterface, or SVI interface is operationally UP.
     *
     * @param {Device} device
     * @param {object} iface
     * @param {boolean} [physicalOnly] Ignore the line protocol of serial links (HDLC/PPP)
     * @returns {boolean}
     */
    isLinkUp(device, iface, physicalOnly = false) {
        if (!device.poweredOn || !iface.adminUp || iface.portSecurity?.errDisabled || iface.bpduErrDisabled
            || iface.stormErrDisabled || iface.udldErrDisabled) {
            return false;
        }
        // Router-on-a-Stick subinterface inherits physical link state from its parent interface.
        if (iface.parentInterface) {
            const parent = device.getInterface(iface.parentInterface);
            return Boolean(parent && this.isLinkUp(device, parent));
        }
        if (iface.isTunnel) {
            return Boolean(iface.tunnelSource && iface.tunnelDestination);
        }
        // L3 Switch SVI (VlanX) is up if at least one physical port in that VLAN is up.
        if (iface.isSvi) {
            for (const port of device.interfaces.values()) {
                if (port.isSvi || port.parentInterface || !port.linkId) {
                    continue;
                }
                if (!this.isLinkUp(device, port)) {
                    continue;
                }
                if (port.mode === 'access' && port.accessVlan === iface.sviVlan) {
                    return true;
                }
                if (port.mode === 'trunk' && device.isVlanAllowedOnTrunk(port, iface.sviVlan)) {
                    return true;
                }
            }
            return false;
        }
        if (!iface.linkId) {
            return false;
        }
        const link = this.links.get(iface.linkId);
        if (!link) {
            return false;
        }
        const peerEnd = link.a.deviceId === device.id && link.a.iface === iface.name ? link.b : link.a;
        const peerDev = this.getDevice(peerEnd.deviceId);
        if (!peerDev || !peerDev.poweredOn) {
            return false;
        }
        const peerIface = peerDev.getInterface(peerEnd.iface);
        if (!peerIface || !peerIface.adminUp) {
            return false;
        }
        if (linkFault(link) || poeStarved(device, iface, peerDev, peerIface)) {
            return false;
        }
        if (this.settings.strictCabling && link.cable !== CABLE_TYPES.VIRTUAL) {
            const check = validateCable(device, iface, peerDev, peerIface, effectiveCable(link));
            if (!check.valid) {
                return false;
            }
        }
        if (iface.media === 'serial' && !physicalOnly && peerIface.media === 'serial') {
            return serialProtocol(device, iface, peerDev, peerIface).ok;
        }
        return true;
    }

    /**
     * Record a trace entry for Simulation Mode inspection and grading.
     *
     * @param {object} entry
     */
    recordTrace(entry) {
        this.trace.push({
            time: this.now,
            ...entry,
        });
        observeTrace(this, entry);
    }

    /**
     * Clear trace log and inboxes.
     */
    clearTrace() {
        this.trace = [];
        this.icmpInbox = [];
        this.appInbox = [];
    }

    /**
     * Enqueue a frame transmission across a physical interface, subinterface, or L3 SVI.
     *
     * @param {Device} fromDev
     * @param {object} fromIface
     * @param {object} frame
     * @param {boolean} [keepTag] keep the 802.1Q tag (set by a subinterface sending out of its parent port)
     */
    transmit(fromDev, fromIface, frame, keepTag = false) {
        // Subinterface (Router-on-a-Stick): tag frame with 802.1Q VLAN and send out parent physical port.
        if (fromIface.parentInterface) {
            const parent = fromDev.getInterface(fromIface.parentInterface);
            if (!parent || !this.isLinkUp(fromDev, fromIface)) {
                this.recordTrace({
                    action: 'drop',
                    deviceId: fromDev.id,
                    iface: fromIface.name,
                    packetId: frame.id,
                    protocol: frame.payload?.protocol || frame.l2?.etherType,
                    reason: 'Subinterface or parent link is down',
                    frame: cloneFrame(frame),
                });
                return;
            }
            const tagged = cloneFrame(frame);
            tagged.l2.vlanId = fromIface.encapsulationVlan;
            this.transmit(fromDev, parent, tagged, true);
            return;
        }

        // L3 Switch SVI: forward frame into the switch's L2 fabric for `sviVlan`.
        if (fromIface.isSvi) {
            if (!this.isLinkUp(fromDev, fromIface)) {
                this.recordTrace({
                    action: 'drop',
                    deviceId: fromDev.id,
                    iface: fromIface.name,
                    packetId: frame.id,
                    protocol: frame.payload?.protocol || frame.l2?.etherType,
                    reason: `SVI ${fromIface.name} is down`,
                    frame: cloneFrame(frame),
                });
                return;
            }
            this.switchForwardFrame(fromDev, null, frame, fromIface.sviVlan);
            return;
        }

        const phoneVlan = fromDev.type === DEVICE_TYPES.IPPHONE ? phoneTag(this, fromDev, fromIface) : null;
        if (phoneVlan !== null) {
            frame = cloneFrame(frame);
            frame.l2.vlanId = phoneVlan;
            keepTag = true;
        }

        // A router that routes a frame out of an untagged port sends it without the 802.1Q tag of the ingress subinterface.
        if (!keepTag && !fromDev.isSwitch() && frame.l2?.vlanId !== null && frame.l2?.vlanId !== undefined) {
            frame = cloneFrame(frame);
            frame.l2.vlanId = null;
        }

        if (!this.isLinkUp(fromDev, fromIface)) {
            this.recordTrace({
                action: 'drop',
                deviceId: fromDev.id,
                iface: fromIface.name,
                packetId: frame.id,
                protocol: frame.payload?.protocol || frame.l2?.etherType,
                reason: 'Egress link is down',
                frame: cloneFrame(frame),
            });
            return;
        }
        const link = this.links.get(fromIface.linkId);
        const toEnd = link.a.deviceId === fromDev.id && link.a.iface === fromIface.name ? link.b : link.a;
        const deliveryTime = this.now + (link.latencyMs ?? this.settings.linkLatencyMs);
        const cloned = cloneFrame(frame);

        this.recordTrace({
            action: 'transmit',
            deviceId: fromDev.id,
            iface: fromIface.name,
            toDeviceId: toEnd.deviceId,
            toIface: toEnd.iface,
            linkId: link.id,
            packetId: cloned.id,
            protocol: cloned.payload?.protocol || cloned.l2?.etherType,
            frame: cloneFrame(cloned),
        });

        this.eventQueue.push({
            time: deliveryTime,
            seq: ++this.eventSeq,
            type: 'deliver',
            linkId: link.id,
            fromDeviceId: fromDev.id,
            fromIface: fromIface.name,
            toDeviceId: toEnd.deviceId,
            toIface: toEnd.iface,
            frame: cloned,
        });
    }

    /**
     * Execute the next earliest event from the queue.
     *
     * @returns {boolean} True if an event was processed.
     */
    step() {
        if (this.eventQueue.length === 0) {
            return false;
        }
        let bestIdx = 0;
        for (let i = 1; i < this.eventQueue.length; i++) {
            const a = this.eventQueue[i];
            const b = this.eventQueue[bestIdx];
            if (a.time < b.time || (a.time === b.time && a.seq < b.seq)) {
                bestIdx = i;
            }
        }
        const ev = this.eventQueue.splice(bestIdx, 1)[0];
        this.now = ev.time;

        if (ev.type === 'deliver') {
            this.deliverFrame(ev);
        }
        return true;
    }

    /**
     * Run the simulator until the event queue is empty or maxEvents is reached.
     *
     * @param {number} [maxEvents]
     * @returns {number}
     */
    runUntilIdle(maxEvents = this.settings.maxEvents) {
        let count = 0;
        while (count < maxEvents && this.step()) {
            count++;
        }
        return count;
    }

    /**
     * Deliver a frame to its destination device and dispatch by device type.
     *
     * @param {object} ev
     */
    deliverFrame(ev) {
        const dev = this.getDevice(ev.toDeviceId);
        if (!dev || !dev.poweredOn) {
            return;
        }
        const iface = dev.getInterface(ev.toIface);
        if (!iface || !iface.adminUp) {
            return;
        }

        const frame = ev.frame;
        this.recordTrace({
            action: 'receive',
            deviceId: dev.id,
            iface: iface.name,
            packetId: frame.id,
            protocol: frame.payload?.protocol || frame.l2?.etherType,
            frame: cloneFrame(frame),
        });

        if (dev.type === DEVICE_TYPES.HUB) {
            this.processHub(dev, iface, frame);
            return;
        }
        if (dev.type === DEVICE_TYPES.SNIFFER) {
            dev.capturedPackets.push({
                time: this.now,
                inPort: iface.name,
                protocol: frame.payload?.protocol || frame.l2?.etherType,
                frame: cloneFrame(frame),
            });
            observe(dev, frame, this.now);
            this.processHub(dev, iface, frame);
            return;
        }
        if (dev.isSwitch()) {
            this.processSwitch(dev, iface, frame);
            return;
        }

        // Router-on-a-Stick: if frame carries an 802.1Q VLAN tag, dispatch to matching subinterface.
        if (frame.l2.vlanId !== null && frame.l2.vlanId !== undefined) {
            for (const sub of dev.interfaces.values()) {
                if (sub.parentInterface === iface.name && sub.encapsulationVlan === frame.l2.vlanId && sub.adminUp) {
                    this.processL3Device(dev, sub, frame);
                    return;
                }
            }
            this.recordTrace({
                action: 'drop',
                deviceId: dev.id,
                iface: iface.name,
                packetId: frame.id,
                protocol: frame.payload?.protocol || frame.l2?.etherType,
                reason: `No active subinterface for VLAN ${frame.l2.vlanId} on ${iface.name}`,
                frame: cloneFrame(frame),
            });
            return;
        }

        this.processL3Device(dev, iface, frame);
    }

    /**
     * Hub L1 repeating.
     *
     * @param {Device} hub
     * @param {object} inIface
     * @param {object} frame
     */
    processHub(hub, inIface, frame) {
        for (const outIface of hub.interfaces.values()) {
            if (outIface.name === inIface.name) {
                continue;
            }
            if (this.isLinkUp(hub, outIface)) {
                this.transmit(hub, outIface, cloneFrame(frame, true));
            }
        }
    }

    /**
     * L2 / L3 Switch processing: STP blocking, 802.1Q VLAN ingress/egress, CAM learning, SVI interception.
     *
     * @param {Device} sw
     * @param {object} inIface
     * @param {object} frame
     */
    processSwitch(sw, inIface, frame) {
        // 1. STP blocking check.
        if (inIface.stpState === 'blocking') {
            this.recordTrace({
                action: 'drop',
                deviceId: sw.id,
                iface: inIface.name,
                packetId: frame.id,
                protocol: frame.payload?.protocol || frame.l2?.etherType,
                reason: 'Dropped by STP (ingress port is blocking)',
                frame: cloneFrame(frame),
            });
            return;
        }

        // 1a. SPAN: copy of the frames that enter a monitored port.
        spanCopy(this, sw, inIface, frame, 'rx', cloneFrame);

        // 1b. Switch Port Security enforcement.
        if (inIface.portSecurity?.enabled && frame.l2.srcMac && frame.l2.srcMac !== BROADCAST_MAC) {
            const ps = inIface.portSecurity;
            const srcMac = frame.l2.srcMac;
            if (!ps.allowedMacs.includes(srcMac)) {
                if (ps.allowedMacs.length < (ps.maximum ?? 1)) {
                    if (ps.sticky) {
                        ps.allowedMacs.push(srcMac);
                    }
                } else {
                    ps.violationCount = (ps.violationCount || 0) + 1;
                    if (ps.violation === 'shutdown') {
                        ps.errDisabled = true;
                    }
                    this.recordTrace({
                        action: 'drop',
                        deviceId: sw.id,
                        iface: inIface.name,
                        packetId: frame.id,
                        protocol: frame.payload?.protocol || frame.l2?.etherType,
                        reason: `Port-security violation on ${inIface.name} (${ps.violation})`,
                        frame: cloneFrame(frame),
                    });
                    return;
                }
            }
        }

        // 2. Determine ingress VLAN based on access vs trunk mode.
        let vlan;
        if (inIface.mode === 'trunk') {
            vlan = frame.l2.vlanId ?? inIface.nativeVlan ?? 1;
            if (!sw.isVlanAllowedOnTrunk(inIface, vlan)) {
                this.recordTrace({
                    action: 'drop',
                    deviceId: sw.id,
                    iface: inIface.name,
                    packetId: frame.id,
                    protocol: frame.payload?.protocol || frame.l2?.etherType,
                    reason: `VLAN ${vlan} is not allowed on trunk ${inIface.name}`,
                    frame: cloneFrame(frame),
                });
                return;
            }
        } else {
            const voice = voiceVlanOf(inIface);
            vlan = voice !== null && frame.l2.vlanId === voice ? voice : (inIface.accessVlan ?? 1);
        }

        const storm = stormGuard(this, sw, inIface, frame, vlan);
        if (storm) {
            this.recordTrace({action: 'drop', deviceId: sw.id, iface: inIface.name, packetId: frame.id,
                protocol: frame.payload?.protocol || frame.l2?.etherType, reason: storm, frame: cloneFrame(frame)});
            return;
        }
        observe(sw, frame, this.now);
        const refused = switchGuard(sw, inIface, frame);
        if (refused) {
            this.recordTrace({action: 'drop', deviceId: sw.id, iface: inIface.name, packetId: frame.id,
                protocol: frame.payload?.protocol || frame.l2?.etherType, reason: refused, frame: cloneFrame(frame)});
            return;
        }

        // 3. Learn source MAC address on ingress port for this VLAN.
        if (frame.l2.srcMac && frame.l2.srcMac !== BROADCAST_MAC) {
            sw.learnMac(frame.l2.srcMac, inIface.name, vlan, this.now);
        }

        // 4. L3 Switch SVI interception (e.g. Vlan10).
        if ((sw.type === DEVICE_TYPES.L3SWITCH || sw.type === DEVICE_TYPES.HYPERVISOR) && sw.ipRouting) {
            const svi = sw.getInterface(`Vlan${vlan}`);
            if (svi && svi.adminUp) {
                if (frame.l2.dstMac === svi.mac) {
                    this.processL3Device(sw, svi, frame);
                    return;
                }
                if (frame.l2.dstMac === BROADCAST_MAC) {
                    this.processL3Device(sw, svi, cloneFrame(frame));
                }
            }
        }

        // 5. Forward / flood at L2 within `vlan`.
        this.switchForwardFrame(sw, inIface, frame, vlan);
    }

    /**
     * Forward or flood a frame across a switch's L2 ports within a specific VLAN.
     *
     * @param {Device} sw
     * @param {object|null} inIface Null when originated internally by an SVI
     * @param {object} frame
     * @param {number} vlan
     */
    switchForwardFrame(sw, inIface, frame, vlan) {
        const dstMac = frame.l2.dstMac;
        const sendOutPort = (outIface, f) => {
            const outFrame = cloneFrame(f, true);
            if (outIface.mode === 'trunk') {
                outFrame.l2.vlanId = vlan === (outIface.nativeVlan ?? 1) ? null : vlan;
            } else {
                outFrame.l2.vlanId = null;
            }
            spanCopy(this, sw, outIface, outFrame, 'tx', cloneFrame);
            this.transmit(sw, outIface, outFrame);
        };

        if (dstMac !== BROADCAST_MAC) {
            const entry = sw.lookupMac(dstMac, vlan, this.now);
            if (entry) {
                if (inIface && entry.iface === inIface.name) {
                    this.recordTrace({
                        action: 'drop',
                        deviceId: sw.id,
                        iface: inIface.name,
                        packetId: frame.id,
                        protocol: frame.payload?.protocol || frame.l2?.etherType,
                        reason: 'Switch filtered frame (destination MAC is on ingress port)',
                        frame: cloneFrame(frame),
                    });
                    return;
                }
                const outIface = sw.getInterface(entry.iface);
                if (outIface && outIface.stpState !== 'blocking' && this.isLinkUp(sw, outIface)) {
                    const permitted = outIface.mode === 'trunk'
                        ? sw.isVlanAllowedOnTrunk(outIface, vlan)
                        : accessPermits(outIface, vlan);
                    if (permitted) {
                        sendOutPort(outIface, frame);
                        return;
                    }
                }
            }
        }

        // Flood out all other forwarding ports belonging to this VLAN (deduplicating EtherChannel bundles).
        const floodedGroups = new Set();
        if (inIface?.channelGroup) {
            floodedGroups.add(inIface.channelGroup);
        }
        for (const outIface of sw.interfaces.values()) {
            if (outIface.isSvi || outIface.parentInterface) {
                continue;
            }
            if (inIface && outIface.name === inIface.name) {
                continue;
            }
            if (outIface.channelGroup) {
                if (floodedGroups.has(outIface.channelGroup)) {
                    continue;
                }
                floodedGroups.add(outIface.channelGroup);
            }
            if (outIface.stpState === 'blocking' || !this.isLinkUp(sw, outIface)) {
                continue;
            }
            if (outIface.mode === 'trunk') {
                if (!sw.isVlanAllowedOnTrunk(outIface, vlan)) {
                    continue;
                }
            } else if (!accessPermits(outIface, vlan)) {
                continue;
            }
            sendOutPort(outIface, frame);
        }
    }

    /**
     * L3 Device (Host / Router / Cloud / L3 Switch SVI) processing.
     *
     * @param {Device} dev
     * @param {object} inIface
     * @param {object} frame
     */
    processL3Device(dev, inIface, frame) {
        const dstMac = frame.l2.dstMac;
        const fhrp = activeGateway(inIface);
        const isHsrpActiveMac = Boolean(fhrp) && fhrp.virtualMac === dstMac;
        if (dstMac !== BROADCAST_MAC && dstMac !== inIface.mac && !isHsrpActiveMac) {
            this.recordTrace({
                action: 'drop',
                deviceId: dev.id,
                iface: inIface.name,
                packetId: frame.id,
                protocol: frame.payload?.protocol || frame.l2?.etherType,
                reason: `L2 destination MAC ${dstMac} does not match interface MAC ${inIface.mac}`,
                frame: cloneFrame(frame),
            });
            return;
        }

        if (frame.l2.etherType === 'ARP') {
            this.processArp(dev, inIface, frame);
            return;
        }
        if (frame.l2.etherType === 'IPv4' && frame.l3) {
            this.processIPv4(dev, inIface, frame);
            return;
        }
        if (frame.l2.etherType === 'IPv6' && frame.l3) {
            this.processIPv6(dev, inIface, frame);
        }
    }

    /**
     * Process an incoming ARP Request or ARP Reply.
     *
     * @param {Device} dev
     * @param {object} inIface
     * @param {object} frame
     */
    processArp(dev, inIface, frame) {
        const arp = frame.payload;
        if (!arp) {
            return;
        }

        if (arp.senderIp && arp.senderMac) {
            dev.learnArp(arp.senderIp, arp.senderMac, inIface.name, this.now);
        }

        if (arp.op === 'request') {
            const fhrp = activeGateway(inIface);
            const isHsrpVip = Boolean(fhrp) && arp.targetIp === fhrp.virtualIp;
            if ((inIface.ip && arp.targetIp === inIface.ip) || isHsrpVip) {
                const replyMac = isHsrpVip ? fhrp.virtualMac : inIface.mac;
                const replyIp = isHsrpVip ? fhrp.virtualIp : inIface.ip;
                const reply = createArpFrame({
                    op: 'reply',
                    senderMac: replyMac,
                    senderIp: replyIp,
                    targetMac: arp.senderMac,
                    targetIp: arp.senderIp,
                    dstMac: arp.senderMac,
                    meta: {
                        flowId: frame.meta?.flowId,
                        originDevice: dev.id,
                        createdAt: this.now,
                    },
                });
                this.transmit(dev, inIface, reply);
            }
            return;
        }

        if (arp.op === 'reply') {
            const queued = dev.arpQueue.get(arp.senderIp);
            if (queued && queued.length > 0) {
                dev.arpQueue.delete(arp.senderIp);
                for (const item of queued) {
                    const outIface = dev.getInterface(item.outIface);
                    if (!outIface) {
                        continue;
                    }
                    item.frame.l2.srcMac = outIface.mac;
                    item.frame.l2.dstMac = arp.senderMac;
                    this.transmit(dev, outIface, item.frame);
                }
            }
        }
    }

    /**
     * Process an incoming IPv4 packet on a host, server, or router (with ACL, NAT/PAT, DHCP/DNS/HTTP).
     *
     * @param {Device} dev
     * @param {object} inIface
     * @param {object} frame
     */
    processIPv4(dev, inIface, frame) {
        observe(dev, frame, this.now);

        qosCount(dev, inIface, 'input', frame);

        // 1. Inbound ACL check.
        if (inIface.aclIn) {
            const aclRes = evaluateAcl(dev, inIface.aclIn, frame);
            if (aclRes.action === 'deny') {
                this.recordTrace({
                    action: 'drop',
                    deviceId: dev.id,
                    iface: inIface.name,
                    packetId: frame.id,
                    protocol: frame.payload?.protocol || frame.l3.nextProto,
                    reason: aclRes.reason,
                    frame: cloneFrame(frame),
                });
                return;
            }
        }

        // 2. DHCP broadcast handling (direct server or DHCP Relay via `ip helper-address`).
        if (frame.l3.nextProto === 'UDP' && frame.payload?.protocol === 'DHCP') {
            if (this.handleDhcpPacket(dev, inIface, frame)) {
                return;
            }
        }

        // 3. Reverse NAT (outside -> inside) BEFORE destination lookup.
        const working = cloneFrame(frame);
        const revNat = translateOutsideToInside(dev, inIface, working);
        if (revNat) {
            this.recordTrace({
                action: 'nat',
                deviceId: dev.id,
                iface: inIface.name,
                packetId: working.id,
                protocol: working.payload?.protocol || working.l3.nextProto,
                reason: `NAT reverse-translated ${frame.l3.dstIp} -> ${working.l3.dstIp}`,
                frame: cloneFrame(working),
            });
        }

        const dstIp = working.l3.dstIp;
        const localIface = dev.findInterfaceByIp(dstIp, (d, i) => this.isLinkUp(d, i));

        // 4. Destined to this device itself.
        if (localIface) {
            this.processLocalIPv4(dev, localIface, working);
            return;
        }

        // 5. Not local: check if IP routing is enabled.
        if (dev.mitm) {
            dev.capturedPackets.push({time: this.now, inPort: inIface.name, protocol: working.payload?.protocol || 'IPv4',
                frame: cloneFrame(working)});
        }
        if (!dev.ipRouting && !dev.mitm) {
            this.recordTrace({
                action: 'drop',
                deviceId: dev.id,
                iface: inIface.name,
                packetId: working.id,
                protocol: working.payload?.protocol || 'IPv4',
                reason: `IPv4 destination ${dstIp} is not local and IP routing is disabled`,
                frame: cloneFrame(working),
            });
            return;
        }

        // 6. Decrement TTL.
        const nextTtl = (working.l3.ttl ?? 1) - 1;
        if (nextTtl <= 0) {
            this.recordTrace({
                action: 'drop',
                deviceId: dev.id,
                iface: inIface.name,
                packetId: working.id,
                protocol: working.payload?.protocol || 'IPv4',
                reason: 'TTL expired in transit',
                frame: cloneFrame(working),
            });
            if (working.payload?.type !== 'time-exceeded' && working.payload?.type !== 'dest-unreachable' && inIface.ip) {
                this.originateIcmp(dev, inIface.ip, working.l3.srcIp, {
                    type: 'time-exceeded',
                    code: 0,
                    icmpId: working.payload?.icmpId ?? 1,
                    seq: working.payload?.seq ?? 1,
                    originalDstIp: dstIp,
                    flowId: working.meta?.flowId,
                });
            }
            return;
        }

        // 7. Route lookup (Longest Prefix Match).
        const linkUp = (d, i) => this.isLinkUp(d, i);
        const routeRes = policyRoute(dev, inIface, working, linkUp) ?? dev.lookupRoute(dstIp, linkUp);
        if (!routeRes) {
            this.recordTrace({
                action: 'drop',
                deviceId: dev.id,
                iface: inIface.name,
                packetId: working.id,
                protocol: working.payload?.protocol || 'IPv4',
                reason: `No route to host ${dstIp}`,
                frame: cloneFrame(working),
            });
            if (working.payload?.type !== 'dest-unreachable' && working.payload?.type !== 'time-exceeded' && inIface.ip) {
                this.originateIcmp(dev, inIface.ip, working.l3.srcIp, {
                    type: 'dest-unreachable',
                    code: 0,
                    icmpId: working.payload?.icmpId ?? 1,
                    seq: working.payload?.seq ?? 1,
                    originalDstIp: dstIp,
                    flowId: working.meta?.flowId,
                });
            }
            return;
        }

        const outIface = dev.getInterface(routeRes.outIface);
        const isolated = isolationReason(dev, inIface, outIface, Boolean(revNat));
        if (isolated) {
            this.recordTrace({action: 'drop', deviceId: dev.id, iface: inIface.name, packetId: working.id,
                protocol: working.payload?.protocol || 'IPv4', reason: isolated, frame: cloneFrame(working)});
            return;
        }
        const walled = firewallDenies(dev, inIface, outIface, working);
        if (walled) {
            this.recordTrace({action: 'drop', deviceId: dev.id, iface: inIface.name, packetId: working.id,
                protocol: working.payload?.protocol || 'IPv4', reason: walled, frame: cloneFrame(working)});
            return;
        }
        working.l3.ttl = nextTtl;

        // 8. Forward NAT (inside -> outside).
        const fwdNat = translateInsideToOutside(dev, inIface, outIface, working, this.now);
        if (fwdNat) {
            this.recordTrace({
                action: 'nat',
                deviceId: dev.id,
                iface: outIface.name,
                packetId: working.id,
                protocol: working.payload?.protocol || working.l3.nextProto,
                reason: `NAT translated ${fwdNat.insideLocal} -> ${fwdNat.insideGlobal}`,
                frame: cloneFrame(working),
            });
        }

        // 9. Outbound ACL check.
        qosCount(dev, outIface, 'output', working);
        const vpn = cryptoOutbound(this, dev, outIface, working);
        if (vpn) {
            this.recordTrace({action: 'drop', deviceId: dev.id, iface: outIface.name, packetId: working.id,
                protocol: working.payload?.protocol || working.l3.nextProto, reason: vpn, frame: cloneFrame(working)});
            return;
        }
        if (outIface && outIface.aclOut) {
            const aclRes = evaluateAcl(dev, outIface.aclOut, working);
            if (aclRes.action === 'deny') {
                this.recordTrace({
                    action: 'drop',
                    deviceId: dev.id,
                    iface: outIface.name,
                    packetId: working.id,
                    protocol: working.payload?.protocol || working.l3.nextProto,
                    reason: aclRes.reason,
                    frame: cloneFrame(working),
                });
                return;
            }
        }

        this.sendIPv4ViaRoute(dev, working, routeRes);
    }

    /**
     * Handle an IPv4 packet addressed to this device (ICMP, DNS, DHCP unicast, TCP/HTTP).
     *
     * @param {Device} dev
     * @param {object} localIface
     * @param {object} frame
     */
    processLocalIPv4(dev, localIface, frame) {
        if (frame.l3.nextProto === 'ICMP' && frame.payload) {
            this.processIcmpForSelf(dev, frame);
            return;
        }

        // GRE Tunnel decapsulation.
        if (frame.l3.nextProto === 'GRE' && frame.payload?.innerFrame) {
            const tun = Array.from(dev.interfaces.values()).find(
                (i) => i.isTunnel && i.adminUp && i.tunnelDestination === frame.l3.srcIp
            );
            if (tun) {
                this.recordTrace({
                    action: 'gre-decap',
                    deviceId: dev.id,
                    iface: tun.name,
                    packetId: frame.id,
                    protocol: 'GRE',
                    reason: `Decapsulated GRE tunnel from ${frame.l3.srcIp}`,
                    frame: cloneFrame(frame),
                });
                this.processIPv4(dev, tun, cloneFrame(frame.payload.innerFrame));
            }
            return;
        }

        // Syslog (UDP/514).
        if (frame.l3.nextProto === 'UDP' && frame.l4?.dstPort === 514 && frame.payload?.protocol === 'SYSLOG') {
            if (dev.syslogEnabled) {
                dev.syslogLogs.push({
                    time: this.now,
                    fromIp: frame.l3.srcIp,
                    host: frame.payload.host || frame.l3.srcIp,
                    severity: frame.payload.severity || 'INFO',
                    message: frame.payload.message || '',
                });
            }
            return;
        }

        // TFTP (UDP/69).
        if (frame.l3.nextProto === 'UDP' && frame.payload?.protocol === 'TFTP') {
            if (frame.payload.op === 'write' && frame.l4?.dstPort === 69 && dev.tftp?.enabled) {
                dev.tftp.files[frame.payload.filename] = frame.payload.content;
                const ack = createUdpFrame({
                    srcMac: localIface.mac,
                    srcIp: localIface.ip,
                    dstIp: frame.l3.srcIp,
                    srcPort: 69,
                    dstPort: frame.l4.srcPort,
                    payload: {protocol: 'TFTP', op: 'ack', filename: frame.payload.filename},
                    meta: {flowId: frame.meta?.flowId, originDevice: dev.id, createdAt: this.now},
                });
                const rt = dev.lookupRoute(frame.l3.srcIp, (d, i) => this.isLinkUp(d, i));
                if (rt) {
                    this.sendIPv4ViaRoute(dev, ack, rt);
                }
            } else if (frame.payload.op === 'ack') {
                this.appInbox.push({
                    protocol: 'TFTP',
                    deviceId: dev.id,
                    flowId: frame.meta?.flowId,
                    filename: frame.payload.filename,
                    success: true,
                });
            }
            return;
        }

        // Email (SMTP UDP/TCP 25 & POP3 110).
        if (frame.payload?.protocol === 'SMTP' || frame.payload?.protocol === 'POP3') {
            if (frame.payload.op === 'send' && dev.mail?.enabled) {
                const box = frame.payload.to.toLowerCase();
                if (!dev.mail.mailboxes[box]) {
                    dev.mail.mailboxes[box] = [];
                }
                dev.mail.mailboxes[box].push({
                    from: frame.payload.from,
                    to: box,
                    subject: frame.payload.subject,
                    body: frame.payload.body,
                    time: this.now,
                });
                const ok = createUdpFrame({
                    srcMac: localIface.mac,
                    srcIp: localIface.ip,
                    dstIp: frame.l3.srcIp,
                    srcPort: 25,
                    dstPort: frame.l4.srcPort,
                    payload: {protocol: 'SMTP', op: 'ok', to: box},
                    meta: {flowId: frame.meta?.flowId, originDevice: dev.id, createdAt: this.now},
                });
                const rt = dev.lookupRoute(frame.l3.srcIp, (d, i) => this.isLinkUp(d, i));
                if (rt) {
                    this.sendIPv4ViaRoute(dev, ok, rt);
                }
            } else if (frame.payload.op === 'ok') {
                this.appInbox.push({protocol: 'SMTP', deviceId: dev.id, flowId: frame.meta?.flowId, success: true});
            } else if (frame.payload.op === 'fetch' && dev.mail?.enabled) {
                const box = frame.payload.user.toLowerCase();
                const messages = dev.mail.mailboxes[box] || [];
                const resp = createUdpFrame({
                    srcMac: localIface.mac,
                    srcIp: localIface.ip,
                    dstIp: frame.l3.srcIp,
                    srcPort: 110,
                    dstPort: frame.l4.srcPort,
                    payload: {protocol: 'POP3', op: 'messages', messages},
                    meta: {flowId: frame.meta?.flowId, originDevice: dev.id, createdAt: this.now},
                });
                const rt = dev.lookupRoute(frame.l3.srcIp, (d, i) => this.isLinkUp(d, i));
                if (rt) {
                    this.sendIPv4ViaRoute(dev, resp, rt);
                }
            } else if (frame.payload.op === 'messages') {
                this.appInbox.push({
                    protocol: 'POP3',
                    deviceId: dev.id,
                    flowId: frame.meta?.flowId,
                    messages: frame.payload.messages || [],
                });
            }
            return;
        }

        // DNS query/response on UDP/53.
        if (frame.l3.nextProto === 'UDP' && frame.payload?.protocol === 'DNS') {
            if (frame.payload.op === 'query' && frame.l4?.dstPort === 53) {
                handleDnsQuery(this, dev, frame);
            } else if (frame.payload.op === 'response') {
                handleDnsResponse(this, dev, frame);
            }
            return;
        }

        // TCP / HTTP on port 80.
        if (frame.l3.nextProto === 'TCP' && frame.l4) {
            this.processTcpForSelf(dev, localIface, frame);
        }
    }

    /**
     * Handle DHCP Discover/Offer/Request/Ack (both direct broadcast and relayed unicast).
     *
     * @param {Device} dev
     * @param {object} inIface
     * @param {object} frame
     * @returns {boolean} True if handled/consumed.
     */
    handleDhcpPacket(dev, inIface, frame) {
        const dhcp = frame.payload;
        if (dhcp.op === 'discover' || dhcp.op === 'request') {
            if (dev.dhcp?.enabled) {
                this.answerDhcp(dev, inIface, frame);
                return true;
            }
            // A router with `ip helper-address` relays the broadcast of the client as unicast.
            if (dev.ipRouting && inIface.helperAddress && inIface.ip && !dhcp.giaddr) {
                const relayed = createUdpFrame({
                    srcMac: inIface.mac,
                    srcIp: inIface.ip,
                    dstIp: inIface.helperAddress,
                    srcPort: 67,
                    dstPort: 67,
                    payload: {...dhcp, giaddr: inIface.ip},
                    meta: {flowId: frame.meta?.flowId, originDevice: dev.id, createdAt: this.now},
                });
                const rt = dev.lookupRoute(inIface.helperAddress, (d, i) => this.isLinkUp(d, i));
                if (rt) {
                    this.sendIPv4ViaRoute(dev, relayed, rt);
                }
                return true;
            }
            return false;
        }

        // The relay router receives the reply of the server and broadcasts it on the LAN of the client.
        if (dev.ipRouting && dhcp.giaddr) {
            const lanIface = dev.findInterfaceByIp(dhcp.giaddr, (d, i) => this.isLinkUp(d, i));
            if (lanIface) {
                const toClient = cloneFrame(frame, true);
                toClient.l2.srcMac = lanIface.mac;
                toClient.l2.dstMac = dhcp.clientMac;
                toClient.l3.dstIp = BROADCAST_IP;
                toClient.payload.giaddr = null;
                this.transmit(dev, lanIface, toClient);
                return true;
            }
        }

        if (inIface.mac !== dhcp.clientMac || !dhcp.lease) {
            return false;
        }
        if (dhcp.op === 'offer') {
            // The client takes the first offer and asks for it.
            if (!this.dhcpAccepted.has(frame.meta?.flowId)) {
                this.dhcpAccepted.add(frame.meta?.flowId);
                this.sendDhcpFromClient(dev, inIface, frame.meta?.flowId, {
                    op: 'request', xid: dhcp.xid, requestedIp: dhcp.yiaddr, serverId: dhcp.serverId,
                });
            }
            return true;
        }
        inIface.setIPv4(dhcp.lease.ip, dhcp.lease.mask);
        if (dhcp.lease.defaultRouter) {
            dev.defaultGateway = dhcp.lease.defaultRouter;
        }
        if (dhcp.lease.dnsServer) {
            dev.dnsServer = dhcp.lease.dnsServer;
        }
        this.appInbox.push({protocol: 'DHCP', deviceId: dev.id, flowId: frame.meta?.flowId, lease: dhcp.lease});
        return true;
    }

    /**
     * Broadcast a DHCP message of a client.
     *
     * @param {Device} dev
     * @param {object} iface
     * @param {string} flowId
     * @param {object} message
     */
    sendDhcpFromClient(dev, iface, flowId, message) {
        this.transmit(dev, iface, createUdpFrame({
            srcMac: iface.mac,
            dstMac: BROADCAST_MAC,
            srcIp: '0.0.0.0',
            dstIp: BROADCAST_IP,
            srcPort: 68,
            dstPort: 67,
            payload: {protocol: 'DHCP', clientMac: iface.mac, giaddr: null, ...message},
            meta: {flowId, originDevice: dev.id, createdAt: this.now},
        }));
    }

    /**
     * Answer a DHCP discover with an offer and a request with an acknowledgement.
     *
     * @param {Device} dev
     * @param {object} inIface
     * @param {object} frame
     */
    answerDhcp(dev, inIface, frame) {
        const dhcp = frame.payload;
        const serverId = inIface.ip;
        if (dhcp.op === 'request' && dhcp.serverId && !dev.findInterfaceByIp(dhcp.serverId)) {
            return;
        }
        const lease = allocateDhcpLease(dev, dhcp.clientMac, dhcp.giaddr || inIface.ip);
        const note = (text) => dev.dhcpLog.push({time: this.now, mac: dhcp.clientMac, text});
        if (!lease) {
            note(`DHCP${dhcp.op.toUpperCase()}: no free addresses`);
            return;
        }
        const op = dhcp.op === 'discover' ? 'offer' : 'ack';
        note(`DHCP${dhcp.op.toUpperCase()} from ${dhcp.clientMac}, DHCP${op.toUpperCase()} ${lease.ip}`);
        const reply = createUdpFrame({
            srcMac: inIface.mac,
            dstMac: dhcp.giaddr ? BROADCAST_MAC : dhcp.clientMac,
            srcIp: serverId,
            dstIp: dhcp.giaddr || BROADCAST_IP,
            srcPort: 67,
            dstPort: 68,
            payload: {
                protocol: 'DHCP',
                op,
                xid: dhcp.xid,
                clientMac: dhcp.clientMac,
                giaddr: dhcp.giaddr || null,
                yiaddr: lease.ip,
                serverId: dhcp.serverId || serverId,
                options: {'1': lease.mask, '3': lease.defaultRouter, '6': lease.dnsServer, '51': lease.leaseSeconds},
                lease,
            },
            meta: {flowId: frame.meta?.flowId, originDevice: dev.id, createdAt: this.now},
        });
        if (dhcp.giaddr) {
            const rt = dev.lookupRoute(dhcp.giaddr, (d, i) => this.isLinkUp(d, i));
            if (rt) {
                this.sendIPv4ViaRoute(dev, reply, rt);
            }
        } else {
            this.transmit(dev, inIface, reply);
        }
    }

    /**
     * Handle TCP handshake and HTTP GET/Response on a host or server.
     *
     * @param {Device} dev
     * @param {object} localIface
     * @param {object} frame
     */
    processTcpForSelf(dev, localIface, frame) {
        const flags = frame.l4.flags || [];
        // Sequence numbers: a SYN and a FIN take one number, data takes its length.
        const length = frame.payload && frame.payload.protocol !== 'TCP' ? JSON.stringify(frame.payload).length : 0;
        const taken = length + (flags.includes('SYN') || flags.includes('FIN') ? 1 : 0);
        const mySeq = flags.includes('ACK') ? frame.l4.ack : 5000;
        const myAck = (frame.l4.seq || 0) + taken;
        const sendTcp = (dstIp, srcPort, dstPort, replyFlags, payload = null) => {
            const rt = dev.lookupRoute(dstIp, (d, i) => this.isLinkUp(d, i));
            if (!rt) {
                return;
            }
            const outIface = dev.getInterface(rt.outIface);
            const seg = createTcpFrame({
                srcMac: outIface.mac,
                srcIp: localIface.ip,
                dstIp,
                srcPort,
                dstPort,
                flags: replyFlags,
                seq: mySeq,
                ack: myAck,
                payload,
                meta: {
                    flowId: frame.meta?.flowId,
                    originDevice: dev.id,
                    createdAt: this.now,
                    request: frame.meta?.request,
                    app: frame.meta?.app,
                    sshUser: frame.meta?.sshUser,
                    sshPass: frame.meta?.sshPass,
                },
            });
            this.sendIPv4ViaRoute(dev, seg, rt);
        };

        const probe = this.scans.get(frame.meta?.flowId);
        if (probe && probe.dev === dev) {
            probe.flags = flags;
            return;
        }

        // Server side: SYN -> SYN-ACK (port 80 HTTP or port 22 SSH), else RST.
        if (flags.includes('SYN') && !flags.includes('ACK')) {
            if (!dev.synCookies && dev.halfOpen >= dev.synBacklog) {
                this.recordTrace({action: 'drop', deviceId: dev.id, iface: localIface.name, packetId: frame.id, protocol: 'TCP',
                    reason: 'The queue of half open connections is full', frame: cloneFrame(frame)});
                return;
            }
            if (listens(dev, frame.l4.dstPort)) {
                dev.halfOpen += frame.meta?.flood ? 1 : 0;
                sendTcp(frame.l3.srcIp, frame.l4.dstPort, frame.l4.srcPort, ['SYN', 'ACK'], {protocol: 'TCP'});
            } else {
                sendTcp(frame.l3.srcIp, frame.l4.dstPort, frame.l4.srcPort, ['RST', 'ACK'], {protocol: 'TCP'});
            }
            return;
        }

        // Client side: SYN-ACK -> send ACK + HTTP GET or SSH Auth.
        if (flags.includes('SYN') && flags.includes('ACK')) {
            // Third step of the handshake, then the request on the open connection.
            sendTcp(frame.l3.srcIp, frame.l4.dstPort, frame.l4.srcPort, ['ACK'], {protocol: 'TCP'});
            if (frame.l4.srcPort === 22) {
                sendTcp(frame.l3.srcIp, frame.l4.dstPort, 22, ['ACK', 'PSH'], {
                    protocol: 'SSH',
                    op: 'auth',
                    username: frame.meta?.sshUser || '',
                    password: frame.meta?.sshPass || '',
                });
                return;
            }
            const app = frame.meta?.app;
            sendTcp(frame.l3.srcIp, frame.l4.dstPort, frame.l4.srcPort, ['ACK', 'PSH'], app
                ? {...app.request, protocol: app.protocol, op: 'request'}
                : {protocol: 'HTTP', op: 'request', ...(frame.meta?.request || {method: 'GET', path: '/', headers: {}})});
            return;
        }

        // Client side: RST -> connection refused.
        if (flags.includes('RST')) {
            const proto = frame.meta?.app?.protocol || (frame.l4.srcPort === 22 ? 'SSH' : 'HTTP');
            if (this.answerProxy(dev, frame.meta?.flowId, {status: 502, body: '502 Bad Gateway', headers: {}})) {
                return;
            }
            this.appInbox.push({
                protocol: proto,
                deviceId: dev.id,
                flowId: frame.meta?.flowId,
                status: 0,
                error: 'Connection refused (TCP RST)',
            });
            return;
        }

        // Server side: SSH authentication check.
        if (frame.payload?.protocol === 'SSH' && frame.payload.op === 'auth') {
            const blocked = Boolean(dev.lines?.vty?.accessClass)
                && evaluateAcl(dev, dev.lines.vty.accessClass, frame).action === 'deny';
            if (blocked) {
                sendTcp(frame.l3.srcIp, 22, frame.l4.srcPort, ['RST'], {});
                return;
            }
            const ok = Boolean(dev.sshEnabled && dev.rsaKeys !== null
                && dev.users[frame.payload.username] === frame.payload.password);
            sendTcp(frame.l3.srcIp, 22, frame.l4.srcPort, ['ACK', 'FIN'], {
                protocol: 'SSH',
                op: 'auth-result',
                authenticated: ok,
                hostname: dev.hostname,
            });
            return;
        }

        // Client side: SSH auth result.
        if (frame.payload?.protocol === 'SSH' && frame.payload.op === 'auth-result') {
            this.appInbox.push({
                protocol: 'SSH',
                deviceId: dev.id,
                flowId: frame.meta?.flowId,
                fromIp: frame.l3.srcIp,
                authenticated: frame.payload.authenticated,
                hostname: frame.payload.hostname,
            });
            return;
        }

        // Server side: a request of an application (FTP, IMAP).
        if (frame.payload?.op === 'request' && frame.payload.protocol !== 'HTTP') {
            let answer = null;
            if (frame.payload.channel === 'data' && dev.openPorts.has(frame.l4.dstPort)) {
                // Passive mode: the server transfers. Active mode: the client only accepts the connection of the server.
                answer = frame.payload.reverse ? {code: 150} : ftpData(dev, frame.payload);
                dev.openPorts.delete(frame.l4.dstPort);
            } else {
                answer = serveApp(dev, frame.l4.dstPort, frame.payload);
            }
            if (answer) {
                sendTcp(frame.l3.srcIp, frame.l4.dstPort, frame.l4.srcPort, ['ACK', 'FIN'],
                    {...answer, protocol: frame.payload.protocol, op: 'response'});
            }
            return;
        }

        // Server side: a request that a client sends through this forward proxy.
        if (frame.payload?.protocol === 'HTTP' && frame.payload.op === 'request' && dev.forwardProxy?.enabled
            && frame.l4.dstPort === (dev.forwardProxy.port || 8080)) {
            this.forwardRequest(dev, frame, (response) => sendTcp(frame.l3.srcIp, frame.l4.dstPort, frame.l4.srcPort,
                ['ACK', 'FIN'], {protocol: 'HTTP', op: 'response', ...response}));
            return;
        }

        // Server side: HTTP request -> HTTP response, or on to an upstream of a reverse proxy.
        if (frame.payload?.protocol === 'HTTP' && frame.payload.op === 'request' && dev.http) {
            const {method, path, headers, body} = frame.payload;
            const request = {method, path, headers, body};
            const answer = (response) => sendTcp(frame.l3.srcIp, frame.l4.dstPort, frame.l4.srcPort, ['ACK', 'FIN'],
                {protocol: 'HTTP', op: 'response', ...response});
            const proxied = proxyTarget(dev, request);
            if (!proxied) {
                answer(serveHttp(dev, request, frame.l3.srcIp, this.now));
                return;
            }
            const flowId = `${frame.meta?.flowId}|proxy-${++this.flowSeq}`;
            this.proxyJobs.set(flowId, {dev, request, clientIp: frame.l3.srcIp, upstream: proxied.upstream, answer});
            const forwarded = {...request, headers: {...headers, 'X-Forwarded-For': frame.l3.srcIp}};
            if (!this.openTcp(dev, proxied.upstream, 80, flowId, {request: forwarded})) {
                this.answerProxy(dev, flowId, {status: 502, body: '502 Bad Gateway', headers: {}});
            }
            return;
        }

        // Client side: the response of an application or of a web server.
        if (frame.payload?.op === 'response') {
            const response = {...frame.payload};
            delete response.op;
            if (response.protocol === 'HTTP' && this.answerProxy(dev, frame.meta?.flowId, response)) {
                return;
            }
            this.appInbox.push({...response, deviceId: dev.id, flowId: frame.meta?.flowId, fromIp: frame.l3.srcIp});
        }
    }

    /**
     * Handle a request at a forward proxy: refuse a blocked name, otherwise fetch the page for the client.
     *
     * @param {Device} dev
     * @param {object} frame
     * @param {Function} answer
     */
    forwardRequest(dev, frame, answer) {
        const {method, path, headers, body} = frame.payload;
        const [name, port = '80'] = String(headers?.Host || '').split(':');
        const log = dev.forwardProxy.log || (dev.forwardProxy.log = []);
        if (isBlocked(dev.forwardProxy, name)) {
            log.push(`${frame.l3.srcIp} - "${method} http://${name}${path}" 403 DENIED`);
            answer({status: 403, body: 'Blocked by the proxy', headers: {Via: `1.1 ${dev.hostname}`}});
            return;
        }
        let target = parseIPv4(name) === null ? null : name;
        if (!target) {
            const server = Array.from(this.devices.values())
                .find((d) => d.findInterfaceByIp(dev.dnsServer, (x, i) => this.isLinkUp(x, i)));
            const found = server ? resolveDnsRecord(server, name, 'A') : null;
            target = found?.found ? found.value : null;
        }
        const flowId = `${frame.meta?.flowId}|forward-${++this.flowSeq}`;
        this.proxyJobs.set(flowId, {dev, request: {method, path}, clientIp: frame.l3.srcIp, upstream: target, answer, log});
        const request = {method, path, headers, body};
        if (!target || !this.openTcp(dev, target, Number(port), flowId, {request})) {
            this.answerProxy(dev, flowId, {status: 502, body: '502 Bad Gateway', headers: {}});
        }
    }

    /**
     * Pass the response of an upstream (or a gateway error) on to the client of a reverse proxy.
     *
     * @param {Device} dev
     * @param {string} flowId
     * @param {object} response
     * @returns {boolean} true when the flow belonged to a proxy
     */
    answerProxy(dev, flowId, response) {
        const job = this.proxyJobs.get(flowId);
        if (!job || job.dev !== dev) {
            return false;
        }
        this.proxyJobs.delete(flowId);
        const passed = {status: response.status, body: response.body,
            headers: {...response.headers, Via: `1.1 ${dev.hostname}`, 'X-Upstream': job.upstream}};
        (job.log || dev.http.log).push(`${job.clientIp} - "${job.request.method} ${job.request.path}" `
            + `${response.status} -> ${job.upstream}`);
        job.answer(passed);
        return true;
    }

    /**
     * Start a TCP connection from a device.
     *
     * @param {Device} dev
     * @param {string} dstIp
     * @param {number} dstPort
     * @param {string} flowId
     * @param {object} meta what to send once the connection is open: {request} or {app}
     * @param {number} [srcPort]
     * @returns {boolean} false without a route
     */
    openTcp(dev, dstIp, dstPort, flowId, meta, srcPort = null) {
        const rt = dev.lookupRoute(dstIp, (d, i) => this.isLinkUp(d, i));
        const out = rt ? dev.getInterface(rt.outIface) : null;
        if (!out) {
            return false;
        }
        this.sendIPv4ViaRoute(dev, createTcpFrame({
            srcMac: out.mac,
            srcIp: out.ip,
            dstIp,
            srcPort: srcPort ?? this.ephemeralPortSeq++,
            dstPort,
            flags: ['SYN'],
            seq: 1000,
            payload: {protocol: 'TCP'},
            meta: {flowId, originDevice: dev.id, createdAt: this.now, ...meta},
        }), rt);
        return true;
    }

    /**
     * One request and response of an application over a new TCP connection.
     *
     * @param {Device} dev
     * @param {string} dstIp
     * @param {number} dstPort
     * @param {string} protocol
     * @param {object} request
     * @param {number} [srcPort]
     * @returns {object|null}
     */
    exchange(dev, dstIp, dstPort, protocol, request, srcPort = null) {
        const flowId = `${protocol}-${dev.id}-${++this.flowSeq}`;
        const inboxBefore = this.appInbox.length;
        if (!this.openTcp(dev, dstIp, dstPort, flowId, {app: {protocol, request}}, srcPort)) {
            return null;
        }
        this.runUntilIdle();
        return this.appInbox.slice(inboxBefore).find((m) => m.deviceId === dev.id && m.flowId === flowId) || null;
    }

    /**
     * An FTP command: login and command on port 21, then the data connection, passive (the client connects)
     * or active (the server connects back from port 20).
     *
     * @param {string} clientDeviceId
     * @param {string} serverIp
     * @param {object} command {command: 'ls'|'get'|'put', user, password, name, content, mode}
     * @returns {{success: boolean, code: number, text: string, files: ?Array, content: ?string}}
     */
    ftp(clientDeviceId, serverIp, command) {
        const dev = this.getDevice(clientDeviceId);
        const fail = (text, code = 0) => ({success: false, code, text});
        if (!dev || !dev.poweredOn || parseIPv4(serverIp) === null) {
            return fail('Invalid client or server address');
        }
        const request = {mode: 'passive', ...command};
        const activePort = this.ephemeralPortSeq++;
        const control = this.exchange(dev, serverIp, 21, 'FTP', {...request, port: activePort});
        if (!control || control.error) {
            return fail(control?.error || 'Control connection timed out');
        }
        if (control.code >= 400) {
            return fail(control.text, control.code);
        }
        let data;
        if (request.mode === 'active') {
            const server = Array.from(this.devices.values())
                .find((d) => Array.from(d.interfaces.values()).some((i) => i.ip === serverIp));
            const own = Array.from(dev.interfaces.values()).find((i) => i.ip)?.ip;
            dev.openPorts.add(activePort);
            const dial = {...request, channel: 'data', reverse: true};
            const back = server ? this.exchange(server, own, activePort, 'FTP', dial, 20) : null;
            dev.openPorts.delete(activePort);
            data = back && !back.error ? ftpData(server, request) : null;
        } else {
            data = this.exchange(dev, serverIp, control.port, 'FTP', {...request, channel: 'data'});
        }
        if (!data || data.error) {
            return fail('425 Can\'t open data connection.', 425);
        }
        return {success: data.code < 400, code: data.code, text: data.text, files: data.files, content: data.content};
    }

    /**
     * An IMAP command on port 143.
     *
     * @param {string} clientDeviceId
     * @param {string} serverIp
     * @param {object} command {command: 'list'|'fetch'|'move', user, folder, index, target}
     * @returns {{success: boolean, folders: Array<string>, messages: Array<object>}}
     */
    imap(clientDeviceId, serverIp, command) {
        const dev = this.getDevice(clientDeviceId);
        const res = dev?.poweredOn ? this.exchange(dev, serverIp, 143, 'IMAP', command) : null;
        return {success: Boolean(res?.ok), folders: res?.folders || [], messages: res?.messages || []};
    }

    /**
     * Load test of a web server (a subset of `ab -n requests -c concurrency url`).
     *
     * @param {string} clientDeviceId
     * @param {string} url
     * @param {number} requests
     * @param {number} concurrency
     * @returns {object}
     */
    loadTest(clientDeviceId, url, requests = 100, concurrency = 10) {
        const [, host, path = '/'] = String(url).replace(/^https?:\/\//i, '').match(/^([^/]+)(\/.*)?$/) || [];
        const first = host ? this.httpRequest(clientDeviceId, {host, path}) : null;
        const total = Math.min(100000, Math.max(1, Math.floor(requests) || 1));
        if (!first || !first.status) {
            return {success: false, error: first?.error || 'Invalid URL', requests: total, completed: 0, failed: total, rps: 0};
        }
        const server = Array.from(this.devices.values())
            .find((d) => Array.from(d.interfaces.values()).some((i) => i.ip === first.serverIp));
        const result = queueLoad(capacityOf(this, server, path), total, Math.max(1, Math.floor(concurrency) || 1), first.rttMs);
        const bad = first.status >= 400 ? total : result.failed;
        return {success: true, error: null, requests: total, concurrency, status: first.status, ...result, failed: bad};
    }

    /**
     * Process an incoming IPv6 packet (NDP NS/NA + ICMPv6 Echo Request/Reply + IPv6 routing).
     *
     * @param {Device} dev
     * @param {object} inIface
     * @param {object} frame
     */
    processIPv6(dev, inIface, frame) {
        const payload = frame.payload;

        // NDP Neighbor Solicitation / Advertisement.
        if (payload?.protocol === 'ICMPv6' && payload.type === 'ndp-ns') {
            if (frame.l3.srcIp && payload.senderMac) {
                dev.learnNdp(frame.l3.srcIp, payload.senderMac, inIface.name, this.now);
            }
            const targetNorm = formatIPv6(parseIPv6(payload.targetIp));
            if (inIface.ipv6 === targetNorm || inIface.ipv6LinkLocal === targetNorm) {
                const na = createIcmpv6Frame({
                    srcMac: inIface.mac,
                    dstMac: payload.senderMac,
                    srcIp: targetNorm,
                    dstIp: frame.l3.srcIp,
                    type: 'ndp-na',
                    targetIp: targetNorm,
                    senderMac: inIface.mac,
                    meta: {flowId: frame.meta?.flowId, originDevice: dev.id, createdAt: this.now},
                });
                this.transmit(dev, inIface, na);
            }
            return;
        }

        if (payload?.protocol === 'ICMPv6' && payload.type === 'ndp-na') {
            const targetNorm = formatIPv6(parseIPv6(payload.targetIp));
            dev.learnNdp(targetNorm, payload.senderMac, inIface.name, this.now);
            const queued = dev.ndpQueue.get(targetNorm);
            if (queued && queued.length > 0) {
                dev.ndpQueue.delete(targetNorm);
                for (const item of queued) {
                    const outIface = dev.getInterface(item.outIface);
                    if (!outIface) {
                        continue;
                    }
                    item.frame.l2.srcMac = outIface.mac;
                    item.frame.l2.dstMac = payload.senderMac;
                    this.transmit(dev, outIface, item.frame);
                }
            }
            return;
        }

        const dstIp6 = frame.l3.dstIp;
        const localIface = dev.findInterfaceByIPv6(dstIp6, (d, i) => this.isLinkUp(d, i));

        if (localIface) {
            if (payload?.protocol === 'ICMPv6') {
                if (payload.type === 'echo-request') {
                    this.originateIcmpv6(dev, dstIp6, frame.l3.srcIp, {
                        type: 'echo-reply',
                        icmpId: payload.icmpId,
                        seq: payload.seq,
                        flowId: frame.meta?.flowId,
                    });
                } else if (payload.type === 'echo-reply' || payload.type === 'time-exceeded') {
                    this.icmpInbox.push({
                        receivedAt: this.now,
                        deviceId: dev.id,
                        fromIp: frame.l3.srcIp,
                        fromDeviceId: frame.meta?.originDevice || null,
                        type: payload.type,
                        ttl: frame.l3.ttl,
                        icmpId: payload.icmpId,
                        seq: payload.seq,
                        flowId: frame.meta?.flowId || null,
                    });
                }
            }
            return;
        }

        if (!dev.ipv6Routing) {
            return;
        }

        const nextHopLimit = (frame.l3.ttl ?? 1) - 1;
        if (nextHopLimit <= 0) {
            return;
        }

        const routeRes = dev.lookupIPv6Route(dstIp6, (d, i) => this.isLinkUp(d, i));
        if (!routeRes) {
            this.recordTrace({
                action: 'drop',
                deviceId: dev.id,
                iface: inIface.name,
                packetId: frame.id,
                protocol: 'ICMPv6',
                reason: `No IPv6 route to ${dstIp6}`,
                frame: cloneFrame(frame),
            });
            return;
        }

        const fwd = cloneFrame(frame);
        fwd.l3.ttl = nextHopLimit;
        this.sendIPv6ViaRoute(dev, fwd, routeRes);
    }

    /**
     * Originate an ICMPv6 packet.
     *
     * @param {Device} dev
     * @param {string|null} srcIp6
     * @param {string} dstIp6
     * @param {object} opts
     * @returns {boolean}
     */
    originateIcmpv6(dev, srcIp6, dstIp6, opts) {
        const normDst = formatIPv6(parseIPv6(dstIp6));
        const routeRes = dev.lookupIPv6Route(normDst, (d, i) => this.isLinkUp(d, i));
        if (!routeRes) {
            return false;
        }
        const outIface = dev.getInterface(routeRes.outIface);
        const effSrc = srcIp6 || outIface?.ipv6 || outIface?.ipv6LinkLocal;
        if (!outIface || !effSrc) {
            return false;
        }
        const frame = createIcmpv6Frame({
            srcMac: outIface.mac,
            dstMac: BROADCAST_MAC,
            srcIp: effSrc,
            dstIp: normDst,
            hopLimit: opts.hopLimit ?? 64,
            type: opts.type,
            icmpId: opts.icmpId ?? 1,
            seq: opts.seq ?? 1,
            meta: {
                flowId: opts.flowId || null,
                originDevice: dev.id,
                createdAt: this.now,
            },
        });
        this.sendIPv6ViaRoute(dev, frame, routeRes);
        return true;
    }

    /**
     * Send an IPv6 frame using NDP resolution.
     *
     * @param {Device} dev
     * @param {object} frame
     * @param {{outIface: string, nextHopIp: string}} routeRes
     */
    sendIPv6ViaRoute(dev, frame, routeRes) {
        const outIface = dev.getInterface(routeRes.outIface);
        if (!outIface || !this.isLinkUp(dev, outIface)) {
            return;
        }
        if (outIface.media === 'serial') {
            frame.l2.srcMac = outIface.mac;
            frame.l2.dstMac = BROADCAST_MAC;
            this.transmit(dev, outIface, frame);
            return;
        }
        const ndp = dev.lookupNdp(routeRes.nextHopIp, this.now);
        if (ndp) {
            frame.l2.srcMac = outIface.mac;
            frame.l2.dstMac = ndp.mac;
            this.transmit(dev, outIface, frame);
            return;
        }
        const queue = dev.ndpQueue.get(routeRes.nextHopIp) || [];
        const needNs = queue.length === 0;
        queue.push({frame, outIface: outIface.name});
        dev.ndpQueue.set(routeRes.nextHopIp, queue);

        if (needNs) {
            const ns = createIcmpv6Frame({
                srcMac: outIface.mac,
                dstMac: BROADCAST_MAC,
                srcIp: outIface.ipv6 || outIface.ipv6LinkLocal,
                dstIp: routeRes.nextHopIp,
                type: 'ndp-ns',
                targetIp: routeRes.nextHopIp,
                senderMac: outIface.mac,
                meta: {flowId: frame.meta?.flowId, originDevice: dev.id, createdAt: this.now},
            });
            this.transmit(dev, outIface, ns);
        }
    }

    /**
     * Handle an ICMP packet addressed to this device.
     *
     * @param {Device} dev
     * @param {object} frame
     */
    processIcmpForSelf(dev, frame) {
        const icmp = frame.payload;
        if (icmp.type === 'echo-request') {
            this.originateIcmp(dev, frame.l3.dstIp, frame.l3.srcIp, {
                type: 'echo-reply',
                code: 0,
                icmpId: icmp.icmpId,
                seq: icmp.seq,
                flowId: frame.meta?.flowId,
            });
            return;
        }

        if (icmp.type === 'echo-reply' || icmp.type === 'time-exceeded' || icmp.type === 'dest-unreachable') {
            this.icmpInbox.push({
                receivedAt: this.now,
                deviceId: dev.id,
                fromIp: frame.l3.srcIp,
                fromDeviceId: frame.meta?.originDevice || null,
                type: icmp.type,
                code: icmp.code,
                ttl: frame.l3.ttl,
                icmpId: icmp.icmpId,
                seq: icmp.seq,
                flowId: frame.meta?.flowId || null,
            });
        }
    }

    /**
     * Originate an ICMP packet from a device and send via its routing table.
     *
     * @param {Device} dev
     * @param {string|null} srcIp
     * @param {string} dstIp
     * @param {object} opts
     * @returns {boolean}
     */
    originateIcmp(dev, srcIp, dstIp, opts) {
        const routeRes = dev.lookupRoute(dstIp, (d, i) => this.isLinkUp(d, i));
        if (!routeRes) {
            this.recordTrace({
                action: 'drop',
                deviceId: dev.id,
                iface: null,
                packetId: null,
                protocol: 'ICMP',
                reason: `No route to ${dstIp}`,
            });
            return false;
        }
        const outIface = dev.getInterface(routeRes.outIface);
        if (!outIface) {
            return false;
        }
        const effectiveSrcIp = srcIp || outIface.ip;
        if (!effectiveSrcIp) {
            return false;
        }

        const frame = createIcmpFrame({
            srcMac: outIface.mac,
            dstMac: BROADCAST_MAC,
            srcIp: effectiveSrcIp,
            dstIp,
            ttl: opts.ttl ?? 64,
            type: opts.type,
            code: opts.code ?? 0,
            icmpId: opts.icmpId ?? 1,
            seq: opts.seq ?? 1,
            originalDstIp: opts.originalDstIp ?? null,
            meta: {
                flowId: opts.flowId || null,
                originDevice: dev.id,
                createdAt: this.now,
            },
        });
        this.sendIPv4ViaRoute(dev, frame, routeRes);
        return true;
    }

    /**
     * Send an IPv4 frame using a resolved route (handles ARP lookup and queuing).
     *
     * @param {Device} dev
     * @param {object} frame
     * @param {{outIface: string, nextHopIp: string}} routeRes
     */
    sendIPv4ViaRoute(dev, frame, routeRes) {
        const outIface = dev.getInterface(routeRes.outIface);
        if (!outIface || !this.isLinkUp(dev, outIface)) {
            this.recordTrace({
                action: 'drop',
                deviceId: dev.id,
                iface: routeRes.outIface,
                packetId: frame.id,
                protocol: frame.payload?.protocol || 'IPv4',
                reason: 'Egress interface is down',
                frame: cloneFrame(frame),
            });
            return;
        }

        // GRE Tunnel encapsulation: wrap inner IPv4 packet inside outer GRE packet.
        if (outIface.isTunnel) {
            const srcIf = dev.getInterface(outIface.tunnelSource);
            const outerSrcIp = srcIf?.ip || outIface.tunnelSource;
            const outerDstIp = outIface.tunnelDestination;
            const outerRt = dev.lookupRoute(outerDstIp, (d, i) => this.isLinkUp(d, i));
            if (!outerSrcIp || !outerDstIp || !outerRt) {
                this.recordTrace({
                    action: 'drop',
                    deviceId: dev.id,
                    iface: outIface.name,
                    packetId: frame.id,
                    protocol: 'GRE',
                    reason: `No route to GRE tunnel destination ${outerDstIp}`,
                    frame: cloneFrame(frame),
                });
                return;
            }
            const outerOut = dev.getInterface(outerRt.outIface);
            const greFrame = createIPv4Frame({
                srcMac: outerOut.mac,
                dstMac: BROADCAST_MAC,
                srcIp: outerSrcIp,
                dstIp: outerDstIp,
                ttl: 64,
                nextProto: 'GRE',
                payload: {protocol: 'GRE', innerFrame: cloneFrame(frame)},
                meta: {flowId: frame.meta?.flowId, originDevice: dev.id, createdAt: this.now},
            });
            this.recordTrace({
                action: 'gre-encap',
                deviceId: dev.id,
                iface: outIface.name,
                packetId: greFrame.id,
                protocol: 'GRE',
                reason: `Encapsulated into GRE tunnel ${outerSrcIp} -> ${outerDstIp}`,
                frame: cloneFrame(greFrame),
            });
            this.sendIPv4ViaRoute(dev, greFrame, outerRt);
            return;
        }

        if (outIface.media === 'serial') {
            frame.l2.srcMac = outIface.mac;
            frame.l2.dstMac = BROADCAST_MAC;
            this.transmit(dev, outIface, frame);
            return;
        }

        const arpEntry = dev.lookupArp(routeRes.nextHopIp, this.now);
        if (arpEntry) {
            frame.l2.srcMac = outIface.mac;
            frame.l2.dstMac = arpEntry.mac;
            this.transmit(dev, outIface, frame);
            return;
        }

        const queue = dev.arpQueue.get(routeRes.nextHopIp) || [];
        const lastQueued = queue[queue.length - 1];
        const needArp = queue.length === 0 || lastQueued.frame.meta?.flowId !== frame.meta?.flowId;
        if (needArp) {
            queue.length = 0;
        }
        queue.push({frame, outIface: outIface.name});
        dev.arpQueue.set(routeRes.nextHopIp, queue);

        if (needArp) {
            const arpReq = createArpFrame({
                op: 'request',
                senderMac: outIface.mac,
                senderIp: outIface.ip,
                targetIp: routeRes.nextHopIp,
                meta: {
                    flowId: frame.meta?.flowId,
                    originDevice: dev.id,
                    createdAt: this.now,
                    httpPath: frame.meta?.httpPath,
                    sshUser: frame.meta?.sshUser,
                    sshPass: frame.meta?.sshPass,
                },
            });
            this.transmit(dev, outIface, arpReq);
        }
    }

    /**
     * Run a Ping (ICMP Echo Request) test from a source device to a target IPv4 address.
     *
     * @param {string} srcDeviceId
     * @param {string} dstIp
     * @param {object} [opts]
     * @returns {{success: boolean, sent: number, received: number, lost: number, replies: Array<object>}}
     */
    ping(srcDeviceId, dstIp, opts = {}) {
        const count = opts.count ?? 4;
        const ttl = opts.ttl ?? 64;
        const srcDev = this.getDevice(srcDeviceId);
        if (!srcDev || !srcDev.poweredOn || parseIPv4(dstIp) === null) {
            return {success: false, sent: 0, received: 0, lost: count, replies: []};
        }

        const flowId = `ping-${srcDeviceId}-${dstIp}-${this.now}`;
        const replies = [];
        let received = 0;

        for (let seq = 1; seq <= count; seq++) {
            const startTime = this.now;
            const inboxBefore = this.icmpInbox.length;
            const sentOk = this.originateIcmp(srcDev, null, dstIp, {
                type: 'echo-request',
                ttl,
                icmpId: 1,
                seq,
                flowId,
            });
            this.runUntilIdle();

            const matched = this.icmpInbox.slice(inboxBefore).find(
                (m) => m.deviceId === srcDeviceId && m.flowId === flowId && m.seq === seq
            );
            if (sentOk && matched && matched.type === 'echo-reply') {
                received++;
                replies.push({
                    seq,
                    status: 'reply',
                    from: matched.fromIp,
                    ttl: matched.ttl,
                    rttMs: matched.receivedAt - startTime,
                });
            } else if (matched && matched.type === 'dest-unreachable') {
                replies.push({
                    seq,
                    status: 'unreachable',
                    from: matched.fromIp,
                    rttMs: matched.receivedAt - startTime,
                });
            } else {
                replies.push({
                    seq,
                    status: 'timeout',
                    from: null,
                    rttMs: null,
                });
            }
        }

        return {
            success: received > 0,
            sent: count,
            received,
            lost: count - received,
            replies,
        };
    }

    /**
     * Run an IPv6 Ping (ICMPv6 Echo Request) test.
     *
     * @param {string} srcDeviceId
     * @param {string} dstIp6
     * @param {object} [opts]
     * @returns {{success: boolean, sent: number, received: number, lost: number, replies: Array<object>}}
     */
    ping6(srcDeviceId, dstIp6, opts = {}) {
        const count = opts.count ?? 4;
        const srcDev = this.getDevice(srcDeviceId);
        if (!srcDev || !srcDev.poweredOn || parseIPv6(dstIp6) === null) {
            return {success: false, sent: 0, received: 0, lost: count, replies: []};
        }

        const flowId = `ping6-${srcDeviceId}-${dstIp6}-${this.now}`;
        const replies = [];
        let received = 0;

        for (let seq = 1; seq <= count; seq++) {
            const startTime = this.now;
            const inboxBefore = this.icmpInbox.length;
            const sentOk = this.originateIcmpv6(srcDev, null, dstIp6, {
                type: 'echo-request',
                icmpId: 6,
                seq,
                flowId,
            });
            this.runUntilIdle();

            const matched = this.icmpInbox.slice(inboxBefore).find(
                (m) => m.deviceId === srcDeviceId && m.flowId === flowId && m.seq === seq && m.type === 'echo-reply'
            );
            if (sentOk && matched) {
                received++;
                replies.push({
                    seq,
                    status: 'reply',
                    from: matched.fromIp,
                    ttl: matched.ttl,
                    rttMs: matched.receivedAt - startTime,
                });
            } else {
                replies.push({seq, status: 'timeout', from: null, rttMs: null});
            }
        }

        return {success: received > 0, sent: count, received, lost: count - received, replies};
    }

    /**
     * Run a Traceroute from a source device to a target IPv4 address using incremental TTL.
     *
     * @param {string} srcDeviceId
     * @param {string} dstIp
     * @param {object} [opts]
     * @returns {{reached: boolean, hops: Array<object>}}
     */
    traceroute(srcDeviceId, dstIp, opts = {}) {
        const maxHops = opts.maxHops ?? 15;
        const srcDev = this.getDevice(srcDeviceId);
        if (!srcDev || !srcDev.poweredOn || parseIPv4(dstIp) === null) {
            return {reached: false, hops: []};
        }

        const flowId = `trace-${srcDeviceId}-${dstIp}-${this.now}`;
        const hops = [];
        let reached = false;

        for (let ttl = 1; ttl <= maxHops; ttl++) {
            const startTime = this.now;
            const inboxBefore = this.icmpInbox.length;
            const sentOk = this.originateIcmp(srcDev, null, dstIp, {
                type: 'echo-request',
                ttl,
                icmpId: 2,
                seq: ttl,
                flowId,
            });
            this.runUntilIdle();

            const matched = this.icmpInbox.slice(inboxBefore).find(
                (m) => m.deviceId === srcDeviceId && m.flowId === flowId && m.seq === ttl
            );

            if (!sentOk || !matched) {
                hops.push({hop: ttl, status: 'timeout', ip: null, deviceId: null, rttMs: null});
                continue;
            }

            hops.push({
                hop: ttl,
                status: matched.type,
                ip: matched.fromIp,
                deviceId: matched.fromDeviceId,
                rttMs: matched.receivedAt - startTime,
            });

            if (matched.type === 'echo-reply') {
                reached = true;
                break;
            }
            if (matched.type === 'dest-unreachable') {
                break;
            }
        }

        return {reached, hops};
    }

    /**
     * Request a DHCPv4 lease from a client device (supports direct server and DHCP Relay).
     *
     * @param {string} clientDeviceId
     * @param {string} [ifaceName='FastEthernet0']
     * @returns {{success: boolean, lease: object|null}}
     */
    requestDhcp(clientDeviceId, ifaceName = null) {
        const dev = this.getDevice(clientDeviceId);
        if (!dev || !dev.poweredOn) {
            return {success: false, lease: null};
        }
        let iface = ifaceName ? dev.getInterface(ifaceName) : null;
        if (!iface) {
            iface = Array.from(dev.interfaces.values()).find((i) => this.isLinkUp(dev, i)) || null;
        }
        if (!iface || !this.isLinkUp(dev, iface)) {
            return {success: false, lease: null};
        }

        const flowId = `dhcp-${clientDeviceId}-${this.now}-${this.flowSeq}`;
        const inboxBefore = this.appInbox.length;
        this.sendDhcpFromClient(dev, iface, flowId, {op: 'discover', xid: `0x${(++this.flowSeq).toString(16).padStart(8, '0')}`});
        this.runUntilIdle();

        const res = this.appInbox.slice(inboxBefore).find(
            (m) => m.protocol === 'DHCP' && m.deviceId === clientDeviceId && m.flowId === flowId
        );
        return {success: Boolean(res?.lease), lease: res?.lease || null};
    }

    /**
     * Perform a DNS lookup from a client device to its configured `dnsServer`.
     *
     * @param {string} clientDeviceId
     * @param {string} hostname
     * @param {string} [recordType='A']
     * @param {string} [serverIp] server to ask instead of the configured one
     * @returns {{found: boolean, hostname: string, type: string, value: string|null}}
     */
    dnsLookup(clientDeviceId, hostname, recordType = 'A', serverIp = null) {
        const dev = this.getDevice(clientDeviceId);
        const server = serverIp || dev?.dnsServer;
        const nothing = {found: false, hostname, type: recordType, value: null, answers: [], server: server || null};
        if (!dev || !dev.poweredOn || !server) {
            return nothing;
        }
        const rt = dev.lookupRoute(server, (d, i) => this.isLinkUp(d, i));
        if (!rt) {
            return nothing;
        }
        const outIface = dev.getInterface(rt.outIface);
        const flowId = `dns-${clientDeviceId}-${hostname}-${this.now}-${++this.flowSeq}`;
        const inboxBefore = this.appInbox.length;
        const query = createUdpFrame({
            srcMac: outIface.mac,
            srcIp: outIface.ip,
            dstIp: server,
            srcPort: this.ephemeralPortSeq++,
            dstPort: 53,
            payload: {
                protocol: 'DNS',
                op: 'query',
                hostname,
                recordType,
            },
            meta: {flowId, originDevice: dev.id, createdAt: this.now},
        });
        this.sendIPv4ViaRoute(dev, query, rt);
        this.runUntilIdle();

        const res = this.appInbox.slice(inboxBefore).find(
            (m) => m.protocol === 'DNS' && m.deviceId === clientDeviceId && m.flowId === flowId
        );
        if (!res) {
            return nothing;
        }
        return {found: res.found, hostname: res.hostname, type: res.type, value: res.value, answers: res.answers || [],
            authoritative: Boolean(res.authoritative), cached: Boolean(res.cached), referral: res.referral || null, server};
    }

    /**
     * Perform an HTTP GET request over TCP (with automatic DNS resolution if given a hostname).
     *
     * @param {string} clientDeviceId
     * @param {string} hostOrIp
     * @param {string} [path='/']
     * @returns {{success: boolean, status: number, body: string|null, serverIp: string|null, error: string|null}}
     */
    httpGet(clientDeviceId, hostOrIp, path = '/') {
        return this.httpRequest(clientDeviceId, {host: hostOrIp, path});
    }

    /**
     * An HTTP request over TCP, resolving a host name first.
     *
     * @param {string} clientDeviceId
     * @param {object} wanted {host, path, method, headers, body}
     * @returns {{success: boolean, status: number, statusText: string, body: ?string, headers: object, serverIp: ?string,
     *     error: ?string, rttMs: number}}
     */
    httpRequest(clientDeviceId, wanted) {
        const {host, path = '/', method = 'GET', headers = {}, body = null} = wanted;
        const failure = (error, serverIp = null) => (
            {success: false, status: 0, statusText: '', body: null, headers: {}, serverIp, error, rttMs: 0});
        const dev = this.getDevice(clientDeviceId);
        if (!dev || !dev.poweredOn) {
            return failure('Client device offline');
        }

        const [name, port = '80'] = String(dev.proxy || host).split(':');
        let targetIp = name;
        if (parseIPv4(name) === null) {
            const dnsRes = this.dnsLookup(clientDeviceId, name, 'A');
            if (!dnsRes.found || !dnsRes.value) {
                return failure(`DNS resolution failed for ${name}`);
            }
            targetIp = dnsRes.value;
        }

        const request = {method: method.toUpperCase(), path, headers: {Host: host, ...headers}, body};
        const flowId = `http-${clientDeviceId}-${targetIp}-${this.now}-${++this.flowSeq}`;
        const inboxBefore = this.appInbox.length;
        const started = this.now;
        if (!this.openTcp(dev, targetIp, Number(port), flowId, {request})) {
            return failure(`No route to ${targetIp}`, targetIp);
        }
        this.runUntilIdle();

        const res = this.appInbox.slice(inboxBefore).find(
            (m) => m.protocol === 'HTTP' && m.deviceId === clientDeviceId && m.flowId === flowId
        );
        if (!res) {
            return failure('Request timed out (blocked or unreachable)', targetIp);
        }
        return {
            success: res.status >= 200 && res.status < 400,
            status: res.status,
            statusText: STATUS_TEXT[res.status] || '',
            body: res.body ?? null,
            headers: res.headers || {},
            serverIp: targetIp,
            error: res.error ?? null,
            rttMs: this.now - started,
        };
    }

    /**
     * Test an SSH login over TCP/22 from a client device to a target router/switch IP.
     *
     * @param {string} clientDeviceId
     * @param {string} targetIp
     * @param {string} username
     * @param {string} password
     * @returns {{success: boolean, hostname: string|null, error: string|null}}
     */
    sshConnect(clientDeviceId, targetIp, username, password) {
        const dev = this.getDevice(clientDeviceId);
        if (!dev || !dev.poweredOn || parseIPv4(targetIp) === null) {
            return {success: false, hostname: null, error: 'Invalid client or target IP'};
        }
        const rt = dev.lookupRoute(targetIp, (d, i) => this.isLinkUp(d, i));
        if (!rt) {
            return {success: false, hostname: null, error: `No route to ${targetIp}`};
        }
        const outIface = dev.getInterface(rt.outIface);
        const flowId = `ssh-${clientDeviceId}-${targetIp}-${this.now}`;
        const inboxBefore = this.appInbox.length;
        const syn = createTcpFrame({
            srcMac: outIface.mac,
            srcIp: outIface.ip,
            dstIp: targetIp,
            srcPort: this.ephemeralPortSeq++,
            dstPort: 22,
            flags: ['SYN'],
            seq: 1000,
            payload: {protocol: 'TCP'},
            meta: {flowId, originDevice: dev.id, createdAt: this.now, sshUser: username, sshPass: password},
        });
        this.sendIPv4ViaRoute(dev, syn, rt);
        this.runUntilIdle();

        const res = this.appInbox.slice(inboxBefore).find(
            (m) => m.protocol === 'SSH' && m.deviceId === clientDeviceId && m.flowId === flowId
        );
        if (!res) {
            return {success: false, hostname: null, error: 'SSH timed out (blocked or unreachable)'};
        }
        if (res.error) {
            return {success: false, hostname: null, error: res.error};
        }
        return {
            success: Boolean(res.authenticated),
            hostname: res.hostname || null,
            error: res.authenticated ? null : 'Authentication failed',
        };
    }

    /**
     * Send a Syslog message (UDP/514) from a device to its configured `syslogServer`.
     *
     * @param {string} srcDeviceId
     * @param {string} severity
     * @param {string} message
     * @returns {boolean}
     */
    sendSyslog(srcDeviceId, severity, message) {
        const dev = this.getDevice(srcDeviceId);
        if (!dev || !dev.poweredOn || !dev.syslogServer) {
            return false;
        }
        const rt = dev.lookupRoute(dev.syslogServer, (d, i) => this.isLinkUp(d, i));
        if (!rt) {
            return false;
        }
        const outIf = dev.getInterface(rt.outIface);
        if (!outIf?.ip) {
            return false;
        }
        const pkt = createUdpFrame({
            srcMac: outIf.mac,
            srcIp: outIf.ip,
            dstIp: dev.syslogServer,
            srcPort: this.ephemeralPortSeq++,
            dstPort: 514,
            payload: {protocol: 'SYSLOG', host: dev.hostname, severity, message},
            meta: {flowId: `syslog-${this.now}`, originDevice: dev.id, createdAt: this.now},
        });
        this.sendIPv4ViaRoute(dev, pkt, rt);
        this.runUntilIdle();
        return true;
    }

    /**
     * Upload a file (e.g. running-config) to a TFTP server over UDP/69.
     *
     * @param {string} srcDeviceId
     * @param {string} serverIp
     * @param {string} filename
     * @param {string} content
     * @returns {{success: boolean, error: string|null}}
     */
    tftpUpload(srcDeviceId, serverIp, filename, content) {
        const dev = this.getDevice(srcDeviceId);
        if (!dev || !dev.poweredOn || parseIPv4(serverIp) === null) {
            return {success: false, error: 'Invalid device or TFTP server IP'};
        }
        const rt = dev.lookupRoute(serverIp, (d, i) => this.isLinkUp(d, i));
        if (!rt) {
            return {success: false, error: `No route to ${serverIp}`};
        }
        const outIf = dev.getInterface(rt.outIface);
        const flowId = `tftp-${srcDeviceId}-${filename}-${this.now}`;
        const inboxBefore = this.appInbox.length;
        const pkt = createUdpFrame({
            srcMac: outIf.mac,
            srcIp: outIf.ip,
            dstIp: serverIp,
            srcPort: this.ephemeralPortSeq++,
            dstPort: 69,
            payload: {protocol: 'TFTP', op: 'write', filename, content},
            meta: {flowId, originDevice: dev.id, createdAt: this.now},
        });
        this.sendIPv4ViaRoute(dev, pkt, rt);
        this.runUntilIdle();
        const res = this.appInbox.slice(inboxBefore).find((m) => m.protocol === 'TFTP' && m.flowId === flowId);
        return {success: Boolean(res?.success), error: res?.success ? null : 'TFTP upload timed out'};
    }

    /**
     * Send an email via SMTP (port 25) from a client device to a mail server.
     *
     * @param {string} srcDeviceId
     * @param {string} serverIp
     * @param {string} to
     * @param {string} subject
     * @param {string} body
     * @returns {{success: boolean, error: string|null}}
     */
    sendMail(srcDeviceId, serverIp, to, subject, body) {
        const dev = this.getDevice(srcDeviceId);
        if (!dev || !dev.poweredOn || parseIPv4(serverIp) === null) {
            return {success: false, error: 'Invalid device or mail server IP'};
        }
        const rt = dev.lookupRoute(serverIp, (d, i) => this.isLinkUp(d, i));
        if (!rt) {
            return {success: false, error: `No route to ${serverIp}`};
        }
        const outIf = dev.getInterface(rt.outIface);
        const flowId = `smtp-${srcDeviceId}-${this.now}`;
        const inboxBefore = this.appInbox.length;
        const pkt = createUdpFrame({
            srcMac: outIf.mac,
            srcIp: outIf.ip,
            dstIp: serverIp,
            srcPort: this.ephemeralPortSeq++,
            dstPort: 25,
            payload: {protocol: 'SMTP', op: 'send', from: `${dev.hostname.toLowerCase()}@netlab`, to, subject, body},
            meta: {flowId, originDevice: dev.id, createdAt: this.now},
        });
        this.sendIPv4ViaRoute(dev, pkt, rt);
        this.runUntilIdle();
        const res = this.appInbox.slice(inboxBefore).find((m) => m.protocol === 'SMTP' && m.flowId === flowId);
        return {success: Boolean(res?.success), error: res?.success ? null : 'SMTP send timed out'};
    }

    /**
     * Fetch mailbox messages via POP3 (port 110) from a mail server.
     *
     * @param {string} srcDeviceId
     * @param {string} serverIp
     * @param {string} user
     * @returns {{success: boolean, messages: Array<object>}}
     */
    fetchMail(srcDeviceId, serverIp, user) {
        const dev = this.getDevice(srcDeviceId);
        if (!dev || !dev.poweredOn || parseIPv4(serverIp) === null) {
            return {success: false, messages: []};
        }
        const rt = dev.lookupRoute(serverIp, (d, i) => this.isLinkUp(d, i));
        if (!rt) {
            return {success: false, messages: []};
        }
        const outIf = dev.getInterface(rt.outIface);
        const flowId = `pop3-${srcDeviceId}-${this.now}`;
        const inboxBefore = this.appInbox.length;
        const pkt = createUdpFrame({
            srcMac: outIf.mac,
            srcIp: outIf.ip,
            dstIp: serverIp,
            srcPort: this.ephemeralPortSeq++,
            dstPort: 110,
            payload: {protocol: 'POP3', op: 'fetch', user},
            meta: {flowId, originDevice: dev.id, createdAt: this.now},
        });
        this.sendIPv4ViaRoute(dev, pkt, rt);
        this.runUntilIdle();
        const res = this.appInbox.slice(inboxBefore).find((m) => m.protocol === 'POP3' && m.flowId === flowId);
        return {success: Boolean(res), messages: res?.messages || []};
    }

    /**
     * Serialize the full topology into netlab/v1 JSON format.
     *
     * @returns {object}
     */
    toJSON() {
        return {
            schema: 'netlab/v1',
            settings: {...this.settings},
            zones: [...this.zones],
            ...(this.notes.length > 0 ? {notes: this.notes.map((n) => ({...n}))} : {}),
            devices: Array.from(this.devices.values()).map((d) => d.toJSON()),
            links: Array.from(this.links.values())
                .filter((l) => l.cable !== CABLE_TYPES.WIRELESS && l.cable !== CABLE_TYPES.VIRTUAL)
                .map((l) => ({
                    id: l.id,
                    from: `${l.a.deviceId}:${l.a.iface}`,
                    to: `${l.b.deviceId}:${l.b.iface}`,
                    cable: l.cable,
                    locked: l.locked,
                    ...(l.wiring ? {wiring: JSON.parse(JSON.stringify(l.wiring))} : {}),
                    ...(l.media ? {media: {...l.media}} : {}),
                    ...(l.unidirectional ? {unidirectional: true} : {}),
                })),
        };
    }

    /**
     * Hydrate a NetworkSimulator instance from a netlab/v1 JSON object.
     *
     * @param {object} json
     * @returns {NetworkSimulator}
     */
    static fromJSON(json) {
        const sim = new NetworkSimulator({
            ...(json.settings || {}),
            zones: json.zones || [],
            notes: json.notes || [],
        });
        for (const devSpec of (json.devices || [])) {
            sim.addDevice(devSpec);
        }
        // Cables with a saved ID keep it; the others get IDs that no saved cable uses.
        for (const linkSpec of (json.links || [])) {
            const number = /^L(\d+)$/.exec(linkSpec.id || '');
            sim.linkSeq = Math.max(sim.linkSeq, number ? Number(number[1]) : 0);
        }
        for (const linkSpec of (json.links || [])) {
            const [devA, ifaceA] = linkSpec.from.split(':');
            const [devB, ifaceB] = linkSpec.to.split(':');
            sim.connect(
                devA,
                canonicalInterfaceName(ifaceA),
                devB,
                canonicalInterfaceName(ifaceB),
                linkSpec.cable || CABLE_TYPES.STRAIGHT,
                {id: linkSpec.id, locked: linkSpec.locked, wiring: linkSpec.wiring, media: linkSpec.media,
                    unidirectional: linkSpec.unidirectional}
            );
        }
        return sim;
    }
}
