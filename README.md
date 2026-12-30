# CodeLab runner

The interactive server of the CodeLab plugins for Moodle ([tiny_codelab](https://github.com/blagojevicboban/moodle-tiny_codelab),
filter_codelab, qtype_codelab). It keeps a student's **C, C++, Java or C#** program running while the student types its
input in the browser console, as in a terminal: prompts appear before the input, and a program can read until the end
of the input (Ctrl+D). C and C++ programs can also run **step by step** under gdb, C# programs under netcoredbg and
Java programs under the runner's own JDI debugger:
the browser marks the line that runs next and shows the variables of the function.

It also runs programs interactively and for grading (`POST /run`, below) across **26 server languages**: C, C++, Java,
C#, **Python, JavaScript, TypeScript, Pascal, PHP, Bash, Go, Rust, R, Ruby, Lua, Kotlin, Perl, Octave, Julia, Scheme,
Dart, Scala, Elixir, Swift, Haskell** and SQL (MariaDB). Each language is automatically advertised by `GET /health` only
when its compiler or runtime is installed in `/usr/bin` (and reachable inside the bubblewrap sandbox). A site can keep
grading on [Jobe](https://github.com/trampgeek/jobe), or leave the Jobe settings of tiny_codelab empty and use only this
server (tiny_codelab newer than 1.12). In examples Python still runs in the browser (Pyodide).

## How it works

1. The browser asks Moodle for a token (web service `tiny_codelab_session`). The token is signed with a secret shared by
   Moodle and the server, holds the user, the site, the language, a nonce and an expiry of 60 seconds, and opens one
   session only, for that language (tiny_codelab 1.12; tokens without a language from older versions run any).
2. The browser opens `wss://<server>/session?token=...` and sends the program.
3. The server compiles the program and runs it in a [bubblewrap](https://github.com/containers/bubblewrap) sandbox: no
   network, a read-only system, a private `/tmp`, CPU time, memory and file size limits (`prlimit`). The output streams
   to the browser, the typed lines go to the program's standard input.

The compilers and their options are the same as on the Jobe server of tiny_codelab (gcc/g++ with `-w`, `-lm` and the
Visual Studio safe functions, javac, mcs/mono), so the output is the same as in grading.

The [CodeLab manual](https://github.com/blagojevicboban/moodle-tiny_codelab/blob/main/docs/MANUAL.md) describes the runner from the Moodle side (settings, states, error
messages).

## Requirements

- Linux with unprivileged user namespaces (Ubuntu 24.04 tested, also WSL 2)
- Node.js 20 or newer
- `bubblewrap`, `build-essential`, `openjdk-21-jdk-headless`, `mono-mcs` (the versions of Jobe on Ubuntu 24.04:
  gcc 13.3, Java 21, Mono 6.8), and `gdb` for step by step
- For step by step in C#: the .NET SDK (`dotnet-sdk-8.0`, also used by the C# language service) and netcoredbg, which
  `bash deploy/netcoredbg.sh` downloads into `netcoredbg/` of the runner (a fixed version checked by its SHA-256; the
  deploy does it by itself). `GET /health` lists the languages with step by step in `debug`.

```sh
sudo apt-get install bubblewrap build-essential openjdk-21-jdk-headless mono-mcs gdb mariadb-server
# For grading without Jobe, the other languages (each is offered only when its program is in /usr/bin):
sudo apt-get install python3 nodejs fp-compiler php-cli
```

## SQL (MySQL / MariaDB)

With a MariaDB server on the same machine, `lang: "mysql"` runs SQL: each session gets a database and a user of its own
(`cl_...`, only that database, `MAX_STATEMENT_TIME` 5 s, two connections), the optional `setup` (tables and data) runs
first, then the code through the `mariadb` client in the sandbox, shown as by the client (`--table -vv`: tables,
Query OK, errors with their line). The database is dropped at the end. Create the runner's MariaDB user with
`sudo bash deploy/mariadb-admin.sh <password>` and set `CODELAB_MYSQL_USER=codelab_admin`, `CODELAB_MYSQL_PASSWORD`
and `CODELAB_MYSQL_SOCKET` (default `/run/mysqld/mysqld.sock`). Without them SQL is not offered.

Transactions (0.29.0): `{type: "start", lang: "mysql", txn: true, setup}` opens two `mariadb` clients on the database
of the session (panes `A` and `B`, `--force`, `innodb_lock_wait_timeout` 20 s, a statement may run 60 s) and answers
`txnready`. Each `{type: "sql", pane, code}` gets `busy` with its number, the output of that pane (`out` / `err` with
`pane`) and `done` when the code has run: a marker statement after the code waits with it, so a statement that waits for
a lock of the other pane keeps its pane busy. The session ends after 15 minutes (`CODELAB_TXN_SECONDS`), on `stop`, or
when the client goes away. `GET /health` tells `sqltxn: true` when SQL is set up.

Users and privileges: every database session may have two practice accounts, `ana` and `marko`. Instead of `code`,
`POST /run` and `start` of a session take `steps` (and `setup`), run one after another until the first that fails. A
step with `"continue": true` may fail without ending the run (to show a refusal and what follows it): its message is in
the output, and the status of the run comes from the other steps. A time or output limit always ends the run.

```json
{"lang": "mysql", "setup": "CREATE TABLE knjiga (id INT, naslov VARCHAR(50));", "steps": [
    {"grant": {"account": "ana", "privileges": ["SELECT"], "table": "knjiga", "columns": ["naslov"]}},
    {"as": "ana", "sql": "SHOW GRANTS; SELECT naslov FROM knjiga;"},
    {"revoke": {"account": "ana", "privileges": ["SELECT"], "table": "knjiga", "columns": ["naslov"]}}
]}
```

The session's user cannot grant: the runner builds `GRANT` and `REVOKE` itself, for the practice accounts and objects of
the session's database only (a `table`, a `procedure`, a `function`, or all of it), with privileges and names from white
lists. An account starts with `SHOW VIEW` alone, which lets it open the database. `GET /health` tells
`sqlaccounts: true`.

While a session or a graded run has a database, the runner looks every 2 s (`CODELAB_SQL_WATCH_SECONDS`, `0` switches it
off) at the statements of its accounts, signed in as each of them, and ends the connection of a statement that has run a
second longer than its limit. The run then has the status `time`; a session ends.

## C# with a database (ADO.NET)

Since 0.49.0, `POST /run` and `start` of a session take `sqlSetup` for `lang: "csharp"`: the program gets a MariaDB
database of its own, prepared with that SQL (tables, data, procedures; an empty text gives an empty database), and its
connection string in the environment variable `CODELAB_DB`. The database is dropped at the end. An error in `sqlSetup`
ends the run with `runtime` and `Setup: ERROR ...`.

Step shows the objects of the libraries (`MySqlConnection`, `DataTable`) by their type only, the objects of the program with
their contents. A watch such as `table.Rows.Count` reads the rest.

```csharp
using System;
using MySqlConnector;

using (var c = new MySqlConnection(Environment.GetEnvironmentVariable("CODELAB_DB")))
{
    c.Open();
    Console.WriteLine(new MySqlCommand("SELECT COUNT(*) FROM ucenik", c).ExecuteScalar());
}
```

The library is [MySqlConnector](https://mysqlconnector.net/) 2.4 (MIT licence), the same for Run and grading on Mono and
for Step on .NET 8; the editor knows it too. A program that names `System.Data` or `MySqlConnector` is compiled with
them, also without `sqlSetup` (`DataTable`, for example); other programs are compiled as before. The limits are those
of SQL: 5 s for a statement, and four connections at once. The sandbox has no network: the program reaches MariaDB
through its socket, and only while it has a database. The connection string has `SslMode=None`, since under Mono an
ended TLS connection hides the messages of MariaDB (a wrong password, for example); a program that builds its own
connection string should keep it.

It needs the user of MariaDB from the section above, `sudo apt-get install libmono-system-data4.0-cil`, and the analyzer
in `roslyn/` published (the next section): the same publish brings MySqlConnector into `roslyn/publish/adonet`.
`GET /health` tells `csharpdb: true` when all of it is there.

## Language services: C# (Roslyn), Java, C and C++ (clangd)

With the .NET 8 runtime on the server and the analyzer in `roslyn/` published, the runner also answers the C# editors
of tiny_codelab 1.26 or newer while the reader types: completions of the real members of every type, the signatures of a
call, tooltips with the documentation of .NET and the errors of the compiler. The program is checked as C# 7.3 against
the reference assemblies and the XML documentation of .NET Framework 4.7.2, the API that Mono's `mcs` (running and
grading, also on Jobe) offers, so what the editor accepts also compiles. The program is only analyzed, never run.

One process serves every reader (a few hundred MB, not one per student): it starts with the first request, runs in
bubblewrap without network or writable folders, answers in tens of milliseconds and stops after
`CODELAB_ROSLYN_IDLE_MIN` minutes without requests. Readers connect to `/analysis` with a token from Moodle
(`tiny_codelab_analysis`, `p: "analysis"`, `l: "csharp"`); such a token runs no program, a connection uses no quota of
runs, and a user may have four.

```sh
sudo apt-get install dotnet-sdk-8.0      # on a build machine; the server needs only dotnet-runtime-8.0
cd roslyn && dotnet publish -c Release -o publish
```

The Java service (tiny_codelab 1.27 or newer) does the same for Java with the compiler of the server's JDK used as a
library (`java-analyzer/JavaAnalyzer.java`, no other dependency), with the release of the JDK that runs and grades the
programs. The runner builds it with `javac` with the first request (into the temporary folder, once per version of the
source) and runs it in bubblewrap like the C# analyzer. The tooltips show the Javadoc of the JDK from its `src.zip`:

```sh
sudo apt-get install --no-install-recommends openjdk-21-source
```

The C and C++ service (runner 0.24.0, tiny_codelab 1.28 or newer) is one `clangd` (LLVM 18 on Ubuntu 24.04) for every
reader, spoken to over the Language Server Protocol by `lib/clangd.js` and answering like the other services. It checks
the program with the standard and the compiler profile of the example (`std` and `compiler` of the request, the same white
lists as for runs, so `-std=c99` to `c23` and `c++11` to `c++23`, and the Visual Studio headers of the `msvc` profile for
`conio.h` and `scanf_s`), with the other `.c`/`.h`/`.cpp` files of the example next to it for `#include "..."`. clangd keeps
the parsed headers of an open file, so the runner keeps up to `CODELAB_CLANGD_SLOTS` programs open (each a folder with
`compile_flags.txt` in the temporary folder, read-only in the sandbox): after the first request (about 1 s for
`<bits/stdc++.h>`) the answers take tens of milliseconds. clangd runs in bubblewrap like the other analyzers, uses about
100 to 300 MB per open program, and stops after `CODELAB_CLANGD_IDLE_MIN` minutes without requests. Its messages are in
English; the tooltips show the comments of the glibc and libstdc++ headers.

The operation `types` (runner 0.41.0, tiny_codelab 1.58 or newer) gives the types a program leaves out, for the hints in
the code: `{items: [{line, column, label}]}`, counted from 1, with the place after the name and a label such as
`: List<int>`. It covers `var` in C# and Java, `auto` in C and C++ and the parameters of lambdas without a type. A type
with an error in it, or longer than 60 characters, is left out.

```sh
sudo apt-get install --no-install-recommends clangd
```

`GET /health` lists `analysis: ["csharp", "java", "c", "cpp"]` for the services that are there. Allow about 1 GB more in `MemoryMax` of the
systemd unit (the heap of the analyzer is `CODELAB_ROSLYN_HEAP_MB`). Without the analyzer, or with
`CODELAB_ROSLYN=off`, the editors keep their built-in typing help.

## Runs for grading

`POST /run` with `{lang, code, stdin}` runs a program to its end and answers `{status, stdout, stderr, cmpinfo}`, as
Jobe does (and `time`, below). Optional `cputime` (seconds, at most `CODELAB_CPU_SECONDS`) and `memory` (MB, 16 to 2048; for
Java, C# and JavaScript the size of the heap, since 0.16.0) are the limits of a question. It is called by Moodle's server (tiny_codelab `runner_client`), not by browsers: the request carries
`X-CodeLab-Site`, `X-CodeLab-Time`, `X-CodeLab-Nonce` and `X-CodeLab-Signature` = base64url(HMAC-SHA256(secret, time +
"\n" + nonce + "\n" + body)), valid for 60 seconds and taken once (the nonce). Requests without a nonce (tiny_codelab older
than 1.12) are signed as time + "\n" + body; since 0.28 `POST /run` refuses them unless `CODELAB_REQUIRE_NONCE=0`. qtype_codelab grades SQL questions
with it; SQL output is then only the result tables (`--table`). Runs for grading have their own places
(`CODELAB_BATCH_MAX`), so a regrade does not take the sessions of the students. When they are all taken, a run waits
for a place (`CODELAB_BATCH_WAIT`); the places go to the site with the fewest runs going on, so a regrade of hundreds
of runs on one site does not hold up a single run of another. A program that ends for lack of memory gets the status
`memory` (here and in sessions).

The answer has an optional `time` too (since 0.9.0): the seconds the program ran, with 3 decimals, for example
`{"status": "ok", ..., "time": 0.012}`. It is wall time of the run in the sandbox, not CPU time, and the compilation is
not in it; the start of the runtime is (about 0.05 s for C, 0.3 s for Java and C#), so it is a hint to the speed of a
solution, not a measure of a judge. There is no `time` when nothing ran (a compilation error, a refused request) and
for SQL. Clients that do not know the field can ignore it: nothing else in the answer changed.

Since 0.34.0, both `POST /run` and WebSocket `/session` (`start`) accept an optional `args` array of strings (at most 16, each
at most 256 characters, no NUL): the command line arguments of the program (`argv` in C and C++, `args` in Java and C#,
`sys.argv` in Python, and so on). SQL takes none. Step passes them in C, C++ and C#, and since
0.36.0 also in Java, JavaScript and TypeScript.

Since 0.10.0, both `POST /run` and WebSocket `/session` (`start`) accept an optional `files` array (`[{name, text}]`,
up to 14 files of 64 KB each and 384 KB together, 5 files before 0.44.0; since 0.46.0 a name may have up to 3 folders,
`models/Shape.java`, 100 characters in all, without a folder `prog`; `GET /health` tells the numbers in `maxfiles` and `folders`) placed in the program's writable working folder `/work`
(while `/box` stays read-only). Regular files created or changed by the program are returned after the run (`files`
in `POST /run`, `{type: "files", files}` before `exit` in `/session`). For JavaScript, TypeScript and Python the module
files among them (`.js`, `.mjs`, `.cjs`, `.json`, for TypeScript also `.ts`, `.mts`, `.cts`, and for Python `.py`) are
also placed next to the program, so `require('./utils.js')`, `import ... from './utils.js'` and `import utils` find
them.

Since 0.37.0, images among the returned files come as images. A PNG file (recognised by its content) has an empty
`text`, `type: "image/png"` and `data`, the image in base64. An SVG file is its `text`; when the text is cut (over 65536
characters) it also has `type: "image/svg+xml"` and `data`. An image over 1 MB, over 16 million pixels, or over 3 MB for
the images of the run together, has a `type` and no `data`. Show an SVG file only in an `<img>`: it can hold scripts. A
plot in R without a device of its own becomes `Rplot001.png`, `Rplot002.png`... Plots in Octave need `gnuplot-nox` on
the server (`print -dpng plot.png`), Python on the server needs `python3-matplotlib` (`plt.savefig('plot.png')`).

Since 0.48.0, files can be binary. An input file `{name, encoding, data}` has no `text`: `encoding` is `base64` or `hex`
(pairs of digits, spaces and new lines allowed) and `data` is up to 64 KB of bytes; an older runner refuses it. A client
that sends `"binary": true` beside `files` (in `POST /run` and in `start`) gets a binary file after the run as an empty
`text`, `type: "application/octet-stream"`, `size` in bytes and `data`, its first 64 KB in base64. A file is binary when
it is not UTF-8 or has control characters such as NUL; a `.bin` or `.dat` file with a text inside has both `text` and
`data`. Without `binary` the files come as before.

Since 0.11.0, C and C++ runs accept whitelisted optional `compiler` (`gcc`, `msvc`, `clang`) and `std`
(`c99`, `c11`, `c17`, `c23` for C; `c++11`, `c++14`, `c++17`, `c++20`, `c++23` for C++). In `msvc` mode, gcc/g++
compiles with `lib/msvc/` headers (`codelab_msvc.h`, `conio.h`, `windows.h`) providing Visual Studio functions
(`scanf_s`/`fscanf_s`/`sscanf_s` with buffer sizes, `fopen_s`, `strcpy_s`, `strcat_s`, `strncpy_s`, `gets_s`, `_itoa`,
`__int64`, `_getch`, `Sleep`, `system("pause")`/`system("cls")` as no-ops). Signed `GET /health` also reports
installed `compilers` (`gcc`, and `clang` when present).

Since 0.12.0, C and C++ runs accept optional `sanitize: true` (safe mode: `-fsanitize=address,undefined` with
`max_allocation_size_mb=256`, linking `codelab_unbuffered.c` instead of `stdbuf`) to report out-of-bounds array
access, use-after-free, null dereference, division by zero and signed integer overflow with exact source lines.

Since 0.39.0, a run for grading of C or C++ with `warnings: true` only compiles the program, with `-Wall` instead of `-w`,
and runs nothing. The answer has `status: "ok"` and the messages of the compiler in `warnings` (an empty text when there
are none), or `compile` with `cmpinfo`. Nothing is linked, so a function without `main` can be checked too.

Since 0.40.0, `POST /run` with `measure: {template, sizes}` measures how the run time grows with the size of the input
(the Complexity chart of tiny_codelab), in every language but SQL. The program is compiled once and run for each size `n`
(at most 12, from the smallest), with an input made here from the template: `{n}` is the size, `{random}` gives n random
numbers from 1 to 1000 (the same every time), `{sorted}` and `{reversed}` the same numbers in order. The answer has
`status: "ok"` and `points`, a list of `{n, status, time}`: `ok` with the seconds of the shortest of up to five runs (the
start of the runtime included), `time` (longer than 6 s), `memory`, `runtime` (with `stderr`), `toolarge` (an input over
8 MB) or `skipped`, once a size took 1.5 s or failed, or after 25 s in all. The output of the program is thrown away. At most
`CODELAB_MEASURE_MAX` programs are measured at once, in places of their own beside the runs for grading; others wait up to
30 s and are then answered `busy`. `GET /health` reports `measure: true`.

Since 0.16.0, runs for grading work **as on Jobe** (`compat: "jobe"`, the default), so that a program gets the same
mark on both servers, also when tiny_codelab's Automatic mode turns to the runner because Jobe does not answer:

- A program that wrote to its standard error failed (`runtime`), whatever its exit code; one that wrote nothing there
  succeeded, also with `exit(1)`. A crash (a signal) is `runtime`. A program stopped after twice its CPU time on the
  clock (one that sleeps or waits for input) is `time`.
- Any message of the compiler of C, C++ and Java is a compilation error (a warning of the linker, such as the one for
  `gets`, which `-w` does not turn off, or javac's notes). Such compilations are not cached.
- Python (`py_compile`) and PHP (`php -l`) programs are checked first: a syntax error is `compile`. Since 0.35.0 a
  Python, PHP, Bash or Ruby program that passed is not checked again for its other tests (the last 5000 programs, in
  memory only); one with an error is checked every time.
- PHP runs without php.ini (`--no-php-ini`, warnings and notices in the standard output), Python with `-BE`, Java
  with `-Xrs`.
- Memory without the request's `memory`: 400 MB (Python 1500 MB), a heap of 200 MB for Java and 512 MB for JavaScript.

Since 0.16.1, a Java program without a public class is named after its class with `main` (as tiny_codelab names it
for Jobe), so it runs instead of failing as class `Main`.

Since 0.30.0, `lang: "web"` grades HTML/CSS/JS answers of qtype_codelab: the program is a test of
`web/codelab-web.cjs`, `require('codelab-web.cjs').test(html, async ({$, $$, text, style, click, type, submit, wait,
expect}) => { ... })`, which loads the page in [jsdom](https://github.com/jsdom/jsdom) with the CSS and JS files of the
run (`files`), runs its scripts in order, then the assertion, and prints `PASS`, or `FAIL: <message>` on the standard
error with exit code 1 like a failed unit test (an error of a script fails with its file and line, `app.js, line 4`). There is no network (`fetch` is refused) and no layout (sizes,
positions and media queries cannot be tested; the cascade can, with `style()`). jsdom is installed into
`vendor/jsdom/node_modules` by `deploy/jsdom.sh` from its lock file (the deploy runs it); `/health` lists `web` only
when it is there. The language is for grading only: tiny_codelab does not offer it for examples.

JavaScript and TypeScript tests of an HTTP server use `web/codelab-http.cjs`: the program of a test is the answer, which
starts a server (`node:http`, any port), followed by `require('codelab-http.cjs').test(async ({request, expect}) => {
... })`. `request(method, path, body, headers)` gives `{status, headers, body, json}`; an object as the body is sent as
JSON. It prints `PASS`, or `FAIL: <message>` on the standard error with exit code 1, and ends the program with its
servers. The sandbox is unchanged (`--unshare-all`): the program has only the loopback of its own network namespace, so
nothing outside is reached. The folder `web` is mounted read-only for JavaScript and TypeScript.

Since 0.33.0, JavaScript and TypeScript programs can use a fixed white list of NPM packages: `csv-parse` (also
`csv-parse/sync`), `dayjs` and `lodash`, as `require` or as `import`. They are installed into `vendor/npm/node_modules`
by `deploy/npm.sh` with `npm ci --ignore-scripts` from `vendor/npm/package-lock.json` (fixed versions, integrity hashes;
the deploy runs it, a failed install leaves the server without them only) and mounted read-only as `/node_modules`, where
Node.js finds them from `/box` (`NODE_PATH` would not reach `import`). Nothing can be installed from a program or a
question, and the sandbox has no network. A new package or version is a pull request that changes the two files of
`vendor/npm`. Signed or not, `GET /health` lists the installed ones with their versions as `packages`. The Step debugger
sees them too. On a server without the install (and on Jobe) a program that uses one fails with `Cannot find module`.

`compat: "runner"` gives the behaviour before 0.16.0 (the exit code decides, 256 MB, warnings allowed); interactive
sessions keep it always. Signed `GET /health` lists the modes (`compat`). The script
`devtools/codelab-demo/probe-jobe-runner.php` of the plugins compares both servers with 31 small programs.

## Checks of NetLab topologies

Since 0.45.0, `POST /netlab/grade` with `{topology, tests}` runs the simulator of
[filter_netlab](https://github.com/blagojevicboban/moodle-filter_netlab) on a topology a student submitted and answers
`{ok, version, results: [{id, passed, detail}]}`, in the order of the tests. qtype_netlab uses it so that ping, routing and
the other checks that need a simulation do not depend on what the browser sent. It is signed like `POST /run` (always with
a nonce) and takes a place for grading. A request has at most 2 MB and 200 tests.

The topology is data: no code of a student runs, so there is no sandbox. Each request has a thread of its own, with 5
seconds and 256 MB. A topology that is damaged or takes longer fails its checks (`ok` stays true); `ok: false` means a
fault of the server or of the request. A test the simulator does not know has `unsupported: true`.

The simulator is a copy in `vendor/netlab/src`; `GET /health` gives its release as `netlab`. After a release of
filter_netlab that changes the simulator, copy it again with `node vendor/netlab/update.mjs ../moodle-filter_netlab`.

## One server for several Moodle sites

`CODELAB_SECRET` is the secret of every site. To give a site a secret of its own (an administrator of one site then
cannot open sessions in the name of another), add it to `CODELAB_SECRETS` as `site:secret` pairs, comma separated. The
site id is shown under the state of the interactive server in the tiny_codelab settings (the first 12 characters of
sha1 of the site address). With only `CODELAB_SECRETS`, sites that are not listed are refused.

`GET /health` answers `{ok, languages, ...}` (the languages installed on the server); a request signed like a run (empty body) also gets `version`, `sessions`,
`runs`, `queued` and the `versions` of the languages (as Jobe gives them), which the settings page of tiny_codelab shows.

## Metrics for Prometheus

With `CODELAB_METRICS_TOKEN` in the environment (at least 16 characters, e.g. `openssl rand -hex 24`), `GET /metrics`
(runner 0.42.0) answers in the text format of [Prometheus](https://prometheus.io) to a request with that bearer token. Use a
token of its own, not the secret of a site. Without the setting the page does not exist.

```yaml
scrape_configs:
  - job_name: codelab-runner
    scheme: https
    authorization:
      credentials: <the token>
    static_configs:
      - targets: ['runner.example.org']
```

| Metric | Labels | What it is |
|---|---|---|
| `codelab_sessions`, `codelab_sessions_max` | | open sessions (Run and Step), and the places for them |
| `codelab_running`, `codelab_queued`, `codelab_places` | `type`: grading, measure | runs going on, waiting for a place, and the places (WebLab and NetLab checks take those for grading) |
| `codelab_runs_total` | `type`: session, grading, measure, weblab, netlab; `language`; `status` | programs that ended; `time` and `memory` are the ones over their limits |
| `codelab_refused_total` | `type`, `reason`: busy, quota | requests that got no place |
| `codelab_run_seconds` | `language` | histogram: time of a graded program, without the compilation |
| `codelab_grading_seconds` | `language` | histogram: a whole run for grading, with the compilation |
| `codelab_queue_wait_seconds` | `type` | histogram: wait for a place |
| `codelab_analysis_connections` | | editors connected to the language services |
| `codelab_analysis_requests_total` | `language`, `operation`, `result` | requests to the language services |
| `codelab_analysis_up`, `codelab_analysis_memory_bytes` | `service`: roslyn, java_analyzer, clangd | whether the service runs (it stops when idle), and its memory |
| `codelab_info`, `process_*` | `version` | the version; memory, CPU time and start of the server itself |

The numbers start from zero when the server restarts, as Prometheus expects. No label names a site, a user or a program.
A run whose status is `error` could not be made (a wrong request, or a fault of the server). Some questions:

```
# Mean time of a graded program by language, last hour
sum by (language) (rate(codelab_run_seconds_sum[1h])) / sum by (language) (rate(codelab_run_seconds_count[1h]))
# Share of runs over the limit of time or memory
sum(rate(codelab_runs_total{status=~"time|memory"}[1h])) / sum(rate(codelab_runs_total[1h]))
# Nine of ten runs waited less than this for a place
histogram_quantile(0.9, sum by (le) (rate(codelab_queue_wait_seconds_bucket{type="grading"}[15m])))
```

The load and the memory of the whole machine are the task of `node_exporter`.

## Building on the server (hooks)

`startServer()` of `server.js` takes optional functions, for a service that keeps its sites somewhere else than in
the environment: `secretsResolver` (`{of(site)}`, the secret of a site), `allowOrigin(site, origin)`,
`authorize({type, site, activeSiteSessions})` before a session or a run (`{ok}` or `{ok: false, code, reason}`; the
reason reaches Moodle as the status of the run or as `{type: "error", reason}` of the session), `onRun({type, site})`
when one starts, and `onRequest(req, res, {secrets})` for more HTTP routes. Without them the server works as described
here.

## Headless browser for WebLab

`POST /weblab/probe` with `{files, probes}` measures computed styles, grid tracks, functions and clicks of a page a
student wrote, for qtype_weblab. It needs a headless Chromium (about 310 MB), which is optional:

```sh
cd /opt/codelab-runner/app
# Libraries of the system, once, as root; use the version of vendor/chromium/package.json.
sudo npx --yes playwright-core@1.66.1 install-deps chromium-headless-shell
sudo -u codelab bash deploy/chromium.sh
```

`/health` then has `"weblab": true`. The deploy updates the browser only where it is installed. The browser runs in
bubblewrap without network and without the files of the server, with its own sandbox inside, and is ended when it takes
more than `CODELAB_WEBLAB_MEMORY_MB` (768) or starts more than 40 processes. At most `CODELAB_WEBLAB_MAX` (2) browsers
run at the same time, the others wait. A page that hangs, crashes or goes to another address fails its checks.
`CODELAB_CHROMIUM_DIR` is another folder for the installation, `CODELAB_CHROMIUM_PATH` another Chromium.

## Install

```sh
sudo useradd --system --create-home --home-dir /opt/codelab-runner codelab
sudo -u codelab git clone https://github.com/blagojevicboban/codelab-runner /opt/codelab-runner/app
cd /opt/codelab-runner/app && sudo -u codelab npm ci --omit=dev
# Settings: a long random secret (the same goes into the tiny_codelab settings), the Moodle address, MariaDB.
sudo cp deploy/codelab-runner.env.example /etc/codelab-runner.env
# Only root reads it: systemd passes the settings to the server, and the students' programs (same user) cannot.
sudo chown root:root /etc/codelab-runner.env && sudo chmod 600 /etc/codelab-runner.env
sudo nano /etc/codelab-runner.env    # CODELAB_SECRET=$(openssl rand -hex 24), CODELAB_ORIGINS, MariaDB password
sudo cp deploy/codelab-runner.service /etc/systemd/system/
sudo systemctl daemon-reload && sudo systemctl enable --now codelab-runner
```

On Ubuntu 23.10 and newer, AppArmor stops unprivileged user namespaces, which bubblewrap needs. Allow them for bwrap
with a profile (recommended) or for the whole system:

```sh
sudo tee /etc/apparmor.d/bwrap <<'EOF'
abi <abi/4.0>,
include <tunables/global>
profile bwrap /usr/bin/bwrap flags=(unconfined) {
  userns,
}
EOF
sudo systemctl reload apparmor
# or: sudo sysctl kernel.apparmor_restrict_unprivileged_userns=0
```

Put a TLS proxy in front (Moodle pages are HTTPS, so browsers need `wss://`); `deploy/nginx.conf` is an example. The
server listens on `127.0.0.1:8090` only.

Check: `curl http://127.0.0.1:8090/health` answers `{"ok":true,"sessions":0,"languages":["c","cpp","java","csharp"]}`.

In Moodle, *Site administration > Plugins > Text editors > TinyMCE editor > CodeLab*: set **Address of the interactive
server** (for example `wss://runner.example.org`) and **Secret of the interactive server**. The settings page shows
whether the server answers.

## Security

- The students' programs run as the server's user, so everything that user can read, a program can read too, except
  what the sandbox leaves out: only `/usr`, `/etc` and the program's own folder are mounted, read-only. Keep
  `/etc/codelab-runner.env` readable by root only (systemd reads it); the sandbox also covers it with an empty file
  (`CODELAB_HIDE`, list of files, default `/etc/codelab-runner.env` and `/etc/codelab-cloud.env`). Put no other secrets readable by the user in `/etc`.
- No capabilities, no network, `/tmp` of 64 MB (`CODELAB_TMP_MB`), prlimit limits per program, and limits for the whole
  service in the systemd unit (`TasksMax`, `MemoryMax`, `NoNewPrivileges`). Needs bubblewrap 0.9 or newer.
- Updates only from **signed release tags** (below), so that a stolen GitHub login or token cannot run code on the server.

## Updates from GitHub (webhook)

Set `CODELAB_DEPLOY_SECRET` and add a webhook to the repository (Settings > Webhooks): payload URL
`https://<runner>/deploy`, content type `application/json`, the same secret, only the push event. On a push of a release
tag (`v1.2.3`) the runner runs `git fetch --tags && git verify-tag <tag> && git checkout --detach <tag> && npm ci
--omit=dev --ignore-scripts` in its folder, then, when the server has the .NET SDK, builds the C# analyzer with the
packages and hashes of `roslyn/packages.lock.json` (`dotnet publish ... -p:RestoreLockedMode=true`; the Java analyzer
is built by the server itself), waits until the open sessions end (at most `CODELAB_DEPLOY_WAIT`, 60 s) and
exits; systemd starts the new version. Pushes to branches and unsigned tags change nothing. The folder must belong to
the server's user. Without the secret `/deploy` answers 404.

The tag is checked with the public key of the person who releases, e.g. an SSH signing key:

```sh
# On the developer's machine, once: sign tags with an SSH key (its public part is also added on GitHub as a signing key).
git config --global gpg.format ssh && git config --global user.signingkey ~/.ssh/id_ed25519.pub
git tag -s v0.6.0 -m "CodeLab runner 0.6.0" && git push origin v0.6.0
# On the server, as the server's user, in the runner's folder: trust only that key.
echo 'you@example.org namespaces="git" ssh-ed25519 AAAA...' > ~/.config/git/allowed_signers
git config gpg.format ssh && git config gpg.ssh.allowedSignersFile ~/.config/git/allowed_signers
```

`CODELAB_DEPLOY_VERIFY=0` skips the check (not recommended); `CODELAB_DEPLOY_ON=branch` deploys every push to
`CODELAB_DEPLOY_BRANCH` (main) as before 0.5.1.

## Settings (environment)

| Variable | Default | |
|---|---|---|
| `CODELAB_SECRET` | – | shared secret, at least 16 characters (this or `CODELAB_SECRETS` is required) |
| `CODELAB_SECRETS` | – | `site:secret` pairs, comma separated: sites with a secret of their own |
| `CODELAB_REQUIRE_NONCE` | 1 for runs | 0: accept runs for grading without a nonce (sites older than tiny_codelab 1.12); 1 also for `/health` |
| `CODELAB_PORT`, `CODELAB_HOST` | 8090, 127.0.0.1 | where the server listens |
| `CODELAB_ORIGINS` | any | allowed `Origin` headers, comma separated, e.g. `https://moodle.example.org` |
| `CODELAB_MAX_SESSIONS` | 30 | programs running at once on the server |
| `CODELAB_USER_SESSIONS` | 2 | programs running at once for one user |
| `CODELAB_SITE_SESSIONS` | 0 | programs running at once for one site (0: no limit), so one site cannot fill `CODELAB_MAX_SESSIONS` |
| `CODELAB_BATCH_MAX` | 10 | runs for grading (`POST /run`) at once, beside the sessions |
| `CODELAB_BATCH_WAIT` | 30 | seconds a run for grading waits for a place before it is answered `busy` (0: no waiting) |
| `CODELAB_MEASURE_MAX` | 2 | measurings of the run time (`measure`) at once, beside the runs for grading |
| `CODELAB_BATCH_SITE_MAX` | `CODELAB_BATCH_MAX` | places of one site, so that a regrade on one site leaves places for the others |
| `CODELAB_RUN_BODY_MB` | 8 | largest run for grading (program and input; tests of contest problems have inputs of megabytes) |
| `CODELAB_BATCH_OUTPUT_MB` | 4 | largest output of a run for grading (sessions keep `CODELAB_MAX_OUTPUT`) |
| `CODELAB_CPU_SECONDS` | 10 | CPU time of a program |
| `CODELAB_WALL_SECONDS` | 300 | longest session, also while waiting for input |
| `CODELAB_MAX_OUTPUT` | 100000 | bytes of output, then the program is stopped |
| `CODELAB_NPROC` | off | process limit; counts every process and thread of the user, so use it with the user `codelab` only. A JVM or Mono has 20 to 30 threads: allow about 40 per session (1200 for 30 sessions), or leave it off and rely on `TasksMax` of the systemd unit |
| `CODELAB_TMP` | system | folder for the programs during a session |
| `CODELAB_TMP_MB` | 64 | size of the program's `/tmp` (memory) |
| `CODELAB_CACHE_MB` | 200 | cache of compiled programs (the same example run by many students is compiled once); 0 turns it off, also the remembered syntax checks |
| `CODELAB_CACHE` | `codelab-cache` in `CODELAB_TMP` | folder of the cache (outside the sandbox; oldest entries go first) |
| `CODELAB_HIDE` | `/etc/codelab-runner.env,/etc/codelab-cloud.env` | files a program sees empty, comma separated |
| `CODELAB_DEPLOY_ON`, `CODELAB_DEPLOY_VERIFY` | tag, 1 | what the webhook deploys (see above) |
| `CODELAB_ROSLYN` | `roslyn/publish/CodeLab.Roslyn.dll` | the C# analyzer, or `off` |
| `CODELAB_DOTNET`, `DOTNET_ROOT` | `dotnet` | the .NET 8 runtime that runs the analyzer |
| `CODELAB_ROSLYN_HEAP_MB` | 768 | heap of the analyzer |
| `CODELAB_ROSLYN_IDLE_MIN` | 30 | minutes without requests before the analyzer stops (0: never) |
| `CODELAB_ROSLYN_TIMEOUT` | 8 | seconds a request waits for its answer |
| `CODELAB_ROSLYN_SANDBOX` | 1 | 0: start the analyzer without bubblewrap (development) |
| `CODELAB_JAVA_ANALYZER` | on when `javac` is there | `off` turns the Java service off |
| `CODELAB_JAVA_ANALYZER_HEAP_MB`, `CODELAB_JAVA_ANALYZER_TIMEOUT` | 384, 10 | heap of the Java analyzer, seconds a request waits |
| `CODELAB_CLANGD` | `clangd` (or `clangd-18`) on the PATH | the C and C++ service, or `off` |
| `CODELAB_CLANGD_SLOTS`, `CODELAB_CLANGD_TIMEOUT` | 6, 10 | programs kept open by clangd, seconds a request waits |
| `CODELAB_CLANGD_IDLE_MIN`, `CODELAB_CLANGD_SANDBOX` | 30, 1 | minutes without requests before clangd stops; 0: without bubblewrap |
| `CODELAB_METRICS_TOKEN` | – | bearer token of `GET /metrics`, at least 16 characters; without it there is no such page |
| `CODELAB_MAX_ANALYSIS`, `CODELAB_USER_ANALYSIS` | 200, 4 | connections of the language services on the server and of one user |

Each open session is one compiled program and one process (a JVM for Java, Mono for C#). 30 students at once need about
1 GB of memory for C and C++, more for Java and C#.

## Messages (WebSocket, JSON)

Client to server: `{type: "start", lang, code, stdin, args, debug, step, breakpoints, setup, sqlSetup}`, `{type: "stdin", data}`,
`{type: "eof"}`, `{type: "stop"}`; with `debug: true` (C and C++): `{type: "breakpoints", lines}` at any time, and while
paused `{type: "step"}` (into calls), `{type: "next"}` (over calls), `{type: "out"}` (out of the function),
`{type: "continue"}` (to the next breakpoint or the end). With `step: false` the program stops only at breakpoints.

Server to client: `{type: "compiling"}`, `{type: "compile", ok: false, output}`, `{type: "running"}`,
`{type: "out", data}`, `{type: "err", data}`, `{type: "paused", line, func, vars: [{name, value}], stack: [{func, line,
vars}]}` (the student's frames, innermost first; for Java and C# also `objects`, see below),
`{type: "exit", status, code, signal}` (status `ok`, `runtime`, `time`,
`memory`, `toolong` or `stopped`), `{type: "error", message}` (with `reason` when a hook refused the session).

The language services (`/analysis`, token with `l` csharp, java, c or cpp): the client sends `{id, op, code, files: [{name, code}], line, column, item,
culture}` (C and C++ also `std` and `compiler`) with `op` one of `complete`, `describe`, `signatures`, `hover` and `diagnostics` (line and column 1-based), at
most 20 a second, and gets `{id, items}`, `{id, text}`, `{id, signatures, active, parameter}`,
`{id, markdown, line, column, endLine, endColumn}` or `{id, items: [{file, severity, code, message, line, column, endLine,
endColumn}]}`; `{id, error}` or `{id, busy: true}` when there is no answer.

In step mode the program is compiled with `-g -O0` and runs under `gdb --interpreter=mi3`; its input and output go
through FIFOs in its folder. A step that goes into the C library (printf, scanf) returns to the student's code at once,
so only the student's lines are shown. `CODELAB_DEBUG_MI=1` prints gdb's machine interface on the server's stderr.

C# in step mode is compiled by the Roslyn compiler of the .NET SDK (`csc.dll`, portable debugging information) and runs
on .NET under `netcoredbg --interpreter=mi` (Samsung, MIT licence), which speaks the same machine interface; Run and
grading stay on Mono. Just My Code keeps the steps in the student's code. netcoredbg shows objects by their type only,
so the runner reads their contents: arrays and lists `{3, 1, 2}`, two-dimensional arrays `{{1, 2}, {3, 4}}`,
dictionaries `{["Ana"] = 16}`, sets and objects `{Value = 1, Next = {Node}}` (lib/csvalues.js). An unhandled exception
ends the run with its message, as without Step. .NET limits its heap by `DOTNET_GCHeapHardLimit` (256 MB) instead of
the address space limit, which its runtime does not survive. `CODELAB_NETCOREDBG` names another netcoredbg folder.

Java in step mode is compiled with `javac -g` and runs under `java-debugger/JavaDebugger.java`, a debugger on the Java
Debug Interface of the JDK (module `jdk.jdi`, in `openjdk-21-jdk-headless`) that speaks the same part of gdb's machine
interface. The runner builds it with javac at start (into the temporary folder, named by the hash of its source) and
runs it in the sandbox; it launches the program's JVM suspended with the FIFOs of the session. Steps stay in the
program's own classes, values are shown as for C# (collections and maps through their own methods, other JDK classes
by their name), and conditions and watches are small Java expressions (variables, fields, array elements, method
calls, arithmetic, comparisons, logic). `CODELAB_JAVA_DEBUG=off` turns Step for Java off.

Since 0.43.0 (tiny_codelab 1.59 or newer), a pause of Java and C# also gives the objects of the program with their identity,
for the memory view: `objects: {refs: [{name: ref}], heap: {id: {t, k, n, items}}}`, with `refs` in the order of `stack`. A
`ref` is `{v: text}`, `{r: id}` or `{node}` (a structure of C#), `t` the type, `k` one of `list`, `set`, `dict`, `tuple`,
`object` and `other`, `n` the length; at most 60 objects with 50 items each, the nearest first. An object keeps its id from
stop to stop. Java gives them from the debugger. For C#, `csharp-debugger/CodeLabMemory.cs` is compiled into the program
under Step, and netcoredbg calls it while the program is paused; it reads fields by reflection and runs no methods of the
program. A variable netcoredbg cannot pass on (a structure, `List<int[]>` or another generic type of arrays) has no `ref`
and is shown by its value.

Since 0.38.0, a breakpoint (`{line, condition, file}` in `breakpoints` of `start` and in the message `breakpoints`) can have
`hits`, a number from 1 to 1000000: the program stops there from that pass on, counting only the passes where the
condition holds. A breakpoint that stays the same in a new list keeps its count.

## Tests

```sh
npm test
```

They run real programs in the sandbox (Linux with the packages above). The tests that need no sandbox (tokens, the
queue, the cache, deploy, the start check and the error messages) also run on Windows and macOS:

```sh
npm run test:unit
```

## License

GNU GPL v3 or later. © 2026 Boban Blagojević.
