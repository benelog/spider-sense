package net.benelog.spidersense.launcher;

import java.lang.instrument.Instrumentation;
import java.lang.reflect.Method;
import java.net.URI;
import java.nio.file.Path;
import java.nio.file.Paths;
import java.util.OptionalInt;
import java.util.concurrent.Callable;
import java.util.regex.Pattern;
import org.jspecify.annotations.Nullable;

/**
 * What {@code -javaagent} runs, once the jar's {@code Premain-Class}/{@code Agent-Class},
 * {@code net.benelog.spidersense.boot.VersionGate}, has seen a JVM of Java 17 or later.
 *
 * <p>It does the steps of {@code design.adoc#premain}, in order: read the configuration (the
 * properties file, then the system properties), start the embedded collector + UI unless we are
 * forwarding or the JVM is older than the server's floor, fill in the OpenTelemetry defaults a local tool
 * wants, hand over to the stock agent's own {@code premain}, and then say in one line where the UI is.
 *
 * <p>Nothing here may stop the monitored application from starting, so every step is wrapped: a
 * failure becomes one line on stderr and is swallowed.
 */
public final class SpiderSenseAgent {

    static final String LOG_PREFIX = "[spider-sense] ";
    static final String OTEL_AGENT_CLASS = "io.opentelemetry.javaagent.OpenTelemetryAgent";

    private SpiderSenseAgent() {
    }

    public static void premain(String agentArgs, Instrumentation inst) {
        install(agentArgs, inst, "premain");
    }

    public static void agentmain(String agentArgs, Instrumentation inst) {
        install(agentArgs, inst, "agentmain");
    }

    private static synchronized void install(String agentArgs, Instrumentation inst, String phase) {
        Config config = Config.defaults();
        Settings settings = Settings.SYSTEM;

        // 1. Configuration: the properties file first, so that the system properties it fills in
        // are read exactly as the ones from the command line.
        try {
            // Before the file, whose unknown keys are warned about as they are applied.
            warnUnknownProperties();
            Path file = ConfigFile.apply();
            if (file != null) {
                System.out.println(LOG_PREFIX + "configuration: " + file.toAbsolutePath());
            }
            config = Config.fromSystemProperties().withMode(Config.AGENT);
        } catch (Throwable t) {
            warn("could not read the spidersense.* properties, using defaults", t);
        }
        try {
            // What the agent will read below the properties and variables: a default must not be
            // written over it, since a property we set would outrank the user's file.
            settings = Settings.withAgentConfigurationFile(settings, Paths.get(""), System.getProperty("user.home"));
        } catch (Throwable t) {
            warn("could not read " + Settings.AGENT_CONFIGURATION_FILE + "; its keys may be overridden", t);
        }

        // 2. The embedded collector + UI, unless we forward to one elsewhere.
        boolean exportNowhere = false;
        boolean serving = false;
        boolean anotherSpiderSense = false;
        boolean belowServerFloor = false;
        try {
            if (config.collector() != null) {
                String collector = config.otlpEndpoint();
                System.out.println(LOG_PREFIX + "forwarding to " + collector);
                if (!answers(collector)) {
                    System.err.println(LOG_PREFIX + nothingAnswers(collector, NestedJar.commandPath()));
                }
            } else if (Runtime.version().feature() < EmbeddedServer.JAVA_FLOOR) {
                // The nested server is built for a newer Java than this JVM, so no UI starts here.
                // A Spider Sense already at the port takes the telemetry, as step 5 says; nothing
                // else would receive it, and an export to nothing would fail on every interval.
                belowServerFloor = true;
                anotherSpiderSense = spiderSenseAt(config.baseUrl());
                exportNowhere = !anotherSpiderSense;
                if (exportNowhere) {
                    System.err.println(LOG_PREFIX + noEmbeddedUi(javaVersion(), config.baseUrl(), config.port(),
                            NestedJar.commandPath()));
                }
            } else {
                Config serverConfig = config.withService(effectiveServiceName(config, settings));
                OptionalInt bound = EmbeddedServer.start(serverConfig);
                if (bound.isPresent()) {
                    // The port Jetty bound: spidersense.port=0 asks for any free one, and port 0
                    // is neither a URL to print nor an endpoint to export to.
                    config = config.withPort(bound.getAsInt());
                    serving = true;
                }
            }
        } catch (Throwable t) {
            boolean probed = false;
            try {
                // Another Spider Sense on the port is no failure: the telemetry goes to it, as
                // step 5 says, and its UI is the one to open (modes.adoc#troubleshooting).
                anotherSpiderSense = spiderSenseAt(config.baseUrl());
                probed = true;
            } catch (Throwable probe) {
                warn("could not tell what holds the port", probe);
            }
            if (!anotherSpiderSense) {
                warn("the embedded UI did not start; the application is unaffected", t);
            }
            // Whatever stopped ours, nothing of ours receives at the port: an export to it would
            // fail on every interval for the life of the process.
            exportNowhere = probed && !anotherSpiderSense && config.collector() == null;
            if (exportNowhere) {
                System.err.println(LOG_PREFIX + notExported(config.port(), t));
            }
        }

        // 3. The OpenTelemetry defaults, never overriding what the user already set.
        try {
            if (exportNowhere) {
                // Set first, so the otlp defaults below find them set: exporting to a foreign
                // port would fail on every interval for the life of the process.
                setDefault(settings, "otel.traces.exporter", "none");
                setDefault(settings, "otel.metrics.exporter", "none");
                setDefault(settings, "otel.logs.exporter", "none");
            }
            applyOtelDefaults(config, settings, NestedJar::extensionJar);
        } catch (Throwable t) {
            warn("could not set the OpenTelemetry defaults", t);
        }

        // 4. The stock OpenTelemetry agent. Reflectively, so this launcher compiles with nothing on
        // its class path; the class is in the same jar, next to us.
        try {
            Class<?> agent = Class.forName(OTEL_AGENT_CLASS);
            Method entry = agent.getMethod(phase, String.class, Instrumentation.class);
            entry.invoke(null, agentArgs, inst);
        } catch (Throwable t) {
            warn("the OpenTelemetry agent did not install; the application runs uninstrumented", t);
        }

        // 5. One line saying where to look, once the agent has named the service.
        try {
            if (serving || anotherSpiderSense) {
                String service = agentServiceName();
                String line = startLine(config.baseUrl(),
                        service != null ? service : effectiveServiceName(config, settings),
                        NestedJar.commandPath());
                System.out.println(LOG_PREFIX + (serving ? line
                        : belowServerFloor ? exportedFromOlderJava(javaVersion(), config.port(), line)
                        : heldBy(config.port(), line)));
            }
            String browse = browserUrl(config, serving || anotherSpiderSense);
            if (browse != null) {
                openBrowser(browse);
            }
        } catch (Throwable t) {
            warn("could not say where the UI is", t);
        }
    }

    /**
     * One line on stderr for each {@code -Dspidersense.*} system property that is not a key, with
     * the nearest key when one is close (configuration.adoc).
     */
    static void warnUnknownProperties() {
        for (String warning : Key.unknownProperties(System.getProperties().stringPropertyNames(),
                NestedJar.commandPath())) {
            System.err.println(LOG_PREFIX + warning);
        }
    }

    /** What every CLI line assumes when it is given no {@code --url}. */
    static final String DEFAULT_URL = Config.defaults().baseUrl();

    /**
     * The one line agent mode prints (modes.adoc#agent): where the UI is, which service the
     * application is, and the command that asks it from a terminal, with {@code --url} when the UI
     * is not where the CLI looks by default.
     *
     * @param service the service name, or {@code null} when it is not known
     * @param jar     this jar as {@link NestedJar#commandPath()} names it
     */
    static String startLine(String baseUrl, @Nullable String service, String jar) {
        StringBuilder line = new StringBuilder("UI: ").append(baseUrl);
        if (service != null && !service.isEmpty()) {
            line.append("  service: ").append(service);
        }
        return line.append("  CLI: ").append(cliLine(jar, baseUrl)).toString();
    }

    /**
     * The start-up line when the port is held by another Spider Sense, the embedded one of another
     * application or a standalone one: the telemetry goes there, and its UI is the one to open.
     */
    static String heldBy(int port, String startLine) {
        return "port " + port + " is held by another Spider Sense; the telemetry is exported to it. " + startLine;
    }

    /**
     * The start-up line on a JVM older than the embedded UI's floor when a Spider Sense answers at
     * the port: the telemetry goes to that one, as it would to a forwarding collector.
     */
    static String exportedFromOlderJava(String javaVersion, int port, String startLine) {
        return "the embedded UI needs Java " + EmbeddedServer.JAVA_FLOOR + " or later, and this JVM is Java "
                + javaVersion + "; the telemetry is exported to the Spider Sense on port " + port + ". " + startLine;
    }

    /**
     * The one line on a JVM older than the embedded UI's floor when no Spider Sense answers at the
     * port: nothing is exported, and forwarding to one that runs on a newer Java is how to measure
     * this application (modes.adoc#java-versions).
     *
     * @param baseUrl where the forwarding would go: the port this JVM was given
     * @param jar     this jar as {@link NestedJar#commandPath()} names it
     */
    static String noEmbeddedUi(String javaVersion, String baseUrl, int port, String jar) {
        return "the embedded UI needs Java " + EmbeddedServer.JAVA_FLOOR + " or later, and this JVM is Java "
                + javaVersion + ", so nothing is exported; forward to a Spider Sense on Java "
                + EmbeddedServer.JAVA_FLOOR + " with -Dspidersense.collector=" + shellWord(baseUrl) + ", started by: java -jar "
                + jar + (port == Config.DEFAULT_PORT ? "" : " --port=" + port);
    }

    private static String javaVersion() {
        String version = System.getProperty("java.version");
        return version == null ? "unknown" : version;
    }

    /** {@code java -jar <jar> findings --since=start}, with {@code --url=} for a UI elsewhere than the default. */
    static String cliLine(String jar, String baseUrl) {
        return "java -jar " + jar + " findings --since=start"
                + (DEFAULT_URL.equals(baseUrl) ? "" : " --url=" + shellWord(baseUrl));
    }

    /** What a shell takes as it is, unquoted: no pattern, no space, no quote. */
    private static final Pattern SHELL_SAFE = Pattern.compile("[\\w@%+=:,./-]+");

    /**
     * {@code word} as a command line to copy carries it: as it is when a shell takes it so, else in
     * single quotes, as the UI's command lines quote it. An IPv6 URL such as {@code http://[::1]:4000}
     * is a pattern to zsh, which refuses a pattern that matches no file.
     */
    static String shellWord(String word) {
        return SHELL_SAFE.matcher(word).matches() ? word : "'" + word.replace("'", "'\\''") + "'";
    }

    static final String AGENT_INITIALIZER_CLASS = "io.opentelemetry.javaagent.bootstrap.AgentInitializer";
    static final String EXTENSION_CLASS = "net.benelog.spidersense.extension.SpiderSenseExtension";

    /**
     * The {@code service.name} the agent's resource ended up with, as our extension noted it, or
     * {@code null} when that cannot be told: no extension, an agent that delays its start, or an
     * agent whose internals moved. It is the name a detector gave, such as
     * {@code spring.application.name}, which the launcher cannot work out before the agent runs.
     *
     * <p>Reflectively, through the extension class loader the agent's bootstrap class hands out:
     * the launcher is on the application class path and the extension is not.
     */
    static @Nullable String agentServiceName() {
        try {
            Class<?> initializer = Class.forName(AGENT_INITIALIZER_CLASS, false, null);
            Object loader = initializer.getMethod("getExtensionsClassLoader").invoke(null);
            if (!(loader instanceof ClassLoader extensions)) {
                return null;
            }
            Class<?> extension = Class.forName(EXTENSION_CLASS, false, extensions);
            Object name = extension.getMethod("serviceName").invoke(null);
            return name instanceof String s ? s : null;
        } catch (ReflectiveOperationException | LinkageError | RuntimeException e) {
            return null;
        }
    }

    /**
     * What the embedded collector should call itself: the service the exporter will name, which is
     * {@code otel.service.name} when the user set it, since {@code spidersense.service} is only its
     * default, and {@code spidersense.service} otherwise. The collector uses it to recognise the
     * service it is embedded in, drop the UI's own traffic and mark its starts.
     */
    static @Nullable String effectiveServiceName(Config config, Settings settings) {
        String told = settings.get("otel.service.name");
        return told != null ? told : config.service();
    }

    /**
     * Fills in the OpenTelemetry defaults a local tool wants, each only where {@code settings} has
     * nothing yet, and adds our class loader and our extension to the agent's lists.
     *
     * @param extensionJar where our extension is on disk, or {@code null} when there is none; in
     *                     production {@link NestedJar#extensionJar()}
     */
    static void applyOtelDefaults(Config config, Settings settings, Callable<@Nullable Path> extensionJar) {
        setDefault(settings, "otel.exporter.otlp.protocol", "http/protobuf");
        setDefault(settings, "otel.exporter.otlp.endpoint", config.otlpEndpoint());
        if (config.service() != null) {
            // Otherwise the agent's detectors name the service (spring.application.name, the
            // manifest), and the extension's ServiceNameDefault when they do not; a property set
            // here would outrank them all (configuration.adoc#service-name).
            setDefault(settings, "otel.service.name", config.service());
        }
        // A local tool should show a request within a second or two. The map's settle time
        // (Queries.SETTLE_MS, in the server, which cannot read this) is reckoned from the first;
        // the server's ExportDelayTest reads this line and fails when the two disagree.
        setDefault(settings, "otel.bsp.schedule.delay", "1000");
        setDefault(settings, "otel.blrp.schedule.delay", "1000");
        setDefault(settings, "otel.metric.export.interval", "5000");
        setDefault(settings, "otel.traces.exporter", "otlp");
        setDefault(settings, "otel.metrics.exporter", "otlp");
        setDefault(settings, "otel.logs.exporter", "otlp");
        setDefault(settings, "otel.instrumentation.runtime-telemetry.enabled", "true");
        excludeOurClassLoader(settings);
        addOurExtension(settings, extensionJar);
    }

    /**
     * Points the agent at {@code spider-sense/extension.jar}, the one piece of instrumentation that
     * is ours: it gives a slow database span the stack it was issued from (design.adoc#extension).
     *
     * <p>Not having it is a warning and no more. A finding without a code location is still a
     * finding, and nothing here may stand between the application and its {@code main}.
     */
    private static void addOurExtension(Settings settings, Callable<@Nullable Path> extensionJar) {
        try {
            Path extension = extensionJar.call();
            if (extension != null) {
                addExtension(settings, extension.toString());
            }
        } catch (Throwable t) {
            warn("the stack-trace extension is not available; findings will have no code location "
                    + "for slow queries", t);
        }
    }

    /**
     * Appends a path to {@code otel.javaagent.extensions}, the same shape as the exclusion list: a
     * user who names extensions of their own keeps them.
     */
    static void addExtension(Settings settings, String path) {
        appendToList(settings, "otel.javaagent.extensions", path);
    }

    /**
     * Keeps the UI's own Jetty out of the data: the agent instruments nothing a
     * {@link SenseClassLoader} defined. A user list is added to rather than replaced, because
     * dropping their exclusions would be a surprise and dropping ours would show the UI monitoring
     * itself.
     */
    private static void excludeOurClassLoader(Settings settings) {
        appendToList(settings, "otel.javaagent.exclude-class-loaders", SenseClassLoader.class.getName());
    }

    /**
     * Adds {@code item} to the comma-separated list in {@code key}, read from the property or its
     * environment variable, unless it is there already; an unset list becomes {@code item} alone.
     */
    static void appendToList(Settings settings, String key, String item) {
        String existing = settings.get(key);
        if (existing == null) {
            settings.set(key, item);
        } else if (!existing.contains(item)) {
            settings.set(key, existing + "," + item);
        }
    }

    /**
     * Sets a property only when {@code settings} has nothing for it yet: in production neither the
     * property, nor its environment variable, nor a line of the agent's configuration file.
     */
    static void setDefault(Settings settings, String property, @Nullable String value) {
        if (value != null && settings.get(property) == null) {
            settings.set(property, value);
        }
    }

    /**
     * The UI {@code spidersense.open} opens, or {@code null} for none: the one at the port when a
     * Spider Sense serves there, ours or another's, and the collector's when forwarding to one
     * (modes.adoc#forwarding).
     *
     * @param atThePort whether a Spider Sense serves at {@code config}'s port
     */
    static @Nullable String browserUrl(Config config, boolean atThePort) {
        if (!config.open()) {
            return null;
        }
        if (atThePort) {
            return config.baseUrl();
        }
        return config.collector() != null ? config.otlpEndpoint() : null;
    }

    private static void openBrowser(String url) {
        Thread t = new Thread(() -> {
            try {
                Thread.sleep(1500);
                // Reflectively: java.desktop may not be in the image, and a headless JVM throws.
                Class<?> desktop = Class.forName("java.awt.Desktop");
                Object instance = desktop.getMethod("getDesktop").invoke(null);
                desktop.getMethod("browse", URI.class).invoke(instance, URI.create(url));
            } catch (Throwable ignored) {
                // Best effort, as documented.
            }
        }, "spider-sense-open");
        t.setDaemon(true);
        t.start();
    }

    static void warn(String what, Throwable t) {
        Throwable cause = t.getCause();
        // The cause says why: "Failed to start Jetty on port 4000" alone does not name the BindException.
        System.err.println(LOG_PREFIX + what + ": " + t + (cause != null ? " (" + cause + ")" : ""));
    }

    /**
     * Whether anything accepts a connection at the host and port of {@code url}, within a second:
     * the collector forwarded to may be any OTLP receiver, so a connection is all that is asked.
     */
    static boolean answers(String url) {
        try {
            URI uri = URI.create(url);
            String host = uri.getHost();
            if (host == null) {
                // Not a URL to probe; the exporter will say what it makes of it.
                return true;
            }
            int port = uri.getPort() >= 0 ? uri.getPort() : "https".equalsIgnoreCase(uri.getScheme()) ? 443 : 80;
            try (java.net.Socket socket = new java.net.Socket()) {
                socket.connect(new java.net.InetSocketAddress(host, port), 1_000);
                return true;
            }
        } catch (java.io.IOException | RuntimeException e) {
            return false;
        }
    }

    /**
     * What forwarding to a collector nothing answers at says, once (modes.adoc#forwarding): the
     * exporter retries on every interval, so the one thing to do is start it, and for one on this
     * machine the command that does is this jar, standalone, on that port.
     */
    static String nothingAnswers(String collector, String jar) {
        String line = "nothing answers at " + collector + " yet";
        try {
            URI uri = URI.create(collector);
            String host = uri.getHost();
            boolean local = host != null && (host.equals("localhost") || host.equals("127.0.0.1")
                    || host.equals("[::1]") || host.equals("::1"));
            if (local) {
                int port = uri.getPort() >= 0 ? uri.getPort() : 80;
                return line + "; start it with: java -jar " + jar
                        + (port == Config.DEFAULT_PORT ? "" : " --port=" + port) + " (exports are retried)";
            }
        } catch (RuntimeException e) {
            // Not a URL to take apart: the line without the command.
        }
        return line + "; exports are retried";
    }

    /**
     * The line that says why the telemetry is not exported when the embedded server did not start
     * and no Spider Sense answers at its port: a port this user may not bind, a port held by
     * something else, or any other failure.
     */
    static String notExported(int port, Throwable failure) {
        if (permissionDenied(failure)) {
            return "port " + port + " needs privileges this user does not have; telemetry is not exported."
                    + " Set -Dspidersense.port= to a port above 1023.";
        }
        if (portInUse(failure)) {
            return "port " + port + " is held by something that is not Spider Sense; telemetry is not exported."
                    + " Set -Dspidersense.port= to a free port.";
        }
        return "telemetry is not exported, since nothing receives it on port " + port + ".";
    }

    /**
     * Whether the embedded server failed because this user may not bind its port, such as port 80
     * for a user other than root: the JDK reports {@code EACCES} as a {@link java.net.BindException}
     * too, so it is told apart by its message.
     */
    static boolean permissionDenied(Throwable failure) {
        for (Throwable t = failure; t != null; t = t.getCause()) {
            if (t instanceof java.net.BindException && t.getMessage() != null) {
                String message = t.getMessage().toLowerCase(java.util.Locale.ROOT);
                if (message.contains("permission denied") || message.contains("eacces")) {
                    return true;
                }
            }
        }
        return false;
    }

    /** Whether the embedded server failed because its port was taken. */
    static boolean portInUse(Throwable failure) {
        for (Throwable t = failure; t != null; t = t.getCause()) {
            if (t instanceof java.net.BindException) {
                return true;
            }
        }
        return false;
    }

    /**
     * Whether a Spider Sense answers at {@code baseUrl}: then the port is another application's
     * embedded one, and exporting to it is what the user wants (modes.adoc#troubleshooting).
     */
    static boolean spiderSenseAt(String baseUrl) {
        try {
            java.net.HttpURLConnection connection = (java.net.HttpURLConnection)
                    URI.create(baseUrl + "/api/status").toURL().openConnection();
            connection.setConnectTimeout(1_000);
            connection.setReadTimeout(1_000);
            try (java.io.InputStream in = connection.getInputStream()) {
                String body = new String(in.readNBytes(64 * 1024), java.nio.charset.StandardCharsets.UTF_8);
                return connection.getResponseCode() == 200 && body.replace(" ", "").contains("\"name\":\"SpiderSense\"");
            } finally {
                connection.disconnect();
            }
        } catch (java.io.IOException | RuntimeException e) {
            return false;
        }
    }
}
