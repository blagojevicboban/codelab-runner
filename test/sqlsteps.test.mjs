// This file is part of CodeLab runner, the interactive server of the CodeLab plugins for Moodle.
//
// CodeLab runner is free software: you can redistribute it and/or modify it under the terms of the GNU General Public
// License as published by the Free Software Foundation, either version 3 of the License, or (at your option) any later
// version. It is distributed WITHOUT ANY WARRANTY; see <http://www.gnu.org/licenses/>.

/**
 * Tests of the steps of SQL with practice accounts; they need no server.
 *
 * @copyright  2026 Boban Blagojević
 * @license    http://www.gnu.org/copyleft/gpl.html GNU GPL v3 or later
 */
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {MAX_STEPS, normalizeSteps, privilegeStatement} from '../lib/sqlsteps.js';

const one = (step) => normalizeSteps([step], 1000);

test('SQL, SQL as an account, GRANT and REVOKE', () => {
    const r = normalizeSteps([{sql: 'SELECT 1;'}, {as: 'ana', sql: 'SHOW GRANTS;'},
        {grant: {account: 'marko', privileges: ['select', 'SELECT', 'update'], table: 'knjiga'}},
        {revoke: {account: 'ana', privileges: ['execute'], procedure: 'p'}}], 1000);
    assert.equal(r.ok, true);
    assert.equal(privilegeStatement(r.steps[2], 'cl_x', 'marko'), 'GRANT SELECT, UPDATE ON `cl_x`.`knjiga` TO marko');
    assert.equal(privilegeStatement(r.steps[3], 'cl_x', 'ana'), 'REVOKE EXECUTE ON PROCEDURE `cl_x`.`p` FROM ana');
});

test('columns, a function and the whole database', () => {
    const statement = (spec) => privilegeStatement(one({grant: {account: 'ana', ...spec}}).steps[0], 'cl_x', 'ana');
    assert.equal(statement({privileges: ['SELECT'], table: 't', columns: ['a', 'b']}),
        'GRANT SELECT (`a`, `b`) ON `cl_x`.`t` TO ana');
    assert.equal(statement({privileges: ['EXECUTE'], function: 'f'}), 'GRANT EXECUTE ON FUNCTION `cl_x`.`f` TO ana');
    assert.equal(statement({privileges: ['CREATE VIEW']}), 'GRANT CREATE VIEW ON `cl_x`.* TO ana');
});

test('only the accounts, privileges and names of the white lists', () => {
    const grant = {account: 'ana', privileges: ['SELECT'], table: 'knjiga'};
    for (const change of [
        {account: 'root'}, {account: undefined},
        {privileges: []}, {privileges: 'SELECT'}, {privileges: ['ALL']}, {privileges: ['GRANT OPTION']},
        {privileges: ['SHOW VIEW']}, {privileges: ['SELECT ON *.*']}, {privileges: [1]},
        {table: 'a`b'}, {table: 'a.b'}, {table: '*'}, {table: ''}, {table: 5},
        {procedure: 'p'}, {columns: []}, {columns: ['a b']}, {table: undefined, columns: ['a']},
        {privileges: ['DELETE'], columns: ['a']}, {privileges: ['EXECUTE']},
    ]) {
        assert.equal(one({grant: {...grant, ...change}}).ok, false, JSON.stringify(change));
    }
});

test('steps of one kind each, and limits of their number and size', () => {
    for (const step of [null, {}, {sql: ' '}, {sql: 5}, {sql: 'SELECT 1', as: 'root'},
        {sql: 'SELECT 1', grant: {}}, {as: 'ana', grant: {account: 'ana', privileges: ['SELECT']}}]) {
        assert.equal(one(step).ok, false, JSON.stringify(step));
    }
    assert.equal(normalizeSteps([], 1000).ok, false);
    assert.equal(normalizeSteps('SELECT 1', 1000).ok, false);
    assert.equal(normalizeSteps(Array(MAX_STEPS + 1).fill({sql: 'SELECT 1'}), 10000).ok, false);
    assert.equal(normalizeSteps([{sql: 'SELECT 1'}, {sql: 'SELECT 2'}], 10).ok, false);
});

test('continue is a flag of a step', () => {
    assert.equal(one({sql: 'SELECT 1', continue: true}).steps[0].continue, true);
    assert.equal(Object.hasOwn(one({sql: 'SELECT 1', continue: false}).steps[0], 'continue'), false);
    const grant = {account: 'ana', privileges: ['SELECT']};
    assert.equal(one({grant, continue: true}).steps[0].continue, true);
    assert.equal(one({sql: 'SELECT 1', continue: 'yes'}).ok, false);
});
