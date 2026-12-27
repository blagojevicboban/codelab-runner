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
 * Cisco Unified Communications Manager Express commands: `telephony-service`, `ephone-dn`, `ephone`, and the show commands.
 *
 * @module     filter_netlab/cli/ios_n13-lazy
 * @copyright  2026 Boban Blagojevic
 * @license    http://www.gnu.org/copyleft/gpl.html GNU GPL v3 or later
 */

import {ephoneRows, macKey} from '../engine/protocols/voice-lazy.js';

const INCOMPLETE = '% Incomplete command.';
const invalid = (token) => `% Invalid input detected at '${token}'`;
const PROMPTS = {tel: '(config-telephony)#', dn: '(config-ephone-dn)#', ephone: '(config-ephone)#'};

/**
 * Prompt text of the sub-mode (without the host name).
 *
 * @param {object|null} ctx
 * @returns {string}
 */
export function n13Prompt(ctx) {
    return PROMPTS[ctx?.kind] || '(config)#';
}

/**
 * The telephony data of a router, created when it is first needed.
 *
 * @param {object} dev
 * @returns {object}
 */
function telephony(dev) {
    if (!dev.telephony) {
        dev.telephony = {maxEphones: 0, maxDn: 0, sourceIp: null, sourcePort: 2000, dns: {}, ephones: {}};
    }
    return dev.telephony;
}

/**
 * Enter the sub-mode of `ephone-dn N` or `ephone N`.
 *
 * @param {object} session
 * @param {object} dev
 * @param {string} kind dn or ephone
 * @param {string} tag
 * @param {boolean} negated
 * @returns {string}
 */
function enterTag(session, dev, kind, tag, negated) {
    const t = telephony(dev);
    const table = kind === 'dn' ? t.dns : t.ephones;
    const max = kind === 'dn' ? t.maxDn : t.maxEphones;
    if (!/^\d+$/.test(tag || '')) {
        return tag ? invalid(tag) : INCOMPLETE;
    }
    if (negated) {
        delete table[Number(tag)];
        return '';
    }
    if (Number(tag) < 1 || Number(tag) > max) {
        const [name, limit] = kind === 'dn' ? ['ephone-dn', 'max-dn'] : ['ephone', 'max-ephones'];
        return `% ${name} ${tag} is out of range (${limit} is ${max}).`;
    }
    if (!table[Number(tag)]) {
        table[Number(tag)] = kind === 'dn' ? {number: '', name: ''} : {mac: '', type: '7960', buttons: []};
    }
    session.n13Context = {kind, tag: Number(tag)};
    session.mode = 'config-voice';
    return '';
}

/**
 * Global commands: `telephony-service`, `ephone-dn N`, `ephone N`.
 *
 * @param {object} session IosSession
 * @param {string[]} args tokens without `no`
 * @param {boolean} negated
 * @returns {string|null} null when the command is not handled here
 */
export function n13Global(session, args, negated) {
    const dev = session.device;
    const word = (args[0] || '').toLowerCase();
    if (word === 'telephony-service') {
        if (negated) {
            dev.telephony = undefined;
            return '';
        }
        telephony(dev);
        session.n13Context = {kind: 'tel'};
        session.mode = 'config-voice';
        return '';
    }
    if (word === 'ephone-dn' || word === 'ephone') {
        if (!dev.telephony) {
            return '% Telephony-service is not configured.';
        }
        return enterTag(session, dev, word === 'ephone' ? 'ephone' : 'dn', args[1], negated);
    }
    return null;
}

/**
 * Commands of the telephony sub-modes.
 *
 * @param {object} session IosSession
 * @param {string[]} tokens
 * @returns {string}
 */
export function n13Config(session, tokens) {
    const dev = session.device;
    const negated = tokens[0]?.toLowerCase() === 'no';
    const args = negated ? tokens.slice(1) : tokens;
    const word = (args[0] || '').toLowerCase();
    const ctx = session.n13Context || {};
    const t = telephony(dev);
    if (word === 'end') {
        session.mode = 'priv';
        return '';
    }
    if (word === 'exit') {
        session.mode = 'config';
        return '';
    }
    if (word === 'ephone-dn' || word === 'ephone') {
        return enterTag(session, dev, word === 'ephone' ? 'ephone' : 'dn', args[1], negated);
    }
    if (ctx.kind === 'tel') {
        return telConfig(t, word, args, negated);
    }
    if (ctx.kind === 'dn') {
        return dnConfig(t.dns[ctx.tag], word, args, negated);
    }
    return ephoneConfig(t.ephones[ctx.tag], t, word, args, negated);
}

/**
 * `ip source-address <ip> [port <port>]`.
 *
 * @param {object} t telephony data
 * @param {string[]} args
 * @param {boolean} negated
 * @returns {string}
 */
function sourceAddress(t, args, negated) {
    if (negated) {
        t.sourceIp = null;
        return '';
    }
    if (!/^\d+\.\d+\.\d+\.\d+$/.test(args[2] || '')) {
        return args[2] ? invalid(args[2]) : INCOMPLETE;
    }
    t.sourceIp = args[2];
    t.sourcePort = (args[3] || '').toLowerCase() === 'port' && /^\d+$/.test(args[4] || '') ? Number(args[4]) : 2000;
    return '';
}

/**
 * @param {object} t telephony data
 * @param {string} word
 * @param {string[]} args
 * @param {boolean} negated
 * @returns {string}
 */
function telConfig(t, word, args, negated) {
    if (word === 'max-ephones' || word === 'max-dn') {
        const value = negated ? 0 : Number(args[1]);
        if (!negated && !/^\d+$/.test(args[1] || '')) {
            return args[1] ? invalid(args[1]) : INCOMPLETE;
        }
        t[word === 'max-dn' ? 'maxDn' : 'maxEphones'] = value;
        return '';
    }
    if (word === 'ip' && (args[1] || '').toLowerCase() === 'source-address') {
        return sourceAddress(t, args, negated);
    }
    if (['auto', 'create', 'system', 'service', 'dialplan-pattern', 'transfer-system'].includes(word)) {
        return '';
    }
    return invalid(args[0] || '');
}

/**
 * @param {object} dn
 * @param {string} word
 * @param {string[]} args
 * @param {boolean} negated
 * @returns {string}
 */
function dnConfig(dn, word, args, negated) {
    if (word === 'number') {
        if (!negated && !/^[0-9*#+.T]+$/.test(args[1] || '')) {
            return args[1] ? invalid(args[1]) : INCOMPLETE;
        }
        dn.number = negated ? '' : args[1];
        return '';
    }
    if (word === 'name') {
        dn.name = negated ? '' : args.slice(1).join(' ');
        return '';
    }
    return invalid(args[0] || '');
}

/**
 * @param {object} ephone
 * @param {object} t telephony data
 * @param {string} word
 * @param {string[]} args
 * @param {boolean} negated
 * @returns {string}
 */
function ephoneConfig(ephone, t, word, args, negated) {
    if (word === 'mac-address') {
        if (negated) {
            ephone.mac = '';
            return '';
        }
        const key = macKey(args[1]);
        if (key.length !== 12) {
            return args[1] ? invalid(args[1]) : INCOMPLETE;
        }
        ephone.mac = `${key.slice(0, 4)}.${key.slice(4, 8)}.${key.slice(8, 12)}`;
        return '';
    }
    if (word === 'type') {
        ephone.type = args[1] || '7960';
        return '';
    }
    if (word === 'button') {
        if (negated) {
            ephone.buttons = [];
            return '';
        }
        if (!args[1]) {
            return INCOMPLETE;
        }
        for (const spec of args.slice(1)) {
            const m = /^(\d+):(\d+)$/.exec(spec);
            if (!m) {
                return invalid(spec);
            }
            if (!t.dns[Number(m[2])]) {
                return `% ephone-dn ${m[2]} is not configured.`;
            }
            ephone.buttons = ephone.buttons.filter((b) => b.button !== Number(m[1]));
            ephone.buttons.push({button: Number(m[1]), dn: Number(m[2])});
        }
        ephone.buttons.sort((a, b) => a.button - b.button);
        return '';
    }
    return invalid(args[0] || '');
}

/**
 * Running-config lines of the telephony configuration.
 *
 * @param {object} dev
 * @returns {string[]}
 */
export function n13GlobalConfig(dev) {
    const t = dev.telephony;
    if (!t) {
        return [];
    }
    const lines = ['telephony-service', ` max-ephones ${t.maxEphones}`, ` max-dn ${t.maxDn}`];
    if (t.sourceIp) {
        lines.push(` ip source-address ${t.sourceIp} port ${t.sourcePort}`);
    }
    lines.push('!');
    for (const [n, dn] of Object.entries(t.dns)) {
        lines.push(`ephone-dn ${n}`);
        if (dn.number) {
            lines.push(` number ${dn.number}`);
        }
        if (dn.name) {
            lines.push(` name ${dn.name}`);
        }
        lines.push('!');
    }
    for (const [n, e] of Object.entries(t.ephones)) {
        lines.push(`ephone ${n}`);
        if (e.mac) {
            lines.push(` mac-address ${e.mac}`);
        }
        lines.push(` type ${e.type}`);
        if (e.buttons.length) {
            lines.push(` button ${e.buttons.map((b) => `${b.button}:${b.dn}`).join(' ')}`);
        }
        lines.push('!');
    }
    return lines;
}

/**
 * `show ephone [registered]`, `show ephone-dn`, `show telephony-service`, `show call history voice brief`.
 *
 * @param {object} session IosSession
 * @param {string[]} args
 * @returns {string|null}
 */
export function n13Show(session, args) {
    const dev = session.device;
    const word = (args[0] || '').toLowerCase();
    const t = dev.telephony;
    if (!['ephone', 'ephone-dn', 'telephony-service', 'call'].includes(word)) {
        return null;
    }
    if (!t) {
        return word === 'call' ? 'No call history.' : 'Telephony-service is not configured.';
    }
    if (word === 'telephony-service') {
        return [
            'CONFIG (Version=12.4)', '=====================',
            `Max phones:${t.maxEphones}`, `Max dn:${t.maxDn}`,
            `IP source address: ${t.sourceIp || 'not set'}, port: ${t.sourcePort}`,
        ].join('\n');
    }
    if (word === 'ephone-dn') {
        return Object.entries(t.dns).map(([n, d]) => `ephone-dn ${n}  number ${d.number || '-'}  name ${d.name || '-'}`).join('\n');
    }
    if (word === 'call') {
        return (dev.callLog || []).map((c) => `${c.time}ms  ${c.from} -> ${c.to}  ${c.result}`).join('\n') || 'No call history.';
    }
    const onlyRegistered = (args[1] || '').toLowerCase() === 'registered';
    const rows = ephoneRows(session.sim, dev).filter((r) => !onlyRegistered || r.registered);
    return rows.map((r) => [
        `ephone-${r.ephoneId}[${Number(r.ephoneId) - 1}] Mac:${r.mac || '-'} TCP socket:[${r.registered ? 1 : -1}]`,
        ` State=${r.registered ? 'REGISTERED' : 'UNREGISTERED'}  number ${r.number || '-'}`,
        ` IP:${r.phone ? r.phone.getInterface('FastEthernet0').ip || '-' : '-'}  ${r.phone ? r.phone.hostname : 'no such phone'}`,
    ].join('\n')).join('\n') || 'No ephones configured.';
}
