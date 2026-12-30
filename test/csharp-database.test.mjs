// This file is part of CodeLab runner, the interactive server of the CodeLab plugins for Moodle.
//
// CodeLab runner is free software: you can redistribute it and/or modify it under the terms of the GNU General Public
// License as published by the Free Software Foundation, either version 3 of the License, or (at your option) any later
// version. It is distributed WITHOUT ANY WARRANTY; see <http://www.gnu.org/licenses/>.

/**
 * Tests of C# programs with a database (sqlSetup, lib/csharpdb.js): Run and grading on Mono, Step on .NET and the C#
 * analyzer. They need MariaDB (CODELAB_MYSQL_PASSWORD), libmono-system-data4.0-cil and roslyn/publish; skipped without them.
 *
 * @copyright  2026 Boban Blagojević
 * @license    http://www.gnu.org/copyleft/gpl.html GNU GPL v3 or later
 */
import {after, before, test} from 'node:test';
import assert from 'node:assert/strict';
import {WebSocket as WsClient} from 'ws';
import {randomUUID} from 'node:crypto';
import {spawnSync} from 'node:child_process';
import {startServer} from '../server.js';
import {sign} from '../lib/token.js';
import {runBatch} from '../lib/batch.js';
import {debuggerAvailable} from '../lib/sandbox.js';
import {Analyzer, analyzerPath, cleanRequest} from '../lib/analysis.js';
import {adoNetDir, checkSqlSetup, csharpDatabaseAvailable, usesAdoNet} from '../lib/csharpdb.js';
import {mysqlSocket} from '../lib/mysql.js';

const WebSocket = globalThis.WebSocket ?? WsClient;
const SECRET = 'test-secret-of-sixteen-or-more';
const skip = !csharpDatabaseAvailable() && 'no MariaDB, System.Data of Mono or MySqlConnector on this machine';
const skipStep = skip || (!debuggerAvailable('csharp') && 'no .NET SDK or netcoredbg on this machine');
const skipEditor = (analyzerPath() === '' || adoNetDir('net471') === '') && 'roslyn/publish is not built';
let server;
let base;

before(async() => {
    server = await startServer({port: 0, host: '127.0.0.1', secret: SECRET});
    base = `127.0.0.1:${server.address().port}`;
});
after(() => server.close());

const SETUP = `CREATE TABLE ucenik (id INT AUTO_INCREMENT PRIMARY KEY, ime VARCHAR(50) NOT NULL, prosek DECIMAL(4,2));
INSERT INTO ucenik (ime, prosek) VALUES ('Đorđe', 4.5), ('Жика', 3.25);
DELIMITER //
CREATE PROCEDURE broj_boljih(IN granica DECIMAL(4,2), OUT broj INT)
BEGIN SELECT COUNT(*) INTO broj FROM ucenik WHERE prosek > granica; END//
CREATE FUNCTION dvostruko(x INT) RETURNS INT DETERMINISTIC RETURN x * 2//
DELIMITER ;
`;

/**
 * A program whose Main has the given lines, with an open connection c.
 *
 * @param {string} body
 * @returns {string}
 */
const program = (body) => `using System;
using System.Data;
using MySqlConnector;

class Program
{
    static void Main()
    {
        using (var c = new MySqlConnection(Environment.GetEnvironmentVariable("CODELAB_DB")))
        {
            c.Open();
${body}
        }
    }
}
`;

const run = (code, sqlSetup = SETUP, more = {}) => runBatch({lang: 'csharp', code, sqlSetup, ...more});

/**
 * A session of a C# program.
 *
 * @param {Object} start more fields of the start message
 * @param {function(Object, WebSocket): void} [each] called with every message
 * @returns {Promise<{out: string, err: string, pauses: Object[], exit: Object}>}
 */
const session = (start, each = () => undefined) => new Promise((resolve, reject) => {
    const token = sign({u: 12, s: 'test', e: Math.floor(Date.now() / 1000) + 60, n: randomUUID()}, SECRET);
    const ws = new WebSocket(`ws://${base}/session?token=${token}`);
    const result = {out: '', err: '', pauses: [], exit: undefined};
    ws.onopen = () => ws.send(JSON.stringify({type: 'start', lang: 'csharp', sqlSetup: SETUP, ...start}));
    ws.onmessage = (event) => {
        const message = JSON.parse(event.data);
        if (message.type === 'out' || message.type === 'err') {
            result[message.type] += message.data;
        } else if (message.type === 'paused') {
            result.pauses.push(message);
        } else if (['exit', 'compile', 'error'].includes(message.type)) {
            result.exit = message;
        }
        each(message, ws);
    };
    ws.onclose = () => resolve(result);
    ws.onerror = reject;
});

/**
 * The databases of sessions that are on the server now.
 *
 * @returns {string[]}
 */
const databases = () => spawnSync('mariadb', ['--batch', '-N', `--socket=${mysqlSocket()}`, '-u',
    process.env.CODELAB_MYSQL_USER || 'codelab_admin', '-e', "SHOW DATABASES LIKE 'cl\\_%'"],
{env: {...process.env, MYSQL_PWD: process.env.CODELAB_MYSQL_PASSWORD}, encoding: 'utf8'}).stdout.split('\n').filter(Boolean);

test('only programs that name ADO.NET get its libraries', () => {
    assert.equal(usesAdoNet('using System;\nclass P { static void Main() { } }'), false);
    assert.equal(usesAdoNet('using System.Data;'), true);
    assert.equal(usesAdoNet('class P { }', [{name: 'Baza.cs', text: 'using MySqlConnector;'}]), true);
    assert.equal(usesAdoNet('class P { }', [{name: 'opis.txt', text: 'using MySqlConnector;'}]), false);
    assert.equal(usesAdoNet('using System.DataX; class MySqlConnectorX { }'), false);
});

test('the field sqlSetup is checked', async() => {
    assert.deepEqual(checkSqlSetup(undefined, 'c', 10), {ok: true, wanted: false, error: ''});
    assert.match(checkSqlSetup('', 'c', 10).error, /only for C#/);
    assert.match(checkSqlSetup(5, 'csharp', 10).error, /not valid/);
    assert.match(checkSqlSetup('SELECT 12345;', 'csharp', 10).error, /not valid/);
    const r = await runBatch({lang: 'python', code: 'print(1)', sqlSetup: ''});
    assert.equal(r.status, 'error');
    assert.match(r.stderr, /only for C#/);
});

test('/health tells whether C# may have a database', async() => {
    const health = await (await fetch(`http://${base}/health`)).json();
    assert.equal(health.csharpdb, csharpDatabaseAvailable());
});

test('grading: reading, parameters, a transaction, a procedure with OUT and a function', {skip}, async() => {
    const r = await run(program(`
            using (var r = new MySqlCommand("SELECT id, ime FROM ucenik ORDER BY id", c).ExecuteReader())
                while (r.Read()) Console.WriteLine(r.GetInt32(0) + " " + r.GetString(1));
            var insert = new MySqlCommand("INSERT INTO ucenik (ime, prosek) VALUES (@ime, @prosek)", c);
            insert.Parameters.AddWithValue("@ime", "O'Neil");
            insert.Parameters.AddWithValue("@prosek", 5m);
            Console.WriteLine(insert.ExecuteNonQuery() + " " + insert.LastInsertedId);
            using (var t = c.BeginTransaction())
            {
                new MySqlCommand("DELETE FROM ucenik", c, t).ExecuteNonQuery();
                t.Rollback();
            }
            var p = new MySqlCommand("broj_boljih", c) { CommandType = CommandType.StoredProcedure };
            p.Parameters.AddWithValue("@granica", 4m);
            p.Parameters.Add("@broj", MySqlDbType.Int32).Direction = ParameterDirection.Output;
            p.ExecuteNonQuery();
            Console.WriteLine(p.Parameters["@broj"].Value);
            var f = new MySqlCommand("dvostruko", c) { CommandType = CommandType.StoredProcedure };
            f.Parameters.AddWithValue("@x", 21);
            f.Parameters.Add("@r", MySqlDbType.Int32).Direction = ParameterDirection.ReturnValue;
            f.ExecuteNonQuery();
            Console.WriteLine(f.Parameters["@r"].Value);`));
    assert.deepEqual([r.status, r.stderr, r.cmpinfo], ['ok', '', '']);
    assert.equal(r.stdout, "1 Đorđe\n2 Жика\n1 3\n2\n42\n");
    assert.ok(r.time > 0);
});

test('grading: DataTable, DataAdapter and CommandBuilder; the same program again comes from the cache', {skip}, async() => {
    const code = program(`
            var a = new MySqlDataAdapter("SELECT * FROM ucenik ORDER BY id", c);
            var b = new MySqlCommandBuilder(a);
            var t = new DataTable();
            a.Fill(t);
            t.Rows[0]["prosek"] = 2m;
            Console.WriteLine(a.Update(t) + " " + t.Select("prosek > 3").Length);
            Console.WriteLine(new MySqlCommand("SELECT COUNT(*) FROM ucenik WHERE prosek = 2", c).ExecuteScalar());`);
    for (let i = 0; i < 2; i++) {
        const r = await run(code);
        assert.deepEqual([r.status, r.stdout, r.stderr], ['ok', '1 1\n1\n', '']);
    }
});

test('an empty sqlSetup gives an empty database; every run has its own, dropped at the end', {skip}, async() => {
    const code = program(`
            new MySqlCommand("CREATE TABLE t (a INT)", c).ExecuteNonQuery();
            Console.WriteLine(new MySqlCommand("SELECT DATABASE()", c).ExecuteScalar());`);
    const [a, b] = await Promise.all([run(code, ''), run(code, '')]);
    assert.deepEqual([a.status, b.status], ['ok', 'ok']);
    assert.match(a.stdout, /^cl_[0-9a-f]{16}\n$/);
    assert.notEqual(a.stdout, b.stdout);
    const left = databases();
    assert.ok(!left.includes(a.stdout.trim()) && !left.includes(b.stdout.trim()));
});

test('messages: an error in the setup, a wrong password, an unhandled exception of MariaDB', {skip}, async() => {
    const setup = await run(program(''), 'CREATE TABLE a (id INT);\nINSERT INTO nema VALUES (1);');
    assert.equal(setup.status, 'runtime');
    assert.match(setup.stderr, /^Setup: ERROR 1146 .* at line 2/);
    const login = await run(program(`
            var b = new MySqlConnectionStringBuilder(Environment.GetEnvironmentVariable("CODELAB_DB")) { Password = "x" };
            try { using (var d = new MySqlConnection(b.ConnectionString)) d.Open(); }
            catch (MySqlException e) { Console.WriteLine(e.Number); }`));
    assert.deepEqual([login.status, login.stdout], ['ok', '1045\n']);
    const table = await run(program('new MySqlCommand("SELECT * FROM nema", c).ExecuteScalar();'));
    assert.equal(table.status, 'runtime');
    assert.match(table.stderr, /MySqlException.*nema' doesn't exist/);
});

test('without sqlSetup there is no database, but DataTable works', {skip}, async() => {
    const r = await runBatch({lang: 'csharp', code: 'using System;\nusing System.Data;\nclass P { static void Main() { var t = new DataTable(); ' +
        't.Columns.Add("a", typeof(int)); t.Rows.Add(7); Console.WriteLine(t.Rows[0]["a"] + "|" + ' +
        'Environment.GetEnvironmentVariable("CODELAB_DB") + "|"); } }'});
    assert.deepEqual([r.status, r.stdout], ['ok', '7||\n']);
});

test('all connections in use while the watchdog looks: the password of the program stays', {skip}, async() => {
    const r = await run(program(`
            string cs = Environment.GetEnvironmentVariable("CODELAB_DB") + ";Pooling=false";
            var open = new System.Collections.Generic.List<MySqlConnection>();
            try { for (int i = 0; i < 10; i++) { var d = new MySqlConnection(cs); d.Open(); open.Add(d); } }
            catch (MySqlException e) { Console.WriteLine(e.Number); }
            System.Threading.Thread.Sleep(5000);
            foreach (var d in open) d.Close();
            using (var d = new MySqlConnection(cs)) { d.Open(); Console.WriteLine("open"); }`));
    assert.deepEqual([r.status, r.stdout, r.stderr], ['ok', '1226\nopen\n', '']);
});

test('a statement without end is stopped', {skip}, async() => {
    const limit = await run(program(`
            try { new MySqlCommand("SELECT COUNT(*) FROM information_schema.COLLATIONS a, information_schema.COLLATIONS b, ` +
        `information_schema.COLLATIONS c, information_schema.COLLATIONS d", c).ExecuteScalar(); Console.WriteLine("end"); }
            catch (MySqlException e) { Console.WriteLine(e.Number); }`));
    assert.deepEqual([limit.status, limit.stdout], ['ok', '1969\n']);
    const off = await run(program(`
            new MySqlCommand("SET SESSION max_statement_time = 0", c).ExecuteNonQuery();
            new MySqlCommand("SELECT SLEEP(60)", c) { CommandTimeout = 0 }.ExecuteScalar();`));
    assert.equal(off.status, 'time');
});

test('session: the program reads its input and the database', {skip}, async() => {
    const r = await session({stdin: '2', code: program(`
            var q = new MySqlCommand("SELECT ime FROM ucenik WHERE id = @id", c);
            q.Parameters.AddWithValue("@id", int.Parse(Console.ReadLine()));
            Console.WriteLine(q.ExecuteScalar());`)});
    assert.deepEqual([r.out, r.err, r.exit.status], ['Жика\n', '', 'ok']);
});

test('session: an error in the setup, and leaving while the setup runs', {skip}, async() => {
    const bad = await session({code: program(''), sqlSetup: 'SELEKT 1;'});
    assert.equal(bad.exit.status, 'runtime');
    assert.match(bad.err, /^Setup: ERROR 1064/);
    const before = databases();
    const left = await session({code: program(''), sqlSetup: 'DO SLEEP(4);'}, (message, ws) => {
        if (message.type === 'compiling') {
            setTimeout(() => ws.send(JSON.stringify({type: 'stop'})), 1500);
        }
    });
    assert.equal(left.exit.status, 'stopped');
    for (let i = 0; i < 50 && databases().length > before.length; i++) {
        await new Promise((resolve) => setTimeout(resolve, 100));
    }
    assert.deepEqual(databases(), before);
});

test('Step: the program stops at a line and sees its database', {skip: skipStep}, async() => {
    const code = program(`            int broj = Convert.ToInt32(new MySqlCommand("SELECT COUNT(*) FROM ucenik", c).ExecuteScalar());
            Console.WriteLine(broj);
            var t = new DataTable();
            new MySqlDataAdapter("SELECT * FROM ucenik", c).Fill(t);
            Console.WriteLine(t.Rows[1]["ime"]);`);
    const line = code.split('\n').findIndex((l) => l.includes('WriteLine(broj)')) + 1;
    const r = await session({code, debug: true, step: false, breakpoints: [line]}, (message, ws) => {
        if (message.type === 'paused') {
            ws.send(JSON.stringify({type: message.line === line ? 'next' : 'continue'}));
        }
    });
    assert.deepEqual(r.pauses.map((p) => p.line), [line, line + 1]);
    assert.equal(r.pauses[0].vars.find((v) => v.name === 'broj').value, '2');
    assert.deepEqual([r.out, r.err, r.exit.status], ['2\nЖика\n', '', 'ok']);
});

test('Step: objects of the library by their type, the own ones with their contents, in CPU time for a longer program', {skip: skipStep}, async() => {
    const code = `${program(`            var komanda = new MySqlCommand("SELECT ime FROM ucenik WHERE prosek > @p", c);
            komanda.Parameters.AddWithValue("@p", 1);
            var t = new DataTable();
            new MySqlDataAdapter(komanda).Fill(t);
            var redovi = t.Select();
            var spisak = new Spisak { Veza = c };
            for (int i = 0; i < 20; i++)
            {
                DataRow red = t.Rows[i % 2];
                spisak.Imena.Add((string) red["ime"]);
            }
            Console.WriteLine(spisak.Imena.Count);`)}
class Spisak
{
    public MySqlConnection Veza;
    public System.Collections.Generic.List<string> Imena = new System.Collections.Generic.List<string>();
}
`;
    const r = await session({code, debug: true, step: true, breakpoints: []}, (message, ws) => {
        if (message.type === 'paused') {
            ws.send('{"type":"next"}');
        }
    });
    // It was stopped after about 25 lines before.
    assert.deepEqual([r.out, r.err, r.exit.status], ['20\n', '', 'ok']);
    assert.ok(r.pauses.length > 80, String(r.pauses.length));
    const last = r.pauses.findLast((p) => p.vars.some((v) => v.name === 'red' && v.value !== 'null'));
    const value = (name) => last.vars.find((v) => v.name === name).value;
    assert.deepEqual(['c', 'komanda', 't', 'red'].map(value), ['{MySqlConnector.MySqlConnection}', '{MySqlConnector.MySqlCommand}',
        '{System.Data.DataTable}', '{System.Data.DataRow}']);
    assert.equal(value('redovi'), '{{System.Data.DataRow}, {System.Data.DataRow}}');
    assert.match(value('spisak'), /Veza = \{MySqlConnector\.MySqlConnection\}/);
    // The memory view has only the objects of the program.
    const {refs, heap} = last.objects;
    assert.deepEqual(['c', 'komanda', 't'].filter((name) => name in refs[0]), []);
    assert.ok(refs[0].spisak.r && refs[0].redovi.r);
    assert.deepEqual(Object.values(heap).map((o) => o.t).filter((t) => /^MySql|^Data(?!Row\[)|^Conn/.test(t)), []);
    assert.deepEqual(heap[refs[0].spisak.r].items[0], [{v: 'Veza'}, {v: '{MySqlConnection}'}]);
});

test('the editor knows MySqlConnector and System.Data', {skip: skipEditor}, async() => {
    const analyzer = new Analyzer({dll: analyzerPath(), idleMs: 0, timeoutMs: 60000});
    try {
        const code = program('            var cmd = new MySqlCommand("SELECT 1", c);\n            cmd.\n');
        const lines = code.split('\n');
        const line = lines.findIndex((l) => l.trim() === 'cmd.') + 1;
        const members = await analyzer.ask(cleanRequest({op: 'complete', code, line, column: lines[line - 1].length + 1}));
        const labels = members.items.map((i) => i.label);
        assert.ok(labels.includes('ExecuteReader') && labels.includes('ExecuteScalarAsync'), labels.join());
        const whole = program(`            var t = c.BeginTransaction(IsolationLevel.Serializable);
            c.EnlistTransaction(null);
            var a = new MySqlDataAdapter("SELECT 1", c);
            var d = new DataTable();
            a.Fill(d);
            var x = c.BeginTransactionAsync();`);
        assert.deepEqual((await analyzer.ask(cleanRequest({op: 'diagnostics', code: whole}))).items, []);
    } finally {
        analyzer.stop();
    }
});
