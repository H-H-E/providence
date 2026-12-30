import { readFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";

/**
 * Minimal read-only Minecraft NBT parser, enough to read level.dat metadata.
 * Unknown/auxiliary tags are still parsed (or skipped) so the compound walk
 * stays aligned; no NBT data is ever written.
 */
class NbtReader {
  private pos = 0;

  constructor(private readonly buf: Buffer) {}

  private ensure(n: number): void {
    if (this.pos + n > this.buf.length) throw new Error("Unexpected end of NBT data");
  }

  private readUInt8(): number {
    this.ensure(1);
    const value = this.buf.readUInt8(this.pos);
    this.pos += 1;
    return value;
  }

  private readInt16(): number {
    this.ensure(2);
    const value = this.buf.readInt16BE(this.pos);
    this.pos += 2;
    return value;
  }

  private readInt32(): number {
    this.ensure(4);
    const value = this.buf.readInt32BE(this.pos);
    this.pos += 4;
    return value;
  }

  private readString(): string {
    this.ensure(2);
    const length = this.buf.readUInt16BE(this.pos);
    this.pos += 2;
    this.ensure(length);
    const value = this.buf.toString("utf8", this.pos, this.pos + length);
    this.pos += length;
    return value;
  }

  readRoot(): unknown {
    const rootType = this.readUInt8();
    if (rootType !== 10) throw new Error(`Unexpected NBT root tag type ${rootType}`);
    this.readString();
    return this.readPayload(10);
  }

  readPayload(type: number): unknown {
    switch (type) {
      case 1: {
        this.ensure(1);
        const value = this.buf.readInt8(this.pos);
        this.pos += 1;
        return value;
      }
      case 2:
        return this.readInt16();
      case 3:
        return this.readInt32();
      case 4: {
        this.ensure(8);
        const value = Number(this.buf.readBigInt64BE(this.pos));
        this.pos += 8;
        return value;
      }
      case 5: {
        this.ensure(4);
        const value = this.buf.readFloatBE(this.pos);
        this.pos += 4;
        return value;
      }
      case 6: {
        this.ensure(8);
        const value = this.buf.readDoubleBE(this.pos);
        this.pos += 8;
        return value;
      }
      case 7: {
        const length = this.readInt32();
        if (length < 0) throw new Error("Invalid NBT byte array length");
        this.ensure(length);
        this.pos += length;
        return null;
      }
      case 8:
        return this.readString();
      case 9: {
        const elemType = this.readUInt8();
        const length = this.readInt32();
        if (length < 0) throw new Error("Invalid NBT list length");
        const out: unknown[] = [];
        for (let i = 0; i < length; i += 1) out.push(this.readPayload(elemType));
        return out;
      }
      case 10: {
        const out: Record<string, unknown> = {};
        for (;;) {
          const childType = this.readUInt8();
          if (childType === 0) break;
          const name = this.readString();
          out[name] = this.readPayload(childType);
        }
        return out;
      }
      case 11: {
        const length = this.readInt32();
        if (length < 0) throw new Error("Invalid NBT int array length");
        this.ensure(length * 4);
        this.pos += length * 4;
        return null;
      }
      case 12: {
        const length = this.readInt32();
        if (length < 0) throw new Error("Invalid NBT long array length");
        this.ensure(length * 8);
        this.pos += length * 8;
        return null;
      }
      default:
        throw new Error(`Unsupported NBT tag type ${type}`);
    }
  }
}

export function parseNbt(buf: Buffer): unknown {
  return new NbtReader(buf).readRoot();
}

export interface LevelInfo {
  levelName: string | null;
  spawnX: number | null;
  spawnY: number | null;
  spawnZ: number | null;
  gameType: number | null;
  versionName: string | null;
  lastPlayed: number | null;
}

export function emptyLevelInfo(): LevelInfo {
  return {
    levelName: null,
    spawnX: null,
    spawnY: null,
    spawnZ: null,
    gameType: null,
    versionName: null,
    lastPlayed: null,
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asString(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

function asNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

export function parseLevelDat(filePath: string): { level: LevelInfo; warning?: string } {
  try {
    const raw = readFileSync(filePath);
    const decompressed = gunzipSync(raw);
    const root = parseNbt(decompressed);
    if (!isRecord(root)) throw new Error("NBT root is not a compound");
    const data = root["Data"];
    if (!isRecord(data)) throw new Error("level.dat has no Data compound");
    const version = isRecord(data["Version"]) ? data["Version"] : undefined;
    return {
      level: {
        levelName: asString(data["LevelName"]),
        spawnX: asNumber(data["SpawnX"]),
        spawnY: asNumber(data["SpawnY"]),
        spawnZ: asNumber(data["SpawnZ"]),
        gameType: asNumber(data["GameType"]),
        versionName: version ? asString(version["Name"]) : null,
        lastPlayed: asNumber(data["LastPlayed"]),
      },
    };
  } catch (err) {
    return {
      level: emptyLevelInfo(),
      warning: `Could not parse level.dat (${filePath}): ${
        err instanceof Error ? err.message : String(err)
      }`,
    };
  }
}
