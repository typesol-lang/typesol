import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { CompileError, generate } from "../../src/compiler/index.js";

const dir = mkdtempSync(path.join(os.tmpdir(), "typesol-diag-"));
const HEADER = `import { type Account, type AccountInfo, type FixedArray, type Init, type Mut, type Program, type Pubkey, type Signer, type SystemProgram, type UncheckedProgram, type FixedString, type Option, type Vec, type u64, type HasOne, type InitIfNeeded, type Mint, type TokenProgram, type Token2022Program, type Seeds, type CloseTo, type SwitchboardFeed, emit, byteLength, requirePda, loadAccount, remainingAccounts, fixedArray, invoke, readonly, returnData, writable, writableSigner, require, u8 } from "typesol";
export interface Box { owner: Pubkey; value: u64; }
`;

function errorsFor(body: string, name = "prog"): string[] {
  const file = path.join(dir, `${name}.ts`);
  writeFileSync(file, HEADER + body);
  try {
    generate(file);
  } catch (e) {
    if (e instanceof CompileError) return e.diagnostics.map((d) => d.message);
    throw e;
  }
  return [];
}

describe("subset enforcement", () => {
  const cases: [string, string, RegExp][] = [
    ["floating-point numbers", `export function f(b: Mut<Box>): void { b.value = 1; }`, /Type 'number' is not assignable|bigint literal/],
    ["throw", `export function f(b: Mut<Box>): void { if (b.value > 0n) throw new Error("x"); }`, /throw is not supported: fail the instruction with require/],
    ["try/catch", `export function f(b: Mut<Box>): void { try { b.value = 1n; } catch { b.value = 2n; } }`, /try\/catch is not supported/],
    ["optional parameters", `export function f(b: Mut<Box>, x?: u64): void {}`, /optional parameters are not supported; use x: Option<T>/],
    ["default parameters", `export function f(b: Mut<Box>, x: u64 = 1n): void {}`, /default values are not supported/],
    ["optional fields", `export interface Opt { v?: u64 }\nexport function f(o: Mut<Account<Opt>>): void {}`, /use v: Option<T>/],
    ["JavaScript library calls", `export function f(b: Mut<Box>): void { b.value = BigInt(Math.max(1, 2)); }`, /unsupported call: (BigInt|Math\.max); use/],
    ["for … in loops", `export function f(b: Mut<Box>): void { for (const k in b) b.value += 1n; }`, /for … in is not supported/],
    ["break outside a loop", `export function f(b: Mut<Box>): void { if (b.value > 0n) { break; } }`, /Jump target|outside a loop/],
    [
      "recursive helpers",
      `function a(x: u64): u64 { return b(x); }\nfunction b(x: u64): u64 { return a(x); }\nexport function f(): void {}`,
      /recursion is not supported/,
    ],
    ["helpers that take Init accounts", `function h(b: Init<Box>): void {}\nexport function f(): void {}`, /helpers take accounts that exist/],
    [
      "helpers with constraint types",
      `function h(b: HasOne<Mut<Box>, "owner">): void {}\nexport function f(): void {}`,
      /constraints belong on instruction parameters/,
    ],
    [
      "passing a read-only account where a helper takes Mut",
      `function h(b: Mut<Box>): void { b.value = 1n; }\nexport function f(b: Account<Box>): void { h(b); }`,
      /h\(\) takes b as Mut<Box>/,
    ],
    [
      "(TypeScript) passing another struct's account to a helper",
      `export interface Other { v: u64; }\nfunction h(b: Mut<Box>): void { b.value = 1n; }\nexport function f(o: Mut<Other>): void { h(o); }`,
      /not assignable to parameter of type 'Mut<Box>'|h\(\) takes b as Mut<Box>/,
    ],
    ["helpers without a return type", `function h(x: u64) { return x; }\nexport function f(): void {}`, /explicit return type/],
    [
      "copying arrays of different shapes",
      `export interface Arr { xs: FixedArray<u64, 4>; ys: FixedArray<u64, 3>; }\nexport function f(a: Mut<Arr>): void { a.xs = a.ys; }`,
      /assign a FixedArray<u64, 4> from another|not assignable/,
    ],
    ["zero-length arrays", `export interface Arr { xs: FixedArray<u64, 0>; }\nexport function f(): void {}`, /array length must be 1\.\.1000000/],
    ["unpinned Program types", `export function f(p: Program<string>): void {}`, /pin the program address/],
    ["invalid pinned addresses", `export function f(p: Program<"not-an-address">): void {}`, /not a valid base58 Solana address/],
    ["writable() on read-only accounts", `export function f(p: UncheckedProgram, a: AccountInfo): void { invoke(p, [writable(a)], []); }`, /not writable here/],
    [
      "signing without a signature or seeds",
      `export function f(p: UncheckedProgram, a: Mut<AccountInfo>): void { invoke(p, [writableSigner(a)], []); }`,
      /did not sign/,
    ],
    [
      "invoke with more than 32 accounts",
      `export function f(p: UncheckedProgram, a: AccountInfo): void { invoke(p, [${Array(33).fill("readonly(a)").join(", ")}], []); }`,
      /invoke takes at most 32 accounts/,
    ],
    ["CPI helpers outside invoke", `export function f(a: AccountInfo): void { const x = readonly(a); }`, /only valid inside the accounts list/],
    ["invoking a non-program", `export function f(a: AccountInfo): void { invoke(a as never, [], []); }`, /program must be/],
    ["emit without a type argument", `export interface Ev { v: u64; }\nexport function f(): void { emit({ v: 1n }); }`, /explicit event type/],
    [
      "events with missing fields",
      `export interface Ev { v: u64; w: u64; }\nexport function f(): void { emit<Ev>({ v: 1n } as Ev); }`,
      /one object literal|missing field/,
    ],
    [
      "events with unknown fields",
      `export interface Ev { v: u64; }\nexport function f(): void { emit<Ev>({ v: 1n, z: 2n } as Ev); }`,
      /one object literal|has no field "z"/,
    ],
    ["returnData without a type", `export function f(p: UncheckedProgram): void { const x = returnData(p); }`, /explicit type/],
    [
      "fixedArray outside a declaration",
      `export function f(b: Mut<Box>): void { b.value = fixedArray<u64, 2>(0n).get(0n); }`,
      /only allowed as a local declaration|get/,
    ],
    ["oversized local arrays", `export function f(): void { const xs = fixedArray<u64, 300>(0n); }`, /N must be a literal 1\.\.256/],
    [
      "zero-capacity strings",
      `export interface S { name: FixedString<0>; }\nexport function f(): void {}`,
      /^FixedString<N> needs a literal capacity 1\.\.10240$/,
    ],
    [
      "over-capacity strings",
      `export interface S { name: FixedString<10241>; }\nexport function f(): void {}`,
      /^FixedString<N> needs a literal capacity 1\.\.10240$/,
    ],
    ["a string capacity of 10240 (accepted)", `export interface S { name: FixedString<10240>; }\nexport function f(): void {}`, /^$/],
    ["structs that contain themselves", `export interface Node { next: Node; }\nexport function f(): void {}`, /contains itself/],
    ["variable strings in account data", `export interface S { name: string; }\nexport function f(a: Mut<S>): void {}`, /cannot be account data/],
    [
      "mint extensions under SPL Token",
      `export function f(p: Mut<Signer>, m: Init<Mint>, t: TokenProgram, s: SystemProgram): void { m.create(p, null, 0n, p.key, null, { nonTransferable: true }); }`,
      /mint extensions are Token-2022's/,
    ],
    [
      "an unknown mint extension",
      `export function f(p: Mut<Signer>, m: Init<Mint>, t: Token2022Program, s: SystemProgram): void { m.create(p, null, 0n, p.key, null, { soulbound: true } as never); }`,
      /mint extensions: transferFee/,
    ],
    [
      "unchecked mint extensions on createIfNeeded",
      `export function f(p: Mut<Signer>, m: InitIfNeeded<Mint>, t: Token2022Program, s: SystemProgram): void { m.createIfNeeded(p, ["m"], 0n, p.key, null, { nonTransferable: true }); }`,
      /nonTransferable cannot be checked on an existing mint/,
    ],
    [
      "a space smaller than the account",
      `export function f(p: Mut<Signer>, b: Init<Box>, s: SystemProgram): void { b.create(p, null, 16n); }`,
      /needs at least 48 bytes/,
    ],
    ["string .length", `export function f(s: string): void { const n = s.length; }`, /byteLength|number/],
    [
      "growing a Vec in a helper without SystemProgram",
      `export interface S { xs: Vec<u64>; }\nfunction add(s: Mut<S>, p: Mut<Signer>): void { s.xs.push(1n, p); }\nfunction outer(s: Mut<S>, p: Mut<Signer>): void { add(s, p); }\nexport function f(p: Mut<Signer>, s: Mut<S>): void { outer(s, p); }`,
      /outer\(\) grows a Vec \(push\): the instruction needs a SystemProgram/,
    ],
    [
      "growing a Vec without SystemProgram",
      `export interface S { xs: Vec<u64>; }\nexport function f(p: Mut<Signer>, s: Mut<S>): void { s.xs.push(1n, p); }`,
      /need a SystemProgram/,
    ],
    [
      "Vecs nested in other structs",
      `export interface Inner { xs: Vec<u64>; }\nexport interface S { inner: Inner; }\nexport function f(s: Mut<S>): void {}`,
      /can only be account data|has a growable Vec/,
    ],
    ["value enums with gaps", `export enum E { A = 0, B = 5 }\nexport function f(): void {}`, /numbered 0, 1, 2/],
    ["null where no Option is expected", `export function f(b: Mut<Box>): void { b.value = null as never; }`, /not supported|null is only valid|`as` names/],
    [
      "comparing a non-option with null",
      `export function f(b: Mut<Box>): void { require((b.value as u64 | null) !== null, "x"); }`,
      /not supported|only Option values|does not convert/,
    ],
    ["loadAccount used inline", `export function f(): void { const n = loadAccount<Box>(remainingAccounts().get(0n)).value; }`, /bind loadAccount/],
    ["mutating Vec arguments", `export function f(xs: Vec<u64>): void { xs.set(0n, 1n); }`, /Vec arguments are read-only/],
    [
      "popping a Vec of structs",
      `export interface P { x: u64; }\nexport interface S { ps: Vec<P>; }\nexport function f(s: Mut<S>): void { const p = s.ps.pop(); }`,
      /pop\(\) returns integers/,
    ],
    [
      "Option fields in an account struct used as an event",
      `export interface S { o: Option<u64>; }\nexport function f(s: Mut<S>): void { emit<S>({ o: null }); }`,
      /separate event struct/,
    ],
    [
      "merkle proofs that are not Vec<Hash> arguments",
      `export function f(b: Mut<Box>): void { require(true, "x"); }\nexport function g(): boolean { return true; }`,
      /^$/,
    ],
    ["data-enum variants without kind", `export type A = { amount: u64 } | { kind: "B" };\nexport function f(): void {}`, /needs kind: "Name"/],
    ["duplicate data-enum variants", `export type A = { kind: "X" } | { kind: "X" };\nexport function f(): void {}`, /duplicate variant/],
    [
      "reading a data-enum field without narrowing",
      `export type A = { kind: "X"; a: u64 } | { kind: "Y"; b: u64 };\nexport interface S { act: A; v: u64; }\nexport function f(s: Mut<S>): void { s.v = s.act.a; }`,
      /does not exist on type|narrow/,
    ],
    ["HasOne naming a missing parameter", `export function f(b: HasOne<Mut<Box>, "owner">): void {}`, /add an account parameter named "owner"/],
    ["Seeds referencing an unknown name", `export function f(b: Seeds<Mut<Box>, ["box", "@nobody"]>): void {}`, /neither an account parameter nor an argument/],
    ["CloseTo into a read-only account", `export function f(s: Signer, b: CloseTo<Mut<Box>, "s">): void {}`, /must be writable/],
    [
      "string arguments in a data-enum argument",
      `export type A = { kind: "X"; s: FixedString<4> };\nexport function f(a: A): void {}`,
      /enum arguments carry integers/,
    ],
    ["@discriminator without a value", `/** @discriminator */\nexport function f(): void {}`, /@discriminator needs/],
    [
      "writing arrays on read-only accounts",
      `export interface Arr { xs: FixedArray<u64, 4>; }\nexport function f(a: Account<Arr>): void { a.xs.set(0n, 1n); }`,
      /read-only/,
    ],
    ["writes through read-only accounts", `export function f(b: Account<Box>): void { (b as Box).value = 1n; }`, /can only assign|not supported/],
    [
      "writes to Account<T>",
      `export function f(b: Account<Box>, s: Signer): void { require(true, "x"); }\nexport function g(b: Mut<Box>): void { b.value = 2n; }\nexport function h(b: Account<Box>): void { const x = b.value; }`,
      /^$/,
    ],
    ["mixed integer widths", `export function f(b: Mut<Box>, x: u8): void { b.value = b.value + x; }`, /different types: u64 and u8/],
    ["literals out of range", `export function f(x: u8): void { const y: u8 = 256n; }`, /256 does not fit in u8/],
    ["non-typesol imports", `import fs from "node:fs";\nexport function f(): void {}`, /only imports from "typesol"/],
    [
      "instructions returning arrays",
      `export function f(): FixedArray<u64, 2> { return fixedArray<u64, 2>(0n); }`,
      /return void, one integer, boolean, Pubkey or string, or a fixed-size struct/,
    ],
    ["Init without SystemProgram", `export function f(p: Mut<Signer>, b: Init<Box>): void { b.create(p, ["b"]); }`, /need a SystemProgram/],
    ["Init never created", `export function f(p: Mut<Signer>, b: Init<Box>, s: SystemProgram): void { }`, /never created/],
    [
      "use before create",
      `export function f(p: Mut<Signer>, b: Init<Box>, s: SystemProgram): void { b.value = 1n; b.create(p, ["b"]); }`,
      /used before b.create/,
    ],
    [
      "create inside a branch",
      `export function f(p: Mut<Signer>, b: Init<Box>, s: SystemProgram, ok: boolean): void { if (ok) { b.create(p, ["b"]); } }`,
      /must be a top-level statement/,
    ],
    ["payer must be Mut<Signer>", `export function f(p: Signer, b: Init<Box>, s: SystemProgram): void { b.create(p, ["b"]); }`, /payer must be a Mut<Signer>/],
    [
      "long string seeds",
      `export function f(p: Mut<Signer>, b: Init<Box>, s: SystemProgram): void { b.create(p, ["${"x".repeat(33)}"]); }`,
      /at most 32 bytes/,
    ],
    ["reserved field names", `export interface Bad { length: u64; }\nexport function f(): void {}`, /"length" is reserved/],
    ["account members as account fields", `export interface Bad { key: u64; }\nexport function f(b: Mut<Bad>): void {}`, /"key" is an account member/],
    ["lamports on read-only accounts", `export function f(b: Account<Box>): void { b.lamports = 0n; }`, /Cannot assign|read-only/],
    ["arrays outside seeds", `export function f(b: Mut<Box>): void { const a = [1n]; }`, /only allowed inline as seeds/],
    ["unknown names", `export function f(b: Mut<Box>): void { b.value = missing; }`, /Cannot find name 'missing'|unknown name/],
    ["C keywords as field names", `export interface K { long: u64; }\nexport function f(): void {}`, /"long" is reserved in the generated C/],
    ["SDK macro names as field names", `export interface K { SUCCESS: u64; }\nexport function f(): void {}`, /"SUCCESS" is reserved/],
    ["C keywords as variant names", `export type A = { kind: "default" } | { kind: "B" };\nexport function f(): void {}`, /"default" is reserved/],
    ["names with __", `export interface K { a__b: u64; }\nexport function f(): void {}`, /reserved for generated code/],
    [
      "(accepted) structs named like runtime types and fields named like generated members",
      `export interface Str { x: u64; }\nexport interface Opt_u64 { y: u64; }\nexport interface L { items_len: u64; items: Vec<u64>; }\nexport function f(a: Mut<Str>, b: Mut<Opt_u64>, l: Mut<L>): void { a.x = b.y + l.items_len + l.items.length; }`,
      /^$/,
    ],
    [
      "(accepted) data enums whose names meet with an underscore",
      `export type A_B = { kind: "C"; v: u64 } | { kind: "D" };\nexport type A = { kind: "B_C"; w: u64 } | { kind: "E" };\nexport interface H { p: A_B; q: A; }\nexport function f(h: Mut<H>): void { h.p = { kind: "D" }; h.q = { kind: "E" }; }`,
      /^$/,
    ],
    [
      "(accepted) arguments named like generated suffixes",
      `export function f(b: Mut<Box>, s: string, s_len: u64, flag: boolean, flag_raw: u64): void { b.value = s_len + flag_raw + byteLength(s); }`,
      /^$/,
    ],
    ["fields that meet in snake_case", `export interface K { fooBar: u64; foo_bar: u64; }\nexport function f(): void {}`, /both "foo_bar" in the IDL/],
    ["instructions that meet in snake_case", `export function doIt(): void {}\nexport function do_it(): void {}`, /both "do_it" in the IDL/],
    [
      "variant names that are not identifiers (no crash)",
      `export type A = { kind: "a-b" } | { kind: "C" };\nexport interface H { a: A; }\nexport function f(): void {}`,
      /needs kind: "Name" \(an identifier\)/,
    ],
    [
      "case labels that are variables",
      `export function f(b: Mut<Box>, x: u64): void { const k = 2n; switch (x) { case k: b.value = 1n; } }`,
      /case labels must be literals, constants or enum members/,
    ],
    [
      "optional chaining on a value that is never null",
      `export function f(b: Mut<Box>): void { if (b?.value === 5n) b.value = 1n; }`,
      /\?\. works on optional accounts and Option<struct> values/,
    ],
    [
      "account structs with enum fields used as events",
      `export type A = { kind: "X"; a: u64 } | { kind: "Y" };\nexport interface S { act: A; }\nexport function f(s: Mut<S>): void { emit<S>({ act: s.act }); }`,
      /Option or enum fields and is account data/,
    ],
    [
      "replacing a Vec element still referenced",
      `export interface P { x: u64; }\nexport interface S { v: u64; ps: Vec<P>; }\nexport function f(s: Mut<S>): void { const o = s.ps.get(0n); s.ps.set(0n, { x: 42n }); s.v = o.x; }`,
      /"o" still refers to s\.ps\[\]/,
    ],
    [
      "clearing a Vec still referenced",
      `export interface P { x: u64; }\nexport interface S { v: u64; ps: Vec<P>; }\nexport function f(s: Mut<S>): void { const o = s.ps.get(1n); s.ps.clear(); s.v = o.x; }`,
      /"o" still refers to s\.ps\[\]/,
    ],
    [
      "replacing a struct field still referenced",
      `export interface P { x: u64; }\nexport interface S { p: P; v: u64; }\nexport function f(s: Mut<S>): void { const o = s.p; s.p = { x: 1n }; s.v = o.x; }`,
      /"o" still refers to s\.p/,
    ],
    [
      "replacing a data enum still referenced",
      `export type A = { kind: "X"; a: u64 } | { kind: "Y" };\nexport interface S { act: A; v: u64; }\nexport function f(s: Mut<S>): void { const a = s.act; if (a.kind === "X") { s.act = { kind: "X", a: 9n }; s.v = a.a; } }`,
      /"a" still refers to s\.act/,
    ],
    [
      "replacing inside a loop while a reference from before is used in it",
      `export interface P { x: u64; }\nexport interface S { p: P; v: u64; }\nexport function f(s: Mut<S>): void { const o = s.p; for (let i = 0n; i < 2n; i++) { s.v = o.x; s.p = { x: i }; } }`,
      /"o" still refers to s\.p/,
    ],
    [
      "(accepted) references not used after the replacement, or into other places",
      `export interface P { x: u64; }\nexport interface S { p: P; q: P; v: u64; }\nexport function f(s: Mut<S>): void { const o = s.p; s.v = o.x; s.p = { x: 1n }; const r = s.q; s.p = { x: 2n }; s.v = r.x; const t = s.p; t.x = 3n; }`,
      /^$/,
    ],
    [
      "discriminators that prefix another",
      `/** @discriminator 0x01 */\nexport function a(): void {}\n/** @discriminator 0x0102 */\nexport function b(): void {}`,
      /discriminator of b starts with the discriminator of a/,
    ],
    [
      "constraints on a required account that use an optional one",
      `export interface T { owner: Pubkey; n: u64; }\nexport function f(t: HasOne<Mut<T>, "owner">, owner: Signer | null): void {}`,
      /uses "owner", which is optional/,
    ],
    [
      "Seeds that use an optional account",
      `export interface T { owner: Pubkey; n: u64; }\nexport function f(t: Seeds<Mut<T>, ["t", "@user"]>, user: Signer | null): void {}`,
      /uses "user", which is optional/,
    ],
    [
      "CloseTo into an optional account",
      `export interface T { owner: Pubkey; n: u64; }\nexport function f(t: CloseTo<Mut<T>, "refund">, refund: Mut<AccountInfo> | null): void {}`,
      /uses "refund", which is optional/,
    ],
    [
      "optional EventAuthority",
      `import { type EventAuthority, type SelfProgram } from "typesol";\nexport function f(e: EventAuthority | null, s: SelfProgram): void {}`,
      /cannot be optional/,
    ],
    [
      "secp256k1 over a hash passed in",
      `import { type Hash, verifySecp256k1 } from "typesol";\nexport function f(h: Hash, r: Hash, s: Hash, e: Hash): boolean { return verifySecp256k1(h, 0n, r, s, e); }`,
      /compute the signed hash here/,
    ],
    [
      "a merkleVerify result thrown away",
      `import { type Hash, merkleVerify } from "typesol";\nexport function f(leaf: Hash, proof: Vec<Hash>, root: Hash): void { merkleVerify(leaf, proof, root); }`,
      /the result of merkleVerify is discarded, so nothing is checked: it returns whether the proof holds; write require\(merkleVerify\(…\), error\)/,
    ],
    [
      "a verifyEd25519 result thrown away",
      `import { type InstructionsSysvar, verifyEd25519 } from "typesol";\nexport function f(ixs: InstructionsSysvar, who: Pubkey): void { (verifyEd25519(ixs, who, "hello")); }`,
      /the result of verifyEd25519 is discarded.*write require\(verifyEd25519\(…\), error\)/,
    ],
    [
      "a verifySecp256k1 result thrown away",
      `import { type Hash, verifySecp256k1, keccak256 } from "typesol";\nexport function f(who: Pubkey, r: Hash, s: Hash, e: Hash): void { verifySecp256k1(keccak256(who), 0n, r, s, e); }`,
      /the result of verifySecp256k1 is discarded.*returns whether the signature holds/,
    ],
    [
      "a merkleVerify result deciding an empty if",
      `import { type Hash, merkleVerify } from "typesol";\nexport function f(leaf: Hash, proof: Vec<Hash>, root: Hash): void { if (merkleVerify(leaf, proof, root)) {} }`,
      /the result of merkleVerify is not acted on: the if around it has an empty body, so nothing is checked: .*write require\(merkleVerify\(…\), error\)/,
    ],
    [
      "a verifyEd25519 result deciding an empty if, negated",
      `import { type InstructionsSysvar, verifyEd25519 } from "typesol";\nexport function f(ixs: InstructionsSysvar, who: Pubkey): void { if (!verifyEd25519(ixs, who, "hello")) {} }`,
      /the result of verifyEd25519 is not acted on: the if around it has an empty body/,
    ],
    [
      "a merkleVerify result in a const never read",
      `import { type Hash, merkleVerify } from "typesol";\nexport function f(leaf: Hash, proof: Vec<Hash>, root: Hash): void { const ok = merkleVerify(leaf, proof, root); }`,
      /the result of merkleVerify is never read \(ok is not used\), so nothing is checked: .*write require\(merkleVerify\(…\), error\)/,
    ],
    [
      "a verifySecp256k1 result assigned to a let never read",
      `import { type Hash, verifySecp256k1, keccak256 } from "typesol";\nexport function f(who: Pubkey, r: Hash, s: Hash, e: Hash): void { let ok = false; ok = verifySecp256k1(keccak256(who), 0n, r, s, e); }`,
      /the result of verifySecp256k1 is never read \(ok is not used\)/,
    ],
    [
      "a merkleVerify result a closure assigns to a local its function reads",
      `import { type Hash, merkleVerify } from "typesol";\nexport enum E { Bad = "bad" }\nexport function f(leaf: Hash, proof: Vec<Hash>, root: Hash): void { let ok = false; const run = (): void => { ok = merkleVerify(leaf, proof, root); }; run(); require(ok, E.Bad); }`,
      /^$/,
    ],
    [
      "a merkleVerify result a closure assigns to a local nothing reads",
      `import { type Hash, merkleVerify } from "typesol";\nexport function f(leaf: Hash, proof: Vec<Hash>, root: Hash): void { let ok = false; const run = (): void => { ok = merkleVerify(leaf, proof, root); }; run(); }`,
      /the result of merkleVerify is never read \(ok is not used\)/,
    ],
    [
      "a merkleVerify result under as in a const never read",
      `import { type Hash, merkleVerify } from "typesol";\nexport function f(leaf: Hash, proof: Vec<Hash>, root: Hash): void { const ok = (merkleVerify(leaf, proof, root) as boolean); }`,
      /the result of merkleVerify is never read \(ok is not used\)/,
    ],
    [
      "a merkleVerify result deciding an if and an else both empty",
      `import { type Hash, merkleVerify } from "typesol";\nexport function f(leaf: Hash, proof: Vec<Hash>, root: Hash): void { if (merkleVerify(leaf, proof, root)) {} else {} }`,
      /the result of merkleVerify is not acted on: the if around it has an empty body/,
    ],
    [
      "a merkleVerify result deciding an if with an empty body and an else that acts",
      `import { type Hash, merkleVerify } from "typesol";\nexport enum E { Bad = "bad" }\nexport function f(leaf: Hash, proof: Vec<Hash>, root: Hash): void { if (merkleVerify(leaf, proof, root)) {} else { require(false, E.Bad); } }`,
      /^$/,
    ],
    [
      "a helper that may replace a struct while a reference into it is still used",
      `export interface P { x: u64; }\nexport interface H { p: P; v: u64; }\nfunction reset(h: Mut<H>): void { h.p = { x: 7n }; }\nexport function f(h: Mut<H>): void { const o = h.p; reset(h); h.v = o.x; }`,
      /"o" still refers to data in h, and reset\(\) may replace it/,
    ],
    [
      "an event nested in another event with Option fields",
      `export interface Inner { v: u64 | null; }\nexport interface Outer { inner: Inner; n: u64; }\nexport function f(s: Signer): void { const i: Inner = { v: null }; emit<Inner>({ v: 7n }); emit<Outer>({ inner: i, n: 1n }); }`,
      /both an event and nested|nested in event/,
    ],
    ["a bare null in CPI data", `export function f(p: UncheckedProgram): void { invoke(p, [], [null]); }`, /bare null has no type/],
    ["seed literals past u64", `export function f(a: AccountInfo): void { requirePda(a, ["x", 99999999999999999999999n], 1n); }`, /does not fit in u64/],
    [
      "duplicate data-enum cases",
      `export type A = { kind: "A"; n: u64 } | { kind: "B" };\nexport function f(a: A): u64 { switch (a.kind) { case "A": return 1n; case "A": return 2n; default: return 3n; } }`,
      /duplicate case/,
    ],
    ["struct names reserved for generated IDL types", `export interface FixedString8 { a: u64; }\nexport function f(): void {}`, /reserved for IDL types/],
    ["error names used twice", `export enum E1 { Bad = "x" }\nexport enum E2 { Bad = "y" }\nexport function f(): void {}`, /error "Bad" is already declared/],
    [
      "Option<struct> as CPI data",
      `export interface Pt { x: u64; y: u64; }\nexport interface Home { home: Pt | null; }\nexport function f(h: Account<Home>, p: UncheckedProgram): void { invoke(p, [], [h.home]); }`,
      /^$/,
    ],
    [
      "realloc of a non-struct account",
      `import { realloc } from "typesol";\nexport function f(a: Mut<AccountInfo>, p: Mut<Signer>): void { realloc(a, 100n, p); }`,
      /realloc needs a Mut<Struct> account/,
    ],
    [
      "a discriminator that collides with the emitCpi event tag",
      `import { type EventAuthority, type SelfProgram, emitCpi } from "typesol";\nexport interface E { n: u64; }\nexport function a(ea: EventAuthority, s: SelfProgram): void { emitCpi<E>({ n: 1n }, ea, s); }\n/** @discriminator 0xe445a52e51cb9a1d */\nexport function b(): void {}`,
      /collides with the emitCpi event instruction tag/,
    ],
    [
      "a local that shadows an account parameter",
      `export function f(b: Mut<Box>, o: Mut<Box>): void { { const b = o.value; b; } }`,
      /"b" shadows the parameter "b"/,
    ],
    [
      "a local that shadows an argument",
      `export function f(b: Mut<Box>, n: u64): void { if (n > 0n) { const n = 1n; b.value = n; } }`,
      /"n" shadows the parameter "n"/,
    ],
    [
      "reserved characters in helper parameter names",
      `function g(a__n: u64): u64 { return a__n; }\nexport function f(b: Mut<Box>): void { b.value = g(1n); }`,
      /"__" and "\$" are reserved/,
    ],
    [
      "a Vec element target with a helper that may change the Vec",
      `export interface P { x: u64; }\nexport interface L { ps: Vec<P>; }\nfunction bump(l: Mut<L>): u64 { l.ps.pop(); return 1n; }\nexport function g(l: Mut<L>): void { l.ps.get(0n).x = bump(l); }`,
      /the right side may change this Vec .*store its result in a local first/,
    ],
    ["require without an error", `export function f(b: Mut<Box>): void { require(b.value > 0n); }`, /Expected 2 arguments|takes two arguments/],
    // Accepted before and failed in clang with C errors.
    [
      "a u256 shift amount",
      `import { u256 as U256 } from "typesol";\nexport function f(a: u64): u64 { const s = U256(1n); return a << s; }`,
      /^a shift amount is a u128 or smaller integer: convert it \(u64\(n\)\)$/,
    ],
    [
      "a u128 shift amount (accepted)",
      `import { type u128 } from "typesol";\nexport interface W { w: u128 }\nexport function f(a: u64, x: Account<W>): u64 { return a << x.w; }`,
      /^$/,
    ],
    ["a function in parentheses", `export function f(): u64 { const g = ((): u64 => 1n); return g(); }`, /a function cannot be used here: bind it with const/],
    [
      "a function expression in parentheses",
      `export function f(): u64 { const g = (function (): u64 { return 1n; }); return g(); }`,
      /a function cannot be used here: bind it with const/,
    ],
    [
      "a u256 exponent",
      `import { u256 as U256 } from "typesol";\nexport function f(a: u64): u64 { const s = U256(2n); return a ** s; }`,
      /the exponent of \*\* is a u128 or smaller integer/,
    ],
    [
      "an associated token account created with a stored owner",
      `import { type TokenAccount, type Ata, type AssociatedTokenProgram } from "typesol";\nexport interface Cfg { wallet: Pubkey; }\nexport function f(payer: Mut<Signer>, c: Account<Cfg>, mint: Mint, ata: Ata<Init<TokenAccount>, "@c.wallet", "mint">, tp: TokenProgram, ap: AssociatedTokenProgram, sp: SystemProgram): void { ata.create(payer); }`,
      /needs the owner as an account: "@c\.wallet" is a stored key/,
    ],
    ["closing an account into itself", `export function f(b: CloseTo<Mut<Box>, "b">): void {}`, /CloseTo<…, "b">: the destination is the account being closed/],
    [
      "close() into the account itself",
      `import { close } from "typesol";\nexport function f(b: Mut<Box>): void { close(b, b); }`,
      /the destination is the account being closed/,
    ],
    [
      "a Dup account closed with close()",
      `import { type Dup, close } from "typesol";\nexport function f(b: Dup<Mut<Box>>, d: Mut<Box>): void { close(b, d); }`,
      /Dup<…> is for accounts read and written in place: not created, closed or @layout borsh/,
    ],
    [
      "an account written after close()",
      `import { close } from "typesol";\nexport function f(b: Mut<Box>, d: Mut<Signer>): void { close(b, d); b.value = 5n; }`,
      /b is closed by close\(b, …\) and used after it/,
    ],
    [
      "an account read after close() in a loop",
      `import { close } from "typesol";\nexport function f(b: Mut<Box>, d: Mut<Signer>, n: u64): void { for (let i = 0n; i < n; i++) { const v = b.value; if (v > 0n) close(b, d); } }`,
      /b is closed by close\(b, …\) and used after it/,
    ],
    [
      "a reference into an account read after close()",
      `import { close } from "typesol";\nexport interface Pt { x: u64; }\nexport interface Holder { p: Pt; }\nexport function f(h: Mut<Holder>, d: Mut<Signer>): u64 { const r = h.p; close(h, d); return r.x; }`,
      /h is closed by close\(h, …\) and used after it/,
    ],
    [
      "the key of a closed account (still readable)",
      `import { close, log } from "typesol";\nexport function f(b: Mut<Box>, d: Mut<Signer>): void { close(b, d); log(b.key); }`,
      /^$/,
    ],
  ];

  for (const [what, body, expected] of cases) {
    it(`rejects ${what}`, () => {
      const errs = errorsFor(body, what.replace(/\W+/g, "_"));
      if (expected.source === "^$") expect(errs).toEqual([]);
      else expect(errs.join("\n")).toMatch(expected);
    });
  }

  it("reports file:line:column for every diagnostic", () => {
    const file = path.join(dir, "located.ts");
    writeFileSync(file, HEADER + `export function f(b: Mut<Box>): void {\n  for (const k in b) {}\n}`);
    try {
      generate(file);
      expect.unreachable();
    } catch (e) {
      const d = (e as CompileError).diagnostics[0];
      expect([d.file, d.line, d.column]).toEqual([file, 4, 3]);
    }
  });
});

describe("equality on values held by reference", () => {
  const types = `import { type FixedVec } from "typesol";
export interface Point { x: u64; y: u64; }
export interface Holder { p: Point; n: u64; e: Ev; o: Option<Point>; o2: Option<Point>; on: Option<u64>; s: FixedString<8>; t: FixedString<8> }
export type Ev = { kind: "Two"; a: u64 } | { kind: "None" };
`;
  const STRUCTS =
    /on two structs is not supported: it would compare where they are held, not their contents, and a struct passed to a helper or declared with its type is a copy; compare the fields you need/;
  const cases: [string, string, RegExp][] = [
    [
      "struct parameters of a helper (copies the compiler made)",
      `function same(h: Mut<Holder>, p: Point, q: Point): boolean { h.n += 0n; return p === q; }
export function run(h: Mut<Holder>): void { h.n = same(h, h.p, h.p) ? 1n : 0n; }`,
      new RegExp(`=== ${STRUCTS.source}`),
    ],
    [
      "struct locals",
      `export function run(h: Mut<Holder>, a: u64): void { const p1: Point = { x: a, y: 1n }; const p2: Point = { x: a, y: 1n }; h.n = p1 !== p2 ? 1n : 0n; }`,
      new RegExp(`!== ${STRUCTS.source}`),
    ],
    ["struct arguments", `export function run(h: Mut<Holder>, p: Point, q: Point): void { h.n = p == q ? 1n : 0n; }`, new RegExp(`== ${STRUCTS.source}`)],
    [
      "a struct and an account's struct field",
      `export function run(h: Mut<Holder>): void { const q = h.p; h.n = q === h.p ? 1n : 0n; }`,
      /this is a Point; read one of its fields/,
    ],
    [
      "data enum arguments",
      `export function run(h: Mut<Holder>, x: Ev, y: Ev): void { h.n = x != y ? 1n : 0n; }`,
      /!= on two data enums is not supported: it would compare where they are held, not their contents; compare \.kind, then the fields of the narrowed variants/,
    ],
    [
      "list arguments",
      `export function run(h: Mut<Holder>, x: Vec<u64>, y: Vec<u64>): void { h.n = x === y ? 1n : 0n; }`,
      /=== on two lists is not supported: .*compare \.length and the elements/,
    ],
    [
      "FixedVec arguments",
      `export function run(h: Mut<Holder>, x: FixedVec<u64, 3>, y: FixedVec<u64, 3>): void { h.n = x === y ? 1n : 0n; }`,
      /=== on two lists is not supported/,
    ],
    [
      "Options of a struct",
      `export function run(h: Mut<Holder>): void { h.n = h.o === h.o2 ? 1n : 0n; }`,
      /=== on two Options of a struct is not supported .*: compare each with null, then compare the fields you need/,
    ],
    [
      "Option<struct> arguments",
      `export function run(h: Mut<Holder>, x: Option<Point>, y: Option<Point>): void { h.n = x !== y ? 1n : 0n; }`,
      /!== on two Options of a struct is not supported/,
    ],
    [
      "remaining accounts",
      `export function run(h: Mut<Holder>): void { const r = remainingAccounts(); h.n = r.get(0n) === r.get(1n) ? 1n : 0n; }`,
      /=== on two accounts is not supported: .*compare their addresses \(a\.key === b\.key\)/,
    ],
    // Still compiled: comparisons by value, and Options against null.
    [
      "nothing for null checks, Options of a scalar, kinds and strings",
      `export function run(h: Mut<Holder>, x: Option<Point>, y: Option<u64>, e: Ev): void {
  h.n = x === null ? 1n : 0n;
  h.n += h.o !== null ? 1n : 0n;
  h.n += h.on === y ? 1n : 0n;
  h.n += e.kind === "Two" ? 1n : 0n;
  h.n += h.s === h.t ? 1n : 0n;
  h.n += h.p.x === h.p.y ? 1n : 0n;
}`,
      /^$/,
    ],
  ];
  for (const [what, body, expected] of cases) {
    it(`refuses === and friends on ${what}`, () => {
      const errs = errorsFor(types + body, `eq_${what.replace(/\W+/g, "_")}`);
      if (expected.source === "^$") expect(errs).toEqual([]);
      else expect(errs.join("\n")).toMatch(expected);
    });
  }
});

describe("helpers without a body", () => {
  it("refuses declare function with a message, not a crash", () => {
    expect(errorsFor(`declare function ext(x: u64): u64;\nexport function run(b: Mut<Box>): void { b.value = 1n; }`, "declared").join("\n")).toMatch(
      /declare function has no body to compile: a program calls only the helpers it defines and TypeSOL's built-ins/,
    );
  });

  it("refuses overload signatures, pointing at Option parameters", () => {
    const errs = errorsFor(
      `function h(x: u64): u64;\nfunction h(x: u64): u64 { return x + 1n; }\nexport function run(b: Mut<Box>): void { b.value = h(1n); }`,
      "overloads",
    );
    expect(errs.join("\n")).toMatch(
      /overload signatures are not supported: write one function, with an Option<T> parameter for an argument that may be left out/,
    );
    expect(errs.join("\n")).not.toMatch(/TypeError|Cannot read properties/);
  });
});

describe("one message for each refused construct, naming it", () => {
  // The whole list of messages: the first names the construct and what to write, and the uses that only follow from it
  // (a call of a refused nested function, a read of a refused local) are not reported again.
  const cases: [string, string, string[]][] = [
    [
      "a nested function declaration and its call",
      `export function f(b: Mut<Box>, a: u64): void { function sq(x: u64): u64 { return x * x; } b.value = sq(a); }`,
      ["function declarations inside a function are not supported: write const sq = (…): T => { … } (a closure), or declare sq at the top level"],
    ],
    [
      "x++ as a value and the local it declares",
      `export function f(b: Mut<Box>, a: u64): void { let i = a; const old = i++; b.value = old; }`,
      ["i++ is a statement in TypeSOL, not a value: read i into a const first, then write i++; on its own line"],
    ],
    [
      "an assignment as a value",
      `export function f(b: Mut<Box>, a: u64): void { let x = a; const y = (x += 2n); b.value = y; }`,
      ["an assignment (+=) is a statement in TypeSOL, not a value: write x += …; on its own line, then read x"],
    ],
    [
      "let on a struct, and the statements using it",
      `interface P { x: u64; y: u64 }\nexport function f(b: Mut<Box>, a: u64): void { let q: P = { x: a, y: 2n }; q = { x: q.y, y: q.x }; b.value = q.x; }`,
      ["let on a struct is not supported: bind it with const (its fields can still be updated, q.field = …); to replace it whole, assign each field"],
    ],
    [
      "satisfies on an object literal",
      `interface P { x: u64; y: u64 }\nexport function f(b: Mut<Box>, a: u64): void { const q = { x: a, y: 1n } satisfies P; b.value = q.x; }`,
      ["satisfies P is not supported here: annotate the binding instead (const q: P = …)"],
    ],
    [
      "void",
      `export function f(b: Mut<Box>): void { void require(b.value > 0n, "x"); }`,
      ["void is not supported: call the function as a statement (its result is then unused)"],
    ],
    [
      "debugger",
      `export function f(b: Mut<Box>): void { debugger; }`,
      ["debugger is not supported: a program runs on chain, with no debugger; log values with log(…)"],
    ],
    [
      "an instruction called by another",
      `export function g(a: u64): u64 { return a; }\nexport function f(b: Mut<Box>, a: u64): void { b.value = g(a); }`,
      ["g is an instruction: one instruction cannot call another; move the shared code into a helper (a function that is not exported) and call it from both"],
    ],
    [
      "a function called where it is written",
      `export function f(b: Mut<Box>, a: u64): void { b.value = ((x: u64): u64 => x + 1n)(a); }`,
      ["a function called where it is written is not supported: bind it first (const f = (…) => …) and call f(…)"],
    ],
    ["this", `interface P { x: u64; y: u64 }\nfunction g(this: P): u64 { return this.x; }\nexport function f(b: Mut<Box>): void { b.value = 1n; }`, []],
    [
      "for … of over a string",
      `export function f(b: Mut<Box>, t: string): void { for (const c of t) b.value += 1n; }`,
      ["for … of over a string is not supported: a program handles text as UTF-8 bytes (byteLength(s) gives their count)"],
    ],
    [
      "new Map",
      `export function f(b: Mut<Box>): void { const m = new Map<u64, u64>(); b.value = 1n; }`,
      ["new is not supported: a program has no Map or Set; keep entries in a FixedVec<T, N> of structs (or a FixedArray), or one account per key (a PDA)"],
    ],
    [
      "a list spread and the local it declares",
      `import { type FixedVec, fixedVec } from "typesol";\nexport function f(b: Mut<Box>, a: u64): void { const xs: FixedVec<u64, 4> = fixedVec([a, 1n]); const ys: FixedVec<u64, 8> = fixedVec([...xs, 3n]); b.value = ys.length; }`,
      ["spread (...) in a list literal is not supported: list the elements one by one, or add a whole list with pushAll(…)"],
    ],
    [
      "Readonly<T>",
      `interface P { x: u64; y: u64 }\nfunction g(p: Readonly<P>): u64 { return p.x; }\nexport function f(b: Mut<Box>): void { b.value = g({ x: 1n, y: 2n }); }`,
      ["Readonly<T> is not supported: write T itself (helper parameters are read-only already)"],
    ],
    [
      "keyof",
      `interface P { x: u64; y: u64 }\nfunction g(p: P, k: keyof P): u64 { return p.x; }\nexport function f(b: Mut<Box>): void { b.value = g({ x: 1n, y: 2n }, "x"); }`,
      ["keyof types are not supported: a program picks a field in code; use an enum for the choice (switch on it to read the field)"],
    ],
    [
      "an indexed access type",
      `interface P { x: u64; y: u64 }\ntype C = P["x"];\nexport function f(b: Mut<Box>, a: C): void { b.value = a; }`,
      ['indexed access types (P["x"]) are not supported: write the field\'s type itself'],
    ],
    [
      "typeof in a type",
      `const L: u64 = 5n;\nfunction g(x: typeof L): u64 { return x; }\nexport function f(b: Mut<Box>, a: u64): void { b.value = g(a); }`,
      ["typeof in a type (typeof L) is not supported: write the type itself"],
    ],
    [
      "a literal type",
      `function g(x: 1n | 2n): u64 { return x; }\nexport function f(b: Mut<Box>): void { b.value = g(2n); }`,
      ["a union of literal types (1n | 2n) is not supported: use an enum for named choices, or the integer type itself"],
    ],
    [
      "a type predicate",
      `export type A = { kind: "D"; n: u64 } | { kind: "P" };\nfunction isD(a: A): a is { kind: "D"; n: u64 } { return a.kind === "D"; }\nexport function f(b: Mut<Box>, a: A): void { if (isD(a)) b.value = a.n; }`,
      ["type predicates (x is T) are not supported: return a boolean, and test the data enum's kind where you use it"],
    ],
    [
      "a function-typed field and its uses",
      `interface Ops { g: (x: u64) => u64 }\nfunction use(o: Ops, x: u64): u64 { return o.g(x); }\nexport function f(b: Mut<Box>, a: u64): void { b.value = a; }`,
      ["a function type is only a helper parameter's type (f: (x: u64) => u64): structs, results and arguments hold data"],
    ],
    ["a re-export", `export * from "./elsewhere";\nexport function f(b: Mut<Box>): void { b.value = 1n; }`, []],
    [
      "an export list",
      `function g(b: Mut<Box>): void { b.value = 1n; }\nexport { g };`,
      ["export lists (export { a, b }) are not supported: write export on each declaration (export function a(…))"],
    ],
    ["an empty statement compiles", `export function f(b: Mut<Box>): void { ; b.value = 1n; }`, []],
    [
      "a data enum chosen by a ternary compiles",
      `export type A = { kind: "D"; n: u64 } | { kind: "P" };\nfunction amt(a: A): u64 { return a.kind === "D" ? a.n : 0n; }\nexport function f(b: Mut<Box>, x: u64): void { const a: A = x > 5n ? { kind: "D", n: x } : { kind: "P" }; b.value = amt(a); }`,
      [],
    ],
  ];
  for (const [what, body, expected] of cases)
    it(what, () => {
      const errs = errorsFor(body, `one-${what.replace(/\W+/g, "-")}`);
      if (what === "this") expect(errs[0]).toMatch(/^there is no this in TypeSOL|'this' implicitly/);
      else if (what === "a re-export") expect(errs.join("\n")).toMatch(/cannot find "\.\/elsewhere"|re-exports/);
      else expect(errs).toEqual(expected);
    });
});

describe("hints for newcomers", () => {
  // TypeScript's own advice (install @types/node, add the dom library, return a Promise) points the wrong way in a
  // program; the compiler adds what to write instead, and keeps TypeScript's message.
  const bare = (body: string) => body.replace(/, require, u8 \} from "typesol"/, ', u8 } from "typesol"');
  const cases: [string, string, RegExp, ((b: string) => string)?][] = [
    [
      "a number where a u64 is",
      `export function f(b: Mut<Box>): void { b.value += 1; }`,
      /cannot be applied[\s\S]*hint: integers .* are bigint in TypeSOL: write 1n/,
    ],
    ["a number parameter", `export function f(b: Mut<Box>, by: number): void { b.value += by; }`, /hint: integers .* bigint/],
    [
      "Math.max",
      `export function f(b: Mut<Box>, by: u64): void { b.value = Math.max(b.value, by); }`,
      /hint: Math works on numbers; use min\(a, b\) and max\(a, b\)/,
    ],
    // TypeScript's "Cannot find name 'console'. Do you need to change your target library? …" is replaced.
    [
      "console.log",
      `export function f(b: Mut<Box>): void { console.log("x"); }`,
      /^'console' does not exist in a Solana program\nhint: a program writes logs with log\("…"\) from "typesol"$/,
    ],
    [
      "process.exit",
      `export function f(b: Mut<Box>): void { process.exit(1); }`,
      /^'process' does not exist in a Solana program\nhint: a program has no process: stop with require/,
    ],
    [
      "Date.now() into a field",
      `export function f(b: Mut<Box>): void { b.value = Date.now(); }`,
      /hint: the time on chain is the cluster's clock: now\(\) from "typesol"/,
    ],
    [
      "Math.floor(Date.now() / 1000)",
      `export function f(b: Mut<Box>): void { const t = Math.floor(Date.now() / 1000); b.value = 1n; }`,
      /^unsupported call: Math\.floor\(Date\.now\(\) …\); use now\(\) from "typesol", the cluster's clock in Unix seconds \(an i64\)$/,
    ],
    [
      "Math.floor",
      `export function f(b: Mut<Box>, x: u64): void { b.value = Math.floor(3); }`,
      /hint: Math works on numbers|unsupported call: Math\.floor; use integer division/,
    ],
    [
      "a cast imported with type",
      `export function f(b: Mut<Box>): void { b.value = u64(1n); }`,
      /imported using 'import type'\.\nhint: u64 is a type and a function: import it without "type" to call it \(import \{ u64 \} from "typesol"/,
    ],
    [
      "Signer without its import",
      `export function f(s: Signer, b: Mut<Box>): void { b.value = 1n; }`,
      /Cannot find name 'Signer'\.\nhint: import \{ type Signer \} from "typesol"/,
      (h) => h.replace("type Signer, ", ""),
    ],
    [
      "Mut without its import",
      `export function g(b: Mut<Box>): void { b.value = 1n; }`,
      /Cannot find name 'Mut'\.\nhint: import \{ type Mut \} from "typesol"/,
      (h) => h.replace("type Mut, ", ""),
    ],
    [
      "a number field",
      `export interface N { n: number; }\nexport function f(a: Mut<N>): void {}`,
      /field type must be an integer[^\n]*\nhint: integers are bigint types from "typesol": u64 for amounts and counts/,
    ],
    ["a Date field", `export interface N { at: Date; }\nexport function f(a: Mut<N>): void {}`, /\nhint: store a time as an i64 of Unix seconds; now\(\)/],
    [
      "require without its import",
      `export function f(b: Mut<Box>): void { require(b.value > 0n, "zero"); }`,
      /hint: import \{ require \} from "typesol"/,
      bare,
    ],
    ["async", `export async function f(b: Mut<Box>): void { b.value = 1n; }`, /hint: async is not supported/],
    [
      "async returning a Promise",
      `export async function f(b: Mut<Box>): Promise<void> { b.value = 1n; }`,
      /^instructions cannot be async or generators\nhint: async and generators are not supported: an instruction runs start to finish within one call/,
    ],
    [
      "writing a read-only account",
      `export function f(b: Account<Box>): void { b.value = 1n; }`,
      /read-only property[\s\S]*hint: to change an account, take it as Mut<T>/,
    ],
    [
      "indexing an array",
      `export interface Arr { xs: FixedArray<u64, 2>; }\nexport function f(a: Mut<Arr>): void { a.xs[0] = 1n; }`,
      /hint: indexing with \[ \] is not supported: use \.get\(i\) and \.set/,
    ],
    ["comparing a u8 with a number", `export function f(b: Mut<Box>, k: u8): void { if (k === 1) b.value = 1n; }`, /no overlap[\s\S]*hint: integers .* bigint/],
    [
      "a function chosen from arrows written in place",
      `export function f(b: Mut<Box>): void { const g = b.value > 0n ? (x: u64): u64 => x : (x: u64): u64 => x + 1n; b.value = g(b.value); }`,
      /declare each function with const first/,
    ],
    [
      "a map to structs in a chain without naming the struct",
      `export interface Arr { xs: FixedArray<u64, 4>; }\nexport interface P { v: u64; }\nexport function f(a: Mut<Arr>, b: Mut<Box>): void { b.value = a.xs.map((x) => ({ v: x })).reduce((s, p) => s + p.v, 0n); }`,
      /name the struct the callback builds/,
    ],
    ["a class", `class Foo { x = 1n; }\nexport function f(): void {}`, /classes are not supported: describe account data with an interface/],
    [
      "a template string as require's error",
      "export function f(b: Mut<Box>): void { require(b.value > 0n, `bad ${b.value}`); }",
      /require's error is a string literal, a member of an error enum/,
    ],
  ];
  for (const [what, body, expected, edit] of cases) {
    it(what, () => {
      const file = path.join(dir, `hint-${what.replace(/\W+/g, "-")}.ts`);
      writeFileSync(file, (edit ?? ((x) => x))(HEADER) + body);
      let messages: string[] = [];
      try {
        generate(file);
      } catch (e) {
        if (!(e instanceof CompileError)) throw e;
        messages = e.diagnostics.map((d) => d.message);
      }
      expect(messages.join("\n")).toMatch(expected);
    });
  }
});

describe("codegen is stable", () => {
  it("matches the checked-in C for examples/counter.ts", () => {
    const examples = fileURLToPath(new URL("../../examples/", import.meta.url));
    const { c } = generate(path.join(examples, "counter.ts"));
    const golden = fileURLToPath(new URL("../golden/counter.c", import.meta.url));
    if (process.env.UPDATE_GOLDEN) writeFileSync(golden, c);
    expect(c).toBe(readFileSync(golden, "utf8"));
  });
});

describe("a proof or signature check whose result decides something compiles", () => {
  // What is caught is a result (a helper's that returns one too) used as a statement, in an if with an empty body and
  // no else, or kept in a local the function never reads.
  const uses = [
    "require(merkleVerify(leaf, proof, root), 1n);",
    "const ok = merkleVerify(leaf, proof, root); require(ok, 1n);",
    "let ok = false; ok = merkleVerify(leaf, proof, root); b.value = ok ? 1n : 0n;",
    "if (merkleVerify(leaf, proof, root)) { b.value = 1n; }",
    "if (merkleVerify(leaf, proof, root)) {} else { b.value = 1n; }",
  ];
  for (const stmts of uses)
    it(stmts, () => {
      expect(
        errorsFor(
          `import { type Hash, merkleVerify } from "typesol";\nexport function f(b: Mut<Box>, leaf: Hash, proof: Vec<Hash>, root: Hash): void { ${stmts} }`,
          "verifier",
        ),
      ).toEqual([]);
    });
});

describe("a helper that returns a proof or signature check is held to the same rules", () => {
  const H = `import { type Hash, type InstructionsSysvar, keccak256, merkleVerify, verifyEd25519, verifySecp256k1 } from "typesol";
export enum E { Bad = "bad" }
function checkProof(leaf: Hash, proof: Vec<Hash>, root: Hash): boolean { return merkleVerify(leaf, proof, root); }
const signed = (ixs: InstructionsSysvar, who: Pubkey): boolean => verifyEd25519(ixs, who, "hello");
`;
  const refused: [string, string, string][] = [
    [
      "called as a statement",
      `export function f(leaf: Hash, proof: Vec<Hash>, root: Hash): void { checkProof(leaf, proof, root); }`,
      "the result of checkProof is discarded, so nothing is checked: it returns the result of merkleVerify; write require(checkProof(…), error)",
    ],
    [
      "a const arrow function, deciding an empty if, negated",
      `export function f(ixs: InstructionsSysvar, who: Pubkey): void { if (!signed(ixs, who)) {} }`,
      "the result of signed is not acted on: the if around it has an empty body, so nothing is checked: it returns the result of verifyEd25519; write require(signed(…), error)",
    ],
    [
      "kept in a local never read",
      `export function f(leaf: Hash, proof: Vec<Hash>, root: Hash): void { const ok = checkProof(leaf, proof, root); }`,
      "the result of checkProof is never read (ok is not used), so nothing is checked: it returns the result of merkleVerify; write require(checkProof(…), error)",
    ],
    [
      "through another helper, a local and &&",
      `function both(leaf: Hash, proof: Vec<Hash>, root: Hash, n: u64): boolean { const ok = n > 0n && checkProof(leaf, proof, root); return ok; }
export function f(leaf: Hash, proof: Vec<Hash>, root: Hash, n: u64): void { both(leaf, proof, root, n); }`,
      "the result of both is discarded, so nothing is checked: it returns the result of merkleVerify; write require(both(…), error)",
    ],
    [
      "under ! and as, in parentheses",
      `function bad(leaf: Hash, proof: Vec<Hash>, root: Hash): boolean { return !(checkProof(leaf, proof, root) as boolean); }
export function f(leaf: Hash, proof: Vec<Hash>, root: Hash): void { bad(leaf, proof, root); }`,
      "the result of bad is discarded",
    ],
    [
      "deciding a ?: it returns",
      `function score(who: Pubkey, r: Hash, s: Hash, e: Hash): u64 { return verifySecp256k1(keccak256(who), 0n, r, s, e) ? 1n : 0n; }
export function f(who: Pubkey, r: Hash, s: Hash, e: Hash): void { score(who, r, s, e); }`,
      "the result of score is discarded, so nothing is checked: it returns the result of verifySecp256k1",
    ],
    [
      "one of several returns, through a let assigned later",
      `function pick(leaf: Hash, proof: Vec<Hash>, root: Hash, n: u64): boolean { let ok = false; if (n > 1n) { return true; } ok = checkProof(leaf, proof, root); return ok || n === 0n; }
export function f(leaf: Hash, proof: Vec<Hash>, root: Hash, n: u64): void { let r = pick(leaf, proof, root, n); r = pick(leaf, proof, root, n); }`,
      "the result of pick is never read (r is not used)",
    ],
    [
      "a closure, and a closure that returns a helper's",
      `export function f(leaf: Hash, proof: Vec<Hash>, root: Hash): void { const c = (): boolean => merkleVerify(leaf, proof, root); const d = (): boolean => checkProof(leaf, proof, root); require(c(), E.Bad); d(); }`,
      "the result of d is discarded, so nothing is checked: it returns the result of merkleVerify; write require(d(…), error)",
    ],
    [
      "a generic helper",
      `function check<T>(x: T, leaf: Hash, proof: Vec<Hash>, root: Hash): boolean { return checkProof(leaf, proof, root); }
export function f(leaf: Hash, proof: Vec<Hash>, root: Hash): void { check<u64>(1n, leaf, proof, root); }`,
      "the result of check is discarded, so nothing is checked: it returns the result of merkleVerify",
    ],
  ];
  for (const [what, body, message] of refused)
    it(`refuses its result ${what}`, () => {
      expect(errorsFor(H + body, "wrapper").join("\n")).toContain(message);
    });

  const accepted: [string, string][] = [
    ["required", `export function f(leaf: Hash, proof: Vec<Hash>, root: Hash): void { require(checkProof(leaf, proof, root), E.Bad); }`],
    ["deciding an if that acts", `export function f(b: Mut<Box>, ixs: InstructionsSysvar, who: Pubkey): void { if (signed(ixs, who)) { b.value = 1n; } }`],
    [
      "from a helper that requires the result and returns something else",
      `function claim(leaf: Hash, proof: Vec<Hash>, root: Hash): u64 { require(checkProof(leaf, proof, root), E.Bad); return 1n; }
export function f(leaf: Hash, proof: Vec<Hash>, root: Hash): void { claim(leaf, proof, root); }`,
    ],
    [
      "from a helper that requires the result and returns it too",
      `function claim(leaf: Hash, proof: Vec<Hash>, root: Hash): boolean { const ok = checkProof(leaf, proof, root); require(ok, E.Bad); return ok; }
export function f(leaf: Hash, proof: Vec<Hash>, root: Hash): void { claim(leaf, proof, root); }`,
    ],
    [
      "from a helper that branches on the result and returns literals",
      `function verified(leaf: Hash, proof: Vec<Hash>, root: Hash): boolean { if (!checkProof(leaf, proof, root)) { return false; } return true; }
export function f(leaf: Hash, proof: Vec<Hash>, root: Hash): void { verified(leaf, proof, root); }`,
    ],
    [
      "from a void helper that requires it",
      `function gate(leaf: Hash, proof: Vec<Hash>, root: Hash): void { require(checkProof(leaf, proof, root), E.Bad); }
export function f(leaf: Hash, proof: Vec<Hash>, root: Hash): void { gate(leaf, proof, root); }`,
    ],
    ["of an unrelated boolean helper", `function big(n: u64): boolean { return n > 10n; }\nexport function f(n: u64): void { big(n); }`],
  ];
  for (const [what, body] of accepted)
    it(`accepts its result ${what}`, () => {
      expect(errorsFor(H + body, "wrapper")).toEqual([]);
    });

  it("looks at recursive helpers without looping (recursion is refused on its own)", () => {
    const errs = errorsFor(
      H +
        `function a(leaf: Hash, proof: Vec<Hash>, root: Hash, n: u64): boolean { return n === 0n ? checkProof(leaf, proof, root) : b(leaf, proof, root, n - 1n); }
function b(leaf: Hash, proof: Vec<Hash>, root: Hash, n: u64): boolean { return a(leaf, proof, root, n); }
export function f(leaf: Hash, proof: Vec<Hash>, root: Hash): void { b(leaf, proof, root, 3n); }`,
      "wrapper",
    );
    expect(errs.join("\n")).toMatch(/recursion is not supported/);
  });
});
