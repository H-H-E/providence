import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  applyChangeSet,
  listPendingChangeSets,
  loadPendingChangeSet,
  proposeChangeSet,
} from "./changeset.js";

let root: string;
let stateDir: string;
const originalState = process.env.PROVIDENCE_BUILDER_STATE;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "pvb-root-"));
  stateDir = mkdtempSync(join(tmpdir(), "pvb-state-"));
  process.env.PROVIDENCE_BUILDER_STATE = stateDir;
});

afterEach(() => {
  if (originalState === undefined) delete process.env.PROVIDENCE_BUILDER_STATE;
  else process.env.PROVIDENCE_BUILDER_STATE = originalState;
  rmSync(root, { recursive: true, force: true });
  rmSync(stateDir, { recursive: true, force: true });
});

describe("change sets", () => {
  it("proposes creates, applies atomically, and clears the pending entry", () => {
    const summary = proposeChangeSet({
      root,
      description: "create files",
      mutations: [
        { path: "a.txt", content: "hello\n" },
        { path: "nested/b.txt", content: "world\n" },
      ],
    });
    expect(summary.noop).toBe(false);
    expect(summary.changeSetId).toMatch(/^cs_/);
    expect(summary.files.map((f) => f.action)).toEqual(["create", "create"]);
    expect(summary.files[0]!.diff).toContain("+hello");
    expect(existsSync(join(root, "a.txt"))).toBe(false);

    const applied = applyChangeSet(summary.changeSetId!);
    expect(applied.ok).toBe(true);
    expect(readFileSync(join(root, "a.txt"), "utf8")).toBe("hello\n");
    expect(readFileSync(join(root, "nested/b.txt"), "utf8")).toBe("world\n");
    expect(loadPendingChangeSet(summary.changeSetId!)).toBeNull();
    expect(applyChangeSet(summary.changeSetId!).ok).toBe(false);
  });

  it("updates and deletes with diffs", () => {
    writeFileSync(join(root, "a.txt"), "one\ntwo\n");
    writeFileSync(join(root, "gone.txt"), "bye\n");
    const summary = proposeChangeSet({
      root,
      description: "edit",
      mutations: [
        { path: "a.txt", content: "one\nthree\n" },
        { path: "gone.txt", content: null },
      ],
    });
    const actions = Object.fromEntries(summary.files.map((f) => [f.path, f.action]));
    expect(actions).toEqual({ "a.txt": "update", "gone.txt": "delete" });
    const diff = summary.files.find((f) => f.path === "a.txt")!.diff;
    expect(diff).toContain("-two");
    expect(diff).toContain("+three");

    const applied = applyChangeSet(summary.changeSetId!);
    expect(applied.ok).toBe(true);
    expect(readFileSync(join(root, "a.txt"), "utf8")).toBe("one\nthree\n");
    expect(existsSync(join(root, "gone.txt"))).toBe(false);
  });

  it("rejects stale writes without touching disk", () => {
    writeFileSync(join(root, "a.txt"), "original\n");
    const summary = proposeChangeSet({
      root,
      description: "edit",
      mutations: [{ path: "a.txt", content: "replacement\n" }],
    });
    writeFileSync(join(root, "a.txt"), "changed externally\n");
    const result = applyChangeSet(summary.changeSetId!);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toContain("stale");
      expect(result.details?.conflicts[0]?.path).toBe("a.txt");
    }
    expect(readFileSync(join(root, "a.txt"), "utf8")).toBe("changed externally\n");
    expect(loadPendingChangeSet(summary.changeSetId!)).not.toBeNull();
  });

  it("fails apply when a file to create appeared after proposal", () => {
    const summary = proposeChangeSet({
      root,
      description: "create",
      mutations: [{ path: "new.txt", content: "mine\n" }],
    });
    writeFileSync(join(root, "new.txt"), "theirs\n");
    const result = applyChangeSet(summary.changeSetId!);
    expect(result.ok).toBe(false);
    expect(readFileSync(join(root, "new.txt"), "utf8")).toBe("theirs\n");
  });

  it("reports a no-op when contents are unchanged", () => {
    writeFileSync(join(root, "a.txt"), "same\n");
    const summary = proposeChangeSet({
      root,
      description: "no change",
      mutations: [{ path: "a.txt", content: "same\n" }],
    });
    expect(summary.noop).toBe(true);
    expect(summary.changeSetId).toBeNull();
    expect(summary.files).toEqual([]);
  });

  it("rejects path escapes", () => {
    expect(() =>
      proposeChangeSet({
        root,
        description: "escape",
        mutations: [{ path: "../outside.txt", content: "x" }],
      }),
    ).toThrow(/escapes/);
    expect(() =>
      proposeChangeSet({
        root,
        description: "absolute",
        mutations: [{ path: "/tmp/outside.txt", content: "x" }],
      }),
    ).toThrow(/relative/);
  });

  it("lists pending change sets filtered by root", () => {
    mkdirSync(join(root, "sub"), { recursive: true });
    const a = proposeChangeSet({ root, description: "a", mutations: [{ path: "x", content: "x" }] });
    const other = mkdtempSync(join(tmpdir(), "pvb-other-"));
    try {
      proposeChangeSet({ root: other, description: "b", mutations: [{ path: "y", content: "y" }] });
      const listed = listPendingChangeSets(root);
      expect(listed.map((c) => c.changeSetId)).toEqual([a.changeSetId]);
    } finally {
      rmSync(other, { recursive: true, force: true });
    }
  });
});
