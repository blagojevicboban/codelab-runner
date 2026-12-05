// This file is part of CodeLab runner, the interactive server of the CodeLab plugins for Moodle.
//
// CodeLab runner is free software: you can redistribute it and/or modify it under the terms of the GNU General Public
// License as published by the Free Software Foundation, either version 3 of the License, or (at your option) any later
// version. It is distributed WITHOUT ANY WARRANTY; see <http://www.gnu.org/licenses/>.

/**
 * JavaScript, TypeScript and Python programs of several files: require and import of the other files of the example.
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
const noPython = !languageAvailable('python') && 'Python is not installed';
// ES modules in files .js need a Node that finds the syntax by itself (22.12 and newer).
const noDetect = spawnSync('/usr/bin/node', ['-e', 'process.exit(process.features.require_module ? 0 : 1)']).status !== 0
    && 'Node.js does not detect ES modules in .js files';

/**
 * Run a program with other files and expect it to print 42.
 *
 * @param {string} lang
 * @param {string} code
 * @param {Object<string, string>} files name and text
 */
const prints42 = async(lang, code, files) => {
    const r = await runBatch({lang, code, compat: 'runner',
        files: Object.entries(files).map(([name, text]) => ({name, text}))});
    assert.equal(r.stderr, '');
    assert.equal(r.stdout, '42\n');
    // The files given and not changed are not reported as output.
    assert.equal(r.files, undefined);
};

test('JavaScript: require of another file and of a JSON file of the example', {skip: noJs}, async() => {
    await prints42('javascript', "const m = require('./utils.js');\nconsole.log(m.twice(require('./data.json').n));\n",
        {'utils.js': 'exports.twice = (x) => 2 * x;\n', 'data.json': '{"n": 21}\n'});
});

test('JavaScript: import of an .mjs file', {skip: noJs || noDetect}, async() => {
    await prints42('javascript', "import {twice} from './utils.mjs';\nconsole.log(twice(21));\n",
        {'utils.mjs': 'export const twice = (x) => 2 * x;\n'});
});

test('JavaScript: import of a .js file', {skip: noJs || noDetect}, async() => {
    await prints42('javascript', "import {twice} from './utils.js';\nconsole.log(twice(21));\n",
        {'utils.js': 'export const twice = (x) => 2 * x;\n'});
});

test('TypeScript: import of another .ts file', {skip: noTs}, async() => {
    await prints42('typescript', "import {twice} from './utils.ts';\nconst n: number = 21;\nconsole.log(twice(n));\n",
        {'utils.ts': 'export const twice = (x: number): number => 2 * x;\n'});
});

test('Python: import of another .py file, also in the Jobe mode of grading', {skip: noPython}, async() => {
    const files = {'geometry.py': 'def twice(x):\n    return 2 * x\n'};
    await prints42('python', 'import geometry\nprint(geometry.twice(21))\n', files);
    const r = await runBatch({lang: 'python', code: 'from geometry import twice\nprint(twice(21))\n', compat: 'jobe',
        files: [{name: 'geometry.py', text: files['geometry.py']}]});
    assert.equal(r.stdout, '42\n');
});

test('the other files stay in the working folder, where the program reads and writes them', {skip: noJs}, async() => {
    const code = "const fs = require('fs');\nconst {twice} = require('./utils.js');\n"
        + "fs.writeFileSync('out.txt', String(twice(Number(fs.readFileSync('in.txt', 'utf8')))));\n"
        + "console.log(fs.existsSync('utils.js'));\n";
    const r = await runBatch({lang: 'javascript', code, compat: 'runner',
        files: [{name: 'utils.js', text: 'exports.twice = (x) => 2 * x;\n'}, {name: 'in.txt', text: '21'}]});
    assert.equal(r.stdout, 'true\n');
    assert.deepEqual(r.files, [{name: 'out.txt', text: '42', size: 2}]);
});
