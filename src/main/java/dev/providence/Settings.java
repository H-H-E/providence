package dev.providence;

import net.neoforged.fml.loading.FMLPaths;
import java.io.IOException;
import java.nio.file.Files;
import java.util.Properties;

record Settings(int duration, int cooldown, int dailyCalls, boolean fallback) {
    static Settings load() {
        var path = FMLPaths.CONFIGDIR.get().resolve("providence.properties");
        var p = new Properties();
        try {
            if (Files.notExists(path)) Files.writeString(path, """
                    # Seconds of populated play. Restart after editing.
                    duration=1200
                    cooldown=600
                    # Includes failed requests. Zero disables the network.
                    dailyCalls=48
                    fallback=true
                    # Use the server's AI_GATEWAY_API_KEY environment variable for authentication.
                    """);
            try (var reader = Files.newBufferedReader(path)) { p.load(reader); }
            return new Settings(value(p,"duration",1200,60,86400),value(p,"cooldown",600,60,86400),
                    value(p,"dailyCalls",48,0,1000),Boolean.parseBoolean(p.getProperty("fallback","true").trim()));
        } catch (IOException | NumberFormatException ex) {
            Providence.LOG.warn("Invalid Providence config. Using offline defaults.");
            return new Settings(1200,600,0,true);
        }
    }
    private static int value(Properties p, String key, int fallback, int min, int max) {
        return Math.clamp(Integer.parseInt(p.getProperty(key,""+fallback).trim()),min,max);
    }
}
