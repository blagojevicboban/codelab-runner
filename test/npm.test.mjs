// This file is part of CodeLab runner, the interactive server of the CodeLab plugins for Moodle.
//
// CodeLab runner is free software: you can redistribute it and/or modify it under the terms of the GNU General Public
// License as published by the Free Software Foundation, either version 3 of the License, or (at your option) any later
// version. It is distributed WITHOUT ANY WARRANTY; see <http://www.gnu.org/licenses/>.

/**
 * Tests of the NPM packages of JavaScript and TypeScript (vendor/npm, runner 0.33.0) with real programs in the sandbox.
 *
 * @copyright  2026 Boban Blagojević
 * @license    http://www.gnu.org/copyleft/gpl.html GNU GPL v3 or later
 */
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {runBatch} from '../lib/batch.js';
import {languageAvailable, npmPackages, sandboxCommand} from '../lib/sandbox.js';

const noPackages = !Object.keys(npmPackages()).length && 'deploy/npm.sh has not installed the packages';
const noJs = (!languageAvailable('javascript') && 'Node.js is not installed') || noPackages;
const noTs = (!languageAvailable('typescript') && 'Node.js cannot run TypeScript') || noPackages;

const run = (lang, code) => runBatch({lang, compat: 'runner', code});

test('the list of packages is the lock file of vendor/npm', () => {
    const lock = JSON.parse(readFileSync(new URL('../vendor/npm/package-lock.json', import.meta.url), 'utf8'));
    const wanted = Object.keys(lock.packages['']['dependencies']).sort();
    assert.deepEqual(wanted, ['csv-parse', 'dayjs', 'lodash']);
    for (const name of wanted) {
        assert.equal(lock.packages[`node_modules/${name}`].license, 'MIT');
        assert.match(lock.packages[`node_modules/${name}`].integrity, /^sha512-/);
    }
});

test('a folder is mounted at another place when it is given as a pair', () => {
    const args = sandboxCommand('/tmp/x', ['true'], {cpu: 1, memory: 64, writable: false}, {}, ['/a', ['/b/modules', '/node_modules']]);
    const at = args.indexOf('/node_modules');
    assert.deepEqual(args.slice(at - 2, at + 1), ['--ro-bind', '/b/modules', '/node_modules']);
    assert.ok(args.some((arg, i) => arg === '/a' && args[i + 1] === '/a' && args[i - 1] === '--ro-bind'));
});

test('require finds the three packages', {skip: noJs}, async() => {
    const r = await run('javascript', `
const _ = require('lodash');
const dayjs = require('dayjs');
const {parse} = require('csv-parse/sync');
console.log(_.chunk([1, 2, 3, 4, 5], 2).length, _.groupBy(['a', 'bb', 'cc'], 'length')[2].join('+'));
console.log(dayjs('2026-12-06').add(30, 'day').format('YYYY-MM-DD'));
console.log(JSON.stringify(parse('id,name\\n1,Ana\\n2,Bojan\\n', {columns: true})));
`);
    assert.equal(r.status, 'ok', r.stderr);
    assert.equal(r.stdout, '3 bb+cc\n2027-01-05\n[{"id":"1","name":"Ana"},{"id":"2","name":"Bojan"}]\n');
});

test('import finds the packages in a module, in JavaScript and in TypeScript', {skip: noTs}, async() => {
    const program = `
import _ from 'lodash';
import dayjs from 'dayjs';
import {parse} from 'csv-parse/sync';
const rows: string[][] = parse('a;b\\n1;2\\n', {delimiter: ';'});
console.log(_.sum([1, 2, 3]), dayjs('2026-02-28').add(1, 'day').format('DD.MM.YYYY'), rows.length);
`;
    const ts = await run('typescript', program);
    assert.equal(ts.status, 'ok', ts.stderr);
    assert.equal(ts.stdout, '6 01.03.2026 2\n');
    const js = await run('javascript', program.replace(': string[][]', ''));
    assert.equal(js.status, 'ok', js.stderr);
    assert.equal(js.stdout, '6 01.03.2026 2\n');
});

test('a package that is not on the list is not found', {skip: noJs}, async() => {
    const r = await run('javascript', "require('express');");
    assert.notEqual(r.status, 'ok');
    assert.match(r.stderr, /Cannot find module 'express'/);
});

test('the packages cannot be changed from a program', {skip: noJs}, async() => {
    const r = await run('javascript', `
const fs = require('fs');
try { fs.writeFileSync('/node_modules/lodash/evil.js', 'x'); console.log('written'); } catch (e) { console.log(e.code); }
try { fs.mkdirSync('/node_modules/other'); console.log('made'); } catch (e) { console.log(e.code); }
`);
    assert.equal(r.status, 'ok', r.stderr);
    assert.equal(r.stdout, 'EROFS\nEROFS\n');
});
