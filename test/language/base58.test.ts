// The runtime's base58 text of 32-byte values (ts_base58_32, a Pubkey or Hash in a template), run as SBF in LiteSVM:
// every logged key against a BigInt reference and @solana/kit's codec, on edge cases (zero, all 0xFF, 1 to 32 leading
// zero bytes, powers of 58 and of 2 and their neighbours) and a seeded random set, some of it with leading zero bytes.
import { getBase58Decoder } from "@solana/kit";
import { web3 } from "@anchor-lang/core";
import { fileURLToPath } from "node:url";
import { beforeAll, describe, expect, it } from "vitest";
import { deployFile, expectOk, fundedSigner, ix, send, type Deployed } from "../harness.js";

const SEED = BigInt(process.env.FUZZ_SEED ?? 20261129);
const RANDOM = Number(process.env.BASE58_RANDOM ?? 20_000);
/** Keys per transaction: 32 bytes each in the instruction data, within the 1,232-byte transaction limit. */
const PER_TX = 28;

const M64 = (1n << 64n) - 1n;
const ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";

/** SplitMix64: the seeded generator of the random keys. */
function rng(seed: bigint) {
  let s = seed & M64;
  return () => {
    s = (s + 0x9e3779b97f4a7c15n) & M64;
    let z = s;
    z = ((z ^ (z >> 30n)) * 0xbf58476d1ce4e5b9n) & M64;
    z = ((z ^ (z >> 27n)) * 0x94d049bb133111ebn) & M64;
    return z ^ (z >> 31n);
  };
}

/** Base58 as Bitcoin defines it: the number's digits, after one '1' per leading zero byte. */
function reference(bytes: Uint8Array): string {
  let n = 0n;
  for (const b of bytes) n = (n << 8n) | BigInt(b);
  let s = "";
  while (n > 0n) {
    s = ALPHABET[Number(n % 58n)]! + s;
    n /= 58n;
  }
  let zeros = 0;
  while (zeros < bytes.length && bytes[zeros] === 0) zeros++;
  return "1".repeat(zeros) + s;
}

function fromBigInt(n: bigint): Uint8Array {
  const out = new Uint8Array(32);
  for (let i = 31; i >= 0; i--) {
    out[i] = Number(n & 0xffn);
    n >>= 8n;
  }
  return out;
}

function edgeKeys(): Uint8Array[] {
  const next = rng(SEED ^ 0x5eedn);
  const randomByte = () => Number(next() & 0xffn);
  const keys: Uint8Array[] = [new Uint8Array(32), new Uint8Array(32).fill(0xff)];
  // 1 to 32 leading zero bytes, followed by 0x01, by 0xff and by random bytes.
  for (let z = 1; z <= 32; z++)
    for (const first of [1, 0xff, -1]) {
      const k = new Uint8Array(32);
      for (let i = z; i < 32; i++) k[i] = i === z && first >= 0 ? first : randomByte() || 1;
      keys.push(k);
    }
  const MAX = (1n << 256n) - 1n;
  // Powers of 58 (digit boundaries, and the carries between base-58^5 limbs) and of 2 (limb boundaries), +-1.
  for (let p = 1n; p <= MAX; p *= 58n) for (const d of [-1n, 0n, 1n]) if (p + d >= 0n && p + d <= MAX) keys.push(fromBigInt(p + d));
  for (let i = 0n; i < 256n; i++) for (const d of [-1n, 0n, 1n]) if ((1n << i) + d <= MAX) keys.push(fromBigInt((1n << i) + d));
  // One byte set, every position and a few values.
  for (let i = 0; i < 32; i++)
    for (const v of [1, 0x39, 0x80, 0xff]) {
      const k = new Uint8Array(32);
      k[i] = v;
      keys.push(k);
    }
  return keys;
}

function randomKeys(n: number): Uint8Array[] {
  const next = rng(SEED);
  const keys: Uint8Array[] = [];
  for (let k = 0; k < n; k++) {
    const key = new Uint8Array(32);
    for (let i = 0; i < 32; i += 8) {
      const v = next();
      for (let j = 0; j < 8; j++) key[i + j] = Number((v >> BigInt(8 * j)) & 0xffn);
    }
    // One key in eight starts with 1 to 31 zero bytes (values below 2^96 take the runtime's other path).
    if (k % 8 === 7) key.fill(0, 0, 1 + Number(next() % 31n));
    keys.push(key);
  }
  return keys;
}

describe("base58 text of 32-byte values", () => {
  let d: Deployed;
  beforeAll(async () => {
    d = await deployFile(fileURLToPath(new URL("../fixtures/base58.ts", import.meta.url)));
  });

  /** The text the program logs for each key, in order. */
  async function logged(keys: Uint8Array[]): Promise<string[]> {
    const payer = await fundedSigner(d.svm, 1000n);
    const out: string[] = [];
    for (let i = 0; i < keys.length; i += PER_TX) {
      const batch = keys.slice(i, i + PER_TX);
      const res = expectOk(await send(d.svm, payer, [ix(d, "keys", { list: batch.map((k) => new web3.PublicKey(k)) }, [])]));
      const lines = res.logs().flatMap((l) => /^Program log: (.*)$/.exec(l)?.[1] ?? []);
      expect(lines.length).toBe(batch.length);
      out.push(...lines);
    }
    return out;
  }

  function compare(keys: Uint8Array[], got: string[]) {
    const kit = getBase58Decoder();
    const wrong: string[] = [];
    for (const [i, k] of keys.entries()) {
      const want = reference(k);
      expect(kit.decode(k)).toBe(want); // the reference agrees with @solana/kit's codec
      if (got[i] !== want && wrong.length < 10) wrong.push(`${Buffer.from(k).toString("hex")}: ${got[i]}, expected ${want}`);
    }
    expect(wrong).toEqual([]);
  }

  it("matches the reference on edge cases", async () => {
    const keys = edgeKeys();
    expect(keys.length).toBeGreaterThan(900);
    const got = await logged(keys);
    compare(keys, got);
    expect(got[0]).toBe("1".repeat(32));
    expect(got[1]).toBe("JEKNVnkbo3jma5nREBBJCDoXFVeKkD56V3xKrvRmWxFG");
  });

  it("logs one key in a template", async () => {
    const key = randomKeys(1)[0]!;
    const res = expectOk(await send(d.svm, await fundedSigner(d.svm), [ix(d, "one", { key: new web3.PublicKey(key) }, [])]));
    expect(res.logs()).toContain(`Program log: ${reference(key)}`);
    console.log(`one logged key: ${res.computeUnitsConsumed()} CU for the instruction`);
  });

  it(`matches the reference on ${RANDOM} random keys`, async () => {
    const keys = randomKeys(RANDOM);
    compare(keys, await logged(keys));
  }, 600_000);
});
