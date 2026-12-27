// This file is part of CodeLab runner, the interactive server of the CodeLab plugins for Moodle.
//
// CodeLab runner is free software: you can redistribute it and/or modify it under the terms of the GNU General Public
// License as published by the Free Software Foundation, either version 3 of the License, or (at your option) any later
// version. It is distributed WITHOUT ANY WARRANTY; see <http://www.gnu.org/licenses/>.

/**
 * Tests of projects with folders (runner 0.46.0): the rule of a path, running, grading, Step and typing help. The
 * languages need Linux with bwrap and their compilers; a missing one is skipped.
 *
 * @copyright  2026 Boban Blagojević
 * @license    http://www.gnu.org/copyleft/gpl.html GNU GPL v3 or later
 */
import {after, before, test} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {WebSocket as WsClient} from 'ws';
import {startServer} from '../server.js';
import {runBatch} from '../lib/batch.js';
import {cleanRequest} from '../lib/analysis.js';
import {normalizeFiles, validFilePath} from '../lib/files.js';
import {debuggerAvailable, javaMain, javaPackage, languageAvailable} from '../lib/sandbox.js';
import {sign} from '../lib/token.js';

const WebSocket = globalThis.WebSocket ?? WsClient;
const SECRET = 'test-secret-of-sixteen-or-more';
const lacks = (lang) => (languageAvailable(lang) ? false : `no ${lang} on this machine`);
const noStep = (lang) => (debuggerAvailable(lang) ? false : `no Step for ${lang} on this machine`);
let server;
let base;

before(async() => {
    server = await startServer({port: 0, host: '127.0.0.1', secret: SECRET});
    base = `ws://127.0.0.1:${server.address().port}/session`;
});
after(() => server?.close());

const f = (name, text) => ({name, text});

/** For each language a program, its files in folders, a breakpoint in one of them, and the output. */
const PROJECTS = {
    java: {
        code: 'import models.Shape;\nimport shapes.models.Circle;\n\npublic class Main {\n' +
            '    public static void main(String[] args) {\n        System.out.println(new Shape().area() + new Circle().area());\n    }\n}\n',
        // Two files of the same name in two packages: Step must not mix them.
        files: [f('models/Shape.java', '/* The base. */\npackage models;\n\npublic class Shape {\n    public int area() {\n' +
            '        int a = 2;\n        return a;\n    }\n}\n'),
        f('shapes/models/Circle.java', 'package shapes.models;\n\npublic class Circle {\n    public int area() {\n' +
            '        return new Shape().size();\n    }\n}\n'),
        f('shapes/models/Shape.java', 'package shapes.models;\n\nclass Shape {\n    int size() {\n        int b = 40;\n' +
            '        return b;\n    }\n}\n')],
        stop: ['shapes/models/Shape.java', 6], out: '42\n',
    },
    csharp: {
        code: 'using System;\nusing Models;\n\nclass Program {\n    static void Main() {\n        Console.WriteLine(new Shape().Area());\n    }\n}\n',
        files: [f('Models/Shape.cs', 'namespace Models {\n    public class Shape {\n        public int Area() {\n            int a = 42;\n' +
            '            return a + new Services.Shape().Zero();\n        }\n    }\n}\n'),
        f('Services/Shape.cs', 'namespace Services {\n    public class Shape {\n        public int Zero() {\n            int z = 0;\n' +
            '            return z;\n        }\n    }\n}\n')],
        stop: ['Services/Shape.cs', 5], out: '42\n',
    },
    c: {
        code: '#include <stdio.h>\n#include "models/shape.h"\nint main(void)\n{\n    printf("%d\\n", area());\n    return 0;\n}\n',
        files: [f('models/shape.h', 'int area(void);\n'),
            f('models/shape.c', '#include "shape.h"\n#include "utils/shape.h"\nint area(void)\n{\n    int a = 40;\n    return a + two();\n}\n'),
            f('utils/shape.h', 'int two(void);\n'), f('utils/shape.c', 'int two(void)\n{\n    int t = 2;\n    return t;\n}\n')],
        stop: ['utils/shape.c', 4], out: '42\n',
    },
    cpp: {
        code: '#include <iostream>\n#include "models/shape.hpp"\nint main()\n{\n    std::cout << area() << std::endl;\n}\n',
        files: [f('models/shape.hpp', 'int area();\n'), f('models/shape.cpp', 'int area()\n{\n    int a = 42;\n    return a;\n}\n')],
        stop: ['models/shape.cpp', 4], out: '42\n',
    },
    javascript: {
        code: "const {area} = require('./models/shape');\nconsole.log(area());\n",
        files: [f('models/shape.js', "const two = require('../utils/two');\nexports.area = () => {\n    const a = 40;\n    return a + two();\n};\n"),
            f('utils/two.js', 'module.exports = () => {\n    const t = 2;\n    return t;\n};\n')],
        stop: ['utils/two.js', 3], out: '42\n',
    },
    python: {
        code: 'from models.shape import area\nprint(area())\nprint(open("data/in.txt").read())\n',
        files: [f('models/shape.py', 'from utils.two import two\n\ndef area():\n    return 40 + two()\n'),
            f('utils/two.py', 'def two():\n    return 2\n'), f('data/in.txt', 'read')],
        out: '42\nread\n',
    },
};

test('the path of a file: up to three folders of letters, digits and _', () => {
    for (const good of ['a.txt', 'models/Shape.java', 'a/b/c/D.cs', `${'f'.repeat(40)}/a.c`]) {
        assert.equal(validFilePath(good), true, good);
    }
    for (const bad of ['', '/a.c', 'a//b.c', 'a/', '../a.c', 'a/../b.c', './a.c', 'a/.b', 'a.b/c.c', 'a\\b.c', 'a b/c.c', 'a/b/c/d/E.cs',
        'prog/a.c', `${'f'.repeat(41)}/a.c`, `${'f'.repeat(40)}/${'g'.repeat(40)}/${'h'.repeat(20)}.c`, 'a/b.c\n', 'č/a.c', 5]) {
        assert.equal(validFilePath(bad), false, String(bad));
    }
    assert.equal(normalizeFiles([f('a/x.txt', '1'), f('b/x.txt', '2')]).files.length, 2);
    assert.equal(normalizeFiles([f('a/x.txt', '1'), f('a/x.txt', '2')]).ok, false);
    assert.match(normalizeFiles([f('a/b/x.txt', '1'), f('a/b', '2')]).error, /a\/b is the name of a file and of a folder/);
});

test('the package of a Java program', () => {
    assert.equal(javaPackage('package app;\nclass A {}'), 'app');
    assert.equal(javaPackage('// one\n/* package no; ** */\n  package a.b ;'), 'a.b');
    assert.equal(javaPackage('import x.Y;\n// package no;\nclass A {}'), '');
    assert.equal(javaMain('Main.java', 'package app;'), 'app.Main');
    assert.equal(javaMain('Main.java', ''), 'Main');
    // Many comments without a package take no time.
    const start = Date.now();
    assert.equal(javaPackage('/**//* * */ // x\n'.repeat(3000) + 'class A {}'), '');
    assert.ok(Date.now() - start < 500);
});

test('typing help takes files in folders, but no other path', () => {
    const names = ['models/B.java', '../C.java', '/D.java', 'a//E.java', 'a/b/c/d/F.java', 'a/../G.java'];
    const request = cleanRequest({op: 'hover', code: '', files: names.map((name) => ({name, code: ''}))});
    assert.deepEqual(request.files.map((x) => x.name), ['models/B.java']);
});

for (const [lang, project] of Object.entries(PROJECTS)) {
    test(`${lang}: a project with folders runs, also from the cache`, {skip: lacks(lang)}, async() => {
        const comment = lang === 'python' ? '#' : '//';
        const code = `${project.code}${comment} ${randomUUID()}\n`;
        for (const time of ['first', 'second']) {
            const r = await runBatch({lang, code, stdin: '', files: project.files});
            assert.equal(r.stdout, project.out, `${time}: ${JSON.stringify(r)}`);
        }
    });

    if (project.stop) {
        test(`${lang}: Step stops in a file in a folder`, {skip: noStep(lang)}, async() => {
            const [file, line] = project.stop;
            const code = `${project.code}// ${randomUUID()}\n`;
            for (const time of ['first', 'second']) {
                const r = await session({lang, code, files: project.files, debug: true, step: false, breakpoints: [{line, file}]});
                assert.deepEqual(r.pauses.map((p) => [p.file, p.line]), [[file, line]], `${time}: ${JSON.stringify(r)}`);
                assert.equal(r.pauses[0].stack[0].file, file);
                assert.equal(r.pauses[0].stack.at(-1).file, undefined);
                assert.equal(r.out, project.out);
            }
        });
    }
}

test('Java: the program in a package, and a class in another folder than its package', {skip: noStep('java')}, async() => {
    const code = `package app;\n\nimport models.Shape;\n\npublic class Main {\n    public static void main(String[] args) {\n` +
        `        System.out.println(Shape.area()); // ${randomUUID()}\n    }\n}\n`;
    const files = [f('src/Shape.java', 'package models;\n\npublic class Shape {\n    public static int area() {\n        return 42;\n    }\n}\n')];
    assert.equal((await runBatch({lang: 'java', code, stdin: '', files})).stdout, '42\n');
    const r = await session({lang: 'java', code, files, debug: true, step: true, breakpoints: [{line: 5, file: 'src/Shape.java'}]});
    assert.deepEqual(r.pauses.map((p) => [p.file, p.line]), [[undefined, 7], ['src/Shape.java', 5]]);
    assert.equal(r.out, '42\n');
});

/**
 * Run a program in a session; at every pause it goes on.
 *
 * @param {Object} start fields of the start message
 * @returns {Promise<{pauses: Object[], out: string, end: Object}>}
 */
const session = (start) => new Promise((resolve, reject) => {
    const token = sign({u: 9, s: 'test', e: Math.floor(Date.now() / 1000) + 60, n: randomUUID()}, SECRET);
    const ws = new WebSocket(`${base}?token=${token}`);
    const result = {pauses: [], out: '', end: null};
    ws.onopen = () => ws.send(JSON.stringify({type: 'start', stdin: '', ...start}));
    ws.onmessage = (event) => {
        const message = JSON.parse(event.data);
        if (message.type === 'paused') {
            result.pauses.push(message);
            ws.send(JSON.stringify({type: 'continue'}));
        } else if (message.type === 'out') {
            result.out += message.data;
        } else if (['exit', 'compile', 'error'].includes(message.type)) {
            result.end = message;
        }
    };
    ws.onclose = () => resolve(result);
    ws.onerror = reject;
});
