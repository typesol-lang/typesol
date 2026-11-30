// Structs written as object types (`type Point = { … }`), structs that extend others, and spreads in struct literals.
import { type FixedArray, type Init, type Mut, type Pubkey, type Signer, type SystemProgram, type u32, type u8, emit, u64 } from "typesol";

/** An object type alias is a struct, as an interface is. */
export type Point = { x: u64; y: u64 };

export interface Base {
  id: u32;
  owner: Pubkey;
}

/** Fields: id, owner (Base's), then qty, pos. */
export interface Item extends Base {
  qty: u64;
  pos: Point;
}

export type Tagged = { tag: u8 };

/** Fields: id, owner, qty, pos (Item's), tag (Tagged's), then note. */
export interface Wide extends Item, Tagged {
  note: u64;
}

/** An event declared as an object type. */
export type Moved = { who: Pubkey; to: Point; n: u64 };

export interface Board {
  bump: u8;
  item: Item;
  wide: Wide;
  base: Base;
  /** The order side effects ran in: each mark() appends its value. */
  trail: FixedArray<u64, 8>;
  marks: u64;
  out: u64;
}

export function setup(admin: Mut<Signer>, board: Init<Board>, systemProgram: SystemProgram): void {
  board.bump = board.create(admin, ["board", admin.key]);
}

/** Record `v` in the trail and return it: shows when an entry was evaluated. */
function mark(board: Mut<Board>, v: u64): u64 {
  board.trail.set(board.marks, v);
  board.marks += 1n;
  return v;
}

export function put(board: Mut<Board>, id: u32, owner: Pubkey, qty: u64, x: u64, y: u64): void {
  board.item = { id, owner, qty, pos: { x, y } };
}

/** A child built from its parent: the parent's fields copied, the child's own given. */
export function widen(board: Mut<Board>, tag: u8, note: u64): void {
  board.wide = { ...board.item, pos: { ...board.item.pos }, tag, note: mark(board, note) };
}

/** A parent built from a child: the parent's fields copied from it. */
export function narrow(board: Mut<Board>): void {
  board.base = { ...board.wide };
}

/** Changes the item while its spread is being built: the spread already copied the old fields. */
function bumpQty(board: Mut<Board>, q: u64): u64 {
  board.item.id += 1n;
  board.item.qty = 999n;
  return mark(board, q);
}

/** Entries run left to right, each once; later entries win; the spread reads the fields at its place. */
export function edit(board: Mut<Board>, q: u64): void {
  board.item = { ...board.item, qty: bumpQty(board, q), pos: { ...board.item.pos, y: mark(board, 7n) } };
}

/** An entry before a spread runs before it: the spread then reads what that entry changed. */
export function before(board: Mut<Board>, x: u64): void {
  board.wide = { tag: 3n, note: bumpQty(board, x), ...board.item, pos: { ...board.item.pos } };
}

/** A spread copy is a value of its own: changing it or its source leaves the other alone. */
export function copyThenChange(board: Mut<Board>): void {
  const c: Item = { ...board.item, pos: { ...board.item.pos } };
  board.item.qty += 100n;
  board.item.pos.x += 5n;
  c.qty += 1n;
  board.out = c.qty * 1000000n + board.item.qty * 1000n + c.pos.x;
}

/** An object-type struct as a helper's parameter and result. */
function shift(p: Point, d: u64): Point {
  return { ...p, x: p.x + d };
}

export function move(board: Mut<Board>, who: Signer, d: u64): void {
  board.item.pos = shift(board.item.pos, d);
  emit<Moved>({ who: who.key, to: { x: board.item.pos.x, y: board.item.pos.y }, n: d });
}

/** Object-type structs as instruction arguments and result. */
export function mid(a: Point, b: Point): Point {
  return { x: (a.x + b.x) / 2n, y: (a.y + b.y) / 2n };
}

/** A struct that extends others, as an instruction argument: its fields in their declared order. */
export function score(w: Wide): u64 {
  return u64(w.id) * 1000000n + w.qty * 10000n + w.pos.x * 1000n + w.pos.y * 100n + u64(w.tag) * 10n + w.note;
}
