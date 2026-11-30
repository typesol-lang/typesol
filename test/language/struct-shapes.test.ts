// `type X = { … }` structs, `interface B extends A`, and `{ ...p, x }` in struct literals: each run against the same
// steps written in JavaScript, and the forms refused.
import { web3 } from "@anchor-lang/core";
import { fileURLToPath } from "node:url";
import { beforeAll, describe, expect, it } from "vitest";
import { BN, SYSTEM_PROGRAM, compileErrors, decodeAccount, deployFile, expectOk, fundedSigner, ix, pda, send, type Deployed, type Meta } from "../harness.js";

type Point = { x: bigint; y: bigint };
type Item = { id: bigint; owner: string; qty: bigint; pos: Point };
type Wide = Item & { tag: bigint; note: bigint };
type Board = { item: Item; wide: Wide; base: { id: bigint; owner: string }; trail: bigint[]; marks: bigint; out: bigint };

/** The fixture's instructions, as JavaScript runs them on plain objects (spreads, evaluation order and all). */
const js = {
  fresh(): Board {
    const item = { id: 0n, owner: "11111111111111111111111111111111", qty: 0n, pos: { x: 0n, y: 0n } };
    return {
      item,
      wide: { ...item, pos: { ...item.pos }, tag: 0n, note: 0n },
      base: { id: 0n, owner: item.owner },
      trail: Array(8).fill(0n),
      marks: 0n,
      out: 0n,
    };
  },
  mark(b: Board, v: bigint): bigint {
    b.trail[Number(b.marks)] = v;
    b.marks += 1n;
    return v;
  },
  bumpQty(b: Board, q: bigint): bigint {
    b.item.id += 1n;
    b.item.qty = 999n;
    return js.mark(b, q);
  },
  put(b: Board, id: bigint, owner: string, qty: bigint, x: bigint, y: bigint) {
    b.item = { id, owner, qty, pos: { x, y } };
  },
  widen(b: Board, tag: bigint, note: bigint) {
    b.wide = { ...b.item, pos: { ...b.item.pos }, tag, note: js.mark(b, note) };
  },
  narrow(b: Board) {
    const { id, owner } = { ...b.wide };
    b.base = { id, owner }; // a Base keeps only its own fields
  },
  edit(b: Board, q: bigint) {
    b.item = { ...b.item, qty: js.bumpQty(b, q), pos: { ...b.item.pos, y: js.mark(b, 7n) } };
  },
  before(b: Board, x: bigint) {
    b.wide = { tag: 3n, note: js.bumpQty(b, x), ...b.item, pos: { ...b.item.pos } };
  },
  copyThenChange(b: Board) {
    const c = { ...b.item, pos: { ...b.item.pos } };
    b.item.qty += 100n;
    b.item.pos.x += 5n;
    c.qty += 1n;
    b.out = c.qty * 1000000n + b.item.qty * 1000n + c.pos.x;
  },
  move(b: Board, d: bigint) {
    const shift = (p: Point, d: bigint): Point => ({ ...p, x: p.x + d });
    b.item.pos = shift(b.item.pos, d);
  },
};

describe("object-type structs, extends and spreads", () => {
  let d: Deployed;
  beforeAll(async () => {
    d = await deployFile(fileURLToPath(new URL("../fixtures/struct-shapes.ts", import.meta.url)));
  });

  const big = (v: BN | number) => BigInt(v.toString());
  const point = (p: { x: BN; y: BN }): Point => ({ x: big(p.x), y: big(p.y) });
  const item = (i: { id: number; owner: { toString(): string }; qty: BN; pos: { x: BN; y: BN } }): Item => ({
    id: BigInt(i.id),
    owner: i.owner.toString(),
    qty: big(i.qty),
    pos: point(i.pos),
  });

  it("runs every step as JavaScript does", async () => {
    const admin = await fundedSigner(d.svm);
    const [boardAddr] = await pda(d.programId, ["board", admin.address]);
    const board: Meta = { address: boardAddr, writable: true };
    expectOk(await send(d.svm, admin, [ix(d, "setup", {}, [{ address: admin.address, signer: admin, writable: true }, board, { address: SYSTEM_PROGRAM }])]));
    const read = (): Board => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const b = decodeAccount<any>(d, d.svm, "Board", boardAddr);
      return {
        item: item(b.item),
        wide: { ...item(b.wide), tag: BigInt(b.wide.tag), note: big(b.wide.note) },
        base: { id: BigInt(b.base.id), owner: b.base.owner.toString() },
        trail: b.trail.map(big),
        marks: big(b.marks),
        out: big(b.out),
      };
    };
    const model = js.fresh();
    const step = async (name: string, args: Record<string, unknown>, run: () => void, extra: Meta[] = []) => {
      expectOk(await send(d.svm, admin, [ix(d, name, args, [board, ...extra])]));
      run();
      expect(read()).toEqual(model);
    };
    const owner = admin.address;
    await step("put", { id: 41, owner: new web3.PublicKey(owner), qty: new BN(5), x: new BN(10), y: new BN(20) }, () =>
      js.put(model, 41n, owner, 5n, 10n, 20n),
    );
    await step("widen", { tag: 9, note: new BN(77) }, () => js.widen(model, 9n, 77n));
    await step("narrow", {}, () => js.narrow(model));
    // The spread copies the item before bumpQty changes it: the old id and pos, the new qty, then y from mark().
    await step("edit", { q: new BN(33) }, () => js.edit(model, 33n));
    // An entry before the spread runs first, and the spread sees what it changed.
    await step("before", { x: new BN(4) }, () => js.before(model, 4n));
    await step("copy_then_change", {}, () => js.copyThenChange(model));
    await step("move", { d: new BN(6) }, () => js.move(model, 6n), [{ address: admin.address, signer: admin }]);
    expect(model.trail.slice(0, 4)).toEqual([77n, 33n, 7n, 4n]);
  });

  it("emits an object-type event and takes object-type and extending structs as arguments and results", async () => {
    const payer = await fundedSigner(d.svm);
    const r = expectOk(await send(d.svm, payer, [ix(d, "mid", { a: { x: new BN(10), y: new BN(4) }, b: { x: new BN(20), y: new BN(8) } }, [])]));
    const out = Buffer.from(r.returnData().data());
    expect([out.readBigUInt64LE(0), out.readBigUInt64LE(8)]).toEqual([15n, 6n]);

    const w = { id: 7, owner: new web3.PublicKey(payer.address), qty: new BN(3), pos: { x: new BN(2), y: new BN(1) }, tag: 5, note: new BN(9) };
    const s = expectOk(await send(d.svm, payer, [ix(d, "score", { w }, [])]));
    expect(Buffer.from(s.returnData().data()).readBigUInt64LE(0)).toBe(7n * 1000000n + 3n * 10000n + 2n * 1000n + 1n * 100n + 5n * 10n + 9n);
    // The IDL lists an extending struct's fields as it stores them: the parents' first, in the extends order.
    const wide = (d.idl.types ?? []).find((t) => t.name === "Wide")!;
    expect((wide.type as { fields: { name: string }[] }).fields.map((f) => f.name)).toEqual(["id", "owner", "qty", "pos", "tag", "note"]);

    const admin = await fundedSigner(d.svm);
    const [boardAddr] = await pda(d.programId, ["board", admin.address]);
    const board: Meta = { address: boardAddr, writable: true };
    expectOk(await send(d.svm, admin, [ix(d, "setup", {}, [{ address: admin.address, signer: admin, writable: true }, board, { address: SYSTEM_PROGRAM }])]));
    const m = expectOk(await send(d.svm, admin, [ix(d, "move", { d: new BN(3) }, [board, { address: admin.address, signer: admin }])]));
    const ev = m
      .logs()
      .filter((l) => l.startsWith("Program data: "))
      .map((l) => d.coder.events.decode(l.slice("Program data: ".length)))[0]!;
    expect(ev.name).toBe("Moved");
    const data = ev.data as { who: { toString(): string }; to: { x: BN; y: BN }; n: BN };
    expect([data.who.toString(), point(data.to), big(data.n)]).toEqual([admin.address, { x: 3n, y: 0n }, 3n]);
  });

  const head = `import { type Mut, type Signer, type u64, type u8, type Inout, emit } from "typesol";\n`;
  const errors = (body: string) => compileErrors(head + body);

  it("refuses the shapes of struct it does not support", () => {
    expect(errors(`type Pair<T> = { a: T; b: T };\nexport function f(a: u64): u64 { return a; }`)).toMatch(/^structs cannot be generic/);
    expect(errors(`export type A = { a: u64 } & { b: u64 };\nexport function f(c: Mut<A>): void {}`)).toMatch(
      /^intersection types .* are not supported: declare an interface that extends/,
    );
    expect(errors(`export type G = { s: Signer };\nexport function f(c: G): void {}`)).toBe("account groups are interfaces: export interface G { … }");
    expect(errors(`type L = { a: u64 };\nexport function f(c: Mut<L>): void {}`)).toBe(
      "L is not exported, but account data uses it, which puts it in the IDL: export type L",
    );
  });

  it("refuses the forms of extends it does not support, with one error each", () => {
    const base = `export interface A { a: u64 }\n`;
    const use = `\nexport function f(c: Mut<B>): void {}`;
    expect(errors(`${base}export interface G<T> { x: T }\nexport interface B extends G<u64> { b: u64 }${use}`)).toMatch(
      /a struct cannot extend a generic type \(G<u64>\)/,
    );
    expect(errors(`${base}export interface C { a: u8 }\nexport interface B extends A, C { b: u64 }${use}`)).toBe(
      "C.a and A.a have different types; B cannot extend both",
    );
    expect(errors(`${base}export interface B extends A { a: u64; b: u64 }${use}`)).toBe(
      'B inherits "a" from A: a struct cannot declare an inherited field again; leave it out',
    );
    expect(errors(`export interface Ctx { s: Signer }\nexport interface B extends Ctx { b: u64 }${use}`)).toBe(
      "B cannot extend Ctx, an account group: a struct extends structs; hold the group as a field of an account group instead",
    );
    expect(errors(`${base}export interface B extends A, A { b: u64 }${use}`)).toBe("B extends A twice");
    expect(errors(`${base}export interface Ctx extends A { s: Signer }\nexport function f(c: Ctx): void {}`)).toMatch(
      /^an account group cannot extend other types/,
    );
    // Two parents with the same field of the same type: one field.
    expect(
      errors(
        `${base}export interface C { a: u64; c: u8 }\nexport interface B extends A, C { b: u64 }\nexport function f(c: Mut<B>): u64 { return c.a + c.b; }`,
      ),
    ).toBe("");
  });

  it("refuses a child where its parent is expected (JavaScript would share the object)", () => {
    const decls = `export interface Base { a: u64 }\nexport interface Child extends Base { b: u64 }\nexport interface H { base: Base; child: Child }\nfunction h(p: Base): u64 { return p.a; }\n`;
    const note = "a Child is not used as its parent Base (TypeSOL copies structs where JavaScript shares the object)";
    for (const body of [
      `export function f(c: Mut<Child>): u64 { return h(c); }`,
      `export function f(c: Mut<H>): u64 { return h(c.child); }`,
      `export function f(c: Mut<H>): void { c.base = c.child; }`,
      `export function f(c: Mut<H>): void { const b: Base = c.child; c.base.a = b.a; }`,
    ])
      expect(errors(decls + body)).toContain(note);
    // A copy of the parent's fields is written as a spread.
    expect(errors(`${decls}export function f(c: Mut<H>): u64 { c.base = { ...c.child }; return h({ ...c.child }); }`)).toBe("");
  });

  it("refuses spreads it cannot give JavaScript's result", () => {
    const decls = `export interface P { x: u64; y: u64 }\nexport interface Q { x: u64; y: u64 }\nexport interface N { p: P; n: u64 }\nexport interface S { p: P; q: Q; nn: N }\n`;
    expect(errors(`${decls}export function f(s: Mut<S>): void { s.p = { ...s.q }; }`)).toBe(
      "...s.q is a Q, not a P: spread a P, a struct P extends, or one that extends P",
    );
    expect(errors(`${decls}export function f(s: Mut<S>): void { s.nn = { ...s.nn, n: 1n }; }`)).toBe(
      "...s.nn would copy p, a P: JavaScript shares that object between the two values, TypeSOL copies it; give p after the spread (p: { ...s.nn.p } copies it in JavaScript too)",
    );
    expect(errors(`${decls}export function f(s: Mut<S>): void { s.nn = { ...s.nn, p: { ...s.nn.p }, n: 1n }; }`)).toBe("");
    expect(errors(`${decls}export function f(s: Mut<S>): void { emit<P>({ ...s.p }); }`)).toBe(
      "spread (...) is not supported in emit<T>(…): write each field, field: value",
    );
    expect(errors(`${decls}export function f(s: Mut<S>, x: u64): void { s.p = { ...{ x, y: x } }; }`)).toMatch(/^\.\.\.value takes a struct/);
  });
});
