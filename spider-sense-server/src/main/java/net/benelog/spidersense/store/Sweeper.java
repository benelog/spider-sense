package net.benelog.spidersense.store;

import java.sql.Connection;
import java.sql.PreparedStatement;
import java.sql.ResultSet;
import java.sql.SQLException;
import java.util.ArrayList;
import java.util.List;
import java.util.concurrent.Executors;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.TimeUnit;
import java.util.function.IntSupplier;
import java.util.function.LongSupplier;

import org.jspecify.annotations.Nullable;

/**
 * Retention: rows older than {@code spidersense.retention.hours} go, and one row
 * cap guards the clock (storage.adoc#retention).
 *
 * <p>Time is the retention a person reasons about ("what happened this
 * afternoon"), so it decides first. The span cap only stops a load test from
 * turning a day of data into a file nobody wanted: after the time sweep, while
 * there are more than {@code spidersense.retention.spans} spans, the oldest hour
 * of everything goes, one hour at a time and never past the span that brings the
 * count to the cap, so a cap crossed by a little costs a little.
 *
 * <p>A service nothing has been heard from for twice the retention is forgotten last,
 * so a test or a renamed application does not stay in every list for good.
 *
 * <p>The cap is by rows rather than by file size because an H2 file does not
 * shrink when rows go: a size read after a delete would say the same number and
 * ask for the next hour, until nothing was left.
 *
 * <p>Daemon thread: in agent mode the monitored application's {@code main} must
 * still be able to return.
 */
public final class Sweeper implements AutoCloseable {

    private static final System.Logger LOG = LazyLogger.of(Sweeper.class);
    private static final long FIRST_RUN_SECONDS = 60;
    private static final long INTERVAL_SECONDS = 300;
    private static final long HOUR_MS = 3_600_000L;

    /** storage.adoc#retention: the cap the server keeps the file under when nobody says otherwise. */
    public static final long DEFAULT_RETENTION_SPANS = 1_000_000L;

    /**
     * At most two days of hours in one sweep. A pass that deletes nothing already
     * ends the loop; this is the second bound, so that a clock jump or a row with
     * an absurd timestamp can never make the sweeper spin.
     */
    private static final int MAX_PASSES = 48;

    /**
     * Deletes the series rows with no point left, without racing a writer.
     *
     * <p>A writer, in this process or another sharing the file, may be adding the
     * first points of a series whose earlier ones are gone; they are uncommitted,
     * so a plain {@code DELETE … WHERE id NOT IN (SELECT series_id FROM
     * metric_point)} would remove the series under them. The writer locks the
     * series rows it writes to, and this locks the candidates before it deletes,
     * checking again once the lock is held; H2 does not re-evaluate a delete's
     * condition after waiting for a lock, so the check has to come after it.
     *
     * @return the number of series deleted
     */
    static int deleteOrphanSeries(Sql sql) {
        return sql.transaction(connection -> deleteOrphanSeries(connection), "the orphan series sweep");
    }

    /**
     * The same inside the caller's transaction, which commits it:
     * {@code DELETE /api/data} deletes the points and their series in one.
     */
    static int deleteOrphanSeries(Connection connection) throws SQLException {
        List<Long> candidates = new ArrayList<>();
        try (PreparedStatement select = connection.prepareStatement(
                "SELECT id FROM metric_series WHERE id NOT IN (SELECT series_id FROM metric_point)");
                ResultSet rs = select.executeQuery()) {
            while (rs.next()) {
                candidates.add(rs.getLong(1));
            }
        }
        int deleted = 0;
        for (List<Long> chunk : Sql.chunks(candidates)) {
            String in = Sql.placeholders(chunk.size());
            try (PreparedStatement lock = connection.prepareStatement(
                    "SELECT id FROM metric_series WHERE id IN (" + in + ") FOR UPDATE")) {
                Sql.bind(lock, chunk);
                lock.executeQuery().close();
            }
            try (PreparedStatement delete = connection.prepareStatement(
                    "DELETE FROM metric_series WHERE id IN (" + in + ")"
                            + " AND id NOT IN (SELECT series_id FROM metric_point)")) {
                Sql.bind(delete, chunk);
                deleted += delete.executeUpdate();
            }
        }
        return deleted;
    }

    /**
     * Forgets the services with no span from {@code spansFrom} on and no sighting from
     * {@code seenFrom} on, each {@code start} mark of theirs with them, without racing a writer.
     *
     * <p>Every export moves a service's {@code last_seen}, of spans, logs or metrics alike, so
     * a service still exporting is never among them. A writer may be committing the first
     * sighting in that long, in another process sharing the file; it locks the row it updates,
     * so this locks the candidates and reads them again once the lock is held, as
     * {@link #deleteOrphanSeries(Connection)} does and for the same reason. A flush that comes
     * after the lock waits at that row, and reads the marks only then, so it marks the start of
     * the service it brings back.
     *
     * @return the number of rows deleted
     */
    static int forgetServices(Sql sql, long spansFrom, long seenFrom) {
        return sql.transaction(connection -> forgetServices(connection, spansFrom, seenFrom), "the service sweep");
    }

    /** The same inside the caller's transaction, which commits it, so a test can choose the moment. */
    static int forgetServices(Connection connection, long spansFrom, long seenFrom) throws SQLException {
        String forgotten = "SELECT d.name FROM service d WHERE d.last_seen < ? AND NOT EXISTS"
                + " (SELECT 1 FROM span s WHERE s.service = d.name AND s.start_ms >= ?)";
        int deleted = 0;
        for (List<String> chunk : Sql.chunks(names(connection, forgotten, List.of(seenFrom, spansFrom)))) {
            String in = Sql.placeholders(chunk.size());
            names(connection, "SELECT name FROM service WHERE name IN (" + in + ") FOR UPDATE", chunk);
            List<Object> stillForgotten = new ArrayList<>(List.of(seenFrom, spansFrom));
            stillForgotten.addAll(chunk);
            List<String> services = names(connection, forgotten + " AND d.name IN (" + in + ")", stillForgotten);
            if (!services.isEmpty()) {
                deleted += deleteServices(connection, services);
            }
        }
        return deleted;
    }

    private static int deleteServices(Connection connection, List<String> services) throws SQLException {
        String in = Sql.placeholders(services.size());
        int deleted;
        try (PreparedStatement marks = connection.prepareStatement(
                "DELETE FROM mark WHERE name = '" + Marks.START + "' AND service IN (" + in + ")")) {
            Sql.bind(marks, services);
            deleted = marks.executeUpdate();
        }
        try (PreparedStatement rows = connection.prepareStatement(
                "DELETE FROM service WHERE name IN (" + in + ")")) {
            Sql.bind(rows, services);
            return deleted + rows.executeUpdate();
        }
    }

    private static List<String> names(Connection connection, String select, List<?> params) throws SQLException {
        List<String> names = new ArrayList<>();
        try (PreparedStatement statement = connection.prepareStatement(select)) {
            Sql.bind(statement, params);
            try (ResultSet rs = statement.executeQuery()) {
                while (rs.next()) {
                    names.add(rs.getString(1));
                }
            }
        }
        return names;
    }

    /**
     * What runs one pass of deletes while the writer of this process commits no flush, so a
     * flush that recomputes the row of a trace the pass deletes cannot commit between the
     * pass's span and trace deletes ({@link Writer#withoutFlushing}).
     */
    @FunctionalInterface
    public interface FlushGuard {

        /** A guard that guards nothing: no writer of this process shares the store. */
        FlushGuard NONE = IntSupplier::getAsInt;

        int run(IntSupplier pass);
    }

    private final Sql sql;
    private final int retentionHours;
    private final long retentionSpans;
    private final LongSupplier clock;
    private final FlushGuard guard;
    private final ScheduledExecutorService scheduler;

    /** The cap at its documented default. */
    public Sweeper(Sql sql, int retentionHours) {
        this(sql, retentionHours, DEFAULT_RETENTION_SPANS);
    }

    /** @param retentionSpans the most {@code span} rows kept; {@code 0} or less is no cap */
    public Sweeper(Sql sql, int retentionHours, long retentionSpans) {
        this(sql, retentionHours, retentionSpans, System::currentTimeMillis);
    }

    /**
     * @param retentionSpans the most {@code span} rows kept; {@code 0} or less is no cap
     * @param clock          what the retention cutoff counts back from, in epoch milliseconds
     */
    public Sweeper(Sql sql, int retentionHours, long retentionSpans, LongSupplier clock) {
        this(sql, retentionHours, retentionSpans, clock, FlushGuard.NONE);
    }

    /**
     * @param retentionSpans the most {@code span} rows kept; {@code 0} or less is no cap
     * @param clock          what the retention cutoff counts back from, in epoch milliseconds
     * @param guard          what keeps the writer of this process from committing during a pass
     */
    public Sweeper(Sql sql, int retentionHours, long retentionSpans, LongSupplier clock, FlushGuard guard) {
        this.sql = sql;
        this.retentionHours = retentionHours;
        this.retentionSpans = retentionSpans;
        this.clock = clock;
        this.guard = guard;
        this.scheduler = Executors.newSingleThreadScheduledExecutor(runnable -> {
            Thread thread = new Thread(runnable, "spider-sense-sweeper");
            thread.setDaemon(true);
            return thread;
        });
    }

    public Sweeper start() {
        // The future is the handle of a task that never completes; sweepQuietly
        // already logs what it swallows, so there is nothing to check here.
        var unused = scheduler.scheduleWithFixedDelay(this::sweepQuietly, FIRST_RUN_SECONDS,
                INTERVAL_SECONDS, TimeUnit.SECONDS);
        return this;
    }

    /**
     * Deletes everything the retention rules no longer keep.
     *
     * @return the number of rows deleted
     */
    public int sweep() {
        long now = clock.getAsLong();
        long cutoff = now - retentionHours * HOUR_MS;
        int deleted = deletePass(false, cutoff);
        deleted += deleteOrphanSeries(sql);
        deleted += sweepToCap();
        deleted += guard.run(() -> forgetServices(sql, cutoff, now - 2L * retentionHours * HOUR_MS));
        return deleted;
    }

    /**
     * The span cap: while there are too many spans, the oldest hour goes, or less of
     * it when fewer spans than that hour holds bring the count to the cap.
     *
     * <p>The loop ends when the count is under the cap, when a pass deleted nothing
     * (an empty table, or every span inside the same hour) or after
     * {@value #MAX_PASSES} passes, whichever comes first.
     */
    private int sweepToCap() {
        if (retentionSpans <= 0) {
            return 0;
        }
        int deleted = 0;
        for (int pass = 0; pass < MAX_PASSES; pass++) {
            long spans = sql.count("SELECT COUNT(*) FROM span", List.of());
            if (spans <= retentionSpans) {
                break;
            }
            Long oldest = oldestSpan();
            if (oldest == null) {
                break;
            }
            long cutoff = Math.min(oldest + HOUR_MS, capInstant(spans - retentionSpans));
            int pruned = deletePass(true, cutoff);
            if (pruned == 0) {
                break;
            }
            pruned += deleteOrphanSeries(sql);
            deleted += pruned;
            LOG.log(System.Logger.Level.INFO,
                    "Spider Sense span cap: " + spans + " spans is over " + retentionSpans
                            + ", deleted " + pruned + " rows older than " + cutoff);
        }
        return deleted;
    }

    /**
     * One pass, the age pass or one hour of the span cap's, as one transaction while the writer
     * of this process commits nothing (storage.adoc#retention). A flush committed between the
     * span deletes and the {@code trace} delete would otherwise keep a new span of a trace that
     * started before the cutoff and lose the trace's row, which the delete takes by its start.
     *
     * @param capped whether it is a pass of the span cap, which prunes the tables it caps,
     *               rather than the age pass, which sweeps those swept by age
     */
    private int deletePass(boolean capped, long cutoff) {
        return guard.run(() -> sql.transaction(connection -> {
            int deleted = 0;
            for (Table table : Table.values()) {
                if (capped ? table.cappedBySpans() : table.sweptByAge()) {
                    for (String delete : table.deletesOlder()) {
                        try (PreparedStatement statement = connection.prepareStatement(delete)) {
                            Sql.bind(statement, List.of(cutoff));
                            deleted += statement.executeUpdate();
                        }
                    }
                }
            }
            return deleted;
        }, capped ? "the span cap" : "the retention sweep"));
    }

    /**
     * The instant just after the start of the {@code excess}-th oldest span: the
     * spans before it are the fewest the cap needs gone, those that started in the
     * same millisecond as that one aside.
     */
    private long capInstant(long excess) {
        Long start = sql.queryOne("SELECT start_ms FROM span ORDER BY start_ms OFFSET ? ROWS FETCH FIRST 1 ROW ONLY",
                List.of(excess - 1), rs -> rs.getLong(1));
        return start == null ? Long.MAX_VALUE : start + 1;
    }

    /** {@code MIN(start_ms)}, or null when there is no span at all. */
    private @Nullable Long oldestSpan() {
        Long oldest = sql.queryOne("SELECT MIN(start_ms) FROM span", List.of(), rs -> rs.getLong(1));
        // MIN over an empty table is one row holding NULL, which JDBC reads as 0,
        // and no span ever started at the epoch: 0 is "there is no span".
        return oldest == null || oldest == 0 ? null : oldest;
    }

    private void sweepQuietly() {
        try {
            sweep();
        } catch (RuntimeException e) {
            LOG.log(System.Logger.Level.WARNING, "Spider Sense retention sweep failed", e);
        }
    }

    @Override
    public void close() {
        scheduler.shutdownNow();
    }
}
