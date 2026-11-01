package net.benelog.spidersense.store;

import static org.assertj.core.api.Assertions.assertThat;

import java.util.List;
import java.util.Set;

import io.opentelemetry.proto.trace.v1.Span;

import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.Test;

import net.benelog.spidersense.Otlp;
import net.benelog.spidersense.TestStore;
import net.benelog.spidersense.ingest.OtlpDecoder;

/**
 * The span cap of storage.adoc#retention: while there are more spans than the cap,
 * the oldest hour of everything goes.
 */
class SweeperTest {

    private static final long HOUR = 3_600_000L;
    private static final int HOURS = 5;
    private static final int PER_HOUR = 50;

    /** Now, rounded down to the hour, so every row sits at a predictable distance from it. */
    private static final long NOW = System.currentTimeMillis() / HOUR * HOUR;

    private final Store store = new Store(Store.Settings.defaults(TestStore.memoryUrl()).withClock(() -> NOW));
    private final OtlpDecoder decoder = new OtlpDecoder(store, () -> 4000);

    @AfterEach
    void close() {
        store.close();
    }

    /** The start of hour {@code n}, counting back from five hours ago. */
    private static long hour(int n) {
        return NOW - (HOURS - n) * HOUR;
    }

    private void fill() {
        for (int h = 0; h < HOURS; h++) {
            for (int i = 0; i < PER_HOUR; i++) {
                int n = h * PER_HOUR + i + 1;
                long at = hour(h) + i * 1000L;
                Span.Builder root = Otlp.span("%032x".formatted(n), "%016x".formatted(n),
                        "GET /orders", Span.SpanKind.SPAN_KIND_SERVER, at, 900,
                        Otlp.attr("http.request.method", "GET"),
                        Otlp.attr("http.route", "/orders"),
                        Otlp.attr("http.response.status_code", 200));
                decoder.ingest(Otlp.traces(Otlp.service("orders"), root));
                decoder.ingest(Otlp.logs(Otlp.service("orders"), "orders.Web",
                        Otlp.log(at, 9, "served", "%032x".formatted(n), "%016x".formatted(n))));
            }
            decoder.ingest(Otlp.gauge(Otlp.service("orders"), "jvm.memory.used", "By",
                    hour(h), 1024 * h));
        }
        store.writer().awaitIdle(10_000);
    }

    private long count(String table, String column, long before) {
        return store.sql().count("SELECT COUNT(*) FROM " + table + " WHERE " + column + " < ?",
                List.of(before));
    }

    private long total(String table) {
        return store.sql().count("SELECT COUNT(*) FROM " + table, List.of());
    }

    @Test
    void theSpanCapDeletesTheOldestHoursUntilTheCountIsUnderIt() {
        fill();
        Marks.Mark old = store.marks().create("before", null, "an old moment", hour(0) + 1);
        assertThat(total("span")).isEqualTo(HOURS * PER_HOUR);
        assertThat(total("tingle")).isPositive();
        assertThat(total("metric_point")).isEqualTo(HOURS);

        new Sweeper(store.sql(), 24, 100, () -> NOW).sweep();

        // 250 spans, 50 an hour: hours 0, 1 and 2 go and 100 spans are left.
        assertThat(total("span")).isEqualTo(100);
        assertThat(total("trace")).isEqualTo(100);

        long cut = hour(3);
        assertThat(count("span", "start_ms", cut)).as("the oldest hours went first").isZero();
        assertThat(count("trace", "start_ms", cut)).isZero();
        assertThat(count("log", "at_ms", cut)).isZero();
        assertThat(count("tingle", "at_ms", cut)).isZero();
        assertThat(count("metric_point", "at_ms", cut)).isZero();
        assertThat(total("log")).isEqualTo(100);
        assertThat(total("tingle")).isEqualTo(100);
        assertThat(total("metric_point")).isEqualTo(2);

        assertThat(store.marks().list(50)).as("marks go by the time retention alone")
                .extracting(Marks.Mark::id).contains(old.id());
    }

    /**
     * A load test: more spans than the cap inside one hour. The pass stops at the span
     * that brings the count to the cap, rather than taking the hour and every span with it.
     */
    @Test
    void theSpanCapInsideOneHourDeletesOnlyTheSpansOverIt() {
        for (int i = 1; i <= 60; i++) {
            Span.Builder root = Otlp.span("%032x".formatted(i), "%016x".formatted(i), "GET /orders",
                    Span.SpanKind.SPAN_KIND_SERVER, hour(4) + i * 1000L, 10,
                    Otlp.attr("http.request.method", "GET"), Otlp.attr("http.route", "/orders"),
                    Otlp.attr("http.response.status_code", 200));
            decoder.ingest(Otlp.traces(Otlp.service("orders"), root));
        }
        store.writer().awaitIdle(10_000);

        new Sweeper(store.sql(), 24, 50, () -> NOW).sweep();

        assertThat(total("span")).isEqualTo(50);
        assertThat(total("trace")).isEqualTo(50);
        assertThat(count("span", "start_ms", hour(4) + 11_000L)).as("the ten oldest went").isZero();
    }

    /**
     * A trace that started before the cap's instant goes whole, its spans that
     * started after the instant included, rather than leaving them with no trace row.
     */
    @Test
    void theSpanCapDeletesATraceThatStraddlesItsInstantWhole() {
        fill();
        straddling(hour(0) + 10_000, hour(1) + 30 * 60_000L);
        assertThat(total("span")).isEqualTo(HOURS * PER_HOUR + 2);

        // One hour over the cap by the 50 spans of hour 0 and the straddling root.
        new Sweeper(store.sql(), 24, HOURS * PER_HOUR - PER_HOUR + 1, () -> NOW).sweep();

        assertThat(spansOf("ab")).as("the child went with its trace").isEmpty();
        assertThat(spansWithNoTraceRow()).isZero();
        assertThat(total("span")).isEqualTo(HOURS * PER_HOUR - PER_HOUR);
        assertThat(total("trace")).isEqualTo(HOURS * PER_HOUR - PER_HOUR);
    }

    /** The age sweep takes a trace by its start in the same way. */
    @Test
    void theRetentionDeletesATraceThatStraddlesItsCutoffWhole() {
        straddling(NOW - 25 * HOUR, NOW - 23 * HOUR - 30 * 60_000L);
        assertThat(total("span")).isEqualTo(2);

        new Sweeper(store.sql(), 24, 0, () -> NOW).sweep();

        assertThat(spansOf("ab")).isEmpty();
        assertThat(spansWithNoTraceRow()).isZero();
        assertThat(total("trace")).isZero();
    }

    /**
     * A span of a trace that started before the cutoff arrives while the sweep runs: the
     * flush that stores it recomputes the trace's row, and the sweep's span and trace
     * deletes must not straddle its commit, which would leave the new span with no row.
     * The flush holds the writer's lock, as a flush does; the sweep waits for it, whether
     * on that lock or, without it, on the trace row the flush has locked.
     */
    @Test
    void theSweepLeavesNoSpanWithoutItsRowWhenAFlushOfItsTraceCommitsMeanwhile() throws Exception {
        String trace = "cd".repeat(16);
        Span.Builder old = Otlp.span(trace, "%016x".formatted(1), "consume", Span.SpanKind.SPAN_KIND_CONSUMER,
                NOW - 25 * HOUR, 10);
        decoder.ingest(Otlp.traces(Otlp.service("orders"), old));
        store.writer().awaitIdle(10_000);
        Batch late;
        try (Store scratch = new Store(Store.Settings.defaults(TestStore.memoryUrl()))) {
            late = new OtlpDecoder(scratch, () -> 4000).ingest(Otlp.traces(Otlp.service("orders"),
                    Otlp.child(old, "%016x".formatted(2), "late child", Span.SpanKind.SPAN_KIND_INTERNAL,
                            NOW - 1_000, 5)));
        }

        var sweep = new java.util.concurrent.CompletableFuture<Integer>();
        Thread sweeping = new Thread(() -> sweep.complete(store.sweeper().sweep()), "sweeping");
        store.writer().withoutFlushing(() -> {
            try (java.sql.Connection flush = store.sql().connection()) {
                flush.setAutoCommit(false);
                Set<String> touched = store.writer().insertSpans(flush, List.of(late));
                new TraceSummaries(500).merge(flush, touched);
                sweeping.start();
                long deadline = System.nanoTime() + java.util.concurrent.TimeUnit.SECONDS.toNanos(10);
                while (sweeping.getState() != Thread.State.BLOCKED && !sweep.isDone()
                        && store.sql().count("SELECT COUNT(*) FROM INFORMATION_SCHEMA.SESSIONS"
                                + " WHERE BLOCKER_ID IS NOT NULL", List.of()) == 0) {
                    assertThat(System.nanoTime()).as("the sweep reached a lock").isLessThan(deadline);
                    Thread.sleep(5);
                }
                flush.commit();
            } catch (java.sql.SQLException | InterruptedException e) {
                throw new IllegalStateException(e);
            }
            return 0;
        });
        sweep.get(10, java.util.concurrent.TimeUnit.SECONDS);

        assertThat(spansWithNoTraceRow()).isZero();
    }

    /** Trace {@code ab…}: a root at {@code rootAt} that lasts until after {@code childAt}, and a child at it. */
    private void straddling(long rootAt, long childAt) {
        Span.Builder root = Otlp.span("ab".repeat(16), "a0".repeat(8), "GET /report",
                Span.SpanKind.SPAN_KIND_SERVER, rootAt, childAt - rootAt + 60_000,
                Otlp.attr("http.request.method", "GET"), Otlp.attr("http.route", "/report"),
                Otlp.attr("http.response.status_code", 200));
        Span.Builder child = Otlp.child(root, "c0".repeat(8), "SELECT report", Span.SpanKind.SPAN_KIND_CLIENT,
                childAt, 10, Otlp.attr("db.system", "h2"), Otlp.attr("db.statement", "select 1"));
        decoder.ingest(Otlp.traces(Otlp.service("orders"), root));
        decoder.ingest(Otlp.traces(Otlp.service("orders"), child));
        store.writer().awaitIdle(10_000);
    }

    private List<String> spansOf(String tracePrefix) {
        return store.sql().query("SELECT span_id FROM span WHERE trace_id LIKE ?", List.of(tracePrefix + "%"),
                rs -> rs.getString(1));
    }

    private long spansWithNoTraceRow() {
        return store.sql().count("SELECT COUNT(*) FROM span s WHERE NOT EXISTS"
                + " (SELECT 1 FROM trace t WHERE t.trace_id = s.trace_id)", List.of());
    }

    @Test
    void aCapOfZeroIsNoCapAtAll() {
        fill();

        new Sweeper(store.sql(), 24, 0, () -> NOW).sweep();

        assertThat(total("span")).isEqualTo(HOURS * PER_HOUR);
        assertThat(total("log")).isEqualTo(HOURS * PER_HOUR);
        assertThat(total("metric_point")).isEqualTo(HOURS);
    }

    /**
     * A catalog row goes by the time retention, because a catalog older than the
     * retention describes a schema no window can show any more (storage.adoc#retention).
     */
    @Test
    void aCatalogRowOlderThanTheRetentionGoesAndAFreshOneStays() {
        catalog("ITEMS", NOW - 48 * HOUR);
        catalog("MOVEMENTS", NOW);
        assertThat(total("db_table")).isEqualTo(2);

        new Sweeper(store.sql(), 24, 0, () -> NOW).sweep();

        assertThat(store.sql().query("SELECT table_name FROM db_table", List.of(),
                rs -> rs.getString(1))).containsExactly("MOVEMENTS");

        store.clear();
        assertThat(total("db_table")).as("DELETE /api/data empties it too").isZero();
    }

    /**
     * A service still running keeps its catalog however long ago it was read: the extension
     * reads a table once per process and DDL, so a run longer than the retention would
     * otherwise lose the schema block of the statements it still runs.
     */
    @Test
    void aCatalogRowOfAServiceWithASpanInsideTheRetentionStays() {
        catalog("orders", "ITEMS", NOW - 48 * HOUR);
        catalog("billing", "INVOICES", NOW - 48 * HOUR);
        decoder.ingest(Otlp.traces(Otlp.service("orders"), Otlp.span("%032x".formatted(1),
                "%016x".formatted(1), "GET /orders", Span.SpanKind.SPAN_KIND_SERVER,
                NOW - HOUR / 4, 900)));
        store.writer().awaitIdle(5_000);

        new Sweeper(store.sql(), 24, 0, () -> NOW).sweep();

        assertThat(store.sql().query("SELECT table_name FROM db_table", List.of(),
                rs -> rs.getString(1)))
                .as("billing has sent nothing for longer than the retention, orders still runs")
                .containsExactly("ITEMS");
    }

    private void catalog(String table, long seen) {
        catalog("orders", table, seen);
    }

    private void catalog(String service, String table, long seen) {
        Batch batch = new Batch();
        batch.add(new Batch.Catalog(service, "PUBLIC", table, "H2",
                "[{\"name\":\"PRIMARY_KEY_8\",\"unique\":true,\"columns\":[\"ID\"]}]", seen));
        store.submit(batch);
        store.writer().awaitIdle(5_000);
    }

    /**
     * A service that has run for longer than the retention keeps its newest start
     * mark, the only one the writer will not write again; an older start and a
     * named mark go by age as before, and so does everything but that start on a
     * clear.
     */
    @Test
    void eachServicesNewestStartMarkOutlivesTheRetentionAndAClear() {
        Marks marks = new Marks(store.sql());
        long old = NOW - 30 * HOUR;
        TestStore.startMark(store.sql(), "orders", "pid 1", old - HOUR);
        TestStore.startMark(store.sql(), "orders", "pid 2", old);
        TestStore.startMark(store.sql(), "billing", "pid 3", old);
        marks.create("before", null, null, old);

        new Sweeper(store.sql(), 24, Sweeper.DEFAULT_RETENTION_SPANS, () -> NOW).sweep();

        assertThat(store.sql().query("SELECT note FROM mark ORDER BY note", List.of(), rs -> rs.getString(1)))
                .containsExactly("pid 2", "pid 3");

        marks.create("after", null, null, NOW);
        store.database().deleteAll();

        assertThat(store.sql().query("SELECT note FROM mark ORDER BY note", List.of(), rs -> rs.getString(1)))
                .containsExactly("pid 2", "pid 3");
    }

    private void service(String name, long lastSeen) {
        store.sql().update("INSERT INTO service (name, language, pid, first_seen, last_seen, resource)"
                + " VALUES (?, 'java', 1, ?, ?, '{}')", List.of(name, lastSeen, lastSeen));
    }

    private List<String> services() {
        return store.sql().query("SELECT name FROM service ORDER BY name", List.of(), rs -> rs.getString(1));
    }

    private List<String> startMarkServices() {
        return store.sql().query("SELECT service FROM mark WHERE name = ? ORDER BY service", List.of(Marks.START),
                rs -> rs.getString(1));
    }

    private void sweepWithRetention24() {
        new Sweeper(store.sql(), 24, 0, () -> NOW).sweep();
    }

    /**
     * A service with no span inside the retention, not seen for twice the retention, goes with
     * its start mark; one a millisecond younger stays, and a mark a person tied to it goes by age.
     */
    @Test
    void aServiceSeenByNothingForTwiceTheRetentionIsForgottenWithItsStartMark() {
        long twice = NOW - 48 * HOUR;
        service("gone", twice - 1);
        service("kept", twice);
        TestStore.startMark(store.sql(), "gone", "pid 1", twice - HOUR);
        TestStore.startMark(store.sql(), "gone", "pid 2", twice - 1);
        TestStore.startMark(store.sql(), "kept", "pid 3", twice);
        store.marks().create("before", "gone", null, NOW - HOUR);

        sweepWithRetention24();

        assertThat(services()).containsExactly("kept");
        assertThat(startMarkServices()).containsExactly("kept");
        assertThat(store.marks().list(50)).extracting(Marks.Mark::name).contains("before");
    }

    /** A span inside the retention keeps a service whatever its row says, as it does a catalog. */
    @Test
    void aSpanInsideTheRetentionKeepsTheService() {
        decoder.ingest(Otlp.traces(Otlp.service("orders"), Otlp.span("%032x".formatted(1), "%016x".formatted(1),
                "GET /orders", Span.SpanKind.SPAN_KIND_SERVER, NOW - 24 * HOUR, 5)));
        store.writer().awaitIdle(10_000);
        store.sql().update("UPDATE service SET last_seen = ?", List.of(NOW - 72 * HOUR));
        TestStore.startMark(store.sql(), "orders", "pid 1", NOW - 72 * HOUR);

        sweepWithRetention24();

        assertThat(services()).containsExactly("orders");
        assertThat(startMarkServices()).containsExactly("orders");

        store.sql().update("DELETE FROM span", List.of());
        sweepWithRetention24();

        assertThat(services()).isEmpty();
    }

    /** Spans are not the only sign of life: an export of metrics or of logs alone moves {@code last_seen}. */
    @Test
    void aServiceThatOnlyExportsMetricsOrLogsCountsAsSeen() {
        long old = NOW - 72 * HOUR;
        service("logger", old);
        service("worker", old);
        TestStore.startMark(store.sql(), "logger", "pid 1", old);
        TestStore.startMark(store.sql(), "worker", "pid 2", old);

        decoder.ingest(Otlp.gauge(Otlp.service("worker"), "jvm.memory.used", "By", NOW, 1));
        decoder.ingest(Otlp.logs(Otlp.service("logger"), "orders.Web", Otlp.log(NOW, 9, "served", "", "")));
        store.writer().awaitIdle(10_000);
        sweepWithRetention24();

        assertThat(services()).containsExactly("logger", "worker");
        assertThat(startMarkServices()).containsExactly("logger", "worker");
    }

    /** It takes twice the retention: a service resting for longer than one day of it stays, spans gone or not. */
    @Test
    void aServiceSeenInsideTwiceTheRetentionStaysThoughItsSpansAreGone() {
        service("resting", NOW - 47 * HOUR);
        TestStore.startMark(store.sql(), "resting", "pid 1", NOW - 47 * HOUR);

        sweepWithRetention24();

        assertThat(services()).containsExactly("resting");
        assertThat(startMarkServices()).containsExactly("resting");
    }

    /** The retention keeps what is exactly as old as it, and takes what is a millisecond older. */
    @Test
    void theRetentionCutoffIsExact() {
        long cutoff = NOW - 24 * HOUR;
        store.marks().create("older", null, null, cutoff - 1);
        store.marks().create("exact", null, null, cutoff);
        catalog("OLDER", cutoff - 1);
        catalog("EXACT", cutoff);

        new Sweeper(store.sql(), 24, 0, () -> NOW).sweep();

        assertThat(store.marks().list(50)).extracting(Marks.Mark::name).containsExactly("exact");
        assertThat(store.sql().query("SELECT table_name FROM db_table", List.of(),
                rs -> rs.getString(1))).containsExactly("EXACT");
    }
}
