package dev.providence.story;

import net.neoforged.fml.loading.FMLPaths;

import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.Properties;

/** Bounded server configuration for connecting NeoForge to the Providence GSE sidecar, economy, and shop defaults. */
public record Config(
        boolean enabled,
        String gseUrl,
        String authToken,
        double defaultOverhearRadius,
        int reconnectSeconds,
        String economyProvider,
        String currencyName,
        String currencySymbol,
        long startingBalance,
        String serverShopId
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
                        # Economy provider: builtin | auto | cobbledollars
                        economyProvider=builtin
                        currencyName=Coins
                        currencySymbol=₽
                        startingBalance=500
                        serverShopId=server_shop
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
            String econ = p.getProperty("economyProvider", "builtin").trim().toLowerCase();
            if (!econ.equals("auto") && !econ.equals("cobbledollars") && !econ.equals("builtin")) econ = "builtin";
            String curName = p.getProperty("currencyName", "Coins").trim();
            if (curName.isEmpty()) curName = "Coins";
            String curSym = p.getProperty("currencySymbol", "₽").trim();
            if (curSym.isEmpty()) curSym = "₽";
            long startBal = Math.max(0L, Long.parseLong(p.getProperty("startingBalance", "500").trim()));
            String serverShopId = p.getProperty("serverShopId", "server_shop").trim();
            if (serverShopId.isEmpty()) serverShopId = "server_shop";
            return new Config(enabled, url, token, radius, reconnect, econ, curName, curSym, startBal, serverShopId);
        } catch (IOException | NumberFormatException ex) {
            Providence.LOG.warn("Invalid providence-gse.properties; using local defaults.");
            return new Config(true, "ws://127.0.0.1:8787/ws", "", 10.0, 10, "builtin", "Coins", "₽", 500L, "server_shop");
        }
    }
}
