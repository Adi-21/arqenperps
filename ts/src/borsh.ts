// Borsh encode/decode driven by the program's own IDL, so the SDK can never drift from the
// on-chain layout by a hand-typed offset. Integers ≥ 64 bits are bigint; smaller ones are number.
import { PublicKey } from "@solana/web3.js";
import idl from "./idl.json";

export type IdlType =
  | string
  | { array: [IdlType, number] }
  | { defined: { name: string } }
  | { option: IdlType }
  | { vec: IdlType };

interface IdlField {
  name: string;
  type: IdlType;
}

const TYPES = new Map<string, IdlField[]>(
  (idl.types as Array<{ name: string; type: { kind: string; fields?: IdlField[] } }>)
    .filter((t) => t.type.kind === "struct")
    .map((t) => [t.name, t.type.fields ?? []]),
);

export const camel = (s: string) => s.replace(/_([a-z0-9])/g, (_, c: string) => c.toUpperCase());

export function encodeValue(type: IdlType, value: unknown, out: number[]): void {
  if (typeof type === "string") {
    switch (type) {
      case "bool":
        out.push(value ? 1 : 0);
        return;
      case "u8":
        return pushInt(out, BigInt(value as number), 1);
      case "u16":
        return pushInt(out, BigInt(value as number), 2);
      case "u32":
        return pushInt(out, BigInt(value as number), 4);
      case "u64":
        return pushInt(out, BigInt(value as bigint | number), 8);
      case "i64":
        return pushInt(out, BigInt.asUintN(64, BigInt(value as bigint | number)), 8);
      case "u128":
        return pushInt(out, BigInt(value as bigint | number), 16);
      case "pubkey":
        out.push(...(value as PublicKey).toBytes());
        return;
      default:
        throw new Error(`unsupported type ${type}`);
    }
  }
  if ("array" in type) {
    const [inner, len] = type.array;
    const arr = value as ArrayLike<unknown>;
    if (arr.length !== len) throw new Error(`array length ${arr.length} != ${len}`);
    for (let i = 0; i < len; i++) encodeValue(inner, arr[i], out);
    return;
  }
  if ("defined" in type) {
    const fields = TYPES.get(type.defined.name);
    if (!fields) throw new Error(`unknown type ${type.defined.name}`);
    const obj = value as Record<string, unknown>;
    for (const f of fields) encodeValue(f.type, obj[camel(f.name)], out);
    return;
  }
  throw new Error(`unsupported type ${JSON.stringify(type)}`);
}

function pushInt(out: number[], v: bigint, bytes: number): void {
  if (v < 0n || v >= 1n << BigInt(bytes * 8)) throw new Error(`integer ${v} out of range for ${bytes} bytes`);
  for (let i = 0; i < bytes; i++) {
    out.push(Number(v & 0xffn));
    v >>= 8n;
  }
}

function readInt(buf: Uint8Array, off: number, bytes: number): bigint {
  let v = 0n;
  for (let i = bytes - 1; i >= 0; i--) v = (v << 8n) | BigInt(buf[off + i] ?? 0);
  return v;
}

export function decodeValue(type: IdlType, buf: Uint8Array, off: number): [unknown, number] {
  if (typeof type === "string") {
    switch (type) {
      case "bool":
        return [buf[off] === 1, off + 1];
      case "u8":
        return [buf[off] ?? 0, off + 1];
      case "u16":
        return [Number(readInt(buf, off, 2)), off + 2];
      case "u32":
        return [Number(readInt(buf, off, 4)), off + 4];
      case "u64":
        return [readInt(buf, off, 8), off + 8];
      case "i64":
        return [BigInt.asIntN(64, readInt(buf, off, 8)), off + 8];
      case "u128":
        return [readInt(buf, off, 16), off + 16];
      case "pubkey":
        return [new PublicKey(buf.subarray(off, off + 32)), off + 32];
      default:
        throw new Error(`unsupported type ${type}`);
    }
  }
  if ("array" in type) {
    const [inner, len] = type.array;
    const vals: unknown[] = [];
    for (let i = 0; i < len; i++) {
      const [v, o] = decodeValue(inner, buf, off);
      vals.push(v);
      off = o;
    }
    return [vals, off];
  }
  if ("defined" in type) {
    const fields = TYPES.get(type.defined.name);
    if (!fields) throw new Error(`unknown type ${type.defined.name}`);
    const obj: Record<string, unknown> = {};
    for (const f of fields) {
      const [v, o] = decodeValue(f.type, buf, off);
      obj[camel(f.name)] = v;
      off = o;
    }
    return [obj, off];
  }
  throw new Error(`unsupported type ${JSON.stringify(type)}`);
}

const ACCOUNT_DISC = new Map<string, number[]>(
  (idl.accounts as Array<{ name: string; discriminator: number[] }>).map((a) => [a.name, a.discriminator]),
);
const EVENT_DISC = new Map<string, number[]>(
  (idl.events as Array<{ name: string; discriminator: number[] }>).map((a) => [a.name, a.discriminator]),
);

export function accountDiscriminator(name: string): Uint8Array {
  const d = ACCOUNT_DISC.get(name);
  if (!d) throw new Error(`unknown account ${name}`);
  return Uint8Array.from(d);
}

const sameBytes = (a: Uint8Array, b: ArrayLike<number>) => {
  for (let i = 0; i < b.length; i++) if (a[i] !== b[i]) return false;
  return true;
};

/** Decode an account of IDL type `name`; throws if the discriminator doesn't match. */
export function decodeAccount<T>(name: string, data: Uint8Array): T {
  const d = accountDiscriminator(name);
  if (data.length < 8 || !sameBytes(data, d)) throw new Error(`not a ${name} account`);
  return decodeValue({ defined: { name } }, data, 8)[0] as T;
}

/** Decode Anchor `emit!` events from transaction logs ("Program data: <base64>"). */
export function decodeEvents(logs: string[]): Array<{ name: string; data: Record<string, unknown> }> {
  const out: Array<{ name: string; data: Record<string, unknown> }> = [];
  for (const line of logs) {
    const m = /^Program data: (.+)$/.exec(line);
    if (!m?.[1]) continue;
    const bytes = Uint8Array.from(Buffer.from(m[1], "base64"));
    for (const [name, disc] of EVENT_DISC) {
      if (sameBytes(bytes, disc)) {
        out.push({ name, data: decodeValue({ defined: { name } }, bytes, 8)[0] as Record<string, unknown> });
        break;
      }
    }
  }
  return out;
}

/** Turn a JSON copy of an IDL struct (bigints and keys sent as strings) back into typed values:
 *  64/128-bit ints → bigint, small ints → number, pubkeys stay base58 strings. */
export function reviveStruct<T>(name: string, raw: Record<string, unknown>): T {
  const fields = TYPES.get(name);
  if (!fields) throw new Error(`unknown type ${name}`);
  const out: Record<string, unknown> = { ...raw };
  for (const f of fields) {
    const k = camel(f.name);
    const v = raw[k];
    if (v === undefined || v === null) continue;
    if (typeof f.type === "string") {
      if (f.type === "u64" || f.type === "i64" || f.type === "u128") out[k] = BigInt(v as string);
      else if (f.type === "u8" || f.type === "u16" || f.type === "u32") out[k] = Number(v);
      else if (f.type === "bool") out[k] = Boolean(v);
      else out[k] = String(v);
    } else if ("defined" in f.type) out[k] = reviveStruct(f.type.defined.name, v as Record<string, unknown>);
  }
  return out as T;
}
