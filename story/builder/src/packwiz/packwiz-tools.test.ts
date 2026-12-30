import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { applyChangeSet } from "../changeset.js";
import { runTool } from "../registry.js";
import "../tools.js";
import "../tools/packwiz.js";
import { hashBytes, readPack, readPackwizSnapshot, validatePack } from "./pack.js";

let workdir: string;
let stateDir: string;
let projectDir: string;
const originalState = process.env.PROVIDENCE_BUILDER_STATE;

async function initProject(id = "packwiztest"): Promise<void> {
  projectDir = join(workdir, id);
  const res = await runTool("project.init", { id, dir: projectDir }, { cwd: workdir });
  expect(res.ok).toBe(true);
  if (!res.ok) return;
  const data = res.data as { changeSetId: string };
  expect(applyChangeSet(data.changeSetId).ok).toBe(true);
}

async function applyTool(name: string, input: Record<string, unknown>): Promise<Record<string, unknown>> {
  const res = await runTool(name, input, { cwd: workdir });
  expect(res.ok).toBe(true);
  if (!res.ok) throw new Error(res.error);
  const data = res.data as Record<string, unknown>;
  expect(data.noop).toBe(false);
  const changeSetId = data.changeSetId as string;
  const applied = applyChangeSet(changeSetId);
  expect(applied.ok).toBe(true);
  return data;
}

async function validateProject(): Promise<{ valid: boolean; issues: Array<{ code: string; path?: string }> }> {
  const res = await runTool("packwiz.validate", { project: projectDir }, { cwd: workdir });
  expect(res.ok).toBe(true);
  if (!res.ok) throw new Error(res.error);
  return res.data as { valid: boolean; issues: Array<{ code: string; path?: string }> };
}

beforeEach(() => {
  workdir = mkdtempSync(join(tmpdir(), "pvb-packwiz-work-"));
  stateDir = mkdtempSync(join(tmpdir(), "pvb-packwiz-state-"));
  process.env.PROVIDENCE_BUILDER_STATE = stateDir;
});

afterEach(() => {
  vi.unstubAllGlobals();
  if (originalState === undefined) delete process.env.PROVIDENCE_BUILDER_STATE;
  else process.env.PROVIDENCE_BUILDER_STATE = originalState;
  rmSync(workdir, { recursive: true, force: true });
  rmSync(stateDir, { recursive: true, force: true });
});

describe("packwiz tools: scaffold and list", () => {
  it("validates a freshly initialized project and lists pack metadata", async () => {
    await initProject();
    const validation = await validateProject();
    expect(validation.valid).toBe(true);
    expect(validation.issues).toEqual([]);

    const listed = await runTool("packwiz.list", { project: projectDir }, { cwd: workdir });
    expect(listed.ok).toBe(true);
    if (!listed.ok) return;
    const data = listed.data as {
      pack: { name: string; packFormat: string; minecraft: string };
      entries: unknown[];
      count: number;
    };
    expect(data.pack.name).toBe("Lanternwick");
    expect(data.pack.packFormat).toBe("packwiz:1.1.0");
    expect(data.pack.minecraft).toBe("1.21.1");
    expect(data.entries).toEqual([]);
    expect(data.count).toBe(0);
  });

  it("reports valid=false when pack.toml is missing", async () => {
    await initProject();
    rmSync(join(projectDir, "packwiz/pack.toml"));
    const validation = await validateProject();
    expect(validation.valid).toBe(false);
    expect(validation.issues.map((i) => i.code)).toContain("missing_pack_toml");
  });
});

describe("packwiz.add fromFile", () => {
  it("hashes a local fixture jar with sha512 by default and writes valid files", async () => {
    await initProject();
    const fixtures = join(workdir, "fixtures");
    mkdirSync(fixtures);
    const jarPath = join(fixtures, "harbor-tweaks.jar");
    const jarBytes = Buffer.from("PK\u0003\u0004 fake jar fixture bytes for hashing\n");
    writeFileSync(jarPath, jarBytes);

    const data = await applyTool("packwiz.add", {
      project: projectDir,
      fromFile: jarPath,
      url: "https://cdn.example/mods/harbor-tweaks.jar",
    });

    const expectedHash = hashBytes(jarBytes, "sha512");
    expect(data.slug).toBe("harbor-tweaks");
    const entry = data.entry as {
      slug: string;
      name: string;
      filename: string;
      side: string;
      download: { url: string; hashFormat: string; hash: string };
      updateSource: string | null;
    };
    expect(entry.slug).toBe("harbor-tweaks");
    expect(entry.name).toBe("harbor-tweaks");
    expect(entry.filename).toBe("harbor-tweaks.jar");
    expect(entry.side).toBe("both");
    expect(entry.download).toEqual({
      url: "https://cdn.example/mods/harbor-tweaks.jar",
      hashFormat: "sha512",
      hash: expectedHash,
    });
    expect(entry.updateSource).toBeNull();

    const modFile = readFileSync(join(projectDir, "packwiz/mods/harbor-tweaks.pw.toml"), "utf8");
    expect(modFile).toContain(`hash = "${expectedHash}"`);
    expect(modFile).toContain('hash-format = "sha512"');
    expect(modFile).toContain('side = "both"');

    const indexToml = readFileSync(join(projectDir, "packwiz/index.toml"), "utf8");
    expect(indexToml).toContain('file = "mods/harbor-tweaks.pw.toml"');
    expect(indexToml).toContain(`hash = "${hashBytes(modFile, "sha256")}"`);
    const packToml = readFileSync(join(projectDir, "packwiz/pack.toml"), "utf8");
    expect(packToml).toContain(`hash = "${hashBytes(indexToml, "sha256")}"`);

    const validation = await validateProject();
    expect(validation.valid).toBe(true);
    expect(validation.issues).toEqual([]);

    const listed = await runTool("packwiz.list", { project: projectDir }, { cwd: workdir });
    if (!listed.ok) throw new Error(listed.error);
    const listData = listed.data as { entries: Array<{ slug: string; filename: string }> };
    expect(listData.entries.map((e) => e.slug)).toEqual(["harbor-tweaks"]);

    // Re-adding the same slug or filename is rejected.
    const duplicate = await runTool(
      "packwiz.add",
      {
        project: projectDir,
        fromFile: jarPath,
        url: "https://cdn.example/mods/harbor-tweaks.jar",
      },
      { cwd: workdir },
    );
    expect(duplicate.ok).toBe(false);
  });

  it("supports sha256 hash format and requires a url", async () => {
    await initProject();
    const jarPath = join(workdir, "tiny.jar");
    writeFileSync(jarPath, Buffer.from("tiny"));
    const missingUrl = await runTool("packwiz.add", { project: projectDir, fromFile: jarPath }, { cwd: workdir });
    expect(missingUrl.ok).toBe(false);

    const data = await applyTool("packwiz.add", {
      project: projectDir,
      fromFile: jarPath,
      url: "https://cdn.example/tiny.jar",
      hashFormat: "sha256",
      slug: "tiny",
      name: "Tiny Mod",
      side: "server",
    });
    const entry = data.entry as { download: { hashFormat: string; hash: string }; side: string; name: string };
    expect(entry.download.hashFormat).toBe("sha256");
    expect(entry.download.hash).toBe(hashBytes(Buffer.from("tiny"), "sha256"));
    expect(entry.side).toBe("server");
    expect(entry.name).toBe("Tiny Mod");
    expect((await validateProject()).valid).toBe(true);
  });
});

describe("packwiz.add metadata", () => {
  it("writes an explicit complete entry with modrinth update metadata", async () => {
    await initProject();
    const hash = "a".repeat(128);
    const data = await applyTool("packwiz.add", {
      project: projectDir,
      metadata: {
        slug: "lithium",
        name: "Lithium",
        filename: "lithium-fabric-0.14.jar",
        side: "client",
        url: "https://cdn.example/lithium-fabric-0.14.jar",
        hashFormat: "sha512",
        hash,
        update: { modrinth: { modId: "gvQqBUqZ", version: "ver42" } },
      },
    });
    expect(data.slug).toBe("lithium");
    const entry = data.entry as {
      side: string;
      updateSource: string;
      update: { modrinth: { modId: string; version: string } };
    };
    expect(entry.side).toBe("client");
    expect(entry.updateSource).toBe("modrinth");
    expect(entry.update.modrinth).toEqual({ modId: "gvQqBUqZ", version: "ver42" });

    const modFile = readFileSync(join(projectDir, "packwiz/mods/lithium.pw.toml"), "utf8");
    expect(modFile).toContain('name = "Lithium"');
    expect(modFile).toContain('filename = "lithium-fabric-0.14.jar"');
    expect(modFile).toContain("[update.modrinth]");
    expect(modFile).toContain('mod-id = "gvQqBUqZ"');
    expect(modFile).toContain('version = "ver42"');
    expect(modFile).toContain("[download]");
    expect((await validateProject()).valid).toBe(true);
  });

  it("accepts a nested download block and curseforge metadata", async () => {
    await initProject();
    const data = await applyTool("packwiz.add", {
      project: projectDir,
      metadata: {
        name: "Curse Mod",
        filename: "curse-mod.jar",
        url: "https://cdn.example/curse-mod.jar",
        hash: "b".repeat(64),
        download: {
          url: "https://cdn.example/curse-mod.jar",
          hash: "b".repeat(64),
          hashFormat: "sha256",
        },
        update: { curseforge: { projectId: "12345", fileId: "67890" } },
      },
    });
    const entry = data.entry as {
      slug: string;
      updateSource: string;
      update: { curseforge: { projectId: string; fileId: string } };
    };
    expect(entry.slug).toBe("curse-mod");
    expect(entry.updateSource).toBe("curseforge");
    expect(entry.update.curseforge).toEqual({ projectId: "12345", fileId: "67890" });
    const modFile = readFileSync(join(projectDir, "packwiz/mods/curse-mod.pw.toml"), "utf8");
    expect(modFile).toContain("[update.curseforge]");
    expect(modFile).toContain('project-id = "12345"');
    expect((await validateProject()).valid).toBe(true);
  });

  it("rejects missing or conflicting sources", async () => {
    await initProject();
    const none = await runTool("packwiz.add", { project: projectDir }, { cwd: workdir });
    expect(none.ok).toBe(false);
    const both = await runTool(
      "packwiz.add",
      {
        project: projectDir,
        fromFile: "/nope.jar",
        url: "https://example.com/x.jar",
        modrinth: { versionId: "abc" },
      },
      { cwd: workdir },
    );
    expect(both.ok).toBe(false);
  });
});

describe("packwiz.add modrinth", () => {
  it("resolves the version via the Modrinth API using the primary file", async () => {
    await initProject();
    const sha512 = "c".repeat(128);
    const fetchMock = vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        id: "ver123",
        project_id: "AANobbMI",
        name: "Sodium 0.6.0",
        files: [
          {
            filename: "sodium-fabric-0.6.0.jar",
            url: "https://cdn.modrinth.com/data/sodium-fabric-0.6.0.jar",
            primary: false,
            hashes: { sha512: "b".repeat(128) },
          },
          {
            filename: "sodium-neoforge-0.6.0.jar",
            url: "https://cdn.modrinth.com/data/sodium-neoforge-0.6.0.jar",
            primary: true,
            hashes: { sha512 },
          },
        ],
      }),
    }));
    vi.stubGlobal("fetch", fetchMock);

    const data = await applyTool("packwiz.add", {
      project: projectDir,
      modrinth: { projectId: "AANobbMI", versionId: "ver123" },
      slug: "sodium",
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const calledUrl = String((fetchMock.mock.calls[0] as unknown[])[0]);
    expect(calledUrl).toBe("https://api.modrinth.com/v2/version/ver123");

    const entry = data.entry as {
      slug: string;
      filename: string;
      download: { url: string; hashFormat: string; hash: string };
      updateSource: string;
      update: { modrinth: { modId: string; version: string } };
    };
    expect(entry.slug).toBe("sodium");
    expect(entry.filename).toBe("sodium-neoforge-0.6.0.jar");
    expect(entry.download).toEqual({
      url: "https://cdn.modrinth.com/data/sodium-neoforge-0.6.0.jar",
      hashFormat: "sha512",
      hash: sha512,
    });
    expect(entry.updateSource).toBe("modrinth");
    expect(entry.update.modrinth).toEqual({ modId: "AANobbMI", version: "ver123" });

    const modFile = readFileSync(join(projectDir, "packwiz/mods/sodium.pw.toml"), "utf8");
    expect(modFile).toContain(`hash = "${sha512}"`);
    expect(modFile).toContain('mod-id = "AANobbMI"');
    expect(modFile).toContain('version = "ver123"');
    expect((await validateProject()).valid).toBe(true);
  });

  it("falls back to the project_id in the response and reports API errors", async () => {
    await initProject();
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({
        ok: true,
        status: 200,
        json: async () => ({
          project_id: "sodium",
          files: [{ filename: "sodium.jar", url: "https://cdn.modrinth.com/sodium.jar", hashes: { sha512: "d".repeat(128) } }],
        }),
      })),
    );
    const data = await applyTool("packwiz.add", {
      project: projectDir,
      modrinth: { versionId: "verABC" },
    });
    expect(data.slug).toBe("sodium");

    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({ ok: false, status: 404, json: async () => ({}) })),
    );
    const failed = await runTool(
      "packwiz.add",
      { project: projectDir, modrinth: { projectId: "missing", versionId: "nope" } },
      { cwd: workdir },
    );
    expect(failed.ok).toBe(false);
    if (!failed.ok) expect(failed.error).toContain("404");
  });
});

describe("packwiz.remove", () => {
  it("removes by slug or filename, deletes the metafile and updates hashes", async () => {
    await initProject();
    const addMod = async (slug: string, filename: string) => {
      await applyTool("packwiz.add", {
        project: projectDir,
        metadata: {
          slug,
          name: slug,
          filename,
          url: `https://cdn.example/${filename}`,
          hash: "e".repeat(64),
          hashFormat: "sha256",
        },
      });
    };
    await addMod("alpha", "alpha.jar");
    await addMod("beta", "beta.jar");

    const indexBefore = readFileSync(join(projectDir, "packwiz/index.toml"), "utf8");
    expect(indexBefore).toContain("mods/alpha.pw.toml");
    expect(indexBefore).toContain("mods/beta.pw.toml");

    const removed = await applyTool("packwiz.remove", { project: projectDir, slug: "alpha" });
    expect((removed.removed as { slug: string }).slug).toBe("alpha");
    expect(existsSync(join(projectDir, "packwiz/mods/alpha.pw.toml"))).toBe(false);
    expect(existsSync(join(projectDir, "packwiz/mods/beta.pw.toml"))).toBe(true);

    const indexAfter = readFileSync(join(projectDir, "packwiz/index.toml"), "utf8");
    expect(indexAfter).not.toContain("mods/alpha.pw.toml");
    expect(indexAfter).toContain("mods/beta.pw.toml");
    const packAfter = readFileSync(join(projectDir, "packwiz/pack.toml"), "utf8");
    expect(packAfter).toContain(`hash = "${hashBytes(indexAfter, "sha256")}"`);

    // The remaining index entry hash matches beta's metafile content.
    const betaContent = readFileSync(join(projectDir, "packwiz/mods/beta.pw.toml"), "utf8");
    expect(indexAfter).toContain(`hash = "${hashBytes(betaContent, "sha256")}"`);

    expect((await validateProject()).valid).toBe(true);

    // Remove by filename.
    const byName = await runTool(
      "packwiz.remove",
      { project: projectDir, filename: "beta.jar" },
      { cwd: workdir },
    );
    expect(byName.ok).toBe(true);
    if (!byName.ok) return;
    expect(applyChangeSet((byName.data as { changeSetId: string }).changeSetId).ok).toBe(true);
    expect(existsSync(join(projectDir, "packwiz/mods/beta.pw.toml"))).toBe(false);
    const indexEmpty = readFileSync(join(projectDir, "packwiz/index.toml"), "utf8");
    expect(indexEmpty).not.toContain("[[files]]");
    expect((await validateProject()).valid).toBe(true);

    const missing = await runTool("packwiz.remove", { project: projectDir, slug: "ghost" }, { cwd: workdir });
    expect(missing.ok).toBe(false);
  });
});

describe("packwiz.validate against disk", () => {
  it("flags tampered metafile hashes and pack hashes", async () => {
    await initProject();
    await applyTool("packwiz.add", {
      project: projectDir,
      metadata: {
        slug: "alpha",
        name: "Alpha",
        filename: "alpha.jar",
        url: "https://cdn.example/alpha.jar",
        hash: "f".repeat(64),
        hashFormat: "sha256",
      },
    });
    expect((await validateProject()).valid).toBe(true);

    const modPathAbs = join(projectDir, "packwiz/mods/alpha.pw.toml");
    const original = readFileSync(modPathAbs, "utf8");
    writeFileSync(modPathAbs, original.replace('name = "Alpha"', 'name = "Tampered"'));
    let result = await validateProject();
    expect(result.valid).toBe(false);
    expect(result.issues.some((i) => i.code === "hash_mismatch")).toBe(true);

    writeFileSync(modPathAbs, original);
    expect((await validateProject()).valid).toBe(true);

    const packPathAbs = join(projectDir, "packwiz/pack.toml");
    const packOriginal = readFileSync(packPathAbs, "utf8");
    writeFileSync(packPathAbs, packOriginal.replace(/^hash = ".*"$/m, `hash = "${"0".repeat(64)}"`));
    result = await validateProject();
    expect(result.valid).toBe(false);
    expect(result.issues.some((i) => i.code === "hash_mismatch" && i.path === "pack.toml")).toBe(true);
    writeFileSync(packPathAbs, packOriginal);
    expect((await validateProject()).valid).toBe(true);
  });

  it("flags forbidden config/kubejs/resourcepacks entries on disk and in the index", async () => {
    await initProject();
    mkdirSync(join(projectDir, "packwiz/config"), { recursive: true });
    writeFileSync(join(projectDir, "packwiz/config/example.toml"), "enabled = true\n");
    let result = await validateProject();
    expect(result.valid).toBe(false);
    expect(
      result.issues.some(
        (i) => i.code === "forbidden_non_mod_entry" && i.path === "config/example.toml",
      ),
    ).toBe(true);
    rmSync(join(projectDir, "packwiz/config"), { recursive: true, force: true });

    // Put a kubejs entry in index.toml and update pack.toml's index hash so
    // only the forbidden-entry rule is violated.
    const indexPath = join(projectDir, "packwiz/index.toml");
    const indexContent = `${readFileSync(indexPath, "utf8")}\n[[files]]\nfile = "kubejs/server_scripts/foo.js"\nhash = "${"1".repeat(64)}"\nmetafile = false\n`;
    writeFileSync(indexPath, indexContent);
    const packPath = join(projectDir, "packwiz/pack.toml");
    writeFileSync(
      packPath,
      readFileSync(packPath, "utf8").replace(/^hash = ".*"$/m, `hash = "${hashBytes(indexContent, "sha256")}"`),
    );
    result = await validateProject();
    expect(result.valid).toBe(false);
    expect(
      result.issues.some(
        (i) => i.code === "forbidden_non_mod_entry" && i.path === "kubejs/server_scripts/foo.js",
      ),
    ).toBe(true);

    const pack = readPack(join(projectDir, "packwiz"));
    expect(validatePack(pack, readPackwizSnapshot(join(projectDir, "packwiz"))).length).toBeGreaterThan(0);
  });
});

describe("packwiz.diff-instance", () => {
  it("compares pack mod filenames with the dev instance mods directory", async () => {
    await initProject();
    const addMod = async (slug: string, filename: string) => {
      await applyTool("packwiz.add", {
        project: projectDir,
        metadata: {
          slug,
          name: slug,
          filename,
          url: `https://cdn.example/${filename}`,
          hash: "2".repeat(64),
          hashFormat: "sha256",
        },
      });
    };
    await addMod("alpha", "alpha.jar");
    await addMod("beta", "beta.jar");

    const instanceMods = join(workdir, "dev-instance/mods");
    mkdirSync(instanceMods, { recursive: true });
    writeFileSync(join(instanceMods, "alpha.jar"), "jar");
    writeFileSync(join(instanceMods, "extra.jar"), "jar");

    const res = await runTool(
      "packwiz.diff-instance",
      { project: projectDir, modsDir: instanceMods },
      { cwd: workdir },
    );
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    const data = res.data as {
      exists: boolean;
      matched: string[];
      missingInInstance: string[];
      extraInInstance: string[];
    };
    expect(data.exists).toBe(true);
    expect(data.matched).toEqual(["alpha.jar"]);
    expect(data.missingInInstance).toEqual(["beta.jar"]);
    expect(data.extraInInstance).toEqual(["extra.jar"]);
  });

  it("uses the configured dev mods directory and handles a missing directory", async () => {
    await initProject();
    await applyTool("packwiz.add", {
      project: projectDir,
      metadata: {
        slug: "alpha",
        name: "alpha",
        filename: "alpha.jar",
        url: "https://cdn.example/alpha.jar",
        hash: "3".repeat(64),
        hashFormat: "sha256",
      },
    });

    const instanceMods = join(workdir, "configured-mods");
    mkdirSync(instanceMods, { recursive: true });
    writeFileSync(join(instanceMods, "alpha.jar"), "jar");
    writeFileSync(
      join(projectDir, "builder.yaml"),
      `schema: 1\ndev:\n  modsDir: ${JSON.stringify(instanceMods)}\n`,
    );

    const configured = await runTool("packwiz.diff-instance", { project: projectDir }, { cwd: workdir });
    expect(configured.ok).toBe(true);
    if (!configured.ok) return;
    const configuredData = configured.data as { modsDir: string; matched: string[]; exists: boolean };
    expect(configuredData.modsDir).toBe(instanceMods);
    expect(configuredData.exists).toBe(true);
    expect(configuredData.matched).toEqual(["alpha.jar"]);

    const missingDir = join(workdir, "does-not-exist");
    const missing = await runTool(
      "packwiz.diff-instance",
      { project: projectDir, modsDir: missingDir },
      { cwd: workdir },
    );
    expect(missing.ok).toBe(true);
    if (!missing.ok) return;
    const missingData = missing.data as {
      exists: boolean;
      matched: string[];
      missingInInstance: string[];
      extraInInstance: string[];
    };
    expect(missingData.exists).toBe(false);
    expect(missingData.matched).toEqual([]);
    expect(missingData.missingInInstance).toEqual(["alpha.jar"]);
    expect(missingData.extraInInstance).toEqual([]);
  });
});
