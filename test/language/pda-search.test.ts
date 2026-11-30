// The runtime's canonical-bump search tries the bumps 255 down to 1, as sol_try_find_program_address and
// Pubkey::find_program_address do (Agave: `for _ in 0..u8::MAX`, from bump 255): bump 0 is never tried, and seeds
// whose 255 attempts all land on the curve have no address. Run as SBF in LiteSVM with the hash and curve syscalls
// replaced, so that the test picks which bumps give an address (test/fixtures/pda-search/harness.c).
import { generateKeyPairSigner, type Address } from "@solana/kit";
import { LiteSVM } from "litesvm";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { findToolchain, linkSharedObject, sbfCflags } from "../../src/compiler/toolchain.js";
import { expectOk, fundedSigner, send } from "../harness.js";

const HARNESS = fileURLToPath(new URL("../fixtures/pda-search/harness.c", import.meta.url));
const tmp = mkdtempSync(path.join(os.tmpdir(), "typesol-pda-search-"));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

describe("canonical-bump search", () => {
  const svm = new LiteSVM();
  let program: Address;
  beforeAll(async () => {
    const tc = findToolchain("v0");
    const incs = tc.includes.flatMap((i, n) => (n < 2 ? ["-isystem", i] : ["-I", i]));
    const obj = path.join(tmp, "harness.o");
    const so = path.join(tmp, "harness.so");
    // The runtime's functions the harness does not call (ts_fail among them) are left unused.
    execFileSync(tc.clang, [...sbfCflags("v0"), "-Wno-unused-function", ...incs, "-o", obj, "-c", HARNESS]);
    linkSharedObject([obj], so, tc, [tc.compilerBuiltins]);
    program = (await generateKeyPairSigner()).address;
    svm.addProgramFromFile(program, so);
  });

  /** [found (0) or not, bump, attempts] for the bumps below `limit` giving an address. */
  async function search(fit: boolean, limit: number): Promise<[number, number, number]> {
    const payer = await fundedSigner(svm);
    const data = new Uint8Array([fit ? 1 : 0, limit & 0xff, limit >> 8]);
    const res = expectOk(await send(svm, payer, [{ programAddress: program, accounts: [], data }]));
    const r = res.returnData().data();
    return [r[0]!, r[1]!, r[2]! | (r[3]! << 8)];
  }

  for (const fit of [false, true])
    it(`${fit ? "ts_find_pda_fit" : "ts_find_pda"} tries 255 down to 1 and stops there`, async () => {
      expect(await search(fit, 256)).toEqual([0, 255, 1]); // every bump gives an address: the first, 255
      expect(await search(fit, 200)).toEqual([0, 199, 57]); // 255 down to 199
      expect(await search(fit, 2)).toEqual([0, 1, 255]); // bump 1, the last one tried
      // Only bump 0 would give an address: never tried, so none (the bump is not written), after 255 attempts.
      expect(await search(fit, 1)).toEqual([1, 0xaa, 255]);
      expect(await search(fit, 0)).toEqual([1, 0xaa, 255]);
    });
});
