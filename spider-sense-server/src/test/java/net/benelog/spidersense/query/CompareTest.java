package net.benelog.spidersense.query;

import static org.assertj.core.api.Assertions.assertThat;

import java.util.Comparator;
import java.util.HashMap;
import java.util.List;
import java.util.Map;

import io.opentelemetry.proto.trace.v1.Span;

import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.Test;

import net.benelog.spidersense.Otlp;
import net.benelog.spidersense.TestStore;
import net.benelog.spidersense.ingest.OtlpDecoder;
import net.benelog.spidersense.store.Store;

/** Before and after: the verdicts marks-and-compare.adoc#verdicts defines, over two windows of the same data. */
class CompareTest {

    private static final long NOW = 1_700_000_000_000L;
    private static final long BEFORE = NOW - 120_000;
    private static final long AFTER = NOW - 30_000;

    private final Store store = new Store(Store.Settings.defaults(TestStore.memoryUrl()));
    private final OtlpDecoder decoder = new OtlpDecoder(store, () -> 4000);
    private final Queries queries = new Queries(store.sql(), store.tingles(), store.services());
    private final Compare compare = new Compare(queries);
    private final Window before = Window.of(BEFORE, AFTER - 1);
    private final Window after = Window.of(AFTER, NOW);

    private int ids = 1;

    @AfterEach
    void close() {
        store.close();
    }

    private void flush() {
        store.writer().awaitIdle(5_000);
    }

    private Span.Builder entry(String route, long at, long durationMs) {
        int n = ids++;
        return Otlp.span("%032x".formatted(n), "%016x".formatted(n), "GET " + route,
                Span.SpanKind.SPAN_KIND_SERVER, at, durationMs,
                Otlp.attr("http.request.method", "GET"),
                Otlp.attr("http.route", route),
                Otlp.attr("http.response.status_code", 200));
    }

    private void send(Span.Builder... spans) {
        decoder.ingest(Otlp.traces(Otlp.service("orders"), spans));
    }

    private Map<String, String> endpointVerdicts() {
        Map<String, String> verdicts = new HashMap<>();
        for (Compare.EndpointDiff diff : compare.compare(before, after, null).endpoints()) {
            verdicts.put(diff.name(), diff.verdict());
        }
        return verdicts;
    }

    @Test
    void anEndpointIsWorseBetterSameNewOrGone() {
        send(entry("/slower", BEFORE + 1000, 100), entry("/faster", BEFORE + 1000, 500),
                entry("/steady", BEFORE + 1000, 100), entry("/gone", BEFORE + 1000, 100));
        send(entry("/slower", AFTER + 1000, 500), entry("/faster", AFTER + 1000, 100),
                entry("/steady", AFTER + 1000, 105), entry("/new", AFTER + 1000, 100));
        flush();

        Map<String, String> verdicts = endpointVerdicts();

        assertThat(verdicts.get("GET /slower")).isEqualTo(Compare.WORSE);
        assertThat(verdicts.get("GET /faster")).isEqualTo(Compare.BETTER);
        assertThat(verdicts.get("GET /steady")).isEqualTo(Compare.SAME);
        assertThat(verdicts.get("GET /new")).isEqualTo(Compare.NEW);
        assertThat(verdicts.get("GET /gone")).isEqualTo(Compare.GONE);
    }

    /**
     * Every reason for worse is asked before any reason for better: an endpoint that stopped
     * failing behind a slow retry is worse, and one that stopped failing at the same speed is better.
     */
    @Test
    void anEndpointThatStoppedFailingButGrewSlowerIsWorse() {
        Compare.Side failing = new Compare.Side(3, 1, 100, 100, 100, 0, 0);

        assertThat(Compare.verdict(failing, new Compare.Side(3, 0, 900, 900, 900, 0, 0)))
                .isEqualTo(Compare.WORSE);
        assertThat(Compare.verdict(failing, new Compare.Side(3, 0, 100, 105, 105, 0, 0)))
                .isEqualTo(Compare.BETTER);
    }

    /**
     * Better is a shrink by more than a fifth of where the measure was, and by the absolute bound,
     * as worse is a growth by both: 18% faster is the same, and so is exactly a fifth either way.
     */
    @Test
    void betterNeedsMoreThanAFifthOfTheBeforeValueAsWorseDoes() {
        assertThat(Compare.verdict(p95(100), p95(82))).as("18% faster").isEqualTo(Compare.SAME);
        assertThat(Compare.verdict(p95(100), p95(80))).as("a fifth faster").isEqualTo(Compare.SAME);
        assertThat(Compare.verdict(p95(100), p95(79.9))).isEqualTo(Compare.BETTER);
        assertThat(Compare.verdict(p95(30), p95(20.5))).as("a third faster, by 9.5 ms").isEqualTo(Compare.SAME);
        assertThat(Compare.verdict(p95(100), p95(120))).as("a fifth slower").isEqualTo(Compare.SAME);
        assertThat(Compare.verdict(p95(100), p95(120.1))).isEqualTo(Compare.WORSE);

        assertThat(Compare.queryVerdict(perRequest(3.0), perRequest(2.4))).as("a fifth fewer").isEqualTo(Compare.SAME);
        assertThat(Compare.queryVerdict(perRequest(3.0), perRequest(2.3))).isEqualTo(Compare.BETTER);
        assertThat(Compare.queryVerdict(perRequest(3.0), perRequest(3.6))).as("a fifth more").isEqualTo(Compare.SAME);
        assertThat(Compare.queryVerdict(perRequest(3.0), perRequest(3.7))).isEqualTo(Compare.WORSE);
    }

    private static Compare.Side p95(double ms) {
        return new Compare.Side(3, 0, ms, ms, ms, 0, 0);
    }

    private static Compare.QuerySide perRequest(double calls) {
        return new Compare.QuerySide(30, calls, 2, 60);
    }

    @Test
    void theWorstIsFirstAndASideThatIsMissingIsNull() {
        send(entry("/slower", BEFORE + 1000, 100), entry("/gone", BEFORE + 1000, 100));
        send(entry("/slower", AFTER + 1000, 500), entry("/new", AFTER + 1000, 100));
        flush();

        Compare.Comparison comparison = compare.compare(before, after, null);

        assertThat(comparison.endpoints().get(0).verdict()).isEqualTo(Compare.WORSE);
        assertThat(comparison.endpoints().get(1).verdict()).isEqualTo(Compare.NEW);
        assertThat(comparison.endpoints().get(1).before()).isNull();
        assertThat(comparison.endpoints().get(2).verdict()).isEqualTo(Compare.GONE);
        assertThat(comparison.endpoints().get(2).after()).isNull();
        assertThat(comparison.beforeTotals().requests()).isEqualTo(2);
        assertThat(comparison.afterTotals().requests()).isEqualTo(2);
    }

    @Test
    void anErrorThatAppearsIsNewAndOneThatGoesIsGone() {
        send(Otlp.failing(entry("/ship", BEFORE + 1000, 10),
                "java.lang.IllegalStateException", "already shipped", "at orders.Ship.run(Ship.java:1)"));
        send(entry("/ship", AFTER + 1000, 10),
                Otlp.failing(entry("/pay", AFTER + 1000, 10),
                        "java.lang.ArithmeticException", "/ by zero", "at orders.Pay.run(Pay.java:1)"));
        flush();

        Map<String, String> verdicts = new HashMap<>();
        for (Compare.ErrorDiff diff : compare.compare(before, after, null).errors()) {
            verdicts.put(diff.type(), diff.verdict());
        }

        assertThat(verdicts.get("java.lang.ArithmeticException")).isEqualTo(Compare.NEW);
        assertThat(verdicts.get("java.lang.IllegalStateException")).isEqualTo(Compare.GONE);
        // The endpoint that stopped failing is better, whatever its percentile did.
        assertThat(endpointVerdicts().get("GET /ship")).isEqualTo(Compare.BETTER);
    }

    private Span.Builder failedCall(String path, long at) {
        int n = ids++;
        return Otlp.span("%032x".formatted(n), "%016x".formatted(n), "GET", Span.SpanKind.SPAN_KIND_CLIENT, at, 5,
                Otlp.attr("http.request.method", "GET"), Otlp.attr("http.response.status_code", 500),
                Otlp.attr("error.type", "500"), Otlp.attr("server.address", "localhost"),
                Otlp.attr("server.port", 8081), Otlp.attr("url.full", "http://localhost:8081" + path));
    }

    @Test
    void anErrorRowNamesTheCallItIsAndNoOtherRowDoes() {
        send(failedCall("/api/flaky/1", BEFORE + 1000), failedCall("/api/flaky/2", AFTER + 1000),
                Otlp.failing(entry("/ship", AFTER + 1000, 10),
                        "java.lang.IllegalStateException", "already shipped", "at orders.Ship.run(Ship.java:1)"));
        flush();

        Map<String, String> targets = new HashMap<>();
        for (Compare.ErrorDiff diff : compare.compare(before, after, "orders").errors()) {
            targets.put(diff.type(), diff.target());
        }

        assertThat(targets).containsEntry("500", "GET localhost:8081/api/flaky/?")
                .containsEntry("java.lang.IllegalStateException", null);
    }

    @Test
    void aWindowWithNoErrorHasNoCallToRead() {
        send(entry("/ship", BEFORE + 1000, 10), entry("/ship", AFTER + 1000, 10));
        flush();

        assertThat(compare.compare(before, after, null).errors()).isEmpty();
    }

    @Test
    void rowsOfEqualVerdictAndWeightAreOrderedById() {
        for (String type : new String[]{"orders.Zeta", "orders.Alpha", "orders.Mid"}) {
            send(Otlp.failing(entry("/ship", BEFORE + 1000, 10), type, "failed",
                    "at orders.Ship.run(Ship.java:1)"));
            send(Otlp.failing(entry("/ship", AFTER + 1000, 10), type, "failed",
                    "at orders.Ship.run(Ship.java:1)"));
        }
        flush();

        List<Compare.ErrorDiff> errors = compare.compare(before, after, null).errors();

        assertThat(errors).hasSize(3).extracting(Compare.ErrorDiff::verdict).containsOnly(Compare.SAME);
        assertThat(errors).extracting(Compare.ErrorDiff::errorId)
                .isSortedAccordingTo(Comparator.naturalOrder());
    }

    @Test
    void aQueryIsJudgedByHowOftenItRunsPerRequest() {
        Span.Builder oneRequest = entry("/orders/{id}", BEFORE + 1000, 50);
        send(oneRequest, query(oneRequest, BEFORE + 1001));
        Span.Builder repeated = entry("/orders/{id}", AFTER + 1000, 50);
        Span.Builder[] spans = new Span.Builder[7];
        spans[0] = repeated;
        for (int i = 1; i < spans.length; i++) {
            spans[i] = query(repeated, AFTER + 1000 + i);
        }
        send(spans);
        flush();

        Compare.Comparison comparison = compare.compare(before, after, null);

        assertThat(comparison.queries()).hasSize(1);
        Compare.QueryDiff diff = comparison.queries().get(0);
        assertThat(diff.before().callsPerRequest()).isEqualTo(1.0);
        assertThat(diff.after().callsPerRequest()).isEqualTo(6.0);
        assertThat(diff.verdict()).isEqualTo(Compare.WORSE);
    }

    /** A worker's windows have no request to divide by, so its queries are judged by their calls. */
    @Test
    void aQueryOfAWindowWithoutRequestsIsJudgedByItsCalls() {
        Span.Builder[] runs = {job(BEFORE + 1000), job(AFTER + 1000)};
        int[] repeats = {2, 20};
        for (int side = 0; side < 2; side++) {
            Span.Builder[] spans = new Span.Builder[repeats[side] + 1];
            spans[0] = runs[side];
            for (int i = 1; i < spans.length; i++) {
                spans[i] = query(runs[side], (side == 0 ? BEFORE : AFTER) + 1000 + i);
            }
            send(spans);
        }
        flush();

        Compare.QueryDiff diff = compare.compare(before, after, null).queries().get(0);

        assertThat(diff.before().callsPerRequest()).as("no request to divide by").isNull();
        assertThat(diff.after().callsPerRequest()).isNull();
        assertThat(diff.verdict()).isEqualTo(Compare.WORSE);
        assertThat(Compare.queryVerdict(new Compare.QuerySide(20, null, 2, 40),
                new Compare.QuerySide(2, null, 2, 4))).isEqualTo(Compare.BETTER);
        assertThat(Compare.queryVerdict(new Compare.QuerySide(10, null, 2, 20),
                new Compare.QuerySide(11, null, 2, 22))).isEqualTo(Compare.SAME);
    }

    /** A job: a root {@code INTERNAL} span, the only kind of trace a worker has. */
    private Span.Builder job(long at) {
        int n = ids++;
        return Otlp.span("%032x".formatted(n), "%016x".formatted(n), "ArchiveJob.archiveSlice",
                Span.SpanKind.SPAN_KIND_INTERNAL, at, 100,
                Otlp.attr("code.namespace", "orders.ArchiveJob"),
                Otlp.attr("code.function", "archiveSlice"));
    }

    @Test
    void aGroupBelowTheTopHundredOfOneSideIsStillJudgedOnBoth() {
        // A hundred heavier statements push the light one to the 101st place before.
        Span.Builder heavy = entry("/orders", BEFORE + 1000, 50);
        Span.Builder[] spans = new Span.Builder[102];
        spans[0] = heavy;
        for (int i = 1; i <= 100; i++) {
            spans[i] = query(heavy, BEFORE + 1000 + i, 5, "select * from t" + (char) ('a' + i % 26)
                    + (char) ('a' + i / 26));
        }
        spans[101] = query(heavy, BEFORE + 1200, 1, "select * from light");
        send(spans);
        Span.Builder light = entry("/orders", AFTER + 1000, 50);
        send(light, query(light, AFTER + 1001, 1, "select * from light"));
        flush();

        Compare.Comparison comparison = compare.compare(before, after, null);

        assertThat(comparison.queries()).hasSize(101);
        Compare.QueryDiff diff = comparison.queries().stream()
                .filter(each -> "select * from light".equals(each.statement())).findFirst().orElseThrow();
        assertThat(diff.before()).isNotNull();
        assertThat(diff.verdict()).isEqualTo(Compare.SAME);
    }

    @Test
    void anErrorGroupBelowTheTopHundredOfOneSideIsStillJudgedOnBoth() {
        for (int i = 0; i < 100; i++) {
            String type = "orders.Failure" + (char) ('A' + i % 26) + (char) ('A' + i / 26);
            send(Otlp.failing(entry("/ship", BEFORE + 1000 + i, 10), type, "failed",
                    "at orders.Ship.run(Ship.java:1)"),
                    Otlp.failing(entry("/ship", BEFORE + 1000 + i, 10), type, "failed",
                            "at orders.Ship.run(Ship.java:1)"));
        }
        send(Otlp.failing(entry("/pay", BEFORE + 2000, 10), "java.lang.ArithmeticException", "/ by zero",
                "at orders.Pay.run(Pay.java:1)"));
        send(Otlp.failing(entry("/pay", AFTER + 1000, 10), "java.lang.ArithmeticException", "/ by zero",
                "at orders.Pay.run(Pay.java:1)"));
        flush();

        Compare.ErrorDiff diff = compare.compare(before, after, null).errors().stream()
                .filter(each -> "java.lang.ArithmeticException".equals(each.type()))
                .findFirst().orElseThrow();

        assertThat(diff.before()).isEqualTo(1);
        assertThat(diff.after()).isEqualTo(1);
        assertThat(diff.verdict()).isEqualTo(Compare.SAME);
    }

    private Span.Builder query(Span.Builder parent, long at) {
        return query(parent, at, 2, "select * from order_line where order_id = ?");
    }

    private Span.Builder query(Span.Builder parent, long at, long durationMs, String statement) {
        int n = ids++;
        return Otlp.child(parent, "%016x".formatted(n), "SELECT order_line",
                Span.SpanKind.SPAN_KIND_CLIENT, at, durationMs,
                Otlp.attr("db.system", "h2"),
                Otlp.attr("db.statement", statement),
                Otlp.attr("db.operation", "SELECT"),
                Otlp.attr("db.sql.table", "order_line"));
    }

    // --- the diff of two snapshots, with no store -------------------------------

    private static Stats.EndpointStats endpointStats(String id, long calls, long errors, double p95Ms,
            double totalMs) {
        return new Stats.EndpointStats(id, "orders", "GET", "/" + id, "GET /" + id, "SERVER", calls,
                errors, 0, 0, 0, p95Ms, p95Ms, p95Ms, p95Ms, totalMs, new long[5], null, Map.of());
    }

    private static Stats.QueryStats queryStats(String id, long calls, double totalMs) {
        return new Stats.QueryStats(id, "orders", "h2", null, "SELECT", "t", "select " + id, calls, 0,
                0, 1, 1, 1, totalMs, 0, List.of(), 0, null);
    }

    private static Stats.ErrorGroup errorGroup(String id, long count) {
        return new Stats.ErrorGroup(id, "orders", "java.lang.IllegalStateException", "boom " + id,
                count, 0, 0, List.of(), null, null);
    }

    private static Stats.ErrorGroup failedCallGroup(String id, long count, String target) {
        return errorGroup(id, count).withDetail(List.of(), null, new Stats.ErrorCall(target, "GET"));
    }

    private static Compare.Snapshot snapshot(Window window, long requests,
            Map<String, Stats.EndpointStats> endpoints, Map<String, Queries.DbWork> work,
            Map<String, Stats.QueryStats> queries, Map<String, Stats.ErrorGroup> errors) {
        Stats.Totals totals = new Stats.Totals(requests, 0, 0, 0, 0, 0, 0, 0, new long[5], null);
        return new Compare.Snapshot(window, totals, endpoints, work, queries, errors);
    }

    @Test
    void theRowsAreOrderedByVerdictThenWeightThenId() {
        Compare.Snapshot one = snapshot(before, 10,
                Map.of("same-light", endpointStats("same-light", 10, 0, 100, 10),
                        "same-heavy", endpointStats("same-heavy", 10, 0, 100, 900),
                        "better", endpointStats("better", 10, 0, 500, 50),
                        "gone", endpointStats("gone", 10, 0, 100, 5_000),
                        "worse", endpointStats("worse", 10, 0, 100, 1)),
                Map.of(), Map.of(), Map.of());
        Compare.Snapshot two = snapshot(after, 10,
                Map.of("same-light", endpointStats("same-light", 10, 0, 100, 10),
                        "same-heavy", endpointStats("same-heavy", 10, 0, 100, 900),
                        "better", endpointStats("better", 10, 0, 100, 50),
                        "worse", endpointStats("worse", 10, 0, 500, 1),
                        "b-new", endpointStats("b-new", 10, 0, 100, 3),
                        "a-new", endpointStats("a-new", 10, 0, 100, 3)),
                Map.of(), Map.of(), Map.of());

        Compare.Comparison comparison = Compare.diff(one, two);

        assertThat(comparison.endpoints()).extracting(Compare.EndpointDiff::endpointId)
                .containsExactly("worse", "a-new", "b-new", "same-heavy", "same-light", "better", "gone");
        assertThat(comparison.before()).isEqualTo(before);
        assertThat(comparison.after()).isEqualTo(after);
    }

    /** A request a service makes to itself runs its own statements, on both sides. */
    @Test
    void eachRequestOfOneTraceIsCreditedWithItsOwnStatementsOnly() {
        for (long at : new long[] {BEFORE + 1000, AFTER + 1000}) {
            Span.Builder a = entry("/a", at, 50);
            Span.Builder call = Otlp.child(a, "%016x".formatted(ids++), "GET", Span.SpanKind.SPAN_KIND_CLIENT,
                    at + 5, 40, Otlp.attr("http.request.method", "GET"),
                    Otlp.attr("url.full", "http://localhost:8080/b"));
            Span.Builder b = Otlp.child(call, "%016x".formatted(ids++), "GET /b", Span.SpanKind.SPAN_KIND_SERVER,
                    at + 6, 38, Otlp.attr("http.request.method", "GET"), Otlp.attr("http.route", "/b"));
            send(a, statement(a, at + 1), call, b, statement(b, at + 7));
        }
        flush();

        List<Compare.EndpointDiff> endpoints = compare.compare(before, after, null).endpoints();

        assertThat(endpoints).extracting(Compare.EndpointDiff::name).containsExactlyInAnyOrder("GET /a", "GET /b");
        for (Compare.EndpointDiff diff : endpoints) {
            assertThat(diff.before().dbCallsPerRequest()).as(diff.name()).isEqualTo(1.0);
            assertThat(diff.after().dbCallsPerRequest()).as(diff.name()).isEqualTo(1.0);
        }
    }

    private Span.Builder statement(Span.Builder parent, long at) {
        return Otlp.child(parent, "%016x".formatted(ids++), "SELECT items", Span.SpanKind.SPAN_KIND_CLIENT, at, 2,
                Otlp.attr("db.system", "h2"), Otlp.attr("db.statement", "select * from items where id = ?"));
    }

    @Test
    void aSideReadsItsDatabaseWorkAndAMissingSideIsNull() {
        Compare.Snapshot one = snapshot(before, 10, Map.of("e", endpointStats("e", 10, 0, 100, 10)),
                Map.of("e", new Queries.DbWork(40, 200, 0)), Map.of(), Map.of());
        Compare.Snapshot two = snapshot(after, 10, Map.of(), Map.of(), Map.of(), Map.of());

        Compare.EndpointDiff diff = Compare.diff(one, two).endpoints().get(0);

        assertThat(diff.verdict()).isEqualTo(Compare.GONE);
        assertThat(diff.after()).isNull();
        assertThat(diff.before()).isNotNull();
        assertThat(diff.before().dbCallsPerRequest()).isEqualTo(4.0);
        assertThat(diff.before().dbMsPerRequest()).isEqualTo(20.0);
    }

    @Test
    void aQuerysCallsPerRequestDividesByTheWindowsRequests() {
        Compare.Snapshot one = snapshot(before, 10, Map.of(), Map.of(),
                Map.of("q", queryStats("q", 50, 100)), Map.of());
        Compare.Snapshot two = snapshot(after, 20, Map.of(), Map.of(),
                Map.of("q", queryStats("q", 20, 30), "r", queryStats("r", 20, 40)), Map.of());

        List<Compare.QueryDiff> queries = Compare.diff(one, two).queries();

        assertThat(queries).extracting(Compare.QueryDiff::queryId).containsExactly("r", "q");
        Compare.QueryDiff fixed = queries.get(1);
        assertThat(fixed.before().callsPerRequest()).isEqualTo(5.0);
        assertThat(fixed.after().callsPerRequest()).isEqualTo(1.0);
        assertThat(fixed.verdict()).isEqualTo(Compare.BETTER);
    }

    @Test
    void anErrorGroupIsWeightedByItsLargerCountAndNamedByTheBeforeWindow() {
        Compare.Snapshot one = snapshot(before, 10, Map.of(), Map.of(), Map.of(),
                Map.of("e1", errorGroup("e1", 2), "e2", errorGroup("e2", 9)));
        Stats.ErrorGroup renamed = new Stats.ErrorGroup("e1", "orders", "java.lang.IllegalStateException",
                "renamed", 7, 0, 0, List.of(), null, null);
        Compare.Snapshot two = snapshot(after, 10, Map.of(), Map.of(), Map.of(),
                Map.of("e1", renamed, "e2", errorGroup("e2", 12)));

        List<Compare.ErrorDiff> errors = Compare.diff(one, two).errors();

        assertThat(errors).extracting(Compare.ErrorDiff::errorId).containsExactly("e2", "e1");
        assertThat(errors.get(1).message()).isEqualTo("boom e1");
        assertThat(errors.get(1).before()).isEqualTo(2);
        assertThat(errors.get(1).after()).isEqualTo(7);
    }

    /** A group can be mostly calls in one window and not the other: the rule of the read is per window. */
    @Test
    void anErrorRowTakesItsCallFromTheBeforeWindowThenTheAfterOne() {
        Compare.Snapshot one = snapshot(before, 10, Map.of(), Map.of(), Map.of(),
                Map.of("both", failedCallGroup("both", 1, "GET a"), "before", failedCallGroup("before", 1, "GET b"),
                        "after", errorGroup("after", 1), "neither", errorGroup("neither", 1)));
        Compare.Snapshot two = snapshot(after, 10, Map.of(), Map.of(), Map.of(),
                Map.of("both", failedCallGroup("both", 1, "GET later"), "before", errorGroup("before", 1),
                        "after", failedCallGroup("after", 1, "GET c"), "neither", errorGroup("neither", 1)));

        Map<String, String> targets = new HashMap<>();
        for (Compare.ErrorDiff diff : Compare.diff(one, two).errors()) {
            targets.put(diff.errorId(), diff.target());
        }

        assertThat(targets).containsEntry("both", "GET a").containsEntry("before", "GET b")
                .containsEntry("after", "GET c").containsEntry("neither", null);
    }
}
