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
 * Extended CCNA & IPv6 protocol convergence engines:
 * - EIGRP (AD 90, AS matching, bandwidth+delay metric, redistribution)
 * - VRRP (Master/Backup election and virtual MAC)
 * - CDP & LLDP neighbor discovery
 * - STP PortFast & BPDU Guard enforcement
 * - OSPF DR/BDR roles, ABR multi-area tagging, and redistribution
 * - IPv6 SLAAC/RA autoconfiguration & OSPFv3 routing
 *
 * @module     filter_netlab/engine/protocols/ccna_ext-lazy
 * @copyright  2026 Boban Blagojević
 * @license    http://www.gnu.org/copyleft/gpl.html GNU GPL v3 or later
 */

/* eslint-disable complexity, max-depth */
import {sameSubnet, subnetInfo} from '../ip-lazy.js';
import {macToEui64, parseIPv6CIDR} from '../ipv6-lazy.js';
import {redistributionAllowed} from './policy-lazy.js';

export const AD_EIGRP = 90;
export const AD_OSPFV3 = 110;

/**
 * Find directly adjacent L3 router peers across an interface (traversing L2 switches/hubs).
 *
 * @param {object} sim
 * @param {object} dev
 * @param {object} iface
 * @returns {Array<{device: object, iface: object}>}
 */
export function findL3Peers(sim, dev, iface) {
    if (!iface.linkId || !sim.isLinkUp(dev, iface)) {
        return [];
    }
    const visited = new Set([`${dev.id}:${iface.name}`]);
    const queue = [{d: dev, i: iface}];
    const peers = [];
    while (queue.length > 0) {
        const {d, i} = queue.shift();
        if (!i.linkId || !sim.isLinkUp(d, i)) {
            continue;
        }
        const link = sim.links.get(i.linkId);
        if (!link) {
            continue;
        }
        const end = link.a.deviceId === d.id && link.a.iface === i.name ? link.b : link.a;
        const pd = sim.getDevice(end.deviceId);
        if (!pd || !pd.poweredOn) {
            continue;
        }
        const pi = pd.getInterface(end.iface);
        if (!pi || !pi.adminUp) {
            continue;
        }
        const key = `${pd.id}:${pi.name}`;
        if (visited.has(key)) {
            continue;
        }
        visited.add(key);
        if (pd.type === 'hub' || pd.type === 'switch' || pd.type === 'sniffer') {
            for (const p of pd.interfaces.values()) {
                if (p.name !== pi.name && sim.isLinkUp(pd, p) && p.stpState !== 'blocking') {
                    queue.push({d: pd, i: p});
                }
            }
        } else if (pd.id !== dev.id) {
            peers.push({device: pd, iface: pi});
        }
    }
    return peers;
}

/**
 * Enforce STP BPDU Guard on PortFast ports connected to another switch.
 *
 * @param {object} sim
 */
export function convergeBpduGuard(sim) {
    for (const dev of sim.devices.values()) {
        if (!dev.isSwitch() || !dev.poweredOn) {
            continue;
        }
        for (const iface of dev.interfaces.values()) {
            iface.bpduErrDisabled = false;
            if (!iface.bpduGuard || !iface.linkId || !iface.adminUp) {
                continue;
            }
            const link = sim.links.get(iface.linkId);
            if (!link) {
                continue;
            }
            const end = link.a.deviceId === dev.id && link.a.iface === iface.name ? link.b : link.a;
            const peer = sim.getDevice(end.deviceId);
            if (peer && peer.poweredOn && peer.isSwitch() && peer.stpEnabled) {
                iface.bpduErrDisabled = true;
            }
        }
    }
}

/**
 * Resolve Dynamic Trunking Protocol: a `dynamic desirable|auto` port becomes a trunk or an access port
 * depending on the mode of the port at the other end of the cable.
 *
 * @param {object} sim
 */
export function convergeDtp(sim) {
    for (const dev of sim.devices.values()) {
        if (!dev.isSwitch()) {
            continue;
        }
        for (const iface of dev.interfaces.values()) {
            if (!iface.dtp) {
                continue;
            }
            let trunk = false;
            const link = iface.linkId ? sim.links.get(iface.linkId) : null;
            if (link && !iface.nonegotiate) {
                const end = link.a.deviceId === dev.id && link.a.iface === iface.name ? link.b : link.a;
                const peer = sim.getDevice(end.deviceId)?.getInterface(end.iface);
                if (peer && !peer.nonegotiate) {
                    const peerActive = peer.dtp ? peer.dtp === 'desirable' : peer.mode === 'trunk';
                    const peerPassive = peer.dtp === 'auto';
                    trunk = peerActive || (iface.dtp === 'desirable' && peerPassive);
                }
            }
            iface.mode = trunk ? 'trunk' : 'access';
        }
    }
}

/**
 * Compute directly connected CDP and LLDP neighbor tables for all powered-on network devices.
 *
 * @param {object} sim
 */
export function convergeCdpLldp(sim) {
    for (const dev of sim.devices.values()) {
        dev.cdpNeighbors = [];
        dev.lldpNeighbors = [];
        if (!dev.poweredOn) {
            continue;
        }
        const cdpOn = dev.cdpRun !== false;
        const lldpOn = dev.lldpRun !== false;
        for (const iface of dev.interfaces.values()) {
            if (!iface.linkId || !sim.isLinkUp(dev, iface)) {
                continue;
            }
            const link = sim.links.get(iface.linkId);
            if (!link) {
                continue;
            }
            const end = link.a.deviceId === dev.id && link.a.iface === iface.name ? link.b : link.a;
            const peer = sim.getDevice(end.deviceId);
            if (!peer || !peer.poweredOn) {
                continue;
            }
            let cap = 'H';
            if (peer.type === 'router') {
                cap = 'R';
            } else if (peer.isSwitch()) {
                cap = 'S';
            }
            const entry = {
                deviceId: peer.hostname,
                localIface: iface.name,
                holdtime: 150,
                capability: cap,
                platform: peer.model || peer.type.toUpperCase(),
                portId: end.iface,
            };
            if (cdpOn && iface.cdpEnabled !== false) {
                dev.cdpNeighbors.push(entry);
            }
            if (lldpOn) {
                dev.lldpNeighbors.push({...entry, holdtime: 120});
            }
        }
    }
}

/**
 * Converge EIGRP (AD 90, AS matching, composite metric, static/connected redistribution).
 *
 * @param {object} sim
 */
export function convergeEigrp(sim) {
    for (const d of sim.devices.values()) {
        d.dynamicRoutes = d.dynamicRoutes.filter((r) => r.type !== 'D' && r.type !== 'D EX');
        d.eigrpNeighbors = [];
    }
    const routers = Array.from(sim.devices.values()).filter(
        (d) => d.poweredOn && d.ipRouting && d.eigrp && Number(d.eigrp.asNumber) > 0
    );
    if (routers.length === 0) {
        return;
    }

    const tables = new Map();
    for (const r of routers) {
        const map = new Map();
        for (const iface of r.interfaces.values()) {
            if (!iface.ip || !sim.isLinkUp(r, iface)) {
                continue;
            }
            const info = subnetInfo(iface.ip, iface.prefix);
            if (!info) {
                continue;
            }
            const matched = (r.eigrp.networks || []).some(
                (n) => sameSubnet(iface.ip, n.network || n, info.prefix) || sameSubnet(iface.ip, n.network || n, 8)
            );
            const redistributed = (r.eigrp.redistribute || []).includes('connected')
                && redistributionAllowed(r, r.eigrp, 'connected', {network: info.network, prefix: info.prefix, iface: iface.name});
            if (matched || redistributed) {
                map.set(`${info.network}/${info.prefix}`, {
                    type: 'C-EIGRP',
                    network: info.network,
                    prefix: info.prefix,
                    mask: info.mask,
                    nextHop: null,
                    iface: iface.name,
                    ad: AD_EIGRP,
                    metric: Math.round(10000000 / Math.max(1, iface.speed || 100)) * 256,
                });
            }
        }
        if ((r.eigrp.redistribute || []).includes('static')) {
            for (const sr of r.staticRoutes) {
                const key = `${sr.network}/${sr.prefix}`;
                if (!map.has(key) && redistributionAllowed(r, r.eigrp, 'static', sr)) {
                    map.set(key, {
                        type: 'D EX',
                        network: sr.network,
                        prefix: sr.prefix,
                        mask: sr.mask,
                        nextHop: sr.nextHop,
                        iface: sr.iface,
                        ad: 170,
                        metric: 2560000,
                    });
                }
            }
        }
        tables.set(r.id, map);
    }

    // Build neighbor list & relax routes (Bellman-Ford / DUAL).
    const peerLinks = new Map();
    for (const r of routers) {
        const adj = [];
        for (const iface of r.interfaces.values()) {
            if (!iface.ip || !sim.isLinkUp(r, iface)) {
                continue;
            }
            for (const p of findL3Peers(sim, r, iface)) {
                if (p.device.eigrp && Number(p.device.eigrp.asNumber) === Number(r.eigrp.asNumber)
                    && p.iface.ip && sameSubnet(iface.ip, p.iface.ip, iface.prefix)) {
                    adj.push({peer: p.device, localIface: iface, peerIp: p.iface.ip});
                    if (!r.eigrpNeighbors.some((n) => n.address === p.iface.ip)) {
                        r.eigrpNeighbors.push({address: p.iface.ip, iface: iface.name, as: r.eigrp.asNumber});
                    }
                }
            }
        }
        peerLinks.set(r.id, adj);
    }

    for (let iter = 0; iter < routers.length + 2; iter++) {
        let changed = false;
        for (const r of routers) {
            const myMap = tables.get(r.id);
            for (const {peer, localIface, peerIp} of (peerLinks.get(r.id) || [])) {
                const peerMap = tables.get(peer.id);
                const hopCost = Math.round(10000000 / Math.max(1, localIface.speed || 100)) * 256 + 2560;
                for (const [key, route] of peerMap.entries()) {
                    const candMetric = route.metric + hopCost;
                    const existing = myMap.get(key);
                    if (!existing || candMetric < existing.metric) {
                        myMap.set(key, {
                            type: route.type === 'D EX' ? 'D EX' : 'D',
                            network: route.network,
                            prefix: route.prefix,
                            mask: route.mask,
                            nextHop: peerIp,
                            iface: localIface.name,
                            ad: route.type === 'D EX' ? 170 : AD_EIGRP,
                            metric: candMetric,
                        });
                        changed = true;
                    }
                }
            }
        }
        if (!changed) {
            break;
        }
    }

    for (const r of routers) {
        const myMap = tables.get(r.id);
        for (const route of myMap.values()) {
            if (route.type === 'D' || (route.type === 'D EX' && route.nextHop)) {
                r.dynamicRoutes.push(route);
            }
        }
    }
}

/**
 * Converge VRRP Master/Backup election across all routers with VRRP-enabled interfaces.
 *
 * @param {object} sim
 * @returns {Array<object>}
 */
export function convergeVrrp(sim) {
    const groups = new Map();
    for (const dev of sim.devices.values()) {
        for (const iface of dev.interfaces.values()) {
            if (!iface.vrrp?.virtualIp) {
                continue;
            }
            if (!dev.poweredOn || !sim.isLinkUp(dev, iface)) {
                iface.vrrp.state = 'Init';
                continue;
            }
            const key = `${iface.vrrp.group}:${iface.vrrp.virtualIp}`;
            if (!groups.has(key)) {
                groups.set(key, []);
            }
            groups.get(key).push({dev, iface});
        }
    }
    const summary = [];
    for (const members of groups.values()) {
        members.sort((a, b) => (b.iface.vrrp.priority - a.iface.vrrp.priority)
            || String(b.iface.ip || '').localeCompare(String(a.iface.ip || '')));
        members.forEach((m, idx) => {
            const grpHex = Number(m.iface.vrrp.group).toString(16).padStart(2, '0');
            m.iface.vrrp.state = idx === 0 ? 'Master' : 'Backup';
            m.iface.vrrp.virtualMac = `00:00:5e:00:01:${grpHex}`;
            summary.push({
                device: m.dev.id,
                iface: m.iface.name,
                group: m.iface.vrrp.group,
                virtualIp: m.iface.vrrp.virtualIp,
                state: m.iface.vrrp.state,
            });
        });
    }
    return summary;
}

/**
 * Advertise a default route (`default-information originate`) and connected networks (`redistribute connected`)
 * of an OSPF router to the other OSPF routers as external type 2 routes.
 *
 * @param {object} r Redistributing router
 * @param {Array<object>} ospfRouters
 */
function injectOspfExternal(r, ospfRouters) {
    const external = [];
    const hasDefault = r.staticRoutes.some((sr) => sr.network === '0.0.0.0' && Number(sr.prefix) === 0);
    if (r.ospf.defaultOriginate && (r.ospf.defaultAlways || hasDefault)) {
        external.push({network: '0.0.0.0', prefix: 0, mask: '0.0.0.0'});
    }
    if ((r.ospf.redistribute || []).includes('connected')) {
        for (const iface of r.interfaces.values()) {
            const info = iface.ip ? subnetInfo(iface.ip, iface.prefix) : null;
            const route = info && {network: info.network, prefix: info.prefix, iface: iface.name};
            if (info && iface.adminUp && redistributionAllowed(r, r.ospf, 'connected', route)) {
                external.push({network: info.network, prefix: info.prefix, mask: info.mask});
            }
        }
    }
    for (const other of ospfRouters) {
        const direct = (other.ospfNeighbors || []).find((n) => n.deviceId === r.id);
        let pathToR = other.dynamicRoutes.find((rt) => rt.type === 'O' && rt.nextHop);
        if (direct) {
            pathToR = {nextHop: direct.address, iface: direct.iface};
        }
        if (other.id === r.id) {
            pathToR = null;
        }
        for (const ext of external) {
            const known = other.dynamicRoutes.some((rt) => rt.network === ext.network && rt.prefix === ext.prefix)
                || other.getRoutingTable().some((rt) => rt.network === ext.network && rt.prefix === ext.prefix);
            if (pathToR && !known) {
                other.dynamicRoutes.push({
                    type: 'O E2', ...ext, nextHop: pathToR.nextHop, iface: pathToR.iface, ad: 110, metric: 1,
                });
            }
        }
    }
}

/**
 * Enhance OSPF with DR/BDR election per broadcast segment and static redistribution (`O E2`).
 *
 * @param {object} sim
 */
export function convergeOspfExt(sim) {
    const ospfRouters = Array.from(sim.devices.values()).filter((d) => d.poweredOn && d.ipRouting && d.ospf);
    for (const r of ospfRouters) {
        const areas = new Set((r.ospf.networks || []).map((n) => Number(n.area ?? 0)));
        r.ospf.isAbr = areas.size > 1;
        for (const n of (r.ospfNeighbors || [])) {
            const peer = sim.getDevice(n.neighborId) || ospfRouters.find((d) => (d.ospf.routerId || d.id) === n.neighborId);
            const myRid = r.ospf.routerId || r.id;
            const peerRid = peer?.ospf?.routerId || n.neighborId;
            n.role = myRid > peerRid ? 'BDR' : 'DR';
        }
        injectOspfExternal(r, ospfRouters);
        if ((r.ospf.redistribute || []).includes('static')) {
            for (const other of ospfRouters) {
                if (other.id === r.id) {
                    continue;
                }
                const pathToR = other.dynamicRoutes.find((rt) => rt.type === 'O' && rt.nextHop);
                if (!pathToR) {
                    continue;
                }
                for (const sr of r.staticRoutes.filter((s) => redistributionAllowed(r, r.ospf, 'static', s))) {
                    const exists = other.dynamicRoutes.some((rt) => rt.network === sr.network && rt.prefix === sr.prefix);
                    if (!exists) {
                        other.dynamicRoutes.push({
                            type: 'O E2',
                            network: sr.network,
                            prefix: sr.prefix,
                            mask: sr.mask,
                            nextHop: pathToR.nextHop,
                            iface: pathToR.iface,
                            ad: 110,
                            metric: 20,
                        });
                    }
                }
            }
        }
    }
}

/**
 * Converge IPv6 SLAAC/RA autoconfiguration (OSPFv3 and EIGRP for IPv6 are in ipv6_n11).
 *
 * @param {object} sim
 */
export function convergeIPv6Ext(sim) {
    // 1. SLAAC / Router Advertisement: hosts with ipv6Autoconfig inherit /64 prefix + EUI-64 + router link-local GW.
    for (const dev of sim.devices.values()) {
        if (!dev.poweredOn) {
            continue;
        }
        for (const iface of dev.interfaces.values()) {
            if (!iface.ipv6Autoconfig || !iface.linkId || !sim.isLinkUp(dev, iface)) {
                continue;
            }
            const peers = findL3Peers(sim, dev, iface);
            const raRouter = peers.find((p) => p.device.ipv6Routing && p.iface.ipv6 && Number(p.iface.ipv6Prefix) === 64
                && !p.iface.raSuppress);
            if (raRouter) {
                const cidr = parseIPv6CIDR(`${raRouter.iface.ipv6}/64`);
                if (cidr) {
                    const addr = macToEui64(iface.mac, cidr.network);
                    if (addr) {
                        iface.setIPv6(addr, 64);
                        dev.ipv6DefaultGateway = raRouter.iface.ipv6 || raRouter.iface.ipv6LinkLocal;
                    }
                }
            }
        }
    }
}
