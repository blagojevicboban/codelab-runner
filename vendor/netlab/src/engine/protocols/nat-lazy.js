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
 * NAT / PAT (Static NAT, Dynamic Pool, and Overload/PAT) translation engine.
 *
 * @module     filter_netlab/engine/protocols/nat-lazy
 * @copyright  2026 Boban Blagojevic
 * @license    http://www.gnu.org/copyleft/gpl.html GNU GPL v3 or later
 */

/* eslint-disable complexity */
import {evaluateAcl} from './acl-lazy.js';

/**
 * Translate a packet travelling from an inside interface to an outside interface.
 * Mutates `frame.l3.srcIp` (and `frame.l4.srcPort` / `payload.icmpId` for PAT) when translated.
 *
 * @param {object} dev Router device
 * @param {object} inIface Ingress interface
 * @param {object} outIface Egress interface
 * @param {object} frame
 * @param {number} now
 * @returns {object|null} Translation entry if NAT occurred, else null.
 */
export function translateInsideToOutside(dev, inIface, outIface, frame, now) {
    if (!dev.nat || inIface.natDirection !== 'inside' || outIface.natDirection !== 'outside') {
        return null;
    }

    const srcIp = frame.l3.srcIp;
    const proto = (frame.l3.nextProto || 'ip').toLowerCase();
    const localPort = frame.l4?.srcPort ?? frame.payload?.icmpId ?? 0;

    // 1. Static NAT rules take highest priority.
    for (const rule of (dev.nat.staticRules || [])) {
        if (rule.outsidePort !== undefined) {
            // A forwarded port: only the answers of that port take the address and port of the host.
            if (rule.insideLocal === srcIp && frame.l4?.srcPort === rule.insidePort) {
                frame.l3.srcIp = rule.insideGlobal;
                frame.l4.srcPort = rule.outsidePort;
                return forwarded(dev, rule, proto, frame.l3.dstIp, now);
            }
            continue;
        }
        if (rule.insideLocal === srcIp) {
            frame.l3.srcIp = rule.insideGlobal;
            return recordTranslation(dev, {
                type: 'static',
                protocol: proto,
                insideLocal: srcIp,
                insideGlobal: rule.insideGlobal,
                outsideLocal: frame.l3.dstIp,
                outsideGlobal: frame.l3.dstIp,
                localPort,
                globalPort: localPort,
                createdAt: now,
            });
        }
    }

    // 2. Dynamic NAT / PAT Overload rules.
    for (const rule of (dev.nat.overloadRules || [])) {
        const aclRes = evaluateAcl(dev, rule.aclId, frame);
        if (aclRes.action !== 'permit') {
            continue;
        }
        const outsideIface = rule.interface ? dev.getInterface(rule.interface) : outIface;
        const globalIp = rule.globalIp || outsideIface?.ip;
        if (!globalIp) {
            continue;
        }

        // Reuse existing PAT translation if present.
        let existing = dev.natTable.find(
            (e) => e.protocol === proto && e.insideLocal === srcIp && e.localPort === localPort
        );
        if (!existing) {
            const globalPort = rule.overload !== false
                ? allocatePatPort(dev, proto, globalIp, localPort)
                : localPort;
            existing = recordTranslation(dev, {
                type: rule.overload !== false ? 'pat' : 'dynamic',
                protocol: proto,
                insideLocal: srcIp,
                insideGlobal: globalIp,
                outsideLocal: frame.l3.dstIp,
                outsideGlobal: frame.l3.dstIp,
                localPort,
                globalPort,
                createdAt: now,
            });
        }

        frame.l3.srcIp = existing.insideGlobal;
        if (frame.l4 && frame.l4.srcPort !== undefined) {
            frame.l4.srcPort = existing.globalPort;
        } else if (frame.payload?.protocol === 'ICMP' && frame.payload.icmpId !== undefined) {
            frame.payload.icmpId = existing.globalPort;
        }
        return existing;
    }

    return null;
}

/**
 * Record the translation of a forwarded port.
 *
 * @param {object} dev
 * @param {object} rule
 * @param {string} proto
 * @param {string} outside address of the other side
 * @param {number} now
 * @returns {object}
 */
function forwarded(dev, rule, proto, outside, now) {
    return recordTranslation(dev, {type: 'forward', protocol: proto, insideLocal: rule.insideLocal,
        insideGlobal: rule.insideGlobal, outsideLocal: outside, outsideGlobal: outside, localPort: rule.insidePort,
        globalPort: rule.outsidePort, createdAt: now});
}

/**
 * Reverse-translate a packet returning from an outside interface toward the inside network.
 *
 * @param {object} dev Router device
 * @param {object} inIface Ingress interface
 * @param {object} frame
 * @returns {object|null} Translation entry if reverse-NAT occurred, else null.
 */
export function translateOutsideToInside(dev, inIface, frame) {
    if (!dev.nat || inIface.natDirection !== 'outside') {
        return null;
    }

    const dstIp = frame.l3.dstIp;
    const proto = (frame.l3.nextProto || 'ip').toLowerCase();
    const dstPort = frame.l4?.dstPort ?? frame.payload?.icmpId ?? 0;

    // 1. Check active NAT table first (handles PAT and dynamic NAT replies).
    const active = dev.natTable.find(
        (e) => e.insideGlobal === dstIp
            && (e.type === 'static' || (e.protocol === proto && e.globalPort === dstPort))
    );
    if (active) {
        frame.l3.dstIp = active.insideLocal;
        if (active.type === 'static') {
            // Static NAT maps addresses only; the ports (and the ICMP id) of this packet stay as they are.
            return active;
        }
        if (frame.l4 && frame.l4.dstPort !== undefined) {
            frame.l4.dstPort = active.localPort;
        } else if (frame.payload?.protocol === 'ICMP' && frame.payload.icmpId !== undefined) {
            frame.payload.icmpId = active.localPort;
        }
        return active;
    }

    // 2. Check configured static NAT rules (allows unsolicited inbound connections to static-NAT servers).
    for (const rule of (dev.nat.staticRules || [])) {
        if (rule.outsidePort !== undefined && frame.l4?.dstPort !== rule.outsidePort) {
            continue;
        }
        if (rule.insideGlobal === dstIp) {
            frame.l3.dstIp = rule.insideLocal;
            if (rule.outsidePort !== undefined) {
                frame.l4.dstPort = rule.insidePort;
            }
            return rule;
        }
    }

    return null;
}

/**
 * Allocate a free PAT port for (protocol, globalIp).
 *
 * @param {object} dev
 * @param {string} proto
 * @param {string} globalIp
 * @param {number} preferredPort
 * @returns {number}
 */
function allocatePatPort(dev, proto, globalIp, preferredPort) {
    const used = new Set(
        dev.natTable
            .filter((e) => e.protocol === proto && e.insideGlobal === globalIp)
            .map((e) => e.globalPort)
    );
    if (preferredPort > 0 && !used.has(preferredPort)) {
        return preferredPort;
    }
    for (let p = 1024; p < 65535; p++) {
        if (!used.has(p)) {
            return p;
        }
    }
    return preferredPort || 1024;
}

/**
 * Insert or refresh an entry in `dev.natTable`.
 *
 * @param {object} dev
 * @param {object} entry
 * @returns {object}
 */
function recordTranslation(dev, entry) {
    const idx = dev.natTable.findIndex(
        (e) => e.protocol === entry.protocol
            && e.insideLocal === entry.insideLocal
            && e.localPort === entry.localPort
    );
    if (idx >= 0) {
        dev.natTable[idx] = entry;
    } else {
        dev.natTable.push(entry);
    }
    return entry;
}
