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
 * File service (FTP with active and passive data connections) and IMAP, both over TCP.
 *
 * @module     filter_netlab/engine/protocols/apps-lazy
 * @copyright  2026 Boban Blagojevic
 * @license    http://www.gnu.org/copyleft/gpl.html GNU GPL v3 or later
 */

export const FTP_PASSIVE_PORT = 50000;

/**
 * Whether a device accepts a new TCP connection on a port.
 *
 * @param {object} dev
 * @param {number} port
 * @returns {boolean}
 */
export function listens(dev, port) {
    if (dev.openPorts.has(port)) {
        return true;
    }
    return (port === 80 && Boolean(dev.http?.enabled))
        || (port === 22 && dev.sshEnabled)
        || (port === 21 && Boolean(dev.ftp?.enabled))
        || (port === 143 && Boolean(dev.mail?.enabled))
        || Boolean(dev.forwardProxy?.enabled && port === (dev.forwardProxy.port || 8080));
}

/**
 * Whether the login of an FTP request is valid.
 *
 * @param {object} ftp
 * @param {object} request
 * @returns {boolean}
 */
function ftpLogin(ftp, request) {
    if (request.user === 'anonymous') {
        return Boolean(ftp.anonymous);
    }
    return ftp.users[request.user] !== undefined && ftp.users[request.user] === request.password;
}

/**
 * Reply of the FTP server on the control connection.
 *
 * @param {object} dev
 * @param {object} request {command, user, password, mode, name, port}
 * @returns {object} {code, text}
 */
function ftpControl(dev, request) {
    if (!ftpLogin(dev.ftp, request)) {
        return {code: 530, text: '530 Login incorrect.'};
    }
    if (request.command === 'put' && request.user === 'anonymous') {
        return {code: 550, text: '550 Permission denied.'};
    }
    if (request.command === 'get' && dev.ftp.files[request.name] === undefined) {
        return {code: 550, text: '550 File not found.'};
    }
    if (request.mode === 'active') {
        return {code: 200, text: '200 PORT command successful.'};
    }
    dev.openPorts.add(FTP_PASSIVE_PORT);
    return {code: 227, text: `227 Entering Passive Mode, port ${FTP_PASSIVE_PORT}.`, port: FTP_PASSIVE_PORT};
}

/**
 * Transfer on the data connection.
 *
 * @param {object} dev
 * @param {object} request
 * @returns {object}
 */
export function ftpData(dev, request) {
    if (!dev.ftp?.enabled || !ftpLogin(dev.ftp, request)) {
        return {code: 530, text: '530 Login incorrect.'};
    }
    if (request.command === 'put') {
        dev.ftp.files[request.name] = request.content;
        return {code: 226, text: '226 Transfer complete.'};
    }
    if (request.command === 'get') {
        return {code: 226, text: '226 Transfer complete.', content: dev.ftp.files[request.name]};
    }
    return {code: 226, text: '226 Directory send OK.', files: Object.keys(dev.ftp.files)};
}

/**
 * Reply of the IMAP server: list folders, read a folder (messages become seen) or move a message.
 *
 * @param {object} dev
 * @param {object} request {command, user, folder, index, target}
 * @returns {object}
 */
function imap(dev, request) {
    const box = String(request.user || '').toLowerCase();
    const all = dev.mail.mailboxes[box] || [];
    const folderOf = (m) => m.folder || 'INBOX';
    const folders = Array.from(new Set(['INBOX', ...all.map(folderOf)]));
    const wanted = request.folder || 'INBOX';
    const inside = all.filter((m) => folderOf(m) === wanted);
    if (request.command === 'move') {
        const message = inside[request.index];
        if (!message) {
            return {ok: false, folders, messages: []};
        }
        message.folder = request.target;
        return {ok: true, folders: Array.from(new Set([...folders, request.target])), messages: []};
    }
    const messages = inside.map((m) => ({...m, seen: Boolean(m.seen)}));
    if (request.command === 'fetch') {
        inside.forEach((m) => {
            m.seen = true;
        });
    }
    return {ok: true, folders, messages};
}

/**
 * Serve one request of an application on an open TCP connection.
 *
 * @param {object} dev
 * @param {number} port
 * @param {object} request
 * @returns {object|null}
 */
export function serveApp(dev, port, request) {
    if (port === 21 && dev.ftp?.enabled) {
        return ftpControl(dev, request);
    }
    if (port === 143 && dev.mail?.enabled) {
        return imap(dev, request);
    }
    return null;
}
