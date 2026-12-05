// This file is part of CodeLab runner, the interactive server of the CodeLab plugins for Moodle.
//
// CodeLab runner is free software: you can redistribute it and/or modify it under the terms of the GNU General Public
// License as published by the Free Software Foundation, either version 3 of the License, or (at your option) any later
// version. It is distributed WITHOUT ANY WARRANTY; see <http://www.gnu.org/licenses/>.

/**
 * Tests of the grading of Node.js HTTP servers (web/codelab-http.cjs) with real programs in the sandbox.
 *
 * @copyright  2026 Boban Blagojević
 * @license    http://www.gnu.org/copyleft/gpl.html GNU GPL v3 or later
 */
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {runBatch} from '../lib/batch.js';
import {languageAvailable} from '../lib/sandbox.js';

const noJs = !languageAvailable('javascript') && 'Node.js is not installed';
const noTs = !languageAvailable('typescript') && 'Node.js cannot run TypeScript';
// require in an ES module, as qtype_codelab writes it.
const noBuiltin = spawnSync('/usr/bin/node', ['-e', 'process.exit(process.getBuiltinModule ? 0 : 1)']).status !== 0
    && 'Node.js has no process.getBuiltinModule';

const SERVER = `const http = require('http');
const todos = [{id: 1, title: 'a'}];
http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => body += c);
    req.on('end', () => {
        if (req.url !== '/api/todos') {
            res.writeHead(404);
            return res.end('not found');
        }
        if (req.method === 'POST') {
            todos.push({id: 2, ...JSON.parse(body)});
            res.writeHead(201, {'Content-Type': 'application/json'});
            return res.end(JSON.stringify(todos[1]));
        }
        res.end(JSON.stringify(todos));
    });
}).listen(3000, () => console.log('listening'));
`;

/**
 * Run a program followed by a test of its server.
 *
 * @param {string} code the program
 * @param {string} assertion
 * @param {string} [lang]
 * @param {string} [load] how the test gets require
 * @returns {Promise<Object>}
 */
const grade = (code, assertion, lang = 'javascript', load = 'require') => runBatch({lang, compat: 'runner',
    code: `${code}\n${load}('codelab-http.cjs').test(async ({request, expect}) => {\n${assertion}\n});\n`});

const ESM_LOAD = "process.getBuiltinModule('module').createRequire('/box/prog.js')";

test('requests are answered by the server of the program, which ends after the test', {skip: noJs}, async() => {
    const r = await grade(SERVER, `
        const list = await request('GET', '/api/todos');
        expect(list.status).toBe(200);
        expect(list.json).toHaveLength(1);
        const made = await request('POST', '/api/todos', {title: 'x'});
        expect(made.status).toBe(201);
        expect(made.headers['content-type']).toContain('json');
        expect(made.json.title).toBe('x');
        const none = await request('GET', 'http://localhost:3000/none');
        expect(none.status).toBe(404);
        expect(none.body).toBe('not found');
        expect(none.json).not.toBeDefined();`);
    assert.equal(r.status, 'ok', r.stderr);
    assert.equal(r.stdout, 'listening\nPASS\n');
});

test('a failed assertion is a failed run with its message', {skip: noJs}, async() => {
    const r = await grade(SERVER, "expect((await request('GET', '/api/todos')).status).toBe(500);");
    assert.notEqual(r.status, 'ok');
    assert.equal(r.stderr, 'FAIL: expected 200 to be 500\n');
});

test('a server on localhost and a port the system chose is found', {skip: noJs}, async() => {
    for (const listen of ["listen(0)", "listen(8123, 'localhost')", "listen(8124, '0.0.0.0')"]) {
        const r = await grade(`require('http').createServer((q, s) => s.end('hi')).${listen};`,
            "expect((await request('GET', '/')).body).toBe('hi');");
        assert.equal(r.stdout, 'PASS\n', `${listen}: ${r.stderr}`);
    }
});

test('a program that does not listen, does not answer or throws fails with a reason', {skip: noJs}, async() => {
    const silent = await grade('const x = 1;', "await request('GET', '/');");
    assert.match(silent.stderr, /^FAIL: the program does not listen on a port/);
    const mute = await grade("require('http').createServer(() => {}).listen(3000);", "await request('GET', '/');");
    assert.match(mute.stderr, /^FAIL: (GET \/: no answer|the test took more than 5 s)/);
    const throws = await grade("require('http').createServer(() => {\n    missing();\n}).listen(3000);",
        "await request('GET', '/');");
    assert.match(throws.stderr, /^FAIL: prog\.js, line 2: ReferenceError: missing is not defined/);
});

test('an ES module and TypeScript', {skip: noJs || noBuiltin}, async() => {
    const esm = "import http from 'node:http';\nhttp.createServer((q, s) => s.end('esm')).listen(3000);";
    const r = await grade(esm, "expect((await request('GET', '/')).body).toBe('esm');", 'javascript', ESM_LOAD);
    assert.equal(r.stdout, 'PASS\n', r.stderr);
});

test('TypeScript server', {skip: noTs || noBuiltin}, async() => {
    const code = "import http from 'node:http';\nconst n: number = 42;\nhttp.createServer((q, s) => s.end(String(n)))"
        + '.listen(3000);';
    const r = await grade(code, "expect((await request('GET', '/')).body).toBe('42');", 'typescript', ESM_LOAD);
    assert.equal(r.stdout, 'PASS\n', r.stderr);
});
