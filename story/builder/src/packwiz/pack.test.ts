import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { emptyPackwizScaffold } from "./scaffold.js";
import {
  hashBytes,
  modPath,
  readPack,
  readPackwizSnapshot,
  recomputePackHashes,
  validatePack,
  writePackFiles,
  type PackwizMod,
  type PackwizPack,
} from "./pack.js";
import { parseToml } from "./toml.js";

function writeFiles(root: string, files: Record<string, string>): void {
  for (const [rel, content] of Object.entries(files)) {
    const abs = join(root, rel);
    mkdirSync(join(abs, ".."), { recursive: true });
    writeFileSync(abs, content);
  }
}

function scaffoldFiles(name = "Test Pack"): Record<string, string> {
  const files = emptyPackwizScaffold({ name, version: "1.2.3" });
  return Object.fromEntries(
    Object.entries(files).map(([rel, content]) => [rel.replace(/^packwiz\//, ""), content]),
  );
}

const sampleMod = (slug: string, filename: string): PackwizMod => ({
  slug,
  name: slug[0]!.toUpperCase() + slug.slice(1),
  filename,
  side: "both",
  download: {
    url: `https://cdn.example/mods/${filename}`,
    hashFormat: "sha512",
    hash: hashBytes(Buffer.from(`${filename}-bytes`), "sha512"),
  },
});

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "pvb-packwiz-"));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("packwiz scaffold", () => {
  it("produces packwiz files that read back and validate cleanly", () => {
    const files = emptyPackwizScaffold({ name: "Lanternwick", version: "1.0.0" });
    expect(Object.keys(files).sort()).toEqual([
      "packwiz/index.toml",
      "packwiz/mods/.gitkeep",
      "packwiz/pack.toml",
    ]);
    expect(files["packwiz/pack.toml"]).toContain('pack-format = "packwiz:1.1.0"');
    expect(files["packwiz/pack.toml"]).toContain('minecraft = "1.21.1"');
    expect(files["packwiz/index.toml"]).toContain('hash-format = "sha256"');

    writeFiles(dir, files);
    const pack = readPack(dir);
    expect(pack.metadata.name).toBe("Lanternwick");
    expect(pack.metadata.index.hash).toBe(hashBytes(files["packwiz/index.toml"]!, "sha256"));
    const issues = validatePack(pack, readPackwizSnapshot(dir));
    expect(issues).toEqual([]);
  });
});

describe("pack model and hashing", () => {
  it("recomputes index and pack hashes and writes consistent files", () => {
    writeFiles(dir, scaffoldFiles());
    const base = readPack(dir);
    const mod = sampleMod("sodium", "sodium.jar");
    const next: PackwizPack = {
      metadata: base.metadata,
      index: { ...base.index, files: [{ file: modPath("sodium"), hash: "", metafile: true }] },
      mods: [mod],
    };
    const written = writePackFiles(next);
    expect(Object.keys(written).sort()).toEqual([
      "index.toml",
      "mods/sodium.pw.toml",
      "pack.toml",
    ]);
    const modContent = written["mods/sodium.pw.toml"]!;
    const indexContent = written["index.toml"]!;
    expect(indexContent).toContain(`hash = "${hashBytes(modContent, "sha256")}"`);
    const parsedPack = parseToml(written["pack.toml"]!);
    expect((parsedPack.index as Record<string, unknown>).hash).toBe(
      hashBytes(indexContent, "sha256"),
    );
    expect(modContent).toContain('hash-format = "sha512"');
    expect(modContent).toContain(`hash = "${mod.download.hash}"`);

    writeFiles(dir, written);
    const roundtripped = readPack(dir);
    expect(roundtripped.mods).toEqual([mod]);
    expect(validatePack(roundtripped, readPackwizSnapshot(dir))).toEqual([]);
  });

  it("preserves update metadata through read/write roundtrip", () => {
    writeFiles(dir, scaffoldFiles());
    const base = readPack(dir);
    const mod: PackwizMod = {
      ...sampleMod("lithium", "lithium.jar"),
      side: "client",
      update: { modrinth: { modId: "gvQqBUqZ", version: "abc123" } },
    };
    const files = writePackFiles({
      metadata: base.metadata,
      index: { ...base.index, files: [{ file: modPath("lithium"), hash: "", metafile: true }] },
      mods: [mod],
    });
    expect(files["mods/lithium.pw.toml"]).toContain("[update.modrinth]");
    expect(files["mods/lithium.pw.toml"]).toContain('mod-id = "gvQqBUqZ"');
    expect(files["mods/lithium.pw.toml"]).toContain('side = "client"');
    writeFiles(dir, files);
    expect(readPack(dir).mods).toEqual([mod]);
  });

  it("recomputes hashes from canonical serialization without mutating the input", () => {
    writeFiles(dir, scaffoldFiles());
    const base = readPack(dir);
    const original: PackwizPack = {
      metadata: base.metadata,
      index: { ...base.index, files: [{ file: modPath("foo"), hash: "stale", metafile: true }] },
      mods: [sampleMod("foo", "foo.jar")],
    };
    const snapshotBefore = JSON.stringify(original);
    const updated = recomputePackHashes(original);
    expect(JSON.stringify(original)).toBe(snapshotBefore);
    expect(updated.index.files[0]!.hash).not.toBe("stale");
    expect(updated.metadata.index.hash).not.toBe(original.metadata.index.hash);
  });
});

describe("validatePack", () => {
  it("catches tampered index and pack hashes against actual files", () => {
    writeFiles(dir, scaffoldFiles());
    const base = readPack(dir);
    const mod = sampleMod("sodium", "sodium.jar");
    const files = writePackFiles({
      metadata: base.metadata,
      index: { ...base.index, files: [{ file: modPath("sodium"), hash: "", metafile: true }] },
      mods: [mod],
    });
    writeFiles(dir, files);

    // Tamper with the metafile content (index hash no longer matches).
    const modAbs = join(dir, "mods/sodium.pw.toml");
    writeFileSync(modAbs, readFileSync(modAbs, "utf8").replace('name = "Sodium"', 'name = "Tampered"'));
    let issues = validatePack(readPack(dir), readPackwizSnapshot(dir));
    expect(issues.some((i) => i.code === "hash_mismatch")).toBe(true);

    // Restore, then tamper with pack.toml's index hash.
    writeFileSync(modAbs, files["mods/sodium.pw.toml"]!);
    const packAbs = join(dir, "pack.toml");
    writeFileSync(
      packAbs,
      readFileSync(packAbs, "utf8").replace(/^hash = ".*"$/m, `hash = "${"0".repeat(64)}"`),
    );
    issues = validatePack(readPack(dir), readPackwizSnapshot(dir));
    expect(issues.some((i) => i.code === "hash_mismatch" && i.path === "pack.toml")).toBe(true);
  });

  it("catches tampered hashes in an in-memory model without a snapshot", () => {
    writeFiles(dir, scaffoldFiles());
    const base = readPack(dir);
    const mod = sampleMod("sodium", "sodium.jar");
    const updated = recomputePackHashes({
      metadata: base.metadata,
      index: { ...base.index, files: [{ file: modPath("sodium"), hash: "", metafile: true }] },
      mods: [mod],
    });
    expect(validatePack(updated)).toEqual([]);
    const tampered = structuredClone(updated);
    tampered.mods[0]!.download.hash = "0".repeat(128);
    const issues = validatePack(tampered);
    expect(issues.map((i) => i.code)).toContain("hash_mismatch");
  });

  it("flags non-mod entries in the index and on disk (config/kubejs/resourcepacks)", () => {
    writeFiles(dir, scaffoldFiles());
    const base = readPack(dir);
    const withConfigEntry: PackwizPack = {
      metadata: base.metadata,
      index: {
        hashFormat: "sha256",
        files: [
          { file: "config/example.toml", hash: "abc", metafile: false },
          { file: "kubejs/server_scripts/foo.js", hash: "def", metafile: false },
          { file: "resourcepacks/rp.zip", hash: "ghi", metafile: false },
        ],
      },
      mods: [],
    };
    const issues = validatePack(withConfigEntry);
    const forbidden = issues.filter((i) => i.code === "forbidden_non_mod_entry");
    expect(forbidden.map((i) => i.path).sort()).toEqual([
      "config/example.toml",
      "kubejs/server_scripts/foo.js",
      "resourcepacks/rp.zip",
    ]);

    // Files present on disk under forbidden dirs are also flagged.
    const snapshot = readPackwizSnapshot(dir);
    writeFiles(dir, { "config/example.toml": "x = 1\n" });
    const diskIssues = validatePack(readPack(dir), readPackwizSnapshot(dir));
    expect(
      diskIssues.some((i) => i.code === "forbidden_non_mod_entry" && i.path === "config/example.toml"),
    ).toBe(true);
    expect(snapshot["config/example.toml"]).toBeUndefined();
  });

  it("detects duplicate slugs/filenames and undeclared or missing metafiles", () => {
    writeFiles(dir, scaffoldFiles());
    const base = readPack(dir);
    const duplicateFilename: PackwizPack = {
      metadata: base.metadata,
      index: {
        hashFormat: "sha256",
        files: [
          { file: modPath("one"), hash: "", metafile: true },
          { file: modPath("two"), hash: "", metafile: true },
        ],
      },
      mods: [sampleMod("one", "same.jar"), sampleMod("two", "same.jar")],
    };
    expect(validatePack(duplicateFilename).map((i) => i.code)).toContain("duplicate_filename");

    const duplicateSlug: PackwizPack = {
      metadata: base.metadata,
      index: { hashFormat: "sha256", files: [{ file: modPath("one"), hash: "", metafile: true }] },
      mods: [sampleMod("one", "a.jar"), sampleMod("one", "b.jar")],
    };
    expect(validatePack(duplicateSlug).map((i) => i.code)).toContain("duplicate_slug");

    const missingUndeclared: PackwizPack = {
      metadata: base.metadata,
      index: { hashFormat: "sha256", files: [{ file: "mods/ghost.pw.toml", hash: "", metafile: true }] },
      mods: [sampleMod("orphan", "orphan.jar")],
    };
    writeFiles(dir, {
      "mods/orphan.pw.toml": serializeTomlModule(sampleMod("orphan", "orphan.jar")),
    });
    const codes = new Set(validatePack(missingUndeclared, readPackwizSnapshot(dir)).map((i) => i.code));
    expect(codes.has("index_missing_metafile")).toBe(true);
    expect(codes.has("undeclared_metafile")).toBe(true);
    expect(codes.has("missing_metafile_file")).toBe(true);

    // Missing metafile on disk when the model declares it.
    const modelOnly: PackwizPack = {
      metadata: base.metadata,
      index: { hashFormat: "sha256", files: [{ file: modPath("a"), hash: "", metafile: true }] },
      mods: [sampleMod("a", "a.jar")],
    };
    const missingIssues = validatePack(modelOnly, readPackwizSnapshot(dir));
    expect(missingIssues.some((i) => i.code === "missing_metafile_file")).toBe(true);
  });

  it("flags invalid hash formats, sides and pack format", () => {
    writeFiles(dir, scaffoldFiles());
    const base = readPack(dir);
    const fresh = base;
    const invalid: PackwizPack = {
      metadata: {
        ...fresh.metadata,
        packFormat: "packwiz:0.0.1",
        index: { ...fresh.metadata.index, hashFormat: "md5" as never },
      },
      index: { hashFormat: "md5" as never, files: [] },
      mods: [
        {
          ...sampleMod("weird", "weird.jar"),
          side: "everyone" as never,
          download: { url: "https://example.com/x.jar", hashFormat: "md5" as never, hash: "x" },
        },
      ],
    };
    const codes = validatePack(invalid).map((i) => i.code);
    expect(codes).toContain("invalid_pack_format");
    expect(codes).toContain("invalid_hash_format");
    expect(codes).toContain("invalid_side");
    expect(base.metadata.packFormat).toBe("packwiz:1.1.0");
  });
});

function serializeTomlModule(mod: PackwizMod): string {
  const base = readPack(dir);
  const files = writePackFiles({
    metadata: base.metadata,
    index: { hashFormat: "sha256", files: [{ file: modPath(mod.slug), hash: "", metafile: true }] },
    mods: [mod],
  });
  return files[modPath(mod.slug)]!;
}
