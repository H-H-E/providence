import {
  hashBytes,
  PACKWIZ_DIR,
  PACK_FORMAT,
  writePackFiles,
  type PackwizPack,
} from "./pack.js";

export function sha256Hex(text: string): string {
  return hashBytes(text, "sha256");
}

export interface PackwizScaffoldOptions {
  name: string;
  author?: string;
  version?: string;
  minecraft?: string;
  neoforge?: string;
}

/**
 * Minimal valid empty packwiz pack (author-side mod list only), using the
 * canonical pack model so the scaffold stays consistent with readPack/validate.
 */
export function emptyPackwizScaffold(opts: PackwizScaffoldOptions): Record<string, string> {
  const pack: PackwizPack = {
    metadata: {
      name: opts.name,
      author: opts.author ?? "Providence Builder",
      version: opts.version ?? "1.0.0",
      packFormat: PACK_FORMAT,
      index: { file: "index.toml", hashFormat: "sha256", hash: "" },
      versions: {
        minecraft: opts.minecraft ?? "1.21.1",
        neoforge: opts.neoforge ?? "21.1.269",
      },
    },
    index: { hashFormat: "sha256", files: [] },
    mods: [],
  };
  const files = writePackFiles(pack);
  const out: Record<string, string> = {};
  for (const [relPath, content] of Object.entries(files)) {
    out[`${PACKWIZ_DIR}/${relPath}`] = content;
  }
  out[`${PACKWIZ_DIR}/mods/.gitkeep`] = "";
  return out;
}
