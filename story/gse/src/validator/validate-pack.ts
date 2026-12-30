import {
  loadStoryPack,
  type ActionSpec,
  type DeclaredVar,
  type PlotNode,
  type StoryPack,
  type StateDelta,
} from "../schema/story-pack.js";
import { isCapabilityAllowed } from "../engine/patterns.js";
import { emitterAllowed, getCapabilityPolicy } from "../engine/capability-policy.js";

export interface ValidationIssue {
  severity: "error" | "warning";
  code: string;
  message: string;
  location?: string;
}

export interface ValidationReport {
  valid: boolean;
  packId?: string;
  version?: string;
  nodeCount: number;
  endingCount: number;
  zoneCount: number;
  castCount: number;
  errors: ValidationIssue[];
  warnings: ValidationIssue[];
}

function validateNpcEngageAction(
  action: ActionSpec,
  castIds: Set<string>,
  location: string,
  errors: ValidationIssue[],
): void {
  if (action.capability !== "core:npc_engage") return;
  const actorId = action.params.actorId;
  if (typeof actorId !== "string" || !castIds.has(actorId)) {
    errors.push({
      severity: "error",
      code: "UNKNOWN_ENGAGE_ACTOR",
      location,
      message: `Action 'core:npc_engage' requires params.actorId to reference a cast member.`,
    });
  }
  if (action.target === "none") {
    errors.push({
      severity: "error",
      code: "ENGAGE_TARGET_MISSING",
      location,
      message: `Action 'core:npc_engage' needs a player target ('actor' or 'all_players').`,
    });
  }
}

function checkStateDelta(
  delta: StateDelta,
  pack: StoryPack,
  location: string,
  errors: ValidationIssue[],
): void {
  if (delta.key.startsWith("canon.")) {
    errors.push({
      severity: "error",
      code: "CANON_MUTATION",
      location,
      message: `Static delta attempts to mutate immutable canon key '${delta.key}'.`,
    });
    return;
  }
  const declared = pack.bounds.statePolicy.declared[delta.key];
  if (declared) {
    if (declared.immutable) {
      errors.push({
        severity: "error",
        code: "IMMUTABLE_STATE_MUTATION",
        location,
        message: `Static delta mutates immutable declared key '${delta.key}'.`,
      });
    }
    if (declared.scope !== delta.scope) {
      errors.push({
        severity: "error",
        code: "STATE_SCOPE_MISMATCH",
        location,
        message: `Key '${delta.key}' has scope '${declared.scope}', delta uses '${delta.scope}'.`,
      });
    }
    if (declared.type === "boolean" && typeof delta.value !== "boolean") {
      errors.push({
        severity: "error",
        code: "STATE_TYPE_MISMATCH",
        location,
        message: `Key '${delta.key}' expects boolean, got ${typeof delta.value}.`,
      });
    } else if (declared.type === "number") {
      if (typeof delta.value !== "number") {
        errors.push({
          severity: "error",
          code: "STATE_TYPE_MISMATCH",
          location,
          message: `Key '${delta.key}' expects number, got ${typeof delta.value}.`,
        });
      } else if (delta.op === "set") {
        if (declared.min !== undefined && delta.value < declared.min) {
          errors.push({
            severity: "error",
            code: "STATE_OUT_OF_RANGE",
            location,
            message: `Key '${delta.key}' value ${delta.value} < min ${declared.min}.`,
          });
        }
        if (declared.max !== undefined && delta.value > declared.max) {
          errors.push({
            severity: "error",
            code: "STATE_OUT_OF_RANGE",
            location,
            message: `Key '${delta.key}' value ${delta.value} > max ${declared.max}.`,
          });
        }
      }
    } else if (declared.type === "enum") {
      if (typeof delta.value !== "string" || !declared.values?.includes(delta.value)) {
        errors.push({
          severity: "error",
          code: "STATE_INVALID_ENUM",
          location,
          message: `Key '${delta.key}' value '${String(delta.value)}' not in enum [${declared.values?.join(", ") ?? ""}].`,
        });
      }
    }
    return;
  }

  const emergent = pack.bounds.statePolicy.emergent;
  if (emergent.enabled && delta.key.startsWith(emergent.namespacePrefix)) {
    return;
  }
  errors.push({
    severity: "error",
    code: "UNDECLARED_STATE_KEY",
    location,
    message: `State key '${delta.key}' is neither declared nor in '${emergent.namespacePrefix}' namespace.`,
  });
}

function bindingLiteralMatches(declared: DeclaredVar, value: unknown): boolean {
  if (value === undefined) return declared.type === "boolean";
  switch (declared.type) {
    case "boolean":
      return typeof value === "boolean";
    case "number":
      return typeof value === "number" && Number.isFinite(value);
    case "string":
      return typeof value === "string";
    case "enum":
      return typeof value === "string" && Boolean(declared.values?.includes(value));
  }
}

export function validateStoryPack(pack: StoryPack): ValidationReport {
  const errors: ValidationIssue[] = [];
  const warnings: ValidationIssue[] = [];
  const { allowlist, denylist } = pack.bounds.capabilities;

  const zoneIds = new Set<string>();
  for (const z of pack.zones) {
    if (zoneIds.has(z.id)) {
      errors.push({ severity: "error", code: "DUPLICATE_ZONE", location: z.id, message: `Duplicate zone id '${z.id}'.` });
    }
    zoneIds.add(z.id);
    if (z.stagingHint.kind === "biome" && !z.stagingHint.biome) {
      warnings.push({
        severity: "warning",
        code: "BIOME_HINT_MISSING",
        location: z.id,
        message: `Zone '${z.id}' uses stagingHint.kind='biome' without specifying 'biome'.`,
      });
    }
    if (z.shape?.kind === "box") {
      if (z.shape.minX > z.shape.maxX || z.shape.minY > z.shape.maxY || z.shape.minZ > z.shape.maxZ) {
        errors.push({
          severity: "error",
          code: "INVALID_ZONE_BOX",
          location: `zones.${z.id}.shape`,
          message: `Zone '${z.id}' box shape must satisfy minX<=maxX, minY<=maxY, minZ<=maxZ.`,
        });
      }
    }
  }

  // Validate map settings references and Cobblemon spawn level bounds
  if (pack.map) {
    for (const rule of pack.map.npcSpawning.zoneRules) {
      if (!zoneIds.has(rule.zoneId)) {
        errors.push({
          severity: "error",
          code: "UNKNOWN_MAP_ZONE_REF",
          location: `map.npcSpawning.zoneRules.${rule.zoneId}`,
          message: `NPC spawn rule references unknown zoneId '${rule.zoneId}'.`,
        });
      }
    }
    const maxAllowedLevel = pack.bounds.capabilities.budgets.maxPokemonLevel;
    for (const rule of pack.map.cobblemonSpawning.zoneRules) {
      if (!zoneIds.has(rule.zoneId)) {
        errors.push({
          severity: "error",
          code: "UNKNOWN_MAP_ZONE_REF",
          location: `map.cobblemonSpawning.zoneRules.${rule.zoneId}`,
          message: `Cobblemon spawn rule references unknown zoneId '${rule.zoneId}'.`,
        });
      }
      if (rule.levelMin !== undefined && rule.levelMax !== undefined && rule.levelMin > rule.levelMax) {
        errors.push({
          severity: "error",
          code: "INVALID_LEVEL_RANGE",
          location: `map.cobblemonSpawning.zoneRules.${rule.zoneId}`,
          message: `Cobblemon zone rule '${rule.zoneId}' has levelMin (${rule.levelMin}) > levelMax (${rule.levelMax}).`,
        });
      }
      if (rule.levelMax !== undefined && rule.levelMax > maxAllowedLevel) {
        errors.push({
          severity: "error",
          code: "SPAWN_LEVEL_CAP",
          location: `map.cobblemonSpawning.zoneRules.${rule.zoneId}`,
          message: `Cobblemon zone rule '${rule.zoneId}' levelMax (${rule.levelMax}) exceeds maxPokemonLevel (${maxAllowedLevel}).`,
        });
      }
    }
  }

  const castIds = new Set<string>();
  for (const c of pack.cast) {
    if (castIds.has(c.id)) {
      errors.push({ severity: "error", code: "DUPLICATE_CAST", location: c.id, message: `Duplicate cast id '${c.id}'.` });
    }
    castIds.add(c.id);
    if (!zoneIds.has(c.homeZoneId)) {
      errors.push({
        severity: "error",
        code: "UNKNOWN_ZONE_REF",
        location: `cast.${c.id}`,
        message: `Cast member '${c.id}' references unknown homeZoneId '${c.homeZoneId}'.`,
      });
    }
    if (c.trainerProfile) {
      for (const slot of c.trainerProfile.roster) {
        if (slot.level !== undefined && slot.level > pack.bounds.capabilities.budgets.maxPokemonLevel) {
          errors.push({
            severity: "error",
            code: "ROSTER_LEVEL_CAP",
            location: `cast.${c.id}`,
            message: `Trainer '${c.id}' roster species '${slot.species}' level ${slot.level} exceeds maxPokemonLevel ${pack.bounds.capabilities.budgets.maxPokemonLevel}.`,
          });
        }
      }
    }
    if (c.capabilities === undefined) {
      warnings.push({
        severity: "warning",
        code: "CAPABILITY_ALLOWLIST_OMITTED",
        location: `cast.${c.id}.capabilities`,
        message: `Cast member '${c.id}' omits explicit capabilities; legacy allow behavior applies. Add capabilities for least-privilege NPC actions.`,
      });
    } else {
      const assigned = new Set(c.capabilities);
      for (const capabilityId of c.capabilities) {
        const location = `cast.${c.id}.capabilities`;
        const policy = getCapabilityPolicy(capabilityId);
        if (!policy) {
          errors.push({
            severity: "error",
            code: "UNKNOWN_CAPABILITY",
            location,
            message: `Cast member '${c.id}' assigns unknown capability '${capabilityId}'.`,
          });
          continue;
        }
        if (!emitterAllowed(policy, "micro")) {
          errors.push({
            severity: "error",
            code: "CAPABILITY_EMITTER_DISALLOWED",
            location,
            message: `Cast member '${c.id}' assigns '${capabilityId}' which the micro emitter may not use.`,
          });
        } else if (!isCapabilityAllowed(capabilityId, allowlist, denylist)) {
          errors.push({
            severity: "error",
            code: "CAPABILITY_EMITTER_DISALLOWED",
            location,
            message: `Cast member '${c.id}' assigns '${capabilityId}' which bounds.capabilities disallows.`,
          });
        }
        for (const setup of policy.setup ?? []) {
          if (setup === "cast.shopId" && !c.shopId) {
            errors.push({
              severity: "error",
              code: "CAPABILITY_SETUP_MISSING",
              location,
              message: `Cast member '${c.id}' assigns '${capabilityId}' but is missing cast.shopId.`,
            });
          }
          if (setup === "cast.trainerProfile" && !c.trainerProfile) {
            errors.push({
              severity: "error",
              code: "CAPABILITY_SETUP_MISSING",
              location,
              message: `Cast member '${c.id}' assigns '${capabilityId}' but is missing cast.trainerProfile.`,
            });
          }
        }
      }
      // CAPABILITY_NOT_ASSIGNED_TO_CAST: when a cast member has an explicit
      // allowlist, remind authors of the capabilities implied by its configured
      // shop/trainer hooks so those hooks stay usable (an omission is a warning,
      // not an error, because an author may deliberately keep an NPC non-interactive).
      if (c.shopId && !assigned.has("shop:open_shop")) {
        warnings.push({
          severity: "warning",
          code: "CAPABILITY_NOT_ASSIGNED_TO_CAST",
          location: `cast.${c.id}.capabilities`,
          message: `Cast member '${c.id}' runs shop '${c.shopId}' but does not assign 'shop:open_shop'.`,
        });
      }
      if (c.trainerProfile && !assigned.has("cobblemon:start_trainer_battle")) {
        warnings.push({
          severity: "warning",
          code: "CAPABILITY_NOT_ASSIGNED_TO_CAST",
          location: `cast.${c.id}.capabilities`,
          message: `Cast member '${c.id}' defines a trainerProfile but does not assign 'cobblemon:start_trainer_battle'.`,
        });
      }
    }
  }

  // Validate shop catalog and cast shopId links
  const shopIds = new Set<string>();
  if (pack.shops) {
    for (const shop of pack.shops.shops) {
      if (shopIds.has(shop.id)) {
        errors.push({
          severity: "error",
          code: "DUPLICATE_SHOP",
          location: `shops.${shop.id}`,
          message: `Duplicate shop id '${shop.id}'.`,
        });
      }
      shopIds.add(shop.id);
      if (shop.npcActorId && !castIds.has(shop.npcActorId)) {
        errors.push({
          severity: "error",
          code: "UNKNOWN_SHOP_NPC",
          location: `shops.${shop.id}.npcActorId`,
          message: `Shop '${shop.id}' references unknown npcActorId '${shop.npcActorId}'.`,
        });
      }
      const itemIds = new Set<string>();
      for (const item of shop.items) {
        if (itemIds.has(item.id)) {
          errors.push({
            severity: "error",
            code: "DUPLICATE_SHOP_ITEM",
            location: `shops.${shop.id}.${item.id}`,
            message: `Duplicate shop item id '${item.id}' in shop '${shop.id}'.`,
          });
        }
        itemIds.add(item.id);
        if (!/^[a-z0-9_.-]+:[a-z0-9_/.-]+$/.test(item.itemId)) {
          errors.push({
            severity: "error",
            code: "INVALID_ITEM_ID",
            location: `shops.${shop.id}.${item.id}`,
            message: `Shop item '${item.id}' has invalid resource location '${item.itemId}'.`,
          });
        }
        if (item.sellPrice !== undefined && item.sellPrice > item.buyPrice) {
          warnings.push({
            severity: "warning",
            code: "SHOP_ARBITRAGE_WARNING",
            location: `shops.${shop.id}.${item.id}`,
            message: `Shop item '${item.id}' sellPrice (${item.sellPrice}) exceeds buyPrice (${item.buyPrice}).`,
          });
        }
      }
    }
  }
  // Validate builder recipes (single-file `recipes:` block or modular recipes.yaml)
  if (pack.recipes) {
    const RECIPE_ITEM_RE = /^[a-z0-9_.-]+:[a-z0-9_/.-]+$/;
    const RECIPE_ID_RE = /^[a-z0-9_-]+$/;
    const declaredStages = new Set(pack.recipes.stages ?? []);
    const recipeIds = new Set<string>();
    const checkRecipeItem = (value: unknown, location: string, label: string): void => {
      if (typeof value !== "string" || !RECIPE_ITEM_RE.test(value)) {
        errors.push({
          severity: "error",
          code: "RECIPE_INVALID",
          location,
          message: `Recipe ${label} '${String(value)}' is not a valid resource location.`,
        });
      }
    };
    for (const recipe of pack.recipes.recipes) {
      const loc = `recipes.${recipe.id}`;
      if (typeof recipe.id !== "string" || !RECIPE_ID_RE.test(recipe.id)) {
        errors.push({
          severity: "error",
          code: "RECIPE_INVALID",
          location: `recipes.${String(recipe.id)}`,
          message: `Recipe id '${String(recipe.id)}' must be a lowercase slug.`,
        });
      }
      if (recipeIds.has(recipe.id)) {
        errors.push({
          severity: "error",
          code: "RECIPE_INVALID",
          location: loc,
          message: `Duplicate recipe id '${recipe.id}'.`,
        });
      }
      recipeIds.add(recipe.id);

      checkRecipeItem(recipe.result?.item, `${loc}.result.item`, "result item");
      if (recipe.result?.count !== undefined && (recipe.result.count < 1 || recipe.result.count > 64)) {
        errors.push({
          severity: "error",
          code: "RECIPE_INVALID",
          location: `${loc}.result.count`,
          message: `Recipe '${recipe.id}' result.count must be between 1 and 64.`,
        });
      }

      if (recipe.key) {
        for (const [ch, item] of Object.entries(recipe.key)) {
          if (ch.length !== 1 || /\s/.test(ch)) {
            errors.push({
              severity: "error",
              code: "RECIPE_INVALID",
              location: `${loc}.key`,
              message: `Recipe '${recipe.id}' key '${ch}' must be a single non-space character.`,
            });
          }
          checkRecipeItem(item, `${loc}.key.${ch}`, `key[${ch}]`);
        }
      }
      if (recipe.ingredient !== undefined) checkRecipeItem(recipe.ingredient, `${loc}.ingredient`, "ingredient");
      if (recipe.base !== undefined) checkRecipeItem(recipe.base, `${loc}.base`, "base");
      if (recipe.template !== undefined) checkRecipeItem(recipe.template, `${loc}.template`, "template");
      if (recipe.addition !== undefined) checkRecipeItem(recipe.addition, `${loc}.addition`, "addition");
      if (recipe.ingredients) {
        recipe.ingredients.forEach((item, index) =>
          checkRecipeItem(item, `${loc}.ingredients.${index}`, "ingredient"),
        );
      }

      switch (recipe.type) {
        case "shaped": {
          if (!Array.isArray(recipe.pattern) || recipe.pattern.length < 1 || recipe.pattern.length > 3) {
            errors.push({
              severity: "error",
              code: "RECIPE_INVALID",
              location: `${loc}.pattern`,
              message: `Shaped recipe '${recipe.id}' requires 1-3 pattern rows.`,
            });
            break;
          }
          if (!recipe.key || Object.keys(recipe.key).length === 0) {
            errors.push({
              severity: "error",
              code: "RECIPE_INVALID",
              location: `${loc}.key`,
              message: `Shaped recipe '${recipe.id}' requires a key mapping.`,
            });
            break;
          }
          for (const [rowIndex, row] of recipe.pattern.entries()) {
            if (typeof row !== "string" || row.length < 1 || row.length > 3) {
              errors.push({
                severity: "error",
                code: "RECIPE_INVALID",
                location: `${loc}.pattern.${rowIndex}`,
                message: `Shaped recipe '${recipe.id}' pattern row ${rowIndex} must be 1-3 characters.`,
              });
              continue;
            }
            for (const ch of row) {
              if (ch === " ") continue;
              if (!Object.prototype.hasOwnProperty.call(recipe.key, ch)) {
                errors.push({
                  severity: "error",
                  code: "RECIPE_UNKNOWN_KEY",
                  location: `${loc}.pattern.${rowIndex}`,
                  message: `Shaped recipe '${recipe.id}' pattern uses '${ch}' which is missing from key.`,
                });
              }
            }
          }
          break;
        }
        case "shapeless": {
          if (!Array.isArray(recipe.ingredients) || recipe.ingredients.length === 0) {
            errors.push({
              severity: "error",
              code: "RECIPE_INVALID",
              location: `${loc}.ingredients`,
              message: `Shapeless recipe '${recipe.id}' requires a non-empty ingredients list.`,
            });
          }
          break;
        }
        case "smelting": {
          if (!recipe.ingredient) {
            errors.push({
              severity: "error",
              code: "RECIPE_INVALID",
              location: `${loc}.ingredient`,
              message: `Smelting recipe '${recipe.id}' requires an ingredient.`,
            });
          }
          break;
        }
        case "smithing": {
          if (!recipe.base || !recipe.addition) {
            errors.push({
              severity: "error",
              code: "RECIPE_INVALID",
              location: loc,
              message: `Smithing recipe '${recipe.id}' requires base and addition item ids.`,
            });
          }
          break;
        }
        case "custom": {
          if (!recipe.json || typeof recipe.json !== "object" || typeof recipe.json.type !== "string") {
            errors.push({
              severity: "error",
              code: "RECIPE_INVALID",
              location: `${loc}.json`,
              message: `Custom recipe '${recipe.id}' requires a json object with a 'type' field.`,
            });
          }
          break;
        }
        default: {
          errors.push({
            severity: "error",
            code: "RECIPE_INVALID",
            location: loc,
            message: `Recipe '${recipe.id}' has unknown type '${String(recipe.type)}'.`,
          });
        }
      }

      if (recipe.stage !== undefined && !declaredStages.has(recipe.stage)) {
        errors.push({
          severity: "error",
          code: "RECIPE_UNKNOWN_STAGE",
          location: `${loc}.stage`,
          message: `Recipe '${recipe.id}' references stage '${recipe.stage}' which is not listed in recipes.stages.`,
        });
      }
    }
  }

  for (const c of pack.cast) {
    if (c.shopId && !shopIds.has(c.shopId)) {
      errors.push({
        severity: "error",
        code: "UNKNOWN_CAST_SHOP",
        location: `cast.${c.id}.shopId`,
        message: `Cast member '${c.id}' references unknown shopId '${c.shopId}'.`,
      });
    }
  }

  const nodeIds = new Set<string>();
  for (const n of pack.plot.nodes) {
    if (nodeIds.has(n.id)) {
      errors.push({ severity: "error", code: "DUPLICATE_NODE", location: n.id, message: `Duplicate plot node id '${n.id}'.` });
    }
    nodeIds.add(n.id);
  }
  const nodeMap = new Map(pack.plot.nodes.map((n) => [n.id, n]));

  // Validate declared defaults against constraints
  for (const [key, spec] of Object.entries(pack.bounds.statePolicy.declared)) {
    if (key.startsWith("canon.")) {
      errors.push({
        severity: "error",
        code: "RESERVED_KEY_PREFIX",
        location: `bounds.statePolicy.declared.${key}`,
        message: `Declared key '${key}' cannot use reserved 'canon.' prefix.`,
      });
    }
    if (spec.type === "enum" && (!spec.values || spec.values.length === 0 || !spec.values.includes(String(spec.default)))) {
      errors.push({
        severity: "error",
        code: "INVALID_ENUM_DEFAULT",
        location: `bounds.statePolicy.declared.${key}`,
        message: `Enum key '${key}' must list values including its default '${String(spec.default)}'.`,
      });
    }
  }

  // Validate declarative event -> fact bindings against declared state policy.
  for (const [index, binding] of pack.bounds.events.entries()) {
    const location = `bounds.events.${index}`;
    if (!binding.on || !binding.on.trim()) {
      errors.push({
        severity: "error",
        code: "EVENT_BINDING_INVALID",
        location,
        message: "Event binding must specify a non-empty 'on' event type.",
      });
    }
    if (!binding.set && !binding.increment && !binding.chronicle) {
      errors.push({
        severity: "error",
        code: "EVENT_BINDING_INVALID",
        location,
        message: "Event binding must define at least one of set, increment, or chronicle.",
      });
    }
    if (binding.set) {
      const { scope, key, value } = binding.set;
      const declared = pack.bounds.statePolicy.declared[key];
      const loc = `${location}.set`;
      if (!declared) {
        errors.push({
          severity: "error",
          code: "EVENT_BINDING_UNKNOWN_KEY",
          location: loc,
          message: `Event binding set target '${key}' is not declared in bounds.statePolicy.declared.`,
        });
      } else if (declared.scope !== scope) {
        errors.push({
          severity: "error",
          code: "EVENT_BINDING_INVALID",
          location: loc,
          message: `Event binding set target '${key}' has scope '${declared.scope}', binding uses '${scope}'.`,
        });
      } else if (declared.immutable) {
        errors.push({
          severity: "error",
          code: "EVENT_BINDING_INVALID",
          location: loc,
          message: `Event binding set target '${key}' is immutable.`,
        });
      } else if (typeof value === "string" && value.startsWith("$payload.")) {
        if (!value.slice("$payload.".length).trim()) {
          errors.push({
            severity: "error",
            code: "EVENT_BINDING_INVALID",
            location: loc,
            message: `Event binding set target '${key}' has an empty payload reference.`,
          });
        }
      } else if (!bindingLiteralMatches(declared, value)) {
        errors.push({
          severity: "error",
          code: "EVENT_BINDING_TYPE",
          location: loc,
          message: `Event binding set value for '${key}' is incompatible with declared type '${declared.type}'.`,
        });
      }
    }
    if (binding.increment) {
      const { scope, key, by } = binding.increment;
      const declared = pack.bounds.statePolicy.declared[key];
      const loc = `${location}.increment`;
      if (!declared) {
        errors.push({
          severity: "error",
          code: "EVENT_BINDING_UNKNOWN_KEY",
          location: loc,
          message: `Event binding increment target '${key}' is not declared in bounds.statePolicy.declared.`,
        });
      } else if (declared.scope !== scope) {
        errors.push({
          severity: "error",
          code: "EVENT_BINDING_INVALID",
          location: loc,
          message: `Event binding increment target '${key}' has scope '${declared.scope}', binding uses '${scope}'.`,
        });
      } else if (declared.immutable) {
        errors.push({
          severity: "error",
          code: "EVENT_BINDING_INVALID",
          location: loc,
          message: `Event binding increment target '${key}' is immutable.`,
        });
      } else if (declared.type !== "number") {
        errors.push({
          severity: "error",
          code: "EVENT_BINDING_TYPE",
          location: loc,
          message: `Event binding increment target '${key}' must be a declared number.`,
        });
      } else if (by !== undefined && (typeof by !== "number" || !Number.isFinite(by))) {
        errors.push({
          severity: "error",
          code: "EVENT_BINDING_TYPE",
          location: loc,
          message: `Event binding increment 'by' for '${key}' must be a finite number.`,
        });
      }
    }
  }

  // Validate deterministic NPC action rules (pack-authored, evaluated on state changes).
  const npcActionIds = new Set<string>();
  for (const [index, rule] of pack.bounds.npcActions.entries()) {
    const location = `bounds.npcActions.${rule.id ?? index}`;
    if (rule.id) {
      if (npcActionIds.has(rule.id)) {
        errors.push({
          severity: "error",
          code: "DUPLICATE_NPC_ACTION",
          location,
          message: `Duplicate npcActions id '${rule.id}'.`,
        });
      }
      npcActionIds.add(rule.id);
    }
    for (const action of rule.actions) {
      if (!isCapabilityAllowed(action.capability, allowlist, denylist)) {
        errors.push({
          severity: "error",
          code: "DISALLOWED_CAPABILITY",
          location: `${location}.actions`,
          message: `NPC action capability '${action.capability}' is not allowed by bounds.capabilities.`,
        });
      }
      const policy = getCapabilityPolicy(action.capability);
      if (!policy) {
        errors.push({
          severity: "error",
          code: "UNKNOWN_CAPABILITY",
          location: `${location}.actions`,
          message: `NPC action capability '${action.capability}' is not defined in the capability policy catalogue.`,
        });
      } else if (!emitterAllowed(policy, "pack")) {
        errors.push({
          severity: "error",
          code: "CAPABILITY_EMITTER_DISALLOWED",
          location: `${location}.actions`,
          message: `NPC action capability '${action.capability}' is not allowed for the pack emitter.`,
        });
      }
      validateNpcEngageAction(action, castIds, `${location}.actions`, errors);
    }
  }

  const entryId = pack.manifest.entryNodeId;
  if (!nodeMap.has(entryId)) {
    errors.push({
      severity: "error",
      code: "MISSING_ENTRY_NODE",
      location: "manifest.entryNodeId",
      message: `Entry node '${entryId}' does not exist in plot.nodes.`,
    });
  }

  const leadIds = new Set<string>();
  for (const lead of pack.leads) {
    if (leadIds.has(lead.id)) {
      errors.push({
        severity: "error",
        code: "DUPLICATE_LEAD",
        location: `leads.${lead.id}`,
        message: `Duplicate lead id '${lead.id}'.`,
      });
    }
    leadIds.add(lead.id);
    if (!castIds.has(lead.actorId)) {
      errors.push({
        severity: "error",
        code: "UNKNOWN_LEAD_ACTOR",
        location: `leads.${lead.id}.actorId`,
        message: `Lead '${lead.id}' references unknown cast actor '${lead.actorId}'.`,
      });
    }
    if (!nodeMap.has(lead.nodeId)) {
      errors.push({
        severity: "error",
        code: "UNKNOWN_LEAD_NODE",
        location: `leads.${lead.id}.nodeId`,
        message: `Lead '${lead.id}' references unknown plot node '${lead.nodeId}'.`,
      });
    }
  }

  for (const node of pack.plot.nodes) {
    for (const action of node.entryActions) {
      if (!isCapabilityAllowed(action.capability, allowlist, denylist)) {
        errors.push({
          severity: "error",
          code: "DISALLOWED_CAPABILITY",
          location: `plot.${node.id}.entryActions`,
          message: `Action capability '${action.capability}' is not allowed by bounds.capabilities.`,
        });
      }
      const policy = getCapabilityPolicy(action.capability);
      if (!policy) {
        errors.push({
          severity: "error",
          code: "UNKNOWN_CAPABILITY",
          location: `plot.${node.id}.entryActions`,
          message: `Static action capability '${action.capability}' is not defined in the capability policy catalogue.`,
        });
      } else if (!emitterAllowed(policy, "pack")) {
        errors.push({
          severity: "error",
          code: "CAPABILITY_EMITTER_DISALLOWED",
          location: `plot.${node.id}.entryActions`,
          message: `Static action capability '${action.capability}' is not allowed for the pack emitter.`,
        });
      }
      validateNpcEngageAction(action, castIds, `plot.${node.id}.entryActions`, errors);
    }

    for (const obj of node.objectives) {
      if (obj.zoneId && !zoneIds.has(obj.zoneId)) {
        errors.push({
          severity: "error",
          code: "UNKNOWN_OBJECTIVE_ZONE",
          location: `plot.${node.id}.objectives.${obj.id}.zoneId`,
          message: `Objective '${obj.id}' references unknown zoneId '${obj.zoneId}'.`,
        });
      }
      if (obj.actorId && !castIds.has(obj.actorId)) {
        errors.push({
          severity: "error",
          code: "UNKNOWN_OBJECTIVE_ACTOR",
          location: `plot.${node.id}.objectives.${obj.id}.actorId`,
          message: `Objective '${obj.id}' references unknown actorId '${obj.actorId}'.`,
        });
      }
    }

    if (node.mode === "forced" && node.forcedRecoveryHints.length === 0 && !node.allowRetryCycle) {
      errors.push({
        severity: "error",
        code: "FORCED_MISSING_RECOVERY",
        location: `plot.${node.id}`,
        message: `Forced node '${node.id}' must define forcedRecoveryHints or allowRetryCycle.`,
      });
    }

    const outcomeIds = new Set<string>();
    let hasOutgoing = false;
    for (const o of node.outcomes) {
      if (outcomeIds.has(o.id)) {
        errors.push({
          severity: "error",
          code: "DUPLICATE_OUTCOME",
          location: `plot.${node.id}.${o.id}`,
          message: `Duplicate outcome id '${o.id}' on node '${node.id}'.`,
        });
      }
      outcomeIds.add(o.id);
      for (const nextId of o.nextNodeIds) {
        hasOutgoing = true;
        if (!nodeMap.has(nextId)) {
          errors.push({
            severity: "error",
            code: "UNKNOWN_NEXT_NODE",
            location: `plot.${node.id}.${o.id}`,
            message: `Outcome '${o.id}' points to unknown node '${nextId}'.`,
          });
        }
      }
      for (const delta of o.stateDeltas) {
        checkStateDelta(delta, pack, `plot.${node.id}.${o.id}`, errors);
      }
      for (const action of o.actions) {
        if (!isCapabilityAllowed(action.capability, allowlist, denylist)) {
          errors.push({
            severity: "error",
            code: "DISALLOWED_CAPABILITY",
            location: `plot.${node.id}.${o.id}.actions`,
            message: `Outcome action capability '${action.capability}' is not allowed by bounds.capabilities.`,
          });
        }
        const policy = getCapabilityPolicy(action.capability);
        if (!policy) {
          errors.push({
            severity: "error",
            code: "UNKNOWN_CAPABILITY",
            location: `plot.${node.id}.${o.id}.actions`,
            message: `Static action capability '${action.capability}' is not defined in the capability policy catalogue.`,
          });
        } else if (!emitterAllowed(policy, "pack")) {
          errors.push({
            severity: "error",
            code: "CAPABILITY_EMITTER_DISALLOWED",
            location: `plot.${node.id}.${o.id}.actions`,
            message: `Static action capability '${action.capability}' is not allowed for the pack emitter.`,
          });
        }
        validateNpcEngageAction(action, castIds, `plot.${node.id}.${o.id}.actions`, errors);
      }
    }

    const choiceIds = new Set<string>();
    for (const choice of node.choices) {
      const loc = `plot.${node.id}.choices.${choice.id}`;
      if (choiceIds.has(choice.id)) {
        errors.push({
          severity: "error",
          code: "DUPLICATE_CHOICE",
          location: loc,
          message: `Duplicate choice id '${choice.id}' on node '${node.id}'.`,
        });
      }
      choiceIds.add(choice.id);
      for (const nextId of choice.nextNodeIds) {
        hasOutgoing = true;
        if (!nodeMap.has(nextId)) {
          errors.push({
            severity: "error",
            code: "UNKNOWN_NEXT_NODE",
            location: loc,
            message: `Choice '${choice.id}' points to unknown node '${nextId}'.`,
          });
        }
      }
      for (const delta of choice.stateDeltas) {
        checkStateDelta(delta, pack, loc, errors);
      }
      for (const action of choice.actions) {
        if (!isCapabilityAllowed(action.capability, allowlist, denylist)) {
          errors.push({
            severity: "error",
            code: "DISALLOWED_CAPABILITY",
            location: `${loc}.actions`,
            message: `Choice action capability '${action.capability}' is not allowed by bounds.capabilities.`,
          });
        }
        const policy = getCapabilityPolicy(action.capability);
        if (!policy) {
          errors.push({
            severity: "error",
            code: "UNKNOWN_CAPABILITY",
            location: `${loc}.actions`,
            message: `Choice action capability '${action.capability}' is not defined in the capability policy catalogue.`,
          });
        } else if (!emitterAllowed(policy, "pack")) {
          errors.push({
            severity: "error",
            code: "CAPABILITY_EMITTER_DISALLOWED",
            location: `${loc}.actions`,
            message: `Choice action capability '${action.capability}' is not allowed for the pack emitter.`,
          });
        }
        validateNpcEngageAction(action, castIds, `${loc}.actions`, errors);
      }
    }
    if (node.mustChoose && node.choices.length === 0) {
      errors.push({
        severity: "error",
        code: "CHOICES_MISSING",
        location: `plot.${node.id}`,
        message: `Node '${node.id}' sets mustChoose but defines no choices.`,
      });
    }

    if (!node.isEnding && (node.outcomes.length === 0 || !hasOutgoing)) {
      errors.push({
        severity: "error",
        code: "DEAD_END_NODE",
        location: `plot.${node.id}`,
        message: `Non-ending node '${node.id}' has no outcomes leading to another node.`,
      });
    }
  }

  // Reachability BFS
  const reachable = new Set<string>();
  const queue: string[] = [];
  if (nodeMap.has(entryId)) {
    reachable.add(entryId);
    queue.push(entryId);
  }
  while (queue.length > 0) {
    const id = queue.shift()!;
    const node = nodeMap.get(id)!;
    for (const o of node.outcomes) {
      for (const nextId of o.nextNodeIds) {
        if (nodeMap.has(nextId) && !reachable.has(nextId)) {
          reachable.add(nextId);
          queue.push(nextId);
        }
      }
    }
    for (const choice of node.choices) {
      for (const nextId of choice.nextNodeIds) {
        if (nodeMap.has(nextId) && !reachable.has(nextId)) {
          reachable.add(nextId);
          queue.push(nextId);
        }
      }
    }
  }

  for (const node of pack.plot.nodes) {
    if (!reachable.has(node.id)) {
      warnings.push({
        severity: "warning",
        code: "UNREACHABLE_NODE",
        location: `plot.${node.id}`,
        message: `Plot node '${node.id}' is unreachable from entryNodeId '${entryId}'.`,
      });
    }
  }

  const endings = pack.plot.nodes.filter((n) => n.isEnding);
  const reachableEndings = endings.filter((n) => reachable.has(n.id));
  if (reachableEndings.length === 0) {
    errors.push({
      severity: "error",
      code: "NO_REACHABLE_ENDING",
      location: "plot.nodes",
      message: "No ending node (isEnding: true) is reachable from entryNodeId.",
    });
  }

  // DAG cycle check (ignores self-loops on nodes marked allowRetryCycle)
  const color = new Map<string, 0 | 1 | 2>(); // 0 unvisited, 1 visiting, 2 done
  const dfs = (id: string, stack: string[]): void => {
    color.set(id, 1);
    const node = nodeMap.get(id);
    if (node) {
      const edges: string[] = [
        ...node.outcomes.flatMap((o) => o.nextNodeIds),
        ...node.choices.flatMap((choice) => choice.nextNodeIds),
      ];
      for (const nextId of edges) {
        if (!nodeMap.has(nextId)) continue;
        if (nextId === id && node.allowRetryCycle) continue;
        const nextColor = color.get(nextId) ?? 0;
        if (nextColor === 1) {
          const cycleNode = nodeMap.get(nextId);
          if (!cycleNode?.allowRetryCycle) {
            errors.push({
              severity: "error",
              code: "PLOT_CYCLE",
              location: `plot.${id}`,
              message: `Cycle detected in plot DAG: ${[...stack, id, nextId].join(" -> ")}. Mark retry nodes with allowRetryCycle: true.`,
            });
          }
        } else if (nextColor === 0) {
          dfs(nextId, [...stack, id]);
        }
      }
    }
    color.set(id, 2);
  };
  if (nodeMap.has(entryId)) dfs(entryId, []);

  // Warn if a forced node is behind a conditional/branching edge without being guaranteed on all paths
  const reversePaths = new Map<string, Set<string>>();
  for (const n of pack.plot.nodes) {
    for (const o of n.outcomes) {
      for (const nextId of o.nextNodeIds) {
        if (!reversePaths.has(nextId)) reversePaths.set(nextId, new Set());
        reversePaths.get(nextId)!.add(n.id);
      }
    }
    for (const choice of n.choices) {
      for (const nextId of choice.nextNodeIds) {
        if (!reversePaths.has(nextId)) reversePaths.set(nextId, new Set());
        reversePaths.get(nextId)!.add(n.id);
      }
    }
  }
  for (const node of pack.plot.nodes) {
    if (node.mode !== "forced" || node.id === entryId || !reachable.has(node.id)) continue;
    const canReachWithout = new Set<string>();
    const q: string[] = [entryId];
    canReachWithout.add(entryId);
    while (q.length > 0) {
      const cur = q.shift()!;
      const curNode = nodeMap.get(cur);
      if (!curNode) continue;
      for (const o of curNode.outcomes) {
        for (const nxt of o.nextNodeIds) {
          if (nxt === node.id || !nodeMap.has(nxt) || canReachWithout.has(nxt)) continue;
          canReachWithout.add(nxt);
          q.push(nxt);
        }
      }
    }
    if (reachableEndings.some((e) => e.id !== node.id && canReachWithout.has(e.id))) {
      warnings.push({
        severity: "warning",
        code: "FORCED_NODE_BYPASSABLE",
        location: `plot.${node.id}`,
        message: `Forced node '${node.id}' can be bypassed to reach an ending. Verify that is intentional.`,
      });
    }
  }

  return {
    valid: errors.length === 0,
    packId: pack.manifest.id,
    version: pack.manifest.version,
    nodeCount: pack.plot.nodes.length,
    endingCount: endings.length,
    zoneCount: pack.zones.length,
    castCount: pack.cast.length,
    errors,
    warnings,
  };
}

export function validateStoryPackPath(path: string): ValidationReport {
  try {
    const pack = loadStoryPack(path);
    return validateStoryPack(pack);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return {
      valid: false,
      nodeCount: 0,
      endingCount: 0,
      zoneCount: 0,
      castCount: 0,
      errors: [{ severity: "error", code: "SCHEMA_LOAD_ERROR", message }],
      warnings: [],
    };
  }
}

export function renderPlotGraph(pack: StoryPack): { ascii: string; mermaid: string } {
  const asciiLines: string[] = [
    `Story: ${pack.manifest.title} (${pack.manifest.id} v${pack.manifest.version})`,
    `Mode: ${pack.manifest.progressionMode} | Entry: ${pack.manifest.entryNodeId}`,
    `Zones: ${pack.zones.length} | Cast: ${pack.cast.length} | Nodes: ${pack.plot.nodes.length}`,
    "",
  ];
  const mermaidLines: string[] = ["flowchart TD"];

  for (const n of pack.plot.nodes) {
    const tag = n.isEnding ? "ENDING" : n.mode.toUpperCase();
    asciiLines.push(`[Act ${n.act}] ${n.id} (${tag}): ${n.title}`);
    const safeTitle = n.title.replace(/"/g, "'");
    const shapeOpen = n.isEnding ? '(["' : n.mode === "forced" ? '[["' : '["';
    const shapeClose = n.isEnding ? '"])' : n.mode === "forced" ? '"]]' : '"]';
    mermaidLines.push(`  ${n.id}${shapeOpen}${safeTitle} (${tag})${shapeClose}`);
    for (const o of n.outcomes) {
      if (o.nextNodeIds.length === 0) {
        asciiLines.push(`  -- ${o.id} ("${o.label}") -> (end)`);
      } else {
        for (const nextId of o.nextNodeIds) {
          asciiLines.push(`  -- ${o.id} ("${o.label}") -> ${nextId}`);
          const safeLabel = o.label.replace(/"/g, "'");
          mermaidLines.push(`  ${n.id} -->|"${safeLabel}"| ${nextId}`);
        }
      }
    }
  }

  return {
    ascii: asciiLines.join("\n"),
    mermaid: mermaidLines.join("\n"),
  };
}
