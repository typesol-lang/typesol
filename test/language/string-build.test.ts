// Template literals and += build exactly the strings JS would, through the joined / in-place paths.
import { createHash } from "node:crypto";
import { mkdtempSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { generateKeyPairSigner } from "@solana/kit";
import { web3 } from "@anchor-lang/core";
import { beforeAll, describe, expect, it } from "vitest";
import { BN, acct, deployFile, expectOk, fundedSigner, ix, send, type Deployed } from "../harness.js";

describe("string building", () => {
  let d: Deployed;
  beforeAll(async () => {
    d = await deployFile(fileURLToPath(new URL("../fixtures/string-build.ts", import.meta.url)));
  });

  it("matches JS for templates, += and views taken before a string grows", async () => {
    const payer = await fundedSigner(d.svm);
    const key = (await generateKeyPairSigner()).address;
    const logs = expectOk(await send(d.svm, payer, [ix(d, "build", { n: new BN(42), word: "hé", key: new web3.PublicKey(key) }, [])])).logs();
    // The same program in JS.
    let s = "a";
    const before = s;
    s += "b";
    s += `${42}-${"hé"}`;
    const mid = s;
    for (let i = 0; i < 3; i++) s += `[${i}]`;
    let other = mid;
    other += "x";
    s += "y";
    expect(logs).toContain(`Program log: ${before}|${mid}|${s}|${other}`);
    expect(logs).toContain(`Program log: ww9C83noARSQVBnqmCUmaVdbJjmiwcV9j2LkXYMoUCV|${key}|true|7`);
    expect(logs).toContain("Program log: 1116ZscCbozHuFu1T1AEoBhJiua74AgrgCM158fmTUZ|false");
    // The same key at run time prints the same text as the folded constant.
    const low = "1116ZscCbozHuFu1T1AEoBhJiua74AgrgCM158fmTUZ";
    const again = expectOk(await send(d.svm, payer, [ix(d, "build", { n: new BN(1), word: "x", key: new web3.PublicKey(low) }, [])])).logs();
    expect(again).toContain(`Program log: ${low}|true`);
    expect(again).toContain(`Program log: ${low}`);
  });

  it("reads account text in each piece's turn", async () => {
    const payer = await fundedSigner(d.svm);
    const note = (await generateKeyPairSigner()).address;
    const data = Buffer.alloc(8 + 4 + 16);
    createHash("sha256").update("account:Note").digest().subarray(0, 8).copy(data);
    data.writeUInt32LE(3, 8);
    data.write("old", 12);
    d.svm.setAccount({
      address: note,
      data: new Uint8Array(data),
      executable: false,
      lamports: 10n ** 9n,
      programAddress: d.programId,
      space: BigInt(data.length),
    } as never);
    const logs = expectOk(await send(d.svm, payer, [ix(d, "reread", { to: "new" }, [{ address: note, writable: true }])])).logs();
    expect(logs).toContain("Program log: old!new");
    expect(logs).toContain("Program log: new!z");
    expect(Buffer.from(acct(d.svm, note).data).subarray(12, 13).toString()).toBe("z");
  });

  it("reads the left side of += before the right side runs, even when the right side assigns it", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "typesol-str-order-"));
    const file = path.join(dir, "order.ts");
    writeFileSync(
      file,
      `import { type FixedString, type Mut, type u64, log } from "typesol";
export interface Note {
  name: FixedString<16>;
}
function rename(note: Mut<Note>, to: string): string {
  note.name = to;
  return "C";
}
export function order(note: Mut<Note>, n: u64): void {
  let s = "A";
  const f = (): string => {
    s = "B";
    return "C";
  };
  s += f();
  log(s);
  s = "A";
  s += \`[\${f()}]\`;
  log(s);
  s = "A";
  s += \`\${f()}\`;
  log(s);
  s = \`\${n}\`;
  s += f();
  log(s);
  s = \`\${n}\`;
  s += \`<\${n}\${f()}>\`;
  log(s);
  const g = (): string => {
    s += "Z";
    return "C";
  };
  s = \`\${n}\`;
  s += g();
  log(s);
  let t = "A";
  t += "x";
  t += \`\${n}\`;
  log(t);
  note.name = "A";
  note.name += rename(note, "B");
  log(\`\${note.name}\`);
  note.name = "A";
  note.name += \`[\${rename(note, "B")}]\`;
  log(\`\${note.name}\`);
}
`,
    );
    const o = await deployFile(file);
    const payer = await fundedSigner(o.svm);
    const note = (await generateKeyPairSigner()).address;
    const data = Buffer.alloc(8 + 4 + 16);
    createHash("sha256").update("account:Note").digest().subarray(0, 8).copy(data);
    o.svm.setAccount({
      address: note,
      data: new Uint8Array(data),
      executable: false,
      lamports: 10n ** 9n,
      programAddress: o.programId,
      space: BigInt(data.length),
    } as never);
    const logs = expectOk(await send(o.svm, payer, [ix(o, "order", { n: new BN(7) }, [{ address: note, writable: true }])]))
      .logs()
      .filter((l) => l.startsWith("Program log: "))
      .map((l) => l.slice("Program log: ".length));
    // The same program in JS.
    const js: string[] = [];
    let s = "A";
    const f = (): string => {
      s = "B";
      return "C";
    };
    s += f();
    js.push(s);
    s = "A";
    s += `[${f()}]`;
    js.push(s);
    s = "A";
    s += `${f()}`;
    js.push(s);
    s = `${7}`;
    s += f();
    js.push(s);
    s = `${7}`;
    s += `<${7}${f()}>`;
    js.push(s);
    const g = (): string => {
      s += "Z";
      return "C";
    };
    s = `${7}`;
    s += g();
    js.push(s);
    let t = "A";
    t += "x";
    t += `${7}`;
    js.push(t);
    js.push("AC", "A[C]");
    expect(js).toEqual(["AC", "A[C]", "AC", "7C", "7<7C>", "7C", "Ax7", "AC", "A[C]"]);
    expect(logs).toEqual(js);
  });
});
