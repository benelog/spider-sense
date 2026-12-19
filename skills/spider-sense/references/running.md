# Running an application under Spider Sense

Spider Sense is a `-javaagent`: it has to be on the JVM's command line when the application starts.
An application that is already running cannot be brought under it; restart it.
There is no supported way to attach later, and nothing else has to be installed — the jar carries the OpenTelemetry Java agent, the collector, the UI and the CLI.

## The jar

Look for it before building it, and where to look depends on the project.

- In a project `init` prepared, the Spider Sense block of `CLAUDE.md` or `AGENTS.md` names it: "the jar is at `…`".
- Under the Gradle plugin the build resolves the jar itself: `./gradlew bootRun` starts the application under it, and `./gradlew -q spiderSense --args="<command>"` replaces `java -jar "$SENSE" <command>` ([The Gradle plugin](#the-gradle-plugin)).
- Only inside the Spider Sense repository itself is it built, by `./gradlew :spider-sense-agent:senseJar`:

```bash
ls spider-sense-agent/build/libs/spider-sense-[0-9]*.jar   # in the Spider Sense repository
./gradlew :spider-sense-agent:senseJar                    # builds it if it is not there
```

Anywhere else, ask the user where the jar is; a project with none downloads it from the latest release on GitHub, <https://github.com/benelog/spider-sense/releases/latest>, where every release carries `spider-sense-<version>.jar`, as the manual's Installation chapter describes:

```bash
curl -fLO https://github.com/benelog/spider-sense/releases/download/v1.0.0/spider-sense-1.0.0.jar
SENSE="$PWD/spider-sense-1.0.0.jar"
```

The single distributable jar is `spider-sense-<version>.jar`; the `spider-sense-agent-<version>.jar` beside it is the launcher alone, a build artifact, not the one to use.
Keep the absolute path in a variable, because every command below wants it:

```bash
SENSE="$PWD/spider-sense-agent/build/libs/spider-sense-1.0.0.jar"   # in the Spider Sense repository
```

## The three modes

| Mode | Command | When |
|---|---|---|
| Agent | `java -javaagent:"$SENSE" -jar app.jar` | one application; the collector and the UI run inside its JVM on port 4000 |
| Agent, forwarding | `java -javaagent:"$SENSE" -Dspidersense.collector=http://127.0.0.1:4000 -jar app.jar` | several applications sharing one Spider Sense, or an application that must not host a web server |
| Standalone | `java -jar "$SENSE"` | the collector and the UI only, for anything already speaking OTLP/HTTP |

Forwarding is what to use when two applications call each other, because a trace that crosses them then arrives in one place.
Start the standalone first, then each application with `-Dspidersense.collector=` pointing at it.
When nothing answers there, the application's stderr says `[spider-sense] nothing answers at http://127.0.0.1:4000 yet; start it with: java -jar …` and the exporter's stack traces follow every few seconds; start the standalone with that command and the exports are retried.

## Java versions

Check the application's Java before choosing the mode: `java -version` for a plain `java`, the toolchain in the build file for Gradle or Maven.

| The application's Java | What to run |
|---|---|
| 25 or later | any mode |
| 17 to 24 | forwarding: a standalone on Java 25 or later, and the application with `-Dspidersense.collector=` pointing at it |
| 8 to 16 | nothing measures it; `-javaagent` only prints a line and the application starts without Spider Sense |

The standalone and every CLI command need Java 25 or later themselves; on an older `java` the jar prints `spider-sense: the standalone server and the command line need Java 25 or later, and this JVM is Java …` and exits `2`.
An application on Java 17 to 24 under `-javaagent` with no collector starts no UI: its stderr says `[spider-sense] the embedded UI needs Java 25 or later, …`, and the telemetry goes to a Spider Sense only when one already answers at `spidersense.port`.

## Properties

All are system properties, given after `-javaagent:` on the same command line; the standalone jar also takes them as `--key=value`.
The same keys, one per line, go in `spider-sense.properties` in the working directory (or the file `-Dspidersense.config=<path>` names), which every mode and the CLI read; a system property wins over the file.
A `spidersense.*` property that is not a key is a warning on stderr at start-up, such as `[spider-sense] spidersense.prot is not a Spider Sense key (did you mean spidersense.port?)`, and has no effect; look for it when a setting seems ignored.

| Property | Default | Meaning |
|---|---|---|
| `spidersense.port` | `4000` | UI and OTLP/HTTP port |
| `spidersense.host` | `127.0.0.1` | bind address |
| `spidersense.collector` | unset | forward to this base URL instead of starting the embedded UI |
| `spidersense.service` | unset | sets `otel.service.name` |
| `spidersense.db` | `~/db/spider-sense/sense` | H2 database path or `jdbc:h2:` URL |
| `spidersense.retention.hours` | `24` | rows older than this are swept |
| `spidersense.retention.spans` | `1000000` | the most `span` rows kept; the sweeper deletes the oldest hour of everything until the count is under it; `0` means no cap |
| `spidersense.ingest.max-spans-per-second` | unset | above this many spans in one second the receiver drops the spans of traces it has not seen yet, and counts them on `/api/status` |
| `spidersense.slow.request.ms` | `500` | the slow-request threshold, and the Apdex scale |
| `spidersense.slow.query.ms` | `100` | the slow-query threshold |
| `spidersense.open` | `false` | open a browser at startup on the UI, the collector's when forwarding |
| `spidersense.app.packages` | unset | comma-separated package prefixes that count as application code in a finding's `code` frames |
| `spidersense.ignore.endpoints` | `/actuator/**,/health,/healthz,/livez,/readyz` | comma-separated glob patterns; a matching entry span is stored and in its trace but is not a request; an empty value ignores nothing |
| `spidersense.source.dirs` | `src/main/java` and `src/main/kotlin` of the working directory and of each immediate subdirectory | comma-separated source roots a code frame resolves under, for source lines, editor links and the suspect-change line; an empty value turns all three off |

Every `otel.*` system property and `OTEL_*` environment variable of the OpenTelemetry agent still applies; Spider Sense only fills in defaults.
Without `-Dotel.service.name=` the service is `spring.application.name` in a Spring Boot application, else the jar without its version (`build/libs/orders-0.1.0.jar` is `orders`), else the project whose `build/` or `target/` classes hold the main class.
Set it when that is not the name `--service=` should select, such as two applications started from jars of the same name.

## Per build tool

### The Gradle plugin

For a Gradle project, Spring Boot or the `application` plugin, this is the shortest route and the only one that needs no absolute path in the build file:

```groovy
plugins {
    id 'net.benelog.spidersense' version '1.0.0'
}
```

`./gradlew bootRun` (or `run`) then starts the application under Spider Sense with the service named after the project, and the jar comes from Maven Central.
`-PspiderSense.jar=$SENSE` uses a jar that is not published, `-PspiderSense.enabled=false` runs without it, and `spiderSense { port = 4001 }` is where the `spidersense.*` properties go; the block is specified in [The Gradle Plugin](https://spider-sense.benelog.net/gradle-plugin.html#block) in the manual.
The plugin also makes the CLI a task, pointed at the port the block names, so `$SENSE` is not needed at all:

```bash
./gradlew -q spiderSense --args="findings --since=start"
./gradlew -q spiderSense --args="check --max-n-plus-one=0"
```

The plugin attaches by the Java the task runs on, the project's toolchain: on Java 17 to 24 it warns unless the block sets `collector = 'http://127.0.0.1:4000'`, which forwards to the Spider Sense `./gradlew spiderSense` starts, and below Java 17 it attaches nothing ([Java versions](#java-versions)).
The `spiderSense`, `spiderSenseInit` and `spiderSenseCheck` tasks run the jar on Java 25 themselves, on Gradle's own JVM when that is 25 or later and on a Java 25 toolchain otherwise.
Prefer this over editing `jvmArgs` when the build file is the user's to change; the sections below are for everything else.

### A jar, or a main class

```bash
java -javaagent:"$SENSE" -Dotel.service.name=my-app -jar build/libs/my-app.jar
java -javaagent:"$SENSE" -Dotel.service.name=my-app -cp build/classes/java/main com.acme.Main
```

### A start script from `installDist` (the Gradle `application` plugin)

The generated script passes `JAVA_OPTS` and `<APPNAME>_OPTS` to the JVM, so nothing in the build has to change.

```bash
./gradlew installDist
JAVA_OPTS="-javaagent:$SENSE -Dotel.service.name=my-app" build/install/my-app/bin/my-app
```

`applicationDefaultJvmArgs` in `build.gradle` is the other place these arguments can live, but that is an edit to the project.

### Gradle `run`

The `run` task forks a JVM whose arguments come from the build, not from the shell, so either configure the task or avoid it.

```groovy
tasks.named('run') {
    jvmArgs '-javaagent:/absolute/path/to/spider-sense-1.0.0.jar', '-Dotel.service.name=my-app'
}
```

When the build file is not yours to edit, `./gradlew installDist` and the start script above is the cleaner route.
`JAVA_TOOL_OPTIONS` works too, but every JVM the command starts picks it up, including the Gradle daemon, which then tries to host a Spider Sense of its own on port 4000; use `--no-daemon` with it, or give the daemon nothing to collide with.

### Spring Boot, Gradle

The simplest path is to build the jar and run it, which is also what `scripts/demo.sh` does:

```bash
./gradlew bootJar
java -javaagent:"$SENSE" -Dotel.service.name=spring-orders -jar build/libs/spring-orders-1.0.0.jar
```

To stay on `bootRun` without the plugin:

```groovy
tasks.named('bootRun') {
    jvmArgs '-javaagent:/absolute/path/to/spider-sense-1.0.0.jar', '-Dotel.service.name=spring-orders'
}
```

### Spring Boot, Maven

The Spring Boot Maven plugin's `agents` parameter puts a jar on the forked JVM as `-javaagent:`, and `jvmArguments` carries the properties:

```bash
mvn spring-boot:run -Dspring-boot.run.agents="$SENSE" -Dspring-boot.run.jvmArguments="-Dspidersense.service=my-app"
```

The same two parameters go into the POM as `<agents><agent>…</agent></agents>` and `<systemPropertyVariables>` under the plugin's `<configuration>`, best inside a profile; [Maven](https://spider-sense.benelog.net/maven.html#pom) in the manual has the profile that also fetches the jar from Maven Central.

Or against the packaged jar, which needs no plugin configuration at all:

```bash
mvn -q package -DskipTests
java -javaagent:"$SENSE" -Dotel.service.name=my-app -jar target/my-app.jar
```

### A Gradle `test` task

Measuring what the tests do is the same loop with the test task as the exercise step.
With the Gradle plugin it is two lines of the block, `attachTo.add('test')` (which keeps `bootRun` and `run` attached) and `collector = 'http://127.0.0.1:4000'` ([Tests](https://spider-sense.benelog.net/gradle-plugin.html#tests) in the manual).
The plugin reports the tests as the block's `service` with `-test` after it (`testService`), so their deliberate errors stay out of the application's numbers.
Without the plugin, the task's own `jvmArgs` do the same:

```groovy
tasks.named('test') {
    jvmArgs '-javaagent:/absolute/path/to/spider-sense-1.0.0.jar',
            '-Dspidersense.collector=http://127.0.0.1:4000',
            '-Dotel.service.name=my-app-test'
}
```

Forwarding rather than embedding is the right mode here: a test JVM is short-lived and may be forked more than once, and several embedded instances would fight over the port.
Start `java -jar "$SENSE"` once in the background, run the tests, then read the window:

```bash
java -jar "$SENSE" mark before
./gradlew test --tests '*OrderServiceTest'
java -jar "$SENSE" findings --since=before --service=my-app-test
```

### Something that is not a JVM

Anything speaking OTLP/HTTP can send to a standalone Spider Sense:

```bash
java -jar "$SENSE" &
export OTEL_EXPORTER_OTLP_ENDPOINT=http://127.0.0.1:4000
export OTEL_EXPORTER_OTLP_PROTOCOL=http/protobuf
```

## Knowing it worked

In agent mode the application's first line of output says where to look, with `--url=` added when the port is not 4000:

```text
[spider-sense] UI: http://127.0.0.1:4001  service: orders  CLI: java -jar /home/me/tools/spider-sense-1.0.0.jar findings --since=start --url=http://127.0.0.1:4001
```

The CLI line is the one to run, as printed; `status` asks the same Spider Sense:

```bash
java -jar "$SENSE" status
```

`status` names the mode (`agent` or `standalone`), the port, the OTLP endpoint, the embedded service in agent mode, the database file and its size, the thresholds in force, the services seen by name, the most recently seen first, and how many spans are stored; the setup works when the `services` row names the application.
That name, and a span count that grows after a request, is the confirmation.
The UI at <http://127.0.0.1:4000> is the same information for the user; leave the browser to them.

A restart also writes an automatic `start` mark for the service, so `marks` shows a new row with the note `pid <pid> instance <service.instance.id>` every time the application comes up, a container restarted as pid 1 included, and `--since=start` means the current run.

## When it does not work

| Symptom | Cause |
|---|---|
| `status` says there is no Spider Sense at the url | Nothing is running on that port, or the application was started on another one. Pass `--url=http://127.0.0.1:<port>`, or read the file directly with `--db=` |
| The application starts but `counts.spans` stays at 0 | The agent did not attach: `-javaagent:` was not on the JVM's own command line (a wrapper script, a container, an IDE run configuration). Check the application's own stdout, where a failure in `premain` is logged |
| The service is not called what you expected | Without `-Dotel.service.name=` the name is `spring.application.name`, else the jar or the project; set it and restart |
| Port 4000 is already in use | Another Spider Sense, or another application under the agent, has it; the start-up line then says `port 4000 is held by another Spider Sense; the telemetry is exported to it` and names that UI. Use `-Dspidersense.port=4001` and `--url=http://127.0.0.1:4001` to keep them apart, or point the second application at the first with `-Dspidersense.collector=http://127.0.0.1:4000`. Something that is not a Spider Sense on the port is a line on stderr, and nothing is exported |
| Two applications, and each trace stops at the service boundary | Both are embedding their own Spider Sense. Put them in forwarding mode against one standalone |
| stderr says `the embedded UI needs Java 25 or later` | The application runs on Java 17 to 24. Start a standalone on Java 25 and restart the application with `-Dspidersense.collector=http://127.0.0.1:4000` ([Java versions](#java-versions)) |
| stderr says `Spider Sense needs 17 or later` | The application runs on Java 16 or older, which Spider Sense does not measure |
| The application crashed and the UI went with it | The CLI reads the H2 file directly and says so on stderr; `findings --since=start` still answers |
| A finding's `code` is empty or full of framework classes | Only errors carry stack traces, and the package heuristic can guess wrong. Set `-Dspidersense.app.packages=com.acme` |
| The window is full of another run | Windows default to `15m`. Use `--since=start`, or mark a moment and use `--since=<mark>` |

Spider Sense never prevents the application from starting: a failure in its own startup is logged and swallowed, so an application that runs while Spider Sense collects nothing is a configuration question, and `status` plus the application's stdout answer it.
