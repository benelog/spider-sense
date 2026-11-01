package net.benelog.spidersense.ingest;

import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.function.BiConsumer;
import java.util.function.Function;
import java.util.function.IntSupplier;
import java.util.regex.Pattern;

import io.opentelemetry.proto.collector.logs.v1.ExportLogsServiceRequest;
import io.opentelemetry.proto.collector.metrics.v1.ExportMetricsServiceRequest;
import io.opentelemetry.proto.collector.trace.v1.ExportTraceServiceRequest;
import io.opentelemetry.proto.common.v1.KeyValue;
import io.opentelemetry.proto.logs.v1.ResourceLogs;
import io.opentelemetry.proto.logs.v1.ScopeLogs;
import io.opentelemetry.proto.metrics.v1.AggregationTemporality;
import io.opentelemetry.proto.metrics.v1.DataPointFlags;
import io.opentelemetry.proto.metrics.v1.ExponentialHistogramDataPoint;
import io.opentelemetry.proto.metrics.v1.HistogramDataPoint;
import io.opentelemetry.proto.metrics.v1.Metric;
import io.opentelemetry.proto.metrics.v1.NumberDataPoint;
import io.opentelemetry.proto.metrics.v1.ResourceMetrics;
import io.opentelemetry.proto.metrics.v1.ScopeMetrics;
import io.opentelemetry.proto.resource.v1.Resource;
import io.opentelemetry.proto.trace.v1.ResourceSpans;
import io.opentelemetry.proto.trace.v1.ScopeSpans;
import io.opentelemetry.proto.trace.v1.Span;
import io.opentelemetry.proto.trace.v1.Status;
import net.benelog.spidersense.store.Batch;
import net.benelog.spidersense.store.LogRecord;
import net.benelog.spidersense.store.MetricPoint;
import net.benelog.spidersense.store.MetricSeriesNames;
import net.benelog.spidersense.store.SpanRecord;
import net.benelog.spidersense.store.Store;
import org.jspecify.annotations.Nullable;

/**
 * Turns OTLP protobuf messages into store records.
 *
 * <p>This is the only place that knows the wire format, so the store and the API
 * never see a protobuf class. Decoding runs on the request thread and produces a
 * {@link Batch}; the database is the writer's business. Decoding is total:
 * anything decodable is stored, and the only spans reported back as rejected
 * are the ones the ingest cap refuses, which the batch counts.
 *
 * <p>Two steps, kept apart: the static {@code decode} methods are pure, a request and the time
 * in, every record, catalog row and service sighting out, and the {@code ingest} methods are
 * the ingest around them, which registers the sightings, drops our own traffic, H2's bookkeeping
 * and what the ingest cap refuses, raises the tingles and hands the batch to the writer.
 */
public final class OtlpDecoder {

    /** The name used when a resource carries no {@code service.name}, as the spec prescribes. */
    public static final String UNKNOWN_SERVICE = "unknown_service";

    private final Store store;
    private final IntSupplier ownPort;

    /**
     * @param ownPort the port this server is bound to, read late because
     *                {@code --port=0} is only resolved once Jetty has started
     */
    public OtlpDecoder(Store store, IntSupplier ownPort) {
        this.store = store;
        this.ownPort = ownPort;
    }

    // --- traces ---

    /**
     * Decodes one trace export and queues what is to be kept of it.
     *
     * @return the batch that was queued, for tests that want to see what was decoded
     */
    public Batch ingest(ExportTraceServiceRequest request) {
        Batch decoded = decode(request, store.clock().getAsLong());
        Batch batch = sightings(decoded);
        int port = ownPort.getAsInt();
        for (SpanRecord record : decoded.spans()) {
            if (isOurOwnTraffic(record, port, store.services().embeddedService()) || isH2Bookkeeping(record)) {
                continue;
            }
            // The ingest cap decides before the writer sees anything (storage.adoc#ingest-cap).
            if (!store.ingestCap().accept(record.traceId())) {
                batch.rejectSpan();
                continue;
            }
            batch.add(record);
            batch.addTingles(store.tingles().raisedBy(record));
        }
        store.submit(batch);
        return batch;
    }

    /**
     * Every span of a trace export that has both ids, and a sighting of each resource's service at
     * {@code now}: nothing filtered, no tingle raised, nothing registered.
     */
    static Batch decode(ExportTraceServiceRequest request, long now) {
        Batch batch = new Batch();
        forEachResource(batch, request.getResourceSpansList(), ResourceSpans::getResource, now,
                (resourceSpans, service) -> {
                    for (ScopeSpans scopeSpans : resourceSpans.getScopeSpansList()) {
                        String scope = scopeSpans.getScope().getName();
                        for (Span span : scopeSpans.getSpansList()) {
                            SpanRecord record = spanRecord(span, service, scope);
                            if (record != null) {
                                batch.add(record);
                            }
                        }
                    }
                });
        return batch;
    }

    /**
     * Each resource of an export, its service seen at {@code now} and then its contents added
     * under that service's name: the walk the three signals share.
     */
    private static <R> void forEachResource(Batch batch, List<R> resources, Function<R, Resource> resourceOf,
            long now, BiConsumer<R, String> contents) {
        for (R each : resources) {
            Map<String, Object> resource = Attrs.toMap(resourceOf.apply(each).getAttributesList());
            String service = serviceName(resource);
            batch.saw(new Batch.Sighting(service, resource, now));
            contents.accept(each, service);
        }
    }

    /**
     * A new batch carrying the decoded one's sightings, each registered with the store, which is
     * where a service seen for the first time is announced.
     */
    private Batch sightings(Batch decoded) {
        Batch batch = new Batch();
        for (Batch.Sighting sighting : decoded.services()) {
            store.sawService(batch, sighting.name(), sighting.resource(), sighting.at());
        }
        return batch;
    }

    /**
     * Belt and braces against the UI monitoring itself: the OpenTelemetry agent is
     * already told to ignore the server's class loader, but a misconfiguration
     * would otherwise fill the dashboard with our own requests.
     *
     * <p>Only {@code SERVER} spans are dropped — one of <em>our</em> requests being
     * served. A {@code CLIENT} span aimed at the same port is an application
     * genuinely calling Spider Sense (posting OTLP, reading the API), and that call
     * belongs in its trace.
     *
     * <p>Only the service the server is embedded in counts (design.adoc#premain). A
     * standalone server runs inside no application, so none of the spans served on its
     * port is its own: an application on another host or in a container may serve on
     * the same port. In agent mode the embedded service is adopted from the first
     * sighting that reports this process's pid, which the sightings of an export
     * register before its spans come here.
     *
     * @param embedded the service this server runs inside, or null when it runs inside
     *                 none or that is not known
     */
    static boolean isOurOwnTraffic(SpanRecord span, int ownPort, @Nullable String embedded) {
        if (embedded == null || !"SERVER".equals(span.kind())) {
            return false;
        }
        Long port = span.serverPort();
        if (port == null || port.intValue() != ownPort) {
            return false;
        }
        return embedded.equals(span.service());
    }

    /** The name H2 gives the internal database of a TCP server: this prefix and the server's port. */
    private static final Pattern H2_MANAGEMENT_DB = Pattern.compile("management_db_\\d+");

    /**
     * Whether a span is H2 keeping its own books rather than an application's statement: a process
     * that opens H2 with {@code AUTO_SERVER=TRUE} starts a TCP server, and H2 runs that server's
     * statements on a database nobody opened, under a name that changes at every start. Left in,
     * each process adds a database to the map and slow {@code CREATE ALIAS} statements to its
     * queries (api.adoc#status-and-ingest).
     *
     * <p>The name has to match whole: {@code my_management_db_7} is somebody's database. A span
     * that names another system is kept too, since a PostgreSQL database may carry any name and
     * its statements are real work; {@code h2} is the {@code db.system} value of H2 and
     * {@code h2database} the {@code db.system.name} one.
     */
    static boolean isH2Bookkeeping(SpanRecord span) {
        String database = span.dbNamespace();
        if (database == null || !H2_MANAGEMENT_DB.matcher(database).matches()) {
            return false;
        }
        String system = span.dbSystem();
        return system == null || "h2".equals(system) || "h2database".equals(system);
    }

    /**
     * The record of a span, or null for a span without a valid trace or span id.
     *
     * <p>OTLP requires both ids of a span; they are the store's key, and a span
     * without them could not be written or joined to anything. Such a span is
     * skipped rather than refused, so the rest of its export is still stored.
     * A parent id that is not a valid span id, or that is the span's own id, is read as none.
     *
     * <p>OTLP requires the start time too, and a time of 0 or past 2^63 (negative as a signed
     * long) is none: kept, it would make its trace decades long and slow. A span with a valid
     * end starts there, a valid start with no valid end ends there, and a span with neither is
     * skipped like one without ids.
     */
    private static @Nullable SpanRecord spanRecord(Span span, String service, String scope) {
        String traceId = Attrs.traceId(span.getTraceId());
        String spanId = Attrs.spanId(span.getSpanId());
        if (traceId == null || spanId == null) {
            return null;
        }
        long start = span.getStartTimeUnixNano();
        long end = span.getEndTimeUnixNano();
        if (start <= 0 && end <= 0) {
            return null;
        }
        if (start <= 0) {
            start = end;
        } else if (end <= 0) {
            end = start;
        }
        String parentSpanId = Attrs.spanId(span.getParentSpanId());
        List<SpanRecord.SpanEvent> events = new ArrayList<>(span.getEventsCount());
        for (Span.Event event : span.getEventsList()) {
            events.add(new SpanRecord.SpanEvent(event.getName(), event.getTimeUnixNano(),
                    Attrs.toMap(event.getAttributesList())));
        }
        Status status = span.getStatus();
        return new SpanRecord(
                traceId,
                spanId,
                spanId.equals(parentSpanId) ? null : parentSpanId,
                service,
                span.getName(),
                kind(span.getKind()),
                start,
                end,
                statusCode(status.getCode()),
                status.getMessage().isEmpty() ? null : status.getMessage(),
                Attrs.toMap(span.getAttributesList()),
                List.copyOf(events),
                scope);
    }

    private static String kind(Span.SpanKind kind) {
        return switch (kind) {
            case SPAN_KIND_SERVER -> "SERVER";
            case SPAN_KIND_CLIENT -> "CLIENT";
            case SPAN_KIND_PRODUCER -> "PRODUCER";
            case SPAN_KIND_CONSUMER -> "CONSUMER";
            default -> "INTERNAL";
        };
    }

    private static String statusCode(Status.StatusCode code) {
        return switch (code) {
            case STATUS_CODE_OK -> "OK";
            case STATUS_CODE_ERROR -> "ERROR";
            default -> "UNSET";
        };
    }

    // --- metrics ---

    public Batch ingest(ExportMetricsServiceRequest request) {
        Batch decoded = decode(request, store.clock().getAsLong());
        Batch batch = sightings(decoded);
        decoded.metrics().forEach(batch::add);
        store.submit(batch);
        return batch;
    }

    /** Every point of a metrics export that carries a value, and the sightings of its services. */
    static Batch decode(ExportMetricsServiceRequest request, long now) {
        Batch batch = new Batch();
        forEachResource(batch, request.getResourceMetricsList(), ResourceMetrics::getResource, now,
                (resourceMetrics, service) -> {
                    Map<String, Object> process = process(resourceMetrics.getResource());
                    for (ScopeMetrics scopeMetrics : resourceMetrics.getScopeMetricsList()) {
                        for (Metric metric : scopeMetrics.getMetricsList()) {
                            addMetric(batch, service, process, metric);
                        }
                    }
                });
        return batch;
    }

    /**
     * The {@code process.pid} and the {@code service.instance.id} of a resource, which name the
     * process each of its points is one of, and empty when the sender reports neither. Two
     * containers of one service both run their JVM as pid 1, and their instance ids tell them apart.
     */
    private static Map<String, Object> process(Resource resource) {
        Long pid = null;
        String instance = null;
        for (KeyValue attribute : resource.getAttributesList()) {
            // The last of a repeated key, as the resource map a sighting stores keeps it.
            if (MetricSeriesNames.PROCESS_PID.equals(attribute.getKey())) {
                pid = Attrs.value(attribute.getValue()) instanceof Number number ? number.longValue() : null;
            } else if (MetricSeriesNames.SERVICE_INSTANCE_ID.equals(attribute.getKey())) {
                instance = Attrs.value(attribute.getValue()) instanceof String id && !id.isEmpty() ? id : null;
            }
        }
        Map<String, Object> process = new LinkedHashMap<>();
        if (pid != null) {
            process.put(MetricSeriesNames.PROCESS_PID, pid);
        }
        if (instance != null) {
            process.put(MetricSeriesNames.SERVICE_INSTANCE_ID, instance);
        }
        return Map.copyOf(process);
    }

    /** One metric of one service and process, each point of which becomes a sample of it. */
    private record Instrument(String service, Map<String, Object> process, String name, String unit,
            String description) {

        Batch.MetricSample sample(String type, boolean monotonic, String temporality, List<KeyValue> attributes,
                MetricPoint point) {
            return new Batch.MetricSample(service, name, type, unit, description, monotonic, temporality,
                    attributes(attributes), point);
        }

        /**
         * The point's attributes and its process, so two processes that export one service name at
         * once, an application and its tests, keep a series each, and the cumulative points of one
         * are never differenced against the other's (storage.adoc#writer). A point that names a
         * {@code process.pid} or a {@code service.instance.id} of its own keeps it.
         */
        private Map<String, Object> attributes(List<KeyValue> attributes) {
            Map<String, Object> own = Attrs.toMap(attributes);
            if (own.keySet().containsAll(process.keySet())) {
                return own;
            }
            Map<String, Object> withProcess = new LinkedHashMap<>(own);
            process.forEach(withProcess::putIfAbsent);
            return Map.copyOf(withProcess);
        }
    }

    private static void addMetric(Batch batch, String service, Map<String, Object> process, Metric metric) {
        Instrument instrument = new Instrument(service, process, fit(metric.getName()), metric.getUnit(),
                metric.getDescription());
        switch (metric.getDataCase()) {
            case GAUGE -> {
                for (NumberDataPoint point : metric.getGauge().getDataPointsList()) {
                    if (noValue(point)) {
                        continue;
                    }
                    batch.add(instrument.sample("gauge", false, "UNSPECIFIED", point.getAttributesList(),
                            number(point)));
                }
            }
            case SUM -> {
                var sum = metric.getSum();
                String temporality = temporality(sum.getAggregationTemporality());
                for (NumberDataPoint point : sum.getDataPointsList()) {
                    if (noValue(point)) {
                        continue;
                    }
                    batch.add(instrument.sample("sum", sum.getIsMonotonic(), temporality,
                            point.getAttributesList(), number(point)));
                }
            }
            case HISTOGRAM -> {
                var histogram = metric.getHistogram();
                String temporality = temporality(histogram.getAggregationTemporality());
                for (HistogramDataPoint point : histogram.getDataPointsList()) {
                    if (noRecordedValue(point.getFlags()) || noTime(point.getTimeUnixNano())) {
                        continue;
                    }
                    batch.add(instrument.sample("histogram", false, temporality, point.getAttributesList(),
                            histogram(point)));
                }
            }
            case EXPONENTIAL_HISTOGRAM -> {
                var histogram = metric.getExponentialHistogram();
                String temporality = temporality(histogram.getAggregationTemporality());
                for (ExponentialHistogramDataPoint point : histogram.getDataPointsList()) {
                    if (noRecordedValue(point.getFlags()) || noTime(point.getTimeUnixNano())) {
                        continue;
                    }
                    batch.add(instrument.sample("histogram", false, temporality, point.getAttributesList(),
                            exponential(point)));
                }
            }
            default -> {
                // Summary and the development signals are not drawn anywhere; ignore them.
            }
        }
    }

    /**
     * A point that carries no value: flagged {@code NO_RECORDED_VALUE}, as a
     * collector forwards a Prometheus staleness marker, or with neither
     * {@code asDouble} nor {@code asInt} set. Read as it stands it would be a 0,
     * which a chart draws and a counter reads as a reset, so it is left out.
     */
    private static boolean noValue(NumberDataPoint point) {
        return noRecordedValue(point.getFlags())
                || point.getValueCase() == NumberDataPoint.ValueCase.VALUE_NOT_SET
                || noTime(point.getTimeUnixNano());
    }

    private static boolean noRecordedValue(int flags) {
        return (flags & DataPointFlags.DATA_POINT_FLAGS_NO_RECORDED_VALUE_MASK_VALUE) != 0;
    }

    private static MetricPoint number(NumberDataPoint point) {
        double value = point.getValueCase() == NumberDataPoint.ValueCase.AS_INT
                ? point.getAsInt()
                : point.getAsDouble();
        return MetricPoint.number(millis(point.getTimeUnixNano()), value);
    }

    private static MetricPoint histogram(HistogramDataPoint point) {
        long[] counts = new long[point.getBucketCountsCount()];
        for (int i = 0; i < counts.length; i++) {
            counts[i] = point.getBucketCounts(i);
        }
        double[] bounds = new double[point.getExplicitBoundsCount()];
        for (int i = 0; i < bounds.length; i++) {
            bounds[i] = point.getExplicitBounds(i);
        }
        // Min and max are optional in OTLP; an absent one is unknown (NaN, stored as NULL), not 0.
        return MetricPoint.histogram(millis(point.getTimeUnixNano()), point.getCount(), point.getSum(),
                point.hasMin() ? point.getMin() : Double.NaN, point.hasMax() ? point.getMax() : Double.NaN,
                counts.length > 0 ? counts : null, counts.length > 0 ? bounds : null);
    }

    /**
     * An exponential histogram keeps count, sum, min and max only. Rebuilding its
     * buckets on the explicit scale would be a page of code for a number the UI
     * draws as a mean and a maximum anyway.
     */
    private static MetricPoint exponential(ExponentialHistogramDataPoint point) {
        return MetricPoint.histogram(millis(point.getTimeUnixNano()), point.getCount(), point.getSum(),
                point.hasMin() ? point.getMin() : Double.NaN, point.hasMax() ? point.getMax() : Double.NaN,
                null, null);
    }

    private static String temporality(AggregationTemporality temporality) {
        return switch (temporality) {
            case AGGREGATION_TEMPORALITY_DELTA -> "DELTA";
            case AGGREGATION_TEMPORALITY_CUMULATIVE -> "CUMULATIVE";
            default -> "UNSPECIFIED";
        };
    }

    // --- logs ---

    public Batch ingest(ExportLogsServiceRequest request) {
        Batch decoded = decode(request, store.clock().getAsLong());
        Batch batch = sightings(decoded);
        decoded.logs().forEach(batch::add);
        decoded.catalogs().forEach(batch::add);
        store.submit(batch);
        return batch;
    }

    /**
     * Every log record of a logs export and every index catalog it carries, and the sightings of
     * its services; a record with no time of its own is placed at {@code now}.
     */
    static Batch decode(ExportLogsServiceRequest request, long now) {
        Batch batch = new Batch();
        forEachResource(batch, request.getResourceLogsList(), ResourceLogs::getResource, now,
                (resourceLogs, service) -> {
                    for (ScopeLogs scopeLogs : resourceLogs.getScopeLogsList()) {
                        String logger = scopeLogs.getScope().getName();
                        for (io.opentelemetry.proto.logs.v1.LogRecord record : scopeLogs.getLogRecordsList()) {
                            Map<String, Object> attributes = Attrs.toMap(record.getAttributesList());
                            Batch.Catalog catalog = toCatalog(attributes, service, at(record, now));
                            if (catalog != null) {
                                batch.add(catalog);
                            } else {
                                batch.add(logRecord(record, service, logger, now, attributes));
                            }
                        }
                    }
                });
        return batch;
    }

    /** The attribute that makes a log record the index catalog of a table (design.adoc#index-catalog). */
    private static final String SCHEMA_TABLE = "spidersense.schema.table";
    private static final String SCHEMA_SCHEMA = "spidersense.schema.schema";
    private static final String SCHEMA_PRODUCT = "spidersense.schema.product";
    private static final String SCHEMA_INDEXES = "spidersense.schema.indexes";

    /**
     * The catalog row a schema record is, or null for an ordinary log record.
     *
     * <p>The extension has no channel of its own to the server, so it says what it
     * read through the one every OpenTelemetry agent already has: a log record. It
     * is not a log line, though — nothing happened at that moment — so it never
     * reaches the {@code log} table (storage.adoc, api.adoc).
     *
     * <p>The {@code indexes} text is kept exactly as it arrived: the store is not
     * the place to reformat JSON it will hand back unchanged.
     */
    private static Batch.@Nullable Catalog toCatalog(Map<String, Object> attributes, String service,
            long at) {
        Object table = attributes.get(SCHEMA_TABLE);
        if (table == null) {
            return null;
        }
        Object schema = attributes.get(SCHEMA_SCHEMA);
        Object product = attributes.get(SCHEMA_PRODUCT);
        Object indexes = attributes.get(SCHEMA_INDEXES);
        return new Batch.Catalog(service,
                schema == null ? "" : String.valueOf(schema),
                String.valueOf(table),
                product == null ? null : String.valueOf(product),
                indexes == null ? "[]" : String.valueOf(indexes),
                at);
    }

    /** When the record says it happened, falling back to when it was observed, and to now when neither is a time. */
    private static long at(io.opentelemetry.proto.logs.v1.LogRecord record, long now) {
        return !noTime(record.getTimeUnixNano())
                ? millis(record.getTimeUnixNano())
                : !noTime(record.getObservedTimeUnixNano()) ? millis(record.getObservedTimeUnixNano()) : now;
    }

    /**
     * Whether an OTLP time is none: 0, which is unset, or past 2^63, which a signed long reads as
     * negative and which would be stored before the epoch, where no window reaches it.
     */
    private static boolean noTime(long nanos) {
        return nanos <= 0;
    }

    /**
     * The id is 0 here: the {@code log} table assigns it, and the reads report what it assigned.
     * A trace or span id that is not a valid one is read as none, so the line is kept uncorrelated.
     */
    private static LogRecord logRecord(io.opentelemetry.proto.logs.v1.LogRecord record, String service,
            String logger, long now, Map<String, Object> attributes) {
        int severityNumber = record.getSeverityNumberValue();
        return new LogRecord(
                0,
                at(record, now),
                service,
                LogRecord.severityText(severityNumber),
                severityNumber,
                Attrs.bodyText(record.getBody()),
                logger,
                Attrs.traceId(record.getTraceId()),
                Attrs.spanId(record.getSpanId()),
                attributes);
    }

    // --- shared ---

    /**
     * The service name, cut to the width of every {@code service} column so each one stores the same name.
     * A blank one is no name, as a missing one is: no path or filter could address it.
     */
    private static String serviceName(Map<String, Object> resource) {
        Object name = resource.get("service.name");
        return name == null || String.valueOf(name).isBlank() ? UNKNOWN_SERVICE : fit(String.valueOf(name));
    }

    /** The width of the {@code service} columns and of a metric's {@code name}. */
    private static final int NAME_MAX = 255;

    /** The name cut to {@link #NAME_MAX}, never between the two halves of a surrogate pair. */
    private static String fit(String name) {
        if (name.length() <= NAME_MAX) {
            return name;
        }
        return name.substring(0, Character.isHighSurrogate(name.charAt(NAME_MAX - 1)) ? NAME_MAX - 1 : NAME_MAX);
    }

    private static long millis(long nanos) {
        return nanos / 1_000_000L;
    }
}
