// This file is part of CodeLab runner, the interactive server of the CodeLab plugins for Moodle.
//
// CodeLab runner is free software: you can redistribute it and/or modify it under the terms of the GNU General Public
// License as published by the Free Software Foundation, either version 3 of the License, or (at your option) any later
// version. It is distributed WITHOUT ANY WARRANTY; see <http://www.gnu.org/licenses/>.

/**
 * Tests of the server with real programs in the sandbox (needs Linux with bwrap, gcc, g++, javac and mcs).
 *
 * @copyright  2026 Boban Blagojević
 * @license    http://www.gnu.org/copyleft/gpl.html GNU GPL v3 or later
 */
import {after, before, test} from 'node:test';
import assert from 'node:assert/strict';
import {WebSocket as WsClient} from 'ws';
import {createHmac, randomUUID} from 'node:crypto';
import {startServer} from '../server.js';
import {sign} from '../lib/token.js';

// Node 20 has no WebSocket client of its own.
const WebSocket = globalThis.WebSocket ?? WsClient;
const SECRET = 'test-secret-of-sixteen-or-more';
let server;
let base;

before(async() => {
    process.env.CODELAB_CPU_SECONDS = '2';
    server = await startServer({port: 0, host: '127.0.0.1', secret: SECRET});
    base = `ws://127.0.0.1:${server.address().port}/session`;
});
after(() => server.close());

const token = (extra = {}) => sign({u: 7, s: 'test', e: Math.floor(Date.now() / 1000) + 60, n: randomUUID(), ...extra}, SECRET);

/**
 * Open a session, run a program and answer its prompts.
 *
 * @param {string} lang
 * @param {string} code
 * @param {Object} [options]
 * @param {string[]} [options.lines] lines typed after the program starts, one after each output
 * @param {string} [options.stdin] input given at the start
 * @param {boolean} [options.eof] send the end of the input after the lines
 * @param {boolean} [options.stop] stop the program after the first output
 * @param {string[]} [options.args] command line arguments of the program
 * @param {boolean} [options.binary] ask for binary files
 * @returns {Promise<{out: string, err: string, messages: Object[], exit: Object|undefined}>}
 */
const session = (lang, code, {lines = [], stdin = '', eof = false, stop = false, grant = {}, files, args, binary} = {}) =>
    new Promise((resolve, reject) => {
    const ws = new WebSocket(`${base}?token=${token(grant)}`);
    const result = {out: '', err: '', files: [], messages: [], exit: undefined};
    const pending = [...lines];
    ws.onopen = () => ws.send(JSON.stringify({type: 'start', lang, code, stdin, ...(files ? {files} : {}), ...(args ? {args} : {}),
        ...(binary ? {binary} : {})}));
    ws.onmessage = (event) => {
        const message = JSON.parse(event.data);
        result.messages.push(message.type);
        if (message.type === 'files') {
            result.files = message.files;
        }
        if (message.type === 'out') {
            result.out += message.data;
            if (stop) {
                ws.send(JSON.stringify({type: 'stop'}));
            } else if (pending.length) {
                ws.send(JSON.stringify({type: 'stdin', data: `${pending.shift()}\n`}));
                if (!pending.length && eof) {
                    ws.send(JSON.stringify({type: 'eof'}));
                }
            }
        } else if (message.type === 'err') {
            result.err += message.data;
        } else if (['exit', 'compile', 'error'].includes(message.type)) {
            result.exit = message;
        }
    };
    ws.onclose = () => resolve(result);
    ws.onerror = (e) => reject(e);
});

test('C: the prompt arrives before the input, then the answer', async() => {
    const code = '#include <stdio.h>\nint main(void)\n{\n    int a, b;\n    printf("a = ");\n    scanf("%d", &a);\n' +
        '    printf("b = ");\n    scanf("%d", &b);\n    printf("a + b = %d\\n", a + b);\n    return 0;\n}\n';
    const r = await session('c', code, {lines: ['20', '22']});
    assert.equal(r.out, 'a = b = a + b = 42\n');
    assert.equal(r.exit.status, 'ok');
    assert.deepEqual(r.messages.slice(0, 2), ['compiling', 'running']);
});

test('C++ with cin and input given at the start', async() => {
    const code = '#include <iostream>\nusing namespace std;\nint main()\n{\n    string name;\n    cout << "Name? ";\n' +
        '    cin >> name;\n    cout << "Hello, " << name << "!" << endl;\n}\n';
    const r = await session('cpp', code, {stdin: 'Ana'});
    assert.equal(r.out, 'Name? Hello, Ana!\n');
    assert.equal(r.exit.status, 'ok');
});

test('Java: Scanner reads until the end of the input', async() => {
    const code = 'import java.util.Scanner;\npublic class Zbir {\n    public static void main(String[] args) {\n' +
        '        Scanner in = new Scanner(System.in);\n        int s = 0;\n        System.out.print("> ");\n' +
        '        while (in.hasNextInt()) { s += in.nextInt(); System.out.print("> "); }\n' +
        '        System.out.println("sum " + s);\n    }\n}\n';
    const r = await session('java', code, {lines: ['1', '2', '3'], eof: true});
    assert.equal(r.out, '> > > > sum 6\n');
    assert.equal(r.exit.status, 'ok');
});

test('C#: Console.ReadLine', async() => {
    const code = 'using System;\nclass P\n{\n    static void Main()\n    {\n        Console.Write("x: ");\n' +
        '        int x = int.Parse(Console.ReadLine());\n        Console.WriteLine(x * x);\n    }\n}\n';
    const r = await session('csharp', code, {lines: ['12']});
    assert.equal(r.out, 'x: 144\n');
    assert.equal(r.exit.status, 'ok');
});

test('a compilation error ends the session with the message', async() => {
    const r = await session('c', 'int main(void) { return x; }\n');
    assert.equal(r.exit.type, 'compile');
    assert.match(r.exit.output, /x/);
});

test('an endless loop ends at the CPU limit', async() => {
    const r = await session('c', 'int main(void) { for (;;) {} }\n');
    assert.equal(r.exit.status, 'time');
});

test('Stop ends a program that waits for input', async() => {
    const code = '#include <stdio.h>\nint main(void) { int a; printf("?"); scanf("%d", &a); return 0; }\n';
    const r = await session('c', code, {stop: true});
    assert.equal(r.exit.status, 'stopped');
});

test('the sandbox has no network', async() => {
    const code = '#include <stdio.h>\n#include <netdb.h>\nint main(void) { printf("%s\\n", gethostbyname("example.com") ? "net" : "none");' +
        ' return 0; }\n';
    const r = await session('c', code);
    assert.equal(r.out, 'none\n');
});

test('files of CODELAB_HIDE are empty for a program, /tmp is small', async() => {
    const saved = process.env.CODELAB_HIDE;
    // /etc/hostname (readable by everyone) stands for /etc/codelab-runner.env, which the runner's user can read.
    process.env.CODELAB_HIDE = '/etc/hostname';
    try {
        const code = '#include <stdio.h>\nint main(void) { int c = EOF; FILE *f = fopen("/etc/hostname", "r");' +
            ' if (f) c = fgetc(f); printf("first:%d\\n", c);' +
            // Files of 8 MB (a file may have 16 MB, prlimit --fsize) until /tmp is full.
            ' long n = 0; static char z[1 << 20]; char name[32]; int full = 0;' +
            ' for (int i = 0; i < 25 && !full; i++) { sprintf(name, "/tmp/f%d", i); FILE *t = fopen(name, "w");' +
            ' if (!t) break; for (int k = 0; k < 8; k++) { if (fwrite(z, 1, sizeof z, t) != sizeof z || fflush(t) != 0)' +
            ' { full = 1; break; } n++; } fclose(t); }' +
            ' printf("tmp:%ld\\n", n); return 0; }\n';
        const r = await session('c', code);
        assert.match(r.out, /first:-1\n/, r.out);
        const mb = Number(/tmp:(\d+)/.exec(r.out)?.[1]);
        assert.ok(mb >= 1 && mb <= 64, r.out);
    } finally {
        if (saved === undefined) {
            delete process.env.CODELAB_HIDE;
        } else {
            process.env.CODELAB_HIDE = saved;
        }
    }
});

test('a token is used once, and a bad token is refused', async() => {
    const t = token();
    const first = new WebSocket(`${base}?token=${t}`);
    await new Promise((resolve) => (first.onopen = resolve));
    first.close();
    for (const bad of [t, 'x.y', token({e: 1})]) {
        const ws = new WebSocket(`${base}?token=${bad}`);
        const outcome = await new Promise((resolve) => {
            ws.onopen = () => resolve('open');
            ws.onerror = () => resolve('refused');
        });
        assert.equal(outcome, 'refused');
    }
});

test('a token for one language does not run another', async() => {
    const code = '#include <stdio.h>\nint main(void) { printf("ok\\n"); return 0; }\n';
    const wrong = await session('c', code, {grant: {l: 'cpp'}});
    assert.equal(wrong.exit.type, 'error');
    assert.equal(wrong.out, '');
    const right = await session('c', code, {grant: {l: 'c'}});
    assert.equal(right.out, 'ok\n');
});

test('/health shows the load only to a signed request', async() => {
    const health = base.replace(/^ws/, 'http').replace(/\/session$/, '/health');
    const open = await (await fetch(health)).json();
    assert.equal(open.ok, true);
    assert.equal(open.sessions, undefined);
    const time = String(Math.floor(Date.now() / 1000));
    const signature = createHmac('sha256', SECRET).update(`${time}
`).digest('base64url');
    const signed = await (await fetch(health, {headers: {'X-CodeLab-Time': time, 'X-CodeLab-Signature': signature}})).json();
    assert.equal(typeof signed.sessions, 'number');
    assert.match(signed.version, /^\d+\.\d+\.\d+$/);
});

test('hooks: sessions with a secretsResolver, refused and counted by authorize and onRun', async() => {
    const runs = [];
    const resolver = {of: (site) => (site === 'school' || site === 'blocked' ? 'resolver-secret-of-the-sites' : '')};
    const hooked = await startServer({port: 0, host: '127.0.0.1', secretsResolver: resolver,
        allowOrigin: () => true,
        authorize: ({site}) => (site === 'blocked' ? {ok: false, code: 403, reason: 'suspended'} : {ok: true}),
        onRun: (run) => runs.push(run)});
    const url = `ws://127.0.0.1:${hooked.address().port}/session`;
    const open = (site) => new Promise((resolve) => {
        const t = sign({u: 7, s: site, e: Math.floor(Date.now() / 1000) + 60, n: randomUUID()}, 'resolver-secret-of-the-sites');
        const ws = new WebSocket(`${url}?token=${t}`);
        const got = [];
        let out = '';
        ws.onopen = () => ws.send(JSON.stringify({type: 'start', lang: 'python', code: 'print(6 * 7)'}));
        ws.onmessage = (event) => {
            const message = JSON.parse(event.data);
            got.push(message.reason ? `${message.type}:${message.reason}` : message.type);
            out += message.type === 'out' ? message.data : '';
            if (message.type === 'exit') {
                ws.close();
            }
        };
        ws.onclose = () => resolve({got, out});
        // A refused upgrade: the client of Node reports the error, its close event comes much later.
        ws.onerror = () => resolve({got, out});
    });
    try {
        const ok = await open('school');
        assert.equal(ok.out, '42\n');
        const refused = await open('blocked');
        assert.deepEqual(refused.got, ['error:suspended']);
        // An unknown site is refused at the upgrade, and the server keeps running.
        const unknown = await open('nobody');
        assert.deepEqual(unknown.got, []);
        assert.equal((await open('school')).out, '42\n');
        assert.deepEqual(runs, [{type: 'session', site: 'school'}, {type: 'session', site: 'school'}]);
    } finally {
        hooked.close();
    }
});

test('interactive session: input files are readable and output files are returned', async() => {
    const code = '#include <stdio.h>\nint main(void) {\n' +
        '    FILE *f = fopen("data.txt", "r");\n' +
        '    int n = 0;\n' +
        '    if (f) { fscanf(f, "%d", &n); fclose(f); }\n' +
        '    printf("%d\\n", n);\n' +
        '    FILE *o = fopen("res.txt", "w");\n' +
        '    if (o) { fprintf(o, "ok %d\\n", n * 2); fclose(o); }\n' +
        '    return 0;\n}\n';
    const r = await session('c', code, {files: [{name: 'data.txt', text: '21\n'}]});
    assert.equal(r.exit.status, 'ok');
    assert.equal(r.out, '21\n');
    assert.deepEqual(r.files, [{name: 'res.txt', text: 'ok 42\n', size: 6}]);
});

test('interactive session: binary files, in and out', async() => {
    const code = '#include <stdio.h>\nint main(void) {\n    int a[2];\n' +
        '    FILE *f = fopen("data.bin", "rb");\n    fread(a, 4, 2, f);\n    fclose(f);\n    a[0] += a[1];\n' +
        '    f = fopen("res.bin", "wb");\n    fwrite(a, 4, 1, f);\n    fclose(f);\n    return 0;\n}\n';
    const files = [{name: 'data.bin', encoding: 'hex', data: '01000000 ff000000'}];
    const r = await session('c', code, {files, binary: true});
    assert.equal(r.exit.status, 'ok');
    assert.deepEqual(r.files, [{name: 'res.bin', text: '', size: 4, type: 'application/octet-stream', data: 'AAEAAA=='}]);
    // A client that does not ask gets the text, as before.
    const old = await session('c', code, {files});
    assert.deepEqual(Object.keys(old.files[0]), ['name', 'text', 'size']);
});

test('command line arguments of a session: C and Java', async() => {
    const c = await session('c', '#include <stdio.h>\nint main(int argc, char **argv) { for (int i = 1; i < argc; i++) printf("[%s]", argv[i]); return 0; }',
        {args: ['a b', "c'd"]});
    assert.equal(c.out, "[a b][c'd]");
    const java = await session('java', 'public class Main { public static void main(String[] args) { System.out.print(String.join("+", args)); } }',
        {args: ['x', 'y']});
    assert.equal(java.out, 'x+y');
    const bad = await session('c', 'int main(void) { return 0; }', {args: 'text'});
    assert.equal(bad.exit.type, 'error');
});
