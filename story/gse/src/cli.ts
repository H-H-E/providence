#!/usr/bin/env node
import { parseArgs } from "node:util";
import { campaignPath, demo, packPath } from "./demo.js";
import { startGseServer } from "./server/server.js";

const { values, positionals } = parseArgs({ allowPositionals: true, options: {
  pack: { type: "string", default: packPath },
  campaign: { type: "string", default: campaignPath },
  db: { type: "string", default: "data/story.sqlite" },
  port: { type: "string", default: "8787" },
} });
if (positionals[0] === "demo") {
  await demo();
} else if (positionals[0] === "serve") {
  const server = await startGseServer({ packPath: values.pack, campaignPath: values.campaign,
    dbPath: values.db, port: Number(values.port), authToken: process.env.GSE_AUTH_TOKEN });
  console.log("Providence Story waiting for the game at", server.wsUrl);
  const stop = async () => { await server.close(); };
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
} else {
  console.error("Usage: node dist/cli.js demo | serve [--pack file] [--campaign file] [--db file] [--port n]");
  process.exitCode = 2;
}
