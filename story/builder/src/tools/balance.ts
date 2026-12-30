import { resolve } from "node:path";
import { z } from "zod";
import { StoryPackSchema } from "@providence/story/schema/story-pack";
import { validateStoryPack } from "@providence/story/validator/validate-pack";
import { analyzeBalance } from "../balance/engine.js";
import { loadBalanceInputs } from "../balance/inputs.js";
import { proposeChangeSet } from "../changeset.js";
import { applyEditOps, firstPathKey, type EditOp } from "../path.js";
import { loadProject, packFileContents, PACK_FILES, type PackFileKey } from "../project.js";
import { ProjectRefInput, registerTool, type ToolContext, type ToolResult } from "../registry.js";

const TOP_LEVEL_SECTIONS = new Set<string>(Object.keys(PACK_FILES));

registerTool({
  name: "balance.report",
  description:
    "Read-only full balance pass: economy/pricing, pacing, trainer scaling, loot/drop rates and spawn densities. Returns findings and proposed numeric diffs with stable IDs; nothing is written.",
  readOnly: true,
  input: ProjectRefInput,
  handler: (input, ctx: ToolContext): ToolResult => {
    try {
      const projectDir = input.project ? resolve(ctx.cwd, input.project) : ctx.cwd;
      const project = loadProject(projectDir);
      const inputs = loadBalanceInputs(project);
      const report = analyzeBalance(inputs);
      return { ok: true, data: report };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  },
});

registerTool({
  name: "balance.apply",
  description:
    "Explicitly select balance report proposals (all when ids omitted), validate the edited pack and propose a hash-checked change set for the touched section files only. Never writes directly.",
  readOnly: false,
  input: ProjectRefInput.extend({
    ids: z.array(z.string().min(1)).optional(),
  }),
  handler: (input, ctx: ToolContext): ToolResult => {
    const projectDir = input.project ? resolve(ctx.cwd, input.project) : ctx.cwd;
    let project;
    try {
      project = loadProject(projectDir);
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }

    const report = analyzeBalance(loadBalanceInputs(project));
    const selected = [] as typeof report.proposals;
    if (input.ids) {
      const missing: string[] = [];
      const seen = new Set<string>();
      for (const id of input.ids) {
        if (seen.has(id)) continue;
        seen.add(id);
        const proposal = report.proposals.find((p) => p.id === id);
        if (!proposal) missing.push(id);
        else selected.push(proposal);
      }
      if (missing.length > 0) {
        return {
          ok: false,
          error: `Unknown or stale balance proposal id(s): ${missing.join(", ")}`,
          details: { missing, available: report.proposals.map((p) => p.id) },
        };
      }
    } else {
      selected.push(...report.proposals);
    }

    // Stable ordering for deterministic change sets regardless of input id order.
    const reportOrder = new Map(report.proposals.map((proposal, index) => [proposal.id, index]));
    selected.sort((a, b) => (reportOrder.get(a.id) ?? 0) - (reportOrder.get(b.id) ?? 0));

    if (selected.length === 0) {
      const summary = proposeChangeSet({
        root: project.root,
        description: "balance.apply (no proposals)",
        mutations: [],
        metadata: { tool: "balance.apply", packId: project.pack.manifest.id, proposalIds: [] },
      });
      return {
        ok: true,
        data: {
          ...summary,
          packId: project.pack.manifest.id,
          appliedProposalIds: [] as string[],
          proposalCount: 0,
        },
      };
    }

    const sections = new Set<PackFileKey>();
    for (const proposal of selected) {
      let key: string;
      try {
        key = firstPathKey(proposal.path);
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
      if (!TOP_LEVEL_SECTIONS.has(key)) {
        return {
          ok: false,
          error: `Balance proposal ${proposal.id} targets unknown pack section '${key}'`,
        };
      }
      sections.add(key as PackFileKey);
    }

    let edited;
    try {
      const ops: EditOp[] = selected.map((proposal) => ({
        op: "set",
        path: proposal.path,
        value: proposal.proposed,
      }));
      const candidate = applyEditOps(project.pack as unknown, ops);
      const parsed = StoryPackSchema.safeParse(candidate);
      if (!parsed.success) {
        return {
          ok: false,
          error: "Balance edits failed schema validation; nothing was proposed",
          details: parsed.error.issues.map((issue) => ({
            path: issue.path.join("."),
            message: issue.message,
          })),
        };
      }
      edited = parsed.data;
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }

    const validation = validateStoryPack(edited);
    if (!validation.valid) {
      return {
        ok: false,
        error: "Balance edits failed story validation; nothing was proposed",
        details: validation,
      };
    }

    const contents = packFileContents(edited);
    const mutations = [...sections]
      .sort()
      .map((section) => {
        const file = PACK_FILES[section];
        const content = contents[file];
        return { path: file, content: content === undefined ? null : content };
      });

    const proposalIds = selected.map((p) => p.id);
    const summary = proposeChangeSet({
      root: project.root,
      description: `balance.apply (${proposalIds.length} proposal${proposalIds.length === 1 ? "" : "s"})`,
      mutations,
      metadata: {
        tool: "balance.apply",
        packId: edited.manifest.id,
        proposalIds,
        sections: [...sections].sort(),
      },
    });

    return {
      ok: true,
      data: {
        ...summary,
        packId: edited.manifest.id,
        validation,
        appliedProposalIds: proposalIds,
        proposalCount: proposalIds.length,
      },
    };
  },
});
