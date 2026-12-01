// This file is part of CodeLab runner, the interactive server of the CodeLab plugins for Moodle.
//
// CodeLab runner is free software: you can redistribute it and/or modify it under the terms of the GNU General Public
// License as published by the Free Software Foundation, either version 3 of the License, or (at your option) any later
// version. It is distributed WITHOUT ANY WARRANTY; see <http://www.gnu.org/licenses/>.

/**
 * Tests of the grading of HTML/CSS/JS (lang web, runner 0.30.0): real jsdom pages in the sandbox, as qtype_codelab sends
 * them. Skipped when jsdom (deploy/jsdom.sh) or the sandbox is not there.
 *
 * @copyright  2026 Boban Blagojević
 * @license    http://www.gnu.org/copyleft/gpl.html GNU GPL v3 or later
 */
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {runBatch} from '../lib/batch.js';
import {LANGUAGES, languageAvailable} from '../lib/sandbox.js';

const ready = languageAvailable('web') && languageAvailable('c');
const skip = ready ? false : 'jsdom or the sandbox is not installed';

/**
 * The program of one test, as qtype_codelab makes it.
 *
 * @param {string} html
 * @param {string} assertion
 * @returns {string}
 */
const program = (html, assertion) => "require('codelab-web.cjs').test(" + JSON.stringify(html) +
    ', async ({$, $$, text, style, click, type, submit, wait, expect, window, document}) => {\n' + assertion + '\n});\n';

/**
 * Run a test and give its output.
 *
 * @param {string} html
 * @param {string} assertion
 * @param {Array<{name: string, text: string}>} [files]
 * @returns {Promise<Object>}
 */
const grade = async(html, assertion, files = []) => runBatch({lang: 'web', code: program(html, assertion), files,
    compat: 'runner'});

const PAGE = `<!DOCTYPE html>
<html><head><title>Counter</title><link rel="stylesheet" href="style.css"></head>
<body>
<h1 class="title">Zdravo</h1>
<ul><li>a</li><li>b</li><li>c</li></ul>
<button id="add">Add</button> <span id="count">0</span>
<form id="f"><input id="name"><p id="greet"></p></form>
<script src="app.js"></script>
</body></html>`;

const APP = `let n = 0;
document.querySelector('#add').addEventListener('click', () => {
    n++;
    document.querySelector('#count').textContent = String(n);
});
document.querySelector('#name').addEventListener('input', (e) => {
    document.querySelector('#greet').textContent = 'Zdravo, ' + e.target.value;
});
document.querySelector('#f').addEventListener('submit', (e) => {
    e.preventDefault();
    document.body.dataset.sent = 'yes';
});
`;

const FILES = [{name: 'style.css', text: '.box { display: flex; color: rgb(255, 0, 0); }\nh1 { color: green; }\n'},
    {name: 'app.js', text: APP}];

test('the web language: a harness of node with jsdom, only for grading', () => {
    assert.equal(LANGUAGES.web.file(), 'harness.js');
    assert.match(LANGUAGES.web.env.NODE_PATH, /vendor\/jsdom\/node_modules:.*\/web$/);
});

test('DOM, text, lists and the cascade of style.css', {skip}, async() => {
    const r = await grade(PAGE, "expect($('h1').textContent).toBe('Zdravo');\nexpect($$('li')).toHaveLength(3);\n" +
        "expect(style('h1').color).toBe('rgb(0, 128, 0)');\nexpect($('h1')).toHaveClass('title');", FILES);
    assert.equal(r.status, 'ok', r.stderr);
    assert.equal(r.stdout, 'PASS\n');
});

test('events: click, type and submit run the handlers of app.js', {skip}, async() => {
    const r = await grade(PAGE, "click('#add'); click('#add');\nexpect(text('#count')).toBe('2');\n" +
        "type('#name', 'Ana');\nexpect(text('#greet')).toContain('Ana');\nsubmit('#name');\n" +
        "expect(document.body.dataset.sent).toBe('yes');", FILES);
    assert.equal(r.stdout, 'PASS\n', r.stderr);
});

test('a failed assertion says what was expected', {skip}, async() => {
    const r = await grade(PAGE, "click('#add');\nexpect(text('#count')).toBe('5');", FILES);
    assert.equal(r.status, 'runtime', 'a failure is a failed run, as a unit test');
    assert.equal(r.stdout, '');
    assert.equal(r.stderr, 'FAIL: expected "1" to be "5"\n');
    const missing = await grade(PAGE, "click('#remove');", FILES);
    assert.equal(missing.stderr, 'FAIL: there is no element #remove\n');
    const not = await grade(PAGE, "expect($('h1')).not.toHaveClass('title');", FILES);
    assert.match(not.stderr, /^FAIL: expected "?<h1>"? not to have the class "title"/);
});

test('an error of app.js fails with its file and line, an inline script with the line of the page', {skip}, async() => {
    const bad = [{name: 'app.js', text: 'const a = 1;\n\nundefinedFunction();\n'}];
    const r = await grade(PAGE, "expect(1).toBe(1);", bad);
    assert.equal(r.stderr, 'FAIL: app.js, line 3: ReferenceError: undefinedFunction is not defined\n');
    const inline = '<html><body>\n<p id="x"></p>\n<script>\nlet y = 2;\nnope.call();\n</script></body></html>';
    const r2 = await grade(inline, "expect(1).toBe(1);");
    assert.equal(r2.stderr, 'FAIL: index.html, line 5: ReferenceError: nope is not defined\n');
    // An error in a click handler.
    const handler = [{name: 'app.js', text: "document.body.addEventListener('click', () => {\n    missing.x = 1;\n});\n"}];
    const r3 = await grade('<html><body><button id="b">b</button></body></html>', "click('#b');", handler);
    assert.equal(r3.stderr, 'FAIL: app.js, line 2: ReferenceError: missing is not defined\n');
});

test('files not named by the page are added, wait() for timers, a test that never ends', {skip}, async() => {
    const page = '<html><body><div class="box" id="b">x</div></body></html>';
    const files = [{name: 'style.css', text: '.box { display: flex; }'},
        {name: 'app.js', text: "setTimeout(() => { document.getElementById('b').textContent = 'later'; }, 50);"}];
    const r = await grade(page, "expect(style('#b').display).toBe('flex');\nawait wait(100);\nexpect(text('#b')).toBe('later');",
        files);
    assert.equal(r.stdout, 'PASS\n', r.stderr);
    const forever = await grade(page, 'await new Promise(() => {});', files);
    assert.equal(forever.stderr, 'FAIL: the test took more than 5 s\n');
});

test('no network: a page cannot fetch', {skip}, async() => {
    const page = '<html><body><p id="r">wait</p><script>\nfetch("https://example.com").then(() => {\n' +
        "document.getElementById('r').textContent = 'net'; }, () => { document.getElementById('r').textContent = 'none'; });" +
        '\n</script></body></html>';
    const r = await grade(page, "await wait(300);\nexpect(text('#r')).not.toBe('net');");
    assert.equal(r.stdout, 'PASS\n', r.stderr);
});
