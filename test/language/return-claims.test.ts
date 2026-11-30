// `return` from inside loops holding loadAccountMut views, in helpers and closures: the views end with the function,
// so the caller loads the same accounts again afterwards, and the writes before the return stay. Each run is compared
// with the same code in JavaScript, on two counters.
import { generateKeyPairSigner, lamports, type Address } from "@solana/kit";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import { beforeAll, describe, expect, it } from "vitest";
import { BN, acct, deployFile, expectOk, fundedSigner, ix, send, type Deployed } from "../harness.js";

type C = { a: bigint; b: bigint };
const after = (c: C) => {
  c.a += 100n;
  c.b += 1000n;
};
const firstOver = (c: C, limit: bigint): bigint => {
  for (let i = 0n; i < 4n; i++) {
    c.a += 1n;
    if (c.a > limit) return i;
  }
  return 99n;
};
const otherLoops = (c: C, stopAt: bigint): bigint => {
  for (const s of [1n, 2n, 3n]) {
    c.a += s;
    if (s === stopAt) return s;
  }
  let k = 0n;
  do {
    c.b += 10n;
    k += 1n;
    if (k + 3n === stopAt) return k;
  } while (k < 3n);
  return 0n;
};
const otherLoops2 = (c: C, stopAt: bigint): bigint => {
  for (let i = 0n; i < 3n; i++) {
    c.b += 100n;
    if (i === stopAt) return i + 7n;
  }
  return 0n;
};

/** The fixture's instructions in JavaScript; a and b are the two counters. */
const js: Record<string, (c: C, x: bigint) => void> = {
  return_value(c, limit) {
    const i = firstOver(c, limit);
    const j = firstOver(c, limit + 2n);
    after(c);
    c.b += i * 10n + j;
  },
  return_nested(c, stopAt) {
    (() => {
      for (let i = 0n; i < 3n; i++) {
        c.a += 1n;
        for (let j = 0n; j < 3n; j++) {
          c.b += 10n;
          if (i * 3n + j === stopAt) return;
        }
      }
    })();
    after(c);
  },
  return_other_loops(c, stopAt) {
    const r = otherLoops(c, stopAt);
    c.a += r * 1000n;
    c.a += otherLoops2(c, stopAt);
    c.b += 1n;
  },
  closure_return(c, limit) {
    const firstAbove = (lim: bigint): bigint => {
      for (let i = 0n; i < 4n; i++) {
        c.a += 1n;
        if (c.a > lim) return i;
      }
      return 99n;
    };
    const x = firstAbove(limit);
    const y = firstAbove(limit + 1n);
    after(c);
    c.b += x * 10n + y;
  },
  instruction_return(c, stopAt) {
    for (let i = 0n; i < 3n; i++) {
      c.a += 1n;
      if (i === stopAt) return;
    }
    after(c);
  },
};

describe("return from loops holding loadAccountMut views", () => {
  let d: Deployed;
  const disc = createHash("sha256").update("account:Counter").digest().subarray(0, 8);
  const counter = async (n: bigint) => {
    const a = (await generateKeyPairSigner()).address;
    const data = Buffer.alloc(16);
    disc.copy(data);
    data.writeBigUInt64LE(n, 8);
    d.svm.setAccount({ address: a, data: new Uint8Array(data), executable: false, lamports: lamports(10_000_000n), programAddress: d.programId, space: 16n });
    return a;
  };
  const count = (a: Address) => Buffer.from(acct(d.svm, a).data).readBigUInt64LE(8);
  beforeAll(async () => {
    d = await deployFile(fileURLToPath(new URL("../fixtures/return-claims.ts", import.meta.url)));
  });

  const run = async (name: string, arg: string, x: bigint) => {
    const payer = await fundedSigner(d.svm);
    const [a, b] = [await counter(3n), await counter(5n)];
    expectOk(
      await send(d.svm, payer, [
        ix(d, name, { [arg]: new BN(x.toString()) }, [
          { address: payer.address, signer: payer },
          { address: a, writable: true },
          { address: b, writable: true },
        ]),
      ]),
    );
    const model = { a: 3n, b: 5n };
    js[name]!(model, x);
    expect({ a: count(a), b: count(b) }).toEqual(model);
  };

  it("a helper returns a value from inside the loop, and is called again", async () => {
    for (const limit of [0n, 3n, 4n, 6n, 99n]) await run("return_value", "limit", limit);
  });

  it("a helper returns from the inner of two loops holding views", async () => {
    for (const stopAt of [0n, 1n, 4n, 8n, 99n]) await run("return_nested", "stop_at", stopAt);
  });

  it("returns from for … of and do … while", async () => {
    for (const stopAt of [0n, 1n, 2n, 3n, 4n, 5n, 6n, 99n]) await run("return_other_loops", "stop_at", stopAt);
  });

  it("a closure returns from inside its loop, and is called again", async () => {
    for (const limit of [0n, 3n, 4n, 6n, 99n]) await run("closure_return", "limit", limit);
  });

  it("an instruction returns from its own loop", async () => {
    for (const stopAt of [0n, 2n, 99n]) await run("instruction_return", "stop_at", stopAt);
  });
});
