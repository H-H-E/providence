import { loadCampaign } from "../campaigns/adapt.js";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { WebSocketServer, type WebSocket } from "ws";
import { ModToGseMessageSchema } from "../schema/protocol.js";
import { loadStoryPack, serverPack } from "../schema/story-pack.js";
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
  campaignPath?: string;
}

export interface RunningGseServer {
  url: string;
  wsUrl: string;
  port: number;
  engine: StoryEngine;
  close(): Promise<void>;
}

export async function startGseServer(opts: GseServerOptions): Promise<RunningGseServer> {
  const pack = serverPack(loadStoryPack(opts.packPath));
  const db = new GseDatabase(opts.dbPath ?? ":memory:");
  const llm = new LlmClient(loadLlmConfig(), db);
  const engine = new StoryEngine(pack, db, llm, opts.worldId ?? "default", opts.campaignPath ? loadCampaign(opts.campaignPath) : undefined);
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
    res.writeHead(404);
    res.end(JSON.stringify({ error: "not_found" }));
  });

  const wss = new WebSocketServer({ server, path: "/ws", maxPayload: 1024 * 1024 });
  wss.on("connection", (ws, req) => {
    if (req.headers.origin) { ws.close(1008, "Game adapter required"); return; }
    if (opts.authToken) {
      const auth = req.headers.authorization ?? "";
      if (auth !== `Bearer ${opts.authToken}`) {
        ws.close(4401, "unauthorized");
        return;
      }
    }
    // A single game adapter owns the world. Never fan out private journals to another connection.
    if (sockets.size > 0) { ws.close(1013, "World already connected"); return; }
    let initializing: Promise<unknown> | undefined;
    sockets.add(ws);
    ws.on("close", () => sockets.delete(ws));
    ws.on("message", async (buf) => {
      try {
        const parsed = ModToGseMessageSchema.parse(JSON.parse(buf.toString("utf8")));
        if (parsed.type === "hello") {
          if (initializing) throw Error("Duplicate hello");
          initializing = engine.handleMessage(parsed);
          const welcome = await initializing;
          if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(welcome));
          return;
        }
        if (!initializing) throw Error("Expected hello");
        await initializing;
        const reply = await engine.handleMessage(parsed);
        if (reply && ws.readyState === ws.OPEN) {
          ws.send(JSON.stringify(reply));
        }
      } catch (err) {
        if (ws.readyState === ws.OPEN) {
          if (!initializing || await initializing.then(() => false, () => true)) {
            console.error("Adapter setup failed", err instanceof Error ? err.message : "invalid hello");
            ws.close(1008, "Check campaign configuration and adapter support");
            return;
          }
          ws.close(1008, "Invalid adapter message");
        }
      }
    });
  });

  const clockMs = opts.clockIntervalMs ?? 10_000;
  const timer = setInterval(() => {
    if (engine.council && sockets.size) void engine.advanceClock(Math.round(clockMs / 1000));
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
