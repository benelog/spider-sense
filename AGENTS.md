# Spider Sense

A local-development observability tool: one jar, `-javaagent`, OpenTelemetry-native, UI built with Spider Silk.
The manual under `manual/modules/ROOT/pages/` is the specification: read the pages that cover a change before making it, and a change to behaviour is a change to them first.
The ones to know are `design.adoc` (architecture and decisions), `storage.adoc` (the H2 schema, writer, queries, retention), `api.adoc` (the JSON contract between server and UI), `ui.adoc` and `pages.adoc` (layout, look and feel, the pages), `findings.adoc`, `marks-and-compare.adoc`, `check.adoc`, `cli.adoc`, `mcp.adoc` and `agent-skill.adoc` (what AI agents use: findings, marks, compare, check, the text renderings, the CLI and the skill), and `gradle-plugin.adoc` and `maven.adoc` (the build tools).

## Modules

| Module | What it is |
|---|---|
| `spider-sense-server` | Spider Silk app: OTLP/HTTP receiver, in-memory store, JSON API, static UI under `src/main/resources/public`. Builds a fat jar (`shadowJar`). |
| `spider-sense-agent` | The launcher (`premain`/`main`, no dependencies) and the packaging task that assembles the single distributable jar: OpenTelemetry Java agent + launcher + nested server jar + nested extension jar. |
| `spider-sense-gradle-plugin` | An included build (`pluginManagement.includeBuild`), not a subproject: the Gradle plugin `net.benelog.spidersense` that puts `-javaagent` on `bootRun`/`run`, the `spiderSense` block, and the `spiderSense`/`spiderSenseInit`/`spiderSenseCheck` tasks (`gradle-plugin.adoc`). Published to Maven Central with the jar. |
| `spider-sense-extension` | The OpenTelemetry agent extension: `CallSiteSpanProcessor`, which records `code.stacktrace` on a slow query, the fifth repeat of a statement, a slow outbound call and the fifth repeat of an HTTP call; `SchemaLookupSampler`, which drops the spans of its own catalog lookups; and two instrumentation modules, `spider-sense-schema`, whose advice hands a slow statement to `IndexCatalog` to emit the tables' indexes, and `spider-sense-spider-silk`, which names a Spider Silk request after its route. Compiled `compileOnly` against the SDK and the agent's extension API, nested as `spider-sense/extension.jar`. |
| `examples/spring-orders` | Spring Boot + Spring Data JPA + H2 example app, calls silk-bookstore over HTTP (port 8082). |
| `examples/servlet-warehouse` | Jakarta Servlet on embedded Tomcat + Tomcat JDBC pool + H2 example app: servlet-mapping endpoints, a filter, an async servlet, Tomcat's error page (port 8083). |
| `examples/batch-worker` | A worker with no HTTP server: `@WithSpan` scheduled jobs over HikariCP + Logback + H2, for `slow-job`, `log-error`, `pool-exhausted`, `thread-growth`. |
| `examples/silk-bookstore` | Spider Silk + spring-jdbc + H2 example app with deliberately slow queries and endpoints (port 8081). |
| `examples/load-gen` | Traffic generator for the three web apps. |
| `skills/spider-sense` | The agent skill: how to run the loop (start under the agent, mark, exercise, findings, fix, compare, check) with references beside it. Both skills are linked from `.claude/skills/` and `.agents/skills/`, so Claude Code (`/spider-sense`) and Codex (`$spider-sense`) find them in this checkout. |
| `skills/spider-sense-sql-tuning` | The query-tuning agent skill: an index, a rewrite, a fetch join, a batch, each verified with `compare` and `check`. |

## Rules

- **Spider Silk principles apply to the server**: no reflection-based frameworks, no DI container, routes registered explicitly, JSON written with `Json`/`JsonWriter`, handlers are `WebRequest -> WebResponse`. The Spider Silk agent skill is at `../spider-silk/skills/spider-silk/SKILL.md` with references beside it; consult it before writing web code.
- **The launcher stays dependency-free and tiny.** Everything else lives in the nested server jar loaded by `SenseClassLoader`.
- **The jar holds three Java versions** (`design.adoc#java-versions`): `VersionGate`, the manifest's entry class, is compiled for Java 8, the launcher and the extension for Java 17, and only the nested server for 25.
  A JVM that cannot read the class `-javaagent` names aborts before `main`, so no Java 18+ feature or API goes into `spider-sense-agent` or `spider-sense-extension` main code.
- **Nothing in Spider Sense may prevent the monitored application from starting.** Every failure in `premain` is logged and swallowed.
- **Storage is H2 under `~/db/spider-sense/`** (`storage.adoc`), opened with `AUTO_SERVER=TRUE` so several processes share it and the data outlives the monitored application. Plain JDBC, no ORM; nothing else keeps state.
- **Every agent-facing answer comes from the same `Queries` as the UI**, and its text rendering is deterministic over the window (`cli.adoc`); the CLI never renders on its own, it prints what the server or the in-process renderer produced.
- **No frontend build.** Plain HTML/CSS/ES modules; the only vendored library is uPlot.
- Versions shared across modules are declared once in the root `build.gradle` `ext` block; the release version is `version` in `gradle.properties`, which the jar, the plugin, and the plugin's default jar version all read.
  The Gradle plugin is an included build and reads none of that block, so it repeats the Error Prone, NullAway, and JSpecify versions in its own `build.gradle`; a bump lands in both places.
- **Error Prone runs inside every javac, and NullAway with it on main code.** Every main package is `@NullMarked` (a `package-info.java` per package, and a new package gets one), so a null reaching a non-`@Nullable` type is a compile error; nullness is written with JSpecify's `@Nullable` (a type-use annotation: `@Nullable Foo`, `Foo @Nullable []`), on the compile class path only, so no jar ships it.
  A finding is fixed in the code; a suppression carries a comment saying why, and a check is disabled in a build file only when it misreads a convention the whole module follows (`InjectOnConstructorOfAbstractClass` on Gradle's managed types, in the plugin).
  Tests are exempt from NullAway (they pass null on purpose) but not from the other checks.
- **The plugin adds arguments, it never edits a task's own `jvmArgs`**, and every value in it is a lazy provider (configuration-cache safe); the examples apply it against the jar the build just made, never against Maven Central.
- Markdown is one sentence per line (as in Spider Silk), and so is the AsciiDoc under `manual/`.
- **The manual lives in `manual/`, as an Antora component, and is published at <https://spider-sense.benelog.net> by `.github/workflows/docs.yml`.**
  Pages are AsciiDoc under `manual/modules/ROOT/pages/`, one chapter per file, listed in `manual/modules/ROOT/nav.adoc`; a new chapter is a new page plus a `nav.adoc` entry under one of the existing groups.
  The manual is the one specification and the one user documentation; there is no separate spec to keep in step, so a change to behaviour and the page that describes it land in the same commit.
  The user-facing chapters come first in `nav.adoc`, and implementer-facing detail (the jar's layout, the extension, the schema, the JSON contract) goes into the Reference group.
  `manual/antora.yml` carries the version attributes (`project-version`, `otel-agent-version`, `spider-silk-version`) that every page reads; the release procedure updates them.
  `npm install && npm run docs` builds the site into `build/site`, and fails on a broken xref (`failure_level: warn`).
  The site lists versions: `main` is the unreleased manual, and every `docs/x.y.z` branch, cut by `scripts/docs-branch.sh` at release time, is a released one; the latest release answers at the site root with no version in its URL.
  The screenshots the README shows live in `manual/modules/ROOT/images/`, so the README and the manual share one copy.
  The prose rules are Spider Silk's `.claude/skills/doc-tone/SKILL.md`: lead with the conclusion, one idea per sentence, the register of a technical reference manual.
- Commit messages say what the change does, without conventional-commit prefixes and without issue references, in the subject or the body.
- When a commit resolves or advances a GitHub issue, the link goes the other way: after pushing, comment on the issue with the commit URL (`gh issue comment <n> --body "…"`), and close the issue from that comment when the work is complete.
- What an issue waits on is GitHub's "blocked by" relation as well as a sentence in its text, and an issue whose blocker is still open waits for it; the `issue-relations` skill under `.claude/skills/` (linked from `.agents/skills/`) says when and how.

## Build / run

```bash
./gradlew build                                   # every module, all tests
./gradlew :spider-sense-agent:senseJar            # the single jar: spider-sense-agent/build/libs/spider-sense-<version>.jar
java -jar spider-sense-agent/build/libs/spider-sense-<version>.jar findings --since=start   # the CLI (cli.adoc)
./gradlew :examples:spring-orders:bootRun          # the example under the Gradle plugin (gradle-plugin.adoc)
./gradlew publishToMavenLocal                     # the jar and the plugin into ~/.m2, for a project outside this repository
npm install && npm run docs                       # the manual as a site, into build/site
npm test                                          # the UI tests (node --test over spider-sense-server/src/test/js)
scripts/demo-shared.sh                            # one standalone Spider Sense (:4000) all four example apps forward to, plus the load generator
scripts/demo.sh                                   # each example app with its own embedded Spider Sense (:4000 to :4003)
scripts/screenshots.sh                            # the pictures under manual/modules/ROOT/images, from the shared demo (needs Playwright)
scripts/github-release.sh <version> notes.md      # the GitHub release of a pushed tag, with the jar attached (RELEASING.md)
```

A release follows `RELEASING.md`; the `release` skill under `.claude/skills/release/` (linked from `.agents/skills/`) runs it end to end, and it lives outside `skills/` because everything there is bundled into the jar for `init`.

Ports: silk-bookstore 8081 (embedded Spider Sense 4000), spring-orders 8082 (4001), servlet-warehouse 8083 (4002), batch-worker no HTTP port (4003); the shared standalone Spider Sense also uses 4000.
H2 files for the examples live under `~/db/spider-sense/`.
