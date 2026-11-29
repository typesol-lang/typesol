// Programs that do not fit the stack as written: the build lays them out another way (statements in blocks of their
// own, helpers kept out of line, an instruction's locals on the heap), records what it did, and the program computes
// what the source says. Every program built here runs in LiteSVM and is compared with the same code in JavaScript.
import { BorshCoder, type Idl } from "@anchor-lang/core";
import { type Address, type Instruction, generateKeyPairSigner, lamports } from "@solana/kit";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { FailedTransactionMetadata, LiteSVM, type TransactionMetadata } from "litesvm";
import { describe, expect, it } from "vitest";
import { type BuildResult, type StackAction, build } from "../../src/compiler/index.js";
import { settleScopes } from "../../src/compiler/emit/outline.js";
import { BN, type Deployed, SYSTEM_PROGRAM, acct, expectOk, fundedSigner, ix, pda, send } from "../harness.js";

const ADDRESS = "11111111111111111111111111111112";
const FRAMES = fileURLToPath(new URL("../fixtures/frames.ts", import.meta.url));
const CLI = fileURLToPath(new URL("../../dist/cli.js", import.meta.url));

/** A program file in a fresh directory, and a build of it. */
const program = (name: string, text: string) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "typesol-stack-auto-"));
  const file = path.join(dir, `${name}.ts`);
  writeFileSync(file, text);
  let n = 0;
  return {
    file,
    build: (opts: { sbpf?: "v0" | "v1" | "v2"; stackAuto?: boolean } = {}) => build(file, path.join(dir, `out${n++}`), ADDRESS, opts),
  };
};

/** A built program in a fresh LiteSVM. */
const load = async (res: BuildResult): Promise<Deployed> => {
  const svm = new LiteSVM();
  const programId = (await generateKeyPairSigner()).address;
  svm.addProgramFromFile(programId, res.soPath);
  const idl = res.idl as unknown as Idl;
  return { svm, programId, idl, coder: new BorshCoder(idl) };
};

/** One instruction with no accounts (a @fallback reading its data): its return data, and the compute units it used. */
const call = async (d: Deployed, data: number[]) => {
  const payer = await fundedSigner(d.svm);
  const r = await send(d.svm, payer, [{ programAddress: d.programId, accounts: [], data: new Uint8Array(data) } as Instruction]);
  if (r instanceof FailedTransactionMetadata) throw new Error(`${String(r.err())}\n${r.meta().logs().join("\n")}`);
  return { data: Buffer.from(r.returnData().data()), cu: (r as TransactionMetadata).computeUnitsConsumed() };
};

/** An account of the program holding `struct`'s discriminator and then `body`. */
const account = async (d: Deployed, struct: string, body: Buffer): Promise<Address> => {
  const a = (await generateKeyPairSigner()).address;
  const data = Buffer.concat([createHash("sha256").update(`account:${struct}`).digest().subarray(0, 8), body]);
  d.svm.setAccount({
    address: a,
    data: new Uint8Array(data),
    executable: false,
    lamports: lamports(1_000_000_000n),
    programAddress: d.programId,
    space: BigInt(data.length),
  });
  return a;
};

const u64s = (xs: bigint[]) => {
  const b = Buffer.alloc(xs.length * 8);
  xs.forEach((x, i) => b.writeBigUInt64LE(x, i * 8));
  return b;
};
const readU64s = (b: Buffer | Uint8Array, at: number, n: number) => Array.from({ length: n }, (_, i) => Buffer.from(b).readBigUInt64LE(at + i * 8));
const kinds = (r: BuildResult) => (r.stack?.actions ?? []).map((a) => a.action);
const only = <K extends StackAction["action"]>(r: BuildResult, k: K) =>
  (r.stack?.actions ?? []).filter((a): a is Extract<StackAction, { action: K }> => a.action === k);

const HEAD = `import { type Account, type FixedArray, type FixedVec, type Inout, type Mut, type u8, fixedArray, fixedVec, instructionData, setReturnData, u64 } from "typesol";\n`;

// e1: three struct literals assigned to account fields. Their temporaries were declared at the function's top, so
// clang could not share them (4,352 bytes); in blocks of their own they share one slot.
const E1 = `${HEAD}export interface Mid { xs: FixedArray<u64, 180>; tag: u64 }
export interface Holder { a: Mid; b: Mid; c: Mid }
export function f(h: Mut<Holder>, n: u64): void {
  h.a = { xs: fixedArray<u64, 180>(n), tag: n };
  h.b = { xs: fixedArray<u64, 180>(n + 1n), tag: n };
  h.c = { xs: fixedArray<u64, 180>(n + 2n), tag: h.a.tag + h.b.tag };
}
`;

describe("temporaries in blocks of their own", () => {
  it("makes e1 fit with nothing else, and the account holds what the source wrote", async () => {
    const p = program("e1", E1);
    expect(() => p.build({ stackAuto: false })).toThrow(/instruction f \(with the helpers inlined into it\) needs 4352 bytes of stack/);
    const r = p.build();
    expect(r.stack!.actions).toEqual([{ action: "scope", function: "instruction f", for: "instruction f" }]);
    expect(r.stack!.frames.ix_f).toEqual({ before: 4352, after: expect.any(Number) });
    expect(r.stack!.frames.ix_f!.after).toBeLessThanOrEqual(2048);
    expect(JSON.parse(readFileSync(r.manifestPath, "utf8")).stack).toEqual(r.stack);
    const d = await load(r);
    const h = await account(d, "Holder", Buffer.alloc(3 * 1448, 0xee));
    const payer = await fundedSigner(d.svm);
    expectOk(await send(d.svm, payer, [ix(d, "f", { n: new BN(41) }, [{ address: h, writable: true }])]));
    const data = acct(d.svm, h).data.subarray(8);
    const mid = (fill: bigint, tag: bigint) => [...Array(180).fill(fill), tag];
    expect(readU64s(data, 0, 3 * 181)).toEqual([...mid(41n, 41n), ...mid(42n, 41n), ...mid(43n, 82n)]);
  });
});

// e2: e1's three struct literals, with values that hold pointers between them: a string built in one statement and
// logged in a later one, a seed list two CPIs sign with, a CPI whose account list spreads the remaining accounts, a
// list pushed to in three statements, a helper's struct result and a function argument. The build puts the
// statements in blocks of their own; it must compute what the same source does where nothing is moved (SBPF v1).
const E2 = `import { type AccountInfo, type FixedArray, type FixedVec, type Mut, type Signer, type SystemProgram, type u8, type u32, fixedArray, fixedVec, invoke, log, remainingAccounts, signer, u64, writable, writableSigner } from "typesol";
export interface Mid { xs: FixedArray<u64, 180>; tag: u64 }
export interface Holder { a: Mid; b: Mid; c: Mid; total: u64 }
function combine(x: Mid, y: Mid): Mid {
  const r: Mid = { xs: fixedArray<u64, 180>(x.tag + y.tag), tag: x.tag + 1n };
  return r;
}
function apply(g: (v: u64) => u64, v: u64): u64 {
  return g(v) + 1n;
}
export function f(owner: Signer, h: Mut<Holder>, vault: Mut<AccountInfo>, to: Mut<AccountInfo>, sys: SystemProgram, bump: u8, n: u64): void {
  const seeds = signer(["sol", owner.key, bump]);
  const tag: u32 = 2n;
  let s = "start";
  const xs: FixedVec<u64, 8> = fixedVec([]);
  h.a = { xs: fixedArray<u64, 180>(n), tag: n };
  s = \`n=\${n} a=\${h.a.tag}\`;
  xs.push(n * 2n);
  h.b = { xs: fixedArray<u64, 180>(n + 1n), tag: n + 5n };
  sys.transfer(vault, to, n, seeds);
  s += \` b=\${h.b.tag}\`;
  h.c = combine(h.a, h.b);
  invoke(sys, [writableSigner(vault), ...writable(remainingAccounts())], [tag, n + 1n], [seeds]);
  xs.push(h.c.tag);
  xs.push(apply((v) => v * 3n, h.c.xs.get(179n)));
  log(s);
  h.total = xs.get(0n) + xs.get(1n) + xs.get(2n);
}
`;

describe("blocks whose values hold pointers", () => {
  it("e2: a string, a seed list, a CPI's account list, a list, a struct result and a closure across statements", async () => {
    const p = program("e2", E2);
    const r = p.build();
    expect(kinds(r)).toContain("scope");
    const ref = p.build({ sbpf: "v1" });
    expect(ref.stack).toBeUndefined();
    const run = async (res: BuildResult, n: bigint) => {
      const d = await load(res);
      const owner = await fundedSigner(d.svm, 5n);
      const [vault, bump] = await pda(d.programId, ["sol", owner.address]);
      d.svm.airdrop(vault, lamports(1_000_000_000n));
      const to = (await generateKeyPairSigner()).address;
      const rest = (await generateKeyPairSigner()).address;
      const h = await account(d, "Holder", Buffer.alloc(3 * 1448 + 8, 0xee));
      const res_ = expectOk(
        await send(d.svm, owner, [
          ix(d, "f", { bump, n: new BN(n.toString()) }, [
            { address: owner.address, signer: owner },
            { address: h, writable: true },
            { address: vault, writable: true },
            { address: to, writable: true },
            { address: SYSTEM_PROGRAM },
            { address: rest, writable: true },
          ]),
        ]),
      );
      return {
        holder: Buffer.from(acct(d.svm, h).data),
        lamports: [acct(d.svm, to).lamports, acct(d.svm, rest).lamports],
        logs: res_.logs().filter((l) => l.startsWith("Program log:")),
      };
    };
    for (const n of [1_000_000n, 7_777_777n]) {
      const got = await run(r, n);
      expect(got).toEqual(await run(ref, n));
      expect(got.logs).toEqual([`Program log: n=${n} a=${n} b=${n + 5n}`]);
      expect(got.lamports).toEqual([n, n + 1n]);
      // c = combine(a, b): every element a.tag + b.tag, tag a.tag + 1; total = 2n + (n + 1) + (3 (2n + 5) + 1).
      expect(readU64s(got.holder, 8 + 2 * 1448, 181)).toEqual([...Array(180).fill(2n * n + 5n), n + 1n]);
      expect(readU64s(got.holder, 8 + 3 * 1448, 1)).toEqual([2n * n + (n + 1n) + 3n * (2n * n + 5n) + 1n]);
    }
  });
});

// d2: the caller holds two lists, and the helper inlined into it a third; d3: a chain of three inlined helpers.
const D2 = `${HEAD}function h1(buf: Inout<FixedVec<u8, 1500>>, n: u8): void {
  const a: FixedVec<u8, 1500> = fixedVec([n]);
  a.push(n);
  buf.pushAll(a);
}
/** @fallback */
export function entry(): void {
  const data = instructionData();
  const n = data.readU8(0n);
  const keep: FixedVec<u8, 1500> = fixedVec([n]);
  const keep2: FixedVec<u8, 1500> = fixedVec([n + 1n]);
  h1(keep, n);
  h1(keep2, n);
  const out: FixedVec<u8, 16> = fixedVec([]);
  out.pushLE(keep.length + keep2.length);
  out.pushLE(u64(keep.get(2n)) * 1000n + u64(keep2.get(0n)));
  setReturnData(out);
}
`;
const D3 = `${HEAD}function inner(n: u8): u64 { const a: FixedVec<u8, 1400> = fixedVec([n]); a.push(n); return a.length; }
function mid(n: u8): u64 { const a: FixedVec<u8, 1400> = fixedVec([n]); a.push(n); return a.length + inner(n) + u64(a.get(0n)); }
function outer(n: u8): u64 { const a: FixedVec<u8, 1400> = fixedVec([n]); a.push(n); return a.length + mid(n) + u64(a.get(1n)); }
/** @fallback */
export function entry(): void {
  const out: FixedVec<u8, 8> = fixedVec([]);
  const data = instructionData();
  out.pushLE(outer(data.readU8(0n)));
  setReturnData(out);
}
`;

describe("helpers kept out of line", () => {
  // The same source built for SBPF v1, where frames are not limited to 4 KiB: no layout, the helpers inlined.
  it("makes d2 fit by keeping the helper out of line, and computes the same as inlined (CU within 10 per call)", async () => {
    const p = program("d2", D2);
    const r = p.build();
    expect(only(r, "noinline").map((a) => a.helper)).toEqual(["helper h1()"]);
    expect(kinds(r)).not.toContain("heap");
    const ref = p.build({ sbpf: "v1" });
    expect(ref.stack).toBeUndefined();
    for (const n of [0, 7, 200]) {
      const got = await call(await load(r), [n]);
      const want = await call(await load(ref), [n]);
      expect(got.data).toEqual(want.data);
      expect(got.data).toEqual(u64s([6n, BigInt(n) * 1000n + BigInt((n + 1) & 0xff)]));
      // Two calls of h1().
      expect(Math.abs(Number(got.cu) - Number(want.cu))).toBeLessThanOrEqual(2 * 10 + 10);
    }
  });

  it("makes d3 fit by keeping one helper of the chain out of line", async () => {
    const p = program("d3", D3);
    const r = p.build();
    expect(only(r, "noinline")).toHaveLength(1);
    const ref = p.build({ sbpf: "v1" });
    for (const n of [0, 9, 255]) {
      const got = await call(await load(r), [n]);
      const want = await call(await load(ref), [n]);
      expect(got.data).toEqual(want.data);
      expect(got.data.readBigUInt64LE(0)).toBe(2n + (2n + 2n + BigInt(n)) + BigInt(n));
      expect(Math.abs(Number(got.cu) - Number(want.cu))).toBeLessThanOrEqual(10 + 10);
    }
  });

  it("never keeps out of line a helper that takes a function, or one marked @inline", async () => {
    const text = `${HEAD}function double(x: u64): u64 {
  return x * 2n;
}
function apply(g: (x: u64) => u64, n: u8): u64 {
  const a: FixedVec<u8, 1500> = fixedVec([n]);
  a.push(n);
  return g(a.length) + u64(a.get(1n));
}
/** @inline */
function sum(n: u8): u64 {
  const a: FixedVec<u8, 1500> = fixedVec([n, n]);
  return a.length + u64(a.get(0n));
}
/** @fallback */
export function entry(): void {
  const data = instructionData();
  const n = data.readU8(0n);
  const k = u64(n) + 3n;
  const keep: FixedVec<u8, 1500> = fixedVec([n]);
  const keep2: FixedVec<u8, 1500> = fixedVec([n]);
  const x = apply(double, n) + apply((v) => v + k, n) + sum(n);
  const out: FixedVec<u8, 8> = fixedVec([]);
  out.pushLE(x + keep.length + keep2.length);
  setReturnData(out);
}
`;
    const r = program("closure", text).build();
    expect(r.stack).toBeDefined();
    for (const a of only(r, "noinline")) expect(a.helper).not.toMatch(/apply|sum/);
    expect(r.c).not.toMatch(/__attribute__\(\(noinline\)\) static uint64_t fn_(apply|sum)/);
    for (const n of [0, 5, 250]) {
      const v = BigInt(n);
      const want = 2n * 2n + v + (2n + v + 3n + v) + (2n + v) + 2n;
      expect((await call(await load(r), [n])).data.readBigUInt64LE(0)).toBe(want);
    }
  });
});

describe("@noinline and @heap left out of test/fixtures/frames.ts", () => {
  const stripped = () =>
    program(
      "frames",
      readFileSync(FRAMES, "utf8")
        .replace("/** @noinline */\n", "")
        .replace(/\/\*\* @heap \*\/\n\s*/g, ""),
    );

  it("builds, and returns what the annotated program returns", async () => {
    const r = stripped().build();
    expect(r.stack!.actions.length).toBeGreaterThan(0);
    const annotated = await load(build(FRAMES, mkdtempSync(path.join(os.tmpdir(), "typesol-frames-")), ADDRESS));
    const auto = await load(r);
    for (const tag of [0, 1, 2]) for (const nonce of [0, 1]) expect((await call(auto, [tag, nonce])).data).toEqual((await call(annotated, [tag, nonce])).data);
    expect((await call(auto, [2, 9])).data.readBigUInt64LE(0)).toBe(BigInt(64 * 3 + (63 * 64) / 2));
  });

  it("fails as before with const STACK_AUTO = false, or --stack-auto off", () => {
    const p = stripped();
    const off = () => p.build({ stackAuto: false });
    expect(off).toThrow(/instruction entry \(with the helpers inlined into it\) needs \d+ bytes of stack; SBPF v0 gives each function 4096/);
    expect(off).not.toThrow(/To fit/);
    const constant = program("frames", readFileSync(p.file, "utf8") + "\nconst STACK_AUTO = false;\n");
    expect(() => constant.build()).toThrow(/instruction entry \(with the helpers inlined into it\) needs \d+ bytes of stack/);
    expect(() => program("frames", readFileSync(p.file, "utf8") + "\nconst STACK_AUTO = 1n;\n").build()).toThrow(/STACK_AUTO must be true or false/);
  });

  it("gives the same bytes and the same actions every time", () => {
    const p = stripped();
    const a = p.build();
    const b = p.build();
    expect(readFileSync(a.soPath).equals(readFileSync(b.soPath))).toBe(true);
    expect(a.c).toBe(b.c);
    expect(b.stack).toEqual(a.stack);
    expect(b.manifest.binary).toBe(a.manifest.binary);
  });

  it("is verified by typesol verify, which lays it out the same way", () => {
    const p = stripped();
    const r = p.build();
    const out = execFileSync("node", [CLI, "verify", p.file, r.soPath], { encoding: "utf8" });
    expect(out).toMatch(/match/);
    expect(out).toMatch(/note: instruction entry did not fit the stack/);
  });
});

const ACCOUNTS = `import { type Account, type FixedArray, type FixedVec, type Inout, type Mut, type u8, fixedArray, fixedVec, u64 } from "typesol";\n`;

describe("an instruction's own lists and structs on the heap", () => {
  it("a1: a 4,808-byte copy of account data", async () => {
    const r = program(
      "a1",
      `${ACCOUNTS}export interface Big { xs: FixedArray<u64, 600>; tag: u64 }
export interface Holder { bump: u8; b: Big }
export interface Out { v: u64 }
export function f(h: Account<Holder>, o: Mut<Out>): void {
  const q: Big = h.b;
  o.v = q.tag + q.xs.get(3n);
}
`,
    ).build();
    expect(only(r, "heap").map((a) => [a.local, a.bytes])).toEqual([["`q`", 4808]]);
    const d = await load(r);
    const xs = Array.from({ length: 600 }, (_, i) => BigInt(i * 7 + 1));
    const h = await account(d, "Holder", Buffer.concat([Buffer.from([3]), u64s([...xs, 99n])]));
    const o = await account(d, "Out", Buffer.alloc(8));
    expectOk(await send(d.svm, await fundedSigner(d.svm), [ix(d, "f", {}, [{ address: h }, { address: o, writable: true }])]));
    expect(readU64s(acct(d.svm, o).data, 8, 1)).toEqual([99n + xs[3]!]);
  });

  it("b1: five live 1,004-byte lists, the largest first until the frame fits", async () => {
    const r = program(
      "b1",
      `${ACCOUNTS}export interface Out { v: u64 }
export function f(o: Mut<Out>, n: u8): void {
  const a: FixedVec<u8, 1000> = fixedVec([n]);
  const b: FixedVec<u8, 1000> = fixedVec([n]);
  const c: FixedVec<u8, 1000> = fixedVec([n]);
  const d: FixedVec<u8, 1000> = fixedVec([n]);
  const e: FixedVec<u8, 1000> = fixedVec([n]);
  a.pushAll(b); c.pushAll(d); e.pushAll(a); e.pushAll(c);
  o.v = e.length * 1000n + u64(e.get(4n)) + u64(a.get(1n));
}
`,
    ).build();
    expect(only(r, "heap").length).toBeGreaterThan(0);
    const d = await load(r);
    for (const n of [0, 17, 255]) {
      const o = await account(d, "Out", Buffer.alloc(8));
      expectOk(await send(d.svm, await fundedSigner(d.svm), [ix(d, "f", { n }, [{ address: o, writable: true }])]));
      expect(readU64s(acct(d.svm, o).data, 8, 1)).toEqual([5000n + 2n * BigInt(n)]);
    }
  });

  it("c1: the results of a helper returning a 1,608-byte struct, held by the instruction", async () => {
    const r = program(
      "c1",
      `${ACCOUNTS}export interface Mid { xs: FixedArray<u64, 200>; tag: u64 }
export interface Holder { bump: u8; a: Mid; b: Mid; c: Mid }
function combine(x: Mid, y: Mid): Mid {
  const r: Mid = { xs: fixedArray<u64, 200>(x.tag + y.tag), tag: x.tag };
  return r;
}
export function f(h: Mut<Holder>): void {
  const r1 = combine(h.a, h.b);
  const r2 = combine(h.b, h.c);
  const r3 = combine(h.c, h.a);
  h.a.tag = r1.tag + r2.tag + r3.tag;
  h.b.tag = r1.xs.get(5n) + r3.xs.get(199n);
  h.c.xs.set(0n, r2.xs.get(0n));
}
`,
    ).build();
    expect(only(r, "heap").some((a) => a.local === "the result of combine()")).toBe(true);
    const d = await load(r);
    const mid = (fill: bigint, tag: bigint) => [...Array(200).fill(fill), tag] as bigint[];
    const h = await account(d, "Holder", Buffer.concat([Buffer.from([1]), u64s([...mid(1n, 10n), ...mid(2n, 20n), ...mid(3n, 30n)])]));
    expectOk(await send(d.svm, await fundedSigner(d.svm), [ix(d, "f", {}, [{ address: h, writable: true }])]));
    const got = readU64s(acct(d.svm, h).data, 9, 3 * 201);
    // r1 = combine(a, b): all 30, tag 10; r2 = combine(b, c): all 50, tag 20; r3 = combine(c, a): all 40, tag 30.
    expect(got[200]).toBe(60n);
    expect(got[201 + 200]).toBe(70n);
    expect(got[2 * 201]).toBe(50n);
    expect(got.slice(0, 200)).toEqual(Array(200).fill(1n));
  });

  it("a struct declared in a loop takes one allocation, reused by every pass (64 passes of 3,608 bytes)", async () => {
    const r = program(
      "loop",
      `${HEAD}export interface Rec { xs: FixedArray<u64, 450>; tag: u64 }
/** @fallback */
export function entry(): void {
  const data = instructionData();
  const n = u64(data.readU8(0n));
  const side: FixedVec<u8, 1000> = fixedVec([1n, 2n]);
  let total = 0n;
  for (let i = 0n; i < 64n; i++) {
    const rec: Rec = { xs: fixedArray<u64, 450>(i + n), tag: i };
    total += rec.xs.get(449n) + rec.tag + side.length;
  }
  const out: FixedVec<u8, 8> = fixedVec([]);
  out.pushLE(total);
  setReturnData(out);
}
`,
    ).build();
    expect(only(r, "heap").map((a) => a.local)).toEqual(["`rec`"]);
    expect(r.c.match(/ts_alloc\(sizeof\(TSS_Rec\)/g)).toHaveLength(1);
    const d = await load(r);
    for (const n of [0, 3, 255]) {
      let total = 0n;
      for (let i = 0n; i < 64n; i++) total += i + BigInt(n) + i + 2n;
      expect((await call(d, [n])).data.readBigUInt64LE(0)).toBe(total);
    }
  });

  it("refuses a candidate the heap cannot hold, saying so", () => {
    const p = program(
      "huge",
      `${ACCOUNTS}export interface Huge { xs: FixedArray<u64, 5000>; tag: u64 }
export interface Holder { h: Huge }
export interface Out { v: u64 }
export function f(h: Account<Holder>, o: Mut<Out>): void {
  const q: Huge = h.h;
  o.v = q.tag + q.xs.get(3n);
}
`,
    );
    expect(() => p.build()).toThrow(/instruction f \(with the helpers inlined into it\) needs \d+ bytes of stack/);
    expect(() => p.build()).toThrow(/`q` \(huge\.ts:6\) takes 40008 bytes, and the heap holds 32760/);
  });

  it("never moves a local marked @stack", () => {
    const p = program(
      "stacked",
      `${ACCOUNTS}export interface Big { xs: FixedArray<u64, 600>; tag: u64 }
export interface Holder { b: Big }
export interface Out { v: u64 }
export function f(h: Account<Holder>, o: Mut<Out>): void {
  /** @stack */
  const q: Big = h.b;
  o.v = q.tag;
}
`,
    );
    expect(() => p.build()).toThrow(/needs \d+ bytes of stack/);
    expect(() =>
      program(
        "both",
        `${HEAD}/** @fallback */\nexport function entry(): void {\n  /** @heap @stack */\n  const b: FixedVec<u8, 64> = fixedVec([]);\n  setReturnData(b);\n}\n`,
      ).build(),
    ).toThrow(/either @heap or @stack, not both/);
  });

  it("passes a local moved to the heap as Inout<T> to a helper, which changes it in place", async () => {
    const r = program(
      "inout",
      `${HEAD}function fill(buf: Inout<FixedVec<u8, 1800>>, n: u8): void {
  buf.push(n);
  buf.push(n + 1n);
}
/** @fallback */
export function entry(): void {
  const data = instructionData();
  const n = data.readU8(0n);
  const a: FixedVec<u8, 1800> = fixedVec([7n]);
  const b: FixedVec<u8, 1800> = fixedVec([8n]);
  const c: FixedVec<u8, 1000> = fixedVec([9n]);
  fill(a, n);
  fill(b, n);
  fill(a, n);
  const out: FixedVec<u8, 32> = fixedVec([]);
  out.pushAll(a);
  out.pushAll(b);
  out.pushAll(c);
  setReturnData(out);
}
`,
    ).build();
    expect(only(r, "heap").map((a) => a.local)).toContain("`a`");
    const d = await load(r);
    for (const n of [0, 100]) expect([...(await call(d, [n])).data]).toEqual([7, n, n + 1, n, n + 1, 8, n, n + 1, 9]);
  });

  it("gives a loop moved into a function of its own the local moved to the heap", async () => {
    const r = program(
      "outlined",
      `import { type BigVec, type FixedArray, type FixedVec, fixedArray, fixedVec, loadRaw, remainingAccounts, setReturnData, type u8, u64 } from "typesol";
export interface Item { value: u64 }
export interface Items { tag: u8; items: BigVec<Item> }
export interface Rec { xs: FixedArray<u64, 520>; tag: u64 }
/** @fallback */
export function entry(): void {
  const l = loadRaw<Items>(remainingAccounts().get(0n));
  let total = 0n;
  for (const x of l.items) {
    const r: Rec = { xs: fixedArray<u64, 520>(x.value), tag: x.value + 1n };
    total += r.xs.get(519n) * 10n + r.tag;
  }
  const out: FixedVec<u8, 8> = fixedVec([]);
  out.pushLE(total);
  setReturnData(out);
}
`,
    ).build();
    expect(r.c).toMatch(/static __attribute__\(\(noinline\)\) uint64_t ix_entry__loop0\(/);
    expect(only(r, "heap").map((a) => [a.local, a.for])).toEqual([["`r`", "a loop of instruction entry"]]);
    const d = await load(r);
    const items = (await generateKeyPairSigner()).address;
    const values = [5n, 1n, 900n, 0n, 33n];
    const data = Buffer.concat([Buffer.from([1]), Buffer.from(Uint32Array.of(values.length).buffer), u64s(values)]);
    d.svm.setAccount({
      address: items,
      data: new Uint8Array(data),
      executable: false,
      lamports: lamports(1_000_000_000n),
      programAddress: d.programId,
      space: BigInt(data.length),
    });
    const payer = await fundedSigner(d.svm);
    const res = expectOk(
      await send(d.svm, payer, [{ programAddress: d.programId, accounts: [{ address: items, role: 0 }], data: new Uint8Array([0]) } as unknown as Instruction]),
    );
    expect(Buffer.from(res.returnData().data()).readBigUInt64LE(0)).toBe(values.reduce((s, v) => s + v * 10n + v + 1n, 0n));
  });
});

describe("what the layout leaves alone", () => {
  it("keeps a block only when nothing after it names what it declares, and nothing outside keeps an address into it", () => {
    const open = (n: number) => `  /*ts_scope_${n}{*/ {`;
    const close = (n: number) => `  /*ts_scope_${n}}*/ }`;
    const fn = (...body: string[]) =>
      ["static uint64_t ix_f(TsParams *params) {", "  uint64_t keep = 0;", "  uint8_t *p = NULL;", ...body, "  return SUCCESS;", "}"].join("\n");
    // Kept: its names are its own.
    expect(settleScopes(fn(open(1), "    TSS_Mid st0;", "    st0.tag = 1;", "    keep = st0.tag;", close(1)))).toBe(
      fn("  {", "    TSS_Mid st0;", "    st0.tag = 1;", "    keep = st0.tag;", "  }"),
    );
    // A later statement reads a name it declares (a bump, a reused seed list): only the braces go.
    expect(settleScopes(fn(open(1), "    uint8_t bump3 = 7;", close(1), "    keep = bump3;"))).toBe(fn("    uint8_t bump3 = 7;", "    keep = bump3;"));
    // A variable from outside it is given an address inside it, or an array of it.
    expect(settleScopes(fn(open(1), "    uint8_t buf[8];", "    p = buf;", close(1)))).toBe(fn("    uint8_t buf[8];", "    p = buf;"));
    expect(settleScopes(fn(open(1), "    uint64_t v = 1;", "    p = (uint8_t *)&v;", close(1)))).toBe(fn("    uint64_t v = 1;", "    p = (uint8_t *)&v;"));
    // A copy of its value, or a field read, is no address.
    expect(settleScopes(fn(open(2), "    TSS_Mid st1;", "    st1.tag = 2;", "    TS_MEMCPY(&d_h->a, &st1, sizeof(st1));", close(2)))).toContain(
      "  {\n    TSS_Mid st1;",
    );
  });

  it("takes the braces away when an address of the block's storage can outlive it without an assignment", () => {
    // A function with variables of every kind declared outside the block, and one block; whether its braces stay.
    const kept = (body: string[], pointerFree: string[] = []) => {
      const c = [
        "static uint64_t ix_f(TsParams *params, TSS_Holder *d_h, uint64_t *ret) {",
        "  uint64_t keep = 0;",
        "  uint8_t *p = NULL;",
        '  TS_Str l_s = ts_str((const uint8_t *)"x", 1);',
        "  TS_Str l_arr[2];",
        "  TsIx l_ix;",
        "  /*ts_scope_1{*/ {",
        ...body.map((l) => `    ${l}`),
        "  /*ts_scope_1}*/ }",
        "  keep += l_s.len + p[0];",
        "  return SUCCESS;",
        "}",
      ].join("\n");
      const out = settleScopes(c, new Set(pointerFree));
      expect(out).not.toContain("ts_scope_");
      return out.includes("\n  {\n");
    };
    // An address handed to a function that may keep it: through an out-parameter, into a longer-lived object, or
    // through a function pointer.
    expect(kept(["uint8_t buf[8];", "ts_keep(&p, buf, 8);"])).toBe(false);
    expect(kept(["uint64_t v = 1;", "ts_view(&l_s, (const uint8_t *)&v, 8);"])).toBe(false);
    expect(kept(["TSS_Mid st0;", "ts_keep(&l_s, st0.xs);"])).toBe(false);
    expect(kept(["uint64_t v = 1;", "l_ix.fn(&v);"])).toBe(false);
    expect(kept(["uint8_t buf[8];", "ts_keep(ts_str(buf, 8));"])).toBe(false);
    // Assignments through a pointer, a cast, an index or a field, to an outside variable.
    expect(kept(["uint8_t buf[8];", "TS_Str *q = &l_s;", "q->ptr = buf;"])).toBe(false);
    expect(kept(["uint8_t buf[8];", "TS_Str *q = &l_s;", "(*q).ptr = buf;"])).toBe(false);
    expect(kept(["uint8_t buf[8];", "*(uint8_t **)&l_s = buf;"])).toBe(false);
    expect(kept(["uint8_t buf[8];", "l_arr[1] = ts_str(buf, 8);"])).toBe(false);
    expect(kept(["uint8_t buf[8];", "l_s = (TS_Str){buf, 8};"])).toBe(false);
    expect(kept(["uint8_t buf[8];", "if (keep) p = buf + 1;"])).toBe(false);
    // A local of the block that holds an address of it, copied out whole or byte by byte.
    expect(kept(["uint8_t buf[8];", "TS_Str own;", "own.ptr = buf;", "own.len = 8;", "TS_MEMCPY(&l_s, &own, sizeof(own));"])).toBe(false);
    expect(kept(["uint8_t buf[8];", "TS_Str own = {buf, 8};", "TS_Str own2 = own;", "l_arr[0] = own2;"])).toBe(false);
    expect(kept(["TS_Str a;", "TS_Str b;", "a.ptr = (const uint8_t *)&b;", "TS_Str *q = &a;", "TS_COPY(&l_s, q, 16);"])).toBe(false);
    // An address in a CPI's meta list (which may be heap scratch), and a declaration of C's own types.
    expect(kept(["SolPubkey k;", "TS_METAS(m, {&k, true, false});", "ts_invoke(params, NULL, NULL, 0);"])).toBe(false);
    expect(kept(["int k = 0;", "p = (uint8_t *)&k;"])).toBe(false);
    expect(kept(["unsigned char b[4];", "p = b;"])).toBe(false);
    // A decaying array field stored where a pointer may be, unless the place is a part of a struct with no pointer.
    expect(kept(["TSS_Mid st0;", "st0.tag = 1;", "d_h->a.tag = st0.tag;"])).toBe(false);
    expect(kept(["TSS_Mid st0;", "st0.tag = 1;", "d_h->a.tag = st0.tag;"], ["TSS_Holder"])).toBe(true);
    expect(kept(["TSS_Mid st0;", "st0.tag = 1;", "*ret = st0.tag;"])).toBe(true);

    // Kept: runtime functions that keep nothing of their arguments, the program's helpers, copies of values.
    expect(
      kept([
        "TS_Str num0;",
        "TS_TRY(ts_str_u64(keep, false, &num0));",
        'TS_Str parts1[2] = {ts_str((const uint8_t *)"n=", 2), num0};',
        "TS_Str tpl2;",
        "TS_TRY(ts_str_join(parts1, 2, &tpl2));",
        "TS_TRY(ts_str_append_parts(&l_s, parts1, 2));",
        "sol_log_((const char *)tpl2.ptr, tpl2.len);",
      ]),
    ).toBe(true);
    expect(
      kept([
        "uint8_t data0[9] = {3};",
        "ts_memcpy(data0 + 1, &keep, 8);",
        "uint8_t seed1 = 7;",
        'SolSignerSeed seeds2[2] = {{(const uint8_t *)"v", 1}, {&seed1, 1}};',
        "SolAccountMeta metas3[1] = {{&a_x->key, true, false}};",
        "SolInstruction cpi4 = {&a_p->key, metas3, 1, data0, sizeof(data0)};",
        "SolSignerSeeds signer5 = {seeds2, 2};",
        "TS_TRY(ts_invoke(params, &cpi4, &signer5, 1));",
      ]),
    ).toBe(true);
    expect(kept(["TSS_Mid st0;", "st0.tag = 2;", "uint64_t t1;", "TS_TRY(fn_sum(params, &st0, &t1));", "keep = t1;"])).toBe(true);
    expect(kept(["TSS_Mid st0;", "st0.tag = 2;", "TS_MEMCPY(&d_h->a, &st0, sizeof(st0));", "l_s = ts_str(p, 1);"])).toBe(true);
    expect(kept(["uint8_t *heap0;", "TS_TRY(ts_alloc(8, &heap0));", "heap0[0] = 1;", "keep = heap0[0];"])).toBe(true);
  });

  it("still refuses a v1 call path over 256 KiB of helpers' own frames, saying what it tried", () => {
    const chain =
      `import { type FixedVec, type u8, fixedVec, instructionData, setReturnData, u64 } from "typesol";\n` +
      Array.from({ length: 13 }, (_, i) => i + 1)
        .map(
          (k) =>
            `/** @noinline */\nfunction h${k}(tag: u8, rest: u64): u64 {\n` +
            Array.from({ length: 10 }, (_, j) => `  const l${j}: FixedVec<u8, 2000> = fixedVec([tag]);\n  l${j}.push(tag);`).join("\n") +
            `\n  return ${Array.from({ length: 10 }, (_, j) => `l${j}.length`).join(" + ")} + ${k < 13 ? `h${k + 1}(tag, rest)` : "rest"};\n}\n`,
        )
        .join("") +
      `/** @fallback */\nexport function entry(): void {\n  const d = instructionData();\n  const out: FixedVec<u8, 8> = fixedVec([]);\n  out.pushLE(h1(d.readU8(0n), 1n));\n  setReturnData(out);\n}\n`;
    const p = program("chain13", chain);
    expect(() => p.build({ sbpf: "v1" })).toThrow(
      /the deepest call path needs \d+ bytes of stack; SBPF v1 gives all the frames of a call path together 262144/,
    );
    expect(() => p.build({ sbpf: "v1" })).toThrow(/To fit, the build also tried/);
  });

  it("refuses @noinline with @inline, and a STACK_AUTO that is not a boolean", () => {
    const p = program(
      "both",
      `${HEAD}/** @noinline @inline */\nfunction h(n: u8): u64 {\n  return u64(n);\n}\n/** @fallback */\nexport function entry(): void {\n  const d = instructionData();\n  const out: FixedVec<u8, 8> = fixedVec([]);\n  out.pushLE(h(d.readU8(0n)));\n  setReturnData(out);\n}\n`,
    );
    expect(() => p.build()).toThrow(/either @noinline or @inline, not both/);
  });

  it("prints the notes from typesol build, and --stack-auto off fails the build", () => {
    const p = program("e1", E1);
    const out = execFileSync("node", [CLI, "build", p.file, "--quiet"], { encoding: "utf8" });
    expect(out).toMatch(/note: instruction f did not fit the stack \(4352 bytes; SBPF v0 allows 4096\); now \d+ bytes/);
    expect(out).toMatch(/note: the temporaries of instruction f put in blocks of their own/);
    expect(() => execFileSync("node", [CLI, "build", p.file, "--quiet", "--stack-auto", "off"], { stdio: "pipe" })).toThrow(/needs 4352 bytes of stack/);
    expect(() => execFileSync("node", [CLI, "build", p.file, "--quiet", "--stack-auto", "maybe"], { stdio: "pipe" })).toThrow(/--stack-auto must be on or off/);
  });
});
