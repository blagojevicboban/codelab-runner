// This file is part of CodeLab runner, the interactive server of the CodeLab plugins for Moodle.
//
// CodeLab runner is free software: you can redistribute it and/or modify it under the terms of the GNU General Public
// License as published by the Free Software Foundation, either version 3 of the License, or (at your option) any later
// version. It is distributed WITHOUT ANY WARRANTY; see <http://www.gnu.org/licenses/>.

/**
 * A database of its own for each SQL session on MariaDB: created with a user that may use only it, with a time limit per
 * statement and few connections, and dropped at the end. The runner's MariaDB user (CODELAB_MYSQL_USER, see
 * deploy/mariadb-admin.sh) may manage only databases and users named cl_...
 *
 * @copyright  2026 Boban Blagojević
 * @license    http://www.gnu.org/copyleft/gpl.html GNU GPL v3 or later
 */
import {spawn} from 'node:child_process';
import {randomBytes} from 'node:crypto';
import {ACCOUNTS, privilegeStatement} from './sqlsteps.js';
import {logError} from './errors.js';

/** Seconds a statement may run. */
const STATEMENT_SECONDS = Number(process.env.CODELAB_MYSQL_STATEMENT_SECONDS || 5);

/** Seconds between the looks of the watchdog at the statements of a database; 0 switches it off. */
const WATCH_SECONDS = Number(process.env.CODELAB_SQL_WATCH_SECONDS ?? 2);

/** Seconds a statement may run longer than its limit before the watchdog ends it. */
const WATCH_MARGIN = 1;

/** Connections an account may have: two for the session (panes A and B) and one for the watchdog. */
const CONNECTIONS = 3;

/**
 * The socket of MariaDB.
 *
 * @returns {string}
 */
export const mysqlSocket = () => process.env.CODELAB_MYSQL_SOCKET || '/run/mysqld/mysqld.sock';

/**
 * Run SQL as a MariaDB user.
 *
 * @param {string} user
 * @param {string} password
 * @param {string} sql
 * @returns {Promise<{code: number, output: string}>}
 */
const runAs = (user, password, sql) => new Promise((resolve) => {
    const child = spawn('mariadb', ['--batch', `--socket=${mysqlSocket()}`, '-u', user],
    {env: {PATH: process.env.PATH, MYSQL_PWD: password}, stdio: ['pipe', 'pipe', 'pipe']});
    let output = '';
    child.stdout.on('data', (c) => (output += c));
    child.stderr.on('data', (c) => (output += c));
    child.on('close', (code) => resolve({code, output}));
    child.on('error', (e) => resolve({code: -1, output: e.message}));
    child.stdin.on('error', () => undefined);
    child.stdin.end(sql);
});

/**
 * Run SQL as the runner's MariaDB user.
 *
 * @param {string} sql
 * @returns {Promise<{code: number, output: string}>}
 */
const admin = (sql) => runAs(process.env.CODELAB_MYSQL_USER || 'codelab_admin',
    process.env.CODELAB_MYSQL_PASSWORD || '', sql);

/**
 * Whether the runner can manage SQL databases (its MariaDB user is set).
 *
 * @returns {boolean}
 */
export const mysqlConfigured = () => Boolean(process.env.CODELAB_MYSQL_PASSWORD);

export class SessionDatabase {
    /**
     * A database and its user, not created yet.
     *
     * @param {number} [seconds] time limit of a statement (longer for transaction sessions, where a statement may wait for
     *     a lock)
     * @param {number} [connections] connections an account may have, the watchdog's included
     */
    constructor(seconds = STATEMENT_SECONDS, connections = CONNECTIONS) {
        this.seconds = seconds;
        this.connections = connections;
        this.name = `cl_${randomBytes(8).toString('hex')}`;
        this.password = randomBytes(18).toString('base64url');
        this.created = false;
        /** Passwords of the practice accounts of the session, by their names. */
        this.accounts = new Map();
        /** Whether the watchdog ended a statement that ran too long. */
        this.expired = false;
        /** Called when that happens. */
        this.onExpire = null;
        this.watchTimer = null;
        this.round = null;
    }

    /**
     * Create the database and its user.
     *
     * @returns {Promise<void>}
     */
    create() {
        this.pending = this.createDatabase();
        return this.pending;
    }

    async createDatabase() {
        const result = await admin(
            `CREATE DATABASE \`${this.name}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;\n` +
            `CREATE USER '${this.name}'@'localhost' IDENTIFIED BY '${this.password}' ` +
            `WITH MAX_USER_CONNECTIONS ${this.connections} MAX_STATEMENT_TIME ${this.seconds};\n` +
            `GRANT ALL PRIVILEGES ON \`${this.name}\`.* TO '${this.name}'@'localhost';\n`
        );
        if (result.code !== 0) {
            throw new Error(`The database could not be created. ${result.output.trim()}`);
        }
        this.created = true;
        this.watch();
    }

    /**
     * Create the practice accounts. Each may only look at the definitions of views, which lets it open the database:
     * what it may do with the data is granted in the steps of the run.
     *
     * @returns {Promise<void>}
     */
    createAccounts() {
        this.pending = this.createEachAccount();
        return this.pending;
    }

    async createEachAccount() {
        for (const account of ACCOUNTS) {
            const password = randomBytes(18).toString('base64url');
            const user = this.user(account);
            this.accounts.set(account, password);
            const result = await admin(
                `CREATE USER ${user} IDENTIFIED BY '${password}' ` +
                `WITH MAX_USER_CONNECTIONS ${this.connections} MAX_STATEMENT_TIME ${this.seconds};\n` +
                `GRANT SHOW VIEW ON \`${this.name}\`.* TO ${user};\n`
            );
            if (result.code !== 0) {
                throw new Error(`The practice accounts could not be created. ${result.output.trim()}`);
            }
        }
    }

    /**
     * The session's user or one of its practice accounts, as written in SQL.
     *
     * @param {string} [account]
     * @returns {string}
     */
    user(account) {
        return `'${account ? `${this.name}_${account}` : this.name}'@'localhost'`;
    }

    /**
     * Run a GRANT or REVOKE step for a practice account, as the runner's user.
     *
     * @param {Object} step a checked step (lib/sqlsteps.js)
     * @returns {Promise<{ok: boolean, statement: string, error: string}>} the statement with the short name of the
     *     account, and the message of MariaDB when it refused
     */
    async privileges(step) {
        const statement = privilegeStatement(step, this.name, this.user(step.account));
        const result = await admin(`${statement};\n`);
        const message = result.output.split('\n').find((line) => line.startsWith('ERROR ')) || 'ERROR';
        return {
            ok: result.code === 0,
            statement: privilegeStatement(step, this.name, step.account),
            error: result.code === 0 ? ''
                : `${message.replaceAll(process.env.CODELAB_MYSQL_USER || 'codelab_admin', 'runner')}\n`,
        };
    }

    /**
     * Arguments and environment of the mariadb client for this database.
     *
     * @param {string[]} [options] more options of the client (before the user and the database)
     * @param {string} [account] a practice account instead of the session's user
     * @returns {{args: string[], env: Object<string, string>}}
     */
    client(options = [], account = undefined) {
        const user = account ? `${this.name}_${account}` : this.name;
        // No reconnect: a client whose connection was ended must not go on in a new one.
        return {args: [...options, '--skip-reconnect', '-u', user, this.name],
            env: {MYSQL_PWD: account ? this.accounts.get(account) : this.password}};
    }

    /**
     * End the statements and connections that are left of the session's user or of a practice account: the runner signs
     * in as that user, with a new password and room for one more connection, and the user kills its own threads.
     *
     * @param {string} [account]
     * @returns {Promise<void>}
     */
    async kill(account = undefined) {
        const password = randomBytes(18).toString('base64url');
        const user = this.user(account);
        await admin(`ALTER USER ${user} IDENTIFIED BY '${password}' WITH MAX_USER_CONNECTIONS 100;\n`);
        // The statement kills its own connection too, so the client ends with an error.
        await runAs(account ? `${this.name}_${account}` : this.name, password, `KILL USER ${user};\n`);
    }

    /**
     * Look at the statements of the database every few seconds, until it is dropped. A look starts only after the one
     * before it has ended.
     */
    watch() {
        if (!(WATCH_SECONDS > 0) || !this.created) {
            return;
        }
        this.watchTimer = setTimeout(async() => {
            this.round = this.look().catch((e) => logError('sql', e));
            await this.round;
            this.watch();
        }, WATCH_SECONDS * 1000);
    }

    /**
     * End the connections of the session's user and of the practice accounts with a statement that runs past the limit.
     * Each account looks for itself: a user sees and may end its own connections, so the runner needs no more
     * privileges.
     *
     * @returns {Promise<void>}
     */
    async look() {
        for (const account of [undefined, ...this.accounts.keys()]) {
            await this.lookAt(account);
        }
    }

    /**
     * Look at the statements of one account. When the runner cannot sign in as it, the account gets room for one more
     * connection for this look only (no connection was free), and a new password only when that is not enough (its
     * password was changed): a C# program that is running still signs in with the old one.
     *
     * @param {string} [account]
     * @returns {Promise<void>}
     */
    async lookAt(account) {
        const name = account ? `${this.name}_${account}` : this.name;
        const longer = (this.seconds + WATCH_MARGIN) * 1000;
        const query = `SELECT ID FROM information_schema.PROCESSLIST WHERE USER = '${name}' ` +
            `AND ID <> CONNECTION_ID() AND COMMAND <> 'Sleep' AND TIME_MS > ${longer};\n`;
        let password = account ? this.accounts.get(account) : this.password;
        let found = await runAs(name, password, query);
        let widened = false;
        try {
            if (found.code !== 0) {
                const room = `WITH MAX_USER_CONNECTIONS ${this.connections + 1};\n`;
                const wider = await admin(`ALTER USER ${this.user(account)} ${room}`);
                if (wider.code !== 0) {
                    return;
                }
                widened = true;
                found = await runAs(name, password, query);
            }
            if (found.code !== 0) {
                password = randomBytes(18).toString('base64url');
                const reset = await admin(`ALTER USER ${this.user(account)} IDENTIFIED BY '${password}' ` +
                    `WITH MAX_USER_CONNECTIONS ${this.connections + 1};\n`);
                if (reset.code !== 0) {
                    return;
                }
                if (account) {
                    this.accounts.set(account, password);
                } else {
                    this.password = password;
                }
                found = await runAs(name, password, query);
            }
            for (const id of found.output.split('\n').filter((line) => /^\d+$/.test(line))) {
                this.expired = true;
                this.onExpire?.();
                // The connection, not only its statement.
                await runAs(name, password, `KILL CONNECTION ${id};\n`);
            }
        } finally {
            if (widened) {
                const narrowed = await admin(
                    `ALTER USER ${this.user(account)} WITH MAX_USER_CONNECTIONS ${this.connections};\n`);
                if (narrowed.code !== 0) {
                    logError('sql', new Error(narrowed.output.trim()));
                }
            }
        }
    }

    /**
     * Prepare the database with SQL (tables and data), without its output.
     *
     * @param {import('./sandbox.js').Program} client a program of the language mysql, compiled
     * @param {string} sql
     * @param {number} seconds longest time, of the processor and on the clock
     * @returns {Promise<{ok: boolean, timedout: boolean, error: string}>} the messages of the mariadb client when it failed
     */
    async prepare(client, sql, seconds) {
        const child = client.start(seconds, {...this.client(), batch: true});
        let error = '';
        let timedout = false;
        child.stdout.resume();
        child.stderr.on('data', (chunk) => {
            error = `${error}${chunk}`.slice(-4096);
        });
        child.stdin.on('error', () => undefined);
        child.stdin.end(sql);
        const timer = setTimeout(() => {
            timedout = true;
            child.kill('SIGKILL');
        }, seconds * 1000);
        try {
            const code = await new Promise((resolve, reject) => {
                child.on('close', resolve);
                child.on('error', reject);
            });
            // The client writes the whole statement before its message.
            const at = error.search(/^ERROR /m);
            return {ok: code === 0 && !timedout, timedout: timedout || this.expired, error: at > 0 ? error.slice(at) : error};
        } finally {
            clearTimeout(timer);
        }
    }

    /**
     * Drop the user and the database, after ending what still runs in them.
     *
     * @returns {Promise<void>}
     */
    async drop() {
        // The client may go away while the database or the accounts are being made: drop them once they are there.
        await this.pending?.catch(() => undefined);
        if (!this.created) {
            return;
        }
        this.created = false;
        clearTimeout(this.watchTimer);
        await this.round;
        const accounts = [undefined, ...this.accounts.keys()];
        for (const account of accounts) {
            await this.kill(account);
        }
        this.accounts.clear();
        await admin(`DROP USER IF EXISTS ${accounts.map((a) => this.user(a)).join(', ')};\n` +
            `DROP DATABASE IF EXISTS \`${this.name}\`;\n`);
    }
}
