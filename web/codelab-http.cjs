// This file is part of CodeLab runner, the interactive server of the CodeLab plugins for Moodle.
//
// CodeLab runner is free software: you can redistribute it and/or modify it under the terms of the GNU General Public
// License as published by the Free Software Foundation, either version 3 of the License, or (at your option) any later
// version. It is distributed in the hope that it will be useful, but WITHOUT ANY WARRANTY; without even the implied
// warranty of MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE. See the GNU General Public License for more details.

/**
 * Grading of Node.js HTTP servers (JavaScript and TypeScript questions of qtype_codelab): the answer is the program,
 * and a test sends requests to the server it started. The program of a test is the answer followed by
 *
 *     require('codelab-http.cjs').test(async ({request, expect}) => {
 *         const r = await request('POST', '/api/todos', {title: 'x'});
 *         expect(r.status).toBe(201);
 *         expect(r.json.title).toBe('x');
 *     });
 *
 * (an ES module takes require from process.getBuiltinModule('module').createRequire). It prints PASS, or
 * FAIL: <message> on the standard error with exit code 1 (as a failed unit test), and ends the process with its
 * servers. The port is found in the network namespace of the sandbox, which has only the loopback and only this
 * program, so any port the program chose works and nothing outside is reached.
 *
 * @copyright  2026 Boban Blagojević
 * @license    http://www.gnu.org/copyleft/gpl.html GNU GPL v3 or later
 */
'use strict';

const fs = require('node:fs');
const http = require('node:http');
const {AssertionFailed, errorText, matchers} = require('./codelab-expect.cjs');

/** Longest wait for the program to listen (milliseconds). */
const LISTEN_TIME = 3000;
/** Longest time of the requests and assertions of a test (milliseconds). */
const TEST_TIME = 5000;
/** Largest body of a response (bytes). */
const MAX_BODY = 1024 * 1024;

/**
 * The listening TCP sockets of one table of the kernel.
 *
 * @param {string} table /proc/net/tcp or tcp6
 * @param {function(string): string} host the address to connect to, from the local address of the table
 * @returns {Array<{host: string, port: number}>}
 */
const sockets = (table, host) => {
    let text;
    try {
        text = fs.readFileSync(table, 'utf8');
    } catch (e) {
        return [];
    }
    return text.split('\n').slice(1).map((line) => line.trim().split(/\s+/))
        // State 0A: listening.
        .filter((fields) => fields[3] === '0A')
        .map((fields) => {
            const [address, port] = fields[1].split(':');
            return {host: host(address), port: parseInt(port, 16)};
        });
};

/**
 * Where the program listens, lowest port first (IPv4 before IPv6 for the same port).
 *
 * @returns {Array<{host: string, port: number}>}
 */
const listening = () => [
    // The IPv4 address is written with its last byte first; 0.0.0.0 is reached on 127.0.0.1.
    ...sockets('/proc/net/tcp', (hex) => (/^0+$/.test(hex) ? '127.0.0.1'
        : hex.match(/../g).reverse().map((byte) => parseInt(byte, 16)).join('.'))),
    ...sockets('/proc/net/tcp6', () => '::1'),
].sort((a, b) => a.port - b.port);

/**
 * Wait until the program listens.
 *
 * @returns {Promise<void>}
 */
const waitForServer = async() => {
    const end = Date.now() + LISTEN_TIME;
    while (!listening().length) {
        if (Date.now() > end) {
            throw new AssertionFailed(`the program does not listen on a port (waited ${LISTEN_TIME / 1000} s)`);
        }
        await new Promise((resolve) => setTimeout(resolve, 20));
    }
};

/**
 * Send one request to the server of the program.
 *
 * @param {string} method
 * @param {string} url a path (/api/todos), or http://localhost:4000/api/todos to choose among several ports
 * @param {*} [body] a string is sent as it is, anything else as JSON
 * @param {Object<string, string>} [headers]
 * @returns {Promise<{status: number, headers: Object, body: string, json: *}>} json is undefined when the body is none
 */
const request = (method, url, body, headers = {}) => new Promise((resolve, reject) => {
    const full = /^http:\/\/(?:localhost|127\.0\.0\.1|\[::1\]):(\d+)(\/.*)?$/.exec(url);
    if (!full && !String(url).startsWith('/')) {
        reject(new AssertionFailed(`request needs a path that starts with /, got ${url}`));
        return;
    }
    const servers = listening();
    const server = full ? servers.find((s) => s.port === Number(full[1])) : servers[0];
    const what = `${method} ${url}`;
    if (!server) {
        reject(new AssertionFailed(`${what}: the program does not listen on that port`));
        return;
    }
    const sent = {...headers};
    let data = null;
    if (body !== undefined && body !== null) {
        if (typeof body === 'string' || Buffer.isBuffer(body)) {
            data = Buffer.from(body);
        } else {
            data = Buffer.from(JSON.stringify(body));
            if (!Object.keys(sent).some((name) => name.toLowerCase() === 'content-type')) {
                sent['Content-Type'] = 'application/json';
            }
        }
        sent['Content-Length'] = String(data.length);
    }
    const req = http.request({host: server.host, port: server.port, method, path: full ? full[2] || '/' : url,
        headers: sent, agent: false}, (res) => {
        const chunks = [];
        let size = 0;
        res.on('data', (chunk) => {
            size += chunk.length;
            if (size > MAX_BODY) {
                req.destroy(new AssertionFailed(`${what}: the response is larger than 1 MB`));
                return;
            }
            chunks.push(chunk);
        });
        res.on('end', () => {
            const text = Buffer.concat(chunks).toString('utf8');
            let json;
            try {
                json = JSON.parse(text);
            } catch (e) {
                json = undefined;
            }
            resolve({status: res.statusCode, headers: res.headers, body: text, json});
        });
        res.on('error', reject);
    });
    req.on('error', (error) => reject(error instanceof AssertionFailed ? error
        : new AssertionFailed(`${what}: ${error.message}`)));
    req.setTimeout(TEST_TIME, () => req.destroy(new AssertionFailed(`${what}: no answer`)));
    req.end(data);
});

/**
 * Run one test: wait for the server of the program, run the assertion, print PASS or FAIL: <message>, and end the
 * process.
 *
 * @param {function(Object): (void|Promise<void>)} assertion
 */
const test = async(assertion) => {
    let result;
    let timer = null;
    // An error of a request handler of the program ends the test with its place.
    const broken = new Promise((resolve, reject) => {
        process.on('uncaughtException', reject);
        process.on('unhandledRejection', reject);
    });
    broken.catch(() => null);
    try {
        await Promise.race([
            broken,
            (async() => {
                await waitForServer();
                const late = new Promise((resolve, reject) => {
                    const slow = new AssertionFailed(`the test took more than ${TEST_TIME / 1000} s`);
                    timer = setTimeout(() => reject(slow), TEST_TIME);
                });
                await Promise.race([
                    Promise.resolve().then(() => assertion({request, expect: (value) => ({...matchers(value, false),
                        not: matchers(value, true)})})),
                    late,
                ]);
            })(),
        ]);
        result = 'PASS';
    } catch (error) {
        result = 'FAIL: ' + (error instanceof AssertionFailed ? error.message : errorText(error));
    }
    clearTimeout(timer);
    const passed = result === 'PASS';
    (passed ? process.stdout : process.stderr).write(result + '\n', () => process.exit(passed ? 0 : 1));
};

module.exports = {test};
