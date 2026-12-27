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
 * HTTP server: methods, status codes, headers, virtual hosts with a document root, an access log in combined format,
 * and the choice of an upstream of a reverse proxy.
 *
 * @module     filter_netlab/engine/protocols/web-lazy
 * @copyright  2026 Boban Blagojevic
 * @license    http://www.gnu.org/copyleft/gpl.html GNU GPL v3 or later
 */

/* eslint-disable quote-props */

export const STATUS_TEXT = {
    200: 'OK', 201: 'Created', 301: 'Moved Permanently', 302: 'Found', 304: 'Not Modified', 400: 'Bad Request',
    401: 'Unauthorized', 403: 'Forbidden', 404: 'Not Found', 500: 'Internal Server Error', 502: 'Bad Gateway',
    503: 'Service Unavailable',
};

const CONTENT_TYPES = {
    html: 'text/html; charset=utf-8', css: 'text/css', js: 'text/javascript', json: 'application/json', txt: 'text/plain',
    png: 'image/png', jpg: 'image/jpeg',
};

const METHODS = ['GET', 'HEAD', 'POST', 'PUT', 'DELETE'];

/**
 * Short stable tag of a content, for ETag.
 *
 * @param {string} text
 * @returns {string}
 */
export function etagOf(text) {
    let sum = 5381;
    for (let i = 0; i < text.length; i++) {
        sum = (sum * 33 + text.charCodeAt(i)) % 4294967296;
    }
    return `"${sum.toString(16)}"`;
}

/**
 * Value of a header, name compared without case.
 *
 * @param {object} headers
 * @param {string} name
 * @returns {string|undefined}
 */
export function header(headers, name) {
    const key = Object.keys(headers || {}).find((k) => k.toLowerCase() === name.toLowerCase());
    return key === undefined ? undefined : headers[key];
}

/**
 * The virtual host a request is for.
 *
 * @param {object} http
 * @param {string} host
 * @returns {object|null}
 */
function virtualHost(http, host) {
    const wanted = String(host || '').toLowerCase().split(':')[0];
    const list = http.vhosts || [];
    return list.find((v) => String(v.host).toLowerCase() === wanted) || list.find((v) => v.default) || null;
}

/**
 * Where the content of a path is stored: the files of a document root, or the pages of the server.
 *
 * @param {object} http
 * @param {object|null} vhost
 * @param {string} path
 * @returns {{store: object, key: string, name: string}}
 */
function locate(http, vhost, path) {
    if (!vhost) {
        return {store: http.pages, key: path, name: path};
    }
    const root = String(vhost.documentRoot || '/var/www').replace(/\/$/, '');
    let key = `${root}${path}`;
    if (key.endsWith('/') || Object.keys(http.files || {}).some((f) => f.startsWith(`${key}/`))) {
        key = `${key.replace(/\/$/, '')}/${vhost.index || 'index.html'}`;
    }
    return {store: http.files, key, name: key};
}

/**
 * Whether the request carries the user and password of a protected path.
 *
 * @param {object} rule {user, password}
 * @param {object} headers
 * @returns {boolean}
 */
function authorised(rule, headers) {
    return header(headers, 'Authorization') === `Basic ${rule.user}:${rule.password}`;
}

/**
 * Answer to a request that reads.
 *
 * @param {object} http
 * @param {object} request
 * @param {{store: object, key: string, name: string}} target
 * @returns {{status: number, body: string, headers: object}}
 */
function read(http, request, target) {
    if (!Object.prototype.hasOwnProperty.call(target.store, target.key)) {
        return {status: 404, body: '404 Not Found', headers: {}};
    }
    const body = String(target.store[target.key]);
    const last = target.name.split('/').pop();
    const extension = last.includes('.') ? last.split('.').pop() : 'html';
    const headers = {
        'Content-Type': CONTENT_TYPES[extension] || 'application/octet-stream',
        'ETag': etagOf(body),
        'Cache-Control': http.cacheControl || 'no-cache',
    };
    if (header(request.headers, 'If-None-Match') === headers.ETag) {
        return {status: 304, body: '', headers};
    }
    if (http.gzip && String(header(request.headers, 'Accept-Encoding') || '').includes('gzip')) {
        headers['Content-Encoding'] = 'gzip';
    }
    return {status: 200, body, headers};
}

/**
 * Answer to a request that changes content.
 *
 * @param {object} http
 * @param {object} request
 * @param {{store: object, key: string, name: string}} target
 * @returns {{status: number, body: string, headers: object}}
 */
function write(http, request, target) {
    if (!http.writable) {
        return {status: 403, body: '403 Forbidden', headers: {}};
    }
    const exists = Object.prototype.hasOwnProperty.call(target.store, target.key);
    if (request.method === 'DELETE') {
        if (!exists) {
            return {status: 404, body: '404 Not Found', headers: {}};
        }
        delete target.store[target.key];
        return {status: 200, body: 'Deleted', headers: {}};
    }
    if (!request.body) {
        return {status: 400, body: '400 Bad Request', headers: {}};
    }
    if (request.method === 'PUT') {
        target.store[target.key] = request.body;
        return {status: exists ? 200 : 201, body: exists ? 'Replaced' : 'Created', headers: exists ? {} : {Location: request.path}};
    }
    const prefix = `${target.key.replace(/\/$/, '')}/`;
    let number = 1;
    while (Object.prototype.hasOwnProperty.call(target.store, `${prefix}${number}`)) {
        number++;
    }
    target.store[`${prefix}${number}`] = request.body;
    return {status: 201, body: 'Created', headers: {Location: `${request.path.replace(/\/$/, '')}/${number}`}};
}

/**
 * Decide the answer of a server to a request.
 *
 * @param {object} http configuration of the server
 * @param {object} request {method, path, headers, body}
 * @returns {{status: number, body: string, headers: object}}
 */
function route(http, request) {
    if (http.maintenance) {
        return {status: 503, body: '503 Service Unavailable', headers: {'Retry-After': '60'}};
    }
    if (!METHODS.includes(request.method) || !String(request.path).startsWith('/') || !header(request.headers, 'Host')) {
        return {status: 400, body: '400 Bad Request', headers: {}};
    }
    const path = request.path.split('?')[0];
    if ((http.errors || []).includes(path)) {
        return {status: 500, body: '500 Internal Server Error', headers: {}};
    }
    const redirect = (http.redirects || []).find((r) => r.from === path);
    if (redirect) {
        return {status: redirect.status || 301, body: '', headers: {Location: redirect.to}};
    }
    if ((http.forbidden || []).some((p) => path === p || path.startsWith(`${p}/`))) {
        return {status: 403, body: '403 Forbidden', headers: {}};
    }
    const guard = (http.protected || []).find((p) => path === p.path || path.startsWith(`${p.path}/`));
    if (guard && !authorised(guard, request.headers)) {
        return {status: 401, body: '401 Unauthorized', headers: {'WWW-Authenticate': 'Basic realm="NetLab"'}};
    }
    const target = locate(http, virtualHost(http, header(request.headers, 'Host')), path);
    if (request.method === 'GET' || request.method === 'HEAD') {
        return read(http, request, target);
    }
    return write(http, request, target);
}

/**
 * Write one line of the access log in combined format.
 *
 * @param {object} http
 * @param {object} request
 * @param {object} response
 * @param {string} clientIp
 * @param {number} now simulation time in ms
 */
export function logAccess(http, request, response, clientIp, now) {
    const stamp = `01/Jan/2026:00:${String(Math.floor(now / 60000) % 60).padStart(2, '0')}:`
        + `${String(Math.floor(now / 1000) % 60).padStart(2, '0')} +0000`;
    const user = String(header(request.headers, 'Authorization') || '').replace(/^Basic ([^:]*):.*$/, '$1') || '-';
    http.log.push(`${clientIp} - ${user} [${stamp}] "${request.method} ${request.path} HTTP/1.1" ${response.status} `
        + `${(response.body || '').length} "-" "${header(request.headers, 'User-Agent') || 'curl/8.5'}"`);
    if (http.log.length > 200) {
        http.log.shift();
    }
}

/**
 * Serve a request on a server device and log it.
 *
 * @param {object} dev
 * @param {object} request {method, path, headers, body}
 * @param {string} clientIp
 * @param {number} now
 * @returns {{status: number, body: string, headers: object}}
 */
export function serveHttp(dev, request, clientIp, now) {
    const response = route(dev.http, request);
    response.headers = {Server: 'NetLab', ...response.headers, 'Content-Length': String(response.body.length)};
    logAccess(dev.http, request, response, clientIp, now);
    if (request.method === 'HEAD') {
        response.body = '';
    }
    return response;
}

/**
 * The upstream a reverse proxy hands a request to, taking its upstreams in turn.
 *
 * @param {object} dev
 * @param {object} request
 * @returns {{upstream: string, rule: object}|null}
 */
export function proxyTarget(dev, request) {
    const host = String(header(request.headers, 'Host') || '').toLowerCase();
    const rule = (dev.http?.proxy || [])
        .filter((p) => request.path.startsWith(p.path || '/') && (!p.host || String(p.host).toLowerCase() === host))
        .sort((a, b) => (b.path || '/').length - (a.path || '/').length)[0];
    if (!rule || !(rule.upstreams || []).length) {
        return null;
    }
    const turn = dev.proxyTurns.get(rule) || 0;
    dev.proxyTurns.set(rule, turn + 1);
    return {upstream: rule.upstreams[turn % rule.upstreams.length], rule};
}
