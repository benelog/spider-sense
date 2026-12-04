package net.benelog.spidersense.store;

import java.sql.Connection;
import java.sql.PreparedStatement;
import java.sql.ResultSet;
import java.sql.SQLException;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.atomic.AtomicLong;

import net.benelog.silkjson.Json;
import net.benelog.silkjson.JsonValue;
import net.benelog.silkjson.JsonObject;
import net.benelog.silkjson.JsonArray;
import org.h2.api.ErrorCode;
import org.h2.jdbc.JdbcException;
import org.jspecify.annotations.Nullable;

/**
 * An exported session document, written back into the store
 * (cli.adoc#export-import).
 *
 * <p>It is the other way rows reach the tables the {@link Writer} writes: the
 * rows come from a file rather than from an OTLP export, but they take the
 * writer's own span insert and its {@code trace} merge ({@link TraceSummaries}),
 * so an imported trace is stored exactly as a received one (storage.adoc).
 *
 * <p>It is not write-behind: an import is one transaction on the calling thread,
 * and it must be able to say what it wrote. Nothing is recomputed — {@code entry}, {@code slow},
 * {@code query_id} and the rest are columns the file carries, and recomputing
 * them against this machine's thresholds would make a re-import disagree with
 * the session it came from.
 *
 * <p>Importing the same file twice must not double the data, so every section
 * has an identity: a trace whose id already has a span is skipped whole, a log
 * line or a tingle without a span is skipped when an identical row is already
 * stored, a tingle of a span when one of that span and kind is stored, a
 * metric point merges on {@code (series, at)}, a series is looked up by
 * {@code (service, name, attributes)}, a service row is merged, and a mark is
 * skipped when one with the same name and instant exists, and a catalog row is
 * merged on {@code (service, schema_name, table_name)} as the writer merges it.
 * The one thing an
 * import never writes is a {@code start} mark: the application it would claim to
 * have started is not running here.
 */
public final class Importer {

    /** What {@code POST /api/import} answers with. */
    public record Result(long spans, long logs, long metricPoints, long tingles, long marks,
            long dbTables, long skippedTraces, long from, long to) {
    }

    /** A document of another schema version: there is nothing safe to do with it. */
    public static final class WrongSchema extends RuntimeException {
        public WrongSchema(String message) {
            super(message);
        }
    }

    /**
     * A document whose values the store refuses: one too long for its column, a
     * required one missing. It is the file's fault, not the server's, so it is a
     * {@code 400} naming what H2 refused, and nothing of the document is written.
     */
    public static final class BadDocument extends IllegalArgumentException {
        BadDocument(String message, Throwable cause) {
            super(message, cause);
        }

        BadDocument(String message) {
            super(message);
        }
    }

    private final Sql sql;
    private final TraceSummaries traces;
    private final EventBus events;

    /**
     * An importer whose {@code service} events nobody hears: a store with no live stream,
     * such as the file the CLI imports into.
     *
     * @param tingles the rules whose slow-request threshold decides whether an
     *                imported trace is slow, as the writer's decide a received one's
     */
    public Importer(Sql sql, Tingles tingles) {
        this(sql, tingles, new EventBus());
    }

    /**
     * @param tingles the rules whose slow-request threshold decides whether an
     *                imported trace is slow, as the writer's decide a received one's
     * @param events  where a {@code service} event goes for each service row the import
     *                inserts, once it has committed, as the writer's go for its rows
     */
    public Importer(Sql sql, Tingles tingles, EventBus events) {
        this.sql = sql;
        this.traces = new TraceSummaries(tingles.slowRequestMs());
        this.events = events;
    }

    /**
     * Refuses a document this version cannot read.
     *
     * @throws WrongSchema naming both versions, which is what the {@code 400} says
     */
    public static void checkSchema(JsonObject document) {
        JsonObject header = document == null ? null : document.getObjectOrNull("spiderSense");
        long schema = header == null ? -1 : header.getLong("schema", -1);
        if (schema != Schema.VERSION) {
            throw new WrongSchema("the document is schema version "
                    + (schema < 0 ? "unknown" : String.valueOf(schema))
                    + " and this Spider Sense reads schema version " + Schema.VERSION);
        }
    }

    /**
     * Writes the whole document in one transaction: either the session arrives or
     * nothing of it does, because half an imported trace is worse than none.
     */
    public Result importDocument(JsonObject document) {
        checkSchema(document);
        JsonObject wellFormed = wellFormed(document);
        Written written;
        try (Connection connection = sql.connection()) {
            written = Sql.inTransaction(connection, c -> write(c, wellFormed));
        } catch (SQLException e) {
            SQLException refused = refusedValue(e);
            if (refused != null) {
                throw new BadDocument("a value of the document does not fit the store: "
                        + (refused instanceof JdbcException h2 ? h2.getOriginalMessage() : refused.getMessage()), e);
            }
            throw new Sql.SqlException("could not import the document", e);
        }
        // After the commit, so a reader that answers the event by asking /api/services finds the row.
        events.publishAll("service", written.services());
        return written.result();
    }

    /** What a committed import answers, and the sightings of the service rows it inserted. */
    private record Written(Result result, List<Batch.Sighting> services) {
    }

    /**
     * The document with every string made well-formed ({@link Utf16}), a member's name as
     * much as a value: a JSON string may escape half of a surrogate pair on its own, which
     * no UTF-8 answer can carry, so the JSON and the text renderings of the stored value
     * would read it apart (api.adoc#status-and-ingest). A hand-edited file holds one, or one
     * a store wrote before every received string was made well-formed. A document that
     * holds none, which is the rule, is answered as it is; the parser nests no deeper than
     * a few hundred levels, so the walk cannot overflow the stack.
     */
    static JsonObject wellFormed(JsonObject document) {
        return holdsLoneSurrogate(document) ? wellFormedCopy(document) : document;
    }

    private static boolean holdsLoneSurrogate(JsonValue value) {
        if (value instanceof JsonObject object) {
            for (Map.Entry<String, JsonValue> member : object) {
                if (!Utf16.isWellFormed(member.getKey()) || holdsLoneSurrogate(member.getValue())) {
                    return true;
                }
            }
            return false;
        }
        if (value instanceof JsonArray array) {
            for (JsonValue element : array) {
                if (holdsLoneSurrogate(element)) {
                    return true;
                }
            }
            return false;
        }
        return value.isString() && !Utf16.isWellFormed(value.asString());
    }

    private static JsonObject wellFormedCopy(JsonObject object) {
        JsonObject copy = Json.object();
        for (Map.Entry<String, JsonValue> member : object) {
            JsonValue value = member.getValue();
            String key = Utf16.wellFormed(member.getKey());
            if (value.isString()) {
                copy.put(key, Utf16.wellFormed(value.asString()));
            } else {
                copy.put(key, wellFormedCopy(value));
            }
        }
        return copy;
    }

    private static JsonValue wellFormedCopy(JsonValue value) {
        if (value instanceof JsonObject object) {
            return wellFormedCopy(object);
        }
        if (value instanceof JsonArray array) {
            JsonArray copy = Json.array();
            for (JsonValue element : array) {
                if (element.isString()) {
                    copy.add(Utf16.wellFormed(element.asString()));
                } else {
                    copy.add(wellFormedCopy(element));
                }
            }
            return copy;
        }
        return value;
    }

    /**
     * The failure of a value rather than of the database: SQLSTATE class 22, a data
     * exception such as a value too long for its column, or 23, a constraint such
     * as a required column left null. A batch reports it as its next exception.
     */
    private static @Nullable SQLException refusedValue(SQLException failure) {
        for (SQLException e = failure; e != null; e = e.getNextException()) {
            String state = e.getSQLState();
            if (state != null && (state.startsWith("22") || state.startsWith("23"))) {
                return e;
            }
        }
        return null;
    }

    /**
     * The sections in the order that holds the rows a running writer also writes
     * for the shortest time.
     *
     * <p>A write locks its row until the commit, and the live writer of a service
     * this document also carries updates that service's row, its metric rows and its
     * series rows on every flush. Written first, they would stay locked through the
     * spans and the trace recompute, seconds to minutes, and every flush of that
     * service would wait out H2's lock timeout and be lost. So the rows only this
     * import touches come first, and the shared ones last, just before the commit.
     */
    private Written write(Connection connection, JsonObject document) throws SQLException {
        JsonArray spans = array(document, "spans");
        Set<String> present = alreadyStored(connection, traceIds(spans));

        Imported imported = insertSpans(connection, spans, present);
        traces.merge(connection, imported.traces());
        long logs = insertLogs(connection, array(document, "logs"), present);
        long tingles = insertTingles(connection, array(document, "tingles"), present);
        long marks = insertMarks(connection, array(document, "marks"));
        long tables = mergeCatalog(connection, array(document, "dbTables"));

        insertMissingMetricMetadata(connection, array(document, "metrics"));
        Map<Long, Long> series = mapSeries(connection, array(document, "metricSeries"));
        long points = mergePoints(connection, array(document, "metricPoints"), series);
        List<Batch.Sighting> services = mergeServices(connection, array(document, "services"));

        long from = imported.count() > 0 ? imported.from() : windowFrom(document);
        long to = imported.count() > 0 ? imported.to() : windowTo(document);
        return new Written(new Result(imported.count(), logs, points, tingles, marks, tables, present.size(),
                from, to), services);
    }

    // --- spans ----------------------------------------------------------------

    /** What the span pass found: how many rows, which traces, and the instants they span. */
    private record Imported(long count, Set<String> traces, long from, long to) {
    }

    private static Set<String> traceIds(JsonArray spans) {
        Set<String> ids = new LinkedHashSet<>();
        for (JsonValue value : spans) {
            String id = RowJson.string(value.asObject(), "traceId");
            if (id != null) {
                ids.add(id);
            }
        }
        return ids;
    }

    /** The file's trace ids that already have a span row here; their rows are skipped. */
    private static Set<String> alreadyStored(Connection connection, Set<String> ids)
            throws SQLException {
        Set<String> present = new LinkedHashSet<>();
        for (List<String> chunk : Sql.chunks(List.copyOf(ids))) {
            String select = "SELECT DISTINCT trace_id FROM span WHERE trace_id IN ("
                    + Sql.placeholders(chunk.size()) + ")";
            try (PreparedStatement statement = connection.prepareStatement(select)) {
                Sql.bind(statement, chunk);
                try (ResultSet rs = statement.executeQuery()) {
                    while (rs.next()) {
                        present.add(rs.getString(1));
                    }
                }
            }
        }
        return present;
    }

    private Imported insertSpans(Connection connection, JsonArray spans, Set<String> skip)
            throws SQLException {
        Set<String> touched = new LinkedHashSet<>();
        long count = 0;
        long from = Long.MAX_VALUE;
        long to = Long.MIN_VALUE;
        try (PreparedStatement statement = connection.prepareStatement(SpanRow.MERGE)) {
            for (JsonValue value : spans) {
                SpanRow span = SpanRow.fromJson(value.asObject());
                String traceId = span.traceId();
                if (traceId == null || skip.contains(traceId)) {
                    continue;
                }
                span.bind(statement);
                statement.addBatch();
                touched.add(traceId);
                from = Math.min(from, span.startMs());
                to = Math.max(to, span.startMs());
                count++;
            }
            if (count > 0) {
                statement.executeBatch();
            }
        }
        return new Imported(count, touched, count > 0 ? from : 0, count > 0 ? to : 0);
    }

    // --- logs and tingles ------------------------------------------------------

    /**
     * The file's log lines, less those of a skipped trace and those already stored.
     *
     * <p>A line outside any span (a worker's job log, a startup line) has no trace
     * to be skipped with, so it is recognised by its own columns. The check counts:
     * two identical lines in the file are two lines, and a second import of it
     * finds both and writes neither.
     */
    private static long insertLogs(Connection connection, JsonArray logs, Set<String> skip)
            throws SQLException {
        long count = 0;
        try (PreparedStatement statement = connection.prepareStatement(LogRow.INSERT);
                PreparedStatement same = connection.prepareStatement(LogRow.SAME_LINE)) {
            StoredDuplicates stored = new StoredDuplicates(same);
            for (JsonValue value : logs) {
                LogRow log = LogRow.fromJson(value.asObject());
                String traceId = log.traceId();
                if ((traceId != null && skip.contains(traceId)) || stored.takeOne(log.sameLine())) {
                    continue;
                }
                log.bind(statement);
                statement.addBatch();
                count++;
            }
            if (count > 0) {
                statement.executeBatch();
            }
        }
        return count;
    }

    /**
     * The file's tingles, less those of a skipped trace and those already stored.
     *
     * <p>A tingle of a span is already stored when a tingle of that span and kind is,
     * the unique key {@link TingleRow#INSERT} checks as the writer's flush does, so the
     * file's own copies of it go in once. A tingle without a span has no key, and is
     * recognised by its own columns, as a log line is.
     */
    private static long insertTingles(Connection connection, JsonArray tingles, Set<String> skip)
            throws SQLException {
        int pending = 0;
        try (PreparedStatement statement = connection.prepareStatement(TingleRow.INSERT);
                PreparedStatement same = connection.prepareStatement(TingleRow.SAME_TINGLE)) {
            StoredDuplicates stored = new StoredDuplicates(same);
            for (JsonValue value : tingles) {
                TingleRow tingle = TingleRow.fromJson(value.asObject());
                String traceId = tingle.traceId();
                if ((traceId != null && skip.contains(traceId))
                        || (!tingle.hasSpan() && stored.takeOne(tingle.sameTingle()))) {
                    continue;
                }
                tingle.bind(statement);
                statement.addBatch();
                pending++;
            }
            if (pending == 0) {
                return 0;
            }
            long count = 0;
            for (int inserted : statement.executeBatch()) {
                count += inserted;
            }
            return count;
        }
    }

    /**
     * How many rows identical to a given one the store held before the import,
     * spent one per identical row of the file.
     *
     * <p>The count is read once per distinct row, before any of the file's rows is
     * written, so the file's own duplicates are matched against the store and not
     * against each other.
     */
    private static final class StoredDuplicates {

        private final PreparedStatement count;
        private final Map<List<@Nullable Object>, AtomicLong> remainingByRow = new HashMap<>();

        StoredDuplicates(PreparedStatement count) {
            this.count = count;
        }

        /**
         * Takes one of the stored rows equal to {@code row}, if one is left: true
         * means the file's row is already stored and is skipped. Each call uses one
         * up, so a second identical row of the file finds one fewer.
         */
        boolean takeOne(List<@Nullable Object> row) throws SQLException {
            AtomicLong remaining = remainingByRow.get(row);
            if (remaining == null) {
                remaining = new AtomicLong(countStored(row));
                remainingByRow.put(row, remaining);
            }
            if (remaining.get() > 0) {
                remaining.decrementAndGet();
                return true;
            }
            return false;
        }

        private long countStored(List<@Nullable Object> row) throws SQLException {
            Sql.bind(count, row);
            try (ResultSet rs = count.executeQuery()) {
                return rs.next() ? rs.getLong(1) : 0;
            }
        }
    }

    // --- marks ------------------------------------------------------------------

    /**
     * A mark is its name and its instant: the same pair twice is the same moment,
     * however often the file is imported.
     *
     * <p>A name {@code POST /api/marks} refuses, one a selector reads as something
     * else, refuses the document: stored, the mark would be listed and never usable.
     * So does an instant it refuses, before the epoch or past the year 9999.
     */
    private static long insertMarks(Connection connection, JsonArray marks) throws SQLException {
        long count = 0;
        for (JsonValue value : marks) {
            MarkRow mark = MarkRow.fromJson(value.asObject());
            String name = mark.name();
            if (name == null || Marks.START.equals(name)) {
                // A start mark claims a run of an application that is not running here,
                // and would become the newest start of its service.
                continue;
            }
            try {
                Marks.checkName(name);
                Marks.checkAt(mark.atMs());
            } catch (IllegalArgumentException refused) {
                throw new BadDocument("a mark of the document is refused: " + refused.getMessage());
            }
            try (PreparedStatement select = connection.prepareStatement(
                    "SELECT COUNT(*) FROM mark WHERE name = ? AND at_ms = ?")) {
                select.setString(1, name);
                select.setLong(2, mark.atMs());
                try (ResultSet rs = select.executeQuery()) {
                    if (rs.next() && rs.getLong(1) > 0) {
                        continue;
                    }
                }
            }
            try (PreparedStatement insert = connection.prepareStatement(MarkRow.INSERT)) {
                mark.bind(insert);
                insert.executeUpdate();
            }
            count++;
        }
        return count;
    }

    // --- the index catalog ----------------------------------------------------------

    /**
     * The writer's own merge on {@code (service, schema_name, table_name)}: a
     * table the file describes replaces the row this store has for it, as a table
     * looked up again after a restart does (storage.adoc), so a second import of the
     * same file leaves the one row it wrote.
     */
    private static long mergeCatalog(Connection connection, JsonArray tables)
            throws SQLException {
        long count = 0;
        try (PreparedStatement statement = connection.prepareStatement(CatalogRow.MERGE)) {
            for (JsonValue value : tables) {
                CatalogRow table = CatalogRow.fromJson(value.asObject());
                if (table == null) {
                    continue;
                }
                table.bind(statement);
                statement.addBatch();
                count++;
            }
            if (count > 0) {
                statement.executeBatch();
            }
        }
        return count;
    }

    // --- services ----------------------------------------------------------------

    /**
     * {@code first_seen} is the older of the two and {@code last_seen} the newer,
     * so importing an older session into a live database widens the row rather
     * than rewriting it. No {@code start} mark: an import is not a restart.
     */
    private static List<Batch.Sighting> mergeServices(Connection connection, JsonArray services)
            throws SQLException {
        List<Batch.Sighting> inserted = new ArrayList<>();
        for (JsonValue value : services) {
            ServiceRow service = ServiceRow.fromJson(value.asObject());
            if (service == null) {
                continue;
            }
            // A stored row keeps its pid, language and resource: they describe the
            // process running here, not the one that ran the imported session.
            SeenRange stored = storedSeenRange(connection, service.name());
            if (stored == null) {
                if (insertService(connection, service)) {
                    // The receipt the event names is the row's first_seen, as the writer's sighting is.
                    inserted.add(new Batch.Sighting(service.name(), AttrJson.decode(service.resource()),
                            service.firstSeen()));
                    continue;
                }
                // Another process's row now: it announced it, and this import widens it.
                stored = storedSeenRange(connection, service.name());
            }
            if (stored != null) {
                widen(connection, service, stored);
            }
        }
        return inserted;
    }

    /**
     * Inserts {@code service}, unless another process sharing the file got there first,
     * as {@code Writer.insertService} does. Both found no row for the service, and this
     * insert waited for the other's commit and then met the primary key. H2 undoes that
     * statement alone, so the import goes on with what it has written.
     *
     * @return whether the row is this import's, false when the other process's stands
     */
    private static boolean insertService(Connection connection, ServiceRow service) throws SQLException {
        try (PreparedStatement insert = connection.prepareStatement(ServiceRow.INSERT)) {
            service.bindInsert(insert);
            insert.executeUpdate();
            return true;
        } catch (SQLException e) {
            if (e.getErrorCode() == ErrorCode.DUPLICATE_KEY_1) {
                return false;
            }
            throw e;
        }
    }

    /**
     * Widens the stored row to the imported session, and updates it only when that widens it:
     * an update locks the row the running writer updates on every flush of that service,
     * until this commits.
     */
    private static void widen(Connection connection, ServiceRow service, SeenRange stored) throws SQLException {
        if (service.firstSeen() >= stored.first() && service.lastSeen() <= stored.last()) {
            return;
        }
        try (PreparedStatement update = connection.prepareStatement(
                "UPDATE service SET first_seen = LEAST(first_seen, ?),"
                        + " last_seen = GREATEST(last_seen, ?) WHERE name = ?")) {
            update.setLong(1, service.firstSeen());
            update.setLong(2, service.lastSeen());
            update.setString(3, service.name());
            update.executeUpdate();
        }
    }

    /** A service row's {@code first_seen} and {@code last_seen}. */
    private record SeenRange(long first, long last) {
    }

    /** The stored {@code first_seen} and {@code last_seen} of a service, or null when it has no row. */
    private static @Nullable SeenRange storedSeenRange(Connection connection, String name) throws SQLException {
        try (PreparedStatement select = connection.prepareStatement(
                "SELECT first_seen, last_seen FROM service WHERE name = ?")) {
            select.setString(1, name);
            try (ResultSet rs = select.executeQuery()) {
                return rs.next() ? new SeenRange(rs.getLong(1), rs.getLong(2)) : null;
            }
        }
    }

    // --- metrics -------------------------------------------------------------------

    /** Metadata is a description of an instrument, so the stored one wins if there is one. */
    private static void insertMissingMetricMetadata(Connection connection, JsonArray metrics)
            throws SQLException {
        for (JsonValue value : metrics) {
            MetricRow metric = MetricRow.fromJson(value.asObject());
            if (metric == null) {
                continue;
            }
            try (PreparedStatement select = connection.prepareStatement(
                    "SELECT COUNT(*) FROM metric WHERE service = ? AND name = ?")) {
                select.setString(1, metric.service());
                select.setString(2, metric.name());
                try (ResultSet rs = select.executeQuery()) {
                    if (rs.next() && rs.getLong(1) > 0) {
                        continue;
                    }
                }
            }
            try (PreparedStatement insert = connection.prepareStatement(MetricRow.INSERT)) {
                metric.bind(insert);
                insert.executeUpdate();
            }
        }
    }

    /**
     * The file's series ids are its own; here they are whatever
     * {@code (service, name, attributes)} already is, or a new row.
     */
    private static Map<Long, Long> mapSeries(Connection connection, JsonArray series)
            throws SQLException {
        Map<Long, Long> ids = new HashMap<>();
        for (JsonValue value : series) {
            SeriesRow row = SeriesRow.fromJson(value.asObject());
            if (row == null) {
                continue;
            }
            ids.put(row.id(), MetricSeriesRows.lookupOrCreate(connection, row.service(), row.name(),
                    row.sortedAttributes()));
        }
        return ids;
    }

    private static long mergePoints(Connection connection, JsonArray points,
            Map<Long, Long> series) throws SQLException {
        long count = 0;
        try (PreparedStatement statement = connection.prepareStatement(PointRow.MERGE)) {
            for (JsonValue value : points) {
                PointRow point = PointRow.fromJson(value.asObject());
                Long seriesId = series.get(point.seriesId());
                if (seriesId == null) {
                    continue;
                }
                point.inSeries(seriesId).bind(statement);
                statement.addBatch();
                count++;
            }
            if (count > 0) {
                statement.executeBatch();
            }
        }
        return count;
    }

    // --- reading the document -------------------------------------------------------

    private static JsonArray array(JsonObject document, String key) {
        JsonArray array = document.getArrayOrNull(key);
        return array == null ? Json.array() : array;
    }

    private static long windowFrom(JsonObject document) {
        JsonObject window = window(document);
        return window == null ? 0 : window.getLong("from", 0);
    }

    private static long windowTo(JsonObject document) {
        JsonObject window = window(document);
        return window == null ? 0 : window.getLong("to", 0);
    }

    private static @Nullable JsonObject window(JsonObject document) {
        JsonObject header = document.getObjectOrNull("spiderSense");
        return header == null ? null : header.getObjectOrNull("window");
    }
}
