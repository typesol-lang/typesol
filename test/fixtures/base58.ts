// Base58 text of 32-byte values (test/language/base58.test.ts): each key of the list joined into a template, so the
// runtime's encoder writes it (a bare log(key) is the sol_log_pubkey syscall's text instead).
import { type Pubkey, type Vec, log } from "typesol";

export function keys(list: Vec<Pubkey>): void {
  for (const k of list) log(`${k}`);
}

export function one(key: Pubkey): void {
  log(`${key}`);
}
