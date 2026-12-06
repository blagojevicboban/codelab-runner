// This file is part of CodeLab runner, the interactive server of the CodeLab plugins for Moodle.
//
// CodeLab runner is free software: you can redistribute it and/or modify it under the terms of the GNU General Public
// License as published by the Free Software Foundation, either version 3 of the License, or (at your option) any later
// version. It is distributed WITHOUT ANY WARRANTY; see <http://www.gnu.org/licenses/>.

/**
 * The steps of an SQL run with practice accounts (users and privileges): SQL of the session's user, SQL run as a
 * practice account, and GRANT or REVOKE for a practice account. The session's user may not grant: the runner builds
 * those statements itself from names and privileges of white lists, so no text of the client is part of them.
 *
 * @copyright  2026 Boban Blagojević
 * @license    http://www.gnu.org/copyleft/gpl.html GNU GPL v3 or later
 */

/** The practice accounts of a session: <database of the session>_<name>. */
export const ACCOUNTS = ['ana', 'marko'];

/** Most steps of one run. */
export const MAX_STEPS = 20;

/** Privileges on all tables of the database. */
const DATABASE_PRIVILEGES = ['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'CREATE', 'ALTER', 'DROP', 'INDEX', 'REFERENCES',
    'CREATE VIEW', 'TRIGGER', 'EXECUTE'];

/** Privileges on one table or view. */
const TABLE_PRIVILEGES = DATABASE_PRIVILEGES.filter((p) => p !== 'EXECUTE');

/** Privileges on columns of a table. */
const COLUMN_PRIVILEGES = ['SELECT', 'INSERT', 'UPDATE', 'REFERENCES'];

/** Names of tables, columns and routines. */
const NAME = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;

const isName = (value) => typeof value === 'string' && NAME.test(value);

/**
 * Check what is granted or revoked.
 *
 * @param {*} spec {account, privileges, table?, columns?, procedure?, function?}
 * @returns {?Object} the checked fields, or null
 */
const checkPrivileges = (spec) => {
    if (!spec || typeof spec !== 'object' || !ACCOUNTS.includes(spec.account)) {
        return null;
    }
    const {account, privileges, table, columns, procedure} = spec;
    const func = Object.hasOwn(spec, 'function') ? spec.function : undefined;
    const objects = [table, procedure, func].filter((value) => value !== undefined);
    if (objects.length > 1 || !objects.every(isName)) {
        return null;
    }
    let allowed = DATABASE_PRIVILEGES;
    if (table !== undefined) {
        allowed = TABLE_PRIVILEGES;
    } else if (objects.length) {
        allowed = ['EXECUTE'];
    }
    if (columns !== undefined) {
        if (table === undefined || !Array.isArray(columns) || columns.length < 1 || columns.length > 32 ||
            !columns.every(isName)) {
            return null;
        }
        allowed = COLUMN_PRIVILEGES;
    }
    if (!Array.isArray(privileges) || privileges.length < 1 || privileges.length > DATABASE_PRIVILEGES.length) {
        return null;
    }
    const upper = privileges.map((p) => typeof p === 'string' ? p.toUpperCase() : '');
    if (!upper.every((p) => allowed.includes(p))) {
        return null;
    }
    return {account, privileges: [...new Set(upper)], table, columns, procedure, function: func};
};

/**
 * The GRANT or REVOKE statement of a checked step.
 *
 * @param {Object} step a step of normalizeSteps of the type grant or revoke
 * @param {string} database the database of the session
 * @param {string} user the account the statement names, as SQL ('name'@'host' or a short name)
 * @returns {string} without the semicolon
 */
export const privilegeStatement = (step, database, user) => {
    const columns = step.columns ? ` (${step.columns.map((c) => `\`${c}\``).join(', ')})` : '';
    const privileges = step.privileges.map((p) => `${p}${columns}`).join(', ');
    let object = `\`${database}\`.*`;
    if (step.table !== undefined) {
        object = `\`${database}\`.\`${step.table}\``;
    } else if (step.procedure !== undefined) {
        object = `PROCEDURE \`${database}\`.\`${step.procedure}\``;
    } else if (step.function !== undefined) {
        object = `FUNCTION \`${database}\`.\`${step.function}\``;
    }
    return step.type === 'grant' ? `GRANT ${privileges} ON ${object} TO ${user}`
        : `REVOKE ${privileges} ON ${object} FROM ${user}`;
};

/**
 * Check the steps of a request. Each is one of {sql, as?}, {grant: {...}} and {revoke: {...}}, and may have
 * continue: true: the run goes on when that step fails (to show a refusal, and what follows it).
 *
 * @param {*} steps
 * @param {number} maxCode most characters of SQL in all steps
 * @returns {{ok: boolean, steps?: Object[], error?: string}} steps of the types sql, grant and revoke
 */
export const normalizeSteps = (steps, maxCode) => {
    const fail = (error) => ({ok: false, error});
    if (!Array.isArray(steps) || steps.length < 1 || steps.length > MAX_STEPS) {
        return fail(`The run needs 1 to ${MAX_STEPS} steps.`);
    }
    const checked = [];
    let size = 0;
    for (const [i, step] of steps.entries()) {
        const bad = fail(`Step ${i + 1} is not valid.`);
        if (!step || typeof step !== 'object') {
            return bad;
        }
        const kinds = ['sql', 'grant', 'revoke'].filter((kind) => step[kind] !== undefined);
        if (kinds.length !== 1 || (step.as !== undefined && (kinds[0] !== 'sql' || !ACCOUNTS.includes(step.as)))) {
            return bad;
        }
        if (step.continue !== undefined && typeof step.continue !== 'boolean') {
            return bad;
        }
        const goOn = step.continue ? {continue: true} : {};
        if (kinds[0] === 'sql') {
            if (typeof step.sql !== 'string' || step.sql.trim() === '') {
                return bad;
            }
            size += step.sql.length;
            checked.push({type: 'sql', sql: step.sql, ...(step.as ? {as: step.as} : {}), ...goOn});
        } else {
            const privileges = checkPrivileges(step[kinds[0]]);
            if (!privileges) {
                return bad;
            }
            checked.push({type: kinds[0], ...privileges, ...goOn});
        }
    }
    return size > maxCode ? fail('The program is too large.') : {ok: true, steps: checked};
};
