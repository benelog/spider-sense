package net.benelog.spidersense.ingest;

import static org.assertj.core.api.Assertions.assertThat;

import java.util.Map;

import com.google.protobuf.ByteString;
import io.opentelemetry.proto.logs.v1.LogRecord;
import io.opentelemetry.proto.resource.v1.Resource;
import io.opentelemetry.proto.trace.v1.Span;

import org.junit.jupiter.api.Test;

import net.benelog.spidersense.Otlp;
import net.benelog.spidersense.store.Batch;
import net.benelog.spidersense.store.SpanRecord;

/**
 * The pure half of {@link OtlpDecoder}: a request and the time in, records out, with no store,
 * no ingest cap and no writer.
 */
class OtlpDecodeTest {

    private static final long NOW = 1_700_000_000_000L;
    private static final String TRACE = "4bf92f3577b34da6a3ce929d0e0e4736";

    @Test
    void everySpanWithBothIdsIsDecodedAndNothingIsFilteredOrRaised() {
        Span.Builder slowQuery = Otlp.span(TRACE, "00f067aa0ba902b7", "SELECT orders",
                Span.SpanKind.SPAN_KIND_CLIENT, NOW - 1_000, 5_000, Otlp.attr("db.system", "h2"));
        Span.Builder ownRequest = Otlp.span(TRACE, "00f067aa0ba902b8", "GET /api/status",
                Span.SpanKind.SPAN_KIND_SERVER, NOW - 900, 1, Otlp.attr("server.port", 4000));
        Span.Builder noSpanId = Otlp.span(TRACE, "00f067aa0ba902b9", "lost",
                Span.SpanKind.SPAN_KIND_INTERNAL, NOW - 800, 1).setSpanId(ByteString.EMPTY);

        Batch batch = OtlpDecoder.decode(Otlp.traces(
                Otlp.resourceSpans(Otlp.service("orders"), slowQuery, ownRequest, noSpanId),
                Otlp.resourceSpans(Otlp.resource())), NOW);

        assertThat(batch.spans()).extracting(SpanRecord::name).containsExactly("SELECT orders", "GET /api/status");
        assertThat(batch.tingles()).as("tingles are the ingest's to raise").isEmpty();
        assertThat(batch.services()).extracting(Batch.Sighting::name)
                .containsExactly("orders", OtlpDecoder.UNKNOWN_SERVICE);
        assertThat(batch.services()).extracting(Batch.Sighting::at).containsOnly(NOW);
    }

    @Test
    void aLogRecordWithNoTimeOfItsOwnIsPlacedAtNow() {
        LogRecord timed = Otlp.log(NOW - 5_000, 9, "timed", null, null);
        LogRecord observed = timed.toBuilder().setTimeUnixNano(0)
                .setObservedTimeUnixNano((NOW - 3_000) * 1_000_000L).build();
        LogRecord untimed = timed.toBuilder().setTimeUnixNano(0).build();

        Batch batch = OtlpDecoder.decode(Otlp.logs(Otlp.service("orders"), "app", timed, observed, untimed), NOW);

        assertThat(batch.logs()).extracting(net.benelog.spidersense.store.LogRecord::at)
                .containsExactly(NOW - 5_000, NOW - 3_000, NOW);
    }

    /** A time past 2^63, which a signed long reads as negative, is no time, as it is for a span. */
    @Test
    void aTimePastTwoToTheSixtyThirdIsNoTime() {
        long past = Long.parseUnsignedLong("9300000000000000000");
        LogRecord pastObserved = Otlp.log(NOW, 9, "past", null, null).toBuilder().setTimeUnixNano(past)
                .setObservedTimeUnixNano((NOW - 3_000) * 1_000_000L).build();
        LogRecord pastBoth = pastObserved.toBuilder().setObservedTimeUnixNano(past).build();

        Batch logs = OtlpDecoder.decode(Otlp.logs(Otlp.service("orders"), "app", pastObserved, pastBoth), NOW);

        assertThat(logs.logs()).extracting(net.benelog.spidersense.store.LogRecord::at)
                .containsExactly(NOW - 3_000, NOW);

        var gauge = Otlp.gauge(Otlp.service("orders"), "jvm.threads", "{thread}", NOW, 12);
        var pastGauge = gauge.toBuilder();
        pastGauge.getResourceMetricsBuilder(0).getScopeMetricsBuilder(0).getMetricsBuilder(0)
                .getGaugeBuilder().getDataPointsBuilder(0).setTimeUnixNano(past);

        assertThat(OtlpDecoder.decode(pastGauge.build(), NOW).metrics()).as("skipped as a point with no value is")
                .isEmpty();
    }

    @Test
    void aMetricsExportIsDecodedWithItsSighting() {
        Batch batch = OtlpDecoder.decode(Otlp.gauge(Otlp.service("orders"), "jvm.threads", "{thread}", NOW, 12), NOW);

        assertThat(batch.metrics()).extracting(Batch.MetricSample::name).containsExactly("jvm.threads");
        assertThat(batch.services()).extracting(Batch.Sighting::name).containsExactly("orders");
    }

    /** A metric point carries its resource's process.pid, so each process has series of its own. */
    @Test
    void aMetricPointCarriesTheProcessOfItsResource() {
        Resource process = Otlp.resource(Otlp.attr("service.name", "orders"), Otlp.attr("process.pid", 4242));

        assertThat(OtlpDecoder.decode(Otlp.gauge(process, "jvm.thread.count", "{thread}", NOW, 12,
                Otlp.attr("jvm.thread.daemon", "true")), NOW).metrics().get(0).attributes())
                .containsOnly(Map.entry("process.pid", 4242L), Map.entry("jvm.thread.daemon", "true"));
        assertThat(OtlpDecoder.decode(Otlp.gauge(process, "custom", "1", NOW, 1, Otlp.attr("process.pid", 7)),
                NOW).metrics().get(0).attributes()).as("a point's own process.pid is kept")
                .containsOnly(Map.entry("process.pid", 7L));
        assertThat(OtlpDecoder.decode(Otlp.gauge(Otlp.service("orders"), "jvm.thread.count", "{thread}", NOW, 12),
                NOW).metrics().get(0).attributes()).as("a sender that reports no process").isEmpty();
    }

    /** Two containers both run their JVM as pid 1: the instance id the SDK names is what tells them apart. */
    @Test
    void aMetricPointCarriesTheInstanceOfItsResource() {
        Resource container = Otlp.resource(Otlp.attr("service.name", "orders"), Otlp.attr("process.pid", 1),
                Otlp.attr("service.instance.id", "8c1f6f8e-4a51-4c35-9d1e-0f2b6a7c9d10"));

        assertThat(OtlpDecoder.decode(Otlp.gauge(container, "jvm.thread.count", "{thread}", NOW, 12), NOW)
                .metrics().get(0).attributes()).containsOnly(Map.entry("process.pid", 1L),
                Map.entry("service.instance.id", "8c1f6f8e-4a51-4c35-9d1e-0f2b6a7c9d10"));
    }

    @Test
    void ourOwnTrafficIsAServerSpanOnOurPortOfTheEmbeddedService() {
        SpanRecord served = record(Span.SpanKind.SPAN_KIND_SERVER, 4000, "orders");

        assertThat(OtlpDecoder.isOurOwnTraffic(served, 4000, "orders")).isTrue();
        assertThat(OtlpDecoder.isOurOwnTraffic(served, 4000, null)).as("standalone, embedded in nothing")
                .isFalse();
        assertThat(OtlpDecoder.isOurOwnTraffic(served, 4000, "billing")).as("another service's port").isFalse();
        assertThat(OtlpDecoder.isOurOwnTraffic(served, 4001, "orders")).as("another port").isFalse();
        assertThat(OtlpDecoder.isOurOwnTraffic(record(Span.SpanKind.SPAN_KIND_CLIENT, 4000, "orders"), 4000,
                "orders")).as("an application calling Spider Sense").isFalse();
        assertThat(OtlpDecoder.isOurOwnTraffic(record(Span.SpanKind.SPAN_KIND_SERVER, null, "orders"), 4000,
                "orders")).as("no port at all").isFalse();
    }

    @Test
    void h2BookkeepingIsADatabaseNamedExactlyAfterItsManagementPort() {
        assertThat(OtlpDecoder.isH2Bookkeeping(database(Otlp.attr("db.system", "h2"),
                Otlp.attr("db.name", "management_db_34623")))).as("the older attributes").isTrue();
        assertThat(OtlpDecoder.isH2Bookkeeping(database(Otlp.attr("db.system.name", "h2database"),
                Otlp.attr("db.namespace", "management_db_7")))).as("the newer attributes").isTrue();
        assertThat(OtlpDecoder.isH2Bookkeeping(database(Otlp.attr("db.namespace", "management_db_7"))))
                .as("no system named").isTrue();

        for (String name : new String[]{"my_management_db_7", "management_db", "management_db_",
                "management_db_7x", "management_db_7_copy", "MANAGEMENT_DB_7", "orders"}) {
            assertThat(OtlpDecoder.isH2Bookkeeping(database(Otlp.attr("db.system", "h2"), Otlp.attr("db.name", name))))
                    .as(name).isFalse();
        }
        assertThat(OtlpDecoder.isH2Bookkeeping(database(Otlp.attr("db.system", "postgresql"),
                Otlp.attr("db.name", "management_db_7")))).as("another system's database").isFalse();
        assertThat(OtlpDecoder.isH2Bookkeeping(database(Otlp.attr("db.system", "h2"))))
                .as("no database named").isFalse();
    }

    private static SpanRecord database(io.opentelemetry.proto.common.v1.KeyValue... attributes) {
        Span.Builder span = Otlp.span(TRACE, "00f067aa0ba902b7", "CREATE ALIAS", Span.SpanKind.SPAN_KIND_CLIENT,
                NOW, 1, attributes);
        return OtlpDecoder.decode(Otlp.traces(Otlp.service("orders"), span), NOW).spans().get(0);
    }

    private static SpanRecord record(Span.SpanKind kind, Integer port, String service) {
        Span.Builder span = port == null
                ? Otlp.span(TRACE, "00f067aa0ba902b7", "GET /x", kind, NOW, 1)
                : Otlp.span(TRACE, "00f067aa0ba902b7", "GET /x", kind, NOW, 1, Otlp.attr("server.port", port));
        return OtlpDecoder.decode(Otlp.traces(Otlp.service(service), span), NOW).spans().get(0);
    }
}
