const CONTEXT_LINES = 3;
const MAX_LCS_CELLS = 4_000_000;

interface DiffOp {
  kind: " " | "+" | "-";
  line: string;
}

function lcsOps(beforeLines: string[], afterLines: string[]): DiffOp[] | null {
  const n = beforeLines.length;
  const m = afterLines.length;
  if (n * m > MAX_LCS_CELLS) return null;
  const table = new Uint32Array((n + 1) * (m + 1));
  const width = m + 1;
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      table[i * width + j] =
        beforeLines[i] === afterLines[j]
          ? table[(i + 1) * width + j + 1]! + 1
          : Math.max(table[(i + 1) * width + j]!, table[i * width + j + 1]!);
    }
  }
  const ops: DiffOp[] = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (beforeLines[i] === afterLines[j]) {
      ops.push({ kind: " ", line: beforeLines[i]! });
      i++;
      j++;
    } else if (table[(i + 1) * width + j]! >= table[i * width + j + 1]!) {
      ops.push({ kind: "-", line: beforeLines[i]! });
      i++;
    } else {
      ops.push({ kind: "+", line: afterLines[j]! });
      j++;
    }
  }
  while (i < n) ops.push({ kind: "-", line: beforeLines[i++]! });
  while (j < m) ops.push({ kind: "+", line: afterLines[j++]! });
  return ops;
}

function splitLines(text: string): string[] {
  if (text.length === 0) return [];
  const lines = text.split("\n");
  if (lines[lines.length - 1] === "") lines.pop();
  return lines;
}

/**
 * Unified-style line diff. Pure create/delete/update produce a deterministic patch string;
 * returns an empty string when contents are identical.
 */
export function unifiedDiff(
  before: string | null,
  after: string | null,
  path: string,
): string {
  if (before === after) return "";
  const header: string[] = [
    before === null ? "--- /dev/null" : `--- a/${path}`,
    after === null ? "+++ /dev/null" : `+++ b/${path}`,
  ];
  if (before === null) {
    const lines = splitLines(after ?? "");
    return [
      ...header,
      `@@ -0,0 +1,${lines.length} @@`,
      ...lines.map((l) => `+${l}`),
    ].join("\n");
  }
  if (after === null) {
    const lines = splitLines(before);
    return [
      ...header,
      `@@ -1,${lines.length} +0,0 @@`,
      ...lines.map((l) => `-${l}`),
    ].join("\n");
  }
  const oldLines = splitLines(before);
  const newLines = splitLines(after);
  const ops = lcsOps(oldLines, newLines);
  if (!ops) {
    return [
      ...header,
      `@@ -1,${oldLines.length} +1,${newLines.length} @@`,
      ...oldLines.map((l) => `-${l}`),
      ...newLines.map((l) => `+${l}`),
    ].join("\n");
  }

  // Group changed regions with surrounding context.
  const interesting = new Set<number>();
  ops.forEach((op, idx) => {
    if (op.kind === " ") return;
    for (let k = Math.max(0, idx - CONTEXT_LINES); k <= Math.min(ops.length - 1, idx + CONTEXT_LINES); k++) {
      interesting.add(k);
    }
  });
  if (interesting.size === 0) return "";

  let oldLine = 0;
  let newLine = 0;
  const out: string[] = [...header];
  const indices = [...interesting].sort((a, b) => a - b);
  let cursor = 0;
  while (cursor < indices.length) {
    const start = indices[cursor]!;
    let end = start;
    while (cursor + 1 < indices.length && indices[cursor + 1] === end + 1) {
      cursor++;
      end = indices[cursor]!;
    }
    // Advance counters to `start`.
    let oldStart = 0;
    let newStart = 0;
    for (let k = 0; k < start; k++) {
      const op = ops[k]!;
      if (op.kind !== "+") oldStart++;
      if (op.kind !== "-") newStart++;
    }
    let oldCount = 0;
    let newCount = 0;
    const lines: string[] = [];
    for (let k = start; k <= end; k++) {
      const op = ops[k]!;
      if (op.kind !== "+") oldCount++;
      if (op.kind !== "-") newCount++;
      lines.push(`${op.kind}${op.line}`);
    }
    out.push(`@@ -${oldStart + 1},${oldCount} +${newStart + 1},${newCount} @@`);
    out.push(...lines);
    void oldLine;
    void newLine;
    cursor++;
  }
  return out.join("\n");
}
