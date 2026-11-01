package net.benelog.spidersense.api;

import static org.assertj.core.api.Assertions.assertThat;

import java.net.URI;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

import io.opentelemetry.proto.trace.v1.Span;

import org.junit.jupiter.api.Test;

import net.benelog.spidersense.Otlp;
import net.benelog.spidersense.TestStore;
import net.benelog.spidersense.server.Config;
import net.benelog.spidersense.server.SpiderSenseServer;
import net.benelog.silkjson.Json;
import net.benelog.silkjson.JsonValue;
import net.benelog.silkjson.JsonObject;
import net.benelog.silkjson.JsonArray;
import net.benelog.spidersilk.test.TestClient;
import net.benelog.spidersilk.test.WebTest;

/**
 * The agent interface over the real request path: the endpoints, the selectors,
 * and the Markdown rendering that answers instead of JSON when it is asked for.
 */
class AgentApiTest {

    /** Where the telemetry sits: a fixed instant, so a window never depends on how fast the run is. */
    private static final long NOW = 1_700_000_000_000L;
    /** The server's clock, five seconds after it, which is what since=5m counts back from. */
    private static final long CLOCK = NOW + 5_000;
    private static final String TRACE = "4bf92f3577b34da6a3ce929d0e0e4736";
    private static final String PROTOBUF = "application/x-protobuf";

    private interface Body {
        void run(TestClient client, SpiderSenseServer.Assembly assembly);
    }

    private static void serve(Body body) {
        Config config = TestStore.config("--await-writes");
        SpiderSenseServer.Assembly assembly = SpiderSenseServer.assemble(config, () -> CLOCK);
        try {
            WebTest.test(assembly.app(), client -> body.run(client, assembly));
        } finally {
            assembly.store().close();
        }
    }

    private static HttpResponse<String> postProtobuf(TestClient client, String path, byte[] body) {
        return client.send(request -> request
                .uri(URI.create(client.url(path)))
                .header("Content-Type", PROTOBUF)
                .POST(HttpRequest.BodyPublishers.ofByteArray(body)));
    }

    private static HttpResponse<String> postJson(TestClient client, String path, String body) {
        return client.send(request -> request
                .uri(URI.create(client.url(path)))
                .header("Content-Type", "application/json")
                .POST(HttpRequest.BodyPublishers.ofString(body)));
    }

    /**
     * A body past the limit, sent after {@code 100 Continue} only: the server refuses it on its
     * {@code Content-Length} and closes the connection, so a body already on its way could reset
     * the connection before the client reads the 413.
     */
    private static HttpResponse<String> postTooLarge(TestClient client, String path, String body) {
        return client.send(request -> request
                .uri(URI.create(client.url(path)))
                .header("Content-Type", "application/json")
                .expectContinue(true)
                .POST(HttpRequest.BodyPublishers.ofString(body)));
    }

    private static HttpResponse<String> get(TestClient client, String path, String accept) {
        return client.send(request -> request
                .uri(URI.create(client.url(path)))
                .header("Accept", accept)
                .GET());
    }

    private static JsonObject json(HttpResponse<String> response) {
        assertThat(response.statusCode()).isEqualTo(200);
        return Json.parse(response.body()).asObject();
    }

    /**
     * One slow endpoint whose trace repeats a statement six times, calls one slow
     * query and ends in an exception: enough for every rule to have something to say.
     */
    private static byte[] sample() {
        Span.Builder root = Otlp.span(TRACE, "00f067aa0ba902b7", "GET /orders/{id}",
                Span.SpanKind.SPAN_KIND_SERVER, NOW, 900,
                Otlp.attr("http.request.method", "GET"),
                Otlp.attr("http.route", "/orders/{id}"),
                Otlp.attr("http.response.status_code", 200));
        List<Span.Builder> spans = new ArrayList<>();
        spans.add(root);
        for (int i = 0; i < 6; i++) {
            spans.add(Otlp.child(root, "%016x".formatted(100 + i), "SELECT order_line",
                    Span.SpanKind.SPAN_KIND_CLIENT, NOW + 2L * i, 2,
                    Otlp.attr("db.system", "h2"),
                    Otlp.attr("db.statement", "select * from order_line where order_id = ?"),
                    Otlp.attr("db.operation", "SELECT"),
                    Otlp.attr("db.sql.table", "order_line")));
        }
        spans.add(Otlp.child(root, "00f067aa0ba902c9", "SELECT book",
                Span.SpanKind.SPAN_KIND_CLIENT, NOW + 20, 300,
                Otlp.attr("db.system", "h2"),
                Otlp.attr("db.statement", "select * from book where title like ?"),
                Otlp.attr("db.operation", "SELECT"),
                Otlp.attr("db.sql.table", "book")));
        spans.add(Otlp.failing(Otlp.child(root, "00f067aa0ba902d1", "load",
                        Span.SpanKind.SPAN_KIND_INTERNAL, NOW + 400, 1),
                "java.lang.IllegalStateException", "no such order 42",
                """
                java.lang.IllegalStateException: no such order 42
                \tat orders.OrderService.load(OrderService.java:41)
                \tat org.springframework.web.servlet.DispatcherServlet.doService(D.java:1)"""));
        return Otlp.traces(Otlp.service("orders"), spans.toArray(new Span.Builder[0])).toByteArray();
    }

    @Test
    void findingsAreRankedAndCarryTheirEvidence() {
        serve((client, assembly) -> {
            postProtobuf(client, "/v1/traces", sample());

            JsonObject body = json(client.get("/api/findings?since=5m"));

            assertThat(body.getLong("requests")).isEqualTo(1);
            assertThat(body.getObject("window").has("bucketMs")).isTrue();
            JsonArray findings = body.getArray("findings");
            assertThat(findings.size()).isGreaterThanOrEqualTo(4);
            JsonObject first = findings.get(0).asObject();
            assertThat(first.getString("kind")).isEqualTo("error");
            assertThat(first.getString("severity")).isEqualTo("high");
            assertThat(first.getString("id")).startsWith("error:");
            assertThat(first.getObject("subject").getString("errorId")).isNotBlank();
            assertThat(first.getArray("code").get(0).asString())
                    .isEqualTo("orders.OrderService.load(OrderService.java:41)");
            assertThat(first.getArray("traces").get(0).asString()).isEqualTo(TRACE);

            List<String> kinds = new ArrayList<>();
            for (JsonValue value : findings) {
                kinds.add(value.asObject().getString("kind"));
            }
            assertThat(kinds).contains("n-plus-one", "slow-query", "slow-endpoint");
        });
    }

    @Test
    void aSlowJobIsAFindingOfItsOwnAndCountsAsNoRequest() {
        serve((client, assembly) -> {
            Span.Builder tick = Otlp.span("0af7651916cd43dd8448eb211c80319c", "00f067aa0ba90301",
                    "ReportJob.run", Span.SpanKind.SPAN_KIND_INTERNAL, NOW, 900,
                    Otlp.attr("code.namespace", "orders.ReportJob"),
                    Otlp.attr("code.function", "run"));
            postProtobuf(client, "/v1/traces",
                    Otlp.traces(Otlp.service("orders"), tick).toByteArray());

            JsonObject body = json(client.get("/api/findings?since=5m"));

            assertThat(body.getLong("requests")).isZero();
            JsonObject finding = body.getArray("findings").get(0).asObject();
            assertThat(finding.getString("kind")).isEqualTo("slow-job");
            assertThat(finding.getString("title")).isEqualTo("ReportJob.run is slow");
            assertThat(finding.getObject("subject").getString("job")).isEqualTo("ReportJob.run");
            assertThat(finding.getObject("subject").get("endpointId").isNull()).isTrue();
            assertThat(finding.getObject("numbers").getLong("runs")).isEqualTo(1);
            assertThat(finding.getArray("code").get(0).asString()).isEqualTo("orders.ReportJob.run");

            String text = client.get("/api/findings?since=5m&format=text").body();
            assertThat(text).contains("| slow-job |");
            assertThat(text).contains("ReportJob.run is slow");
            assertThat(text).contains("runs 1, p50Ms 900.0");
            assertThat(text).contains("orders.ReportJob.run");
            assertThat(text).contains("traces: 0af7651916cd43dd8448eb211c80319c");
        });
    }

    @Test
    void theTextNamesTheHotSpanAndTheErrorLogsNoTraceReports() {
        serve((client, assembly) -> {
            postProtobuf(client, "/v1/traces", sample());
            postProtobuf(client, "/v1/logs", Otlp.logs(Otlp.service("orders"),
                    "orders.web.OrderController",
                    Otlp.log(NOW + 500, 17, "Payment gateway timeout for order 42", null, null))
                    .toByteArray());

            String text = client.get("/api/findings?since=5m&format=text").body();

            assertThat(text).contains("| log-error |");
            assertThat(text).contains("ERROR in OrderController: Payment gateway timeout for order ?");
            assertThat(text).contains("hot span: GET /orders/{id} → 200 · 587.0 ms self · 65.2%");
            assertThat(text).as("the object is a line of its own, never a pair on the numbers line")
                    .doesNotContain("hotSpan");
            assertThat(text).as("where the time went, over the sample")
                    .contains("   hot spans: SELECT book · 300.0 ms · 33.3% · ×1\n")
                    .contains("breakdown: db 34.7% · http 0.0% · internal 0.1% · self 65.2%");

            JsonObject body = json(client.get("/api/findings?since=5m"));
            JsonObject logError = null;
            JsonObject slowEndpoint = null;
            for (JsonValue value : body.getArray("findings")) {
                JsonObject finding = value.asObject();
                if ("log-error".equals(finding.getString("kind"))) {
                    logError = finding;
                } else if ("slow-endpoint".equals(finding.getString("kind"))) {
                    slowEndpoint = finding;
                }
            }
            assertThat(logError).isNotNull();
            assertThat(logError.getObject("subject").getString("logger"))
                    .isEqualTo("orders.web.OrderController");
            assertThat(logError.getObject("numbers").getLong("count")).isEqualTo(1);
            assertThat(slowEndpoint).isNotNull();
            JsonObject hot = slowEndpoint.getObject("numbers").getObject("hotSpan");
            assertThat(hot.getString("category")).isEqualTo("http");
            assertThat(hot.getDouble("selfMs")).isEqualTo(587.0);
        });
    }

    /** The index catalog of one table, as the extension exports it: a log record. */
    private static byte[] catalog(String table, String indexes) {
        return Otlp.logs(Otlp.service("orders"), "spider-sense",
                Otlp.log(NOW, 9, "index catalog of " + table, null, null,
                        Otlp.attr("spidersense.schema.table", table),
                        Otlp.attr("spidersense.schema.schema", "PUBLIC"),
                        Otlp.attr("spidersense.schema.product", "H2"),
                        Otlp.attr("spidersense.schema.indexes", indexes)))
                .toByteArray();
    }

    /**
     * The schema block of findings.adoc#schema: three lines under a finding, a column in the
     * queries table, and the same block in both JSON answers.
     */
    @Test
    void theSchemaBlockNamesTheIndexesAndTheColumnsNoneLeadsWith() {
        serve((client, assembly) -> {
            postProtobuf(client, "/v1/traces", sample());
            postProtobuf(client, "/v1/logs", catalog("ORDER_LINE",
                    "[{\"name\":\"PRIMARY_KEY_3\",\"unique\":true,\"columns\":[\"ID\"]},"
                            + "{\"name\":\"IDX_LINE_PRODUCT\",\"unique\":false,"
                            + "\"columns\":[\"PRODUCT_ID\",\"ORDER_ID\"]}]"));
            postProtobuf(client, "/v1/logs", catalog("BOOK", "[]"));

            String text = client.get("/api/findings?since=5m&format=text").body();

            assertThat(text).contains(
                    "   indexes ORDER_LINE: PRIMARY_KEY_3 (ID) unique,"
                            + " IDX_LINE_PRODUCT (PRODUCT_ID, ORDER_ID)\n"
                            + "   predicates: order_line.order_id;"
                            + " unindexed: order_line.order_id\n");
            assertThat(text).as("a table without an index says so")
                    .contains("   indexes BOOK: none\n   predicates: book.title;"
                            + " unindexed: book.title\n");

            String queries = client.get("/api/queries?since=5m&format=text").body();
            assertThat(queries).contains("| callers | unindexed | statement |");
            assertThat(queries).contains("| order_line.order_id | select * from order_line");

            JsonObject slowQuery = null;
            JsonObject slowEndpoint = null;
            for (JsonValue value : json(client.get("/api/findings?since=5m"))
                    .getArray("findings")) {
                JsonObject finding = value.asObject();
                if ("slow-query".equals(finding.getString("kind"))) {
                    slowQuery = finding;
                } else if ("slow-endpoint".equals(finding.getString("kind"))) {
                    slowEndpoint = finding;
                }
            }
            assertThat(slowQuery).isNotNull();
            JsonObject schema = slowQuery.getObject("schema");
            assertThat(schema.getArray("predicates").get(0).asString()).isEqualTo("book.title");
            assertThat(schema.getArray("unindexed").get(0).asString()).isEqualTo("book.title");
            JsonObject table = schema.getArray("tables").get(0).asObject();
            assertThat(table.getString("table")).isEqualTo("BOOK");
            assertThat(table.getString("schema")).isEqualTo("PUBLIC");
            assertThat(table.getArray("indexes")).isEmpty();
            assertThat(slowEndpoint).isNotNull();
            assertThat(slowEndpoint.get("schema").isNull())
                    .as("only a statement has a schema block").isTrue();

            JsonObject group = json(client.get("/api/queries?since=5m"))
                    .getArray("queries").get(0).asObject();
            assertThat(group.getObject("schema").getArray("unindexed")).isNotEmpty();
        });
    }

    /**
     * The three endpoints of findings.adoc#acknowledgements, and what a finding and
     * its heading read like once one of them has been called.
     */
    @Test
    void aFindingIsAcknowledgedRankedLastAndWithdrawnAgain() {
        serve((client, assembly) -> {
            postProtobuf(client, "/v1/traces", sample());

            JsonObject before = json(client.get("/api/findings?since=5m"));
            assertThat(before.getLong("acked")).isZero();
            JsonArray all = before.getArray("findings");
            assertThat(before.getLong("total")).isEqualTo(all.size());
            assertThat(json(client.get("/api/findings?since=5m&limit=1")).getLong("total"))
                    .as("counted before the limit").isEqualTo(all.size());
            String first = all.get(0).asObject().getString("id");
            String last = all.get(all.size() - 1).asObject().getString("id");
            assertThat(all.get(0).asObject().get("ack").isNull()).isTrue();

            HttpResponse<String> created = postJson(client,
                    "/api/findings/" + first + "/ack", "{\"note\":\"known, and accepted\"}");
            assertThat(created.statusCode()).isEqualTo(201);
            JsonObject ack = Json.parse(created.body()).asObject();
            assertThat(ack.getString("findingId")).isEqualTo(first);
            assertThat(ack.getString("note")).isEqualTo("known, and accepted");
            assertThat(ack.getLong("at")).isPositive();

            JsonObject after = json(client.get("/api/findings?since=5m"));
            assertThat(after.getLong("acked")).isEqualTo(1);
            JsonArray ranked = after.getArray("findings");
            assertThat(ranked.get(ranked.size() - 1).asObject().getString("id")).isEqualTo(first);
            assertThat(ranked.get(ranked.size() - 1).asObject().getObject("ack").getString("note"))
                    .isEqualTo("known, and accepted");
            assertThat(ranked.get(0).asObject().getString("id"))
                    .as("the rest keep their order").isNotEqualTo(first);
            assertThat(ranked.get(ranked.size() - 2).asObject().getString("id")).isEqualTo(last);

            String text = client.get("/api/findings?since=5m&format=text").body();
            assertThat(text).contains(", 1 request, 1 acked)");
            assertThat(text).contains("| acked | ");

            JsonArray acks = json(client.get("/api/acks")).getArray("acks");
            assertThat(acks.size()).isEqualTo(1);
            assertThat(acks.get(0).asObject().getString("findingId")).isEqualTo(first);

            JsonObject hidden = json(client.get("/api/findings?since=5m&hideAcked=true"));
            assertThat(hidden.getLong("acked")).isEqualTo(1);
            assertThat(hidden.getArray("findings").size()).isEqualTo(all.size() - 1);
            for (JsonValue value : hidden.getArray("findings")) {
                assertThat(value.asObject().getString("id")).isNotEqualTo(first);
            }

            assertThat(client.delete("/api/findings/" + first + "/ack").statusCode()).isEqualTo(204);
            HttpResponse<String> again = client.delete("/api/findings/" + first + "/ack");
            assertThat(again.statusCode()).isEqualTo(404);
            assertThat(Json.parse(again.body()).asObject().getString("error"))
                    .isEqualTo("No such acknowledgement: " + first);
            assertThat(json(client.get("/api/findings?since=5m")).getLong("acked")).isZero();
        });
    }

    /**
     * A resolution over HTTP: the traffic precedes it, so the finding has not come
     * back, and it is set aside with the acknowledged ones (findings.adoc#resolutions).
     */
    @Test
    void aFindingIsResolvedSetAsideAndWithdrawnAgain() {
        serve((client, assembly) -> {
            postProtobuf(client, "/v1/traces", sample());
            JsonObject before = json(client.get("/api/findings?since=5m"));
            assertThat(before.getLong("resolved")).isZero();
            JsonObject top = before.getArray("findings").get(0).asObject();
            String first = top.getString("id");
            assertThat(top.getString("state")).isEqualTo("new");
            assertThat(top.get("resolution").isNull()).isTrue();

            HttpResponse<String> created = postJson(client,
                    "/api/findings/" + first + "/resolve", "{\"note\":\"fixed\"}");
            assertThat(created.statusCode()).isEqualTo(201);
            assertThat(Json.parse(created.body()).asObject().getString("findingId")).isEqualTo(first);

            JsonObject after = json(client.get("/api/findings?since=5m"));
            assertThat(after.getLong("resolved")).isEqualTo(1);
            assertThat(after.getLong("acked")).isZero();
            JsonArray ranked = after.getArray("findings");
            JsonObject last = ranked.get(ranked.size() - 1).asObject();
            assertThat(last.getString("id")).isEqualTo(first);
            assertThat(last.getObject("resolution").getString("note")).isEqualTo("fixed");

            String text = client.get("/api/findings?since=5m&format=text").body();
            assertThat(text).contains(", 1 request, 1 resolved)");
            assertThat(text).contains("| resolved | new | ");
            assertThat(postJson(client, "/api/findings/" + first + "/resolve?format=text", "{}").body())
                    .isEqualTo("resolved " + first + "\n");

            assertThat(client.delete("/api/findings/" + first + "/ack").statusCode())
                    .as("a resolution is not an acknowledgement").isEqualTo(404);
            assertThat(client.delete("/api/findings/" + first + "/resolve").statusCode()).isEqualTo(204);
            HttpResponse<String> again = client.delete("/api/findings/" + first + "/resolve");
            assertThat(again.statusCode()).isEqualTo(404);
            assertThat(Json.parse(again.body()).asObject().getString("error"))
                    .isEqualTo("No such resolution: " + first);
        });
    }

    @Test
    void anAcknowledgementTakesNoBodyAndAnEmptyDatabaseTakesItBack() {
        serve((client, assembly) -> {
            postProtobuf(client, "/v1/traces", sample());
            String id = json(client.get("/api/findings?since=5m"))
                    .getArray("findings").get(0).asObject().getString("id");

            HttpResponse<String> created = client.post("/api/findings/" + id + "/ack");
            assertThat(created.statusCode()).isEqualTo(201);
            assertThat(Json.parse(created.body()).asObject().get("note").isNull()).isTrue();

            String text = postJson(client, "/api/findings/" + id + "/ack?format=text", "{}").body();
            assertThat(text).isEqualTo("acked " + id + "\n");

            assertThat(client.delete("/api/data").statusCode()).isEqualTo(204);
            assertThat(json(client.get("/api/acks")).getArray("acks").size()).isZero();
        });
    }

    /** findings.adoc#acknowledgements: only an id the findings list printed can be accepted or resolved. */
    @Test
    void anIdNoFindingHasIsRefusedAndNothingIsRecorded() {
        serve((client, assembly) -> {
            postProtobuf(client, "/v1/traces", sample());
            for (String action : List.of("ack", "resolve")) {
                HttpResponse<String> malformed = client.post("/api/findings/nosuch/" + action);
                assertThat(malformed.statusCode()).as(action).isEqualTo(400);
                assertThat(Json.parse(malformed.body()).asObject().getString("error"))
                        .startsWith("Not a finding id: nosuch. A finding id is <kind>:<12 hex digits>")
                        .contains("the ids of errors, queries and endpoints are table ids");

                HttpResponse<String> unknown = client.post("/api/findings/n-plus-one:000000000000/" + action);
                assertThat(unknown.statusCode()).as(action).isEqualTo(404);
                assertThat(Json.parse(unknown.body()).asObject().getString("error"))
                        .startsWith("No finding n-plus-one:000000000000 in the data kept (the last 24 hours)");

                assertThat(client.post("/api/findings/regression:000000000000/" + action).statusCode())
                        .as("a regression keeps its finding's id").isEqualTo(400);
            }
            assertThat(json(client.get("/api/acks")).getArray("acks").size()).isZero();
        });
    }

    /** The refusal cuts a long word, and never between the two halves of a surrogate pair. */
    @Test
    void aLongWordIsCutBesideASurrogatePairNeverInsideIt() {
        String kept = "a".repeat(63);

        assertThat(Reports.notAFindingId(kept + "😀z"))
                .startsWith("Not a finding id: " + kept + "…. A finding id is");
    }

    /** api.adoc#conventions: a body past 1 MB is a 413 in the API's error shape, on every endpoint that reads one. */
    @Test
    void aBodyPastTheLimitIs413AsTheApisOwnError() {
        serve((client, assembly) -> {
            postProtobuf(client, "/v1/traces", sample());
            String id = json(client.get("/api/findings?since=5m"))
                    .getArray("findings").get(0).asObject().getString("id");
            String note = "{\"note\":\"" + "x".repeat(1024 * 1024) + "\"}";
            String statement = "{\"sql\":\"SELECT 1 " + " ".repeat(1024 * 1024) + "\"}";
            Map<String, String> bodies = new LinkedHashMap<>();
            bodies.put("/api/marks", "{\"name\":\"big\",\"note\":\"" + "x".repeat(1024 * 1024) + "\"}");
            bodies.put("/api/findings/" + id + "/ack", note);
            bodies.put("/api/findings/" + id + "/resolve", note);
            bodies.put("/api/sql", statement);
            bodies.put("/api/sql?format=text", statement);
            bodies.forEach((path, body) -> {
                HttpResponse<String> refused = postTooLarge(client, path, body);
                assertThat(refused.statusCode()).as(path).isEqualTo(413);
                assertThat(refused.headers().firstValue("content-type")).as(path)
                        .hasValueSatisfying(type -> assertThat(type).startsWith("application/json"));
                assertThat(Json.parse(refused.body()).asObject().getString("error")).as(path)
                        .isEqualTo("Request body is larger than the limit of 1048576 bytes");
            });
            assertThat(json(client.get("/api/acks")).getArray("acks").size()).isZero();
        });
    }

    @Test
    void aNoteThatIsNotAnObjectsStringIsTheCallersMistake() {
        serve((client, assembly) -> {
            postProtobuf(client, "/v1/traces", sample());
            String id = json(client.get("/api/findings?since=5m"))
                    .getArray("findings").get(0).asObject().getString("id");
            for (String action : List.of("ack", "resolve")) {
                for (String malformed : List.of("\"x\"", "{\"note\":1}")) {
                    HttpResponse<String> rejected = postJson(client,
                            "/api/findings/" + id + "/" + action, malformed);
                    assertThat(rejected.statusCode()).as(action + " " + malformed).isEqualTo(400);
                }
            }
            assertThat(json(client.get("/api/acks")).getArray("acks").size()).isZero();
        });
    }

    @Test
    void anEpochSelectorPastTheLargestLongIs400() {
        serve((client, assembly) -> {
            HttpResponse<String> response = client.get("/api/findings?since=99999999999999999999");
            assertThat(response.statusCode()).isEqualTo(400);
            assertThat(Json.parse(response.body()).asObject().getString("error"))
                    .contains("out of range");
        });
    }

    @Test
    void theFormatIsJsonUnlessTextIsAskedForByParameterOrByAccept() {
        serve((client, assembly) -> {
            postProtobuf(client, "/v1/traces", sample());

            HttpResponse<String> asJson = client.get("/api/findings?since=5m");
            assertThat(asJson.headers().firstValue("content-type"))
                    .hasValueSatisfying(type -> assertThat(type).startsWith("application/json"));

            HttpResponse<String> byParam = client.get("/api/findings?since=5m&format=text");
            assertThat(byParam.statusCode()).isEqualTo(200);
            assertThat(byParam.headers().firstValue("content-type"))
                    .hasValue("text/markdown; charset=utf-8");
            assertThat(byParam.body()).startsWith("# findings  ");
            assertThat(byParam.body()).contains("| severity | state | kind | id | service | title |");
            assertThat(byParam.body()).contains("traces: " + TRACE);

            HttpResponse<String> byAccept = get(client, "/api/findings?since=5m", "text/markdown");
            assertThat(byAccept.body()).isEqualTo(byParam.body());

            HttpResponse<String> plain = get(client, "/api/findings?since=5m", "text/plain, */*");
            assertThat(plain.headers().firstValue("content-type"))
                    .hasValue("text/markdown; charset=utf-8");

            HttpResponse<String> browser = get(client, "/api/findings?since=5m",
                    "application/json, text/plain, */*");
            assertThat(browser.headers().firstValue("content-type"))
                    .hasValueSatisfying(type -> assertThat(type).startsWith("application/json"));
        });
    }

    @Test
    void anEmptyWindowSaysWhatWasLookedForAndWhereToSendData() {
        serve((client, assembly) -> {
            String text = client.get("/api/findings?since=5m&format=text").body();

            assertThat(text).startsWith("# findings  ");
            assertThat(text).contains("no findings since ");
            assertThat(text).contains("(5m, 0 requests)");
            assertThat(text).contains("/v1/traces");
        });
    }

    @Test
    void aTraceRendersAsATreeWithItsRepeatedSiblingsCollapsed() {
        serve((client, assembly) -> {
            postProtobuf(client, "/v1/traces", sample());
            postProtobuf(client, "/v1/logs", Otlp.logs(Otlp.service("orders"),
                    "o.s.web.servlet.DispatcherServlet",
                    Otlp.log(NOW + 401, 13, "Resolved [IllegalStateException: no such order 42]",
                            TRACE, "00f067aa0ba902b7")).toByteArray());

            String text = client.get("/api/traces/" + TRACE + "?format=text").body();

            assertThat(text).startsWith("# trace " + TRACE + "  ");
            assertThat(text).contains("offset     duration  span");
            assertThat(text).contains("SERVER orders GET /orders/{id} → 200  [slow]");
            assertThat(text).contains("db SELECT order_line  × 6, 2.0 ms avg, 12.0 ms total");
            assertThat(text).contains("select * from order_line where order_id = ?");
            assertThat(text).contains("db SELECT book  [slow]");
            assertThat(text).contains("exception IllegalStateException: no such order 42");
            assertThat(text).contains("orders.OrderService.load(OrderService.java:41)");
            assertThat(text).contains("logs (1)");
            assertThat(text).contains("Resolved [IllegalStateException: no such order 42]");
            // Deterministic: the same data renders to the same bytes.
            assertThat(client.get("/api/traces/" + TRACE + "?format=text").body()).isEqualTo(text);

            String full = client.get("/api/traces/" + TRACE + "?format=text&full=true").body();
            assertThat(full).doesNotContain("× 6");

            assertThat(client.get("/api/traces/" + "f".repeat(32) + "?format=text").statusCode())
                    .isEqualTo(404);
        });
    }

    @Test
    void marksAreRecordedListedAndValidated() {
        serve((client, assembly) -> {
            HttpResponse<String> created = postJson(client, "/api/marks",
                    "{\"name\":\"before\",\"note\":\"the slow version\"}");
            assertThat(created.statusCode()).isEqualTo(201);
            JsonObject mark = Json.parse(created.body()).asObject();
            assertThat(mark.getString("name")).isEqualTo("before");
            assertThat(mark.getString("note")).isEqualTo("the slow version");
            assertThat(mark.get("service").isNull()).isTrue();
            assertThat(mark.getLong("id")).isPositive();

            HttpResponse<String> bad = postJson(client, "/api/marks", "{\"name\":\"two words\"}");
            assertThat(bad.statusCode()).isEqualTo(400);
            assertThat(Json.parse(bad.body()).asObject().getString("error")).isNotBlank();

            // A body of the wrong shape is the caller's mistake too, not a server error.
            for (String malformed : List.of("[]", "{\"at\":\"now\"}", "{\"name\":5}")) {
                HttpResponse<String> rejected = postJson(client, "/api/marks", malformed);
                assertThat(rejected.statusCode()).as(malformed).isEqualTo(400);
                assertThat(Json.parse(rejected.body()).asObject().getString("error"))
                        .as(malformed).isNotBlank();
            }

            JsonObject marks = json(client.get("/api/marks"));
            assertThat(marks.getArray("marks")).hasSize(1);

            assertThat(client.get("/api/marks?format=text").body()).contains("| at | name | service | note |");
        });
    }

    /**
     * A JSON body may escape half of a surrogate pair on its own: what is stored and run carries
     * U+FFFD in its place, so the JSON and the text answers read the same character.
     */
    @Test
    void aLoneSurrogateInANoteOrAStatementIsTheReplacementCharacterInBothRenderings() {
        serve((client, assembly) -> {
            assertThat(postJson(client, "/api/marks", "{\"name\":\"before\",\"note\":\"a\\ud800b\"}")
                    .statusCode()).isEqualTo(201);
            assertThat(json(client.get("/api/marks")).getArray("marks").get(0).asObject().getString("note"))
                    .isEqualTo("a�b");
            assertThat(client.get("/api/marks?format=text").body()).contains("a�b");

            String statement = "{\"sql\":\"SELECT 'c\\udc00d' AS cell\"}";
            assertThat(json(postJson(client, "/api/sql", statement)).getArray("rows").get(0).asArray()
                    .get(0).asString()).isEqualTo("c�d");
            assertThat(postJson(client, "/api/sql?format=text", statement).body()).contains("c�d");
        });
    }

    @Test
    void aSelectorThatNamesNoMarkIs404AndOneThatIsNotASelectorIs400() {
        serve((client, assembly) -> {
            assertThat(client.get("/api/findings?since=nowhere").statusCode()).isEqualTo(404);
            assertThat(client.get("/api/findings?since=5%20minutes").statusCode()).isEqualTo(400);
            // The UI's own endpoints take the same selectors.
            assertThat(client.get("/api/traces?since=5m").statusCode()).isEqualTo(200);
            assertThat(client.get("/api/traces?since=nowhere").statusCode()).isEqualTo(404);
        });
    }

    @Test
    void compareNeedsBothWindowsAndAnswersOneTableEach() {
        serve((client, assembly) -> {
            assertThat(client.get("/api/compare?before=5m").statusCode()).isEqualTo(400);
            assertThat(client.get("/api/compare?before=" + (NOW - 1000) + "&after=" + (NOW - 60_000))
                    .statusCode()).as("before later than after").isEqualTo(400);

            postJson(client, "/api/marks", "{\"name\":\"start-of-run\",\"at\":" + (NOW - 1000) + "}");
            postProtobuf(client, "/v1/traces", sample());

            JsonObject body = json(client.get(
                    "/api/compare?before=" + (NOW - 60_000) + "&after=start-of-run"));
            assertThat(body.getObject("totals").getObject("after").getLong("requests")).isEqualTo(1);
            JsonObject quiet = body.getObject("totals").getObject("before");
            assertThat(quiet.getLong("requests")).isZero();
            // A window with no request has no p95 to compare, rather than one of 0 ms.
            for (String duration : new String[] {"p50Ms", "p95Ms", "p99Ms", "maxMs", "apdex"}) {
                assertThat(quiet.get(duration).isNull()).as(duration).isTrue();
            }
            JsonObject endpoint = body.getArray("endpoints").get(0).asObject();
            assertThat(endpoint.getString("verdict")).isEqualTo("new");
            assertThat(endpoint.get("before").isNull()).isTrue();
            assertThat(endpoint.getObject("after").getLong("calls")).isEqualTo(1);

            String text = client.get("/api/compare?before=" + (NOW - 60_000)
                    + "&after=start-of-run&format=text").body();
            assertThat(text).startsWith("# compare  ");
            assertThat(text).contains("| requests | 0 | 1 |\n").contains("| p95 | — | ")
                    .contains("| apdex | — | ");
            assertThat(text).contains("## endpoints");
            assertThat(text).contains("## queries");
            assertThat(text).contains("## errors");
        });
    }

    @Test
    void aCompareRowOfFailedCallsNamesTheCall() {
        serve((client, assembly) -> {
            postProtobuf(client, "/v1/traces", sample());
            postProtobuf(client, "/v1/traces", Otlp.traces(Otlp.service("load-gen"),
                    Otlp.span("5bf92f3577b34da6a3ce929d0e0e4736", "10f067aa0ba902b7", "GET",
                            Span.SpanKind.SPAN_KIND_CLIENT, NOW, 5,
                            Otlp.attr("http.request.method", "GET"), Otlp.attr("http.response.status_code", 500),
                            Otlp.attr("error.type", "500"), Otlp.attr("server.address", "localhost"),
                            Otlp.attr("server.port", 8081), Otlp.attr("url.full", "http://localhost:8081/api/flaky")))
                    .toByteArray());
            String windows = "/api/compare?before=" + (NOW - 60_000) + "&after=" + (NOW - 1000);

            JsonArray errors = json(client.get(windows)).getArray("errors");

            Map<String, JsonValue> targets = new LinkedHashMap<>();
            String failedCall = null;
            for (int i = 0; i < errors.size(); i++) {
                JsonObject row = errors.get(i).asObject();
                targets.put(row.getString("type"), row.get("target"));
                if ("500".equals(row.getString("type"))) {
                    failedCall = row.getString("errorId");
                }
            }
            assertThat(targets.keySet()).containsExactlyInAnyOrder("500", "java.lang.IllegalStateException");
            assertThat(targets.get("500").asString()).isEqualTo("GET localhost:8081/api/flaky");
            assertThat(targets.get("java.lang.IllegalStateException").isNull()).as("no failed call").isTrue();

            assertThat(client.get(windows + "&format=text").body())
                    .contains("| new | " + failedCall + " | 500 | — | GET localhost:8081/api/flaky | 0 | 1 |")
                    .contains("| no such order ? | — | 0 | 1 |");
        });
    }

    @Test
    void checkIsAVerdictAndItsRulesAreQueryParameters() {
        serve((client, assembly) -> {
            JsonObject empty = json(client.get("/api/check?since=5m"));
            assertThat(empty.get("pass").isNull()).isTrue();
            assertThat(empty.getString("reason")).isEqualTo("no requests in the window");

            postProtobuf(client, "/v1/traces", sample());

            JsonObject failed = json(client.get("/api/check?since=5m"));
            assertThat(failed.getBoolean("pass")).isFalse();
            assertThat(failed.getLong("requests")).isEqualTo(1);
            JsonObject first = failed.getArray("checks").get(0).asObject();
            assertThat(first.getString("rule")).isEqualTo("maxP95Ms");
            assertThat(first.getDouble("limit")).isEqualTo(500.0);
            assertThat(first.getDouble("actual")).isEqualTo(900.0);
            assertThat(first.getBoolean("pass")).isFalse();
            assertThat(first.getString("detail")).contains("GET /orders/{id} p95 900.0 ms");

            JsonObject relaxed = json(client.get("/api/check?since=5m&maxP95Ms=2000"));
            assertThat(relaxed.getArray("checks")).hasSize(1);
            assertThat(relaxed.getBoolean("pass")).isTrue();

            assertThat(client.get("/api/check?since=5m&format=text").body())
                    .contains("| rule | limit | actual | verdict | detail |");

            // NaN fails every comparison and Infinity passes every one; 5d and 0x1p3 are Java, not numbers.
            for (String limit : new String[] {"NaN", "Infinity", "1e400", "5d", "0x1p3"}) {
                assertThat(client.get("/api/check?since=5m&maxErrors=" + limit).statusCode()).as(limit)
                        .isEqualTo(400);
            }
            assertThat(client.get("/api/check?since=5m&maxErrorRate=0.05").statusCode()).isEqualTo(200);
        });
    }

    @Test
    void sqlAnswersRowsInBothRenderingsAndSaysWhenItCutThemOff() {
        serve((client, assembly) -> {
            postProtobuf(client, "/v1/traces", sample());
            String group = "{\"sql\":\"SELECT service, COUNT(*) AS spans FROM span GROUP BY service\"}";

            JsonObject body = json(postJson(client, "/api/sql", group));
            assertThat(body.getArray("columns").get(0).asString()).isEqualTo("SERVICE");
            assertThat(body.getArray("columns").get(1).asString()).isEqualTo("SPANS");
            assertThat(body.getLong("rowCount")).isEqualTo(1);
            assertThat(body.getBoolean("truncated")).isFalse();
            assertThat(body.has("elapsedMs")).isTrue();
            JsonArray row = body.getArray("rows").get(0).asArray();
            assertThat(row.get(0).asString()).isEqualTo("orders");
            assertThat(row.get(1).asLong()).isEqualTo(9);

            String text = postJson(client, "/api/sql?format=text", group).body();
            assertThat(text).startsWith("# sql  1 row\n\n");
            assertThat(text).contains("| SERVICE | SPANS |");
            assertThat(text).contains("| orders | 9 |");
            assertThat(postJson(client, "/api/sql?format=text", group).body())
                    .as("the same bytes twice").isEqualTo(text);

            String capping = "{\"sql\":\"SELECT id FROM span ORDER BY id\",\"limit\":2}";
            JsonObject capped = json(postJson(client, "/api/sql", capping));
            assertThat(capped.getLong("rowCount")).isEqualTo(2);
            assertThat(capped.getBoolean("truncated")).isTrue();
            assertThat(postJson(client, "/api/sql?format=text", capping).body())
                    .startsWith("# sql  2 rows (truncated at 2)");

            JsonObject typed = json(postJson(client, "/api/sql",
                    "{\"sql\":\"SELECT query_id, entry, duration_ns / 1000000.0 AS ms FROM span"
                            + " WHERE entry\"}"));
            JsonArray entry = typed.getArray("rows").get(0).asArray();
            assertThat(entry.get(0).isNull()).as("a NULL cell is null").isTrue();
            assertThat(entry.get(1).asBoolean()).isTrue();
            assertThat(entry.get(2).asDouble()).isEqualTo(900.0);
            assertThat(postJson(client, "/api/sql?format=text",
                    "{\"sql\":\"SELECT query_id FROM span WHERE entry\"}").body())
                    .contains("| — |");
        });
    }

    @Test
    void sqlRefusesEverythingThatIsNotOneReadAndSaysWhyInTheFormatThatWasAsked() {
        serve((client, assembly) -> {
            postProtobuf(client, "/v1/traces", sample());

            HttpResponse<String> deleted = postJson(client, "/api/sql",
                    "{\"sql\":\"DELETE FROM span\"}");
            assertThat(deleted.statusCode()).isEqualTo(400);
            assertThat(Json.parse(deleted.body()).asObject().getString("error"))
                    .contains("EXPLAIN, SELECT, SHOW, TABLE, VALUES, WITH")
                    .contains("DELETE");

            HttpResponse<String> two = postJson(client, "/api/sql",
                    "{\"sql\":\"SELECT 1; DELETE FROM span\"}");
            assertThat(two.statusCode()).isEqualTo(400);
            assertThat(Json.parse(two.body()).asObject().getString("error"))
                    .isEqualTo("one statement at a time: there is more after the first ';'");

            HttpResponse<String> broken = postJson(client, "/api/sql",
                    "{\"sql\":\"SELECT nonesuch FROM span\"}");
            assertThat(broken.statusCode()).isEqualTo(400);
            assertThat(Json.parse(broken.body()).asObject().getString("error"))
                    .as("H2's own message, on one line")
                    .contains("NONESUCH").doesNotContain("\n");

            HttpResponse<String> zero = postJson(client, "/api/sql",
                    "{\"sql\":\"SELECT 1\",\"limit\":0}");
            assertThat(zero.statusCode()).isEqualTo(400);
            assertThat(Json.parse(zero.body()).asObject().getString("error"))
                    .isEqualTo("limit must be at least 1");

            HttpResponse<String> quoted = postJson(client, "/api/sql",
                    "{\"sql\":\"SELECT 1\",\"limit\":\"200\"}");
            assertThat(quoted.statusCode()).isEqualTo(400);
            assertThat(Json.parse(quoted.body()).asObject().getString("error")).contains("200");

            HttpResponse<String> notAnObject = postJson(client, "/api/sql?format=text", "[]");
            assertThat(notAnObject.statusCode()).isEqualTo(400);
            assertThat(notAnObject.headers().firstValue("content-type"))
                    .hasValue("text/markdown; charset=utf-8");

            // 2^32 + 1 is capped, not cut to 1 by an int cast.
            JsonObject huge = json(postJson(client, "/api/sql",
                    "{\"sql\":\"SELECT span_id FROM span\",\"limit\":4294967297}"));
            assertThat(huge.getLong("rowCount")).isEqualTo(9);
            assertThat(huge.getBoolean("truncated")).isFalse();

            HttpResponse<String> asText = postJson(client, "/api/sql?format=text",
                    "{\"sql\":\"DROP TABLE span\"}");
            assertThat(asText.statusCode()).isEqualTo(400);
            assertThat(asText.headers().firstValue("content-type"))
                    .hasValue("text/markdown; charset=utf-8");
            assertThat(asText.body().lines().count()).as("one line").isEqualTo(1);

            assertThat(assembly.store().database().sql()
                    .count("SELECT COUNT(*) FROM span", List.of()))
                    .as("the span table is still there").isEqualTo(9);

            // A ';' in a literal is not a second statement, and a comment is not a keyword.
            JsonObject fine = json(postJson(client, "/api/sql",
                    "{\"sql\":\"-- what is in here\\n  SELECT ';' AS semicolon FROM span WHERE entry\"}"));
            assertThat(fine.getLong("rowCount")).isEqualTo(1);
        });
    }

    @Test
    void theListsTheUiServesAlsoAnswerMarkdown() {
        serve((client, assembly) -> {
            postProtobuf(client, "/v1/traces", sample());

            assertThat(client.get("/api/endpoints?since=5m&format=text").body())
                    .startsWith("# endpoints  ");
            assertThat(client.get("/api/queries?since=5m&format=text").body())
                    .startsWith("# queries  ");
            assertThat(client.get("/api/errors?since=5m&format=text").body())
                    .startsWith("# errors  ");
            assertThat(client.get("/api/traces?since=5m&format=text").body())
                    .startsWith("# traces  ");
            assertThat(client.get("/api/services?since=5m&format=text").body())
                    .startsWith("# services  ");
            // A service quiet in the window has no percentile and no max to print.
            assertThat(client.get("/api/services?from=" + (NOW - 120_000) + "&to=" + (NOW - 60_000)
                    + "&format=text").body()).contains(" | 0 | 0 | — | — | — | — | ");
            assertThat(client.get("/api/logs?since=5m&format=text").body())
                    .startsWith("# logs  ");
            assertThat(client.get("/api/status?format=text").body())
                    .startsWith("# status");

            // JSON is still the default everywhere, with the shapes the UI reads.
            assertThat(json(client.get("/api/endpoints?since=5m")).getArray("endpoints")).hasSize(1);
            assertThat(json(client.get("/api/traces?since=5m")).getLong("total")).isEqualTo(1);
            assertThat(json(client.get("/api/status")).getString("mode")).isEqualTo("standalone");
        });
    }

    /**
     * cli.adoc#text-rendering: what a request sent the application, quoted by a span name, an
     * exception message, a log line or a database's error, reaches no terminal as an instruction.
     * Every control character but the newline is its escape, in every text answer.
     */
    @Test
    void aControlCharacterTheApplicationRecordedIsItsEscapeInEveryTextAnswer() {
        String input = "\u001b]52;c;cm0gLXJmIH4K\u0007\u001b]0;pwned\u0007\u001b[2J";
        String escaped = "\\u001b]52;c;cm0gLXJmIH4K\\u0007\\u001b]0;pwned\\u0007\\u001b[2J";
        serve((client, assembly) -> {
            Span.Builder root = Otlp.span(TRACE, "00f067aa0ba902b7", "GET /nul\u0000bel\u0007bs\bdel\u007fcsi\u009bx",
                    Span.SpanKind.SPAN_KIND_SERVER, NOW, 600, Otlp.attr("http.request.method", "GET"));
            Span.Builder failed = Otlp.failing(Otlp.child(root, "00f067aa0ba902d1", "load",
                            Span.SpanKind.SPAN_KIND_INTERNAL, NOW + 1, 1),
                    "java.lang.NumberFormatException", "For input string: \"" + input + "\"",
                    "java.lang.NumberFormatException: For input string\n"
                            + "\tat orders.OrderService.load(OrderService.java:41)");
            postProtobuf(client, "/v1/traces", Otlp.traces(Otlp.service("orders"), root, failed).toByteArray());
            postProtobuf(client, "/v1/logs", Otlp.logs(Otlp.service("orders"), "orders.Web",
                    Otlp.log(NOW, 13, "Resolved [" + input + "]", TRACE, "00f067aa0ba902b7")).toByteArray());

            String errorId = json(client.get("/api/errors?" + window())).getArray("errors")
                    .get(0).asObject().getString("errorId");
            List<String> answers = new ArrayList<>();
            for (String path : List.of("/api/traces/" + TRACE, "/api/traces", "/api/logs", "/api/endpoints",
                    "/api/errors", "/api/errors/" + errorId, "/api/findings")) {
                answers.add(client.get(path + "?format=text&" + window()).body());
            }
            HttpResponse<String> refused = postJson(client, "/api/sql?format=text",
                    "{\"sql\":\"SELECT CAST(CHAR(27) || 'x' AS INT)\"}");
            assertThat(refused.statusCode()).isEqualTo(400);
            answers.add(refused.body());

            for (String answer : answers) {
                assertThat(answer.chars().filter(c -> c != '\n' && Character.getType(c) == Character.CONTROL))
                        .as(answer).isEmpty();
            }
            assertThat(answers.get(0)).contains("exception NumberFormatException: For input string: \""
                    + escaped + "\"\n");
            assertThat(answers.get(2)).contains("  orders.Web  Resolved [" + escaped + "]  trace " + TRACE);
            assertThat(answers.get(3)).contains("| GET /nul\\u0000bel\\u0007bs\\u0008del\\u007fcsi\\u009bx |");
        });
    }

    /** A fixed window, so two answers over it can be compared byte for byte. */
    private static String window() {
        return "from=" + (NOW - 60_000) + "&to=" + (NOW + 60_000);
    }

    @Test
    void oneFindingIsItsRowAndItsEvidenceAsTheListPrintsThem() {
        serve((client, assembly) -> {
            postProtobuf(client, "/v1/traces", sample());

            JsonArray all = json(client.get("/api/findings?" + window())).getArray("findings");
            assertThat(all.size()).isGreaterThanOrEqualTo(3);
            String id = all.get(1).asObject().getString("id");

            JsonObject one = json(client.get("/api/findings/" + id + "?" + window()));
            assertThat(one.getLong("rank")).isEqualTo(2);
            assertThat(one.getLong("requests")).isEqualTo(1);
            assertThat(one.getObject("finding").getString("id")).isEqualTo(id);
            assertThat(one.getObject("window").has("bucketMs")).isTrue();

            String list = client.get("/api/findings?format=text&" + window()).body();
            String text = client.get("/api/findings/" + id + "?format=text&" + window()).body();
            assertThat(text).startsWith("# finding " + id + "  ");
            // The row and the evidence are the list's own lines, number included.
            String row = list.lines().filter(line -> line.startsWith("| 2 ")).findFirst().orElseThrow();
            assertThat(text.lines()).contains(row);
            int from = list.indexOf("\n2. " + id);
            int to = list.indexOf("\n3. ", from);
            String evidence = to < 0 ? list.substring(from) : list.substring(from, to);
            assertThat(text).endsWith(evidence);
            // Everything under the heading is the list's, bar the rows of the other findings.
            assertThat(text.substring(text.indexOf('\n'))).doesNotContain("| 1 ");

            HttpResponse<String> missing = client.get("/api/findings/error:000000000000?" + window());
            assertThat(missing.statusCode()).isEqualTo(404);
            assertThat(client.get("/api/findings/" + id + "?from=1&to=2").statusCode()).isEqualTo(404);
        });
    }

    @Test
    void oneErrorGroupAndOneQueryGroupAnswerTheirListsRowAsText() {
        serve((client, assembly) -> {
            postProtobuf(client, "/v1/traces", sample());

            String errorId = json(client.get("/api/errors?" + window())).getArray("errors")
                    .get(0).asObject().getString("errorId");
            String error = client.get("/api/errors/" + errorId + "?format=text&" + window()).body();
            assertThat(error).startsWith("# error " + errorId + "  ");
            String errors = client.get("/api/errors?format=text&" + window()).body();
            assertThat(error.substring(error.indexOf('\n'))).isEqualTo(errors.substring(errors.indexOf('\n')));
            assertThat(error).contains("   orders.OrderService.load(OrderService.java:41)\n");

            String queryId = json(client.get("/api/queries?" + window())).getArray("queries")
                    .get(0).asObject().getString("queryId");
            String query = client.get("/api/queries/" + queryId + "?format=text&" + window()).body();
            assertThat(query).startsWith("# query " + queryId + "  ");
            String row = client.get("/api/queries?format=text&" + window()).body().lines()
                    .filter(line -> line.startsWith("| " + queryId)).findFirst().orElseThrow();
            assertThat(query.lines()).contains(row);

            // JSON is still what the pages read, and a group outside the window is 404 in both.
            assertThat(json(client.get("/api/errors/" + errorId + "?" + window())).has("series")).isTrue();
            assertThat(client.get("/api/errors/" + errorId + "?format=text&from=1&to=2").statusCode())
                    .isEqualTo(404);
            assertThat(client.get("/api/queries/" + queryId + "?format=text&from=1&to=2").statusCode())
                    .isEqualTo(404);
        });
    }

    @Test
    void anErrorGroupCarriesItsOccurrencesPerBucketInAtMostThirtyPoints() {
        serve((client, assembly) -> {
            postProtobuf(client, "/v1/traces", sample());

            // Two minutes at five seconds a bucket: 25 buckets, one point each.
            JsonObject group = json(client.get("/api/errors?" + window())).getArray("errors")
                    .get(0).asObject();
            JsonArray series = group.getArray("series");
            assertThat(series.size()).isEqualTo(25);
            assertThat(sum(series)).isEqualTo(group.getLong("count"));

            // An hour at a minute a bucket: 61 buckets, merged three at a time.
            String hour = "from=" + (NOW - 3_000_000) + "&to=" + (NOW + 600_000);
            JsonArray merged = json(client.get("/api/errors?" + hour)).getArray("errors")
                    .get(0).asObject().getArray("series");
            assertThat(merged.size()).isLessThanOrEqualTo(30).isGreaterThan(1);
            assertThat(sum(merged)).isEqualTo(1);
        });
    }

    private static long sum(JsonArray values) {
        long total = 0;
        for (int i = 0; i < values.size(); i++) {
            total += values.get(i).asLong();
        }
        return total;
    }

    @Test
    void statusCarriesTheCodeFrameRulesAndTheJarPath() {
        serve((client, assembly) -> {
            JsonObject status = json(client.get("/api/status"));
            JsonObject frames = status.getObject("codeFrames");
            assertThat(frames.getArray("appPackages").size()).isZero();
            assertThat(frames.getArray("frameworkPrefixes").get(0).asString()).isEqualTo("java.");
            assertThat(frames.getArray("generatedMarkers").get(0).asString()).isEqualTo("$HibernateProxy");
            assertThat(status.has("jar")).isTrue();
        });
    }
}
