package net.benelog.spidersense.query;

import java.math.BigDecimal;
import java.net.URI;
import java.sql.ResultSet;
import java.sql.SQLException;
import java.util.ArrayDeque;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Collection;
import java.util.Collections;
import java.util.Comparator;
import java.util.Deque;
import java.util.HashMap;
import java.util.HashSet;
import java.util.IdentityHashMap;
import java.util.LinkedHashMap;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Objects;
import java.util.Set;
import java.util.TreeMap;
import java.util.function.BiConsumer;
import java.util.function.Predicate;
import java.util.function.Supplier;
import java.util.function.ToDoubleFunction;
import java.util.regex.Pattern;

import net.benelog.spidersense.store.AttrJson;
import net.benelog.spidersense.store.Ids;
import net.benelog.spidersense.store.LogRecord;
import net.benelog.spidersense.store.ServiceInfo;
import net.benelog.spidersense.store.ServiceRegistry;
import net.benelog.spidersense.store.SpanRecord;
import net.benelog.spidersense.store.Sql;
import net.benelog.spidersense.store.Tingle;
import net.benelog.spidersense.store.Tingles;
import net.benelog.spidersense.store.Writer;
import org.jspecify.annotations.Nullable;

/**
 * Every read the JSON API makes, as SQL over the window.
 *
 * <p>One class rather than one per page, because the statements share their
 * vocabulary: "entry spans in the window", "grouped by endpoint", "per bucket".
 * Splitting them by URL would scatter that and hide how similar they are.
 *
 * <p>Percentiles are H2's {@code PERCENTILE_DISC}, one of the actual durations, and
 * the few read row by row are {@link #percentile}, the same definition, so two
 * answers over the same calls name the same rank (storage.adoc#reads).
 */
public final class Queries {

    /**
     * A guard on the spans a time split reads, whole rows rather than an aggregate, which
     * stop at the last whole trace under it.
     */
    private static final int MAX_SAMPLE_SPANS = 20_000;

    /**
     * The limit that asks for every group or finding of a window, not the top of it: a
     * count or a comparison that stops at a cut passes a rule it should fail, or reads a
     * group that falls just below the cut on one side as {@code new} or {@code gone}.
     */
    public static final int ALL_GROUPS = Integer.MAX_VALUE;

    /**
     * What {@code q} takes for a trace id: all of one, or at least the eight digits the UI shows of
     * one. A shorter run of hex digits is more often a number or a word, such as {@code 500}, and
     * would list every trace whose id happens to start with it.
     */
    private static final Pattern TRACE_ID_PREFIX = Pattern.compile("[0-9a-fA-F]{8,32}");

    private static final String PERCENTILES = """
            PERCENTILE_DISC(0.5) WITHIN GROUP (ORDER BY duration_ns) AS p50_ns,
            PERCENTILE_DISC(0.95) WITHIN GROUP (ORDER BY duration_ns) AS p95_ns,
            PERCENTILE_DISC(0.99) WITHIN GROUP (ORDER BY duration_ns) AS p99_ns""";

    /**
     * The delay of the batch that carries a span out of a process, which
     * {@code SpiderSenseAgent.applyOtelDefaults} sets as {@code otel.bsp.schedule.delay}.
     * Neither module can read the other's constant, so {@code ExportDelayTest} reads the
     * launcher's source and compares the two.
     */
    static final long EXPORT_DELAY_MS = 1_000;

    /**
     * How long after a span ended the map takes what is missing of its call to be missing for
     * good (pages.adoc#map).
     *
     * <p>The two sides of a call export on batches of their own, so either span lands first, and
     * until the other does the call reads as one to a host nobody traces, or as a request from
     * outside. The two end within a millisecond or so of each other, so the late one is stored within
     * one batch delay of its process and one flush of the writer: 1.2 s, of which the most measured
     * on the shared demo was 1.3 s over 312 calls. The other side's batch adds nothing to that, since
     * the age runs from the end of the span rather than from its arrival. It is counted all the same,
     * as the margin: an export under way when a span ends holds the next batch back, a flush can
     * run behind a burst, and the end is the sender's clock read against this one.
     *
     * <p>A sender on a longer batch delay of its own outlasts this, and its calls can still show for
     * a moment. The wait stays short because a host nobody traces reaches the map this much later.
     */
    static final long SETTLE_MS = 2 * EXPORT_DELAY_MS + Writer.FLUSH_INTERVAL_MS;

    private final Sql sql;
    private final Tingles tingles;
    private final ServiceRegistry services;
    private final ResponseBuckets responseBuckets;
    private final Catalog catalog;

    public Queries(Sql sql, Tingles tingles, ServiceRegistry services) {
        this(sql, tingles, services, new Catalog(sql));
    }

    /** @param catalog the index catalog the schema blocks read (findings.adoc#schema) */
    public Queries(Sql sql, Tingles tingles, ServiceRegistry services, Catalog catalog) {
        this.sql = sql;
        this.tingles = tingles;
        this.services = services;
        this.responseBuckets = new ResponseBuckets(tingles.slowRequestMs());
        this.catalog = catalog;
    }

    /** The index catalog, for the rules that answer over the same tables (findings.adoc#schema). */
    public Catalog catalog() {
        return catalog;
    }

    /** The scale the histograms are counted on, which {@code /api/status} also reports. */
    public ResponseBuckets responseBuckets() {
        return responseBuckets;
    }

    // --- filters -------------------------------------------------------------

    /**
     * Everything {@code GET /api/traces} can be narrowed by.
     *
     * <p>{@code before} and {@code beforeId} are the cursor of the next page, the last row's start
     * and trace id: with both, a trace that starts in the same millisecond as the last one and
     * sorts after it is still listed.
     *
     * <p>{@code byEntry} reads the window, the duration bounds, the status, the service and the
     * endpoint off one entry span of the trace rather than off the trace, so a list matches what
     * the Scatter draws and the Response summary counts (api.adoc#traces).
     */
    public record TraceFilter(Window window, @Nullable String service, @Nullable String endpointId,
            @Nullable Long minMs, @Nullable Long maxMs, @Nullable String status, @Nullable String q,
            @Nullable Long before, @Nullable String beforeId, int limit, boolean byEntry) {

        /** A filter on the trace itself. */
        public TraceFilter(Window window, @Nullable String service, @Nullable String endpointId,
                @Nullable Long minMs, @Nullable Long maxMs, @Nullable String status,
                @Nullable String q, @Nullable Long before, @Nullable String beforeId, int limit) {
            this(window, service, endpointId, minMs, maxMs, status, q, before, beforeId, limit, false);
        }

        /** A filter with no tie-breaking id: {@code before} alone pages strictly before it. */
        public TraceFilter(Window window, @Nullable String service, @Nullable String endpointId,
                @Nullable Long minMs, @Nullable Long maxMs, @Nullable String status,
                @Nullable String q, @Nullable Long before, int limit) {
            this(window, service, endpointId, minMs, maxMs, status, q, before, null, limit);
        }
    }

    /**
     * Everything {@code GET /api/logs} can be narrowed by.
     *
     * <p>{@code before} and {@code beforeId} are the cursor of the next page, the last row's time
     * and id, as for {@link TraceFilter}.
     */
    public record LogFilter(Window window, @Nullable String service, @Nullable String severity,
            @Nullable String q, @Nullable String traceId, @Nullable Long before,
            @Nullable Long beforeId, int limit) {

        /** A filter with no tie-breaking id: {@code before} alone pages strictly before it. */
        public LogFilter(Window window, @Nullable String service, @Nullable String severity,
                @Nullable String q, @Nullable String traceId, @Nullable Long before, int limit) {
            this(window, service, severity, q, traceId, before, null, limit);
        }
    }

    /**
     * One trace, as {@code GET /api/traces/{traceId}} answers it.
     *
     * @param groups the groups of the spans that belong to one, by span id
     */
    public record TraceDetail(String traceId, long start, long end, double durationMs,
            List<String> services, List<SpanRecord> spans, List<LogRecord> logs,
            Map<String, SpanGroups> groups) {

        /** The groups of one span of the trace. */
        public SpanGroups groupsOf(SpanRecord span) {
            return groups.getOrDefault(span.spanId(), SpanGroups.NONE);
        }
    }

    /**
     * The groups a span belongs to, which have pages of their own: each is null when it has
     * none (api.adoc#span).
     */
    public record SpanGroups(@Nullable String endpointId, @Nullable String queryId,
            @Nullable String errorId) {

        static final SpanGroups NONE = new SpanGroups(null, null, null);
    }

    // --- totals and series ---------------------------------------------------

    public Stats.Totals totals(Window window, @Nullable String service) {
        Where where = Where.entries(window, service);
        String query = "SELECT COUNT(*) AS calls, " + SpanSql.ERRORS + " AS errors,"
                + " MAX(duration_ns) AS max_ns, " + responseBuckets.columns() + ", " + PERCENTILES
                + " FROM span WHERE " + where.sql();
        Stats.Totals totals = sql.queryOne(query, where.params(),
                rs -> totals(rs, window.rangeSeconds()));
        return totals == null ? Stats.Totals.EMPTY : totals;
    }

    private static Stats.Totals totals(ResultSet rs, double seconds) throws SQLException {
        long calls = rs.getLong("calls");
        if (calls == 0) {
            // The percentiles of no request are NULL, which getLong reads as a 0 ms request.
            return Stats.Totals.EMPTY;
        }
        long errors = rs.getLong("errors");
        long[] histogram = ResponseBuckets.histogram(rs, errors);
        return new Stats.Totals(calls, errors,
                (double) errors / calls,
                calls / seconds,
                Rows.ms(rs, "p50_ns"), Rows.ms(rs, "p95_ns"), Rows.ms(rs, "p99_ns"),
                Rows.ms(rs, "max_ns"), histogram, ResponseBuckets.apdex(histogram, calls));
    }

    /** Requests, errors and percentiles per bucket. */
    public Stats.Buckets buckets(Window window, @Nullable String service, @Nullable String endpointId) {
        Where where = Where.entries(window, service);
        if (endpointId != null) {
            where = where.and("endpoint_id = ?", endpointId);
        }
        String query = "SELECT " + window.bucketExpression() + " AS b, COUNT(*) AS calls,"
                + " " + SpanSql.ERRORS + " AS errors, " + responseBuckets.columns()
                + ", " + PERCENTILES
                + " FROM span WHERE " + where.sql() + " GROUP BY " + window.bucketExpression();

        long[] t = window.bucketStarts();
        long[] requests = new long[t.length];
        long[] errors = new long[t.length];
        double[] p50 = new double[t.length];
        double[] p95 = new double[t.length];
        double[] p99 = new double[t.length];
        long[][] histogram = ResponseBuckets.emptySeries(t.length);
        sql.forEach(query, where.params(), rs -> {
            int i = window.slotOf(rs.getLong("b"));
            if (i >= 0) {
                requests[i] = rs.getLong("calls");
                errors[i] = rs.getLong("errors");
                p50[i] = Rows.ms(rs, "p50_ns");
                p95[i] = Rows.ms(rs, "p95_ns");
                p99[i] = Rows.ms(rs, "p99_ns");
                long[] counts = ResponseBuckets.histogram(rs, errors[i]);
                for (int slot = 0; slot < histogram.length; slot++) {
                    histogram[slot][i] = counts[slot];
                }
            }
        });
        return new Stats.Buckets(t, requests, errors, p50, p95, p99, histogram);
    }

    // --- services ------------------------------------------------------------

    public List<Stats.ServiceSummary> services(Window window) {
        Map<String, Stats.Totals> byService = new HashMap<>();
        Where where = Where.entries(window, null);
        sql.forEach("SELECT service, COUNT(*) AS calls, " + SpanSql.ERRORS + " AS errors,"
                + " MAX(duration_ns) AS max_ns, " + responseBuckets.columns() + ", " + PERCENTILES
                + " FROM span WHERE " + where.sql() + " GROUP BY service", where.params(), rs ->
                        byService.put(rs.getString("service"), totals(rs, window.rangeSeconds())));

        Map<String, long[]> sparklines = sparklines(window);
        Set<String> withJvm = new HashSet<>(sql.query(
                "SELECT DISTINCT service FROM metric_series WHERE name LIKE 'jvm.%'",
                List.of(), rs -> rs.getString(1)));

        List<Stats.ServiceSummary> summaries = new ArrayList<>();
        for (ServiceInfo service : services.all()) {
            summaries.add(new Stats.ServiceSummary(service.name(), service.language(), service.embedded(),
                    service.firstSeen(), service.lastSeen(),
                    byService.getOrDefault(service.name(), Stats.Totals.EMPTY),
                    sparklines.getOrDefault(service.name(), new long[window.bucketCount()]),
                    withJvm.contains(service.name())));
        }
        return summaries;
    }

    public Stats.@Nullable ServiceSummary service(String name, Window window) {
        for (Stats.ServiceSummary summary : services(window)) {
            if (summary.name().equals(name)) {
                return summary;
            }
        }
        return null;
    }

    private Map<String, long[]> sparklines(Window window) {
        int count = window.bucketCount();
        Where where = Where.entries(window, null);
        Map<String, long[]> sparklines = new HashMap<>();
        sql.forEach("SELECT service, " + window.bucketExpression() + " AS b, COUNT(*) AS calls FROM span WHERE "
                + where.sql() + " GROUP BY service, " + window.bucketExpression(), where.params(), rs -> {
                    int i = window.slotOf(rs.getLong("b"));
                    if (i >= 0) {
                        sparklines.computeIfAbsent(rs.getString("service"), s -> new long[count])[i] =
                                rs.getLong("calls");
                    }
                });
        return sparklines;
    }

    /**
     * The resource attributes of a service as strings, sorted by key: a string as itself, any
     * other value as its JSON text, so an array such as {@code process.command_args} keeps its
     * elements apart, as a log body that holds one does (api.adoc#services).
     */
    public Map<String, String> resource(String name) {
        ServiceInfo service = services.get(name);
        if (service == null) {
            return Map.of();
        }
        Map<String, String> resource = new TreeMap<>();
        service.resource().forEach((key, value) -> resource.put(key,
                value instanceof String text ? text : AttrJson.toJson(value).toJson()));
        return resource;
    }

    // --- endpoints -----------------------------------------------------------

    /** The endpoints of the window, heaviest first, each with its status codes. */
    public List<Stats.EndpointStats> endpoints(Window window, @Nullable String service,
            @Nullable String endpointId) {
        Where where = endpointWhere(window, service, endpointId);
        return endpoints(window, where, statusCodes(where));
    }

    /**
     * The same, with no status codes, which are a second scan of the window's entry
     * spans and which no finding, check rule or comparison reads.
     */
    List<Stats.EndpointStats> endpointsWithoutStatusCodes(Window window, @Nullable String service) {
        return endpoints(window, endpointWhere(window, service, null), Map.of());
    }

    private static Where endpointWhere(Window window, @Nullable String service,
            @Nullable String endpointId) {
        Where where = Where.entries(window, service).and("endpoint_id IS NOT NULL");
        return endpointId == null ? where : where.and("endpoint_id = ?", endpointId);
    }

    private List<Stats.EndpointStats> endpoints(Window window, Where where,
            Map<String, Map<String, Long>> statusCodes) {
        String query = "SELECT endpoint_id, service, MAX(endpoint) AS name, MAX(http_method) AS method,"
                + " MAX(http_route) AS route, MAX(kind) AS kind, COUNT(*) AS calls,"
                + " " + SpanSql.ERRORS + " AS errors, SUM(duration_ns) AS total_ns,"
                + " MAX(duration_ns) AS max_ns, " + responseBuckets.columns() + ", " + PERCENTILES
                + " FROM span WHERE " + where.sql()
                + " GROUP BY endpoint_id, service ORDER BY total_ns DESC, endpoint_id";

        double seconds = window.rangeSeconds();
        return sql.query(query, where.params(), rs -> {
            String id = rs.getString("endpoint_id");
            long calls = rs.getLong("calls");
            long errors = rs.getLong("errors");
            double totalMs = Rows.ms(rs, "total_ns");
            long[] histogram = ResponseBuckets.histogram(rs, errors);
            String method = rs.getString("method");
            String name = rs.getString("name");
            return new Stats.EndpointStats(id, rs.getString("service"), method,
                    SpanRecord.endpointRoute(method, rs.getString("route"), name), name,
                    rs.getString("kind"), calls, errors,
                    calls == 0 ? 0 : (double) errors / calls, calls / seconds,
                    calls == 0 ? 0 : totalMs / calls,
                    Rows.ms(rs, "p50_ns"), Rows.ms(rs, "p95_ns"), Rows.ms(rs, "p99_ns"),
                    Rows.ms(rs, "max_ns"), totalMs,
                    histogram, ResponseBuckets.apdex(histogram, calls),
                    statusCodes.getOrDefault(id, Map.of()));
        });
    }

    /**
     * The database work the requests of one endpoint did: calls and time, summed.
     *
     * @param slowCalls the calls over {@code slow.query.ms}
     */
    public record DbWork(long calls, double totalMs, long slowCalls) {

        public static final DbWork NONE = new DbWork(0, 0, 0);

        /**
         * Database calls per request (or per run): what {@code dbCallsPerRequest},
         * {@code check --max-queries-per-request} and {@code compare}'s {@code db/req}
         * all report; zero when nothing was requested.
         */
        public double callsPer(long requests) {
            return requests <= 0 ? 0 : (double) calls / requests;
        }

        /** Database time per request (or per run); zero when nothing was requested. */
        public double msPer(long requests) {
            return requests <= 0 ? 0 : totalMs / requests;
        }

        /** The database time's share of {@code totalMs}, at most one; zero when there was no time. */
        public double shareOf(double totalMs) {
            return totalMs <= 0 ? 0 : Math.min(1, this.totalMs / totalMs);
        }
    }

    /**
     * How much database work each endpoint's requests did, by endpoint id.
     *
     * <p>A database span is the work of its nearest entry span up the parent chain, the
     * walk the query callers and the N+1 rules read ({@link Ancestry#entryOf}), when that
     * entry span is of its own service (storage.adoc#reads): the database work of a
     * downstream service belongs to that service's own endpoint, and so does the work of
     * a request a service makes to itself or of a message it consumes itself. A
     * finding's {@code dbShare} and a comparison's {@code dbCallsPerRequest} are the
     * same question, so they are one read.
     */
    public Map<String, DbWork> databaseWork(Window window, @Nullable String service) {
        return databaseWork(window, service, null);
    }

    /**
     * The same, for these endpoints only, or for every endpoint when
     * {@code endpointIds} is null.
     *
     * <p>A {@code slow-endpoint} finding needs the endpoints that crossed the
     * threshold and nothing else, so only the traces that hold one of their requests
     * are read, by the trace index.
     */
    public Map<String, DbWork> databaseWork(Window window, @Nullable String service,
            @Nullable Collection<String> endpointIds) {
        if (endpointIds != null && endpointIds.isEmpty()) {
            return Map.of();
        }
        Set<String> wanted = endpointIds == null ? null : new HashSet<>(endpointIds);
        Where requests = wanted == null ? null
                : Where.entries(window, service).andIn("endpoint_id", wanted);
        long slowNs = nanos(tingles.slowQueryMs());
        Map<String, DbSum> work = new HashMap<>();
        forEachStatement(window, service, requests, (statement, ancestry) -> {
            Ancestry.Entry entry = ancestry.entryOf(statement.traceId(), statement.spanId());
            if (entry == null || !entry.service().equals(statement.service())) {
                return;
            }
            String endpointId = entry.endpointId();
            if (endpointId != null && (wanted == null || wanted.contains(endpointId))) {
                work.computeIfAbsent(endpointId, id -> new DbSum()).add(statement, slowNs);
            }
        });
        return summed(work);
    }

    /**
     * How much database work each job's runs did, by {@code service\0name}.
     *
     * <p>A database span is the work of a job's run when its parent chain reaches the
     * run, the root {@code INTERNAL} span a {@code slow-job} finding is about, without
     * passing an entry span (storage.adoc#reads): a request the job makes to its own
     * service is that request's work. A job is not an endpoint, so it is keyed by the
     * service and the span name rather than by an endpoint id.
     *
     * <p>Only the traces of the runs of one service's jobs named {@code names} are read:
     * the runs by the service's {@code (service, start_ms)} index, their spans by the
     * trace index, rather than every span of the window.
     */
    public Map<String, DbWork> jobDatabaseWork(Window window, String service,
            Collection<String> names) {
        if (names.isEmpty()) {
            return Map.of();
        }
        Set<String> wanted = new HashSet<>(names);
        long slowNs = nanos(tingles.slowQueryMs());
        Map<String, DbSum> work = new HashMap<>();
        forEachStatement(window, service, Where.jobs(window, service).andIn("name", wanted),
                (statement, ancestry) -> {
                    Ancestry.Entry run = ancestry.placeOf(statement.traceId(), statement.spanId());
                    if (run != null && run.job() && run.service().equals(statement.service())
                            && wanted.contains(run.endpoint())) {
                        work.computeIfAbsent(run.service() + "\0" + run.endpoint(), key -> new DbSum())
                                .add(statement, slowNs);
                    }
                });
        return summed(work);
    }

    /** A database span as the database work reads it: which span, whose, and how long it took. */
    private record Statement(String traceId, String spanId, String service, long durationNs) {
    }

    /**
     * Every database span of the window, of one service or of every one, handed out with
     * the parent-chain walk over the spans it was read with.
     *
     * <p>A database span's nearest entry span of its own service, and a job's run, lie
     * on its parent chain before the chain leaves the service, so the spans of the
     * service are all the walk needs.
     *
     * <p>The spans are one pass over the window, in the order of its index, and the traces
     * {@code tops} names are picked out of it in Java, by a set of ids read first in a
     * statement of their own. Not {@code trace_id IN (SELECT …)}: H2 evaluates such a
     * subquery again for every row of the pass once a commit has changed the table, which
     * a running writer does every flush, and the read then took minutes instead of
     * seconds (storage.adoc#reads).
     *
     * @param tops the spans whose traces are read, or null for every trace of the window
     */
    private void forEachStatement(Window window, @Nullable String service, @Nullable Where tops,
            BiConsumer<Statement, Ancestry> consumer) {
        Set<String> wanted = tops == null ? null
                : traceIds(sql, "SELECT DISTINCT trace_id FROM span WHERE " + tops.sql(), tops.params());
        if (wanted != null && wanted.isEmpty()) {
            return;
        }
        Where where = Where.window(window, service);
        Ancestry.Builder walk = new Ancestry.Builder();
        List<Statement> statements = new ArrayList<>();
        sql.forEach("SELECT " + Ancestry.COLUMNS + ", query_id, duration_ns FROM span WHERE " + where.sql(),
                where.params(), rs -> {
                    if (wanted != null && !wanted.contains(rs.getString("trace_id"))) {
                        return;
                    }
                    walk.add(rs);
                    if (rs.getString("query_id") != null) {
                        statements.add(new Statement(rs.getString("trace_id"), rs.getString("span_id"),
                                rs.getString("service"), rs.getLong("duration_ns")));
                    }
                });
        Ancestry ancestry = walk.build();
        for (Statement statement : statements) {
            consumer.accept(statement, ancestry);
        }
    }

    /**
     * The distinct trace ids a statement answers in its first column: the traces a
     * pass over the window then picks out, so that no pass tests its rows against a
     * subquery (storage.adoc#reads).
     */
    static Set<String> traceIds(Sql sql, String statement, List<Object> params) {
        Set<String> ids = new HashSet<>();
        sql.forEach(statement, params, rs -> ids.add(rs.getString(1)));
        return ids;
    }

    /** The database work of one endpoint or job, summed a statement at a time. */
    private static final class DbSum {
        private long calls;
        private long totalNs;
        private long slowCalls;

        /** @param slowNs {@code slow.query.ms} in nanoseconds, which a slow call runs past */
        void add(Statement statement, long slowNs) {
            calls++;
            totalNs += statement.durationNs();
            if (statement.durationNs() > slowNs) {
                slowCalls++;
            }
        }

        DbWork work() {
            return new DbWork(calls, Rows.ms(totalNs), slowCalls);
        }
    }

    private static Map<String, DbWork> summed(Map<String, DbSum> sums) {
        Map<String, DbWork> work = new HashMap<>();
        sums.forEach((key, sum) -> work.put(key, sum.work()));
        return work;
    }

    /**
     * A slow job's runs: the group, and when its newest run in the window started.
     *
     * @param newestStartMs the {@code start_ms} of the newest run, by which the run's
     *                      attributes are read without a scan of the service's window
     */
    record JobRuns(SlowGroup group, long newestStartMs) {
    }

    /**
     * The job groups of the window whose p95 exceeds {@code slow.request.ms}, the
     * heaviest first (storage.adoc).
     *
     * <p>Every one of them: the threshold is a {@code HAVING}, so a slow job that ranks
     * low by total time is still a finding (findings.adoc#slow-job). It is
     * {@link #queryGroups} over the runs of the jobs, grouped by service and span name.
     */
    List<JobRuns> slowJobGroups(Window window, @Nullable String service) {
        Where where = Where.jobs(window, service);
        return sql.query("SELECT service, name, COUNT(*) AS runs,"
                        + " PERCENTILE_DISC(0.5) WITHIN GROUP (ORDER BY duration_ns) AS p50_ns,"
                        + " " + SpanSql.P95 + " AS p95_ns,"
                        + " MAX(duration_ns) AS max_ns, SUM(duration_ns) AS total_ns,"
                        + " MAX(start_ms) AS newest_ms FROM span WHERE "
                        + where.sql() + " GROUP BY service, name"
                        + " HAVING " + SpanSql.slowerThan(SpanSql.P95, tingles.slowRequestMs())
                        + " ORDER BY total_ns DESC, service, name",
                where.params(), rs -> new JobRuns(new SlowGroup(rs.getString("service"), rs.getString("name"),
                        rs.getLong("runs"), Rows.ms(rs, "p50_ns"), Rows.ms(rs, "p95_ns"),
                        Rows.ms(rs, "max_ns"), Rows.ms(rs, "total_ns")), rs.getLong("newest_ms")));
    }

    private Map<String, Map<String, Long>> statusCodes(Where where) {
        Map<String, Map<String, Long>> byEndpoint = new HashMap<>();
        sql.forEach("SELECT endpoint_id, http_status, COUNT(*) AS calls FROM span WHERE " + where.sql()
                + " AND http_status IS NOT NULL GROUP BY endpoint_id, http_status", where.params(), rs ->
                        byEndpoint.computeIfAbsent(rs.getString("endpoint_id"), id -> new TreeMap<>())
                                .put(String.valueOf(rs.getInt("http_status")), rs.getLong("calls")));
        return byEndpoint;
    }

    // --- queries -------------------------------------------------------------

    public List<Stats.QueryStats> queries(Window window, @Nullable String service,
            @Nullable String sort, int limit, @Nullable String queryId) {
        return queries(window, service, sort, limit, queryId, () -> Ancestry.of(sql, window, service));
    }

    /**
     * The same, with the parent-chain walk handed in, so that the rules of one
     * answer that each need it read the window's spans for it once.
     *
     * <p>The walk must be the one of this window over the traces that have a span
     * of {@code service}, or over every trace when it is null.
     */
    List<Stats.QueryStats> queries(Window window, @Nullable String service, @Nullable String sort,
            int limit, @Nullable String queryId, Supplier<Ancestry> ancestry) {
        return withSchema(withCallers(queryGroups(window, service, sort, limit, queryId), window,
                ancestry, false));
    }

    /**
     * Every query group whose p95 exceeds {@code slow.query.ms}, heaviest first, with
     * its callers and its schema block: the candidates of a {@code slow-query} finding.
     *
     * <p>The threshold is a {@code HAVING} rather than a filter over the top of a
     * list, so a slow group that ranks low by total time is still one
     * (findings.adoc#slow-query). The callers are the requests and jobs alone, so a health
     * check that ran the statement more often than any request does not name the finding.
     */
    List<Stats.QueryStats> slowQueries(Window window, @Nullable String service,
            Supplier<Ancestry> ancestry) {
        return withSchema(withCallers(slowQueryGroups(window, service), window, ancestry, true));
    }

    /**
     * The same groups alone, with no callers and no schema block, for a finding's state.
     *
     * <p>A statement an ignored endpoint ran is no finding (configuration.adoc#ignored-endpoints),
     * so the groups are aggregated and judged over the other spans in one pass: a hundred fast
     * health checks running the statement an endpoint runs slowly neither dilute its p95 below
     * the threshold nor count among its calls.
     */
    List<Stats.QueryStats> slowQueryGroups(Window window, @Nullable String service) {
        return queryGroups(window, service, "total", ALL_GROUPS, null,
                SpanSql.slowerThan(SpanSql.P95, tingles.slowQueryMs()), true);
    }

    /**
     * The statements of the window slower than {@code slow.query.ms}, counted over the spans
     * no ignored endpoint ran, as the {@code slow-query} rule reads them: what
     * {@code check --max-slow-queries} counts over the whole window (check.adoc#rules).
     */
    long slowStatements(Window window, @Nullable String service) {
        Where where = Where.window(window, service).and("query_id IS NOT NULL")
                .and(SpanSql.slowerThan(tingles.slowQueryMs())).and(SpanSql.NOT_IGNORED);
        return sql.count("SELECT COUNT(*) FROM span WHERE " + where.sql(), where.params());
    }

    /**
     * The query groups alone: the aggregate, with no callers and no schema block.
     *
     * <p>What a finding's state needs from the previous run, where only which groups
     * crossed a threshold matters (findings.adoc#state).
     */
    List<Stats.QueryStats> queryGroups(Window window, @Nullable String service,
            @Nullable String sort, int limit, @Nullable String queryId) {
        return queryGroups(window, service, sort, limit, queryId, null, false);
    }

    /**
     * The same, keeping only the groups that satisfy {@code having}, an aggregate condition,
     * and, when {@code withoutIgnored}, over the spans no ignored endpoint ran.
     */
    private List<Stats.QueryStats> queryGroups(Window window, @Nullable String service,
            @Nullable String sort, int limit, @Nullable String queryId, @Nullable String having,
            boolean withoutIgnored) {
        Where where = Where.window(window, service).and("query_id IS NOT NULL");
        if (queryId != null) {
            where = where.and("query_id = ?", queryId);
        }
        if (withoutIgnored) {
            where = where.and(SpanSql.NOT_IGNORED);
        }
        String order = switch (sort == null ? "total" : sort) {
            case "avg" -> "SUM(duration_ns) / COUNT(*) DESC";   // an alias cannot sit inside an ORDER BY expression in H2
            case "p95" -> "p95_ns DESC";
            case "max" -> "max_ns DESC";
            case "calls" -> "calls DESC";
            default -> "total_ns DESC";
        };
        String query = "SELECT query_id, service, MAX(db_system) AS db_sys, MAX(db_namespace) AS db_ns,"
                + " MAX(db_operation) AS db_op, MAX(db_table) AS db_tbl, MAX(db_statement) AS stmt,"
                + " COUNT(*) AS calls, " + SpanSql.ERRORS + " AS errors,"
                + " SUM(duration_ns) AS total_ns, MAX(duration_ns) AS max_ns, MAX(start_ms) AS last_seen,"
                + " SUM(CASE WHEN " + SpanSql.slowerThan(tingles.slowQueryMs())
                + " THEN 1 ELSE 0 END) AS slow_calls, "
                + PERCENTILES + " FROM span WHERE " + where.sql()
                + " GROUP BY query_id, service"
                + (having == null ? "" : " HAVING " + having)
                + " ORDER BY " + order + ", query_id LIMIT " + Math.max(1, limit);

        return sql.query(query, where.params(), rs -> {
            long calls = rs.getLong("calls");
            double totalMs = Rows.ms(rs, "total_ns");
            return new Stats.QueryStats(rs.getString("query_id"), rs.getString("service"),
                    rs.getString("db_sys"), rs.getString("db_ns"), rs.getString("db_op"),
                    rs.getString("db_tbl"), rs.getString("stmt"), calls, rs.getLong("errors"),
                    calls == 0 ? 0 : totalMs / calls, Rows.ms(rs, "p50_ns"), Rows.ms(rs, "p95_ns"),
                    Rows.ms(rs, "max_ns"), totalMs, rs.getLong("slow_calls"), List.of(),
                    rs.getLong("last_seen"), null);
        });
    }

    /**
     * The schema block of every group, read from the catalog once per service.
     *
     * <p>A window has a handful of services and a hundred query groups, so the
     * catalog is read per service rather than per statement; the matching itself is
     * Java over what came back (storage.adoc#reads).
     */
    private List<Stats.QueryStats> withSchema(List<Stats.QueryStats> stats) {
        Map<String, Map<String, List<Catalog.Table>>> byService = new HashMap<>();
        List<Stats.QueryStats> withSchema = new ArrayList<>(stats.size());
        for (Stats.QueryStats query : stats) {
            SchemaBlock block = SchemaBlock.of(query.statement(),
                    byService.computeIfAbsent(query.service(), catalog::forService));
            withSchema.add(query.withSchema(block));
        }
        return withSchema;
    }

    /**
     * The endpoint each query was issued from: the nearest entry span up the
     * parent chain, within the trace, or the job at its root when there is none
     * ({@link Ancestry#placeOf}).
     *
     * <p>A query id hashes its service (storage.adoc), so every span read here is a
     * span of the groups' service, and the walk over that service's traces reaches
     * every entry span the walk over all of them would.
     *
     * @param withoutIgnored whether to leave out the spans an ignored endpoint ran, as a
     *     finding's callers do; the queries page lists every caller
     */
    private List<Stats.QueryStats> withCallers(List<Stats.QueryStats> stats, Window window,
            Supplier<Ancestry> ancestors, boolean withoutIgnored) {
        if (stats.isEmpty()) {
            return stats;
        }
        Set<String> ids = new LinkedHashSet<>();
        for (Stats.QueryStats query : stats) {
            ids.add(query.queryId());
        }
        Ancestry ancestry = ancestors.get();
        Map<String, Map<String, Long>> callers = new HashMap<>();
        Map<String, Map<String, String>> callerService = new HashMap<>();
        Map<String, Map<String, String>> callerEndpointId = new HashMap<>();
        Where where = Where.window(window, null).andIn("query_id", ids);
        if (withoutIgnored) {
            where = where.and(SpanSql.NOT_IGNORED);
        }
        sql.forEach("SELECT query_id, trace_id, span_id, service FROM span WHERE " + where.sql(),
                where.params(), rs -> {
                    String queryId = rs.getString("query_id");
                    Ancestry.Entry entry = ancestry.placeOf(rs.getString("trace_id"), rs.getString("span_id"));
                    String name = entry == null ? Ancestry.NO_ENDPOINT : entry.endpoint();
                    callers.computeIfAbsent(queryId, id -> new LinkedHashMap<>())
                            .merge(name, 1L, Long::sum);
                    callerService.computeIfAbsent(queryId, id -> new HashMap<>())
                            .putIfAbsent(name, entry == null ? rs.getString("service") : entry.service());
                    if (entry != null && entry.endpointId() != null) {
                        callerEndpointId.computeIfAbsent(queryId, id -> new HashMap<>())
                                .putIfAbsent(name, entry.endpointId());
                    }
                });

        List<Stats.QueryStats> withCallers = new ArrayList<>(stats.size());
        for (Stats.QueryStats query : stats) {
            List<Stats.Caller> list = new ArrayList<>();
            Map<String, String> endpointIds = callerEndpointId.getOrDefault(query.queryId(), Map.of());
            callers.getOrDefault(query.queryId(), Map.of()).forEach((name, count) ->
                    list.add(new Stats.Caller(name,
                            callerService.getOrDefault(query.queryId(), Map.of())
                                    .getOrDefault(name, query.service()), count,
                            endpointIds.get(name))));
            list.sort(Stats.Caller.MOST_FIRST);
            withCallers.add(query.withCallers(list));
        }
        return withCallers;
    }

    /**
     * The attributes of one span per query group, for the {@code code.*} frames: the
     * newest that carries {@code code.stacktrace}, which the extension writes on a slow
     * statement and on the fifth repeat of one (findings.adoc#code), else the newest.
     * The slow-query rule and the query page read this one span, so they name the same frames.
     */
    public Map<String, Map<String, Object>> querySamples(Window window, Set<String> queryIds) {
        Where where = Where.window(window, null).andIn("query_id", queryIds);
        Map<String, Map<String, Object>> samples = new HashMap<>();
        sql.forEach("SELECT * FROM (SELECT query_id, attributes,"
                + " ROW_NUMBER() OVER (PARTITION BY query_id"
                + " ORDER BY CASE WHEN attributes LIKE '%\"code.stacktrace\"%' THEN 0 ELSE 1 END,"
                + " start_ms DESC, id DESC) AS rn"
                + " FROM span WHERE " + where.sql() + ") WHERE rn = 1", where.params(), rs ->
                        samples.put(rs.getString("query_id"),
                                AttrJson.decode(rs.getString("attributes"))));
        return samples;
    }

    /** Calls and p95 per bucket for one query group. */
    public Stats.Buckets queryBuckets(Window window, String queryId) {
        return groupBuckets(window, "query_id = ?", queryId);
    }

    /** Occurrences per bucket for one error group. */
    public Stats.Buckets errorBuckets(Window window, String errorId) {
        return groupBuckets(window, SpanSql.NOT_IGNORED + " AND error_id = ?", errorId);
    }

    /** The most points an error group's {@code series} has: a sparkline, not a chart. */
    public static final int ERROR_SERIES_POINTS = 30;

    /**
     * Occurrences per bucket for each of these error groups, as the errors page
     * draws them (api.adoc#error-group, {@code ErrorGroup.series}).
     *
     * <p>The buckets are the window's, the ones the Overview charts, merged
     * {@code ceil(n / 30)} at a time from the oldest, so a sparkline has at most
     * {@value #ERROR_SERIES_POINTS} points whatever the range. A group with no
     * occurrence in the window gets zeros.
     */
    public Map<String, long[]> errorSeries(Window window, List<String> errorIds) {
        Map<String, long[]> series = new HashMap<>();
        if (errorIds.isEmpty()) {
            return series;
        }
        int buckets = window.bucketCount();
        int merge = (buckets + ERROR_SERIES_POINTS - 1) / ERROR_SERIES_POINTS;
        int points = (buckets + merge - 1) / merge;
        for (String id : errorIds) {
            series.put(id, new long[points]);
        }
        Where where = Where.window(window, null).and("error").andIn("error_id", errorIds)
                .and(SpanSql.NOT_IGNORED);
        sql.forEach("SELECT error_id, " + window.bucketExpression() + " AS b, COUNT(*) AS calls"
                + " FROM span WHERE " + where.sql() + " GROUP BY error_id, " + window.bucketExpression(),
                where.params(), rs -> {
                    int i = window.slotOf(rs.getLong("b"));
                    long[] counts = series.get(rs.getString("error_id"));
                    if (counts != null && i >= 0) {
                        counts[i / merge] += rs.getLong("calls");
                    }
                });
        return series;
    }

    private Stats.Buckets groupBuckets(Window window, String predicate, String id) {
        Where where = Where.window(window, null).and(predicate, id);
        long[] t = window.bucketStarts();
        long[] counts = new long[t.length];
        long[] errors = new long[t.length];
        double[] p95 = new double[t.length];
        sql.forEach("SELECT " + window.bucketExpression() + " AS b, COUNT(*) AS calls,"
                + " " + SpanSql.ERRORS + " AS errors, " + PERCENTILES
                + " FROM span WHERE " + where.sql() + " GROUP BY " + window.bucketExpression(),
                where.params(), rs -> {
                    int i = window.slotOf(rs.getLong("b"));
                    if (i >= 0) {
                        counts[i] = rs.getLong("calls");
                        errors[i] = rs.getLong("errors");
                        p95[i] = Rows.ms(rs, "p95_ns");
                    }
                });
        return new Stats.Buckets(t, counts, errors, new double[t.length], p95, new double[t.length],
                ResponseBuckets.emptySeries(t.length));
    }

    // --- errors --------------------------------------------------------------

    public List<Stats.ErrorGroup> errors(Window window, @Nullable String service, int limit,
            @Nullable String errorId) {
        return errors(window, service, limit, errorId, () -> Ancestry.of(sql, window, service));
    }

    /** The same, with the parent-chain walk handed in, as {@link #queries} takes it. */
    List<Stats.ErrorGroup> errors(Window window, @Nullable String service, int limit,
            @Nullable String errorId, Supplier<Ancestry> ancestry) {
        List<Stats.ErrorGroup> groups = errorGroups(window, service, limit, errorId);
        if (groups.isEmpty()) {
            return groups;
        }
        Set<String> ids = new LinkedHashSet<>();
        for (Stats.ErrorGroup group : groups) {
            ids.add(group.errorId());
        }
        Map<String, Stats.ErrorSample> samples = errorSamples(window, ids);
        Map<String, List<Stats.EndpointCount>> endpoints = errorEndpoints(window, ids, ancestry);
        Map<String, Stats.ErrorCall> calls = errorCalls(window, groups);

        List<Stats.ErrorGroup> complete = new ArrayList<>(groups.size());
        for (Stats.ErrorGroup group : groups) {
            complete.add(group.withDetail(endpoints.getOrDefault(group.errorId(), List.of()),
                    samples.get(group.errorId()), calls.get(group.errorId())));
        }
        return complete;
    }

    /**
     * The groups whose occurrences are mostly failed outbound HTTP calls, by error id.
     *
     * <p>Such a span carries {@code error.type} {@code 500} and no message, so without its
     * target the group would say only {@code 500}: the call's name and target are in the
     * attributes, which are read here for the failed calls of the window alone
     * (findings.adoc#error).
     */
    private Map<String, Stats.ErrorCall> errorCalls(Window window, List<Stats.ErrorGroup> groups) {
        Map<String, Long> counts = new HashMap<>();
        for (Stats.ErrorGroup group : groups) {
            counts.put(group.errorId(), group.count());
        }
        Where where = Where.window(window, null).and("error").and("kind = 'CLIENT'")
                .and("category = 'http'").andIn("error_id", counts.keySet());
        Map<String, Map<String, Long>> byGroup = new HashMap<>();
        Map<String, String> names = new HashMap<>();
        sql.forEach("SELECT error_id, " + Rows.SPAN_COLUMNS + " FROM span WHERE " + where.sql(),
                where.params(), rs -> {
                    SpanRecord span = Rows.span(rs);
                    String call = callName(span);
                    byGroup.computeIfAbsent(rs.getString("error_id"), id -> new HashMap<>())
                            .merge(call, 1L, Long::sum);
                    names.putIfAbsent(call, span.name());
                });
        Map<String, Stats.ErrorCall> calls = new HashMap<>();
        byGroup.forEach((errorId, byCall) -> {
            long total = 0;
            String top = null;
            long most = 0;
            for (Map.Entry<String, Long> each : byCall.entrySet()) {
                long count = each.getValue();
                total += count;
                if (top == null || count > most || (count == most && each.getKey().compareTo(top) < 0)) {
                    top = each.getKey();
                    most = count;
                }
            }
            if (top != null && total * 2 > counts.getOrDefault(errorId, 0L)) {
                calls.put(errorId, new Stats.ErrorCall(top, Objects.requireNonNull(names.get(top),
                        "every call was named")));
            }
        });
        return calls;
    }

    /**
     * The error groups alone: the aggregate, with no sample and no endpoints, which
     * is what a finding's state needs from the previous run (findings.adoc#state).
     */
    List<Stats.ErrorGroup> errorGroups(Window window, @Nullable String service, int limit,
            @Nullable String errorId) {
        Where where = Where.window(window, service).and("error").and("error_id IS NOT NULL")
                .and(SpanSql.NOT_IGNORED);
        if (errorId != null) {
            where = where.and("error_id = ?", errorId);
        }
        String query = "SELECT error_id, service, MAX(error_type) AS type, MAX(error_message) AS message,"
                + " COUNT(*) AS count, MIN(start_ms) AS first_seen, MAX(start_ms) AS last_seen"
                + " FROM span WHERE " + where.sql()
                + " GROUP BY error_id, service ORDER BY count DESC, error_id LIMIT " + Math.max(1, limit);

        return sql.query(query, where.params(), rs ->
                new Stats.ErrorGroup(rs.getString("error_id"), rs.getString("service"),
                        rs.getString("type"), Ids.normaliseMessage(rs.getString("message")),
                        rs.getLong("count"), rs.getLong("first_seen"), rs.getLong("last_seen"),
                        List.of(), null, null));
    }

    /**
     * Every error group with the call it is, and still no sample and no endpoints: what a
     * comparison names a row by (api.adoc#compare).
     */
    List<Stats.ErrorGroup> errorGroupsWithCalls(Window window, @Nullable String service) {
        List<Stats.ErrorGroup> groups = errorGroups(window, service, ALL_GROUPS, null);
        if (groups.isEmpty()) {
            return groups;
        }
        Map<String, Stats.ErrorCall> calls = errorCalls(window, groups);
        List<Stats.ErrorGroup> named = new ArrayList<>(groups.size());
        for (Stats.ErrorGroup group : groups) {
            named.add(group.withDetail(List.of(), null, calls.get(group.errorId())));
        }
        return named;
    }

    private Map<String, Stats.ErrorSample> errorSamples(Window window, Set<String> ids) {
        Where where = Where.window(window, null).andIn("error_id", ids).and(SpanSql.NOT_IGNORED);
        String query = "SELECT * FROM (SELECT error_id, trace_id, span_id, start_ms, error_message, events,"
                + " ROW_NUMBER() OVER (PARTITION BY error_id ORDER BY start_ms DESC, id DESC) AS rn"
                + " FROM span WHERE " + where.sql() + ") WHERE rn = 1";
        Map<String, Stats.ErrorSample> samples = new HashMap<>();
        sql.forEach(query, where.params(), rs -> {
            String stacktrace = null;
            for (SpanRecord.SpanEvent event : AttrJson.decodeEvents(rs.getString("events"))) {
                Object trace = event.attributes().get("exception.stacktrace");
                if (trace != null) {
                    stacktrace = String.valueOf(trace);
                }
            }
            samples.put(rs.getString("error_id"), new Stats.ErrorSample(rs.getString("trace_id"),
                    rs.getString("span_id"), rs.getLong("start_ms"), rs.getString("error_message"),
                    stacktrace));
        });
        return samples;
    }

    /** Where each error group occurred; an error id hashes its service, as a query id does. */
    private Map<String, List<Stats.EndpointCount>> errorEndpoints(Window window, Set<String> ids,
            Supplier<Ancestry> ancestors) {
        Ancestry ancestry = ancestors.get();
        Where where = Where.window(window, null).andIn("error_id", ids).and(SpanSql.NOT_IGNORED);
        Map<String, Map<String, Long>> counts = new LinkedHashMap<>();
        Map<String, Map<String, String>> endpointIds = new HashMap<>();
        sql.forEach("SELECT error_id, trace_id, span_id FROM span WHERE " + where.sql(), where.params(), rs -> {
            String errorId = rs.getString("error_id");
            Ancestry.Entry entry = ancestry.placeOf(rs.getString("trace_id"), rs.getString("span_id"));
            String name = entry == null ? Ancestry.NO_ENDPOINT : entry.endpoint();
            counts.computeIfAbsent(errorId, id -> new LinkedHashMap<>()).merge(name, 1L, Long::sum);
            if (entry != null && entry.endpointId() != null) {
                endpointIds.computeIfAbsent(errorId, id -> new HashMap<>())
                        .putIfAbsent(name, entry.endpointId());
            }
        });
        Map<String, List<Stats.EndpointCount>> endpoints = new HashMap<>();
        counts.forEach((errorId, byEndpoint) -> {
            List<Stats.EndpointCount> list = new ArrayList<>();
            Map<String, String> pages = endpointIds.getOrDefault(errorId, Map.of());
            byEndpoint.forEach((name, count) ->
                    list.add(new Stats.EndpointCount(name, count, pages.get(name))));
            list.sort(Stats.EndpointCount.MOST_FIRST);
            endpoints.put(errorId, list);
        });
        return endpoints;
    }

    // --- traces --------------------------------------------------------------

    /** Newest first, the trace id breaking a tie: the order of the trace list (api.adoc#traces). */
    private static final Comparator<Stats.TraceSummary> NEWEST_TRACE_FIRST =
            Comparator.comparingLong(Stats.TraceSummary::start).reversed()
                    .thenComparing(Stats.TraceSummary::traceId, Comparator.reverseOrder());

    /**
     * The traces of the window, newest first. By request, the traces that hold a matching
     * entry span are read by their ids, in lists of 500 each ordered and cut to the limit,
     * and the lists are merged in Java: the ids come from one range of the entry spans'
     * index, and no trace row is tested against a subquery (forEachStatement).
     */
    public List<Stats.TraceSummary> traces(TraceFilter filter) {
        Where where = traceWhere(filter, true);
        String tail = " ORDER BY t.start_ms DESC, t.trace_id DESC LIMIT " + Math.max(1, filter.limit());
        if (!filter.byEntry()) {
            return withRootSummaries(sql.query("SELECT * FROM trace t WHERE " + where.sql() + tail, where.params(),
                    Rows::trace));
        }
        List<Stats.TraceSummary> traces = new ArrayList<>();
        for (List<String> chunk : Sql.chunks(List.copyOf(entryTraceIds(filter)))) {
            Where keys = where.andIn("t.trace_id", chunk);
            traces.addAll(sql.query("SELECT * FROM trace t WHERE " + keys.sql() + tail, keys.params(), Rows::trace));
        }
        traces.sort(NEWEST_TRACE_FIRST);
        int limit = Math.max(1, filter.limit());
        return withRootSummaries(traces.size() > limit ? List.copyOf(traces.subList(0, limit)) : traces);
    }

    /**
     * The same traces, each with its root span's summary, which an answer that shows a trace
     * needs and a finding that only names it does not.
     *
     * <p>A summary is made from the span's attributes and no column holds it, so it is read
     * after the list is cut: a join in the list itself would seek the root span of every trace
     * the window holds to keep one page of them (storage.adoc#reads).
     */
    public List<Stats.TraceSummary> withRootSummaries(List<Stats.TraceSummary> traces) {
        Map<String, String> summaries = rootSummaries(traces);
        List<Stats.TraceSummary> summarised = new ArrayList<>(traces.size());
        for (Stats.TraceSummary trace : traces) {
            summarised.add(trace.withRootSummary(summaries.get(trace.traceId())));
        }
        return summarised;
    }

    /** The summary of each trace's root span, by trace id, leaving out a root span not stored. */
    private Map<String, String> rootSummaries(List<Stats.TraceSummary> traces) {
        Map<String, String> summaries = new HashMap<>();
        for (List<Stats.TraceSummary> chunk : Sql.chunks(traces)) {
            List<Object> ids = new ArrayList<>(chunk.size());
            chunk.forEach(trace -> ids.add(trace.traceId()));
            sql.forEach("SELECT s.* FROM trace t JOIN span s ON s.trace_id = t.trace_id"
                    + " AND s.span_id = t.root_span_id WHERE t.trace_id IN ("
                    + Sql.placeholders(ids.size()) + ")", ids, rs -> {
                        SpanRecord root = Rows.span(rs);
                        summaries.put(root.traceId(), root.summary());
                    });
        }
        return summaries;
    }

    public long traceTotal(TraceFilter filter) {
        Where where = traceWhere(filter, false);
        if (!filter.byEntry()) {
            return sql.count("SELECT COUNT(*) FROM trace t WHERE " + where.sql(), where.params());
        }
        long total = 0;
        for (List<String> chunk : Sql.chunks(List.copyOf(entryTraceIds(filter)))) {
            Where keys = where.andIn("t.trace_id", chunk);
            total += sql.count("SELECT COUNT(*) FROM trace t WHERE " + keys.sql(), keys.params());
        }
        return total;
    }

    private Where traceWhere(TraceFilter filter, boolean paging) {
        Window window = filter.window();
        Where where;
        if (filter.byEntry()) {
            // A trace starts no later than any of its spans: the bound on the trace narrows the
            // read, and the window itself is the entry span's (entryTraceIds).
            where = new Where("t.start_ms <= ?", window.to());
        } else {
            where = new Where("t.start_ms BETWEEN ? AND ?", window.from(), window.to());
        }
        Long before = filter.before();
        if (paging && before != null) {
            where = filter.beforeId() == null
                    ? where.and("t.start_ms < ?", before)
                    : where.and("(t.start_ms < ? OR (t.start_ms = ? AND t.trace_id < ?))",
                            before, before, filter.beforeId());
        }
        if (!filter.byEntry()) {
            where = measuredOn(where, "t", filter);
            if (filter.service() != null) {
                where = where.and("EXISTS (SELECT 1 FROM span s WHERE s.trace_id = t.trace_id"
                        + " AND s.service = ?)", filter.service());
            }
            if (filter.endpointId() != null) {
                where = where.and("EXISTS (SELECT 1 FROM span s WHERE s.trace_id = t.trace_id"
                        + " AND s.endpoint_id = ?)", filter.endpointId());
            }
        }
        if (filter.q() != null && !filter.q().isBlank()) {
            where = searching(where, filter.q());
        }
        return where;
    }

    /**
     * {@code where} and "a span of the trace holds {@code q}, or the trace id starts with it"
     * (api.adoc#free-text-search).
     *
     * <p>The id is compared on the {@code trace} row the window is already reading, and first, so
     * it adds no scan, and a row it matches reads no span. Only a {@code q} that can be an id
     * asks: any other text leaves the statement as it was.
     */
    private static Where searching(Where where, String q) {
        Where attributes = containingInJson("s.attributes", q);
        List<Object> params = new ArrayList<>(List.of(likeContaining(q)));
        params.addAll(attributes.params());
        String spans = "EXISTS (SELECT 1 FROM span s WHERE s.trace_id = t.trace_id"
                + " AND (LOWER(s.name) LIKE ? ESCAPE '\\' OR " + attributes.sql() + "))";
        String id = q.strip();
        if (!TRACE_ID_PREFIX.matcher(id).matches()) {
            return where.and(spans, params.toArray());
        }
        params.add(0, id.toLowerCase(Locale.ROOT) + "%");
        return where.and("(t.trace_id LIKE ? OR " + spans + ")", params.toArray());
    }

    /**
     * {@code where} and the duration bounds and the status on the rows of {@code alias}, a
     * trace or a span: {@code minMs} is open and {@code maxMs} closed, as the Response
     * summary's buckets are (api.adoc#traces).
     */
    private static Where measuredOn(Where where, String alias, TraceFilter filter) {
        if (filter.minMs() != null) {
            where = where.and(alias + ".duration_ns > ?", nanos(filter.minMs()));
        }
        if (filter.maxMs() != null) {
            where = where.and(alias + ".duration_ns <= ?", nanos(filter.maxMs()));
        }
        if ("error".equals(filter.status())) {
            where = where.and(alias + ".error");
        } else if ("ok".equals(filter.status())) {
            where = where.and("NOT " + alias + ".error");
        }
        return where;
    }

    /**
     * The traces with an entry span that starts in the window, is of the service and the
     * endpoint, and has the duration and the status: a point the Scatter draws, a request
     * a Response summary bar counts.
     */
    private Set<String> entryTraceIds(TraceFilter filter) {
        Window window = filter.window();
        Where span = new Where("s.entry AND s.start_ms BETWEEN ? AND ?", window.from(), window.to());
        if (filter.service() != null) {
            span = span.and("s.service = ?", filter.service());
        }
        if (filter.endpointId() != null) {
            span = span.and("s.endpoint_id = ?", filter.endpointId());
        }
        span = measuredOn(span, "s", filter);
        return traceIds(sql, "SELECT DISTINCT s.trace_id FROM span s WHERE " + span.sql(), span.params());
    }

    /**
     * "A column of attribute JSON contains {@code text}", case-insensitively: the text as it
     * reads, and, when the JSON writer escapes any of its characters, the text as the JSON
     * holds it. A quote, a backslash or a control character of a value is written escaped,
     * so {@code C:\Users} is stored as {@code C:\\Users} (api.adoc#free-text-search).
     */
    private static Where containingInJson(String column, String text) {
        String like = "LOWER(" + column + ") LIKE ? ESCAPE '\\'";
        String escaped = jsonEscaped(text);
        return escaped.equals(text) ? new Where(like, likeContaining(text))
                : new Where("(" + like + " OR " + like + ")", likeContaining(text), likeContaining(escaped));
    }

    /** The text as the JSON writer writes it inside a string, without the quotes around it. */
    private static String jsonEscaped(String text) {
        String json = AttrJson.toJson(text).toJson();
        return json.substring(1, json.length() - 1);
    }

    /**
     * Milliseconds as nanoseconds, saturating at the ends of a long: multiplied here
     * rather than in SQL, where H2 types {@code ? * 1000000} as a 32-bit integer and
     * overflows past 2,147 ms.
     */
    static long nanos(long ms) {
        long limit = Long.MAX_VALUE / 1_000_000L;
        if (ms > limit) {
            return Long.MAX_VALUE;
        }
        return ms < -limit ? Long.MIN_VALUE : ms * 1_000_000L;
    }

    /**
     * A LIKE pattern for "contains {@code text}", case-insensitively: its own
     * {@code %}, {@code _} and {@code \\} match themselves, so {@code 100%} is a
     * substring and not a prefix (api.adoc#free-text-search).
     */
    static String likeContaining(String text) {
        String escaped = text.toLowerCase(Locale.ROOT)
                .replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_");
        return "%" + escaped + "%";
    }

    public @Nullable TraceDetail trace(String traceId) {
        Map<String, SpanGroups> groups = new HashMap<>();
        // A failed span of an ignored endpoint's request keeps its id in the row, and is in no group.
        List<SpanRecord> spans = sql.query("SELECT " + Rows.SPAN_COLUMNS + ", endpoint_id, query_id,"
                + " CASE WHEN error_id IS NOT NULL AND " + SpanSql.NOT_IGNORED + " THEN error_id END AS error_group"
                + " FROM span WHERE trace_id = ? ORDER BY start_ns, span_id", List.of(traceId), rs -> {
                    SpanRecord span = Rows.span(rs);
                    groups.put(span.spanId(), new SpanGroups(rs.getString("endpoint_id"),
                            rs.getString("query_id"), rs.getString("error_group")));
                    return span;
                });
        if (spans.isEmpty()) {
            return null;
        }
        long start = Long.MAX_VALUE;
        long end = Long.MIN_VALUE;
        Set<String> serviceNames = new LinkedHashSet<>();
        for (SpanRecord span : spans) {
            start = Math.min(start, span.startNanos());
            end = Math.max(end, span.endNanos());
            serviceNames.add(span.service());
        }
        List<LogRecord> logs = sql.query("SELECT * FROM log WHERE trace_id = ? ORDER BY at_ms",
                List.of(traceId), Rows::log);
        return new TraceDetail(traceId, start / 1_000_000L, end / 1_000_000L,
                Rows.ms(Math.max(0, end - start)), List.copyOf(serviceNames), sorted(spans), logs, groups);
    }

    /**
     * Parents before children, each group by start; the waterfall draws in this order.
     *
     * <p>Siblings that start in the same nanosecond are ordered by their span id, so two
     * readings of one trace list its spans alike (cli.adoc#text-rendering).
     */
    static List<SpanRecord> sorted(List<SpanRecord> spans) {
        return SpanTree.of(spans).ordered();
    }

    /**
     * Which spans a trace must contain: those of one endpoint, query group, error group
     * or job.
     *
     * <p>Each carries its own SQL over the span aliased {@code s} and its parameters, so a
     * caller names a group rather than writing a predicate.
     */
    public static final class SpanMatch {

        private final String predicate;
        private final List<Object> params;

        private SpanMatch(String predicate, Object... params) {
            this.predicate = predicate;
            this.params = List.of(params);
        }

        public static SpanMatch endpoint(String endpointId) {
            return new SpanMatch("s.endpoint_id = ?", endpointId);
        }

        public static SpanMatch query(String queryId) {
            return new SpanMatch("s.query_id = ?", queryId);
        }

        public static SpanMatch error(String errorId) {
            return new SpanMatch("s.error_id = ?", errorId);
        }

        /** The runs of one job: its root {@code INTERNAL} spans (design.adoc#endpoint-identity). */
        public static SpanMatch job(String service, String name) {
            return new SpanMatch(SpanSql.job("s.") + " AND s.service = ? AND s.name = ?", service, name);
        }

        /** Spans by name alone, which no answer asks for and a test of the ordering does. */
        static SpanMatch named(String name) {
            return new SpanMatch("s.name = ?", name);
        }
    }

    /**
     * Which traces come first: those whose matching span was the slowest, or the newest;
     * the trace id breaks a tie.
     */
    public enum TraceOrder { SLOWEST, NEWEST }

    /**
     * The traces of the window that contain a span the match names, in the order asked for.
     *
     * <p>{@link TraceOrder#SLOWEST} orders them by the slowest matching span each holds,
     * not by the trace's duration: a trace is as often slow for its caller's reasons as
     * for the group's, and the evidence of a slow query is a trace in which that query
     * was slow (findings.adoc#fields).
     */
    public List<Stats.TraceSummary> tracesContaining(Window window, SpanMatch match, int limit,
            TraceOrder order) {
        if (order == TraceOrder.SLOWEST) {
            List<Stats.TraceSummary> traces = new ArrayList<>();
            for (MatchedTrace matched : slowestMatching(window, match, limit)) {
                traces.add(matched.trace());
            }
            return traces;
        }
        List<Object> params = new ArrayList<>(match.params);
        params.add(window.from());
        params.add(window.to());
        // The matching span is what has to start in the window, not the trace: a request in
        // it whose trace began before it, under a job, is counted in its group and is its
        // evidence too. The matching spans are read once, by the predicate's index, and the
        // span's own window makes that read a range of the (…, start_ms) index, the window's
        // share of the group rather than its whole history (storage.adoc). Their traces are
        // then read by the key, in lists of ids rather than through an IN (SELECT …), which
        // H2 evaluates again for every trace row once a writer has committed (forEachStatement).
        Set<String> ids = traceIds(sql, "SELECT DISTINCT s.trace_id FROM span s WHERE " + match.predicate
                + " AND s.start_ms BETWEEN ? AND ?", params);
        List<Stats.TraceSummary> traces = new ArrayList<>();
        for (List<String> chunk : Sql.chunks(List.copyOf(ids))) {
            List<Object> keys = new ArrayList<>(chunk);
            keys.add(window.to());
            traces.addAll(sql.query("SELECT * FROM trace t WHERE t.trace_id IN (" + Sql.placeholders(chunk.size())
                    + ") AND t.start_ms <= ?", keys, Rows::trace));
        }
        // The trace id breaks a tie, so the same window names the same evidence (findings.adoc).
        traces.sort(Comparator.comparingLong(Stats.TraceSummary::start).reversed()
                .thenComparing(Stats.TraceSummary::traceId));
        return traces.size() > Math.max(1, limit) ? List.copyOf(traces.subList(0, Math.max(1, limit))) : traces;
    }

    /**
     * A trace and the slowest span in it that a match names, which is what a list of the
     * slowest is ordered by (api.adoc#endpoints).
     */
    public record MatchedTrace(Stats.TraceSummary trace, double matchMs) {
    }

    /**
     * The traces of the window that contain a span the match names, slowest first by the
     * slowest matching span each holds, with that span's duration: the order of
     * {@link TraceOrder#SLOWEST}, each trace with its root span's summary.
     */
    public List<MatchedTrace> slowestContaining(Window window, SpanMatch match, int limit) {
        List<MatchedTrace> slowest = slowestMatching(window, match, limit);
        List<Stats.TraceSummary> traces = new ArrayList<>(slowest.size());
        slowest.forEach(matched -> traces.add(matched.trace()));
        List<Stats.TraceSummary> summarised = withRootSummaries(traces);
        List<MatchedTrace> matched = new ArrayList<>(slowest.size());
        for (int i = 0; i < slowest.size(); i++) {
            matched.add(new MatchedTrace(summarised.get(i), slowest.get(i).matchMs()));
        }
        return matched;
    }

    private List<MatchedTrace> slowestMatching(Window window, SpanMatch match, int limit) {
        List<Object> params = new ArrayList<>(match.params);
        params.add(window.from());
        params.add(window.to());
        params.add(window.to());
        // The matching spans are grouped by trace in one read of the predicate's index,
        // and their trace rows are then read by the key. The matching span is what has to
        // start in the window, not the trace, as in tracesContaining.
        return sql.query("SELECT t.*, m.match_ns FROM (SELECT s.trace_id, MAX(s.duration_ns) AS match_ns"
                + " FROM span s WHERE " + match.predicate + " AND s.start_ms BETWEEN ? AND ?"
                + " GROUP BY s.trace_id) m JOIN trace t ON t.trace_id = m.trace_id"
                + " WHERE t.start_ms <= ?"
                + " ORDER BY m.match_ns DESC, t.trace_id LIMIT " + Math.max(1, limit),
                params, rs -> new MatchedTrace(Rows.trace(rs), Rows.ms(rs, "match_ns")));
    }

    /**
     * The traces of the window among the given ids, in the order of the ids, the first
     * {@code limit} of them.
     *
     * <p>The caller orders the ids by what makes a trace evidence, such as the duration
     * of the call it holds, which the trace's own duration is not. The ids are
     * {@code trace}'s own key, so this reads only their rows.
     */
    public List<Stats.TraceSummary> tracesAmong(Window window, Collection<String> traceIds, int limit) {
        if (traceIds.isEmpty()) {
            return List.of();
        }
        List<Object> params = new ArrayList<>(traceIds);
        params.add(window.to());
        Map<String, Stats.TraceSummary> byId = new HashMap<>();
        // The ids are those of calls in the window, and a trace that began before it, under
        // a job, holds such a call as well as any other.
        for (Stats.TraceSummary trace : sql.query("SELECT * FROM trace t WHERE t.trace_id IN ("
                + Sql.placeholders(traceIds.size()) + ") AND t.start_ms <= ?", params, Rows::trace)) {
            byId.put(trace.traceId(), trace);
        }
        List<Stats.TraceSummary> ordered = new ArrayList<>();
        for (String traceId : traceIds) {
            Stats.TraceSummary trace = byId.remove(traceId);
            if (trace != null && ordered.size() < Math.max(1, limit)) {
                ordered.add(trace);
            }
        }
        return ordered;
    }

    // --- scatter -------------------------------------------------------------

    /** One entry span as the scatter reads it, before its trace is asked for a slow query. */
    private record ScatterRow(long startMs, long durationNs, String service, String endpoint,
            String traceId, boolean error, boolean slow) {
    }

    public List<Stats.ScatterPoint> scatter(Window window, @Nullable String service,
            @Nullable String endpointId, int limit) {
        Where where = Where.entries(window, service);
        if (endpointId != null) {
            where = where.and("endpoint_id = ?", endpointId);
        }
        List<ScatterRow> rows = sql.query(
                "SELECT start_ms, duration_ns, service, endpoint, name, trace_id, error, slow"
                        + " FROM span WHERE " + where.sql() + " ORDER BY start_ms DESC, id DESC LIMIT "
                        + Math.max(1, limit),
                where.params(), rs -> new ScatterRow(rs.getLong("start_ms"), rs.getLong("duration_ns"),
                        rs.getString("service"),
                        rs.getString("endpoint") != null ? rs.getString("endpoint") : rs.getString("name"),
                        rs.getString("trace_id"), rs.getBoolean("error"), rs.getBoolean("slow")));

        Set<String> traceIds = new HashSet<>();
        for (ScatterRow row : rows) {
            traceIds.add(row.traceId());
        }
        Set<String> withSlowQuery = traceIds.isEmpty() ? Set.of() : new HashSet<>(sql.query(
                "SELECT DISTINCT trace_id FROM span WHERE db_statement IS NOT NULL AND slow"
                        + " AND trace_id IN (" + Sql.placeholders(traceIds.size()) + ")",
                Arrays.asList(traceIds.toArray()), rs -> rs.getString(1)));

        List<Stats.ScatterPoint> points = new ArrayList<>(rows.size());
        for (ScatterRow row : rows) {
            int flags = 0;
            if (row.error()) {
                flags |= Stats.ScatterPoint.ERROR;
            }
            if (row.slow()) {
                flags |= Stats.ScatterPoint.SLOW;
            }
            if (withSlowQuery.contains(row.traceId())) {
                flags |= Stats.ScatterPoint.SLOW_QUERY;
            }
            points.add(new Stats.ScatterPoint(row.startMs(), Rows.ms(row.durationNs()), row.service(),
                    row.endpoint(), row.traceId(), flags));
        }
        return points;
    }

    // --- tingles, logs, dependencies -----------------------------------------

    /**
     * The window's tingles, of one service when {@code service} names one, one row for all the
     * repeats of a service, kind and title: the newest of them, and how many the window holds, so
     * one busy statement neither fills the list nor pushes out what is rarer (api.adoc#tingles).
     * The window functions read the narrow columns alone, and the row joins on its id.
     */
    public List<Stats.FoldedTingle> tingles(Window window, @Nullable String service, int limit) {
        Where where = new Where("at_ms BETWEEN ? AND ?", window.from(), window.to());
        if (service != null) {
            where = where.and("service = ?", service);
        }
        return sql.query("SELECT t.*, f.occurrences FROM tingle t JOIN ("
                        + "SELECT id, COUNT(*) OVER (PARTITION BY service, kind, title) AS occurrences,"
                        + " ROW_NUMBER() OVER (PARTITION BY service, kind, title ORDER BY at_ms DESC, id DESC) AS nth"
                        + " FROM tingle WHERE " + where.sql() + ") f ON t.id = f.id WHERE f.nth = 1"
                        + " ORDER BY t.at_ms DESC, t.id DESC LIMIT " + Math.max(1, limit),
                where.params(),
                rs -> new Stats.FoldedTingle(new Tingle(rs.getString("kind"), rs.getLong("at_ms"),
                        rs.getString("service"), rs.getString("title"), rs.getString("detail"),
                        rs.getString("trace_id"), rs.getString("span_id"), rs.getDouble("duration_ms")),
                        rs.getLong("occurrences")));
    }

    public List<LogRecord> logs(LogFilter filter) {
        Where where = logWhere(filter, true);
        return sql.query("SELECT * FROM log WHERE " + where.sql()
                + " ORDER BY at_ms DESC, id DESC LIMIT " + Math.max(1, filter.limit()),
                where.params(), Rows::log);
    }

    public long logTotal(LogFilter filter) {
        Where where = logWhere(filter, false);
        return sql.count("SELECT COUNT(*) FROM log WHERE " + where.sql(), where.params());
    }

    private Where logWhere(LogFilter filter, boolean paging) {
        Window window = filter.window();
        Where where = new Where("at_ms BETWEEN ? AND ?", window.from(), window.to());
        Long before = filter.before();
        if (paging && before != null) {
            where = filter.beforeId() == null
                    ? where.and("at_ms < ?", before)
                    : where.and("(at_ms < ? OR (at_ms = ? AND id < ?))",
                            before, before, filter.beforeId());
        }
        if (filter.service() != null) {
            where = where.and("service = ?", filter.service());
        }
        if (filter.traceId() != null) {
            where = where.and("trace_id = ?", filter.traceId());
        }
        if (filter.severity() != null) {
            where = where.and("severity_number >= ?",
                    (long) LogRecord.severityFloor(filter.severity()));
        }
        if (filter.q() != null && !filter.q().isBlank()) {
            String like = likeContaining(filter.q());
            Where attributes = containingInJson("attributes", filter.q());
            List<Object> params = new ArrayList<>(List.of(like, like));
            params.addAll(attributes.params());
            // The logger too: a log-error finding's link names its logger in q (pages.adoc#findings).
            where = where.and("(LOWER(body) LIKE ? ESCAPE '\\' OR LOWER(logger) LIKE ? ESCAPE '\\'"
                    + " OR " + attributes.sql() + ")", params.toArray());
        }
        return where;
    }

    /** What one service calls: its outbound spans grouped by target. */
    public List<Stats.Dependency> dependencies(String service, Window window) {
        List<Stats.Dependency> dependencies = new ArrayList<>();
        dependencyCalls(outboundSpans(window, service), Set.of()).forEach((caller, calls) -> {
            CallStats stats = calls.stats();
            dependencies.add(new Stats.Dependency(caller.target().category(), caller.target().target(),
                    stats.calls(), stats.errors(), stats.avgMs(), stats.p95Ms()));
        });
        dependencies.sort((a, b) -> Long.compare(b.calls(), a.calls()));
        return dependencies;
    }

    /** The categories of span that call a dependency: what the dependency list and the map show. */
    private static final String DEPENDENCY_CATEGORIES = "('http', 'db', 'messaging', 'rpc')";

    /**
     * Every outbound span of the window that calls a dependency, of one service or of every
     * one, grouped by the service that called and what it called, with no cap
     * (storage.adoc#reads).
     *
     * <p>An outbound span is one of any kind but {@code SERVER} and {@code CONSUMER}, chosen by
     * kind rather than by the {@code entry} flag, because an ignored endpoint's span is written
     * with {@code entry} false and is still a request the service answered, not a call it made
     * (configuration.adoc#ignored-endpoints). A root {@code CLIENT} or {@code PRODUCER} span is
     * one too: an entry span, as a traced load generator's request is, and a call all the same.
     * The spans are read one by one, because the target of an HTTP call, a queue or an RPC
     * service lives in the attributes ({@link #target}); a database's is two columns, so its
     * attributes are left unread. A group keeps the duration of each call and the count of the failed ones,
     * and nothing of the span.
     *
     * @param where   which spans, {@link #outboundSpans} or fewer
     * @param skipped the outbound spans to leave out, by {@link Ancestry#key}
     */
    private Map<CallerKey, Calls> dependencyCalls(Where where, Set<String> skipped) {
        Map<CallerKey, Calls> byCaller = new LinkedHashMap<>();
        sql.forEach("SELECT trace_id, span_id, parent_span_id, service, name, kind, start_ns, duration_ns,"
                + " status, status_message, scope, error, category, db_system, db_namespace,"
                + " CASE WHEN category = 'db' THEN NULL ELSE attributes END AS attributes,"
                + " CASE WHEN category = 'db' THEN NULL ELSE events END AS events"
                + " FROM span WHERE " + where.sql(), where.params(), rs -> {
                    if (skipped.contains(Ancestry.key(rs.getString("trace_id"), rs.getString("span_id")))) {
                        return;
                    }
                    String category = rs.getString("category");
                    String target = "db".equals(category)
                            ? dbTarget(rs.getString("db_system"), rs.getString("db_namespace"))
                            : target(Rows.span(rs));
                    byCaller.computeIfAbsent(new CallerKey(new TargetKey(category, target), rs.getString("service")),
                            key -> new Calls()).add(Rows.ms(rs, "duration_ns"), rs.getBoolean("error"));
                });
        return byCaller;
    }

    /** The spans of the window that call a dependency, of one service or of every one. */
    private static Where outboundSpans(Window window, @Nullable String service) {
        return Where.window(window, service)
                .and("kind NOT IN ('SERVER', 'CONSUMER')")
                .and("category IN " + DEPENDENCY_CATEGORIES);
    }

    /**
     * The calls of one group, as the map and the dependency list read them: the duration of
     * each and how many failed, which is all {@link CallStats} needs.
     */
    private static final class Calls {
        private double[] durations = new double[8];
        private int size;
        private long errors;

        void add(double durationMs, boolean error) {
            if (size == durations.length) {
                durations = Arrays.copyOf(durations, size * 2);
            }
            durations[size++] = durationMs;
            if (error) {
                errors++;
            }
        }

        void addAll(Calls other) {
            for (int i = 0; i < other.size; i++) {
                add(other.durations[i], false);
            }
            errors += other.errors;
        }

        CallStats stats() {
            return CallStats.of(Arrays.copyOf(durations, size), errors);
        }
    }

    /** What an outbound span called and what kind of dependency it is: one group of calls. */
    private record TargetKey(String category, String target) {

        /** The id of the target's node on the map: {@code db:h2:orders}. */
        String nodeId() {
            return Stats.Node.targetId(category, target);
        }
    }

    /**
     * What an outbound span called, as the dependency list and the service map name
     * it: a host and port, a database, a queue, an RPC service.
     *
     * <p>Public because a {@code slow-external} finding groups by the same value
     * (findings.adoc#slow-external), and two readings of "what did this call go to" would be two
     * different names for one dependency.
     */
    public static String target(SpanRecord span) {
        return switch (span.category()) {
            case "db" -> dbTarget(span.dbSystem(), span.dbNamespace());
            case "messaging" -> {
                String destination = span.attr("messaging.destination.name", "messaging.destination");
                yield destination == null ? String.valueOf(span.attr("messaging.system")) : destination;
            }
            case "rpc" -> {
                String rpcService = span.attr("rpc.service");
                yield rpcService == null ? hostPort(span) : rpcService;
            }
            default -> hostPort(span);
        };
    }

    /** A database as a target: {@code h2:orders}, the system alone when there is no namespace. */
    private static String dbTarget(@Nullable String dbSystem, @Nullable String dbNamespace) {
        String system = dbSystem == null ? "db" : dbSystem;
        return dbNamespace == null ? system : system + ":" + dbNamespace;
    }

    private static String hostPort(SpanRecord span) {
        String host = span.serverAddress();
        if (host == null) {
            return "unknown";
        }
        Long port = span.serverPort();
        return port == null ? host : host + ":" + port;
    }

    /**
     * {@code GET localhost:8081/api/books/?}: what two outbound calls have to share
     * to be the same call (findings.adoc#repeated-call).
     *
     * <p>The span's name, the dependency {@link #target}, and the path and query of
     * {@code url.full} with every run of digits replaced, which is what a loop
     * varies. The host is taken from the target rather than from the URL, so the port
     * stays a port rather than becoming {@code ?}, and the status is left out because
     * the same call can answer differently for two items.
     *
     * <p>Public and shared, because an {@code n-plus-one-http} finding groups on it
     * and the aggregated hot spans name an outbound call with it: one call has one
     * name wherever it is reported.
     */
    public static String callName(SpanRecord span) {
        String target = target(span);
        String url = span.attr("url.full");
        if (url == null) {
            return span.name() + " " + target;
        }
        return span.name() + " " + target + Ids.normaliseDigits(pathOf(url));
    }

    /** The path and query of an absolute URL, or the whole of it when it is not one. */
    private static String pathOf(String url) {
        try {
            URI parsed = URI.create(url);
            String path = parsed.getRawPath();
            if (path == null) {
                return url;
            }
            String query = parsed.getRawQuery();
            return query == null ? path : path + "?" + query;
        } catch (IllegalArgumentException notAUrl) {
            return url;
        }
    }

    /**
     * One outbound HTTP call as the rules over outbound calls read it: the names it is
     * grouped by, its measures, and whether it carries {@code code.stacktrace}, but not
     * its attributes, which a finding reads again for the one call its code comes from.
     *
     * @param target  the dependency {@link #target}
     * @param call    the {@link #callName}
     * @param located whether the call carries {@code code.stacktrace}
     */
    public record OutboundCall(String traceId, String spanId, String service, String name,
            String target, String call, long startNanos, long durationNanos, boolean error,
            boolean located) {

        public double durationMillis() {
            return Rows.ms(durationNanos);
        }

        public long startMillis() {
            return startNanos / 1_000_000L;
        }
    }

    /**
     * Every outbound HTTP call of the window, with no cap.
     *
     * <p>Read rather than aggregated because the group a {@code slow-external}
     * finding is about is {@code (service, target, span name)} and the target lives
     * in the attributes rather than in a column ({@link #target}). Every row is read,
     * because a finding's numbers count every call and every request of the window
     * (findings.adoc#n-plus-one-http); a row is kept as an {@link OutboundCall}, its
     * repeated names shared, rather than as the span with its attributes. A call an ignored
     * endpoint made is left out, because it is no finding (configuration.adoc#ignored-endpoints).
     */
    public List<OutboundCall> outboundHttp(Window window, @Nullable String service) {
        Where where = Where.window(window, service).and("kind = 'CLIENT'").and("category = 'http'")
                .and(SpanSql.NOT_IGNORED);
        Map<String, String> shared = new HashMap<>();
        List<OutboundCall> calls = new ArrayList<>();
        sql.forEach("SELECT " + Rows.SPAN_COLUMNS + " FROM span WHERE " + where.sql(),
                where.params(), rs -> {
                    SpanRecord span = Rows.span(rs);
                    calls.add(new OutboundCall(span.traceId(), span.spanId(),
                            shared.computeIfAbsent(span.service(), s -> s),
                            shared.computeIfAbsent(span.name(), s -> s),
                            shared.computeIfAbsent(target(span), s -> s),
                            shared.computeIfAbsent(callName(span), s -> s),
                            span.startNanos(), span.durationNanos(), span.isError(),
                            span.attributes().containsKey("code.stacktrace")));
                });
        return calls;
    }

    /** Where {@link #percentile} rounds a position up: past half, and not at it. */
    private static final BigDecimal HALF = BigDecimal.valueOf(0.5);

    /**
     * The definition H2's {@code PERCENTILE_DISC} uses, which is not the SQL standard's
     * nearest rank: the value at position {@code f · (n − 1)} from zero, rounded half
     * down, so p95 over eleven calls is the tenth and not the eleventh. The position is
     * computed in decimal, as H2 computes it, so no binary rounding moves it.
     */
    static double percentile(double[] sorted, double fraction) {
        if (sorted.length == 0) {
            return 0;
        }
        BigDecimal position = BigDecimal.valueOf(sorted.length - 1L).multiply(BigDecimal.valueOf(fraction));
        int index = position.intValue();
        if (position.subtract(BigDecimal.valueOf(index)).compareTo(HALF) > 0) {
            index++;
        }
        return sorted[Math.min(sorted.length - 1, Math.max(0, index))];
    }

    // --- where the time went -------------------------------------------------

    /** One summary a set of traces spent self time in (findings.adoc#time). */
    public record HotSpan(String name, String category, double selfMs, double share, long count) {
    }

    /**
     * Where a set of traces spent their time: the three hottest summaries and the
     * four shares.
     *
     * @param hotSpans  the largest {@code selfMs} first, at most three, empty when
     *        there is nothing to read
     * @param breakdown {@code db}, {@code http}, {@code internal} and {@code self},
     *        summing to 1; empty when {@code hotSpans} is
     */
    public record TimeSplit(List<HotSpan> hotSpans, Map<String, Double> breakdown) {

        public static final TimeSplit NONE = new TimeSplit(List.of(), Map.of());

        /**
         * The split of a set of spans, whole traces of one service as {@link #timeSplit}
         * reads them.
         *
         * <p>The top spans are the ones {@code top} picks: the endpoint's own entry spans,
         * the job's runs. Only what lies under them counts, down to the next entry span,
         * which is a request of its own: a call the service makes to itself, a message
         * it consumes itself. A top span's own self time is {@code self}, unless the top
         * span is itself an outbound call, which has no code of its own. Every other
         * span's self time goes to {@code db}, {@code http} or {@code internal} by its
         * category, and to the summary it is named by.
         *
         * <p>The self times are taken inside the top span: each child counts only the
         * part of it that lies inside its parent, so an {@code @Async} child that runs
         * on after the response adds only what it did before. The shares are taken over
         * the sum of the self times, which is the top spans' summed duration unless
         * children ran at once; then their overlap counts in each, and the four shares
         * still sum to 1.
         *
         * @param top   the group's own top spans
         * @param entry the entry spans among the spans, each of which is a request's top span
         */
        static TimeSplit of(List<SpanRecord> spans, Predicate<SpanRecord> top,
                Predicate<SpanRecord> entry) {
            if (spans.isEmpty()) {
                return NONE;
            }
            IdentityHashMap<SpanRecord, Long> self = selfUnderTheTops(spans, top, entry);

            double totalMs = 0;
            // Insertion order is the order the JSON and the text print, so it is written out
            // rather than taken from a Map.of, whose iteration order is not specified.
            Map<String, Double> shares = new LinkedHashMap<>();
            for (String bucket : BUCKETS) {
                shares.put(bucket, 0.0);
            }
            Map<String, HotSpanSum> hottest = new LinkedHashMap<>();
            for (SpanRecord span : spans) {
                Long nanos = self.get(span);
                if (nanos == null) {
                    // Under none of the top spans: another request of the service, or another job.
                    continue;
                }
                double selfMs = Rows.ms(nanos);
                totalMs += selfMs;
                if (top.test(span) && !isOutboundCall(span)) {
                    // A top span: the entry span of a request, the root span of a job. Its own
                    // self time is the request's own code. A root call, a traced load
                    // generator's request, has no code of its own: its time is the wait on
                    // the call, which is a call like any other.
                    shares.merge("self", selfMs, Double::sum);
                    continue;
                }
                String bucket = switch (span.category()) {
                    case "db", "http" -> span.category();
                    default -> "internal";
                };
                shares.merge(bucket, selfMs, Double::sum);
                // An outbound call is named as an n-plus-one-http names it, so the same call
                // reads the same in both; everything else is its summary, digits replaced.
                String name = "http".equals(span.category()) && "CLIENT".equals(span.kind())
                        ? callName(span) : Ids.normaliseDigits(span.summary());
                hottest.computeIfAbsent(span.category() + "\0" + name,
                        key -> new HotSpanSum(name, span.category())).add(selfMs);
            }
            if (totalMs <= 0) {
                return NONE;
            }

            double total = totalMs;
            shares.replaceAll((bucket, ms) -> Math.min(1, ms / total));
            List<HotSpan> hotSpans = new ArrayList<>();
            // Keyed by category and summary, but named by the summary alone: two categories
            // never produce the same one, and the key is not what a reader wants to see.
            for (HotSpanSum summed : hottest.values()) {
                hotSpans.add(new HotSpan(summed.name, summed.category, summed.selfMs,
                        Math.min(1, summed.selfMs / total), summed.count));
            }
            hotSpans.sort(Comparator.comparingDouble(HotSpan::selfMs).reversed()
                    .thenComparing(HotSpan::name));
            return new TimeSplit(
                    List.copyOf(hotSpans.subList(0, Math.min(HOT_SPANS, hotSpans.size()))),
                    Collections.unmodifiableMap(shares));
        }

        /**
         * The self time of every span under the top spans {@code top} picks, down to the
         * next entry span, each span clipped to the part of its parent it ran in; a top span
         * is not clipped, as it is a request of its own. Walked with a stack, as a deep trace
         * nests further than the call stack goes.
         *
         * <p>Each trace is a tree of its own: a span id is unique within its trace only, and
         * an SDK that numbers its spans per trace repeats them in every one.
         *
         * <p>A span under none of the top spans is not in the answer.
         */
        static IdentityHashMap<SpanRecord, Long> selfUnderTheTops(List<SpanRecord> spans,
                Predicate<SpanRecord> top, Predicate<SpanRecord> entry) {
            Map<String, List<SpanRecord>> byTrace = new LinkedHashMap<>();
            for (SpanRecord span : spans) {
                byTrace.computeIfAbsent(span.traceId(), id -> new ArrayList<>()).add(span);
            }
            IdentityHashMap<SpanRecord, Long> self = new IdentityHashMap<>();
            for (List<SpanRecord> trace : byTrace.values()) {
                walk(SpanTree.of(trace), trace, top, entry, self);
            }
            return self;
        }

        /** {@link #selfUnderTheTops} over the spans of one trace, into {@code self}. */
        private static void walk(SpanTree tree, List<SpanRecord> spans, Predicate<SpanRecord> top,
                Predicate<SpanRecord> entry, IdentityHashMap<SpanRecord, Long> self) {
            Deque<Clipped> stack = new ArrayDeque<>();
            for (SpanRecord span : spans) {
                if (top.test(span)) {
                    stack.push(new Clipped(span, span.startNanos(), span.endNanos()));
                }
            }
            while (!stack.isEmpty()) {
                Clipped clipped = stack.pop();
                if (self.containsKey(clipped.span())) {
                    continue;
                }
                List<SpanRecord> children = new ArrayList<>();
                for (SpanRecord child : tree.children(clipped.span())) {
                    if (!entry.test(child)) {
                        children.add(child);
                    }
                }
                long covered = coveredNanos(children, clipped.from(), clipped.to());
                self.put(clipped.span(), Math.max(0, clipped.to() - clipped.from() - covered));
                for (SpanRecord child : children) {
                    long from = Math.min(Math.max(child.startNanos(), clipped.from()), clipped.to());
                    long to = Math.max(from, Math.min(child.endNanos(), clipped.to()));
                    stack.push(new Clipped(child, from, to));
                }
            }
        }

        /** Whether a span waits on something outside the process: a {@code CLIENT} or a {@code PRODUCER} span. */
        private static boolean isOutboundCall(SpanRecord span) {
            return "CLIENT".equals(span.kind()) || "PRODUCER".equals(span.kind());
        }

        /** A span and the part of it inside its parent, as {@link #selfUnderTheTops} walks it. */
        private record Clipped(SpanRecord span, long from, long to) {
        }
    }

    /**
     * The spans of a sample as a time split reads them (findings.adoc#time): the spans of
     * one service in whole traces, which of them are entry spans, and which are the
     * group's own top spans. Both sets go by identity, as {@link SpanTree} does.
     */
    record SampleSpans(List<SpanRecord> spans, Set<SpanRecord> tops, Set<SpanRecord> entries) {

        static final SampleSpans NONE = new SampleSpans(List.of(), Set.of(), Set.of());

        TimeSplit split() {
            return TimeSplit.of(spans, tops::contains, entries::contains);
        }

        /** The self time of every span under the top spans, as {@link #split} takes it. */
        IdentityHashMap<SpanRecord, Long> selfUnderTheTops() {
            return TimeSplit.selfUnderTheTops(spans, tops::contains, entries::contains);
        }
    }

    /** How much of {@code from} to {@code to} the spans cover together, each clipped to it. */
    private static long coveredNanos(List<SpanRecord> spans, long from, long to) {
        List<SpanRecord> byStart = new ArrayList<>(spans);
        byStart.sort(Comparator.comparingLong(SpanRecord::startNanos));
        long covered = 0;
        long reached = from;
        for (SpanRecord span : byStart) {
            long start = Math.max(span.startNanos(), reached);
            long end = Math.min(span.endNanos(), to);
            if (end > start) {
                covered += end - start;
                reached = end;
            }
        }
        return covered;
    }

    /**
     * The traces of the sample whose spans of {@code service} are read: in the
     * sample's order, each whole, until the next would take the read past
     * {@value #MAX_SAMPLE_SPANS} spans (findings.adoc#time).
     *
     * <p>A trace read in part would cut off whatever lies under a parent it missed,
     * which moves database time into {@code self}; a whole trace fewer keeps every
     * share true of the traces it names. The first trace is always read, as the trace
     * page reads it.
     */
    private List<String> wholeTraces(Window window, String service, List<String> traceIds) {
        if (traceIds.isEmpty()) {
            return List.of();
        }
        Where where = Where.window(window, service).andIn("trace_id", traceIds);
        Map<String, Long> counts = new HashMap<>();
        // By trace, as timeSplit reads them: the service's index would read every span of
        // the service in the window for a sample of twenty traces (storage.adoc#reads).
        sql.forEach("SELECT trace_id, COUNT(*) AS spans FROM span USE INDEX (span_trace) WHERE " + where.sql()
                        + " GROUP BY trace_id",
                where.params(), rs -> counts.put(rs.getString("trace_id"), rs.getLong("spans")));
        List<String> whole = new ArrayList<>();
        long read = 0;
        for (String traceId : traceIds) {
            long spans = counts.getOrDefault(traceId, 0L);
            if (spans == 0) {
                continue;
            }
            if (!whole.isEmpty() && read + spans > MAX_SAMPLE_SPANS) {
                break;
            }
            whole.add(traceId);
            read += spans;
        }
        return whole;
    }

    /** How many summaries a {@link TimeSplit} names (findings.adoc#time). */
    private static final int HOT_SPANS = 3;

    /** The four shares of a breakdown, in the order they are written (findings.adoc#time). */
    private static final List<String> BUCKETS = List.of("db", "http", "internal", "self");

    /** The self time and the spans of one summary, summed as a time split reads them. */
    private static final class HotSpanSum {
        final String name;
        final String category;
        double selfMs;
        long count;

        HotSpanSum(String name, String category) {
            this.name = name;
            this.category = category;
        }

        void add(double ms) {
            selfMs += ms;
            count++;
        }
    }

    /**
     * The aggregated answer to "where did the time go", over one sample of traces.
     *
     * <p>One trace is an anecdote, so a {@code slow-endpoint} and a {@code slow-job}
     * ask it over the twenty slowest traces they have (findings.adoc#time),
     * and the endpoint page asks it over the twenty it already shows. It is
     * read out of the spans rather than out of an aggregate, because a summary is
     * built from the attributes and not from a column, which is why the sample is
     * bounded rather than the window.
     *
     * <p>Only the spans of {@code service} under the group's own top spans count, the
     * rule {@link #databaseWork} already uses: the database work of a downstream
     * service belongs to that service's own endpoint, and leaving its server span out
     * is what makes the wait on an outbound call land in {@code http} where the caller
     * can see it. A request the service makes to itself, or a message it consumes
     * itself, is a request of its own in the same way.
     *
     * @param tops the group's own top spans: an endpoint's entry spans, a job's runs
     */
    public TimeSplit timeSplit(Window window, String service, SpanMatch tops, List<String> traceIds) {
        return sampleSpans(window, service, tops, traceIds).split();
    }

    /** The spans of a sample a time split reads, the whole traces of {@link #wholeTraces}. */
    SampleSpans sampleSpans(Window window, String service, SpanMatch tops, List<String> traceIds) {
        List<String> whole = wholeTraces(window, service, traceIds);
        if (whole.isEmpty()) {
            return SampleSpans.NONE;
        }
        Where where = Where.window(window, service).andIn("trace_id", whole);
        List<Object> params = new ArrayList<>(tops.params);
        params.addAll(where.params());
        List<SpanRecord> spans = new ArrayList<>();
        Set<SpanRecord> own = Collections.newSetFromMap(new IdentityHashMap<>());
        Set<SpanRecord> entries = Collections.newSetFromMap(new IdentityHashMap<>());
        // By trace: the sample is a few traces out of the service's window, and the
        // trace index reads their spans alone where the service's reads the window.
        sql.forEach("SELECT " + Rows.SPAN_COLUMNS + ", entry, CASE WHEN " + tops.predicate
                + " THEN TRUE ELSE FALSE END AS own FROM span s USE INDEX (span_trace) WHERE " + where.sql(),
                params, rs -> {
                    SpanRecord span = Rows.span(rs);
                    spans.add(span);
                    if (rs.getBoolean("entry")) {
                        entries.add(span);
                    }
                    if (rs.getBoolean("own")) {
                        own.add(span);
                    }
                });
        return new SampleSpans(spans, own, entries);
    }

    // --- the service map -----------------------------------------------------

    /**
     * The topology of the window: who called whom, as the map draws it.
     *
     * <p>Four reads make it. The self-join over parent and child spans finds the
     * calls between two traced services; the entry spans with no stored parent are
     * the traffic from outside, which becomes the {@code user} node; the outbound
     * spans are the databases, hosts and queues nobody traces. An outbound span
     * whose child is an entry span called a traced service, so it is dropped from the
     * third: a call to {@code localhost:8081} shows as a call to the bookstore when
     * the bookstore is traced too, and an HTTP or RPC call a service makes to itself
     * shows as nothing, as the first read draws no edge from a service to itself. A
     * message a service consumes itself stays a call to its destination.
     *
     * <p>The second and third reads judge a span by what is not stored, which may yet land, so
     * a span that may be waiting for the other half of its call counts only once it has settled
     * ({@link #SETTLE_MS}). That is one rule with no branch on whether the window ends now: over a
     * window that ended long enough ago it holds for every span, so such a window reads the same
     * whenever it is asked.
     *
     * <p>A service node's numbers are the {@link Stats.ServiceSummary} numbers, so
     * the map and the service page can never disagree.
     *
     * @param now the time on the server's clock, which a span's end is compared with
     */
    public Stats.ServiceMap map(Window window, long now) {
        Map<String, Stats.ServiceSummary> summaries = new LinkedHashMap<>();
        Set<String> named = new LinkedHashSet<>();
        for (Stats.ServiceSummary summary : services(window)) {
            summaries.put(summary.name(), summary);
            if (summary.totals().requests() > 0) {
                named.add(summary.name());
            }
        }
        long settled = now - SETTLE_MS;
        List<Stats.Edge> edges = new ArrayList<>(serviceEdges(window));
        edges.addAll(userEdges(window, settled));
        Targets targets = targets(window, settled);
        edges.addAll(targets.edges());
        // A service with no request of its own, a worker whose jobs still call a
        // database, is on the map through the edges it starts, and a consumer through the edge
        // from its destination: one node per service.
        for (Stats.Edge edge : edges) {
            String caller = Stats.Node.serviceOf(edge.from());
            if (caller != null) {
                named.add(caller);
            }
            String callee = Stats.Node.serviceOf(edge.to());
            if (callee != null) {
                named.add(callee);
            }
        }

        Map<String, Stats.Node> nodes = new LinkedHashMap<>();
        nodes.put("user", Stats.Node.user());
        for (String name : named) {
            Stats.ServiceSummary summary = summaries.getOrDefault(name,
                    new Stats.ServiceSummary(name, null, false, 0, 0, Stats.Totals.EMPTY,
                            new long[window.bucketCount()], false));
            nodes.put(Stats.Node.serviceId(name), Stats.Node.service(summary));
        }
        for (Stats.Node target : targets.nodes()) {
            nodes.put(target.id(), target);
        }

        Set<String> connected = new HashSet<>();
        for (Stats.Edge edge : edges) {
            connected.add(edge.from());
            connected.add(edge.to());
        }
        List<Stats.Node> listed = new ArrayList<>();
        for (Stats.Node node : nodes.values()) {
            if (connected.contains(node.id())) {
                listed.add(node);
            }
        }
        listed.sort(Queries::byNodeOrder);
        edges.sort((a, b) -> Long.compare(b.calls(), a.calls()));
        return new Stats.ServiceMap(listed, edges);
    }

    /** The user first, then the services by name, then everything they call. */
    private static int byNodeOrder(Stats.Node a, Stats.Node b) {
        int rank = Integer.compare(rank(a), rank(b));
        return rank != 0 ? rank : a.name().compareTo(b.name());
    }

    private static int rank(Stats.Node node) {
        if ("user".equals(node.kind())) {
            return 0;
        }
        return node.isService() ? 1 : 2;
    }

    /**
     * Whether the span {@code p} is a call to a messaging destination: an outbound span of the
     * {@code messaging} category, which the map draws as a call to the destination's node whoever
     * consumes the message ({@link #targets}).
     */
    private static final String CALLS_A_DESTINATION =
            "(p.category = 'messaging' AND p.kind NOT IN ('SERVER', 'CONSUMER'))";

    /**
     * One edge per pair of services whose spans are parent and child in a trace, but for a message:
     * a consumer in another service is an edge from the destination ({@link #targets}).
     */
    private List<Stats.Edge> serviceEdges(Window window) {
        return sql.query(
                "SELECT p.service AS caller, c.service AS callee, COUNT(*) AS calls,"
                        + " SUM(CASE WHEN c.error THEN 1 ELSE 0 END) AS errors,"
                        + " SUM(c.duration_ns) AS total_ns,"
                        + " PERCENTILE_DISC(0.95) WITHIN GROUP (ORDER BY c.duration_ns) AS p95_ns"
                        + " FROM span c JOIN span p ON p.trace_id = c.trace_id"
                        + " AND p.span_id = c.parent_span_id"
                        + " WHERE c.start_ms BETWEEN ? AND ? AND c.entry AND p.service <> c.service"
                        + " AND NOT " + CALLS_A_DESTINATION
                        + " GROUP BY p.service, c.service",
                List.of(window.from(), window.to()), rs -> edge(rs,
                        Stats.Node.serviceId(rs.getString("caller")),
                        Stats.Node.serviceId(rs.getString("callee"))));
    }

    /**
     * Entry spans that nothing traced started: the traffic from outside. A span with no parent is
     * that at once, and one whose parent is not stored once that parent could have landed: its
     * caller may be a traced service whose client span is still on its way.
     *
     * @param settled the time a span must have ended before ({@link #SETTLE_MS})
     */
    private List<Stats.Edge> userEdges(Window window, long settled) {
        return sql.query("SELECT c.service AS callee, COUNT(*) AS calls,"
                        + " SUM(CASE WHEN c.error THEN 1 ELSE 0 END) AS errors,"
                        + " SUM(c.duration_ns) AS total_ns,"
                        + " PERCENTILE_DISC(0.95) WITHIN GROUP (ORDER BY c.duration_ns) AS p95_ns"
                        + " FROM span c WHERE c.start_ms BETWEEN ? AND ? AND c.entry"
                        + " AND c.kind IN ('SERVER', 'CONSUMER')"
                        + " AND (c.parent_span_id IS NULL OR (c.start_ms + c.duration_ns / 1000000 < ?"
                        + " AND NOT EXISTS (SELECT 1 FROM span p"
                        + " WHERE p.trace_id = c.trace_id AND p.span_id = c.parent_span_id)))"
                        + " GROUP BY c.service",
                List.of(window.from(), window.to(), settled), rs -> edge(rs, "user",
                        Stats.Node.serviceId(rs.getString("callee"))));
    }

    /**
     * An edge of the map from an aggregate row of {@code calls}, {@code errors},
     * {@code total_ns} and {@code p95_ns}.
     */
    private static Stats.Edge edge(ResultSet rs, String from, String to) throws SQLException {
        long calls = rs.getLong("calls");
        return new Stats.Edge(from, to, calls, rs.getLong("errors"),
                calls == 0 ? 0 : Rows.ms(rs, "total_ns") / calls, Rows.ms(rs, "p95_ns"));
    }

    /** The nodes of the dependencies nobody traces, and the edges of the services that call them. */
    private record Targets(List<Stats.Node> nodes, List<Stats.Edge> edges) {
    }

    /** One service calling one dependency: an edge of the map. */
    private record CallerKey(TargetKey target, String service) {
    }

    /**
     * The databases, hosts and queues every service calls, and one edge per caller.
     * An outbound span whose child is a {@code SERVER} or {@code CONSUMER} span called a
     * traced service, and is left out: a call to another service is already a
     * {@code service → service} edge, an HTTP or RPC call a service makes to itself is no
     * edge at all, and neither is a call to an ignored endpoint, which is no request. A
     * message went through the broker, so a span that sends one is always a call to the
     * destination, whether or not a consumer has landed and wherever it runs, and a consumer in
     * another service is an edge from the destination to that service: {@code producer → queue →
     * consumer}. One its own service consumes is no edge, since it would run back to where the
     * message came from. They are keyed by trace id and span id together, as {@link Ancestry} keys
     * a span: a span id is unique within its trace only.
     *
     * <p>An {@code http} or {@code rpc} span counts once it has settled, since the server span that
     * would leave it out may still be on its way. A database has no span of its own to wait for, and
     * a queue's consumer may run minutes later, which no wait covers, so both count at once. The end
     * is the start and the duration, because the batch that carries a span leaves after it ends: a
     * long call ends long after it starts.
     *
     * @param settled the time such a span must have ended before ({@link #SETTLE_MS})
     */
    private Targets targets(Window window, long settled) {
        Set<String> toTracedServices = new HashSet<>(sql.query(
                "SELECT DISTINCT c.trace_id, c.parent_span_id FROM span c JOIN span p"
                        + " ON p.trace_id = c.trace_id AND p.span_id = c.parent_span_id"
                        + " WHERE c.start_ms BETWEEN ? AND ? AND c.kind IN ('SERVER', 'CONSUMER')"
                        + " AND NOT " + CALLS_A_DESTINATION
                        + " AND (p.service <> c.service OR p.category IN ('http', 'rpc'))",
                List.of(window.from(), window.to()),
                rs -> Ancestry.key(rs.getString(1), rs.getString(2))));

        Map<CallerKey, Calls> byCaller = dependencyCalls(outboundSpans(window, null)
                .and("(category NOT IN ('http', 'rpc') OR start_ms + duration_ns / 1000000 < ?)", settled),
                toTracedServices);
        Map<TargetKey, Calls> byTarget = new LinkedHashMap<>();
        byCaller.forEach((caller, calls) ->
                byTarget.computeIfAbsent(caller.target(), key -> new Calls()).addAll(calls));
        List<Stats.Node> nodes = new ArrayList<>();
        byTarget.forEach((target, calls) -> {
            CallStats stats = calls.stats();
            nodes.add(Stats.Node.target(target.category(), target.target(),
                    stats.calls(), stats.errors(), stats.avgMs(), stats.p95Ms()));
        });
        List<Stats.Edge> edges = new ArrayList<>();
        byCaller.forEach((caller, calls) -> {
            CallStats stats = calls.stats();
            edges.add(new Stats.Edge(Stats.Node.serviceId(caller.service()), caller.target().nodeId(),
                    stats.calls(), stats.errors(), stats.avgMs(), stats.p95Ms()));
        });
        consumers(window).forEach((consumer, calls) -> {
            // A message sent before the window and consumed in it: the destination is on the map
            // as the source of the edge, with no call of the window to its name.
            if (!byTarget.containsKey(consumer.target())) {
                nodes.add(Stats.Node.target(consumer.target().category(), consumer.target().target(), 0, 0, 0, 0));
                byTarget.put(consumer.target(), new Calls());
            }
            CallStats stats = calls.stats();
            edges.add(new Stats.Edge(consumer.target().nodeId(), Stats.Node.serviceId(consumer.service()),
                    stats.calls(), stats.errors(), stats.avgMs(), stats.p95Ms()));
        });
        return new Targets(nodes, edges);
    }

    /**
     * The entry spans of the window that a call to a messaging destination in another service
     * started, grouped by that destination and the service that consumed: one edge from the
     * destination per consumer. The numbers are the consumers' spans, as a
     * {@code service → service} edge's are the callee's.
     */
    private Map<CallerKey, Calls> consumers(Window window) {
        Map<CallerKey, Calls> byConsumer = new LinkedHashMap<>();
        sql.forEach("SELECT p.trace_id, p.span_id, p.parent_span_id, p.service, p.name, p.kind, p.start_ns,"
                + " p.duration_ns, p.status, p.status_message, p.scope, p.category, p.attributes,"
                + " NULL AS events, c.service AS consumer, c.duration_ns AS consumer_ns, c.error AS consumer_error"
                + " FROM span c JOIN span p ON p.trace_id = c.trace_id AND p.span_id = c.parent_span_id"
                + " WHERE c.start_ms BETWEEN ? AND ? AND c.entry AND p.service <> c.service"
                + " AND " + CALLS_A_DESTINATION, List.of(window.from(), window.to()), rs -> {
                    TargetKey destination = new TargetKey(rs.getString("category"), target(Rows.span(rs)));
                    byConsumer.computeIfAbsent(new CallerKey(destination, rs.getString("consumer")),
                            key -> new Calls()).add(Rows.ms(rs, "consumer_ns"), rs.getBoolean("consumer_error"));
                });
        return byConsumer;
    }

    /**
     * Calls, errors, the mean and the percentiles of {@link #percentile} over a group of calls read
     * row by row: a dependency, a node or an edge of the map, a {@code slow-external}
     * group. One definition, so the map and a finding give one dependency one p95.
     */
    record CallStats(long calls, long errors, double avgMs, double p50Ms, double p95Ms,
            double maxMs, double totalMs) {

        static CallStats ofCalls(List<OutboundCall> calls) {
            return of(calls, OutboundCall::durationMillis, OutboundCall::error);
        }

        static <T> CallStats of(List<T> calls, ToDoubleFunction<T> durationMs, Predicate<T> failed) {
            double[] durations = new double[calls.size()];
            long errors = 0;
            for (int i = 0; i < calls.size(); i++) {
                durations[i] = durationMs.applyAsDouble(calls.get(i));
                if (failed.test(calls.get(i))) {
                    errors++;
                }
            }
            return of(durations, errors);
        }

        /** The same over the durations of the calls in milliseconds, which it sorts, and the count that failed. */
        static CallStats of(double[] durations, long errors) {
            double total = 0;
            for (double duration : durations) {
                total += duration;
            }
            Arrays.sort(durations);
            return new CallStats(durations.length, errors, durations.length == 0 ? 0 : total / durations.length,
                    percentile(durations, 0.5), percentile(durations, 0.95),
                    durations.length == 0 ? 0 : durations[durations.length - 1], total);
        }
    }

    // --- counts --------------------------------------------------------------

    public long spanCount() {
        return sql.count("SELECT COUNT(*) FROM span", List.of());
    }

    public long traceCount() {
        return sql.count("SELECT COUNT(*) FROM trace", List.of());
    }

    public long logCount() {
        return sql.count("SELECT COUNT(*) FROM log", List.of());
    }

    public long metricSeriesCount() {
        return sql.count("SELECT COUNT(*) FROM metric_series", List.of());
    }

    public long oldestSpan() {
        Long value = sql.queryOne("SELECT MIN(start_ms) FROM span", List.of(),
                rs -> rs.getLong(1));
        return value == null ? 0 : value;
    }

    public long oldestLog() {
        Long value = sql.queryOne("SELECT MIN(at_ms) FROM log", List.of(), rs -> rs.getLong(1));
        return value == null ? 0 : value;
    }

    // --- building blocks -----------------------------------------------------

    /**
     * Which entry span a span belongs to, resolved by walking the parent chain.
     *
     * <p>Loaded as six columns over the window once and kept for the length of one
     * request. A recursive SQL walk would be exact to the row, but this answers
     * every query and every error group of one page from a single scan, which
     * storage.adoc accepts at local-development volumes.
     *
     * <p>The maps are keyed by trace id and span id together, as {@link #key} writes
     * them: a span id is unique within its trace only, and a walk never leaves its trace.
     */
    record Ancestry(Map<String, Entry> entries, Map<String, String> parents, Map<String, Entry> roots) {

        /**
         * What a span is attributed to, as a caller or a place, when its chain reaches neither
         * an entry span nor a root span: the chain left the window (api.adoc#callers).
         */
        static final String NO_ENDPOINT = "(no endpoint)";

        /** The columns of a span a walk reads, which {@link Builder#add} takes. */
        static final String COLUMNS = "trace_id, span_id, parent_span_id, entry, endpoint, endpoint_id, service, name, kind";

        /**
         * The entry span itself, so a finding can count the requests it affected.
         *
         * @param endpointId the stored {@code endpoint_id}, null when the entry span has
         *        no endpoint name and {@code endpoint} is its span name
         * @param job        whether it is no entry span but the run of a job, a root
         *        {@code INTERNAL} span (design.adoc#endpoint-identity)
         */
        record Entry(String spanId, String endpoint, String service, @Nullable String endpointId,
                boolean job) {
        }

        /**
         * The walk over the traces of the window that have a span of {@code service}
         * in it, or over every trace when it is null.
         *
         * <p>A walk never leaves its trace, so the traces without a span of the
         * service hold nothing a span of the service can reach: leaving them out
         * changes no answer, and on a store shared by several applications it is
         * most of the rows (storage.adoc#reads).
         */
        static Ancestry of(Sql sql, Window window, @Nullable String service) {
            Where where = Where.window(window, null);
            Builder builder = new Builder();
            if (service == null) {
                sql.forEach("SELECT " + COLUMNS + " FROM span WHERE " + where.sql(), where.params(), builder::add);
                return builder.build();
            }
            // The service's traces are a set read first, and the pass over the window keeps
            // their rows: a subquery in the pass is evaluated again per row under a writer
            // (forEachStatement).
            Where traced = Where.window(window, service);
            Set<String> wanted = traceIds(sql, "SELECT DISTINCT trace_id FROM span WHERE " + traced.sql(),
                    traced.params());
            if (!wanted.isEmpty()) {
                sql.forEach("SELECT " + COLUMNS + " FROM span WHERE " + where.sql(), where.params(), rs -> {
                    if (wanted.contains(rs.getString("trace_id"))) {
                        builder.add(rs);
                    }
                });
            }
            return builder.build();
        }

        /** The maps of a walk, filled from rows that carry {@link #COLUMNS}, in any order. */
        static final class Builder {

            private final Map<String, Entry> entries = new HashMap<>();
            private final Map<String, String> parents = new HashMap<>();
            private final Map<String, Entry> roots = new HashMap<>();

            void add(ResultSet rs) throws SQLException {
                String traceId = rs.getString("trace_id");
                String spanId = rs.getString("span_id");
                String parent = rs.getString("parent_span_id");
                if (parent != null) {
                    parents.put(key(traceId, spanId), key(traceId, parent));
                }
                if (rs.getBoolean("entry")) {
                    String endpoint = rs.getString("endpoint");
                    entries.put(key(traceId, spanId), new Entry(spanId,
                            endpoint == null ? rs.getString("name") : endpoint,
                            rs.getString("service"),
                            endpoint == null ? null : rs.getString("endpoint_id"), false));
                } else if (parent == null) {
                    // A root that is no entry span: a job, named by its span name.
                    roots.put(key(traceId, spanId), new Entry(spanId, rs.getString("name"),
                            rs.getString("service"), null, "INTERNAL".equals(rs.getString("kind"))));
                }
            }

            Ancestry build() {
                return new Ancestry(entries, parents, roots);
            }
        }

        /**
         * Where a span is said to have happened: its entry span, or, when the chain reaches no
         * entry span, the root span it ends at, which in a job's trace names the job
         * (api.adoc#callers). Null when the chain leaves the window.
         *
         * <p>Only a label: what counts requests, such as an N+1, asks {@link #entryOf}.
         */
        @Nullable Entry placeOf(String traceId, @Nullable String spanId) {
            return walk(traceId, spanId, true);
        }

        @Nullable Entry entryOf(String traceId, @Nullable String spanId) {
            return walk(traceId, spanId, false);
        }

        /**
         * The first entry span up the parent chain; else, with {@code toRoot}, the root
         * span the chain ends at. Null when the chain leaves the window, and when it goes
         * round a parent cycle.
         *
         * <p>A chain of any depth reaches its end. A cycle is told by Brent's method: the
         * walk keeps a mark it moves up to where it stands after 1, 2, 4, 8… links, and
         * coming back to the mark is going round a cycle. So a span below a cycle gives
         * up after a few turns of its own trace's cycle, whatever else the window holds.
         */
        private @Nullable Entry walk(String traceId, @Nullable String spanId, boolean toRoot) {
            if (spanId == null) {
                return null;
            }
            String current = key(traceId, spanId);
            String mark = current;
            int stride = 1;
            int climbed = 0;
            while (true) {
                Entry entry = entries.get(current);
                if (entry != null) {
                    return entry;
                }
                String parent = parents.get(current);
                if (parent == null) {
                    // A root, or a span the window does not hold, which is no root of it.
                    return toRoot ? roots.get(current) : null;
                }
                if (parent.equals(mark)) {
                    return null;
                }
                current = parent;
                if (++climbed == stride) {
                    mark = current;
                    stride *= 2;
                    climbed = 0;
                }
            }
        }

        /** A span's key in the maps: its trace id beside its span id, which is unique within the trace only. */
        static String key(String traceId, String spanId) {
            return traceId + "\0" + spanId;
        }
    }
}
