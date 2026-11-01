# The Spider Sense CLI

```
java -jar spider-sense.jar <command> [arguments] [options]
```

The launcher treats a first argument that does not start with `-` as a command and hands the whole line to the CLI inside the nested server jar.
`--port=…` and the other standalone flags still start a server instead, so `java -jar spider-sense.jar` with no command is the standalone UI, not a command.

## Commands

| Command | Does |
|---|---|
| `status` | what is running, where the database is, how much it holds |
| `findings [--hide-acked] [--no-git]` | the findings of the window, with the suspect change under each code frame |
| `ack <finding id> [--note=…]` | accepts a known finding, which is then ranked after every other one, its severity reading `acked`; the id is the `findings` id column's, and any other is refused: exit `2` for an id that is not `<kind>:<12 hex>` (the ids of `errors`, `queries` and `endpoints` are table ids), exit `4` for one no finding has |
| `unack <finding id>` | withdraws that acknowledgement; exit code `4` when there was none |
| `resolve <finding id> [--note=…]` | marks a finding fixed: it is set aside, its severity reading `resolved`, until it occurs again, and then it is a `regression`, first in the list; it refuses the ids `ack` refuses |
| `unresolve <finding id>` | withdraws that resolution; exit code `4` when there was none |
| `trace <traceId> [--full] [--diff=<traceId>]` | one trace as a tree, or with `--diff` two traces aligned in one tree, span by span |
| `traces [--status=error\|ok] [--min-ms=] [--q=] [--limit=20]` | the newest traces |
| `endpoints`, `queries`, `errors` | the tables of the window |
| `logs [--severity=<level>] [--q=] [--trace=<traceId>]` | log lines |
| `mark <name> [--note=…]` | records a mark now |
| `marks` | lists marks |
| `compare --before=<selector> --after=<selector> [--until=<selector>]` | the two windows side by side |
| `check [--max-p95-ms=] [--max-errors=] [--max-error-rate=] [--max-queries-per-request=] [--max-slow-queries=] [--max-n-plus-one=] [--max-log-errors=] [--max-regressions=] [--min-apdex=] [--endpoint=]` | pass or fail, in the exit code |
| `tail [--kind=slow-request\|slow-query\|error] [--service=<name>] [--until-traces=<n>] [--timeout=<duration>]` | tingles as they arrive, one line each; it needs a running Spider Sense, because there is no file to tail |
| `sql "<statement>" [--limit=200]` | one read-only statement over the store, for a question no other command answers ([sql.md](sql.md)) |
| `export [--out=<file>]` | the window as one JSON document, to the file or to stdout; a name ending in `.gz` is gzipped |
| `import <file>` | that document back into the store, and one line saying what arrived |
| `init [--dir=<project dir>] [--jar=<path>] [--url=<base url>] [--gradle] [--no-skill] [--mcp]` | writes the Spider Sense block into the project's `CLAUDE.md` (or `AGENTS.md`, when only that one exists, or both when both do) and installs the skills into its `.claude/skills/`; `--mcp` writes the stdio MCP server into its `.mcp.json` instead of the skills, and a block that names its tools instead of the CLI, and removes the skills an earlier run installed; a run without `--mcp` removes that server |
| `mcp` | the MCP server over stdio, for a host that has no shell; it takes `--url` and `--db` and nothing else ([MCP over stdio](#mcp-over-stdio)) |
| `help [<command>]` | this table, or what one command takes; `<command> --help` and `-h` print the same block |
| `version` | the version of the jar, as `--version` prints it |

## Common options

| Option | Default | Meaning |
|---|---|---|
| `--since=<selector>` | `15m` | start of the window |
| `--until=<selector>` | `now` | end of the window |
| `--service=<name>` | every service | narrow to one service; `findings`, `traces`, `endpoints`, `queries`, `errors`, `logs`, `mark`, `compare`, `check`, `export` and `tail` take it |
| `--limit=<n>` | per list | how many rows, at least 1: findings 20 (at most 100), traces 20 (at most 1000), queries 100 (at most 1000), errors 100 (at most 1000), logs 200 (at most 5000), marks 50 (at most 500), sql 200 (at most 5000); a larger limit is lowered to the cap, and one below 1 is a usage error |
| `--url=<base url>` | `http://127.0.0.1:4000`, or `SPIDERSENSE_URL`, or what `spider-sense.properties` in the working directory implies | which Spider Sense to ask |
| `--db=<path or jdbc url>` | `~/db/spider-sense/sense` | read that database directly, without asking any server; a path is taken with or without its `.mv.db` suffix, so the file `status` prints can be pasted |
| `--json` | off | print the JSON of the HTTP API instead of the text |
| `--full` | off | keep statements whole and expand collapsed spans |
| `--hide-acked` | off | `findings` only: leave the acknowledged findings out instead of ranking them last |
| `--no-git` | off | `findings` only: no suspect-change line under the code frames |

`compare` takes no `--since`: its windows are the two selectors, and `--until` closes the second one.
The selectors resolve from the end: `until` first, then `after`, whose duration counts back from `until`, then `before`, whose duration counts back from `after`.
So `--before=10m --after=5m` is the ten minutes before the last five, not ten minutes ago against five minutes ago, and its before window is twice as long as its after window.
`init` takes none of these: it reads nothing, and its own options are `--dir=<project dir>` (the working directory by default), `--jar=<path>` (the jar it was started from by default), `--url=<base url>` (the Spider Sense the block's commands ask, written into them rather than asked), `--gradle` (the project applies the Gradle plugin, so the block starts the application with `./gradlew bootRun` and runs the CLI as `./gradlew -q spiderSense --args="…"`), `--no-skill` and `--mcp`.
`mcp` takes only `--url` and `--db`, because a window, a format and a service belong to each message of the session rather than to the command.
It is idempotent — the block it writes is delimited by `<!-- spider-sense:start -->` and `<!-- spider-sense:end -->`, and a second run replaces what is between them and leaves the rest of the file untouched.
`--slow.request.ms=`, `--slow.query.ms=` and `--app.packages=` set the thresholds and the application packages in the direct-file path, where no server is there to ask.
A threshold that is not a whole number is a usage error whichever mode would answer, and a server that answers uses its own settings, which a line on stderr then says.
An option a command does not take is a usage error rather than a silently ignored word, so a mistyped `--sinse` is told, with `did you mean --since?`, rather than answered for the last 15 minutes.
An option that takes a value is a usage error without one, so a bare `--since` is told rather than read as the mark name `true`; only `--json`, `--full`, `--hide-acked`, `--no-git` and `init`'s `--gradle`, `--no-skill` and `--mcp` are named bare.

## Time selectors

`since` and `until` take a selector rather than epoch milliseconds, because an agent thinks in "since I changed the code".

| Form | Example | Meaning |
|---|---|---|
| duration | `30s`, `5m`, `2h`, `1d` | that long before `until` for `since`, or before now for `until`; in `compare`, before `until` for `after` and before `after` for `before` |
| date-time | `2026-10-08T05:50:00+09:00`, `2026-10-08T05:50:00` | the instant, in ISO-8601; without an offset, in the time zone Spider Sense started in (the machine's unless `-Duser.timezone` names another), so the time a heading prints can be pasted back |
| epoch milliseconds | `1758000000000` | the instant, 13 or more digits |
| mark name | `before`, `after-fix` | the newest mark with that name |
| `start` | `start` | the newest automatic start mark, of `--service` when one is given |
| `now` | `now` | now; the default for `until` |

A `since` that resolves to a moment after `until` is an error, and so is a mistyped duration such as `5min`, `1w` or `1h30m` (exit 2); a mark name that matches no mark is a not-found naming it.

## Exit codes

| Code | Meaning |
|---|---|
| `0` | success, and `check` passed |
| `1` | `check` failed |
| `2` | usage or connection error |
| `3` | `check` had no request to judge |
| `4` | not found: a trace id, a mark name, a finding id to `ack` or `resolve` that no finding has, a finding id to `unack` or `unresolve` |

A trace id that matches nothing prints `spider-sense: No such trace: <id>` on stderr and exits `4`, whether the answer came over HTTP or from the file; a mark name that matches no mark does the same, naming the mark, and so does `unack` with `spider-sense: No such acknowledgement: <id>`, and `unresolve` with `spider-sense: No such resolution: <id>`.
A word that cannot be a trace id, which is at most 32 hex digits, gets the same line and exit code before any server or file is asked.

## The direct-file fallback

When a Spider Sense answers at `--url`, the CLI fetches `format=text` and prints the body; it renders nothing itself, so the numbers are the numbers the UI shows.
When none answers and no `--url` was named, it opens the database in process, runs the same queries through the same renderer, and says so on stderr:

```
(no Spider Sense at http://127.0.0.1:4000; reading /home/me/db/spider-sense/sense.mv.db directly)
```

That is what `AUTO_SERVER=TRUE` buys: the application has crashed, the UI went with it, and `findings --since=start` still answers.
A `--url` that was named is a statement that there is a server there, so nothing answering it is `spider-sense: no Spider Sense at <url> (…); if the application stopped, read its database with --db=<path>` and exit `2` rather than a silent fall back to a file that may hold a different application.
A server that answers with an error that is not Spider Sense's `{"error": "…"}` alone, such as an HTML page or a Spring application's JSON error, is nothing answering too: `spider-sense: no Spider Sense at http://127.0.0.1:8082 (HTTP 404 for /api/status); is that the application's port?`.
So is a success that is not Spider Sense's, such as a redirect or a frontend dev server's `index.html` answered with `200`, so the wrong port never prints a page as the answer or passes a `check`.
A `--url` without a scheme, such as `127.0.0.1:4001`, is read as `http://127.0.0.1:4001`.
`--db=<path or jdbc url>` is the opposite statement, about where to read, and goes straight to the file without asking any server.

In that path the thresholds are the defaults or whatever `--slow.request.ms`, `--slow.query.ms` and `--app.packages` say.
The file must exist and carry this version's schema: the CLI never creates a database and never upgrades one, because `AUTO_SERVER=TRUE` may have joined the database of an older Spider Sense that is still running, and recreating the tables would empty it under that server.
A missing file is exit `2` and, on stderr:

```
spider-sense: no Spider Sense database at /home/me/db/spider-sense/sense.mv.db; start an application with -javaagent:spider-sense.jar first
```

A file of another schema version is refused the same way, with exit `2` and a message naming both versions.
A file that holds tables but no Spider Sense schema, such as the application's own database named by a mistaken `--db`, is refused as well, with exit `2` and `spider-sense: the database holds tables but no Spider Sense schema; point --db at the file an application under the agent or the standalone server writes`.

## MCP over stdio

`mcp` is the same eight answers spoken as the Model Context Protocol, for a host that cannot run a command at all.
You have a shell, so this is not your interface: use the commands above, and reach for `mcp` only when the user asks how to wire Spider Sense into Claude Desktop, an IDE chat panel or another host without one.

```
java -jar spider-sense.jar mcp [--url=<base url>] [--db=<path or jdbc url>]
```

It reads newline-delimited JSON-RPC on stdin and writes it on stdout, nothing else on stdout, and ends at end of input.
`initialize`, `ping` and `tools/list` are answered in the process; a tool call goes to the Spider Sense at `--url` when one answers and to the H2 file when none does, exactly as every command here decides it, so MCP still answers after the application has crashed.
The tools are `findings`, `trace`, `mark`, `resolve`, `compare`, `check`, `sql` and `status`, their arguments are the options of the same name, and each answers the same Markdown the matching command prints over the same window.

`java -jar spider-sense.jar init --mcp` writes that server into the project's `.mcp.json` as `mcpServers.spider-sense`, keeping every other entry, and prints a last line saying so; it then installs no skill, removes the skills an earlier `init` installed, and writes a block that names the tools instead of the CLI, because the host is to use one or the other, and `init` without `--mcp` removes that server; a host that reaches a running Spider Sense over HTTP instead is configured by hand with `{"type": "http", "url": "http://127.0.0.1:4000/mcp"}`.
Do not enable both the CLI and MCP in one host: two tools that give the same answer make the model choose between them and cost the schema twice.

## Text rendering conventions

Every answer follows the same rules, so the output is small, stable and diffable.

- The first line is a heading naming what it is and the window, in ISO-8601 with the local offset; the range is rounded to the second and written in its largest units (`6s`, `2m 30s`, `15m`, `2h`), never in milliseconds.
- Lists are Markdown tables, and ids are complete: a trace id is 32 hex characters, an endpoint, query or error id 12, because they are passed back.
- A trace and `logs` are lines rather than a table, and `status` and `mark` answer in their own shape.
- Durations are milliseconds with one decimal and a thousands separator (`1,532.4 ms`), counts are integers, rates are percentages with one decimal, an Apdex is a score with three decimals.
- A cell with nothing in it is `—`, and in `compare` the two sides of a row share one cell, `before → after`.
- A control character in what the application recorded, such as an ESC or a BEL, is written as its escape (`\u001b`), so an answer never drives the terminal.
- A statement is cut at 200 characters with `…`; `--full` keeps it whole.
- Nothing in the body depends on when it was rendered, only on the window; `now` appears only in the heading.
- An empty result says what was looked for and where, and, when there was no request at all, how to send some.

## Examples

Everything below is the real output of one session against the `spring-orders` example application, in the order the commands were run.
That Spider Sense was on another port, so each command also carried `--url=http://127.0.0.1:4100`, which is left out here.

### `status`

```
$ java -jar spider-sense.jar status
# status

| field | value |
| --- | --- |
| name | Spider Sense 0.1.0 |
| mode | agent |
| endpoint | http://127.0.0.1:4100 |
| started | 2026-09-17T08:19:14.060+09:00 |
| embedded service | spring-orders |
| thresholds | slow request 500 ms, slow query 100 ms |
| ignore | /actuator/**, /health, /healthz, /livez, /readyz |
| retention | 24 hours, 1000000 spans |
| database | /home/me/db/spider-sense/sense.mv.db |
| database size | 110395392 bytes |
| dropped spans | 0 |
| spans | 51785 |
| traces | 51257 |
| logs | 66 |
| metric series | 67 |
| services | 1 (spring-orders) |
| oldest span | 2026-09-17T08:14:07.250+09:00 |
```

### `mark`

```
$ java -jar spider-sense.jar mark before
mark before at 2026-09-17T08:19:28.122+09:00
```

A note is kept with the moment, and the mark names the service when one was given.

```
$ java -jar spider-sense.jar mark after --note="after the fix"
mark after at 2026-09-17T08:19:35.837+09:00 — after the fix
```

### `marks`

```
$ java -jar spider-sense.jar marks
# marks

| at | name | service | note |
| --- | --- | --- | --- |
| 2026-09-17T08:19:35.837+09:00 | after | — | after the fix |
| 2026-09-17T08:19:28.122+09:00 | before | — | — |
| 2026-09-17T08:19:16.727+09:00 | start | spring-orders | pid 178056 instance 5c1e9a52-3f0d-4b8e-a7c4-0e6b2d9f8a13 |
| 2026-09-17T08:16:42.507+09:00 | file-mode | — | — |
| 2026-09-17T08:15:38.928+09:00 | after | — | — |
| 2026-09-17T08:14:20.087+09:00 | before | — | — |
| 2026-09-17T08:14:06.284+09:00 | start | spring-orders | pid 170140 instance 9e2f47b0-61ac-4d35-8b0e-c3a5f1d7e264 |
```

The newest 50, newest first; a `start` mark with a `pid` note is the one the writer records by itself whenever a service restarts, so `--since=start` needs no cooperation from anyone.

### `findings`

```
$ java -jar spider-sense.jar findings --since=before
# findings  2026-09-17T08:19:28.122+09:00 → 08:19:34  (6s, all services, 21 requests)

| # | severity | state | kind | id | service | title |
| --- | --- | --- | --- | --- | --- | --- |
| 1 | high | new | error | error:eecf9878a68f | spring-orders | IllegalStateException in GET /api/flaky |
| 2 | medium | new | n-plus-one | n-plus-one:4c5f46be8bc5 | spring-orders | GET /api/orders/{id}/enriched runs SELECT product 5 times per request |
| 3 | medium | new | n-plus-one | n-plus-one:e6d97708ab26 | spring-orders | GET /api/orders/{id} runs SELECT product 5 times per request |
| 4 | medium | new | slow-query | slow-query:6b3aae6f9bef | spring-orders | SELECT p.id AS product_id, p.sku AS sku, p.name AS name, SUM… is slow: p95 269.7 ms in GET /api/reports/revenue |
| 5 | medium | new | slow-query | slow-query:aae3ff87821a | spring-orders | SELECT o.status AS status, CAST(o.created_at AS DATE) AS ord… is slow: p95 200.2 ms in GET /api/reports/revenue |
| 6 | medium | new | slow-endpoint | slow-endpoint:786b594455d0 | spring-orders | GET /api/reports/revenue is slow |

1. error:eecf9878a68f — 1 occurrence in GET /api/flaky; Payment gateway timeout
   count 1, firstSeen 2026-09-17T08:19:28.962+09:00, lastSeen 2026-09-17T08:19:28.962+09:00, type java.lang.IllegalStateException, message Payment gateway timeout, endpoints [name GET /api/flaky count 1]
   orders.web.MiscController.flaky(MiscController.java:24)
   traces: 5e6769395a77c8f192949af91cbdedf2

2. n-plus-one:4c5f46be8bc5 — 1 of 3 requests repeated it; 5 times; 0.4 ms per request in that statement
   requests 3, affected 1, medianRepeats 5, maxRepeats 5, msPerRequest 0.4
   select p1_0.id,p1_0.name,p1_0.price,p1_0.sku from product p1_0 where p1_0.id=?
   traces: e7cfa77cb4c9135b623a04e470ef58d0

3. n-plus-one:e6d97708ab26 — 1 of 3 requests repeated it; 5 times; 0.8 ms per request in that statement
   requests 3, affected 1, medianRepeats 5, maxRepeats 5, msPerRequest 0.8
   select p1_0.id,p1_0.name,p1_0.price,p1_0.sku from product p1_0 where p1_0.id=?
   traces: 0936e867b3ba9250964b7efa08029ee4

4. slow-query:6b3aae6f9bef — p95 269.7 ms over 3 calls, 3 of them over 100 ms; 782.8 ms in total
   calls 3, slowCalls 3, p50Ms 266.6, p95Ms 269.7, maxMs 269.7, totalMs 782.8, callers [endpoint GET /api/reports/revenue service spring-orders calls 3]
   SELECT p.id AS product_id, p.sku AS sku, p.name AS name, SUM(l.quantity) AS quantity, SUM(l.quantity * l.unit_price) AS revenue FROM order_line l JOIN product p ON p.id = l.product_id JOIN orders o ON…
   traces: 42800a1fc7ca5ee2dec08f804cef8be6 a86465f5a9242ac8496577740771fcb7 cbc8be4f6ec5a1c033e57cbb7f269bd5

5. slow-query:aae3ff87821a — p95 200.2 ms over 3 calls, 3 of them over 100 ms; 476.6 ms in total
   calls 3, slowCalls 3, p50Ms 141.3, p95Ms 200.2, maxMs 200.2, totalMs 476.6, callers [endpoint GET /api/reports/revenue service spring-orders calls 3]
   SELECT o.status AS status, CAST(o.created_at AS DATE) AS order_day, SUM(o.total) AS revenue, COUNT(DISTINCT o.id) AS order_count, SUM(l.quantity) AS item_count FROM orders o JOIN order_line l ON l.ord…
   traces: 42800a1fc7ca5ee2dec08f804cef8be6 a86465f5a9242ac8496577740771fcb7 cbc8be4f6ec5a1c033e57cbb7f269bd5

6. slow-endpoint:786b594455d0 — p95 549.8 ms over 3 calls; 2.0 database calls and 419.8 ms per request, 93.0% of the time
   calls 3, p50Ms 411.5, p95Ms 549.8, maxMs 549.8, totalMs 1,354.9, apdex 0.833, dbCallsPerRequest 2.0, dbMsPerRequest 419.8, dbShare 93.0%
   traces: 42800a1fc7ca5ee2dec08f804cef8be6 a86465f5a9242ac8496577740771fcb7 cbc8be4f6ec5a1c033e57cbb7f269bd5
```

When the limit cut the list, a line under the heading says how many there are and how to see the rest, `20 of 54 findings; --limit=54 shows them all`; no such line means the table holds every finding of the window.

The table is the answer and the blocks under it are the evidence, one per row in the same order: the `why` sentence after the id, then the `numbers`, then the statement when the finding has one, then the application frames when any are known, then the trace ids.

The run above was made outside the example's repository, so its frame carries no suspect-change line.
Run where the frame's file is, inside a repository, the CLI adds one under each frame that resolves:

```
   orders.web.MiscController.flaky(MiscController.java:24)
     examples/spring-orders/src/main/java/orders/web/MiscController.java:24 — changed in 4743e1d (2 hours ago): Add a flaky endpoint to the example
```

The path is the frame's file relative to the working directory, then its line.
`uncommitted` after it means the file is in `git diff`, staged or not, or is untracked; `changed in` names the commit `git blame` gives for that line, its age and its subject; the path alone means git had nothing to say about the line.
The frame resolves under `spidersense.source.dirs`, by default `src/main/java` and `src/main/kotlin` of the working directory and of each immediate subdirectory, and failing that among the repository's own files by its package path (`git ls-files`), which reaches a module one directory deeper.
When no frame resolves at all, one line on stderr names `-Dspidersense.source.dirs`.
It is the one line of any answer the CLI adds itself, so the HTTP API and MCP never carry it; `--no-git` and `--json` leave it out.

### `trace <traceId>`

```
$ java -jar spider-sense.jar trace 5e6769395a77c8f192949af91cbdedf2
# trace 5e6769395a77c8f192949af91cbdedf2  2026-09-17T08:19:28.962+09:00  22.0 ms  spring-orders  1 span, 0 db, 1 error

offset     duration  span
0.0 ms     22.0 ms   SERVER spring-orders GET /api/flaky → 500  [error]
                       exception IllegalStateException: Payment gateway timeout
                       orders.web.MiscController.flaky(MiscController.java:24)

logs (2)
08:19:28.963  WARN   orders.web.MiscController  Flaky endpoint failing this time: payment gateway timeout
08:19:28.965  ERROR  org.apache.catalina.core.ContainerBase.[Tomcat].[localhost].[/].[dispatcherServlet]  Servlet.service() for servlet [dispatcherServlet] in context with path [] threw exception [Request processing failed: java.lang.IllegalStateException: Payment gateway timeout] with root cause
```

An error span carries its exception and the application frames underneath, and the trace's log lines follow, oldest first.

A trace with a collapsed group and calls out of the service:

```
$ java -jar spider-sense.jar trace e7cfa77cb4c9135b623a04e470ef58d0
# trace e7cfa77cb4c9135b623a04e470ef58d0  2026-09-17T08:19:28.782+09:00  174.5 ms  spring-orders  15 spans, 8 db, 0 errors

offset     duration  span
0.0 ms     174.5 ms  SERVER spring-orders GET /api/orders/{id}/enriched → 200
3.6 ms     2.0 ms      INTERNAL OrderRepository.findById
3.9 ms     1.5 ms        INTERNAL Session.find orders.domain.Order
4.5 ms     0.2 ms          db SELECT orders
6.0 ms     0.2 ms      db SELECT order_line
7.3 ms     0.4 ms      db SELECT product  × 5, 0.1 ms avg, 0.4 ms total
                         select p1_0.id,p1_0.name,p1_0.price,p1_0.sku from product p1_0 where p1_0.id=?
9.0 ms     0.0 ms      db SELECT customer
9.3 ms     0.1 ms      INTERNAL Transaction.commit
42.4 ms    89.6 ms     CLIENT GET http://localhost:8081/api/books/106 → 200
162.5 ms   2.5 ms      CLIENT GET http://localhost:8081/api/books/49 → 200
165.9 ms   1.5 ms      CLIENT GET http://localhost:8081/api/books/64 → 200
```

Two spaces of indentation per depth, the service named only where it changes from the parent, consecutive identical siblings collapsed after the third into `× n` with the average and the total, and the statement of a slow or collapsed database span on the line below it.
A failed or slow span is never collapsed into repeats that are neither: it keeps its own line, with its exception or its statement under it.
`--full` expands the group and keeps the statements whole.

### `traces`

```
$ java -jar spider-sense.jar traces --since=before --limit=5
# traces  2026-09-17T08:19:28.122+09:00 → 08:19:35  (8s, all services, 21 requests)

5 of 21 traces, newest first

| start | duration | trace | root | service | spans | db | errors | status |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 08:19:29.969 | 3.5 ms | b02e7baec05adb0651ad0671066bb4e0 | POST /api/orders/{id}/pay | spring-orders | 4 | 1 | 0 | 404 |
| 08:19:29.960 | 3.0 ms | 3fde475ce08a20f45944dd769739de28 | GET /api/customers/search | spring-orders | 5 | 1 | 0 | 200 |
| 08:19:29.956 | 0.7 ms | ce13899741ff879e1c559a8f1fa3a947 | GET /api/flaky | spring-orders | 1 | 0 | 0 | 200 |
| 08:19:29.939 | 12.6 ms | 739be08737bae7de506fdb0a8da510f8 | GET /api/orders/{id}/enriched | spring-orders | 13 | 6 | 0 | 200 |
| 08:19:29.928 | 8.3 ms | e81b89edfc36cdee67000892660e3a18 | GET /api/orders/{id} | spring-orders | 10 | 6 | 0 | 200 |
```

### `endpoints`

```
$ java -jar spider-sense.jar endpoints --since=before
# endpoints  2026-09-17T08:19:28.122+09:00 → 08:19:34  (7s, all services, 21 requests)

| endpoint | id | service | calls | errors | p50 | p95 | max | total | apdex |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| GET /api/reports/revenue | 7342d163d1ee | spring-orders | 3 | 0 | 411.5 ms | 549.8 ms | 549.8 ms | 1,354.9 ms | 0.833 |
| GET /api/orders/{id}/enriched | 8c62f8d5090d | spring-orders | 3 | 0 | 12.6 ms | 174.5 ms | 174.5 ms | 195.7 ms | 1.000 |
| GET /api/orders/{id} | 264871b2ef8c | spring-orders | 3 | 0 | 8.3 ms | 66.5 ms | 66.5 ms | 78.9 ms | 1.000 |
| GET /api/customers/search | cf03d98e70da | spring-orders | 3 | 0 | 6.9 ms | 29.6 ms | 29.6 ms | 39.5 ms | 1.000 |
| GET /api/flaky | 40e6cdb7cd69 | spring-orders | 3 | 1 | 2.8 ms | 22.0 ms | 22.0 ms | 25.5 ms | 0.667 |
| POST /api/orders/{id}/pay | 48e41c5bc06c | spring-orders | 3 | 0 | 3.6 ms | 8.6 ms | 8.6 ms | 15.7 ms | 1.000 |
| GET / | a239b7c70ac8 | spring-orders | 3 | 0 | 1.3 ms | 5.2 ms | 5.2 ms | 7.3 ms | 1.000 |
```

### `queries`

```
$ java -jar spider-sense.jar queries --since=before --limit=5
# queries  2026-09-17T08:19:28.122+09:00 → 08:19:35  (7s, all services, 21 requests)

| id | service | calls | slow | p50 | p95 | max | total | callers | unindexed | statement |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| e0e233d8ad75 | spring-orders | 3 | 3 | 266.6 ms | 269.7 ms | 269.7 ms | 782.8 ms | GET /api/reports/revenue ×3 | — | SELECT p.id AS product_id, p.sku AS sku, p.name AS name, SUM(l.quantity) AS quantity, SUM(l.quantity * l.unit_price) AS revenue FROM order_line l JOIN product p ON p.id = l.product_id JOIN orders o ON… |
| 4080653c9caa | spring-orders | 3 | 3 | 141.3 ms | 200.2 ms | 200.2 ms | 476.6 ms | GET /api/reports/revenue ×3 | — | SELECT o.status AS status, CAST(o.created_at AS DATE) AS order_day, SUM(o.total) AS revenue, COUNT(DISTINCT o.id) AS order_count, SUM(l.quantity) AS item_count FROM orders o JOIN order_line l ON l.ord… |
| a2ef3cae1e22 | spring-orders | 3 | 0 | 1.0 ms | 1.4 ms | 1.4 ms | 2.8 ms | GET /api/customers/search ×3 | — | select c1_0.id,c1_0.email,c1_0.name from customer c1_0 where lower(c1_0.name) like (?\|\|?\|\|?) escape ? order by c1_0.id fetch first ? rows only |
| 14eb3eff12dc | spring-orders | 22 | 0 | 0.1 ms | 0.2 ms | 0.2 ms | 2.0 ms | GET /api/orders/{id} ×11; GET /api/orders/{id}/enriched ×11 | — | select p1_0.id,p1_0.name,p1_0.price,p1_0.sku from product p1_0 where p1_0.id=? |
| 62fb3169834e | spring-orders | 9 | 0 | 0.2 ms | 0.3 ms | 0.3 ms | 1.7 ms | GET /api/orders/{id} ×3; GET /api/orders/{id}/enriched ×3; POST /api/orders/{id}/pay ×3 | — | select o1_0.id,o1_0.created_at,o1_0.customer_id,o1_0.status,o1_0.total from orders o1_0 where o1_0.id=? |
```

`unindexed` is the statement's predicate columns that no index of their table serves, from the schema block ([findings.md](findings.md)): `none` when every predicate is served, and `—` when there is no block, as in the run above.

### `errors`

```
$ java -jar spider-sense.jar errors --since=before
# errors  2026-09-17T08:19:28.122+09:00 → 08:19:35  (7s, all services, 21 requests)

| id | service | type | message | target | count | first | last | endpoints |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 458522ccda9f | spring-orders | java.lang.IllegalStateException | Payment gateway timeout | — | 1 | 08:19:28.962 | 08:19:28.962 | GET /api/flaky ×1 |

458522ccda9f — trace 5e6769395a77c8f192949af91cbdedf2
   orders.web.MiscController.flaky(MiscController.java:24)
```

Each group whose sample stack trace has application frames gets a block naming one trace and those frames.
`target` is the outbound HTTP call the group's occurrences mostly are, which is what says what failed when its `type` is a status and it has no `message`, and `—` for any other group.

### `logs`

```
$ java -jar spider-sense.jar logs --since=before --limit=3
# logs  2026-09-17T08:19:28.122+09:00 → 08:19:35  (8s, all services)

3 of 5 lines, newest first

08:19:29.922  INFO   orders.service.OrderService  Revenue report over 90 days: 244 groups, 10 top products, 391 ms  trace cbc8be4f6ec5a1c033e57cbb7f269bd5
08:19:29.459  INFO   orders.service.OrderService  Revenue report over 90 days: 244 groups, 10 top products, 408 ms  trace a86465f5a9242ac8496577740771fcb7
08:19:28.965  ERROR  org.apache.catalina.core.ContainerBase.[Tomcat].[localhost].[/].[dispatcherServlet]  Servlet.service() for servlet [dispatcherServlet] in context with path [] threw exception [Request processing failed: java.lang.IllegalStateException: Payment gateway timeout] with root cause  trace 5e6769395a77c8f192949af91cbdedf2
```

The count line says how many were printed of how many matched the window (`3 of 5 lines`), newest first; `traces` says the same about its page.

### `compare`

```
$ java -jar spider-sense.jar compare --before=before --after=after
# compare  2026-09-17T08:19:28.122+09:00 → 08:19:35  vs  2026-09-17T08:19:35.837+09:00 → 08:19:45  (all services)

| totals | before | after |
| --- | --- | --- |
| requests | 21 | 12 |
| errors | 1 | 1 |
| p95 | 411.5 ms | 1,201.7 ms |
| apdex | 0.929 | 0.792 |

## endpoints

| verdict | endpoint | id | calls | errors | p95 | db/req | db ms/req |
| --- | --- | --- | --- | --- | --- | --- | --- |
| new | GET /api/slow | 7c7ff534a0ec | — → 3 | — → 0 | — → 1,202.5 ms | — → 0.0 | — → 0.0 ms |
| better | GET /api/reports/revenue | 7342d163d1ee | 3 → 3 | 0 → 0 | 549.8 ms → 417.1 ms | 2.0 → 2.0 | 419.8 ms → 383.6 ms |
| better | GET /api/orders/{id} | 264871b2ef8c | 3 → 3 | 0 → 0 | 66.5 ms → 7.6 ms | 6.7 → 6.7 | 1.0 ms → 0.5 ms |
| better | GET /api/flaky | 40e6cdb7cd69 | 3 → 3 | 1 → 1 | 22.0 ms → 2.1 ms | 0.0 → 0.0 | 0.0 ms → 0.0 ms |
| gone | GET /api/orders/{id}/enriched | 8c62f8d5090d | 3 → — | 0 → — | 174.5 ms → — | 6.7 → — | 0.5 ms → — |
| gone | GET /api/customers/search | cf03d98e70da | 3 → — | 0 → — | 29.6 ms → — | 1.0 → — | 0.9 ms → — |
| gone | POST /api/orders/{id}/pay | 48e41c5bc06c | 3 → — | 0 → — | 8.6 ms → — | 1.0 → — | 0.2 ms → — |
| gone | GET / | a239b7c70ac8 | 3 → — | 0 → — | 5.2 ms → — | 0.0 → — | 0.0 ms → — |

## queries

| verdict | id | calls | calls/req | p95 | total | statement |
| --- | --- | --- | --- | --- | --- | --- |
| same | e0e233d8ad75 | 3 → 3 | 0.1 → 0.3 | 269.7 ms → 247.1 ms | 782.8 ms → 698.9 ms | SELECT p.id AS product_id, p.sku AS sku, p.name AS name, SUM(l.quantity) AS quantity, SUM(l.quantity * l.unit_price) AS revenue FROM order_line l JOIN product p ON p.id = l.product_id JOIN orders o ON… |
| same | 4080653c9caa | 3 → 3 | 0.1 → 0.3 | 200.2 ms → 164.5 ms | 476.6 ms → 451.9 ms | SELECT o.status AS status, CAST(o.created_at AS DATE) AS order_day, SUM(o.total) AS revenue, COUNT(DISTINCT o.id) AS order_count, SUM(l.quantity) AS item_count FROM orders o JOIN order_line l ON l.ord… |
| same | 14eb3eff12dc | 22 → 11 | 1.0 → 0.9 | 0.2 ms → 0.1 ms | 2.0 ms → 0.5 ms | select p1_0.id,p1_0.name,p1_0.price,p1_0.sku from product p1_0 where p1_0.id=? |
| same | 62fb3169834e | 9 → 3 | 0.4 → 0.3 | 0.3 ms → 0.2 ms | 1.7 ms → 0.3 ms | select o1_0.id,o1_0.created_at,o1_0.customer_id,o1_0.status,o1_0.total from orders o1_0 where o1_0.id=? |
| same | 6ece3eeacddc | 6 → 3 | 0.3 → 0.3 | 0.4 ms → 0.2 ms | 1.0 ms → 0.4 ms | select l1_0.order_id,l1_0.id,l1_0.product_id,l1_0.quantity,l1_0.unit_price from order_line l1_0 where l1_0.order_id=? |
| same | a3b4c9a4fdef | 6 → 3 | 0.3 → 0.3 | 0.2 ms → 0.1 ms | 0.6 ms → 0.2 ms | select c1_0.id,c1_0.email,c1_0.name from customer c1_0 where c1_0.id=? |
| gone | a2ef3cae1e22 | 3 → — | 0.1 → — | 1.4 ms → — | 2.8 ms → — | select c1_0.id,c1_0.email,c1_0.name from customer c1_0 where lower(c1_0.name) like (?\|\|?\|\|?) escape ? order by c1_0.id fetch first ? rows only |

## errors

| verdict | id | type | message | target | before | after |
| --- | --- | --- | --- | --- | --- | --- |
| same | 458522ccda9f | java.lang.IllegalStateException | Payment gateway timeout | — | 1 | 1 |
```

Each row's verdict comes first and the worst rows come first, so the top of each table is the answer.
An error's `target` is the outbound HTTP call the group's occurrences mostly are, which is what says what failed when its `type` is a status and it has no `message`.

### `check`

```
$ java -jar spider-sense.jar check --since=before
# check  fail  2026-09-17T08:19:28.122+09:00 → 08:19:45  (17s, all services, 33 requests)

| rule | limit | actual | verdict | detail |
| --- | --- | --- | --- | --- |
| maxP95Ms | 500 | 1,202.5 | fail | GET /api/slow p95 1,202.5 ms over 3 calls |
| maxErrors | 0 | 2 | fail | 2 occurrences: IllegalStateException in GET /api/flaky ×2 |
| maxNPlusOne | 0 | 2 | fail | 2 findings: GET /api/orders/{id} runs SELECT product 5 times per request |
| maxRegressions | 0 | 0 | pass | no resolved finding came back |

$ echo $?
1
```

With no rule given the defaults are `--max-errors=0`, `--max-n-plus-one=0`, `--max-regressions=0` and `--max-p95-ms=<slow.request.ms>`.
Named rules replace them, and every rule named is evaluated:

```
$ java -jar spider-sense.jar check --since=after --max-queries-per-request=3 --min-apdex=0.9
# check  fail  2026-09-17T08:19:35.837+09:00 → 08:19:45  (10s, all services, 12 requests)

| rule | limit | actual | verdict | detail |
| --- | --- | --- | --- | --- |
| maxQueriesPerRequest | 3 | 6.7 | fail | GET /api/orders/{id} runs 6.7 database calls per request |
| minApdex | 0.900 | 0.792 | fail | Apdex 0.792 over 12 requests |

$ echo $?
1
```

Rules and the value each one measures:

| Rule | Actual value |
|---|---|
| `--max-p95-ms` | the highest p95 of any endpoint in scope |
| `--max-errors` | error groups' occurrences summed |
| `--max-error-rate` | failed entry spans over entry spans |
| `--max-queries-per-request` | database spans per entry span, the highest of any endpoint |
| `--max-slow-queries` | query calls over `slow.query.ms`, an ignored endpoint's trace left out; with `--endpoint`, the ones that endpoint's own requests made |
| `--max-n-plus-one` | `n-plus-one` and `n-plus-one-http` findings |
| `--max-log-errors` | `log-error` findings' uncovered records summed |
| `--max-regressions` | `regression` findings: resolved findings that came back; `0` in the default set |
| `--min-apdex` | the Apdex over the scope |

`--endpoint=` narrows the scope to one endpoint, by `endpointId` or by name (`GET /api/orders/{id}`), and the heading names it.
A name that endpoints of several services share is a usage error (exit 2) without `--service`; the message lists each service with its endpoint's id.

### `help`

```
$ java -jar spider-sense.jar help
Spider Sense: ask a running Spider Sense, or the database file, from the terminal.

  java -jar spider-sense.jar <command> [arguments] [options]

Commands:
  status                       what is running, where the database is, how much it holds
  findings [--hide-acked] [--no-git]
                               the findings of the window; under each code frame,
                               the suspect change git names (uncommitted, or the
                               commit that last changed the line)
  ack <finding id> [--note=<text>]
                               accepts a known finding, so it is ranked last
  unack <finding id>           withdraws that acknowledgement
  resolve <finding id> [--note=<text>]
                               marks a finding fixed; if it comes back it is a
                               regression, ranked first
  unresolve <finding id>       withdraws that resolution
  trace <traceId> [--full] [--diff=<traceId>]
                               one trace as a tree, or two aligned
  tail [--kind=slow-request|slow-query|error] [--service=<name>]
       [--until-traces=<n>] [--timeout=<duration>]
                               tingles as they arrive, one line each
  traces [--status=error|ok] [--min-ms=<n>] [--q=<text>] [--limit=20]
                               the newest traces
  endpoints                    the endpoints of the window
  queries                      the database statements of the window
  errors                       the errors of the window
  logs [--severity=<level>] [--q=<text>] [--trace=<traceId>]
                               log lines; --severity is the lowest level shown:
                               TRACE, DEBUG, INFO, WARN, ERROR or FATAL
  mark <name> [--note=<text>]  records a mark now
  marks                        lists marks
  compare --before=<selector> --after=<selector> [--until=<selector>]
                               the two windows side by side
  check [--max-p95-ms=] [--max-errors=] [--max-error-rate=]
        [--max-queries-per-request=] [--max-slow-queries=]
        [--max-n-plus-one=] [--max-log-errors=] [--max-regressions=]
        [--min-apdex=] [--endpoint=]
                               pass or fail, in the exit code
  sql "<statement>" [--limit=200]
                               read-only SQL over the store (SELECT only)
  export [--out=<file>]        the window as one JSON document, to the file or to
                               stdout; a name ending in .gz is gzipped
  import <file>                that document back into the store, and one line
                               saying what arrived
  init [--dir=<project dir>] [--jar=<path>] [--url=<base url>] [--gradle]
       [--no-skill] [--mcp]
                               writes the Spider Sense block into the project's
                               CLAUDE.md or AGENTS.md and installs the skills into
                               .claude/skills/; --mcp writes the stdio MCP server
                               into .mcp.json instead of the skills
  mcp                          the MCP server over stdio, for a host with no shell;
                               takes --url and --db and nothing else
  help [<command>]             this table, or what one command takes, which
                               <command> --help prints too
  version                      the version of this jar, as --version prints it

Common options:
  --since=<selector>   default 15m
  --until=<selector>   default now
  --service=<name>     one service
  --limit=<n>          how many rows, at least 1; the default and the cap:
                       findings 20/100, traces 20/1000, queries 100/1000,
                       errors 100/1000, logs 200/5000, marks 50/500,
                       sql 200/5000
  --url=<base url>     default http://127.0.0.1:4000, or SPIDERSENSE_URL, or what
                       spider-sense.properties in the working directory implies
  --db=<path or jdbc url>   read the database directly, without asking any server
  --json               the JSON of the HTTP API instead of the text
  --full               whole statements, every repeated span
  --hide-acked         findings only: leave acknowledged findings out
  --no-git             findings only: no suspect-change line under the code frames

A selector is a duration (30s, 5m, 2h, 1d), a date-time (2026-10-08T05:50:00,
with or without an offset), epoch milliseconds, a mark name, start (the newest
automatic start mark) or now.

With no --url and nothing listening, the database file is read in process; the
thresholds are then --slow.request.ms, --slow.query.ms and --app.packages, since
no server is there to ask.

Exit codes: 0 success, 1 check failed, 2 usage or connection error,
3 check had no request to judge, 4 not found (a trace id, a mark name,
a finding id to ack, resolve, unack or unresolve).
```

`help <command>`, `<command> --help` and `<command> -h` print one command's block: its entry of the table, then every option it takes, its own first and the common ones after them.

```
$ java -jar spider-sense.jar mark --help
mark <name> [--note=<text>]  records a mark now

Options: --note=<text> --service=<name>
Common options: --url=<base url> --json --db=<path or jdbc url>
                --slow.request.ms=<ms> --slow.query.ms=<ms>
                --app.packages=<packages>

java -jar spider-sense.jar help lists every command, the selector forms and the
exit codes.
```

A usage error is two lines on stderr and exit `2`: what is wrong, and which help to read.
A command or an option within two edits of a known one gets a `did you mean …?`:

```
$ java -jar spider-sense.jar findings --sinse=5m
spider-sense: unknown option for findings: --sinse; did you mean --since?
see: java -jar spider-sense.jar findings --help
```
