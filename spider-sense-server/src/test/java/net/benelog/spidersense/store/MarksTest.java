package net.benelog.spidersense.store;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

import java.util.List;
import java.util.Map;

import io.opentelemetry.proto.trace.v1.Span;

import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.Test;

import net.benelog.spidersense.Otlp;
import net.benelog.spidersense.TestStore;
import net.benelog.spidersense.ingest.OtlpDecoder;

/** Named moments: the ones a person records, and the {@code start} the writer records. */
class MarksTest {

    private static final long NOW = 1_700_000_000_000L;

    private final Store store = new Store(Store.Settings.defaults(TestStore.memoryUrl()).withClock(() -> NOW));
    private final OtlpDecoder decoder = new OtlpDecoder(store, () -> 4000);

    @AfterEach
    void close() {
        store.close();
    }

    private void flush() {
        store.writer().awaitIdle(5_000);
    }

    @Test
    void aMarkIsCreatedAndListedNewestFirst() {
        store.marks().create("before", "orders", "the slow version", 1_000L);
        Marks.Mark after = store.marks().create("after-fix", null, null, 2_000L);

        List<Marks.Mark> marks = store.marks().list(50);

        assertThat(marks).hasSize(2);
        assertThat(marks.get(0).name()).isEqualTo("after-fix");
        assertThat(marks.get(0).id()).isEqualTo(after.id());
        assertThat(marks.get(0).service()).isNull();
        assertThat(marks.get(1).name()).isEqualTo("before");
        assertThat(marks.get(1).at()).isEqualTo(1_000L);
        assertThat(marks.get(1).service()).isEqualTo("orders");
        assertThat(marks.get(1).note()).isEqualTo("the slow version");
    }

    @Test
    void aNameOutsideTheAllowedCharactersIsRejected() {
        assertThatThrownBy(() -> store.marks().create("two words", null, null, null))
                .isInstanceOf(IllegalArgumentException.class);
        assertThatThrownBy(() -> store.marks().create("", null, null, null))
                .isInstanceOf(IllegalArgumentException.class);
        assertThatThrownBy(() -> store.marks().create("x".repeat(65), null, null, null))
                .isInstanceOf(IllegalArgumentException.class);

        Marks.Mark now = store.marks().create("v2.1_rc-3", null, null, null);
        assertThat(now.name()).isEqualTo("v2.1_rc-3");
        assertThat(now.at()).as("a mark without an instant is taken now").isEqualTo(NOW);
    }

    /** An instant no window can reach: the mark could never be used, or the next sweep would delete it. */
    @Test
    void anInstantBeforeTheEpochOrPastTheYear9999IsRejected() {
        assertThatThrownBy(() -> store.marks().create("neg", null, null, -5L))
                .isInstanceOf(IllegalArgumentException.class)
                .hasMessageContaining("before the epoch");
        assertThatThrownBy(() -> store.marks().create("far", null, null, 253_402_300_800_000L))
                .isInstanceOf(IllegalArgumentException.class)
                .hasMessageContaining("past the year 9999");
        assertThat(store.marks().list(50)).isEmpty();

        assertThat(store.marks().create("last", null, null, 253_402_300_799_999L).at())
                .isEqualTo(253_402_300_799_999L);
        assertThat(store.marks().create("epoch", null, null, 0L).at()).isZero();
    }

    @Test
    void aNameASelectorReadsAsSomethingElseIsRejectedWithTheReason() {
        assertThatThrownBy(() -> store.marks().create("5m", null, null, null))
                .isInstanceOf(IllegalArgumentException.class)
                .hasMessage("A mark cannot be named 5m: --since and --until read 5m as a duration;"
                        + " choose another name");
        assertThatThrownBy(() -> store.marks().create("now", null, null, null))
                .hasMessageContaining("current moment");
        assertThatThrownBy(() -> store.marks().create(Marks.START, "orders", null, null))
                .as("start is the writer's")
                .hasMessageContaining("--since=start");
        assertThatThrownBy(() -> store.marks().create("1758000000000", null, null, null))
                .hasMessageContaining("epoch milliseconds");
        assertThatThrownBy(() -> store.marks().create("5min", null, null, null))
                .hasMessageContaining("mistyped duration");
        assertThatThrownBy(() -> store.marks().create("300", null, null, null))
                .hasMessageContaining("mistyped duration");
        assertThatThrownBy(() -> store.marks().create("1h30m", null, null, null))
                .as("a compound duration is a mistyped one")
                .hasMessage("A mark cannot be named 1h30m: --since and --until refuse 1h30m as a mistyped"
                        + " duration; choose another name");
        assertThatThrownBy(() -> store.marks().create("2026-10-08T0550", null, null, null))
                .hasMessageContaining("date-time");

        assertThat(store.marks().create("v2", null, null, null).name()).isEqualTo("v2");
        assertThat(store.marks().create("starting", null, null, null).name()).isEqualTo("starting");
        assertThat(store.marks().create("2026-10-08", null, null, null).name())
                .as("a date alone is no selector form").isEqualTo("2026-10-08");
        assertThat(store.marks().create("2nd-try", null, null, null).name()).isEqualTo("2nd-try");
    }

    /** An empty --note= is no note, so neither the answer nor the list shows an empty one. */
    @Test
    void aBlankNoteIsStoredAsNone() {
        assertThat(store.marks().create("before", null, "", 1_000L).note()).isNull();
        store.marks().create("after", null, "  ", 2_000L);
        assertThat(store.marks().list(5)).extracting(Marks.Mark::note).containsOnlyNulls();
    }

    /** A blank service is no service, as a blank note is no note, so no answer prints {@code ()}. */
    @Test
    void aBlankServiceIsStoredAsNone() {
        assertThat(store.marks().create("before", "", null, 1_000L).service()).isNull();
        store.marks().create("after", " ", null, 2_000L);
        assertThat(store.marks().list(5)).extracting(Marks.Mark::service).containsOnlyNulls();
    }

    /** A lone surrogate has no UTF-8 form, so the JSON and the text answers would read it apart. */
    @Test
    void aLoneSurrogateInTheServiceOrNoteIsStoredAsTheReplacementCharacter() {
        Marks.Mark mark = store.marks().create("before", "orders\udc00", "a\ud800b", 1_000L);

        assertThat(mark.service()).isEqualTo("orders�");
        assertThat(mark.note()).isEqualTo("a�b");
        assertThat(store.marks().list(1).get(0).note()).isEqualTo("a�b");
        assertThat(store.marks().newest("before", "orders\udc00")).as("found by the service as typed")
                .isNotNull()
                .extracting(Marks.Mark::id).isEqualTo(mark.id());
    }

    @Test
    void aServiceOrNoteLongerThanItsColumnIsCutAndTheAnswerShowsWhatWasStored() {
        Marks.Mark mark = store.marks().create("before", "s".repeat(300), "n".repeat(2000), 1_000L);

        assertThat(mark.service()).isEqualTo("s".repeat(255));
        assertThat(mark.note()).isEqualTo("n".repeat(1024));
        Marks.Mark stored = store.marks().list(1).get(0);
        assertThat(stored.service()).isEqualTo(mark.service());
        assertThat(stored.note()).isEqualTo(mark.note());
        assertThat(store.marks().newest("before", "s".repeat(300)))
                .as("the service a person typed finds the mark stored under its cut name")
                .isNotNull()
                .extracting(Marks.Mark::id).isEqualTo(mark.id());
    }

    @Test
    void theWriterMarksAStartWheneverAServiceReportsAProcessIdItHasNotStored() {
        export("orders", 1234, NOW);
        flush();
        assertThat(startMarks()).hasSize(1);
        assertThat(startMarks().get(0).note()).isEqualTo("pid 1234");
        assertThat(startMarks().get(0).service()).isEqualTo("orders");

        // The same application exporting again is not a restart.
        export("orders", 1234, NOW + 1000);
        flush();
        assertThat(startMarks()).hasSize(1);

        // A new process id is: the application was rebuilt and run again.
        export("orders", 4321, NOW + 2000);
        flush();
        assertThat(startMarks()).hasSize(2);
        assertThat(startMarks().get(0).note()).isEqualTo("pid 4321");
        assertThat(startMarks().get(0).at()).isPositive();
    }

    /**
     * An application and its tests, or two instances of one application, export one
     * service name at once. Each process is one start, not one per export of the
     * other.
     */
    @Test
    void twoProcessesExportingOneServiceMarkOneStartEach() {
        for (int i = 0; i < 6; i++) {
            export("orders", i % 2 == 0 ? 100 : 200, NOW + i * 1_000L);
            flush();
        }

        assertThat(startMarks()).extracting(Marks.Mark::note).containsExactly("pid 200", "pid 100");
    }

    /**
     * The application (pid 100) runs for longer than the retention, and its tests
     * (pid 200) ran once under the same name. The sweep and a clear keep only the
     * service's newest start, the tests'; the application's next export is still not
     * a restart, so since=start does not jump to the moment of that export.
     */
    @Test
    void theOlderOfTwoProcessesIsNotMarkedAgainOnceItsStartMarkIsSwept() {
        long hour = 3_600_000L;
        exportAt("orders", 100, NOW);
        exportAt("orders", 100, NOW + 1_000);
        exportAt("orders", 200, NOW + hour);
        assertThat(startMarks()).extracting(Marks.Mark::note).containsExactly("pid 200", "pid 100");

        new Sweeper(store.sql(), 24, 0, () -> NOW + 25 * hour).sweep();
        assertThat(startMarks()).extracting(Marks.Mark::note).containsExactly("pid 200");
        exportAt("orders", 100, NOW + 25 * hour);

        assertThat(startMarks()).extracting(Marks.Mark::note).containsExactly("pid 200");

        exportAt("orders", 200, NOW + 26 * hour);
        store.database().deleteAll();
        exportAt("orders", 100, NOW + 26 * hour + 1_000);
        exportAt("orders", 200, NOW + 26 * hour + 2_000);

        assertThat(startMarks()).extracting(Marks.Mark::note).containsExactly("pid 200");
    }

    /**
     * A process quiet for twice the retention, whose mark the writer found and remembers, is
     * forgotten with its service. Back from that it gets a new row and a new start mark, or
     * since=start would fail for a service that runs.
     */
    @Test
    void aForgottenServiceThatComesBackIsMarkedAgainThoughTheWriterRemembersItsProcess() {
        long hour = 3_600_000L;
        exportAt("orders", 100, NOW);
        exportAt("orders", 100, NOW + 1_000);

        new Sweeper(store.sql(), 24, 0, () -> NOW + 49 * hour).sweep();
        assertThat(startMarks()).isEmpty();
        assertThat(store.services().all()).isEmpty();

        exportAt("orders", 100, NOW + 49 * hour);

        assertThat(startMarks()).extracting(Marks.Mark::at).containsExactly(NOW + 49 * hour);
        assertThat(store.marks().newest(Marks.START, "orders")).isNotNull();
        assertThat(store.services().all()).extracting(ServiceInfo::name).containsExactly("orders");

        exportAt("orders", 100, NOW + 49 * hour + 1_000);
        assertThat(startMarks()).hasSize(1);
    }

    /**
     * The same after a restart of the writing process, the standalone Spider Sense both
     * processes send to, whose memory of the marks it found is gone: the service row keeps
     * the process id of the service's last export, so that process is not new either.
     * A process the store has never seen still is.
     */
    @Test
    void theProcessOfTheLastExportIsNotMarkedAgainAfterTheWriterRestarts() {
        long hour = 3_600_000L;
        String url = TestStore.memoryUrl();
        try (Store first = new Store(Store.Settings.defaults(url).withClock(() -> NOW))) {
            exportTo(first, 100, NOW);
            exportTo(first, 200, NOW + hour);
            exportTo(first, 100, NOW + 2 * hour);
            new Sweeper(first.sql(), 24, 0, () -> NOW + 25 * hour).sweep();
            assertThat(startNotes(first)).containsExactly("pid 200");
        }

        try (Store restarted = new Store(Store.Settings.defaults(url).withClock(() -> NOW))) {
            exportTo(restarted, 100, NOW + 26 * hour);

            assertThat(startNotes(restarted)).as("since=start stays at the newest process's start")
                    .containsExactly("pid 200");

            exportTo(restarted, 300, NOW + 27 * hour);

            assertThat(startNotes(restarted)).containsExactly("pid 300", "pid 200");
        }
    }

    /**
     * A container's entrypoint is pid 1 at every start, so the pid alone never changes: each
     * run's {@code service.instance.id}, a new UUID per JVM start, is what tells the restart,
     * after a restart of the writing process too.
     */
    @Test
    void aRestartThatReusesThePidIsMarkedByItsInstanceId() {
        long minutes = 600_000L;
        String url = TestStore.memoryUrl();
        try (Store first = new Store(Store.Settings.defaults(url).withClock(() -> NOW))) {
            exportTo(first, 1, "run-a", NOW);
            exportTo(first, 1, "run-a", NOW + 1_000);
            exportTo(first, 1, "run-b", NOW + minutes);
            assertThat(startNotes(first)).containsExactly("pid 1 instance run-b", "pid 1 instance run-a");
        }

        try (Store restarted = new Store(Store.Settings.defaults(url).withClock(() -> NOW))) {
            exportTo(restarted, 1, "run-b", NOW + minutes + 1_000);
            exportTo(restarted, 1, "run-c", NOW + 2 * minutes);

            assertThat(startNotes(restarted))
                    .containsExactly("pid 1 instance run-c", "pid 1 instance run-b", "pid 1 instance run-a");
            assertThat(restarted.marks().newest(Marks.START, "orders")).isNotNull()
                    .extracting(Marks.Mark::at).isEqualTo(NOW + 2 * minutes);
        }
    }

    /** A span of {@code orders} from process {@code pid}, received and written by {@code store} at {@code at}. */
    private static void exportTo(Store store, long pid, long at) {
        exportTo(store, Map.of("telemetry.sdk.language", "java", "process.pid", pid), at);
    }

    /** The same from the run {@code instance} of process {@code pid}. */
    private static void exportTo(Store store, long pid, String instance, long at) {
        exportTo(store, Map.of("telemetry.sdk.language", "java", "process.pid", pid,
                "service.instance.id", instance), at);
    }

    private static void exportTo(Store store, Map<String, Object> resource, long at) {
        Batch batch = new Batch();
        store.sawService(batch, "orders", resource, at);
        batch.add(new SpanRecord("%032x".formatted(at), "%016x".formatted(at), null, "orders", "GET /orders",
                "SERVER", at * 1_000_000L, at * 1_000_000L + 5_000_000L, "UNSET", null, Map.of(), List.of(), "test"));
        store.submit(batch);
        store.writer().awaitIdle(5_000);
    }

    /** The notes of the start marks {@code store} holds, newest first. */
    private static List<String> startNotes(Store store) {
        return store.marks().list(50).stream().filter(mark -> Marks.START.equals(mark.name()))
                .map(Marks.Mark::note).toList();
    }

    /**
     * An exporter batches for seconds, so a run's first request arrives after it
     * began: the start mark takes that request's start, and since=start keeps it.
     */
    @Test
    void theStartMarkIsTheRunsFirstRecordNotTheExportsArrival() {
        received("orders", 1234, NOW - 3_000, NOW);
        flush();

        assertThat(startMarks().get(0).at()).isEqualTo(NOW - 3_000);

        // A record claiming to be far older than its export moves the mark back no further than a minute.
        received("orders", 4321, NOW - 3_600_000, NOW + 10_000);
        flush();

        assertThat(startMarks()).filteredOn(mark -> "pid 4321".equals(mark.note()))
                .extracting(Marks.Mark::at).containsExactly(NOW + 10_000 - 60_000);
    }

    /** A span of {@code service} received and written at {@code at}. */
    private void exportAt(String service, long pid, long at) {
        received(service, pid, at, at);
        flush();
    }

    /** A span of a run of {@code service} that started at {@code startMs}, received at {@code receivedMs}. */
    private void received(String service, long pid, long startMs, long receivedMs) {
        Batch batch = new Batch();
        store.sawService(batch, service, Map.of("telemetry.sdk.language", "java", "process.pid", pid), receivedMs);
        batch.add(new SpanRecord("%032x".formatted(startMs), "%016x".formatted(startMs), null, service,
                "GET /orders", "SERVER", startMs * 1_000_000L, startMs * 1_000_000L + 5_000_000L, "UNSET", null,
                Map.of(), List.of(), "test"));
        store.submit(batch);
    }

    private List<Marks.Mark> startMarks() {
        List<Marks.Mark> starts = new java.util.ArrayList<>();
        for (Marks.Mark mark : store.marks().list(50)) {
            if (Marks.START.equals(mark.name())) {
                starts.add(mark);
            }
        }
        return starts;
    }

    private void export(String service, long pid, long at) {
        decoder.ingest(Otlp.traces(
                Otlp.resource(Otlp.attr("service.name", service),
                        Otlp.attr("telemetry.sdk.language", "java"),
                        Otlp.attr("process.pid", pid)),
                Otlp.span("%032x".formatted(at), "%016x".formatted(at), "GET /orders",
                        Span.SpanKind.SPAN_KIND_SERVER, at, 5)));
    }
}
