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
 * Management commands: NTP, SNMP, `service timestamps`, `clock set`, logging levels, RSA keys for SSH, AAA, `access-class` on
 * the vty lines and IP SLA ICMP echo probes.
 *
 * @module     filter_netlab/cli/ios_n9-lazy
 * @copyright  2026 Boban Blagojevic
 * @license    http://www.gnu.org/copyleft/gpl.html GNU GPL v3 or later
 */

/* eslint-disable complexity */
import {clockText} from '../engine/diagnostics-lazy.js';
import {parseIPv4} from '../engine/ip-lazy.js';

const is = (token, keyword) => Boolean(token) && keyword.startsWith(token.toLowerCase());
const INCOMPLETE = '% Incomplete command.';
const LEVELS = ['emergencies', 'alerts', 'critical', 'errors', 'warnings', 'notifications', 'informational', 'debugging'];
const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];

/**
 * Normalise a logging level (name or digit) to its name, or null.
 *
 * @param {string|undefined} text
 * @returns {string|null}
 */
function levelName(text) {
    if (/^[0-7]$/.test(text || '')) {
        return LEVELS[Number(text)];
    }
    return LEVELS.find((l) => text && l.startsWith(text.toLowerCase())) || null;
}

/**
 * Global configuration commands handled here.
 *
 * @param {object} session IosSession
 * @param {string[]} args tokens without `no`
 * @param {boolean} negated
 * @returns {string|null} null when the command is not handled here
 */
export function n9Global(session, args, negated) {
    const dev = session.device;
    const word = (args[0] || '').toLowerCase();
    const done = () => {
        session.sim.converge();
        return '';
    };
    if (word === 'ntp') {
        return ntpCommand(dev, args.slice(1), negated, done);
    }
    if (word === 'snmp-server') {
        return snmpCommand(dev, args.slice(1), negated);
    }
    if (word === 'service' && is(args[1], 'timestamps') && args[1].length >= 2) {
        return timestampsCommand(dev, args.slice(2), negated);
    }
    if (word === 'clock' && is(args[1], 'timezone')) {
        dev.timezone = negated ? undefined : {name: args[2] || 'UTC', hours: Number(args[3] || 0), minutes: Number(args[4] || 0)};
        return args[2] || negated ? '' : INCOMPLETE;
    }
    if (word === 'logging' && ['buffered', 'console', 'trap', 'on'].some((k) => is(args[1], k) && args[1].length >= 2)) {
        return loggingCommand(dev, args.slice(1), negated);
    }
    if (word === 'crypto' && is(args[1], 'key')) {
        return cryptoCommand(dev, args.slice(2), negated, done);
    }
    if (word === 'aaa') {
        return aaaCommand(dev, args.slice(1), negated);
    }
    if (word === 'ip' && is(args[1], 'ssh') && args[1].length >= 2) {
        return sshOption(dev, args.slice(2), negated);
    }
    if (word === 'ip' && args[1]?.toLowerCase() === 'sla') {
        return slaGlobal(session, args.slice(2), negated);
    }
    return null;
}

/**
 * `ntp server <ip>` and `ntp master [stratum]`.
 *
 * @param {object} dev
 * @param {string[]} args
 * @param {boolean} negated
 * @param {Function} done
 * @returns {string}
 */
function ntpCommand(dev, args, negated, done) {
    dev.ntp = dev.ntp || {servers: []};
    if (is(args[0], 'server')) {
        if (parseIPv4(args[1]) === null) {
            return args[1] ? '% Invalid IP address' : INCOMPLETE;
        }
        dev.ntp.servers = negated
            ? dev.ntp.servers.filter((s) => s !== args[1])
            : [...new Set([...dev.ntp.servers, args[1]])];
        return done();
    }
    if (is(args[0], 'master')) {
        if (negated) {
            delete dev.ntp.master;
        } else {
            const stratum = args[1] === undefined ? 8 : Number(args[1]);
            if (!(stratum >= 1 && stratum <= 15)) {
                return '% Invalid stratum (1-15)';
            }
            dev.ntp.master = stratum;
        }
        return done();
    }
    if (['authenticate', 'trusted-key', 'authentication-key', 'update-calendar'].some((k) => is(args[0], k))) {
        return '';
    }
    return `% Invalid input detected at '${args[0] || ''}'`;
}

/**
 * `snmp-server community|location|contact|host|enable`.
 *
 * @param {object} dev
 * @param {string[]} args
 * @param {boolean} negated
 * @returns {string}
 */
function snmpCommand(dev, args, negated) {
    const snmp = dev.snmp = dev.snmp || {communities: [], hosts: []};
    const word = (args[0] || '').toLowerCase();
    if (word === 'community') {
        if (!args[1]) {
            return INCOMPLETE;
        }
        snmp.communities = snmp.communities.filter((c) => c.name !== args[1]);
        const access = ['ro', 'rw'].find((a) => is(args[2], a) && args[2].length === 2);
        if (!negated && !access) {
            return args[2] ? `% Invalid input detected at '${args[2]}'` : INCOMPLETE;
        }
        if (!negated) {
            snmp.communities.push({name: args[1], access, acl: args[3] || null});
        }
        return '';
    }
    if (word === 'location' || word === 'contact') {
        snmp[word] = negated ? null : args.slice(1).join(' ');
        return args[1] || negated ? '' : INCOMPLETE;
    }
    if (word === 'host') {
        if (parseIPv4(args[1]) === null) {
            return args[1] ? '% Invalid IP address' : INCOMPLETE;
        }
        snmp.hosts = snmp.hosts.filter((h) => h.ip !== args[1]);
        if (!negated) {
            snmp.hosts.push({ip: args[1], community: args[args.length - 1], version: args.includes('3') ? '3' : '2c'});
        }
        return '';
    }
    if (word === 'enable' && is(args[1], 'traps')) {
        snmp.traps = !negated;
        return '';
    }
    return `% Invalid input detected at '${args[0] || ''}'`;
}

/**
 * `service timestamps log|debug datetime|uptime [msec] [localtime] [show-timezone] [year]`.
 *
 * @param {object} dev
 * @param {string[]} args after `timestamps`
 * @param {boolean} negated
 * @returns {string}
 */
function timestampsCommand(dev, args, negated) {
    const kinds = ['log', 'debug'].filter((k) => !args[0] || is(args[0], k));
    if (!kinds.length) {
        return `% Invalid input detected at '${args[0]}'`;
    }
    const rest = args.slice(1).map((a) => a.toLowerCase());
    const mode = ['datetime', 'uptime'].find((m) => rest.some((a) => is(a, m))) || null;
    if (!negated && !mode) {
        return INCOMPLETE;
    }
    dev.timestamps = dev.timestamps || {};
    for (const kind of kinds) {
        dev.timestamps[kind] = negated
            ? {mode: 'none'}
            : {mode, msec: rest.includes('msec'), year: rest.includes('year'), localtime: rest.includes('localtime')};
    }
    return '';
}

/**
 * `logging buffered [size] [level]`, `logging console [level]`, `logging trap <level>`, `logging on`.
 *
 * @param {object} dev
 * @param {string[]} args
 * @param {boolean} negated
 * @returns {string}
 */
function loggingCommand(dev, args, negated) {
    const logging = dev.logging = dev.logging || {};
    const kind = ['buffered', 'console', 'trap', 'on'].find((k) => is(args[0], k));
    if (kind === 'on') {
        logging.on = !negated;
        return '';
    }
    if (negated) {
        logging[kind] = kind === 'buffered' ? null : undefined;
        return '';
    }
    const level = levelName(args.slice(1).find((a) => levelName(a)));
    if (kind === 'trap' && !level) {
        return args[1] ? `% Invalid input detected at '${args[1]}'` : INCOMPLETE;
    }
    const size = args.slice(1).find((a) => /^\d{4,}$/.test(a));
    logging[kind] = kind === 'buffered' ? {size: Number(size || 8192), level: level || 'debugging'} : (level || 'debugging');
    return '';
}

/**
 * `crypto key generate rsa [modulus N]` and `crypto key zeroize rsa`.
 *
 * @param {object} dev
 * @param {string[]} args after `key`
 * @param {boolean} negated
 * @param {Function} done
 * @returns {string}
 */
function cryptoCommand(dev, args, negated, done) {
    if (is(args[0], 'zeroize') || (negated && is(args[0], 'generate'))) {
        dev.rsaKeys = null;
        done();
        return '% Keypair has been deleted.';
    }
    if (!is(args[0], 'generate') || !is(args[1], 'rsa')) {
        return args[0] ? `% Invalid input detected at '${args[0]}'` : INCOMPLETE;
    }
    if (!dev.domainName) {
        return '% Please define a domain-name first.';
    }
    const at = args.findIndex((a) => is(a, 'modulus'));
    const bits = at >= 0 ? Number(args[at + 1]) : 512;
    if (!(bits >= 360 && bits <= 4096)) {
        return '% Invalid modulus (360-4096 bits)';
    }
    dev.rsaKeys = {name: `${dev.hostname}.${dev.domainName}`, modulus: bits};
    done();
    return `The name for the keys will be: ${dev.rsaKeys.name}\n% The key modulus size is ${bits} bits\n`
        + `% Generating ${bits} bit RSA keys, keys will be non-exportable...[OK]`;
}

/**
 * `aaa new-model` and `aaa authentication|authorization login|exec <list> <methods>`.
 *
 * @param {object} dev
 * @param {string[]} args
 * @param {boolean} negated
 * @returns {string}
 */
function aaaCommand(dev, args, negated) {
    const aaa = dev.aaa = dev.aaa || {newModel: false, authentication: {}, authorization: {}};
    if (is(args[0], 'new-model')) {
        aaa.newModel = !negated;
        return '';
    }
    const kind = ['authentication', 'authorization', 'accounting'].find((k) => is(args[0], k));
    if (!kind) {
        return `% Invalid input detected at '${args[0] || ''}'`;
    }
    if (!aaa.newModel) {
        return '% AAA not enabled: enter aaa new-model first';
    }
    if (kind === 'accounting') {
        return '';
    }
    const [, scope, list, ...methods] = args;
    if (!scope || !list || (!negated && methods.length === 0)) {
        return INCOMPLETE;
    }
    const known = (m) => ['local', 'none', 'enable', 'line', 'group'].includes(m.toLowerCase()) || /^(radius|tacacs\+)$/i.test(m);
    const bad = methods.find((m) => !known(m));
    if (bad) {
        return `% Invalid input detected at '${bad}'`;
    }
    aaa[kind][`${scope.toLowerCase()} ${list}`] = negated ? undefined : methods.map((m) => m.toLowerCase());
    return '';
}

/**
 * `ip ssh time-out|authentication-retries|version`.
 *
 * @param {object} dev
 * @param {string[]} args after `ssh`
 * @param {boolean} negated
 * @returns {string|null} null for `version`, which the old handler also uses to enable SSH
 */
function sshOption(dev, args, negated) {
    dev.ssh = dev.ssh || {version: 2, timeout: 120, retries: 3};
    if (is(args[0], 'version')) {
        dev.ssh.version = Number(args[1]) === 1 ? 1 : 2;
        return null;
    }
    const key = {'time-out': 'timeout', 'authentication-retries': 'retries'}[
        ['time-out', 'authentication-retries'].find((k) => is(args[0], k))];
    if (!key) {
        return null;
    }
    const value = Number(args[1]);
    if (!negated && !(value >= 1 && value <= (key === 'timeout' ? 120 : 5))) {
        return key === 'timeout' ? '% Invalid time-out (1-120 seconds)' : '% Invalid retries (0-5)';
    }
    dev.ssh[key] = negated ? {timeout: 120, retries: 3}[key] : value;
    return '';
}

/**
 * `ip sla <n>`, `no ip sla <n>` and `ip sla schedule <n> ...`.
 *
 * @param {object} session
 * @param {string[]} args after `sla`
 * @param {boolean} negated
 * @returns {string}
 */
function slaGlobal(session, args, negated) {
    const dev = session.device;
    dev.ipSla = dev.ipSla || {};
    if (is(args[0], 'schedule')) {
        const entry = dev.ipSla[args[1]];
        if (!entry) {
            return '%Entry number does not exist';
        }
        entry.scheduled = !negated;
        if (entry.scheduled) {
            runProbe(session, entry);
        }
        return '';
    }
    if (!/^\d+$/.test(args[0] || '')) {
        return args[0] ? `% Invalid input detected at '${args[0]}'` : INCOMPLETE;
    }
    if (negated) {
        delete dev.ipSla[args[0]];
        return '';
    }
    dev.ipSla[args[0]] = dev.ipSla[args[0]] || {id: Number(args[0]), type: null, target: null, frequency: 60, timeout: 5000,
        scheduled: false, sent: 0, ok: 0, lastRtt: null, lastCode: null};
    session.currentSla = dev.ipSla[args[0]];
    session.mode = 'config-ip-sla';
    return '';
}

/**
 * Commands of `(config-ip-sla)#` and `(config-ip-sla-echo)#`.
 *
 * @param {object} session
 * @param {string[]} tokens
 * @returns {string}
 */
export function n9Sla(session, tokens) {
    const negated = tokens[0].toLowerCase() === 'no';
    const args = negated ? tokens.slice(1) : tokens;
    const entry = session.currentSla;
    const word = (args[0] || '').toLowerCase();
    if (word === 'exit' || word === 'end') {
        session.mode = word === 'exit' ? 'config' : 'priv';
        session.currentSla = null;
        return '';
    }
    if (word === 'icmp-echo' || word === 'icmp-jitter') {
        if (parseIPv4(args[1]) === null) {
            return args[1] ? '% Invalid IP address' : INCOMPLETE;
        }
        entry.type = 'icmp-echo';
        entry.target = args[1];
        entry.source = args[2] && is(args[2], 'source-interface') ? args[3] : null;
        return '';
    }
    if (word === 'frequency' || word === 'timeout' || word === 'threshold') {
        const value = Number(args[1]);
        if (!(value >= 1)) {
            return args[1] ? '% Invalid value' : INCOMPLETE;
        }
        entry[word] = value;
        return '';
    }
    return `% Invalid input detected at '${tokens[0]}'`;
}

/**
 * Run one probe of an IP SLA entry (the simulator has no background clock, so a probe runs when it is scheduled and
 * every time the statistics are shown).
 *
 * @param {object} session
 * @param {object} entry
 */
function runProbe(session, entry) {
    if (!entry.target) {
        return;
    }
    const res = session.sim.ping(session.device.id, entry.target, {count: 1});
    entry.sent++;
    entry.lastCode = res.received > 0 ? 'OK' : 'Timeout';
    entry.lastRtt = res.received > 0 ? (res.replies?.[0]?.rttMs ?? 1) : null;
    entry.lastAt = session.sim.now;
    entry.ok += res.received > 0 ? 1 : 0;
}

/**
 * Commands of a vty line handled here.
 *
 * @param {object} session
 * @param {string[]} args without `no`
 * @param {boolean} negated
 * @returns {string|null}
 */
export function n9Line(session, args, negated) {
    const target = session.currentLine === 'vty' ? session.device.lines.vty : session.device.lines.console;
    const word = (args[0] || '').toLowerCase();
    if (word === 'access-class') {
        if (session.currentLine !== 'vty') {
            return '% access-class is only for the vty lines';
        }
        if (negated) {
            target.accessClass = null;
            return '';
        }
        if (!args[1] || !['in', 'out'].includes((args[2] || '').toLowerCase())) {
            return args[1] ? '% Usage: access-class <acl> in|out' : INCOMPLETE;
        }
        target.accessClass = args[1];
        return '';
    }
    if (word === 'exec-timeout') {
        target.execTimeout = negated ? null : `${Number(args[1] || 10)} ${Number(args[2] || 0)}`;
        return '';
    }
    if (word === 'login' && is(args[1], 'authentication') && args[2]) {
        target.loginAuthentication = negated ? null : args[2];
        return '';
    }
    return null;
}

/**
 * `clock set HH:MM:SS <day> <month> <year>` (EXEC).
 *
 * @param {object} session
 * @param {string[]} tokens
 * @returns {string|null}
 */
export function n9Exec(session, tokens) {
    if (!(is(tokens[0], 'clock') && tokens[0].length >= 2 && is(tokens[1], 'set'))) {
        return null;
    }
    const time = /^(\d{1,2}):(\d{2})(?::(\d{2}))?$/.exec(tokens[2] || '');
    const rest = tokens.slice(3);
    const monthAt = rest.findIndex((t) => MONTHS.includes(t.slice(0, 3).toLowerCase()));
    const numbers = rest.filter((t) => /^\d+$/.test(t)).map(Number);
    if (!time || monthAt < 0 || numbers.length < 2) {
        return time ? '% Invalid input detected at the clock date' : INCOMPLETE;
    }
    const [day, year] = numbers[0] > 31 ? [numbers[1], numbers[0]] : numbers;
    const when = Date.UTC(year, MONTHS.indexOf(rest[monthAt].slice(0, 3).toLowerCase()), day,
        Number(time[1]), Number(time[2]), Number(time[3] || 0));
    if (Number.isNaN(when) || Number(time[1]) > 23 || Number(time[2]) > 59 || day < 1 || day > 31) {
        return '% Invalid date or time';
    }
    session.device.clockBase = when - session.sim.now;
    session.sim.converge();
    return '';
}

/**
 * Show commands handled here.
 *
 * @param {object} session
 * @param {string[]} args after `show`
 * @returns {string|null}
 */
export function n9Show(session, args) {
    const dev = session.device;
    const word = (args[0] || '').toLowerCase();
    if (word === 'ntp' && is(args[1], 'status')) {
        const s = dev.ntpStatus;
        const freq = 'nominal freq is 250.0000 Hz, actual freq is 250.0000 Hz, precision is 2**10';
        return s?.synced
            ? `Clock is synchronized, stratum ${s.stratum}, reference is ${s.reference}\n${freq}\n`
              + 'ntp uptime is 100 (1/100 of seconds), resolution is 4000\nreference time is available\n'
              + 'clock offset is 0.0000 msec, root delay is 0.00 msec'
            : `Clock is unsynchronized, stratum 16, no reference clock\n${freq}`;
    }
    if (word === 'ntp' && is(args[1], 'associations')) {
        const lines = ['      address         ref clock       st   when   poll reach  delay  offset   disp'];
        for (const ip of (dev.ntp?.servers || [])) {
            const mark = dev.ntpStatus?.reference === ip ? '*~' : ' ~';
            const stratum = dev.ntpStatus?.synced ? dev.ntpStatus.stratum - 1 : 16;
            lines.push(`${mark}${ip.padEnd(16)}${'127.127.1.1'.padEnd(16)}${String(stratum).padEnd(5)}`
                + `${'12'.padEnd(7)}${'64'.padEnd(5)}${'377'.padEnd(7)}${'1.000'.padEnd(7)}${'0.000'.padEnd(8)}0.030`);
        }
        lines.push(' * sys.peer, # selected, + candidate, - outlyer, x falseticker, ~ configured');
        return lines.join('\n');
    }
    if (word === 'clock' && is(args[1], 'detail')) {
        let source = dev.clockBase !== undefined ? 'user configuration' : 'hardware calendar';
        if (dev.ntpStatus?.synced) {
            source = 'NTP';
        }
        return `${clockText(dev, session.sim.now)}\nTime source is ${source}`;
    }
    if (word === 'snmp') {
        return showSnmp(dev, args);
    }
    if (word === 'ip' && is(args[1], 'ssh') && args[1].length >= 2) {
        const keys = dev.sshEnabled && dev.rsaKeys !== null;
        const ssh = dev.ssh || {version: 2, timeout: 120, retries: 3};
        return `${keys ? `SSH Enabled - version ${ssh.version === 1 ? '1.5' : '2.0'}` : 'SSH Disabled - version 2.0'}\n`
            + `Authentication timeout: ${ssh.timeout} secs; Authentication retries: ${ssh.retries}`;
    }
    if (word === 'crypto' && is(args[1], 'key')) {
        return dev.rsaKeys
            ? `% Key pair was generated at: 0:00:00 UTC Jan 1 2026\nKey name: ${dev.rsaKeys.name}\nKey type: RSA KEYS\n`
              + ` Usage: General Purpose Key\n Key is not exportable.\n Key Data:\n  ${dev.rsaKeys.modulus} bit modulus`
            : '% No Key Pairs.';
    }
    if (word === 'ip' && args[1]?.toLowerCase() === 'sla') {
        return showSla(session, args.slice(2));
    }
    if (word === 'aaa' && is(args[1], 'method-lists')) {
        return Object.entries(dev.aaa?.authentication || {}).filter(([, m]) => m)
            .map(([key, m]) => `${key}: ${m.join(' ')}`).join('\n');
    }
    return null;
}

/**
 * `show snmp [community]`.
 *
 * @param {object} dev
 * @param {string[]} args
 * @returns {string}
 */
function showSnmp(dev, args) {
    const snmp = dev.snmp;
    if (is(args[1], 'community')) {
        return (snmp?.communities || []).map((c) => `Community name: ${c.name}\nCommunity Index: ${c.name}\n`
            + `Community SecurityName: ${c.name}\nstorage-type: nonvolatile\tactive\n`).join('\n');
    }
    if (!snmp) {
        return '%SNMP agent not enabled';
    }
    return [`Chassis: NL${String(dev.id).toUpperCase()}`, ...(snmp.contact ? [`Contact: ${snmp.contact}`] : []),
        ...(snmp.location ? [`Location: ${snmp.location}`] : []),
        '0 SNMP packets input', '0 SNMP packets output',
        `SNMP global trap: ${snmp.traps ? 'enabled' : 'disabled'}`,
        ...(snmp.hosts || []).map((h) => `Logging to ${h.ip}.162, 0/10, 0 sent, 0 dropped.`)].join('\n');
}

/**
 * `show ip sla configuration|statistics`.
 *
 * @param {object} session
 * @param {string[]} args after `sla`
 * @returns {string}
 */
function showSla(session, args) {
    const entries = Object.values(session.device.ipSla || {});
    if (!entries.length) {
        return '';
    }
    if (is(args[0], 'configuration')) {
        return entries.map((e) => [`IP SLAs Infrastructure Engine-III`, `Entry number: ${e.id}`,
            `Type of operation to perform: ${e.type || 'unknown'}`,
            `Target address/Source address: ${e.target || '-'}/${e.source || '-'}`,
            `Operation frequency (seconds): ${e.frequency}`, `Operation timeout (milliseconds): ${e.timeout}`,
            e.scheduled
                ? `Schedule: Operation frequency (seconds): ${e.frequency}, Life: Forever, Start time: Start Time already passed`
                : 'Schedule: Not scheduled']
            .join('\n')).join('\n\n');
    }
    if (is(args[0], 'statistics')) {
        return ['IPSLAs Latest Operation Statistics', ...entries.flatMap((e) => {
            if (e.scheduled) {
                runProbe(session, e);
            }
            const rtt = e.lastRtt === null ? 'NoConnection/Busy/Timeout' : `${e.lastRtt} milliseconds`;
            return ['', `IPSLA operation id: ${e.id}`, `        Latest RTT: ${rtt}`,
                `Latest operation start time: ${clockText(session.device, e.lastAt ?? session.sim.now)}`,
                `Latest operation return code: ${e.lastCode || 'Unknown'}`, `Number of successes: ${e.ok}`,
                `Number of failures: ${e.sent - e.ok}`, `Operation time to live: ${e.scheduled ? 'Forever' : '0'}`];
        })].join('\n');
    }
    return args[0] ? `% Invalid input detected at '${args[0]}'` : INCOMPLETE;
}

/**
 * Global running-config lines of this module.
 *
 * @param {object} dev
 * @returns {string[]}
 */
export function n9GlobalConfig(dev) {
    const lines = [];
    for (const kind of ['log', 'debug']) {
        const t = dev.timestamps?.[kind];
        if (t?.mode === 'none') {
            lines.push(`no service timestamps ${kind}`);
        } else if (t) {
            const options = [t.msec && 'msec', t.localtime && 'localtime', t.year && 'year'].filter(Boolean);
            lines.push(['service timestamps', kind, t.mode, ...options].join(' '));
        }
    }
    if (dev.timezone) {
        const tz = dev.timezone;
        lines.push(['clock timezone', tz.name, tz.hours, ...(tz.minutes ? [tz.minutes] : [])].join(' '));
    }
    const lg = dev.logging;
    if (lg?.buffered === null) {
        lines.push('no logging buffered');
    } else if (lg?.buffered) {
        lines.push(`logging buffered ${lg.buffered.size}${lg.buffered.level === 'debugging' ? '' : ` ${lg.buffered.level}`}`);
    }
    if (lg?.console) {
        lines.push(`logging console ${lg.console}`);
    }
    if (lg?.trap) {
        lines.push(`logging trap ${lg.trap}`);
    }
    if (dev.aaa?.newModel) {
        lines.push('aaa new-model');
        for (const kind of ['authentication', 'authorization']) {
            for (const [key, methods] of Object.entries(dev.aaa[kind] || {})) {
                if (methods) {
                    lines.push(`aaa ${kind} ${key} ${methods.join(' ')}`);
                }
            }
        }
    }
    if (dev.ssh && (dev.ssh.version === 1 || dev.ssh.timeout !== 120 || dev.ssh.retries !== 3)) {
        lines.push(`ip ssh version ${dev.ssh.version}`);
        if (dev.ssh.timeout !== 120) {
            lines.push(`ip ssh time-out ${dev.ssh.timeout}`);
        }
        if (dev.ssh.retries !== 3) {
            lines.push(`ip ssh authentication-retries ${dev.ssh.retries}`);
        }
    }
    if (dev.ntp?.master !== undefined) {
        lines.push(`ntp master ${dev.ntp.master}`);
    }
    for (const server of (dev.ntp?.servers || [])) {
        lines.push(`ntp server ${server}`);
    }
    const snmp = dev.snmp;
    for (const c of (snmp?.communities || [])) {
        lines.push(`snmp-server community ${c.name} ${c.access.toUpperCase()}${c.acl ? ` ${c.acl}` : ''}`);
    }
    for (const key of ['location', 'contact']) {
        if (snmp?.[key]) {
            lines.push(`snmp-server ${key} ${snmp[key]}`);
        }
    }
    for (const h of (snmp?.hosts || [])) {
        lines.push(`snmp-server host ${h.ip} version ${h.version} ${h.community}`);
    }
    if (snmp?.traps) {
        lines.push('snmp-server enable traps');
    }
    for (const e of Object.values(dev.ipSla || {})) {
        lines.push(`ip sla ${e.id}`);
        if (e.target) {
            lines.push(` icmp-echo ${e.target}${e.source ? ` source-interface ${e.source}` : ''}`);
        }
        lines.push(` frequency ${e.frequency}`, '!');
        if (e.scheduled) {
            lines.push(`ip sla schedule ${e.id} life forever start-time now`);
        }
    }
    return lines;
}

/**
 * Extra `line vty` lines of the running-config.
 *
 * @param {object} line lines.vty or lines.console
 * @returns {string[]}
 */
export function n9LineConfig(line) {
    return [
        ...(line?.loginAuthentication ? [` login authentication ${line.loginAuthentication}`] : []),
        ...(line?.accessClass ? [` access-class ${line.accessClass} in`] : []),
        ...(line?.execTimeout ? [` exec-timeout ${line.execTimeout}`] : []),
    ];
}
