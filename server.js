// This file is part of CodeLab runner, the interactive server of the CodeLab plugins for Moodle.
//
// CodeLab runner is free software: you can redistribute it and/or modify it under the terms of the GNU General Public
// License as published by the Free Software Foundation, either version 3 of the License, or (at your option) any later
// version. It is distributed WITHOUT ANY WARRANTY; see <http://www.gnu.org/licenses/>.

/**
 * CodeLab runner: keeps a student's program running while the student types its input in the browser (WebSocket
 * /session), and runs programs to their end for grading (POST /run), so that a site needs no Jobe server.
 *
 *   CODELAB_SECRET=<the secret of the tiny_codelab settings> node server.js
 *
 * Environment: CODELAB_PORT (8090), CODELAB_HOST (127.0.0.1, put a TLS proxy in front), CODELAB_SECRET,
 * CODELAB_SECRETS (site:secret pairs, see lib/token.js), CODELAB_ORIGINS (allowed Origin headers, comma separated; empty
 * allows any), CODELAB_MAX_SESSIONS (30), CODELAB_USER_SESSIONS (2), CODELAB_SITE_SESSIONS (0: no limit), CODELAB_BATCH_MAX (10 runs for grading at a time,
 * beside the sessions), CODELAB_CPU_SECONDS (10), CODELAB_WALL_SECONDS (300), CODELAB_MAX_OUTPUT (100000),
 * CODELAB_NPROC (0: off), CODELAB_TMP, CODELAB_REQUIRE_NONCE, CODELAB_DEPLOY_SECRET (GitHub webhook, POST /deploy),
 * CODELAB_BATCH_WAIT (30 s a run for grading waits for a place), CODELAB_BATCH_SITE_MAX (places of one site),
 * CODELAB_MEASURE_MAX (2 measurings of the run time at a time), CODELAB_METRICS_TOKEN (switches GET /metrics on).
 *
 * GET /health answers {ok, languages}, and with a signed request (as POST /run, empty body) also the version and the
 * numbers of sessions and runs; GET /metrics is for Prometheus (lib/metrics.js); WebSocket /session?token=... opens a
 * session (see lib/session.js).
 *
 * @copyright  2026 Boban Blagojević
 * @license    http://www.gnu.org/copyleft/gpl.html GNU GPL v3 or later
 */
import {readFileSync} from 'node:fs';
import {createServer} from 'node:http';
import {pathToFileURL} from 'node:url';
import {WebSocketServer} from 'ws';
import {LANGUAGES, debuggerAvailable, languageAvailable, languageVersions, npmPackages} from './lib/sandbox.js';
import {mysqlConfigured} from './lib/mysql.js';
import {csharpDatabaseAvailable} from './lib/csharpdb.js';
import {Session} from './lib/session.js';
import {NonceList, Secrets, TokenChecker} from './lib/token.js';
import {BatchQueue} from './lib/queue.js';
import {COMPAT, runBatch, signedRequest} from './lib/batch.js';
import {runMeasure} from './lib/measure.js';
import {handleDeploy} from './lib/deploy.js';
import {clientError, logError} from './lib/errors.js';
import {Analyzer, cleanRequest, javaAnalyzer} from './lib/analysis.js';
import {ClangdService} from './lib/clangd.js';
import {ensureNetcoredbg} from './lib/dotnet.js';
import {buildJavaDebugger} from './lib/javadebug.js';
import {Metrics, currentValues, metricsAccess} from './lib/metrics.js';
import {runWebLabProbes, weblabAvailable} from './lib/weblab.js';
import {gradeNetLab, NETLAB_BODY_MAX, NETLAB_VERSION} from './lib/netlab.js';
import {MAX_FILES, MAX_FOLDERS} from './lib/files.js';

/** Version of the runner (package.json). */
/** Largest body of a run for grading (program and input), CODELAB_RUN_BODY_MB. */
const RUN_BODY_MAX = Number(process.env.CODELAB_RUN_BODY_MB || 8) * 1024 * 1024;

const VERSION = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8')).version;

/**
 * Whether a module is the one Node was started with (node server.js), so that importing it (tests, a service built on
 * startServer) does not start a server. The script path becomes a file URL as Node makes it, so paths with spaces or
 * other special characters match too.
 *
 * @param {string} moduleUrl import.meta.url of the module
 * @param {string|undefined} scriptPath process.argv[1], missing or empty when Node runs no script (REPL, -e)
 * @returns {boolean}
 */
export const isMain = (moduleUrl, scriptPath) => Boolean(scriptPath) && moduleUrl === pathToFileURL(scriptPath).href;

/**
 * Start the server.
 *
 * @param {Object} [options]
 * @param {number} [options.port]
 * @param {string} [options.host]
 * @param {string} [options.secret] the secret of every site (default CODELAB_SECRET)
 * @param {string} [options.secrets] site:secret pairs (default CODELAB_SECRETS)
 * @param {function(): void} [options.exit] how a webhook update ends the process (default: exit, systemd restarts)
 * @param {{of: function(string): string}} [options.secretsResolver] custom site-to-secret resolver
 * @param {function(string, string): boolean} [options.allowOrigin] per-site Origin check
 * @param {function({type: string, site: string, activeSiteSessions: number}): {ok: boolean, code?: number, reason?: string}} [options.authorize] pre-run check
 * @param {function({type: string, site: string}): void} [options.onRun] called when a session or batch run starts
 * @param {function(import('node:http').IncomingMessage, import('node:http').ServerResponse, {secrets: Object}): boolean} [options.onRequest] extra HTTP routes
 * @param {Analyzer} [options.analyzer] the C# language service (default: the Roslyn analyzer of this server, if published)
 * @param {Analyzer} [options.javaAnalyzer] the Java language service (default: built from java-analyzer/ when javac is there)
 * @param {ClangdService} [options.clangd] the C and C++ language service (default: clangd of this server, when installed)
 * @returns {Promise<import('node:http').Server>}
 */
export const startServer = ({port, host, secret, secrets, exit = () => process.exit(75),
    secretsResolver, allowOrigin, authorize, onRun, onRequest, analyzer, javaAnalyzer: java, clangd} = {}) => {
    const theSecrets = secretsResolver ?? new Secrets(secret ?? process.env.CODELAB_SECRET, secrets ?? process.env.CODELAB_SECRETS);
    const checker = new TokenChecker(theSecrets);
    const runNonces = new NonceList();
    const origins = (process.env.CODELAB_ORIGINS || '').split(',').map((o) => o.trim()).filter(Boolean);
    const originAllowed = allowOrigin ?? ((_site, origin) => !origins.length || origins.includes(origin));
    const maxSessions = Number(process.env.CODELAB_MAX_SESSIONS || 30);
    const userSessions = Number(process.env.CODELAB_USER_SESSIONS || 2);
    // Sessions one site may hold at once (0: no limit), so that one customer cannot fill all the places.
    const siteSessions = Number(process.env.CODELAB_SITE_SESSIONS || 0);
    const batchMax = Number(process.env.CODELAB_BATCH_MAX || 10);
    const queue = new BatchQueue({max: batchMax, siteMax: Number(process.env.CODELAB_BATCH_SITE_MAX || batchMax),
        waitMs: Number(process.env.CODELAB_BATCH_WAIT ?? 30) * 1000});
    // Measuring the run time (lib/measure.js) takes many seconds: it has places of its own, so grading does not wait for
    // it, and only a few, so the times are not spoiled by other measurings.
    const measureQueue = new BatchQueue({max: Number(process.env.CODELAB_MEASURE_MAX || 2)});
    /** @type {Map<string, number>} open sessions by site and user */
    const open = new Map();
    /** @type {Map<string, number>} open sessions by site */
    const siteOpen = new Map();
    let total = 0;
    // The language services of C#, Java (lib/analysis.js), C and C++ (lib/clangd.js, one clangd for both): their connections are not sessions, run nothing and use
    // no quota.
    /** @type {Object<string, Analyzer>} the language services by language */
    const cfamily = clangd ?? new ClangdService();
    const analyzers = {csharp: analyzer ?? new Analyzer(), java: java ?? javaAnalyzer(), c: cfamily, cpp: cfamily};
    const anyAnalyzer = () => Object.values(analyzers).some((a) => a.available());
    const maxAnalysis = Number(process.env.CODELAB_MAX_ANALYSIS || 200);
    const userAnalysis = Number(process.env.CODELAB_USER_ANALYSIS || 4);
    /** @type {Map<string, number>} open analysis connections by site and user */
    const analysisOpen = new Map();
    let analysisTotal = 0;
    const metrics = new Metrics();
    const metricsToken = process.env.CODELAB_METRICS_TOKEN || '';
    const seconds = (since) => (performance.now() - since) / 1000;

    /**
     * A connection of a language service: a token with p = analysis and l = csharp, java, c or cpp, at most userAnalysis per
     * user, requests of at most 20 a second, closed after 30 minutes without one.
     */
    const openAnalysis = (req, socket, head, payload, refuse) => {
        const theAnalyzer = Object.prototype.hasOwnProperty.call(analyzers, payload.l) ? analyzers[payload.l] : null;
        if (payload.p !== 'analysis' || !theAnalyzer?.available()) {
            return refuse(401, 'Unauthorized');
        }
        const site = String(payload.s || '');
        const auth = authorize ? authorize({type: 'analysis', site, activeSiteSessions: siteOpen.get(site) || 0}) : {ok: true};
        if (!auth.ok) {
            metrics.count('refused_total', {type: 'analysis', reason: 'quota'});
            return refuse(auth.code === 429 ? 429 : 403, auth.code === 429 ? 'Too Many Requests' : 'Forbidden');
        }
        const who = `${site}/${payload.u}`;
        if (analysisTotal >= maxAnalysis || (analysisOpen.get(who) || 0) >= userAnalysis) {
            metrics.count('refused_total', {type: 'analysis', reason: 'busy'});
            return refuse(429, 'Too Many Requests');
        }
        analysisTotal++;
        analysisOpen.set(who, (analysisOpen.get(who) || 0) + 1);
        return wss.handleUpgrade(req, socket, head, (ws) => {
            let window = Date.now();
            let count = 0;
            let idle = null;
            const keepAlive = () => {
                clearTimeout(idle);
                idle = setTimeout(() => ws.close(4001, 'idle'), 30 * 60000);
                idle.unref?.();
            };
            keepAlive();
            ws.on('message', async(data) => {
                let message;
                try {
                    message = JSON.parse(data.toString('utf8'));
                } catch {
                    message = null;
                }
                const id = Number.isInteger(message?.id) ? message.id : 0;
                const send = (answer) => ws.readyState === ws.OPEN && ws.send(JSON.stringify({id, ...answer}));
                const now = Date.now();
                if (now - window > 1000) {
                    window = now;
                    count = 0;
                }
                if (++count > 20) {
                    return send({busy: true});
                }
                keepAlive();
                const request = cleanRequest(message);
                if (!request) {
                    return send({error: 'request'});
                }
                const answer = await theAnalyzer.ask(request, payload.l);
                metrics.count('analysis_requests_total', {language: payload.l, operation: request.op,
                    result: !answer || answer.error ? 'error' : (answer.busy ? 'busy' : 'ok')});
                return send(answer ?? {error: 'analyzer'});
            });
            ws.on('close', () => {
                clearTimeout(idle);
                analysisTotal--;
                analysisOpen.set(who, analysisOpen.get(who) - 1);
                if (!analysisOpen.get(who)) {
                    analysisOpen.delete(who);
                }
            });
        });
    };

    const server = createServer(async(req, res) => {
        if (req.method === 'GET' && req.url === '/health') {
            const languages = Object.keys(LANGUAGES).filter((lang) =>
                languageAvailable(lang) && (lang !== 'mysql' || mysqlConfigured()));
            // The load of the server and the versions only for Moodle (signed like a run), not for anyone who asks.
            const signed = signedRequest(theSecrets, req.headers, '');
            const all = signed ? await languageVersions() : {};
            const compilers = Object.fromEntries(
                [['gcc', all.c || ''], ['clang', all.clang || '']].filter(([, v]) => v)
            );
            res.writeHead(200, {'Content-Type': 'application/json'});
            const analysis = Object.keys(analyzers).filter((lang) => analyzers[lang].available() && languages.includes(lang));
            // Languages with Step (C# only when the server has .NET and netcoredbg).
            const debug = languages.filter(debuggerAvailable);
            // SQL transaction sessions (two panes on one database, lib/sqltxn.js), runner 0.29.0.
            const sqltxn = languages.includes('mysql');
            // Practice accounts and steps of SQL (lib/sqlsteps.js).
            const sqlaccounts = sqltxn;
            // C# programs with a database (sqlSetup, lib/csharpdb.js), runner 0.49.0.
            const csharpdb = languages.includes('csharp') && csharpDatabaseAvailable();
            // NPM packages of JavaScript and TypeScript with their versions (vendor/npm), runner 0.33.0.
            const packages = languages.includes('javascript') ? npmPackages() : {};
            const weblab = weblabAvailable();
            const features = {ok: true, languages, analysis, debug, sqltxn, sqlaccounts, csharpdb, packages, weblab, measure: true,
                maxfiles: MAX_FILES, folders: MAX_FOLDERS, netlab: NETLAB_VERSION};
            res.end(JSON.stringify(signed ? {...features, version: VERSION, sessions: total,
                runs: queue.running, queued: queue.queued,
                versions: Object.fromEntries(languages.map((lang) => [lang, all[lang] || ''])), compilers, compat: COMPAT,
                analysisConnections: analysisTotal}
                : features));
            return;
        }
        if (req.method === 'GET' && req.url === '/metrics' && metricsToken) {
            const code = metricsAccess(req.headers.authorization, metricsToken);
            if (code !== 200) {
                res.writeHead(code, code === 401 ? {'WWW-Authenticate': 'Bearer'} : {});
                return res.end();
            }
            const now = await currentValues({version: VERSION, sessions: total, maxSessions,
                queues: {grading: queue, measure: measureQueue}, analysisConnections: analysisTotal,
                services: [...new Set(Object.values(analyzers))]});
            res.writeHead(200, {'Content-Type': 'text/plain; version=0.0.4; charset=utf-8', 'Cache-Control': 'no-store'});
            return res.end(metrics.text(now));
        }
        if (req.method === 'POST' && req.url === '/deploy') {
            // GitHub webhook: pull the new version and restart (lib/deploy.js).
            let body = '';
            req.on('data', (chunk) => {
                body += chunk;
                if (body.length > 1000000) {
                    req.destroy();
                }
            });
            req.on('end', async() => {
                const {code, text} = await handleDeploy({headers: req.headers, body}, {sessions: () => total, exit});
                res.writeHead(code, {'Content-Type': 'text/plain'});
                res.end(text);
            });
            return;
        }
        if (req.method === 'POST' && req.url === '/run') {
            // A run for grading, from Moodle's server (signed with the secret), not from a browser. Tests of contest
            // problems have inputs of megabytes, as on Jobe. The body is collected as bytes: a letter of several bytes
            // may be split between two chunks.
            const chunks = [];
            let size = 0;
            let tooLarge = false;
            req.on('data', (chunk) => {
                size += chunk.length;
                if (size > RUN_BODY_MAX) {
                    tooLarge = true;
                } else {
                    chunks.push(chunk);
                }
            });
            req.on('end', async() => {
                const reply = (code, data) => {
                    res.writeHead(code, {'Content-Type': 'application/json'});
                    res.end(JSON.stringify(data));
                };
                if (tooLarge) {
                    return reply(413, {status: 'error', stdout: '', cmpinfo: '',
                        stderr: `The program and its input are larger than ${RUN_BODY_MAX} bytes.`});
                }
                const body = Buffer.concat(chunks).toString('utf8');
                // A run for grading needs a nonce (so that a captured request cannot be replayed) unless CODELAB_REQUIRE_NONCE=0.
                if (!signedRequest(theSecrets, req.headers, body, runNonces, undefined, process.env.CODELAB_REQUIRE_NONCE !== '0')) {
                    return reply(401, {status: 'error', stderr: 'Unauthorized'});
                }
                const site = String(req.headers['x-codelab-site'] || '');
                if (authorize) {
                    const auth = authorize({type: 'batch', site, activeSiteSessions: siteOpen.get(site) || 0});
                    if (!auth.ok) {
                        metrics.count('refused_total', {type: 'grading', reason: 'quota'});
                        return reply(auth.code || 200, {status: auth.reason || 'quota', stdout: '', stderr: '', cmpinfo: ''});
                    }
                }
                let request;
                try {
                    request = JSON.parse(body);
                } catch {
                    return reply(400, {status: 'error', stderr: 'Bad request'});
                }
                // Runs for grading have their own places: a regrade does not take the students' sessions. When all
                // are taken, the run waits its site's turn (lib/queue.js), and only then is refused as busy.
                const gone = new AbortController();
                res.on('close', () => gone.abort());
                const type = request?.measure ? 'measure' : 'grading';
                const asked = performance.now();
                const release = await (request?.measure ? measureQueue : queue).acquire(site, gone.signal);
                metrics.time('queue_wait_seconds', {type}, seconds(asked));
                if (!release) {
                    if (!gone.signal.aborted) {
                        metrics.count('refused_total', {type, reason: 'busy'});
                    }
                    return gone.signal.aborted ? undefined : reply(200, {status: 'busy', stdout: '', stderr: '', cmpinfo: ''});
                }
                // The quota is checked again: while the run waited for a place, others of the same site may have used it up.
                if (authorize) {
                    const again = authorize({type: 'batch', site, activeSiteSessions: siteOpen.get(site) || 0});
                    if (!again.ok) {
                        release();
                        metrics.count('refused_total', {type, reason: 'quota'});
                        return reply(again.code || 200, {status: again.reason || 'quota', stdout: '', stderr: '', cmpinfo: ''});
                    }
                }
                onRun?.({type: 'batch', site});
                try {
                    const started = performance.now();
                    const result = await (request?.measure ? runMeasure(request) : runBatch(request));
                    metrics.ran(type, request?.lang, result, seconds(started));
                    return reply(200, result);
                } finally {
                    release();
                }
            });
            return;
        }
        if (req.method === 'POST' && req.url === '/weblab/probe') {
            const chunks = [];
            let size = 0;
            let tooLarge = false;
            req.on('data', (chunk) => {
                size += chunk.length;
                if (size > RUN_BODY_MAX) {
                    tooLarge = true;
                } else {
                    chunks.push(chunk);
                }
            });
            req.on('end', async() => {
                const reply = (code, data) => {
                    res.writeHead(code, {'Content-Type': 'application/json'});
                    res.end(JSON.stringify(data));
                };
                if (tooLarge) {
                    return reply(413, {ok: false, error: 'Request too large'});
                }
                const body = Buffer.concat(chunks).toString('utf8');
                if (!signedRequest(theSecrets, req.headers, body, runNonces, undefined, process.env.CODELAB_REQUIRE_NONCE !== '0')) {
                    return reply(401, {ok: false, error: 'Unauthorized'});
                }
                const site = String(req.headers['x-codelab-site'] || '');
                const refused = () => {
                    const auth = authorize?.({type: 'batch', site, activeSiteSessions: siteOpen.get(site) || 0}) ?? {ok: true};
                    if (!auth.ok) {
                        metrics.count('refused_total', {type: 'weblab', reason: 'quota'});
                        reply(auth.code || 403, {ok: false, error: auth.reason || 'quota'});
                    }
                    return !auth.ok;
                };
                if (refused()) {
                    return;
                }
                if (!weblabAvailable()) {
                    return reply(503, {ok: false, error: 'Headless browser not configured'});
                }
                let request;
                try {
                    request = JSON.parse(body);
                } catch {
                    return reply(400, {ok: false, error: 'Bad request'});
                }
                const gone = new AbortController();
                res.on('close', () => gone.abort());
                const release = await queue.acquire(site, gone.signal);
                if (!release) {
                    if (!gone.signal.aborted) {
                        metrics.count('refused_total', {type: 'weblab', reason: 'busy'});
                        reply(503, {ok: false, error: 'Runner busy'});
                    }
                    return;
                }
                try {
                    // Others of the same site may have used up the quota while this one waited.
                    if (refused()) {
                        return;
                    }
                    onRun?.({type: 'batch', site});
                    const started = performance.now();
                    const result = await runWebLabProbes(request);
                    metrics.ran('weblab', 'web', {status: result.ok ? 'ok' : 'error'}, seconds(started));
                    return reply(200, result);
                } finally {
                    release();
                }
            });
            return;
        }
        if (req.method === 'POST' && req.url === '/netlab/grade') {
            // Checks of a NetLab topology for qtype_netlab, signed by Moodle's server like a run for grading.
            const chunks = [];
            let size = 0;
            req.on('data', (chunk) => {
                size += chunk.length;
                if (size <= NETLAB_BODY_MAX) {
                    chunks.push(chunk);
                }
            });
            req.on('end', async() => {
                const reply = (code, data) => {
                    res.writeHead(code, {'Content-Type': 'application/json'});
                    res.end(JSON.stringify(data));
                };
                if (size > NETLAB_BODY_MAX) {
                    return reply(413, {ok: false, error: 'Request too large'});
                }
                const body = Buffer.concat(chunks).toString('utf8');
                if (!signedRequest(theSecrets, req.headers, body, runNonces, undefined, true)) {
                    return reply(401, {ok: false, error: 'Unauthorized'});
                }
                const site = String(req.headers['x-codelab-site'] || '');
                const refused = () => {
                    const auth = authorize?.({type: 'batch', site, activeSiteSessions: siteOpen.get(site) || 0}) ?? {ok: true};
                    if (!auth.ok) {
                        metrics.count('refused_total', {type: 'netlab', reason: 'quota'});
                        reply(auth.code || 403, {ok: false, error: auth.reason || 'quota'});
                    }
                    return !auth.ok;
                };
                if (refused()) {
                    return;
                }
                let request;
                try {
                    request = JSON.parse(body);
                } catch {
                    return reply(400, {ok: false, error: 'Bad request'});
                }
                const gone = new AbortController();
                res.on('close', () => gone.abort());
                const release = await queue.acquire(site, gone.signal);
                if (!release) {
                    if (!gone.signal.aborted) {
                        metrics.count('refused_total', {type: 'netlab', reason: 'busy'});
                        reply(503, {ok: false, error: 'Runner busy'});
                    }
                    return;
                }
                try {
                    // As for a run: others of the same site may have used up the quota while this one waited.
                    if (refused()) {
                        return;
                    }
                    onRun?.({type: 'batch', site});
                    const started = performance.now();
                    const result = await gradeNetLab(request);
                    metrics.ran('netlab', 'netlab', {status: result.ok ? 'ok' : 'error'}, seconds(started));
                    reply(200, result);
                } finally {
                    release();
                }
            });
            return;
        }
        if (onRequest?.(req, res, {secrets: theSecrets})) {
            return;
        }
        res.writeHead(404);
        res.end();
    });
    const wss = new WebSocketServer({noServer: true, maxPayload: 512 * 1024});

    server.on('upgrade', (req, socket, head) => {
        // A client that drops the connection while it is refused must not end the server with an unhandled error.
        socket.on('error', () => null);
        const refuse = (code, text) => {
            socket.end(`HTTP/1.1 ${code} ${text}\r\nConnection: close\r\n\r\n`);
        };
        const url = new URL(req.url, 'http://localhost');
        if (url.pathname !== '/session' && !(url.pathname === '/analysis' && anyAnalyzer())) {
            return refuse(404, 'Not Found');
        }
        const payload = checker.check(url.searchParams.get('token'));
        if (!payload) {
            return refuse(401, 'Unauthorized');
        }
        const site = String(payload.s || '');
        if (!originAllowed(site, req.headers.origin || '')) {
            return refuse(403, 'Forbidden');
        }
        if (url.pathname === '/analysis') {
            return openAnalysis(req, socket, head, payload, refuse);
        }
        if (payload.p === 'analysis') {
            // A token for the language service does not run programs.
            return refuse(401, 'Unauthorized');
        }
        const auth = authorize ? authorize({type: 'session', site, activeSiteSessions: siteOpen.get(site) || 0}) : {ok: true};
        if (!auth.ok) {
            metrics.count('refused_total', {type: 'session', reason: 'quota'});
        }
        if (!auth.ok && auth.code === 429) {
            return refuse(429, 'Too Many Requests');
        }
        const who = `${site}/${payload.u}`;
        if (total >= maxSessions || (open.get(who) || 0) >= userSessions ||
            (siteSessions > 0 && (siteOpen.get(site) || 0) >= siteSessions)) {
            metrics.count('refused_total', {type: 'session', reason: 'busy'});
            return refuse(429, 'Too Many Requests');
        }
        if (!auth.ok) {
            return wss.handleUpgrade(req, socket, head, (ws) => {
                ws.send(JSON.stringify({type: 'error', reason: auth.reason || 'quota', message: auth.reason || 'quota'}));
                ws.close(4000, auth.reason || 'quota');
            });
        }
        onRun?.({type: 'session', site});
        total++;
        open.set(who, (open.get(who) || 0) + 1);
        siteOpen.set(site, (siteOpen.get(site) || 0) + 1);
        return wss.handleUpgrade(req, socket, head, (ws) => {
            let ended = false;
            const end = () => {
                if (!ended) {
                    ended = true;
                    total--;
                    open.set(who, open.get(who) - 1);
                    if (!open.get(who)) {
                        open.delete(who);
                    }
                    siteOpen.set(site, siteOpen.get(site) - 1);
                    if (!siteOpen.get(site)) {
                        siteOpen.delete(site);
                    }
                }
            };
            const counted = metrics.session();
            const session = new Session(
                (message) => {
                    counted.sent(message);
                    return ws.readyState === ws.OPEN && ws.send(JSON.stringify(message));
                },
                () => ws.close(),
                {lang: typeof payload.l === 'string' ? payload.l : null}
            );
            // The messages of a session are handled in their order (new breakpoints before the Continue that follows);
            // Stop at once.
            let queue = Promise.resolve();
            ws.on('message', (data) => {
                let message;
                try {
                    message = JSON.parse(data.toString('utf8'));
                } catch {
                    message = null;
                }
                counted.start(message);
                const handle = () => session.handle(message).catch((e) => {
                    logError('session', e);
                    return session.fail(clientError(e));
                });
                if (message?.type === 'stop') {
                    handle();
                } else {
                    queue = queue.then(handle);
                }
            });
            ws.on('close', () => {
                end();
                counted.closed();
                session.stop('stopped');
                session.dispose();
            });
        });
    });

    return new Promise((resolve) => {
        server.listen(port ?? Number(process.env.CODELAB_PORT || 8090), host ?? (process.env.CODELAB_HOST || '127.0.0.1'),
            () => resolve(server));
    });
};

if (isMain(import.meta.url, process.argv[1])) {
    const server = await startServer();
    const {address, port} = server.address();
    process.stdout.write(`CodeLab runner on ${address}:${port}\n`);
    if (!(process.env.CODELAB_ORIGINS || '').trim() && !process.env.CODELAB_NO_ORIGIN_WARNING) {
        process.stdout.write('Warning: CODELAB_ORIGINS is empty, sessions are accepted from any Origin.\n');
    }
    const metricsToken = process.env.CODELAB_METRICS_TOKEN || '';
    if (metricsToken && metricsAccess('', metricsToken) === 404) {
        process.stdout.write('Warning: CODELAB_METRICS_TOKEN is shorter than 16 characters, GET /metrics stays off.\n');
    }
    // Step for C#: the debugger is fetched once when .NET is there and it is not (C# runs without Step meanwhile).
    ensureNetcoredbg((message) => process.stdout.write(`${message}\n`));
    // Step for Java: the debugger is built by javac now, so the first Step does not wait for it.
    buildJavaDebugger();
}
