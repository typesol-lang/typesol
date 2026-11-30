// Labeled break / continue and logical assignment, each run against the same code in JavaScript, and the forms refused.
import { fileURLToPath } from "node:url";
import { beforeAll, describe, expect, it } from "vitest";
import { BN, SYSTEM_PROGRAM, compileErrors, decodeAccount, deployFile, expectOk, fundedSigner, ix, pda, send, type Deployed, type Meta } from "../harness.js";

/** The fixture's functions in JavaScript (the same source, bigint for u64). */
const js = {
  grid(n: bigint, skipAt: bigint, stopAt: bigint): bigint {
    let acc = 0n;
    outer: for (let i = 0n; i < n; i++) {
      for (let j = 0n; j < n; j++) {
        if (j === skipAt) continue outer;
        if (i * n + j === stopAt) break outer;
        acc = acc * 3n + i * 10n + j;
        acc %= 1000000007n;
      }
      acc += 1n;
    }
    return acc;
  },
  deep(n: bigint): bigint {
    let acc = 0n;
    a: for (let i = 0n; i < n; i++) {
      b: for (let j = 0n; j < n; j++) {
        for (let k = 0n; k < n; k++) {
          if (k > j) continue b;
          if (i + j + k === n + 1n) continue a;
          if (i * j * k === 8n) break a;
          if (k === 2n && j === 3n) break b;
          acc = (acc * 7n + i * 100n + j * 10n + k) % 1000000007n;
        }
      }
    }
    return acc;
  },
  lists(xs: bigint[], limit: bigint): bigint {
    const ys = [1n, 2n, 3n, 4n];
    let acc = 0n;
    let i = 0n;
    rows: while (i < 6n) {
      i++;
      cols: for (const y of ys) {
        for (const x of xs) {
          if (x === y) continue cols;
          if (x + y + i > limit) continue rows;
          acc = (acc * 5n + x * 3n + y + i) % 1000000007n;
        }
        acc += 100n;
      }
      acc += 7n;
    }
    return acc;
  },
  repeat(n: bigint): bigint {
    let i = 0n;
    let acc = 0n;
    again: do {
      i++;
      for (let j = 0n; j < 3n; j++) {
        if ((i + j) % 4n === 0n) continue again;
        acc += i * j + 1n;
      }
    } while (i < n);
    return acc;
  },
  block(a: bigint): bigint {
    let n = 1n;
    done: {
      if (a > 5n) break done;
      n = 2n;
      for (let i = 0n; i < a; i++) if (i === 2n) break done;
      n = 3n;
    }
    return n;
  },
};

type State = { f: boolean; g: boolean; best: bigint | null; at: { x: bigint; y: bigint } | null; calls: bigint };

const jsState = {
  logic(s: State, f: boolean, g: boolean, v: boolean): bigint {
    const note = (b: boolean) => {
      s.calls += 1n;
      return b;
    };
    s.f = f;
    s.g = g;
    s.calls = 0n;
    s.f ||= note(v);
    s.g &&= note(v);
    let l = f;
    l ||= note(!v);
    let m = g;
    m &&= note(!v);
    return (l ? 1n : 0n) + (m ? 2n : 0n);
  },
  fill(s: State, start: bigint | null, v: bigint): bigint {
    const seen = (x: bigint) => {
      s.calls += 1n;
      return x;
    };
    s.best = start;
    s.at = null;
    s.calls = 0n;
    s.best ??= seen(v);
    s.best ??= seen(v + 1n);
    s.at ??= { x: seen(v), y: 2n };
    s.at ??= { x: seen(0n), y: 0n };
    let o: bigint | null = start;
    o ??= seen(v * 2n);
    return o;
  },
};

describe("labeled statements and logical assignment", () => {
  let d: Deployed;
  beforeAll(async () => {
    d = await deployFile(fileURLToPath(new URL("../fixtures/flow-syntax.ts", import.meta.url)));
  });
  const ret = async (name: string, args: Record<string, unknown>, accounts: Meta[] = []) => {
    const payer = await fundedSigner(d.svm);
    const r = expectOk(await send(d.svm, payer, [ix(d, name, args, accounts)]));
    return Buffer.from(r.returnData().data()).readBigUInt64LE(0);
  };

  it("break and continue to labeled for loops, nested three deep", async () => {
    for (const [n, skip, stop] of [
      [4n, 9n, 99n],
      [5n, 3n, 99n],
      [5n, 2n, 13n],
      [6n, 9n, 8n],
      [3n, 0n, 0n],
    ])
      expect(await ret("grid", { n: new BN(n.toString()), skip_at: new BN(skip.toString()), stop_at: new BN(stop.toString()) })).toBe(js.grid(n, skip, stop));
    for (const n of [0n, 3n, 5n, 7n]) expect(await ret("deep", { n: new BN(n.toString()) })).toBe(js.deep(n));
  });

  it("continue to labeled while, for … of and do … while loops; break out of a labeled block", async () => {
    for (const [xs, limit] of [
      [[5n, 6n], 100n],
      [[2n, 9n, 1n], 12n],
      [[3n], 7n],
      [[], 3n],
    ] as [bigint[], bigint][])
      expect(await ret("lists", { xs: xs.map((x) => new BN(x.toString())), limit: new BN(limit.toString()) })).toBe(js.lists(xs, limit));
    for (const n of [1n, 4n, 9n]) expect(await ret("repeat", { n: new BN(n.toString()) })).toBe(js.repeat(n));
    for (const a of [0n, 1n, 2n, 3n, 6n]) expect(await ret("block", { a: new BN(a.toString()) })).toBe(js.block(a));
  });

  it("||=, &&= and ??= run the right side, and write, only when JavaScript does", async () => {
    const admin = await fundedSigner(d.svm);
    const [addr] = await pda(d.programId, ["state", admin.address]);
    const state: Meta = { address: addr, writable: true };
    expectOk(await send(d.svm, admin, [ix(d, "setup", {}, [{ address: admin.address, signer: admin, writable: true }, state, { address: SYSTEM_PROGRAM }])]));
    const read = (): State => {
      // A fixed-layout Option is { is_some, value } in the IDL.
      type Opt<T> = { is_some: boolean; value: T };
      const s = decodeAccount<{ f: boolean; g: boolean; best: Opt<BN>; at: Opt<{ x: BN; y: BN }>; calls: BN }>(d, d.svm, "State", addr);
      return {
        f: s.f,
        g: s.g,
        best: s.best.is_some ? BigInt(s.best.value.toString()) : null,
        at: s.at.is_some ? { x: BigInt(s.at.value.x.toString()), y: BigInt(s.at.value.y.toString()) } : null,
        calls: BigInt(s.calls.toString()),
      };
    };
    for (const f of [false, true])
      for (const g of [false, true])
        for (const v of [false, true]) {
          const before = read();
          const got = await ret("logic", { f, g, v }, [state]);
          const model = { ...before };
          expect(got).toBe(jsState.logic(model, f, g, v));
          expect(read()).toEqual(model);
        }
    for (const start of [null, 4n])
      for (const v of [1n, 9n]) {
        const before = read();
        const got = await ret("fill", { start: start === null ? null : new BN(start.toString()), v: new BN(v.toString()) }, [state]);
        const model = { ...before };
        expect(got).toBe(jsState.fill(model, start, v));
        expect(read()).toEqual(model);
      }
  });

  const head = `import { type Mut, type u64, type Option } from "typesol";\nexport interface S { n: u64; b: boolean; o: Option<u64> }\n`;
  const errors = (body: string) => compileErrors(head + body);

  it("refuses the label and logical-assignment forms it does not support", () => {
    expect(errors(`export function f(a: u64): u64 { let n = 0n; l: if (a > 1n) { n = 1n; } return n; }`)).toBe(
      "a label goes on a loop or a block: l: for (…) { … } (break / continue l) or l: { … } (break l)",
    );
    expect(errors(`export function f(a: u64): u64 { let n = 0n; x: y: for (let i = 0n; i < a; i++) { n++; } return n; }`)).toBe(
      "one label per statement: break and continue name the nearest one",
    );
    expect(
      errors(`export function f(a: u64): u64 { let n = 0n; x: for (let i = 0n; i < a; i++) { x: for (let j = 0n; j < a; j++) { n++; } } return n; }`),
    ).toMatch(/Duplicate label 'x'/);
    expect(errors(`export function f(s: Mut<S>, a: u64): void { s.n ||= a; }`)).toBe(
      "||= works on booleans; on u64 JavaScript would test for 0n: write if (…) s.n = …",
    );
    expect(errors(`export function f(s: Mut<S>, a: u64): void { let x = a; x &&= 2n; s.n = x; }`)).toBe(
      "&&= works on booleans; on u64 JavaScript would test for 0n: write if (…) x = …",
    );
    expect(errors(`export function f(s: Mut<S>, a: u64): void { s.n ??= a; }`)).toBe("??= needs an Option on the left (u64 is never null): write s.n = …");
    // The forms that compile.
    expect(errors(`export function f(s: Mut<S>, a: u64, c: boolean): void { s.b ||= c; s.b &&= !c; s.o ??= a; }`)).toBe("");
  });
});
