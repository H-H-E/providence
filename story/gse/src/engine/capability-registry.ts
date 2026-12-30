import type { CapabilityDescriptor } from "../schema/protocol.js";
import type { Bounds } from "../schema/story-pack.js";
import { isCapabilityAllowed } from "./patterns.js";

/**
 * MCP-style capability index: holds the capabilities advertised by the connected
 * game adapter, intersected with the active Story Pack's allowlist/denylist.
 */
export class CapabilityRegistry {
  private readonly advertised = new Map<string, CapabilityDescriptor>();
  private eventTypes = new Set<string>();

  constructor(private readonly bounds: Bounds) {}

  registerFromHello(descriptors: CapabilityDescriptor[], eventTypes: string[]): void {
    this.advertised.clear();
    for (const d of descriptors) {
      this.advertised.set(d.id, d);
    }
    this.eventTypes = new Set(eventTypes);
  }

  has(capabilityId: string): boolean {
    return this.advertised.has(capabilityId);
  }

  isActive(capabilityId: string): boolean {
    return (
      this.advertised.has(capabilityId) &&
      isCapabilityAllowed(
        capabilityId,
        this.bounds.capabilities.allowlist,
        this.bounds.capabilities.denylist,
      )
    );
  }

  listActive(): CapabilityDescriptor[] {
    return [...this.advertised.values()].filter((d) =>
      isCapabilityAllowed(
        d.id,
        this.bounds.capabilities.allowlist,
        this.bounds.capabilities.denylist,
      ),
    );
  }

  listActiveIds(): string[] {
    return this.listActive().map((d) => d.id).sort();
  }

  listEventTypes(): string[] {
    return [...this.eventTypes].sort();
  }

  /** Compact catalog injected into LLM system/user prompts. */
  promptCatalog(filterTag?: string): Array<{
    id: string;
    description: string;
    parameters: Record<string, unknown>;
    whenToUse?: string;
    requires?: string[];
  }> {
    return this.listActive()
      .filter((d) => !filterTag || d.tags.includes(filterTag))
      .map((d) => ({
        id: d.id,
        description: d.description,
        parameters: d.parameters,
        ...(d.whenToUse ? { whenToUse: d.whenToUse } : {}),
        ...(d.requires && d.requires.length > 0 ? { requires: d.requires } : {}),
      }));
  }
}
