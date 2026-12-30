import { createHash } from "node:crypto";

export function sha256Hex(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

export interface PackwizScaffoldOptions {
  name: string;
  author?: string;
  version?: string;
  minecraft?: string;
  neoforge?: string;
}

/**
 * Minimal valid empty packwiz pack (author-side mod list only).
 * Phase 4 extends this with the full packwiz toolset; keep hashing shared.
 */
export function emptyPackwizScaffold(opts: PackwizScaffoldOptions): Record<string, string> {
  const index = `hash-format = "sha256"\n`;
  const indexHash = sha256Hex(index);
  const name = opts.name.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
  const author = (opts.author ?? "Providence Builder").replace(/\\/g, "\\\\").replace(/"/g, '\\"');
  const version = opts.version ?? "1.0.0";
  const minecraft = opts.minecraft ?? "1.21.1";
  const neoforge = opts.neoforge ?? "21.1.269";
  const packToml = [
    `name = "${name}"`,
    `author = "${author}"`,
    `version = "${version}"`,
    `pack-format = "packwiz:1.1.0"`,
    "",
    "[index]",
    `file = "index.toml"`,
    `hash-format = "sha256"`,
    `hash = "${indexHash}"`,
    "",
    "[versions]",
    `minecraft = "${minecraft}"`,
    `neoforge = "${neoforge}"`,
    "",
  ].join("\n");
  return {
    "packwiz/pack.toml": packToml,
    "packwiz/index.toml": index,
    "packwiz/mods/.gitkeep": "",
  };
}
