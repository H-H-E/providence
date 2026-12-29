import http from "node:http";
import type { AddressInfo } from "node:net";
import { WebSocketServer, type WebSocket } from "ws";
import { ModToGseMessageSchema } from "../schema/protocol.js";
import { loadStoryPack } from "../schema/story-pack.js";
import { GseDatabase } from "../memory/database.js";
import { loadLlmConfig } from "../llm/config.js";
import { LlmClient } from "../llm/provider.js";
import { StoryEngine } from "../engine/story-engine.js";

export interface GseServerOptions {
  packPath: string;
  dbPath?: string;
  host?: string;
  port?: number;
  authToken?: string;
  worldId?: string;
  clockIntervalMs?: number;
}

export interface RunningGseServer {
  url: string;
  wsUrl: string;
  port: number;
  engine: StoryEngine;
  close(): Promise<void>;
}

export async function startGseServer(opts: GseServerOptions): Promise<RunningGseServer> {
  const pack = loadStoryPack(opts.packPath);
  const db = new GseDatabase(opts.dbPath ?? ":memory:");
  const llm = new LlmClient(loadLlmConfig());
  const engine = new StoryEngine(pack, db, llm, opts.worldId ?? "default");
  const sockets = new Set<WebSocket>();

  const detachSink = engine.addSink((cmd) => {
    const raw = JSON.stringify(cmd);
    for (const ws of sockets) {
      if (ws.readyState === ws.OPEN) ws.send(raw);
    }
  });

  const server = http.createServer((req, res) => {
    const path = (req.url ?? "/").split("?")[0];
    res.setHeader("Content-Type", "application/json");
    if (path === "/health") {
      res.writeHead(200);
      res.end(JSON.stringify({ ok: true, storyId: pack.manifest.id }));
      return;
    }
    if (path === "/status") {
      res.writeHead(200);
      res.end(JSON.stringify(engine.statusSnapshot()));
      return;
    }
    if (path === "/pack") {
      res.writeHead(200);
      res.end(JSON.stringify({ manifest: pack.manifest, zones: pack.zones, cast: pack.cast.map((c) => ({ id: c.id, name: c.name, role: c.role, homeZoneId: c.homeZoneId })) }));
      return;
    }
    if (path === "/state") {
      res.writeHead(200);
      res.end(JSON.stringify({
        world: engine.getWorldState(),
        facts: db.listFacts(),
        npcs: db.listNpcs(),
        players: db.listPlayers(),
        chronicle: db.recentChronicle(20),
      }));
      return;
    }
    res.writeHead(404);
    res.end(JSON.stringify({ error: "not_found" }));
  });

  const wss = new WebSocketServer({ server, path: "/ws" });
  wss.on("connection", (ws, req) => {
    if (opts.authToken) {
      const auth = req.headers.authorization ?? "";
      if (auth !== `Bearer ${opts.authToken}`) {
        ws.close(4401, "unauthorized");
        return;
      }
    }
    sockets.add(ws);
    ws.on("close", () => sockets.delete(ws));
    ws.on("message", async (buf) => {
      try {
        const parsed = ModToGseMessageSchema.parse(JSON.parse(buf.toString("utf8")));
        const reply = await engine.handleMessage(parsed);
        if (reply && ws.readyState === ws.OPEN) {
          ws.send(JSON.stringify(reply));
        }
      } catch (err) {
        if (ws.readyState === ws.OPEN) {
          ws.send(JSON.stringify({
            type: "command",
            commandId: "err_protocol",
            capability: "core:world_announce",
            params: { text: `Protocol error: ${err instanceof Error ? err.message : String(err)}` },
          }));
        }
      }
    });
  });

  const clockMs = opts.clockIntervalMs ?? 10_000;
  const timer = setInterval(() => {
    void engine.advanceClock(Math.round(clockMs / 1000));
  }, clockMs);
  timer.unref();

  const host = opts.host ?? "127.0.0.1";
  const port = opts.port ?? 8787;
  await new Promise<void>((resolve) => server.listen(port, host, resolve));
  const actualPort = (server.address() as AddressInfo).port;

  return {
    url: `http://${host}:${actualPort}`,
    wsUrl: `ws://${host}:${actualPort}/ws`,
    port: actualPort,
    engine,
    close: async () => {
      clearInterval(timer);
      detachSink();
      for (const ws of sockets) ws.close();
      await new Promise<void>((resolve) => wss.close(() => resolve()));
      await new Promise<void>((resolve) => server.close(() => resolve()));
      db.close();
    },
  };
}
