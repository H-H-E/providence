#!/usr/bin/env node
import { parseArgs } from "node:util";
import { additivePackPath, demo, legacyDemo } from "./demo.js";
import { startGseServer } from "./server/server.js";

const { values, positionals } = parseArgs({ allowPositionals: true, options: {
  pack: { type: "string", default: additivePackPath },
  campaign: { type: "string" },
  db: { type: "string", default: "data/story.sqlite" },
  port: { type: "string", default: "8787" },
  legacy: { type: "boolean", default: false },
} });
if (positionals[0] === "demo") {
  if (values.legacy) await legacyDemo();
  else await demo();
} else if (positionals[0] === "serve") {
  const server = await startGseServer({ packPath: values.pack, campaignPath: values.campaign,
    dbPath: values.db, port: Number(values.port), authToken: process.env.GSE_AUTH_TOKEN });
  console.log("Providence Story waiting for the game at", server.wsUrl);
  const stop = async () => { await server.close(); };
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
} else {
  console.error("Usage: node dist/cli.js demo [--legacy] | serve [--pack file] [--campaign file] [--db file] [--port n]");
  process.exitCode = 2;
}
