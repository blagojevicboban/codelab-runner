// This file is part of CodeLab runner, the interactive server of the CodeLab plugins for Moodle.
//
// CodeLab runner is free software: you can redistribute it and/or modify it under the terms of the GNU General Public
// License as published by the Free Software Foundation, either version 3 of the License, or (at your option) any later
// version. It is distributed WITHOUT ANY WARRANTY; see <http://www.gnu.org/licenses/>.

/**
 * Parts of Node.js that need much address space run under the limit of a run: WebAssembly (fetch) and the import of
 * node:http by an ES module.
 *
 * @copyright  2026 Boban Blagojević
 * @license    http://www.gnu.org/copyleft/gpl.html GNU GPL v3 or later
 */
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {runBatch} from '../lib/batch.js';
import {languageAvailable} from '../lib/sandbox.js';

const node = (script) => spawnSync('/usr/bin/node', ['-e', script]).status === 0;
const noJs = !languageAvailable('javascript') && 'Node.js is not installed';
const noTs = !languageAvailable('typescript') && 'Node.js cannot run TypeScript';
const noFetch = !node('process.exit(typeof fetch === "function" ? 0 : 1)') && 'Node.js has no fetch';

/**
 * Run a program and expect its output.
 *
 * @param {string} lang
 * @param {string} code
 * @param {string} expected
 */
const prints = async(lang, code, expected) => {
    for (const compat of ['runner', 'jobe']) {
        const r = await runBatch({lang, code, compat});
        assert.equal(r.status, 'ok', `${compat}: ${r.stderr.slice(0, 500)}`);
        assert.equal(r.stdout, expected, compat);
    }
};

test('JavaScript: fetch of a server of the program', {skip: noJs || noFetch}, async() => {
    await prints('javascript', `const server = require('http').createServer((q, s) => s.end('ok'));
server.listen(3000, async () => {
    console.log(await (await fetch('http://127.0.0.1:3000/')).text());
    server.close();
});
`, 'ok\n');
});

test('JavaScript: an ES module imports node:http', {skip: noJs || noFetch}, async() => {
    await prints('javascript', "import {createServer} from 'node:http';\nconsole.log(typeof createServer);\n",
        'function\n');
});

test('TypeScript: import of node:http', {skip: noTs}, async() => {
    await prints('typescript', "import {createServer} from 'node:http';\nconst n: number = 1;\n"
        + 'console.log(typeof createServer, n);\n', 'function 1\n');
});
