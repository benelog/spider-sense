package net.benelog.spidersense.store;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

import java.sql.Connection;
import java.sql.SQLException;
import java.sql.Statement;
import java.util.ArrayList;
import java.util.List;

import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.Test;

import net.benelog.spidersense.TestStore;

/** The transaction helper every writing path of the store goes through. */
class SqlTest {

    private final Database database = Database.open(TestStore.memoryUrl(), null);

    @AfterEach
    void close() {
        database.close();
    }

    private long marks() {
        return database.sql().count("SELECT COUNT(*) FROM mark", List.of());
    }

    private static int insertMark(Connection connection) throws SQLException {
        try (Statement statement = connection.createStatement()) {
            return statement.executeUpdate("INSERT INTO mark (at_ms, name) VALUES (1, 'before')");
        }
    }

    /** The timeout H2 keeps on the session is on while a read runs, and off once it returns (storage.adoc#reads). */
    @Test
    void aReadRunsUnderTheReadTimeoutAndLeavesNoneOnTheConnection() throws SQLException {
        List<Integer> during = new ArrayList<>();
        database.sql().forEach("SELECT 1", List.of(), rs -> during.add(rs.getStatement().getQueryTimeout()));

        assertThat(during).containsExactly(Sql.READ_TIMEOUT_SECONDS);
        try (Connection connection = database.sql().connection();
                Statement statement = connection.createStatement()) {
            assertThat(statement.getQueryTimeout()).isZero();
        }
    }

    @Test
    void aStatementH2CancelledAtTheTimeoutIsAReadTimeoutWithItsSentence() {
        assertThatThrownBy(() -> database.sql().withConnection(connection -> {
            throw new SQLException("Statement was canceled or the session timed out", "57014", 57014);
        }, "SELECT 1"))
                .isInstanceOf(Sql.ReadTimeout.class)
                .hasMessage("The read took longer than 30 seconds and was stopped."
                        + " Try again, or ask over a shorter range.");
    }

    @Test
    void workThatReturnsIsCommitted() {
        int inserted = database.sql().transaction(SqlTest::insertMark, "insert");

        assertThat(inserted).isEqualTo(1);
        assertThat(marks()).isEqualTo(1);
    }

    /** An Error too: the statements run before it must not be committed by the reset of auto-commit. */
    @Test
    void workThatThrowsAnErrorIsRolledBack() {
        assertThatThrownBy(() -> database.sql().transaction(connection -> {
            insertMark(connection);
            throw new StackOverflowError("nested too deep");
        }, "insert")).isInstanceOf(StackOverflowError.class);

        assertThat(marks()).isZero();
    }

    @Test
    void theConnectionsAutoCommitIsSetBackToWhatItWas() throws SQLException {
        try (Connection connection = database.sql().connection()) {
            connection.setAutoCommit(true);
            Sql.inTransaction(connection, SqlTest::insertMark);
            assertThat(connection.getAutoCommit()).isTrue();

            connection.setAutoCommit(false);
            assertThatThrownBy(() -> Sql.inTransaction(connection, c -> {
                insertMark(c);
                throw new IllegalStateException("refused");
            })).isInstanceOf(IllegalStateException.class);
            assertThat(connection.getAutoCommit()).isFalse();
            connection.rollback();
        }

        assertThat(marks()).isEqualTo(1);
    }

    @Test
    void aListIsChunkedIntoInLists() {
        List<Integer> values = java.util.stream.IntStream.range(0, 1_001).boxed().toList();

        List<List<Integer>> chunks = Sql.chunks(values);

        assertThat(chunks).extracting(List::size).containsExactly(500, 500, 1);
        assertThat(chunks.get(1).get(0)).isEqualTo(500);
        assertThat(Sql.chunks(List.of())).isEmpty();
    }
}
