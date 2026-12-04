package net.benelog.spidersense.query;

import static java.nio.charset.StandardCharsets.UTF_8;
import static org.assertj.core.api.Assertions.assertThat;

import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

import org.junit.jupiter.api.Test;

/**
 * The batch delay the Map's settle time is reckoned from ({@link Queries#SETTLE_MS}), against
 * the one the launcher sets.
 *
 * <p>The launcher stays dependency-free and the server cannot load it, so neither module can
 * read the other's constant, and {@code Queries} repeats the value. The launcher's source is
 * read instead: a longer delay there with the settle time left as it was would show a call to a
 * host nobody traces before its other span lands.
 */
class ExportDelayTest {

    /** The launcher's source, from this module's directory, which is where Gradle runs the tests. */
    private static final Path LAUNCHER = Path.of("..", "spider-sense-agent", "src", "main", "java",
            "net", "benelog", "spidersense", "launcher", "SpiderSenseAgent.java");

    private static final Pattern SPAN_DELAY = Pattern.compile(
            "setDefault\\(settings, \"otel\\.bsp\\.schedule\\.delay\", \"(\\d+)\"\\);");

    @Test
    void theSettleTimeIsReckonedFromTheDelayTheLauncherSets() throws IOException {
        Matcher set = SPAN_DELAY.matcher(Files.readString(LAUNCHER, UTF_8));
        assertThat(set.find()).as("the launcher sets otel.bsp.schedule.delay").isTrue();
        long launcher = Long.parseLong(set.group(1));
        assertThat(set.find()).as("the launcher sets it once").isFalse();

        assertThat(Queries.EXPORT_DELAY_MS).isEqualTo(launcher);
    }
}
