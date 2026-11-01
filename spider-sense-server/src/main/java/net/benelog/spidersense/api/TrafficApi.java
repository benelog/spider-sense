package net.benelog.spidersense.api;

import java.util.ArrayList;
import java.util.List;

import net.benelog.spidersense.query.Queries;
import net.benelog.spidersense.query.Stats;
import net.benelog.spidersense.query.Window;
import net.benelog.spidersense.store.ExceptionChain;
import net.benelog.spidersilk.App;
import net.benelog.spidersilk.HttpException;
import net.benelog.spidersilk.HttpStatus;
import net.benelog.spidersilk.WebRequest;
import net.benelog.spidersilk.WebResponse;
import net.benelog.silkjson.Json;
import net.benelog.silkjson.JsonObject;
import org.jspecify.annotations.Nullable;

/**
 * The read endpoints about traffic: the overview, services, endpoints, traces,
 * the scatter, the service map, queries, errors and logs.
 *
 * <p>Each handler is the same three steps — read the window and the filters,
 * ask {@link Queries} for records, render with {@link Codecs} — so what an
 * endpoint answers is visible without following anything.
 *
 * <p>The seven endpoints that also answer Markdown (api.adoc#text-rendering) go through
 * {@link Reports} instead of rendering here, because the CLI answers those same
 * seven with no server running and there must be one implementation of each.
 */
public final class TrafficApi {

    private static final int DETAIL_TRACES = 20;
    private static final int TOP_N = 10;

    /** Every group of a service, which an endpoint's page filters down to its own. */
    private static final int EVERY_GROUP = Integer.MAX_VALUE;

    private final Queries queries;
    private final Reports reports;
    private final Params params;

    public TrafficApi(Queries queries, Reports reports, Params params) {
        this.queries = queries;
        this.reports = reports;
        this.params = params;
    }

    public void register(App app) {
        app.get("/api/overview", "Totals, services and tingles over the window", this::overview);
        app.get("/api/services", "Every service seen", this::services);
        app.get("/api/services/{name}", "One service in detail", this::service);
        app.get("/api/endpoints", "Endpoint statistics across services", this::endpoints);
        app.get("/api/endpoints/{endpointId}", "One endpoint in detail", this::endpoint);
        app.get("/api/traces", "Trace list", this::traces);
        app.get("/api/traces/{traceId}", "One trace with its spans and logs,"
                + " or two aligned with diff=", this::trace);
        app.get("/api/scatter", "One point per entry span", this::scatter);
        app.get("/api/map", "Services, their callers and what they call", this::map);
        app.get("/api/queries", "Database statements grouped", this::queries);
        app.get("/api/queries/{queryId}", "One query group in detail", this::query);
        app.get("/api/errors", "Errors grouped", this::errors);
        app.get("/api/errors/{errorId}", "One error group in detail", this::error);
        app.get("/api/logs", "Log lines", this::logs);
    }

    public WebResponse overview(WebRequest req) {
        Window window = params.window(req);
        // The service narrows the totals, the series and the tingles; the services stay
        // whole, so the cards still offer every other one (api.adoc#overview).
        String service = Params.service(req);
        return WebResponse.json(Json.object()
                .put("window", Codecs.window(window))
                .put("totals", Codecs.totals(queries.totals(window, service)))
                .put("services", Codecs.serviceSummaries(queries.services(window)))
                .put("tingles", Codecs.tingles(queries.tingles(window, service, Limits.OVERVIEW_TINGLES)))
                .put("series", Codecs.overviewSeries(queries.buckets(window, service, null))));
    }

    public WebResponse services(WebRequest req) {
        return Params.answer(req, reports.services(params.window(req)));
    }

    public WebResponse service(WebRequest req) {
        String name = Params.pathParam(req, "name");
        Window window = params.window(req);
        Stats.ServiceSummary summary = Params.found(queries.service(name, window),
                "No such service: " + name);
        JsonObject resource = Json.object();
        queries.resource(name).forEach(resource::put);
        return WebResponse.json(Json.object()
                .put("service", Codecs.serviceSummary(summary))
                .put("resource", resource)
                .put("window", Codecs.window(window))
                .put("series", Codecs.serviceSeries(queries.buckets(window, name, null)))
                .put("endpoints", Codecs.endpoints(queries.endpoints(window, name, null)))
                .put("queries", Codecs.queries(queries.queries(window, name, "total", TOP_N, null)))
                .put("errors", Codecs.errorGroups(queries.errors(window, name, TOP_N, null)))
                .put("dependencies", Codecs.dependencies(queries.dependencies(name, window))));
    }

    public WebResponse endpoints(WebRequest req) {
        return Params.answer(req, reports.endpoints(params.window(req), Params.service(req)));
    }

    public WebResponse endpoint(WebRequest req) {
        String endpointId = Params.pathParam(req, "endpointId");
        Window window = params.window(req);
        List<Stats.EndpointStats> found = queries.endpoints(window, null, endpointId);
        if (found.isEmpty()) {
            throw new HttpException(HttpStatus.NOT_FOUND, "No such endpoint in this window: " + endpointId);
        }
        Stats.EndpointStats endpoint = found.get(0);
        List<Queries.MatchedTrace> slowest =
                queries.slowestContaining(window, Queries.SpanMatch.endpoint(endpointId), DETAIL_TRACES);
        List<String> sample = new ArrayList<>(slowest.size());
        for (Queries.MatchedTrace matched : slowest) {
            sample.add(matched.trace().traceId());
        }
        // The same breakdown a slow-endpoint finding carries, over the same traces
        // (findings.adoc#time), so the page and the finding agree.
        JsonObject breakdown = Json.object();
        queries.timeSplit(window, endpoint.service(), Queries.SpanMatch.endpoint(endpointId), sample)
                .breakdown().forEach(breakdown::put);
        return WebResponse.json(Json.object()
                .put("endpoint", Codecs.endpoint(endpoint))
                .put("series", Codecs.serviceSeries(queries.buckets(window, null, endpointId)))
                .put("queries", Codecs.queries(calledFrom(window, endpoint)))
                .put("errors", Codecs.errorGroups(failedIn(window, endpoint)))
                .put("traces", Codecs.matchedTraces(slowest))
                .put("recent", Codecs.traceSummaries(queries.withRootSummaries(queries.tracesContaining(window,
                        Queries.SpanMatch.endpoint(endpointId), DETAIL_TRACES, Queries.TraceOrder.NEWEST))))
                .put("breakdown", breakdown));
    }

    /**
     * The queries whose callers include this endpoint.
     *
     * <p>An endpoint is its service and its name (api.adoc#endpoint-identity), so only
     * the groups of its service are read, every one of them rather than the top of a
     * list, and a caller counts only when its service is the endpoint's too: two
     * services that expose the same route never share their queries.
     */
    private List<Stats.QueryStats> calledFrom(Window window, Stats.EndpointStats endpoint) {
        List<Stats.QueryStats> matching = new ArrayList<>();
        for (Stats.QueryStats query : queries.queries(window, endpoint.service(), "total", EVERY_GROUP,
                null)) {
            for (Stats.Caller caller : query.callers()) {
                if (caller.endpoint().equals(endpoint.name())
                        && caller.service().equals(endpoint.service())) {
                    matching.add(query);
                    break;
                }
            }
        }
        return matching;
    }

    /** The error groups that occurred in this endpoint, read as {@link #calledFrom} reads the queries. */
    private List<Stats.ErrorGroup> failedIn(Window window, Stats.EndpointStats endpoint) {
        List<Stats.ErrorGroup> matching = new ArrayList<>();
        for (Stats.ErrorGroup group : queries.errors(window, endpoint.service(), EVERY_GROUP, null)) {
            if (!group.service().equals(endpoint.service())) {
                continue;
            }
            for (Stats.EndpointCount count : group.endpoints()) {
                if (count.name().equals(endpoint.name())) {
                    matching.add(group);
                    break;
                }
            }
        }
        return matching;
    }

    public WebResponse traces(WebRequest req) {
        Queries.TraceFilter filter = new Queries.TraceFilter(
                params.window(req),
                Params.service(req),
                req.queryParamOrNull("endpointId"),
                Params.optionalLong(req, "minMs"),
                Params.optionalLong(req, "maxMs"),
                req.queryParamOrNull("status"),
                req.queryParamOrNull("q"),
                Params.optionalLong(req, "before"),
                req.queryParamOrNull("beforeId"),
                Params.limit(req, Limits.TRACES, Limits.TRACES_MAX),
                "entry".equals(req.queryParamOrNull("by")));
        return Params.answer(req, reports.traces(filter, Params.full(req)));
    }

    public WebResponse trace(WebRequest req) {
        String traceId = Params.pathParam(req, "traceId");
        String diff = req.queryParamOrNull("diff");
        if (diff != null) {
            try {
                return Params.answer(req, reports.traceDiff(traceId, diff, Params.full(req)));
            } catch (Reports.NoSuchTrace e) {
                throw new HttpException(HttpStatus.NOT_FOUND, "No such trace: " + e.traceId());
            }
        }
        return Params.answer(req, Params.found(reports.trace(traceId, Params.full(req)),
                "No such trace: " + traceId));
    }

    public WebResponse scatter(WebRequest req) {
        Window window = params.window(req);
        int limit = Params.limit(req, Limits.SCATTER, Limits.SCATTER_MAX);
        // One point past the limit tells a list that was cut from one that was exactly full.
        List<Stats.ScatterPoint> points = queries.scatter(window, Params.service(req),
                req.queryParamOrNull("endpointId"), limit + 1);
        boolean truncated = points.size() > limit;
        if (truncated) {
            points = points.subList(0, limit);
        }
        return WebResponse.json(Json.object()
                .put("window", Codecs.window(window))
                .put("truncated", truncated)
                .put("points", Codecs.scatter(points)));
    }

    public WebResponse map(WebRequest req) {
        Window window = params.window(req);
        return WebResponse.json(Codecs.map(window, queries.map(window, reports.now())));
    }

    public WebResponse queries(WebRequest req) {
        return Params.answer(req, reports.queries(params.window(req), Params.service(req),
                req.queryParamOrNull("sort"), Params.limit(req, Limits.QUERIES, Limits.QUERIES_MAX),
                Params.full(req)));
    }

    public WebResponse query(WebRequest req) {
        String queryId = Params.pathParam(req, "queryId");
        Window window = params.window(req);
        if (Params.wantsText(req)) {
            return textOr404(reports.queryText(window, Params.service(req), queryId, Params.full(req)),
                    "No such query in this window: " + queryId);
        }
        Stats.QueryStats query = Params.found(reports.queryStats(window, queryId),
                "No such query in this window: " + queryId);
        Stats.Buckets buckets = queries.queryBuckets(window, queryId);
        return WebResponse.json(Json.object()
                .put("query", Codecs.query(query))
                // Where the statement is issued, as a slow-query finding on it would say (pages.adoc#query).
                .put("code", Codecs.strings(reports.queryCode(window, queryId)))
                .put("series", Json.object()
                        .put("t", Codecs.longs(buckets.t()))
                        .put("calls", Codecs.longs(buckets.requests()))
                        .put("p95Ms", Codecs.doubles(buckets.p95Ms(), buckets.requests())))
                .put("traces", Codecs.matchedTraces(queries.slowestContaining(window,
                        Queries.SpanMatch.query(queryId), DETAIL_TRACES))));
    }

    public WebResponse errors(WebRequest req) {
        return Params.answer(req, reports.errors(params.window(req), Params.service(req),
                Params.limit(req, Limits.ERRORS, Limits.ERRORS_MAX), Params.full(req)));
    }

    public WebResponse error(WebRequest req) {
        String errorId = Params.pathParam(req, "errorId");
        Window window = params.window(req);
        if (Params.wantsText(req)) {
            return textOr404(reports.errorText(window, Params.service(req), errorId, Params.full(req)),
                    "No such error in this window: " + errorId);
        }
        Stats.ErrorGroup group = Params.found(reports.errorGroup(window, errorId),
                "No such error in this window: " + errorId);
        Stats.Buckets buckets = queries.errorBuckets(window, errorId);
        // The sample's application frames, the ones a finding's code would carry, so
        // the page can show their source without a framework list of its own (pages.adoc#code-frames).
        Stats.ErrorSample sample = group.sample();
        List<String> code = sample == null ? List.of()
                : reports.codeFrames().ofStacktrace(sample.stacktrace());
        ExceptionChain chain = ExceptionChain.parse(sample == null ? null : sample.stacktrace());
        return WebResponse.json(Json.object()
                .put("error", Codecs.errorGroup(group))
                .put("code", Codecs.strings(code))
                .put("chain", Codecs.chain(chain))
                .put("series", Json.object()
                        .put("t", Codecs.longs(buckets.t()))
                        .put("count", Codecs.longs(buckets.requests())))
                .put("traces", Codecs.traceSummaries(queries.withRootSummaries(queries.tracesContaining(window,
                        Queries.SpanMatch.error(errorId), DETAIL_TRACES, Queries.TraceOrder.NEWEST)))));
    }

    /**
     * The text rendering of one group (cli.adoc#one-finding), or the {@code 404}
     * the JSON form answers when the group is not in the window.
     */
    private static WebResponse textOr404(@Nullable String text, String missing) {
        return WebResponse.text(Params.found(text, missing)).contentType(Text.CONTENT_TYPE);
    }

    public WebResponse logs(WebRequest req) {
        Queries.LogFilter filter = new Queries.LogFilter(
                params.window(req),
                Params.service(req),
                req.queryParamOrNull("severity"),
                req.queryParamOrNull("q"),
                req.queryParamOrNull("traceId"),
                Params.optionalLong(req, "before"),
                Params.optionalLong(req, "beforeId"),
                Params.limit(req, Limits.LOGS, Limits.LOGS_MAX));
        return Params.answer(req, reports.logs(filter));
    }
}
