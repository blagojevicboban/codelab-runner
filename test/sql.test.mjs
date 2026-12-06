// This file is part of CodeLab runner, the interactive server of the CodeLab plugins for Moodle.
//
// CodeLab runner is free software: you can redistribute it and/or modify it under the terms of the GNU General Public
// License as published by the Free Software Foundation, either version 3 of the License, or (at your option) any later
// version. It is distributed WITHOUT ANY WARRANTY; see <http://www.gnu.org/licenses/>.

/**
 * Tests of SQL on MariaDB. They run only when the runner's MariaDB user is set (CODELAB_MYSQL_PASSWORD, see
 * deploy/mariadb-admin.sh).
 *
 * @copyright  2026 Boban Blagojević
 * @license    http://www.gnu.org/copyleft/gpl.html GNU GPL v3 or later
 */
import {after, before, test} from 'node:test';
import assert from 'node:assert/strict';
import {WebSocket as WsClient} from 'ws';
import {randomUUID} from 'node:crypto';
import {spawn} from 'node:child_process';
import {startServer} from '../server.js';
import {sign} from '../lib/token.js';
import {SessionDatabase} from '../lib/mysql.js';
import {runBatch} from '../lib/batch.js';

// Node 20 has no WebSocket client of its own.
const WebSocket = globalThis.WebSocket ?? WsClient;
const SECRET = 'test-secret-of-sixteen-or-more';
const skip = !process.env.CODELAB_MYSQL_PASSWORD && 'CODELAB_MYSQL_PASSWORD is not set';
let server;
let base;

before(async() => {
    server = await startServer({port: 0, host: '127.0.0.1', secret: SECRET});
    base = `ws://127.0.0.1:${server.address().port}/session`;
});
after(() => server.close());

/**
 * Run SQL.
 *
 * @param {string} code
 * @param {string} [setup]
 * @param {Object} [more] more fields of the start message
 * @returns {Promise<{out: string, err: string, exit: Object}>}
 */
const sql = (code, setup = '', more = {}) => new Promise((resolve, reject) => {
    const token = sign({u: 11, s: 'test', e: Math.floor(Date.now() / 1000) + 60, n: randomUUID()}, SECRET);
    const ws = new WebSocket(`${base}?token=${token}`);
    const result = {out: '', err: '', exit: undefined};
    ws.onopen = () => ws.send(JSON.stringify({type: 'start', lang: 'mysql', code, setup, ...more}));
    ws.onmessage = (event) => {
        const message = JSON.parse(event.data);
        if (message.type === 'out') {
            result.out += message.data;
        } else if (message.type === 'err') {
            result.err += message.data;
        } else if (['exit', 'error'].includes(message.type)) {
            result.exit = message;
        }
    };
    ws.onclose = () => resolve(result);
    ws.onerror = reject;
});

const SETUP = 'CREATE TABLE knjiga (id INT AUTO_INCREMENT PRIMARY KEY, naslov VARCHAR(50), godina INT);\n' +
    "INSERT INTO knjiga (naslov, godina) VALUES ('Na Drini ćuprija', 1945), ('Prokleta avlija', 1954);\n";

test('a query on the tables of the setup, shown as by the mariadb client', {skip}, async() => {
    const r = await sql('SELECT naslov, godina FROM knjiga ORDER BY godina DESC;', SETUP);
    assert.equal(r.exit.status, 'ok');
    assert.match(r.out, /\| naslov\s+\| godina \|/);
    assert.match(r.out, /\| Prokleta avlija\s+\|\s+1954 \|[\s\S]*Na Drini ćuprija/);
    assert.match(r.out, /2 rows in set/);
    assert.doesNotMatch(r.out, /Bye/);
});

test('changes and their messages, then an error with its line', {skip}, async() => {
    const r = await sql("INSERT INTO knjiga (naslov, godina) VALUES ('Seobe', 1929);\nSELECT COUNT(*) AS broj FROM knjiga;\n" +
        'SELECT nema FROM knjiga;\n', SETUP);
    assert.match(r.out, /Query OK, 1 row affected/);
    assert.match(r.out, /\|\s+3 \|/);
    assert.match(r.err, /ERROR 1054 \(42S22\) at line 3: Unknown column 'nema'/);
    assert.equal(r.exit.status, 'runtime');
});

test('each session has its own database', {skip}, async() => {
    const first = await sql("INSERT INTO knjiga (naslov, godina) VALUES ('Seobe', 1929);", SETUP);
    assert.equal(first.exit.status, 'ok');
    const second = await sql('SELECT COUNT(*) AS broj FROM knjiga;', SETUP);
    assert.match(second.out, /\|\s+2 \|/);
});

test('no other databases, no files, and a time limit per statement', {skip}, async() => {
    const dbs = await sql('SHOW DATABASES;');
    assert.doesNotMatch(dbs.out, /moodle|mysql\b/);
    const file = await sql("SELECT LOAD_FILE('/etc/passwd') AS f;");
    assert.match(file.out, /NULL/);
    const slow = await sql('SELECT SLEEP(20);');
    assert.match(slow.err, /max_statement_time exceeded/);
});

test('statements that still run end when the database is dropped', {skip, timeout: 30000}, async() => {
    const database = new SessionDatabase(60);
    await database.create();
    const {args, env} = database.client(['--batch', '--unbuffered',
        `--socket=${process.env.CODELAB_MYSQL_SOCKET || '/run/mysqld/mysqld.sock'}`]);
    const clients = [1, 2].map(() => {
        const child = spawn('mariadb', args, {env: {PATH: process.env.PATH, ...env}});
        const ready = new Promise((resolve) => child.stdout.once('data', resolve));
        const closed = new Promise((resolve) => child.on('close', resolve));
        child.stdin.write("SELECT 'ready';\nSELECT SLEEP(60);\n");
        child.stdin.end();
        return {child, ready, closed};
    });
    try {
        await Promise.all(clients.map((c) => c.ready));
        const started = Date.now();
        await database.drop();
        const codes = await Promise.all(clients.map((c) => c.closed));
        assert.ok(Date.now() - started < 10000, 'the statements went on');
        assert.ok(codes.every((code) => code !== 0));
    } finally {
        clients.forEach((c) => c.child.kill('SIGKILL'));
        await database.drop();
    }
});

test('an error in the setup is reported as such', {skip}, async() => {
    const r = await sql('SELECT 1;', 'CREATE TABLE x (;');
    assert.match(r.err, /^Setup: ERROR 1064/);
    assert.equal(r.exit.status, 'runtime');
});

test('a transaction session: B waits for the lock of A until A commits', {skip}, async() => {
    const token = sign({u: 11, s: 'test', e: Math.floor(Date.now() / 1000) + 60, n: randomUUID()}, SECRET);
    const ws = new WebSocket(`${base}?token=${token}`);
    const events = [];
    const out = {A: '', B: ''};
    const send = (pane, code) => ws.send(JSON.stringify({type: 'sql', pane, code}));
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const waitFor = async(check) => {
        for (let i = 0; i < 100 && !check(); i++) {
            await sleep(100);
        }
        return check();
    };
    ws.onmessage = (event) => {
        const message = JSON.parse(event.data);
        events.push(message);
        if (message.type === 'out' || message.type === 'err') {
            out[message.pane] += message.data;
        }
    };
    await new Promise((resolve) => (ws.onopen = resolve));
    ws.send(JSON.stringify({type: 'start', lang: 'mysql', txn: true, code: '-- two sessions',
        setup: 'CREATE TABLE t (id INT PRIMARY KEY, n INT) ENGINE=InnoDB;\nINSERT INTO t VALUES (1, 1);'}));
    assert.ok(await waitFor(() => events.some((e) => e.type === 'txnready')));
    const done = (pane, n) => events.some((e) => e.type === 'done' && e.pane === pane && e.n === n);
    send('A', 'BEGIN;\nUPDATE t SET n = 2 WHERE id = 1;');
    assert.ok(await waitFor(() => done('A', 1)));
    send('B', 'UPDATE t SET n = 3 WHERE id = 1;');
    await sleep(1500);
    assert.equal(done('B', 2), false, 'B waits for the lock');
    send('A', 'COMMIT;');
    assert.ok(await waitFor(() => done('A', 3) && done('B', 2)));
    send('B', 'SELECT n FROM t;');
    assert.ok(await waitFor(() => done('B', 4)));
    assert.match(out.B, /\|\s+3 \|/);
    assert.doesNotMatch(out.A + out.B, /CODELAB-END/);
    ws.send(JSON.stringify({type: 'stop'}));
    await new Promise((resolve) => (ws.onclose = resolve));
});

const STEPS = [
    {grant: {account: 'ana', privileges: ['SELECT'], table: 'knjiga', columns: ['naslov']}},
    {as: 'ana', sql: 'SHOW GRANTS;\nSELECT naslov FROM knjiga;'},
    {as: 'ana', sql: 'SELECT godina FROM knjiga;'},
];

test('practice accounts: granted columns are read, others are refused', {skip}, async() => {
    const r = await runBatch({lang: 'mysql', setup: SETUP, steps: STEPS});
    assert.equal(r.status, 'runtime');
    assert.match(r.stdout, /GRANT SELECT \(`naslov`\) ON/);
    assert.match(r.stdout, /Prokleta avlija/);
    assert.match(r.stderr, /ERROR 1143 .*SELECT command denied/);
});

test('practice accounts: before a grant and after a revoke the data is refused', {skip}, async() => {
    const read = {as: 'marko', sql: 'SELECT naslov FROM knjiga;'};
    const spec = {account: 'marko', privileges: ['SELECT'], table: 'knjiga'};
    assert.match((await runBatch({lang: 'mysql', setup: SETUP, steps: [read]})).stderr, /command denied/);
    const r = await runBatch({lang: 'mysql', setup: SETUP, steps: [{grant: spec}, read, {revoke: spec}, read]});
    assert.match(r.stdout, /Prokleta avlija/);
    assert.match(r.stderr, /command denied/);
});

test('practice accounts: a procedure, the user of the session cannot grant, and a refused grant', {skip}, async() => {
    const setup = `${SETUP}CREATE PROCEDURE broj() SELECT COUNT(*) AS broj FROM knjiga;\n`;
    const r = await runBatch({lang: 'mysql', setup, steps: [
        {grant: {account: 'ana', privileges: ['EXECUTE'], procedure: 'broj'}}, {as: 'ana', sql: 'CALL broj();'}]});
    assert.equal(r.status, 'ok', r.stderr);
    assert.match(r.stdout, /\|\s+2 \|/);
    const own = await runBatch({lang: 'mysql', setup, steps: [{sql: 'GRANT SELECT ON knjiga TO CURRENT_USER();'}]});
    assert.equal(own.status, 'runtime');
    const missing = await runBatch({lang: 'mysql', steps: [
        {grant: {account: 'ana', privileges: ['SELECT'], table: 'nema'}}]});
    assert.equal(missing.status, 'runtime');
    assert.match(missing.stderr, /^ERROR 1146/);
    assert.doesNotMatch(missing.stderr, /codelab_admin/);
});

test('practice accounts in a session, shown as by the mariadb client', {skip}, async() => {
    const r = await sql(undefined, SETUP, {steps: STEPS});
    assert.match(r.out, /GRANT SELECT \(`naslov`\) ON `cl_\w+`\.`knjiga` TO ana\n[\s\S]*Query OK/);
    assert.match(r.out, /Prokleta avlija/);
    assert.match(r.err, /command denied/);
    assert.equal(r.exit.status, 'runtime');
});

test('practice accounts are dropped with the database', {skip}, async() => {
    const database = new SessionDatabase();
    await database.create();
    await database.createAccounts();
    const socket = process.env.CODELAB_MYSQL_SOCKET || '/run/mysqld/mysqld.sock';
    const {args, env} = database.client(['--batch', `--socket=${socket}`], 'ana');
    const signIn = () => new Promise((resolve) => {
        const child = spawn('mariadb', [...args, '-e', 'SELECT 1'], {env: {PATH: process.env.PATH, ...env}});
        child.on('close', resolve);
    });
    assert.equal(await signIn(), 0);
    await database.drop();
    assert.notEqual(await signIn(), 0);
});

test('a database dropped while it is being made is not left behind', {skip}, async() => {
    const database = new SessionDatabase();
    const made = database.create();
    await database.drop();
    await made;
    const socket = process.env.CODELAB_MYSQL_SOCKET || '/run/mysqld/mysqld.sock';
    const {args, env} = database.client(['--batch', `--socket=${socket}`]);
    const code = await new Promise((resolve) => {
        spawn('mariadb', [...args, '-e', 'SELECT 1'], {env: {PATH: process.env.PATH, ...env}}).on('close', resolve);
    });
    assert.notEqual(code, 0);
});

const REFUSAL = [
    {as: 'ana', sql: 'SELECT naslov FROM knjiga;', continue: true},
    {grant: {account: 'ana', privileges: ['SELECT'], table: 'nema'}, continue: true},
    {grant: {account: 'ana', privileges: ['SELECT'], table: 'knjiga'}},
    {as: 'ana', sql: 'SELECT naslov FROM knjiga;'},
];

test('a step with continue may fail: a refusal, a grant, and the same query again', {skip}, async() => {
    const r = await runBatch({lang: 'mysql', setup: SETUP, steps: REFUSAL});
    assert.equal(r.status, 'ok', r.stderr);
    assert.match(r.stderr, /command denied[\s\S]*ERROR 1146/);
    assert.match(r.stdout, /Prokleta avlija/);
    const s = await sql(undefined, SETUP, {steps: REFUSAL});
    assert.equal(s.exit.status, 'ok');
    assert.match(s.err, /command denied/);
    assert.match(s.out, /Prokleta avlija/);
});

test('a later step without continue still ends the run and sets its status', {skip}, async() => {
    const r = await runBatch({lang: 'mysql', setup: SETUP, steps: [REFUSAL[0],
        {sql: 'SELECT nema FROM knjiga;'}, {sql: "SELECT 'posle';"}]});
    assert.equal(r.status, 'runtime');
    assert.doesNotMatch(r.stdout, /posle/);
});

/**
 * A client that stays open for a statement.
 *
 * @param {SessionDatabase} database
 * @param {string} code
 * @param {string} [account]
 * @returns {{child: Object, closed: Promise<number>}}
 */
const open = (database, code, account = undefined) => {
    const socket = process.env.CODELAB_MYSQL_SOCKET || '/run/mysqld/mysqld.sock';
    const {args, env} = database.client(['--batch', `--socket=${socket}`], account);
    const child = spawn('mariadb', args, {env: {PATH: process.env.PATH, ...env}});
    const closed = new Promise((resolve) => child.on('close', resolve));
    child.stdin.end(code);
    return {child, closed};
};

test('the watchdog ends long statements of the user and of both accounts', {skip, timeout: 30000}, async() => {
    const database = new SessionDatabase(60);
    let told = 0;
    database.onExpire = () => told++;
    await database.create();
    await database.createAccounts();
    // The accounts keep their limit of 60 s; the watchdog is given a shorter one.
    database.seconds = 1;
    const clients = [open(database, 'SELECT SLEEP(60);'), open(database, 'SELECT SLEEP(60);', 'ana'),
        open(database, 'SELECT SLEEP(60);', 'marko')];
    try {
        const codes = await Promise.all(clients.map((c) => c.closed));
        assert.ok(codes.every((code) => code !== 0));
        assert.equal(database.expired, true);
        assert.ok(told >= 3);
        // The database stays for what comes next.
        assert.equal(await open(database, 'SELECT 1;').closed, 0);
    } finally {
        clients.forEach((c) => c.child.kill('SIGKILL'));
        await database.drop();
    }
});

test('the watchdog also works when no connection of the account is free', {skip, timeout: 30000}, async() => {
    const database = new SessionDatabase(60);
    await database.create();
    database.seconds = 1;
    const clients = [1, 2, 3].map(() => open(database, 'SELECT SLEEP(60);'));
    try {
        const codes = await Promise.all(clients.map((c) => c.closed));
        assert.ok(codes.every((code) => code !== 0));
        // The extra connection was only for the look: afterwards the account has its usual number again.
        clearTimeout(database.watchTimer);
        await database.round;
        database.seconds = 60;
        const more = [1, 2, 3, 4, 5, 6].map(() => open(database, 'SELECT SLEEP(2);'));
        const after = await Promise.all(more.map((c) => c.closed));
        assert.equal(after.filter((code) => code === 0).length, 3);
    } finally {
        clients.forEach((c) => c.child.kill('SIGKILL'));
        await database.drop();
    }
});

test('the watchdog leaves shorter statements and idle connections alone', {skip, timeout: 30000}, async() => {
    const database = new SessionDatabase(5);
    await database.create();
    try {
        const socket = process.env.CODELAB_MYSQL_SOCKET || '/run/mysqld/mysqld.sock';
        const idle = database.client(['--batch', `--socket=${socket}`]);
        const child = spawn('mariadb', [...idle.args, '--unbuffered'], {env: {PATH: process.env.PATH, ...idle.env}});
        let out = '';
        child.stdout.on('data', (c) => (out += c));
        const closed = new Promise((resolve) => child.on('close', resolve));
        child.stdin.write('SELECT SLEEP(3);\n');
        await new Promise((resolve) => setTimeout(resolve, 9000));
        child.stdin.end('SELECT 42 AS later;\n');
        assert.equal(await closed, 0);
        assert.match(out, /42/);
        assert.equal(database.expired, false);
    } finally {
        await database.drop();
    }
});
