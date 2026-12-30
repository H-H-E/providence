export type PathSegment =
  | { kind: "prop"; key: string }
  | { kind: "index"; index: number }
  | { kind: "match"; key: string; value: string };

/** Parse dot/bracket paths like `cast[id=keeper].agenda`, `plot.nodes[id=harbor].objectives[0].title` or `recipes.prices["minecraft:bread"]`. */
export function parsePath(path: string): PathSegment[] {
  const segments: PathSegment[] = [];
  if (!path || typeof path !== "string") throw new Error("Path must be a non-empty string");
  let i = 0;
  const identifier = () => {
    const start = i;
    while (i < path.length && !".[]".includes(path[i]!)) i++;
    const text = path.slice(start, i);
    if (!text) throw new Error(`Invalid path '${path}' at position ${start}`);
    return text;
  };
  while (i < path.length) {
    const ch = path[i];
    if (ch === ".") {
      i++;
      if (i >= path.length) throw new Error(`Invalid path '${path}': trailing dot`);
      segments.push({ kind: "prop", key: identifier() });
      continue;
    }
    if (ch === "[") {
      const close = path.indexOf("]", i + 1);
      if (close < 0) throw new Error(`Invalid path '${path}': unclosed bracket`);
      const body = path.slice(i + 1, close).trim();
      i = close + 1;
      if (/^\d+$/.test(body)) {
        segments.push({ kind: "index", index: Number(body) });
      } else if ((body.startsWith('"') && body.endsWith('"')) || (body.startsWith("'") && body.endsWith("'"))) {
        segments.push({ kind: "prop", key: body.slice(1, -1) });
      } else if (body.includes("=")) {
        const eq = body.indexOf("=");
        const key = body.slice(0, eq).trim();
        let value = body.slice(eq + 1).trim();
        if (
          (value.startsWith('"') && value.endsWith('"')) ||
          (value.startsWith("'") && value.endsWith("'"))
        ) {
          value = value.slice(1, -1);
        }
        if (!key) throw new Error(`Invalid path '${path}': empty match key`);
        segments.push({ kind: "match", key, value });
      } else {
        if (!body) throw new Error(`Invalid path '${path}': empty brackets`);
        segments.push({ kind: "prop", key: body });
      }
      continue;
    }
    segments.push({ kind: "prop", key: identifier() });
  }
  return segments;
}

export function firstPathKey(path: string): string {
  const segs = parsePath(path);
  const first = segs[0];
  if (!first || first.kind !== "prop") {
    throw new Error(`Path '${path}' must start with a top-level property`);
  }
  return first.key;
}

function resolveOne(container: unknown, segment: PathSegment, path: string): { value: unknown } {
  if (segment.kind === "prop") {
    if (container === null || typeof container !== "object" || Array.isArray(container)) {
      throw new Error(`Cannot read property '${segment.key}' of non-object in path '${path}'`);
    }
    const obj = container as Record<string, unknown>;
    if (!(segment.key in obj)) throw new Error(`Unknown key '${segment.key}' in path '${path}'`);
    return { value: obj[segment.key] };
  }
  if (segment.kind === "index") {
    if (!Array.isArray(container)) throw new Error(`Expected an array in path '${path}'`);
    if (segment.index < 0 || segment.index >= container.length) {
      throw new Error(`Array index ${segment.index} out of range in path '${path}'`);
    }
    return { value: container[segment.index] };
  }
  if (!Array.isArray(container)) throw new Error(`Expected an array for match [${segment.key}=${segment.value}] in path '${path}'`);
  const found = container.find(
    (item) =>
      item !== null &&
      typeof item === "object" &&
      String((item as Record<string, unknown>)[segment.key]) === segment.value,
  );
  if (found === undefined) {
    throw new Error(`No array item with ${segment.key}='${segment.value}' in path '${path}'`);
  }
  return { value: found };
}

export function getAtPath(root: unknown, path: string): unknown {
  const segments = parsePath(path);
  let current: unknown = root;
  for (const seg of segments) current = resolveOne(current, seg, path).value;
  return current;
}

export interface EditOpBase {
  path: string;
}

export type EditOp =
  | (EditOpBase & { op: "set"; value: unknown })
  | (EditOpBase & { op: "remove" })
  | (EditOpBase & { op: "insert"; value: unknown; index?: number });

function resolveParent(root: unknown, segments: PathSegment[], path: string): { parent: unknown; last: PathSegment } {
  if (segments.length === 0) throw new Error("Path must not be empty");
  let current: unknown = root;
  for (let i = 0; i < segments.length - 1; i++) {
    current = resolveOne(current, segments[i]!, path).value;
  }
  return { parent: current, last: segments[segments.length - 1]! };
}

function concreteLast(
  parent: unknown,
  last: PathSegment,
  path: string,
): { container: Record<string, unknown> | unknown[]; key: string | number } {
  if (last.kind === "prop") {
    if (parent === null || typeof parent !== "object" || Array.isArray(parent)) {
      throw new Error(`Cannot set property '${last.key}' on non-object in path '${path}'`);
    }
    return { container: parent as Record<string, unknown>, key: last.key };
  }
  if (last.kind === "index") {
    if (!Array.isArray(parent)) throw new Error(`Expected an array in path '${path}'`);
    if (last.index < 0 || last.index > parent.length) {
      throw new Error(`Array index ${last.index} out of range in path '${path}'`);
    }
    return { container: parent, key: last.index };
  }
  if (!Array.isArray(parent)) {
    throw new Error(`Expected an array for match [${last.key}=${last.value}] in path '${path}'`);
  }
  const idx = parent.findIndex(
    (item) =>
      item !== null &&
      typeof item === "object" &&
      String((item as Record<string, unknown>)[last.key]) === last.value,
  );
  if (idx < 0) {
    throw new Error(`No array item with ${last.key}='${last.value}' in path '${path}'`);
  }
  return { container: parent, key: idx };
}

/** Applies ordered edit ops to a clone of `root` and returns the result. */
export function applyEditOps<T>(root: T, ops: EditOp[]): T {
  const working = structuredClone(root) as unknown;
  for (const op of ops) {
    const segments = parsePath(op.path);
    if (op.op === "set") {
      const { parent, last } = resolveParent(working, segments, op.path);
      if (segments.length === 1 && last.kind === "prop") {
        if (working === null || typeof working !== "object" || Array.isArray(working)) {
          throw new Error("Root must be an object");
        }
        (working as Record<string, unknown>)[last.key] = structuredClone(op.value);
        continue;
      }
      const { container, key } = concreteLast(parent, last, op.path);
      if (Array.isArray(container)) {
        if (typeof key !== "number" || key >= container.length) {
          throw new Error(`Cannot set out-of-range index in path '${op.path}' (use insert to append)`);
        }
        container[key] = structuredClone(op.value);
      } else {
        container[key as string] = structuredClone(op.value);
      }
    } else if (op.op === "remove") {
      const { parent, last } = resolveParent(working, segments, op.path);
      if (segments.length === 1 && last.kind === "prop") {
        if (working === null || typeof working !== "object" || Array.isArray(working)) {
          throw new Error("Root must be an object");
        }
        if (!(last.key in (working as Record<string, unknown>))) {
          throw new Error(`Unknown key '${last.key}' in path '${op.path}'`);
        }
        delete (working as Record<string, unknown>)[last.key];
        continue;
      }
      const { container, key } = concreteLast(parent, last, op.path);
      if (Array.isArray(container)) {
        if (typeof key !== "number" || key >= container.length) {
          throw new Error(`Array index out of range in path '${op.path}'`);
        }
        container.splice(key, 1);
      } else {
        if (!(key in container)) throw new Error(`Unknown key '${key}' in path '${op.path}'`);
        delete container[key as string];
      }
    } else {
      // insert: path must resolve to an array; appends or inserts at index.
      const target = getAtPath(working, op.path);
      if (!Array.isArray(target)) throw new Error(`Path '${op.path}' is not an array`);
      if (op.index === undefined) {
        target.push(structuredClone(op.value));
      } else {
        if (op.index < 0 || op.index > target.length) {
          throw new Error(`Insert index ${op.index} out of range for path '${op.path}'`);
        }
        target.splice(op.index, 0, structuredClone(op.value));
      }
    }
  }
  return working as T;
}
