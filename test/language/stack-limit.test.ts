// SBF's stack limits: a function over its frame, a call that passes arguments past it, and on SBPF v1/v2 a frame over
// 32,767 bytes or a call path over 256 KiB are build errors naming the instruction or helper, not memory corruption.
import { type Instruction, type KeyPairSigner, generateKeyPairSigner } from "@solana/kit";
import { FailedTransactionMetadata, LiteSVM } from "litesvm";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { beforeAll, describe, expect, it } from "vitest";
import { build, generate } from "../../src/compiler/index.js";
import { backendStackError, deepestCallPath, STACK_TOTAL_V1 } from "../../src/compiler/toolchain.js";
import { type Deployed, compileErrors, deployFile, fundedSigner, send } from "../harness.js";

const FRAMES = fileURLToPath(new URL("../fixtures/frames.ts", import.meta.url));

// These programs fail with the build's other layouts turned off (stackAuto: false, as `const STACK_AUTO = false` or
// `--stack-auto off`); test/language/stack-auto.test.ts builds and runs the ones those layouts make fit.
const program = (body: string, sbpf: "v0" | "v1" | "v2" = "v0", stackAuto = false) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "typesol-stack-"));
  const file = path.join(dir, "p.ts");
  writeFileSync(
    file,
    `import { type Account, type FixedArray, type u64, type u8 } from "typesol";
export interface Big { xs: FixedArray<u64, 250>; tag: u64 }
export interface Holder { bump: u8; b: Big }
${body}
`,
  );
  return () => build(file, path.join(dir, "out"), "11111111111111111111111111111112", { sbpf, stackAuto });
};

describe("stack frame limit", () => {
  it("refuses copies that do not fit, naming the instruction", () => {
    const b = program(`export function f(h: Account<Holder>): u64 {
  const q: Big = h.b;
  const r: Big = h.b;
  const s: Big = h.b;
  return q.tag + r.tag + s.tag;
}`);
    expect(b).toThrow(/instruction f \(with the helpers inlined into it\) needs \d+ bytes of stack; SBPF v0 gives each function 4096/);
  });

  it("counts helpers inlined into the instruction", () => {
    const b = program(`function sum(h: Account<Holder>): u64 {
  const q: Big = h.b;
  const r: Big = h.b;
  const s: Big = h.b;
  return q.tag + r.tag + s.tag;
}
export function f(h: Account<Holder>): u64 {
  return sum(h);
}`);
    expect(b).toThrow(/(instruction f \(with the helpers inlined into it\)|helper sum\(\)) needs \d+ bytes of stack/);
  });

  it("lifts the 4 KiB limit on SBPF v1 and v2, whose frames are sized per function", () => {
    const body = `export function f(h: Account<Holder>): u64 {
  const q: Big = h.b;
  const r: Big = h.b;
  const s: Big = h.b;
  return q.tag + r.tag + s.tag;
}`;
    expect(program(body, "v1")).not.toThrow();
    expect(program(body, "v2")).not.toThrow();
  });

  it("builds the same code with references instead of copies", () => {
    const b = program(`export function f(h: Account<Holder>): u64 {
  const q = h.b;
  const r = h.b;
  const s = h.b;
  return q.tag + r.tag + s.tag;
}`);
    expect(b).not.toThrow();
  });

  it("names the biggest locals, and points at @heap and @noinline", () => {
    const tooBig = readFileSync(FRAMES, "utf8")
      .replace("/** @noinline */\n", "")
      .replace(/\/\*\* @heap \*\/\n\s*/g, "");
    const dir = mkdtempSync(path.join(os.tmpdir(), "typesol-stack-"));
    const file = path.join(dir, "frames.ts");
    writeFileSync(file, tooBig);
    const b = () => build(file, path.join(dir, "out"), "11111111111111111111111111111112", { stackAuto: false });
    expect(b).toThrow(/instruction entry \(with the helpers inlined into it\) needs \d+ bytes of stack; SBPF v0 gives each function 4096/);
    expect(b).toThrow(/biggest locals: 1284 bytes: `(logData|second)`/);
    expect(b).toThrow(/locals of the helpers inlined into it, among `ids` \(finish\(\)\), `more` \(finish\(\)\)/);
    expect(b).toThrow(/\/\*\* @heap \*\/ .*\/\*\* @noinline \*\//);
  });
});

describe("@noinline helpers and @heap locals", () => {
  let d: Deployed;
  let payer: KeyPairSigner;
  let nonce = 0;
  beforeAll(async () => {
    d = await deployFile(FRAMES);
    payer = await fundedSigner(d.svm);
  });
  const run = async (tag: number) => {
    const r = await send(d.svm, payer, [{ programAddress: d.programId, accounts: [], data: new Uint8Array([tag, nonce++ & 0xff]) } as Instruction]);
    if (r instanceof FailedTransactionMetadata) throw new Error(`${String(r.err())}\n${r.meta().logs().join("\n")}`);
    return Buffer.from(r.returnData().data());
  };

  it("gives a @noinline helper a frame of its own", async () => {
    expect(await run(0)).toEqual(Buffer.from([0, 9]));
    const c = generate(FRAMES).c;
    expect(c).toContain("__attribute__((noinline)) static uint64_t fn_finish(TsParams *params, uint8_t p_first)");
    expect(c).toMatch(/^static uint64_t fn_record\(/m);
  });

  it("keeps a @heap list on the heap, one allocation per declaration even in a loop", async () => {
    expect(await run(1)).toEqual(Buffer.from([7, 1, 1]));
    // 64 passes: each list and struct built again (1 + 2 + i), in one allocation each.
    expect((await run(2)).readBigUInt64LE(0)).toBe(BigInt(64 * 3 + (63 * 64) / 2));
  });

  const src = (body: string, extra = "") =>
    `import { type FixedVec, type u64, type u8, fixedVec, log } from "typesol";\nexport interface P { x: u64 }\n${extra}\n/** @fallback */\nexport function entry(): void {\n${body}\n}`;

  it("refuses @heap outside an instruction, on values, and past the heap", () => {
    expect(compileErrors(src("  /** @heap */\n  const b: FixedVec<u8, 64> = fixedVec([]);\n  log(b.length);"))).toBe("");
    expect(compileErrors(src("  /** @heap */\n  const p: P = { x: 1n };\n  log(p.x);"))).toBe("");
    expect(compileErrors(src("  h();", "function h(): void {\n  /** @heap */\n  const b: FixedVec<u8, 64> = fixedVec([]);\n  log(b.length);\n}"))).toContain(
      "@heap locals belong to instructions: a helper may run many times per instruction and the heap is never freed",
    );
    expect(compileErrors(src("  /** @heap */\n  const n = 5n;\n  log(n);"))).toContain("@heap is for a local list or struct declared with its type");
    expect(compileErrors(src("  /** @heap */\n  const b: FixedVec<u64, 5000> = fixedVec([]);\n  log(b.length);"))).toContain(
      "this local takes 40004 bytes and the heap holds 32760 (raise HEAP_SIZE_KIB, at most 256)",
    );
  });

  it("refuses a closure for a @noinline helper (it would be expanded where called)", () => {
    const extra = "/** @noinline */\nfunction apply(f: (x: u64) => u64, v: u64): u64 {\n  return f(v);\n}";
    expect(compileErrors(src("  const k = 2n;\n  log(apply((x) => x * k, 3n));", extra))).toContain(
      "apply() is @noinline, but given a closure it is expanded where it is called: pass a named function",
    );
  });
});

/** A program file in a fresh directory; `build` builds it for an SBPF version. */
const file = (name: string, text: string) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "typesol-stack-"));
  const f = path.join(dir, `${name}.ts`);
  writeFileSync(f, text);
  let n = 0;
  return {
    f,
    build: (sbpf: "v0" | "v1" | "v2", stackAuto = false) =>
      build(f, path.join(dir, `out-${sbpf}-${n++}`), "11111111111111111111111111111112", { sbpf, stackAuto }),
  };
};
const HEAD = `import { type FixedVec, type u8, fixedVec, instructionData, setReturnData, u64 } from "typesol";\n`;
const range = (n: number) => Array.from({ length: n }, (_, i) => i + 1);
/** `n` live 2,000-byte lists, each [tag, tag]: the sum of their second elements and lengths, 9 each for tag 7. */
const lists = (n: number) =>
  range(n)
    .map((i) => `  const l${i}: FixedVec<u8, 2000> = fixedVec([tag]);`)
    .join("\n") +
  "\n" +
  range(n)
    .map((i) => `  l${i}.push(tag);`)
    .join("\n") +
  "\n  let acc = 0n;\n" +
  range(n)
    .map((i) => `  acc += u64(l${i}.get(1n)) + l${i}.length;`)
    .join("\n");
/** An instruction with `n` live 2,000-byte lists; returns 9n for tag 7. */
const listsProgram = (n: number) =>
  `${HEAD}/** @fallback */\nexport function entry(): void {\n  const d = instructionData();\n  const tag = d.readU8(0n);\n${lists(n)}\n  const out: FixedVec<u8, 8> = fixedVec([]);\n  out.pushLE(acc);\n  setReturnData(out);\n}\n`;
/** A chain of `h` @noinline helpers, each calling the next with `l` live 2,000-byte lists of its own; returns h·l·9 + 1 for tag 7. */
const chainProgram = (h: number, l: number) =>
  HEAD +
  range(h)
    .map((k) => `/** @noinline */\nfunction h${k}(tag: u8, rest: u64): u64 {\n${lists(l)}\n  return acc + ${k < h ? `h${k + 1}(tag, rest)` : "rest"};\n}\n`)
    .join("") +
  `/** @fallback */\nexport function entry(): void {\n  const d = instructionData();\n  const out: FixedVec<u8, 8> = fixedVec([]);\n  out.pushLE(h1(d.readU8(0n), 1n));\n  setReturnData(out);\n}\n`;

/** Load a built program into a fresh LiteSVM and send one instruction with no accounts: the return data. */
const runSo = async (so: string, data: number[]) => {
  const svm = new LiteSVM();
  const programId = (await generateKeyPairSigner()).address;
  svm.addProgramFromFile(programId, so);
  const payer = await fundedSigner(svm);
  const r = await send(svm, payer, [{ programAddress: programId, accounts: [], data: new Uint8Array(data) } as Instruction]);
  if (r instanceof FailedTransactionMetadata) throw new Error(`${String(r.err())}\n${r.meta().logs().join("\n")}`);
  return Buffer.from(r.returnData().data());
};

describe("the SBF backend's frame messages", () => {
  // A frame at exactly 4096 bytes passes -Wframe-larger-than=4096; the calls to many() pass four of their nine
  // arguments on the stack, past the frame, and clang's SBF backend says so on stderr while it exits 0. Built anyway,
  // this program returned 0x2048 where 0x32 is right.
  const overwrite = file(
    "overwrite",
    `${HEAD}/** @noinline */
function many(a: u64, b: u64, c: u64, d: u64, e: u64, f: u64, g: u64, h: u64, l: FixedVec<u8, 1990>): u64 {
  const loc: FixedVec<u8, 2000> = fixedVec([]);
  loc.push(1n);
  return a + b + c + d + e + f + g + h + loc.length + l.length;
}
/** @fallback */
export function entry(): void {
  const d = instructionData();
  const tag = d.readU8(0n);
  const l1: FixedVec<u8, 1990> = fixedVec([tag]);
  const l2: FixedVec<u8, 2000> = fixedVec([tag]);
  l1.push(tag); l2.push(tag);
  const t = d.readU64(1n);
  const out: FixedVec<u8, 16> = fixedVec([]);
  out.pushLE(many(t, t, t, t, t, t, t, t, l1) + many(t, 1n, 2n, 3n, 4n, 5n, 6n, 7n, l1) + u64(l2.get(1n)));
  setReturnData(out);
}
`,
  );

  it("refuses a call that passes arguments past a full v0 frame, naming the instruction and the helper", () => {
    const b = () => overwrite.build("v0");
    expect(b).toThrow(
      /instruction entry \(with the helpers inlined into it\): a call passes arguments on the stack past the end of the 4096-byte frame of SBPF v0/,
    );
    expect(b).toThrow(/helpers it calls with more than 5 arguments in C .*: many\(\)$/m);
    expect(b).toThrow(/Give the called helper fewer parameters/);
  });

  it("builds the same program for SBPF v1, where it computes the right result", async () => {
    const so = overwrite.build("v1").soPath;
    expect((await runSo(so, [7, 1, 0, 0, 0, 0, 0, 0, 0])).readBigUInt64LE(0)).toBe(0x32n);
  });

  it("lays it out to fit on v0 when allowed to, and it then computes the right result", async () => {
    const r = overwrite.build("v0", true);
    expect(r.stack!.actions.length).toBeGreaterThan(0);
    expect((await runSo(r.soPath, [7, 1, 0, 0, 0, 0, 0, 0, 0])).readBigUInt64LE(0)).toBe(0x32n);
  });

  it("turns both backend messages into errors, and ignores other output", () => {
    const call =
      "Error: A function call in method ix_entry overwrites values in the frame. Please, decrease stack usage or remove parameters from the call. The function call may cause undefined behavior during execution.\n";
    const offset =
      "Error: Function fn_settle Stack offset of 4344 exceeded max offset of 4096 by 248 bytes, please minimize large stack variables. Estimated function frame size: 4352 bytes. Exceeding the maximum stack offset may cause undefined behavior during execution.\n";
    expect(backendStackError("")).toBeUndefined();
    expect(backendStackError("p.c:3:1: warning: something else\n")).toBeUndefined();
    expect(backendStackError(call + call)?.message).toMatch(/^instruction entry \(with the helpers inlined into it\): a call passes arguments/);
    expect(backendStackError(offset)?.message).toMatch(/^helper settle\(\) needs a stack offset of 4344 bytes; its frame allows 4096/);
  });
});

describe("SBPF v1 and v2 stack limits", () => {
  it("refuses a frame over 32,767 bytes (its offsets would not fit the 16-bit field)", () => {
    // 18 lists: a 36,288-byte frame, which built silently and returned 0x9b instead of 0xa2.
    const p = file("lists18", listsProgram(18));
    for (const sbpf of ["v1", "v2"] as const)
      expect(() => p.build(sbpf)).toThrow(
        new RegExp(`instruction entry \\(with the helpers inlined into it\\) needs \\d+ bytes of stack; SBPF ${sbpf} allows one function at most 32767`),
      );
    expect(() => file("lists20", listsProgram(20)).build("v1")).toThrow(/needs \d+ bytes of stack; SBPF v1 allows one function at most 32767/);
  });

  it("keeps some of the lists on the heap to fit when allowed to, and returns the same", async () => {
    const p = file("lists18", listsProgram(18));
    for (const sbpf of ["v1", "v2"] as const) {
      const r = p.build(sbpf, true);
      expect(r.stack!.actions.filter((a) => a.action === "heap").length).toBeGreaterThan(0);
      expect((await runSo(r.soPath, [7])).readBigUInt64LE(0)).toBe(18n * 9n);
    }
  });

  it("builds and runs a frame just under it", async () => {
    const p = file("lists16", listsProgram(16));
    for (const sbpf of ["v1", "v2"] as const) expect((await runSo(p.build(sbpf).soPath, [7])).readBigUInt64LE(0)).toBe(16n * 9n);
  });

  it("refuses a call path whose frames pass 256 KiB, naming the path", () => {
    // 13 helpers of 20,224 bytes each and the entrypoint: 265,024 bytes, an access violation at run time.
    const p = file("chain13", chainProgram(13, 10));
    for (const sbpf of ["v1", "v2"] as const) {
      const b = () => p.build(sbpf);
      expect(b).toThrow(new RegExp(`the deepest call path needs 265024 bytes of stack; SBPF ${sbpf} gives all the frames of a call path together 262144`));
      expect(b).toThrow(/path \(function and frame bytes\): entrypoint \d+ -> instruction entry \d+ -> h1\(\) 20224 -> h2\(\) 20224 .* -> h13\(\) \d+/);
    }
  });

  it("builds and runs a call path just under it, measured on the linked program", async () => {
    const p = file("chain12", chainProgram(12, 10));
    for (const sbpf of ["v1", "v2"] as const) {
      const so = p.build(sbpf).soPath;
      const deepest = deepestCallPath(readFileSync(so));
      expect(deepest.bytes).toBe(244800);
      expect(deepest.bytes).toBeLessThanOrEqual(STACK_TOTAL_V1);
      expect(deepest.path).toHaveLength(14); // entrypoint, the instruction, 12 helpers
      expect(deepest.indirect).toBe(0);
      expect((await runSo(so, [7])).readBigUInt64LE(0)).toBe(12n * 10n * 9n + 1n);
    }
  });

  it("follows the calls clang left after inlining: a helper inlined into its caller still calls its callee", () => {
    // mid() is small and inlined into the instruction; the instruction then calls big() itself. A call graph taken
    // from the source and restricted to the functions clang kept would lose the instruction -> big() edge.
    const big = (k: number) => `/** @noinline */\nfunction big${k}(tag: u8, rest: u64): u64 {\n${lists(10)}\n  return acc + rest;\n}\n`;
    const text =
      HEAD +
      range(13)
        .map((k) => big(k).replace("return acc + rest;", k < 13 ? `return acc + mid${k}(tag, rest);` : "return acc + rest;"))
        .join("") +
      range(12)
        .map((k) => `function mid${k}(tag: u8, rest: u64): u64 {\n  return big${k + 1}(tag, rest) + 1n;\n}\n`)
        .join("") +
      `/** @fallback */\nexport function entry(): void {\n  const d = instructionData();\n  const out: FixedVec<u8, 8> = fixedVec([]);\n  out.pushLE(big1(d.readU8(0n), 1n));\n  setReturnData(out);\n}\n`;
    const p = file("inlined", text);
    expect(generate(p.f).c).not.toMatch(/__attribute__\(\(noinline\)\) static uint64_t fn_mid/);
    expect(() => p.build("v1")).toThrow(/the deepest call path needs \d+ bytes of stack; SBPF v1 gives all the frames of a call path together 262144/);
  });
});
