// Labeled statements (break / continue to an outer loop, break out of a block) and logical assignment (||=, &&=, ??=).
import { type FixedVec, type Init, type Mut, type Option, type Signer, type SystemProgram, type Vec, type u64, type u8, fixedVec } from "typesol";

export type Point = { x: u64; y: u64 };

export interface State {
  bump: u8;
  f: boolean;
  g: boolean;
  best: Option<u64>;
  at: Option<Point>;
  /** How many times a right side ran. */
  calls: u64;
}

export function setup(admin: Mut<Signer>, state: Init<State>, systemProgram: SystemProgram): void {
  state.bump = state.create(admin, ["state", admin.key]);
}

/** Nested for loops: `continue outer` runs the outer step, `break outer` leaves both. */
export function grid(n: u64, skipAt: u64, stopAt: u64): u64 {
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
}

/** Three levels; the jumps name the middle and the outer loop. */
export function deep(n: u64): u64 {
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
}

/** while and for … of, labeled; the inner loop continues the outer one. */
export function lists(xs: Vec<u64>, limit: u64): u64 {
  const ys: FixedVec<u64, 8> = fixedVec([1n, 2n, 3n, 4n]);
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
}

/** do … while, labeled: `continue again` goes to the test. */
export function repeat(n: u64): u64 {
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
}

/** A labeled block: `break done` skips the rest of it. */
export function block(a: u64): u64 {
  let n = 1n;
  done: {
    if (a > 5n) break done;
    n = 2n;
    for (let i = 0n; i < a; i++) if (i === 2n) break done;
    n = 3n;
  }
  return n;
}

function note(state: Mut<State>, v: boolean): boolean {
  state.calls += 1n;
  return v;
}

/** `||=` and `&&=` on account fields and locals: the right side runs (and counts) only when needed. */
export function logic(state: Mut<State>, f: boolean, g: boolean, v: boolean): u64 {
  state.f = f;
  state.g = g;
  state.calls = 0n;
  state.f ||= note(state, v);
  state.g &&= note(state, v);
  let l = f;
  l ||= note(state, !v);
  let m = g;
  m &&= note(state, !v);
  return (l ? 1n : 0n) + (m ? 2n : 0n);
}

function seen(state: Mut<State>, v: u64): u64 {
  state.calls += 1n;
  return v;
}

/** `??=` on an Option field, an Option<struct> field and an Option local: written only when empty. */
export function fill(state: Mut<State>, start: Option<u64>, v: u64): u64 {
  state.best = start;
  state.at = null;
  state.calls = 0n;
  state.best ??= seen(state, v);
  state.best ??= seen(state, v + 1n);
  state.at ??= { x: seen(state, v), y: 2n };
  state.at ??= { x: seen(state, 0n), y: 0n };
  let o: Option<u64> = start;
  o ??= seen(state, v * 2n);
  return o;
}
