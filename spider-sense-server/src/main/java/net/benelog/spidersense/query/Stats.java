package net.benelog.spidersense.query;

import java.util.Comparator;
import java.util.List;
import java.util.Map;

import org.jspecify.annotations.Nullable;

import net.benelog.spidersense.store.Tingle;

/**
 * The shapes the JSON API answers with, one record per named object in api.adoc.
 *
 * <p>They live together because they are one vocabulary, not one per file: the
 * endpoint list, the service page and the trace list all speak it, and reading
 * the contract in one screen is worth more than the file boundaries.
 *
 * <p>Every duration is milliseconds; every instant is epoch milliseconds. A
 * {@code Long} rather than a {@code long} means "may be absent", which the wire
 * format writes as {@code null}.
 */
public final class Stats {

    private Stats() {
    }

    /**
     * The RED numbers over a window, with the response-time histogram beside them.
     *
     * <p>{@code histogram} is the five counts {@link ResponseBuckets} describes and
     * {@code apdex} is the score they imply, {@code null} when nothing was
     * requested. The percentiles and the maximum are {@link Double#NaN} then, which
     * the wire writes as {@code null} and the text as a dash (api.adoc#nulls): a 0
     * would read as a window that answered instantly.
     */
    // Arrays rather than lists: the histogram is five fixed counts the UI reads
    // positionally, and the wire format is a JSON array either way (api.adoc).
    @SuppressWarnings("ArrayRecordComponent")
    public record Totals(long requests, long errors, double errorRate, double rps,
            double p50Ms, double p95Ms, double p99Ms, double maxMs, long[] histogram,
            @Nullable Double apdex) {

        public static final Totals EMPTY = new Totals(0, 0, 0, 0, Double.NaN, Double.NaN, Double.NaN,
                Double.NaN, ResponseBuckets.empty(), null);
    }

    /**
     * Aligned arrays, one entry per bucket, oldest first. A bucket with no
     * requests writes {@code null} for its percentiles rather than a zero, which
     * would draw a line down to the axis.
     */
    // Arrays rather than lists: these are one chart's aligned series, written to JSON
    // as they are, and boxing every sample would buy nothing (api.adoc).
    @SuppressWarnings("ArrayRecordComponent")
    public record Buckets(long[] t, long[] requests, long[] errors,
            double[] p50Ms, double[] p95Ms, double[] p99Ms, long[][] histogram) {
    }

    /** One entry of the overview's tingles: the newest of its repeats, and how many the window holds. */
    public record FoldedTingle(Tingle newest, long count) {
    }

    // Arrays rather than lists: the sparkline and the histogram are aligned series the
    // UI reads positionally, and the wire format is a JSON array either way (api.adoc).
    @SuppressWarnings("ArrayRecordComponent")
    public record ServiceSummary(String name, @Nullable String language, boolean embedded,
            long firstSeen, long lastSeen, Totals totals, long[] sparkline, boolean hasJvm) {
    }

    // Arrays rather than lists: the histogram is five fixed counts the UI reads
    // positionally, and the wire format is a JSON array either way (api.adoc).
    @SuppressWarnings("ArrayRecordComponent")
    public record EndpointStats(String endpointId, String service, @Nullable String method,
            @Nullable String route, String name, @Nullable String kind, long calls, long errors,
            double errorRate, double rps, double avgMs, double p50Ms, double p95Ms, double p99Ms,
            double maxMs, double totalMs, long[] histogram, @Nullable Double apdex,
            Map<String, Long> statusCodes) {
    }

    /**
     * Which endpoint issued a query, and how often.
     *
     * @param endpointId the endpoint's id, for a link to its page; null for
     *        {@code (no endpoint)} and for an entry span with no endpoint name
     */
    public record Caller(String endpoint, String service, long calls, @Nullable String endpointId) {

        /** A caller with no endpoint page to link to. */
        public Caller(String endpoint, String service, long calls) {
            this(endpoint, service, calls, null);
        }

        /** The most frequent first, and the endpoint name between equals. */
        public static final Comparator<Caller> MOST_FIRST =
                Comparator.comparingLong(Caller::calls).reversed().thenComparing(Caller::endpoint);
    }

    /**
     * One statement over the window, with the endpoints that issued it.
     *
     * @param schema the index catalog of the tables the statement names, or null
     *        when there is none to vouch for (findings.adoc#schema)
     */
    public record QueryStats(String queryId, String service, @Nullable String system,
            @Nullable String namespace, @Nullable String operation, @Nullable String table,
            String statement, long calls, long errors,
            double avgMs, double p50Ms, double p95Ms, double maxMs, double totalMs, long slowCalls,
            List<Caller> callers, long lastSeen, @Nullable SchemaBlock schema) {

        /** The same group, with the endpoints that issued it. */
        public QueryStats withCallers(List<Caller> found) {
            return new QueryStats(queryId, service, system, namespace, operation, table, statement,
                    calls, errors, avgMs, p50Ms, p95Ms, maxMs, totalMs, slowCalls, found, lastSeen,
                    schema);
        }

        /** The same group, with the block its statement and the catalog produced. */
        public QueryStats withSchema(@Nullable SchemaBlock block) {
            return new QueryStats(queryId, service, system, namespace, operation, table, statement,
                    calls, errors, avgMs, p50Ms, p95Ms, maxMs, totalMs, slowCalls, callers, lastSeen,
                    block);
        }
    }

    /**
     * Where an error group occurred, and how often.
     *
     * @param endpointId the endpoint's id, for a link to its page; null for
     *        {@code (no endpoint)} and for an entry span with no endpoint name
     */
    public record EndpointCount(String name, long count, @Nullable String endpointId) {

        /** A place with no endpoint page to link to. */
        public EndpointCount(String name, long count) {
            this(name, count, null);
        }

        /**
         * The most frequent first, and the name between equals, so the endpoint a
         * title names does not depend on the order the rows were read in.
         */
        public static final Comparator<EndpointCount> MOST_FIRST =
                Comparator.comparingLong(EndpointCount::count).reversed()
                        .thenComparing(EndpointCount::name);
    }

    public record ErrorSample(String traceId, String spanId, long at, @Nullable String message,
            @Nullable String stacktrace) {
    }

    /**
     * The outbound HTTP call an error group's occurrences mostly are.
     *
     * @param target the most frequent {@link Queries#callName}, {@code GET localhost:8081/api/flaky}
     * @param name   the span name it starts with
     */
    public record ErrorCall(String target, String name) {
    }

    /**
     * One group of failures.
     *
     * @param call what {@link Queries#errors} found the occurrences to be, when they are a call
     */
    public record ErrorGroup(String errorId, String service, @Nullable String type,
            @Nullable String message, long count,
            long firstSeen, long lastSeen, List<EndpointCount> endpoints, @Nullable ErrorSample sample,
            @Nullable ErrorCall call) {

        /** The same group, with where it occurred, its newest occurrence and the call it is. */
        public ErrorGroup withDetail(List<EndpointCount> occurredIn, @Nullable ErrorSample newest,
                @Nullable ErrorCall failedCall) {
            return new ErrorGroup(errorId, service, type, message, count, firstSeen, lastSeen,
                    occurredIn, newest, failedCall);
        }

        /** The call's target, or null for a group that is no failed call (api.adoc#error-group). */
        public @Nullable String target() {
            return call == null ? null : call.target();
        }
    }

    /**
     * A {@code trace} row.
     *
     * @param rootSummary the root span's {@code summary}, which the row does not hold and
     *                    {@link Queries#withRootSummaries} reads; null until then, and when the root
     *                    span is not stored
     */
    public record TraceSummary(String traceId, long start, double durationMs, String rootName,
            @Nullable String rootSummary, String rootService, @Nullable String rootKind,
            List<String> services, int spanCount, int errorCount, int dbCount, @Nullable Long httpStatus,
            boolean slow, boolean error) {

        /** The same trace, with the summary of its root span. */
        TraceSummary withRootSummary(@Nullable String summary) {
            return new TraceSummary(traceId, start, durationMs, rootName, summary, rootService, rootKind,
                    services, spanCount, errorCount, dbCount, httpStatus, slow, error);
        }
    }

    /** An outbound call one service makes, grouped by what it calls. */
    public record Dependency(String kind, String target, long calls, long errors,
            double avgMs, double p95Ms) {
    }

    /**
     * The topology of a window: what calls what, as the service map draws it.
     *
     * <p>A node with no edge is not listed, so the map is the traffic that
     * happened rather than the inventory of everything ever seen.
     */
    public record ServiceMap(List<Node> nodes, List<Edge> edges) {
    }

    /**
     * One node of the map.
     *
     * <p>A service node carries the {@link ServiceSummary} numbers, so the map and
     * the service page cannot disagree; every other node carries the numbers of the
     * calls made to it. The unused half is zero, which is what the wire leaves out.
     *
     * @param kind {@code user}, {@code service}, {@code db}, {@code http},
     *        {@code messaging} or {@code rpc}
     */
    public record Node(String id, String kind, String name, @Nullable Totals totals, boolean hasJvm,
            long calls, long errors, double avgMs, double p95Ms) {

        public static Node user() {
            return new Node("user", "user", "Clients", null, false, 0, 0, 0, 0);
        }

        private static final String SERVICE_PREFIX = "svc:";

        public static Node service(ServiceSummary summary) {
            return new Node(serviceId(summary.name()), "service", summary.name(), summary.totals(),
                    summary.hasJvm(), 0, 0, 0, 0);
        }

        /** The id of a service's node, which the edges name it by: {@code svc:<name>}. */
        public static String serviceId(String name) {
            return SERVICE_PREFIX + name;
        }

        /** The service a node id names, or null when the node is not a service. */
        public static @Nullable String serviceOf(String id) {
            return id.startsWith(SERVICE_PREFIX) ? id.substring(SERVICE_PREFIX.length()) : null;
        }

        public static Node target(String kind, String target, long calls, long errors,
                double avgMs, double p95Ms) {
            return new Node(targetId(kind, target), kind, target, null, false, calls, errors, avgMs,
                    p95Ms);
        }

        /** The id of a dependency's node: its kind and its target, {@code db:h2:orders}. */
        public static String targetId(String kind, String target) {
            return kind + ":" + target;
        }

        public boolean isService() {
            return totals != null;
        }
    }

    public record Edge(String from, String to, long calls, long errors, double avgMs, double p95Ms) {
    }

    /** One dot on the scatter. Flags: 1 error, 2 slow, 4 contains a slow query. */
    public record ScatterPoint(long start, double durationMs, String service, String endpoint,
            String traceId, int flags) {

        public static final int ERROR = 1;
        public static final int SLOW = 2;
        public static final int SLOW_QUERY = 4;
    }
}
