// `return` from inside loops that hold loadAccountMut views, in helpers and in closures: the views end with the
// function, so the caller loads the same accounts again afterwards. rest.get(0n) and rest.get(1n) are two Counter
// accounts.
import { type RemainingAccounts, type Signer, type u64, fixedArray, loadAccountMut, remainingAccounts } from "typesol";

export interface Counter {
  n: u64;
}

/** Load both accounts again: fails (2040) if a view of either was still held. */
function after(rest: RemainingAccounts): void {
  afterWith(rest, 0n);
}

/** after, adding `extra` to account 1 too (a view outside a loop lasts the instruction: each account loads once here). */
function afterWith(rest: RemainingAccounts, extra: u64): void {
  const a = loadAccountMut<Counter>(rest.get(0n));
  a.n += 100n;
  const b = loadAccountMut<Counter>(rest.get(1n));
  b.n += 1000n + extra;
}

/** The first pass whose count passes `limit`, counting in account 0 each pass; 99 if none does. */
function firstOver(rest: RemainingAccounts, limit: u64): u64 {
  for (let i = 0n; i < 4n; i++) {
    const a = loadAccountMut<Counter>(rest.get(0n));
    a.n += 1n;
    if (a.n > limit) return i;
  }
  return 99n;
}

/** A value returned from inside a loop holding a view, called twice. */
export function returnValue(payer: Signer, limit: u64): void {
  const rest = remainingAccounts();
  const i = firstOver(rest, limit);
  const j = firstOver(rest, limit + 2n);
  afterWith(rest, i * 10n + j);
}

/** `return;` from the inner of two loops, both holding a view. */
function nested(rest: RemainingAccounts, stopAt: u64): void {
  for (let i = 0n; i < 3n; i++) {
    const a = loadAccountMut<Counter>(rest.get(0n));
    a.n += 1n;
    for (let j = 0n; j < 3n; j++) {
      const b = loadAccountMut<Counter>(rest.get(1n));
      b.n += 10n;
      if (i * 3n + j === stopAt) return;
    }
  }
}

export function returnNested(payer: Signer, stopAt: u64): void {
  const rest = remainingAccounts();
  nested(rest, stopAt);
  after(rest);
}

/** `return` from a for … of and a do … while holding views. */
function otherLoops(rest: RemainingAccounts, stopAt: u64): u64 {
  const steps = fixedArray<u64, 3>(1n);
  let t = 0n;
  for (const s of steps) {
    const a = loadAccountMut<Counter>(rest.get(0n));
    t += s;
    a.n += t;
    if (t === stopAt) return t;
  }
  let k = 0n;
  do {
    const b = loadAccountMut<Counter>(rest.get(1n));
    b.n += 10n;
    k += 1n;
    if (k + 3n === stopAt) return k;
  } while (k < 3n);
  return 0n;
}

export function returnOtherLoops(payer: Signer, stopAt: u64): void {
  const rest = remainingAccounts();
  const r = otherLoops(rest, stopAt);
  const a = loadAccountMut<Counter>(rest.get(0n));
  a.n += r * 1000n;
  // Loaded again, through a second call, before the final loads.
  const r2 = otherLoops2(rest, stopAt);
  a.n += r2;
  const b = loadAccountMut<Counter>(rest.get(1n));
  b.n += 1n;
}

/** The same loops as otherLoops, for account 1 only (account 0 is held by the caller by then). */
function otherLoops2(rest: RemainingAccounts, stopAt: u64): u64 {
  for (let i = 0n; i < 3n; i++) {
    const b = loadAccountMut<Counter>(rest.get(1n));
    b.n += 100n;
    if (i === stopAt) return i + 7n;
  }
  return 0n;
}

/** A closure returning from inside a loop holding a view, called twice from the instruction. */
export function closureReturn(payer: Signer, limit: u64): void {
  const rest = remainingAccounts();
  const firstAbove = (lim: u64): u64 => {
    for (let i = 0n; i < 4n; i++) {
      const a = loadAccountMut<Counter>(rest.get(0n));
      a.n += 1n;
      if (a.n > lim) return i;
    }
    return 99n;
  };
  const x = firstAbove(limit);
  const y = firstAbove(limit + 1n);
  afterWith(rest, x * 10n + y);
}

/** A return from a loop of the instruction itself: nothing runs after it. */
export function instructionReturn(payer: Signer, stopAt: u64): void {
  const rest = remainingAccounts();
  for (let i = 0n; i < 3n; i++) {
    const a = loadAccountMut<Counter>(rest.get(0n));
    a.n += 1n;
    if (i === stopAt) return;
  }
  after(rest);
}
