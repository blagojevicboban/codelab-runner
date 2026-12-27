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
 * OSI-layered PDU / Packet / Frame primitives for NetLab simulator.
 *
 * @module     filter_netlab/engine/packet-lazy
 * @copyright  2026 Boban Blagojevic
 * @license    http://www.gnu.org/copyleft/gpl.html GNU GPL v3 or later
 */

/* eslint-disable jsdoc/check-param-names, jsdoc/require-param */
import {BROADCAST_MAC} from './ip-lazy.js';

let packetSeq = 0;

/**
 * Reset deterministic packet sequence counter (useful for reproducible tests).
 */
export function resetPacketIds() {
    packetSeq = 0;
}

/**
 * Allocate next deterministic packet ID.
 *
 * @returns {string}
 */
export function nextPacketId() {
    packetSeq += 1;
    return `pkt-${packetSeq}`;
}

/**
 * Create a structured Ethernet II frame / PDU.
 *
 * @param {object} opts
 * @returns {object}
 */
export function createFrame({
    srcMac,
    dstMac = BROADCAST_MAC,
    etherType = 'IPv4',
    vlanId = null,
    l3 = null,
    l4 = null,
    payload = null,
    meta = {},
}) {
    return {
        id: nextPacketId(),
        l2: {
            srcMac,
            dstMac,
            etherType,
            vlanId,
        },
        l3,
        l4,
        payload,
        meta: {
            flowId: meta.flowId || null,
            originDevice: meta.originDevice || null,
            createdAt: meta.createdAt ?? 0,
            ...meta,
        },
    };
}

/**
 * Create an ARP Request or ARP Reply frame.
 *
 * @param {object} opts
 * @returns {object}
 */
export function createArpFrame({
    op,
    senderMac,
    senderIp,
    targetMac = '00:00:00:00:00:00',
    targetIp,
    dstMac = op === 'request' ? BROADCAST_MAC : targetMac,
    vlanId = null,
    meta = {},
}) {
    return createFrame({
        srcMac: senderMac,
        dstMac,
        etherType: 'ARP',
        vlanId,
        payload: {
            protocol: 'ARP',
            op,
            senderMac,
            senderIp,
            targetMac,
            targetIp,
        },
        meta,
    });
}

/**
 * Create an IPv4 packet wrapped in an Ethernet II frame.
 *
 * @param {object} opts
 * @returns {object}
 */
export function createIPv4Frame({
    srcMac,
    dstMac,
    srcIp,
    dstIp,
    ttl = 64,
    nextProto = 'ICMP',
    vlanId = null,
    l4 = null,
    payload = null,
    meta = {},
}) {
    return createFrame({
        srcMac,
        dstMac,
        etherType: 'IPv4',
        vlanId,
        l3: {
            version: 4,
            srcIp,
            dstIp,
            ttl,
            nextProto,
        },
        l4,
        payload,
        meta,
    });
}

/**
 * Create an ICMP packet (echo-request, echo-reply, time-exceeded, dest-unreachable).
 *
 * @param {object} opts
 * @returns {object}
 */
export function createIcmpFrame({
    srcMac,
    dstMac,
    srcIp,
    dstIp,
    ttl = 64,
    type,
    code = 0,
    icmpId = 1,
    seq = 1,
    originalDstIp = null,
    vlanId = null,
    meta = {},
}) {
    return createIPv4Frame({
        srcMac,
        dstMac,
        srcIp,
        dstIp,
        ttl,
        nextProto: 'ICMP',
        vlanId,
        payload: {
            protocol: 'ICMP',
            type,
            code,
            icmpId,
            seq,
            originalDstIp,
        },
        meta,
    });
}

/**
 * Create a UDP packet wrapped in an IPv4 Ethernet II frame (used for DHCP, DNS, etc.).
 *
 * @param {object} opts
 * @returns {object}
 */
export function createUdpFrame({
    srcMac,
    dstMac = BROADCAST_MAC,
    srcIp,
    dstIp,
    srcPort,
    dstPort,
    ttl = 64,
    vlanId = null,
    payload = null,
    meta = {},
}) {
    return createIPv4Frame({
        srcMac,
        dstMac,
        srcIp,
        dstIp,
        ttl,
        nextProto: 'UDP',
        vlanId,
        l4: {
            protocol: 'UDP',
            srcPort,
            dstPort,
        },
        payload,
        meta,
    });
}

/**
 * Create a TCP segment wrapped in an IPv4 Ethernet II frame (used for HTTP, TCP handshake, ACL port filtering).
 *
 * @param {object} opts
 * @returns {object}
 */
export function createTcpFrame({
    srcMac,
    dstMac = BROADCAST_MAC,
    srcIp,
    dstIp,
    srcPort,
    dstPort,
    flags = ['SYN'],
    seq = 1,
    ack = 0,
    ttl = 64,
    vlanId = null,
    payload = null,
    meta = {},
}) {
    return createIPv4Frame({
        srcMac,
        dstMac,
        srcIp,
        dstIp,
        ttl,
        nextProto: 'TCP',
        vlanId,
        l4: {
            protocol: 'TCP',
            srcPort,
            dstPort,
            flags: [...flags],
            seq,
            ack,
        },
        payload,
        meta,
    });
}

/**
 * Create an IPv6 packet wrapped in an Ethernet II frame.
 *
 * @param {object} opts
 * @returns {object}
 */
export function createIPv6Frame({
    srcMac,
    dstMac = BROADCAST_MAC,
    srcIp,
    dstIp,
    hopLimit = 64,
    nextProto = 'ICMPv6',
    vlanId = null,
    l4 = null,
    payload = null,
    meta = {},
}) {
    return createFrame({
        srcMac,
        dstMac,
        etherType: 'IPv6',
        vlanId,
        l3: {
            version: 6,
            srcIp,
            dstIp,
            ttl: hopLimit,
            nextProto,
        },
        l4,
        payload,
        meta,
    });
}

/**
 * Create an ICMPv6 packet (echo-request, echo-reply, ndp-ns, ndp-na, time-exceeded).
 *
 * @param {object} opts
 * @returns {object}
 */
export function createIcmpv6Frame({
    srcMac,
    dstMac = BROADCAST_MAC,
    srcIp,
    dstIp,
    hopLimit = 64,
    type,
    icmpId = 1,
    seq = 1,
    targetIp = null,
    senderMac = null,
    vlanId = null,
    meta = {},
}) {
    return createIPv6Frame({
        srcMac,
        dstMac,
        srcIp,
        dstIp,
        hopLimit,
        nextProto: 'ICMPv6',
        vlanId,
        payload: {
            protocol: 'ICMPv6',
            type,
            icmpId,
            seq,
            targetIp,
            senderMac,
        },
        meta,
    });
}

/**
 * Deep-clone a frame so forwarding/flooding across multiple ports never shares mutable headers.
 *
 * @param {object} frame
 * @param {boolean} [newId=false]
 * @returns {object}
 */
export function cloneFrame(frame, newId = false) {
    return {
        id: newId ? nextPacketId() : frame.id,
        l2: frame.l2 ? {...frame.l2} : null,
        l3: frame.l3 ? {...frame.l3} : null,
        l4: frame.l4 ? {...frame.l4} : null,
        payload: frame.payload ? {...frame.payload} : null,
        meta: frame.meta ? {...frame.meta} : {},
    };
}
