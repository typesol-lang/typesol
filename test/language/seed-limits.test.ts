// The run-time check of Solana's seed limits (at most 32 bytes per seed, 16 seeds with the bump) is left out where the
// compiler proved a seed list within them: every seed of a length known at compile time (a key, an integer, an enum, a
// literal or constant string) and the count checked when the list is read. A list with a string value keeps the
// check, and fails as before: 2006 for a seed over 32 bytes. The account-creating helpers (create, createIfNeeded,
// createPda, token creates) are one copy each, so they leave the check out only in a program whose every list is fit.
import { mkdtempSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { getAddressDecoder, getProgramDerivedAddress } from "@solana/kit";
import { beforeAll, describe, expect, it } from "vitest";
import { generate } from "../../src/compiler/index.js";
import { BN, SYSTEM_PROGRAM, acct, customError, deployFile, expectOk, fundedSigner, ix, pda, send, type Deployed } from "../harness.js";
import { pk } from "../ports-helpers.js";

const HEAD = `import { type AccountInfo, type Init, type Mut, type Pubkey, type Seeds, type Signer, type SystemProgram, type u8, type u64, findProgramAddress, requirePda } from "typesol";

export interface Box {
  n: u64;
  bump: u8;
}

const TAG = "tagged";
`;
const BY_KEY = `
export function byKey(payer: Mut<Signer>, box: Init<Box>, systemProgram: SystemProgram, n: u64): void {
  box.bump = box.create(payer, ["box", payer.key, n]);
  box.n = n;
}

export function derive(key: Pubkey, n: u64, program: Pubkey): Pubkey {
  return findProgramAddress([TAG, key, n], program);
}

export function check(payer: Signer, box: Seeds<AccountInfo, ["box", "@payer", "@n"]>, n: u64): void {}
`;
const BY_NAME = `
export function byName(payer: Mut<Signer>, box: Init<Box>, systemProgram: SystemProgram, name: string): void {
  box.bump = box.create(payer, ["named", name]);
}

export function deriveNamed(name: string, program: Pubkey): Pubkey {
  return findProgramAddress([name], program);
}

export function requireNamed(target: AccountInfo, name: string, bump: u8): void {
  requirePda(target, [name], bump);
}
`;

function write(name: string, source: string): string {
  const file = path.join(mkdtempSync(path.join(os.tmpdir(), "typesol-seed-limits-")), `${name}.ts`);
  writeFileSync(file, source);
  return file;
}

describe("seed limits", () => {
  it("are not checked at run time for lists of known lengths, and are for a string value", () => {
    const fit = generate(write("fit", HEAD + BY_KEY)).c;
    expect(fit).toContain("#define TS_PDA_SEEDS_FIT 1");
    expect(fit).toMatch(/ts_find_pda_fit\(seeds\d+, 3,/); // findProgramAddress([TAG, key, n])
    expect(fit).toContain("ts_find_pda_fit(cs_box, 3,"); // Seeds<…> without a stored bump
    expect(fit).not.toMatch(/ts_find_pda\(|ts_require_pda\(|ts_create_pda_address\(/);

    const mixed = generate(write("mixed", HEAD + BY_KEY + BY_NAME)).c;
    expect(mixed).not.toContain("TS_PDA_SEEDS_FIT");
    expect(mixed).toMatch(/ts_find_pda\(seeds\d+, 1,/); // findProgramAddress([name])
    expect(mixed).toMatch(/ts_require_pda\(a_target, seeds\d+, 2,/);
    expect(mixed).toMatch(/ts_find_pda_fit\(seeds\d+, 3,/); // the fit list in the same program
  });

  describe("in a program with both kinds", () => {
    let d: Deployed;
    beforeAll(async () => {
      d = await deployFile(write("mixed", HEAD + BY_KEY + BY_NAME));
    });

    it("derive the syscall's addresses either way", async () => {
      const payer = await fundedSigner(d.svm);
      for (let i = 0; i < 12; i++) {
        const program = (await fundedSigner(d.svm, 0n)).address;
        const [want] = await pda(program, ["tagged", payer.address, new Uint8Array(new BigUint64Array([BigInt(i)]).buffer)]);
        const r = expectOk(await send(d.svm, payer, [ix(d, "derive", { key: pk(payer.address), n: new BN(i), program: pk(program) }, [])]));
        expect(getAddressDecoder().decode(r.returnData().data())).toBe(want);
        const name = "n".repeat(i * 2 + 1);
        const [named] = await getProgramDerivedAddress({ programAddress: program, seeds: [name] });
        const s = expectOk(await send(d.svm, payer, [ix(d, "derive_named", { name, program: pk(program) }, [])]));
        expect(getAddressDecoder().decode(s.returnData().data())).toBe(named);
      }
    });

    it("create at the PDA, and a string seed over 32 bytes fails with 2006 as before", async () => {
      const payer = await fundedSigner(d.svm);
      const n = 7n;
      const [box] = await pda(d.programId, ["box", payer.address, new Uint8Array(new BigUint64Array([n]).buffer)]);
      const accounts = [{ address: payer.address, signer: payer, writable: true }, { address: box, writable: true }, { address: SYSTEM_PROGRAM }];
      expectOk(await send(d.svm, payer, [ix(d, "by_key", { n: new BN(n.toString()) }, accounts)]));
      expect(acct(d.svm, box).programAddress).toBe(d.programId);
      expectOk(await send(d.svm, payer, [ix(d, "check", { n: new BN(n.toString()) }, [{ address: payer.address, signer: payer }, { address: box }])]));

      const [named] = await pda(d.programId, ["named", new TextEncoder().encode("x".repeat(32))]);
      const at = (address: string) => [
        { address: payer.address, signer: payer, writable: true },
        { address: address as never, writable: true },
        { address: SYSTEM_PROGRAM },
      ];
      expectOk(await send(d.svm, payer, [ix(d, "by_name", { name: "x".repeat(32) }, at(named))]));
      // 33 bytes: no address exists, so any account passed is not the PDA (2006), here or in the body's derivations.
      const other = (await fundedSigner(d.svm, 0n)).address;
      expect(customError(await send(d.svm, payer, [ix(d, "by_name", { name: "x".repeat(33) }, at(other))]))).toBe(2006);
      expect(customError(await send(d.svm, payer, [ix(d, "derive_named", { name: "y".repeat(33), program: pk(d.programId) }, [])]))).toBe(2006);
      expect(customError(await send(d.svm, payer, [ix(d, "require_named", { name: "y".repeat(33), bump: 255 }, [{ address: other }])]))).toBe(2006);
    });
  });
});
