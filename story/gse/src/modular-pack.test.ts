import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { stringify as stringifyYaml } from "yaml";
import { afterEach, describe, expect, it } from "vitest";
import { loadStoryPack } from "./schema/story-pack.js";
import { validateStoryPack } from "./validator/validate-pack.js";

const wayhousePath = resolve(import.meta.dirname, "../../packs/wayhouse.yaml");
const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("modular story pack loading", () => {
  it("loads a modular directory with leads.yaml and matches the single-file pack", () => {
    const single = loadStoryPack(wayhousePath);
    const dir = mkdtempSync(join(tmpdir(), "gse-modular-"));
    tempDirs.push(dir);
    writeFileSync(join(dir, "manifest.yaml"), stringifyYaml(single.manifest));
    writeFileSync(join(dir, "bounds.yaml"), stringifyYaml(single.bounds));
    writeFileSync(join(dir, "zones.yaml"), stringifyYaml(single.zones));
    writeFileSync(join(dir, "cast.yaml"), stringifyYaml(single.cast));
    writeFileSync(join(dir, "leads.yaml"), stringifyYaml(single.leads));
    writeFileSync(join(dir, "plot.yaml"), stringifyYaml(single.plot));
    if (single.map) writeFileSync(join(dir, "map.yaml"), stringifyYaml(single.map));
    if (single.shops) writeFileSync(join(dir, "shops.yaml"), stringifyYaml(single.shops));
    if (single.recipes) writeFileSync(join(dir, "recipes.yaml"), stringifyYaml(single.recipes));
    if (single.extensions) {
      writeFileSync(join(dir, "extensions.yaml"), stringifyYaml(single.extensions));
    }

    const modular = loadStoryPack(dir);
    expect(modular).toEqual(single);
    expect(modular.leads.length).toBeGreaterThan(0);
    expect(validateStoryPack(modular)).toEqual(validateStoryPack(single));
  });

  it("accepts leads wrapped in a { leads: [...] } object file", () => {
    const single = loadStoryPack(wayhousePath);
    const dir = mkdtempSync(join(tmpdir(), "gse-modular-"));
    tempDirs.push(dir);
    writeFileSync(join(dir, "manifest.yaml"), stringifyYaml(single.manifest));
    writeFileSync(join(dir, "bounds.yaml"), stringifyYaml(single.bounds));
    writeFileSync(join(dir, "zones.yaml"), stringifyYaml(single.zones));
    writeFileSync(join(dir, "cast.yaml"), stringifyYaml(single.cast));
    writeFileSync(join(dir, "leads.yaml"), stringifyYaml({ leads: single.leads }));
    writeFileSync(join(dir, "plot.yaml"), stringifyYaml(single.plot));

    expect(loadStoryPack(dir).leads).toEqual(single.leads);
  });
});
