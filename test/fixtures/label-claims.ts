// Jumps out of loops that hold loadAccountMut views: break / continue to a label, out of a labeled block, from a
// switch, and a plain break. rest.get(0n) and rest.get(1n) are two Counter accounts.
import { type RemainingAccounts, type Signer, type u64, loadAccountMut, remainingAccounts } from "typesol";

export interface Counter {
  n: u64;
}

/** Load both accounts again after the loop: fails (2040) if a view of either was still held. */
function after(rest: RemainingAccounts): void {
  const a = loadAccountMut<Counter>(rest.get(0n));
  a.n += 100n;
  const b = loadAccountMut<Counter>(rest.get(1n));
  b.n += 1000n;
}

/** `break outer` from the inner loop; both loop bodies hold a view. */
export function breakOuter(payer: Signer, stopAt: u64): void {
  const rest = remainingAccounts();
  outer: for (let i = 0n; i < 3n; i++) {
    const a = loadAccountMut<Counter>(rest.get(0n));
    a.n += 1n;
    for (let j = 0n; j < 3n; j++) {
      const b = loadAccountMut<Counter>(rest.get(1n));
      b.n += 10n;
      if (i * 3n + j === stopAt) break outer;
    }
  }
  after(rest);
}

/** `continue outer` from the inner loop: the next outer pass loads both accounts again. */
export function continueOuter(payer: Signer, skipAt: u64): void {
  const rest = remainingAccounts();
  outer: for (let i = 0n; i < 3n; i++) {
    const a = loadAccountMut<Counter>(rest.get(0n));
    a.n += 1n;
    for (let j = 0n; j < 3n; j++) {
      const b = loadAccountMut<Counter>(rest.get(1n));
      b.n += 10n;
      if (j === skipAt) continue outer;
      b.n += 5n;
    }
    a.n += 2n;
  }
  after(rest);
}

/** `break done` out of a labeled block from inside a loop holding a view. */
export function blockBreak(payer: Signer, stopAt: u64): void {
  const rest = remainingAccounts();
  done: {
    for (let i = 0n; i < 4n; i++) {
      const a = loadAccountMut<Counter>(rest.get(0n));
      a.n += 1n;
      if (i === stopAt) break done;
    }
    // Skipped by the jump. In a loop of its own, so the view ends with it (a view outside a loop lasts the instruction).
    for (let k = 0n; k < 1n; k++) {
      const b = loadAccountMut<Counter>(rest.get(1n));
      b.n += 7n;
    }
  }
  after(rest);
}

/** Labeled jumps from a switch inside the inner loop: 0 continues the outer loop, 1 leaves both. */
export function fromSwitch(payer: Signer, at: u64, mode: u64): void {
  const rest = remainingAccounts();
  outer: for (let i = 0n; i < 3n; i++) {
    const a = loadAccountMut<Counter>(rest.get(0n));
    a.n += 1n;
    for (let j = 0n; j < 3n; j++) {
      const b = loadAccountMut<Counter>(rest.get(1n));
      b.n += 10n;
      if (i * 3n + j === at)
        switch (mode) {
          case 0n:
            continue outer;
          case 1n:
            break outer;
          default:
            break; // leaves the switch only
        }
      b.n += 5n;
    }
  }
  after(rest);
}

/** Every outer pass claims the same inner account, the earlier passes left through `continue outer`. */
export function sameEachPass(payer: Signer, passes: u64): void {
  const rest = remainingAccounts();
  outer: for (let i = 0n; i < passes; i++) {
    for (let j = 0n; j < 2n; j++) {
      const b = loadAccountMut<Counter>(rest.get(1n));
      b.n += 1n;
      continue outer;
    }
  }
  after(rest);
}

/** A plain `break` out of a loop holding a view. */
export function plainBreak(payer: Signer, stopAt: u64): void {
  const rest = remainingAccounts();
  for (let i = 0n; i < 3n; i++) {
    const a = loadAccountMut<Counter>(rest.get(0n));
    a.n += 1n;
    if (i === stopAt) break;
  }
  after(rest);
}
