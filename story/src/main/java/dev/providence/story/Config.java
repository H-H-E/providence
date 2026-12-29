package dev.providence.story;

import net.neoforged.fml.loading.FMLPaths;

import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.Properties;

/** Bounded server configuration for connecting NeoForge to the Providence GSE sidecar. */
public record Config(
        boolean enabled,
        String gseUrl,
        String authToken,
        double defaultOverhearRadius,
        int reconnectSeconds
) {
    public static Config load() {
        Path path = FMLPaths.CONFIGDIR.get().resolve("providence-gse.properties");
        Properties p = new Properties();
        try {
            if (Files.notExists(path)) {
                Files.createDirectories(path.getParent());
                Files.writeString(path, """
                        # Providence GSE sidecar adapter settings. Restart server after editing.
                        enabled=true
                        gseUrl=ws://127.0.0.1:8787/ws
                        # Optional Bearer token matching GSE_AUTH_TOKEN on the sidecar.
                        authToken=
                        defaultOverhearRadius=10.0
                        reconnectSeconds=10
                        """);
            }
            try (var reader = Files.newBufferedReader(path)) {
                p.load(reader);
            }
            boolean enabled = Boolean.parseBoolean(p.getProperty("enabled", "true").trim());
            String url = p.getProperty("gseUrl", "ws://127.0.0.1:8787/ws").trim();
            String token = p.getProperty("authToken", "").trim();
            double radius = Math.clamp(Double.parseDouble(p.getProperty("defaultOverhearRadius", "10.0").trim()), 2.0, 48.0);
            int reconnect = Math.clamp(Integer.parseInt(p.getProperty("reconnectSeconds", "10").trim()), 2, 120);
            return new Config(enabled, url, token, radius, reconnect);
        } catch (IOException | NumberFormatException ex) {
            Providence.LOG.warn("Invalid providence-gse.properties; using local defaults.");
            return new Config(true, "ws://127.0.0.1:8787/ws", "", 10.0, 10);
        }
    }
}
