// Labeled jumps (and a plain break) out of loops holding loadAccountMut views: the views are dropped, so the same
// accounts load again in the next pass and after the loop, and the writes before the jump stay. Each run is compared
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

/** The fixture's instructions in JavaScript; a and b are the two counters. */
const js: Record<string, (c: C, x: bigint, y: bigint) => void> = {
  break_outer(c, stopAt) {
    outer: for (let i = 0n; i < 3n; i++) {
      c.a += 1n;
      for (let j = 0n; j < 3n; j++) {
        c.b += 10n;
        if (i * 3n + j === stopAt) break outer;
      }
    }
    after(c);
  },
  continue_outer(c, skipAt) {
    outer: for (let i = 0n; i < 3n; i++) {
      c.a += 1n;
      for (let j = 0n; j < 3n; j++) {
        c.b += 10n;
        if (j === skipAt) continue outer;
        c.b += 5n;
      }
      c.a += 2n;
    }
    after(c);
  },
  block_break(c, stopAt) {
    done: {
      for (let i = 0n; i < 4n; i++) {
        c.a += 1n;
        if (i === stopAt) break done;
      }
      c.b += 7n;
    }
    after(c);
  },
  from_switch(c, at, mode) {
    outer: for (let i = 0n; i < 3n; i++) {
      c.a += 1n;
      for (let j = 0n; j < 3n; j++) {
        c.b += 10n;
        if (i * 3n + j === at)
          switch (mode) {
            case 0n:
              continue outer;
            case 1n:
              break outer;
            default:
              break;
          }
        c.b += 5n;
      }
    }
    after(c);
  },
  same_each_pass(c, passes) {
    outer: for (let i = 0n; i < passes; i++) {
      for (let j = 0n; j < 2n; j++) {
        c.b += 1n;
        continue outer;
      }
    }
    after(c);
  },
  plain_break(c, stopAt) {
    for (let i = 0n; i < 3n; i++) {
      c.a += 1n;
      if (i === stopAt) break;
    }
    after(c);
  },
};

describe("jumps out of loops holding loadAccountMut views", () => {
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
    d = await deployFile(fileURLToPath(new URL("../fixtures/label-claims.ts", import.meta.url)));
  });

  const run = async (name: string, args: Record<string, BN>, x: bigint, y = 0n) => {
    const payer = await fundedSigner(d.svm);
    const [a, b] = [await counter(3n), await counter(5n)];
    expectOk(
      await send(d.svm, payer, [
        ix(d, name, args, [
          { address: payer.address, signer: payer },
          { address: a, writable: true },
          { address: b, writable: true },
        ]),
      ]),
    );
    const model = { a: 3n, b: 5n };
    js[name]!(model, x, y);
    expect({ a: count(a), b: count(b) }).toEqual(model);
  };
  const n = (v: bigint) => new BN(v.toString());

  it("break outer from the inner loop, both bodies holding a view", async () => {
    for (const stopAt of [0n, 1n, 4n, 8n, 99n]) await run("break_outer", { stop_at: n(stopAt) }, stopAt);
  });

  it("continue outer from the inner loop: the next pass loads both again", async () => {
    for (const skipAt of [0n, 1n, 2n, 99n]) await run("continue_outer", { skip_at: n(skipAt) }, skipAt);
  });

  it("break out of a labeled block from inside the loop", async () => {
    for (const stopAt of [0n, 2n, 99n]) await run("block_break", { stop_at: n(stopAt) }, stopAt);
  });

  it("continue outer and break outer from a switch in the inner loop", async () => {
    for (const mode of [0n, 1n, 2n]) for (const at of [0n, 4n, 8n]) await run("from_switch", { at: n(at), mode: n(mode) }, at, mode);
  });

  it("claims the same account in consecutive passes reached through continue outer", async () => {
    for (const passes of [1n, 2n, 5n]) await run("same_each_pass", { passes: n(passes) }, passes);
  });

  it("a plain break drops the views too", async () => {
    for (const stopAt of [0n, 1n, 99n]) await run("plain_break", { stop_at: n(stopAt) }, stopAt);
  });
});
