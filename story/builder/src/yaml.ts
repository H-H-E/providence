import { stringify as yamlStringify } from "yaml";

/** Deterministic YAML rendering used for every authored project file. */
export function toYaml(value: unknown): string {
  return yamlStringify(value, {
    lineWidth: 0,
    minContentWidth: 0,
    indent: 2,
    defaultStringType: "PLAIN",
    defaultKeyType: "PLAIN",
  });
}
