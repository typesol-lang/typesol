import ts from "typescript";
import {
  type OptionInner,
  INT_INFO,
  type AccountParam,
  type FieldType,
  type ProgramModel,
  type Helper,
  type IntName,
  type ParamKind,
  type ScalarType,
  type StructDef,
  type ValueType,
  fixedVecName,
  heapVecName,
  isWritable,
  optionKey,
} from "../model.js";

// Types, limits and C type helpers shared by the emitter modules.

/** Maximum accounts the generated entrypoint deserializes. */
export const MAX_ACCOUNTS = 32;
/** The most accounts one instruction takes: 32, or what the program declares with `const MAX_ACCOUNTS = …n` (33–255). */
export function accountLimit(model: Pick<ProgramModel, "constants">): number {
  const c = model.constants.get("MAX_ACCOUNTS");
  return c && typeof c.value === "bigint" && c.value >= 32n && c.value <= 255n ? Number(c.value) : MAX_ACCOUNTS;
}
/** Solana's limit on the seeds of one address, the bump included (MAX_SEEDS of solana-pubkey; each seed at most 32 bytes). */
export const MAX_SEEDS = 16;
/**
 * The runtime's derivation for a seed list the compiler proved within Solana's limits (`_fit`: no run-time check of
 * the seed lengths and count, which cannot fail), or the checked one.
 */
export const fitSuffix = (seeds: { fit: boolean }): string => (seeds.fit ? "_fit" : "");
/**
 * Written after a call of an account-creating runtime helper (ts_create_pda, ts_create_owned, …) given a seed list
 * the compiler could not prove within the limits: the program then keeps the run-time check in those helpers
 * (program.ts defines TS_PDA_SEEDS_FIT only when no body has this mark).
 */
export const SEEDS_CHECKED_MARK = "/* seed lengths checked at run time */";
export const seedsCheckedMark = (seeds: { fit: boolean }): string => (seeds.fit ? "" : ` ${SEEDS_CHECKED_MARK}`);
/** Max instruction data an invoke() may build, and max event payload. */
export const MAX_CPI_DATA = 1024;
export const MAX_EVENT = 1024;

/** The Associated Token Account program (ATokenGP…), for IDL PDA descriptions. */
export const ATA_PROGRAM_BYTES = [
  140, 151, 37, 143, 78, 36, 137, 241, 187, 61, 16, 41, 20, 142, 13, 131, 11, 90, 19, 153, 218, 255, 16, 132, 4, 142, 123, 216, 219, 233, 248, 89,
];

export const U64: ScalarType = { kind: "int", name: "u64" };
export const U32: ScalarType = { kind: "int", name: "u32" };
export const U8: ScalarType = { kind: "int", name: "u8" };
export const I64: ScalarType = { kind: "int", name: "i64" };
export const I32: ScalarType = { kind: "int", name: "i32" };
export const BOOL: ScalarType = { kind: "bool" };
export const PUBKEY: ScalarType = { kind: "pubkey" };
export const STRING: ValueType = { kind: "string" };
export const HASH: ScalarType = { kind: "pubkey", hash: true };

/**
 * A lowered expression: a side-effect-free C expression plus its type.
 * Pubkeys are `const SolPubkey *`, strings are `TS_Str` views.
 */
/**
 * An account a typed CPI names (`stakeProgram.split(stake, …)`): `c` is its `TsAccount *`. `param` is set for a
 * declared account parameter, whose kind and writability are checked at compile time; a remaining account (or a
 * local bound to one, a RemainingAccount helper parameter, a loaded struct) has none, and the called program and the
 * runtime check what it is, that it is writable and that it signed.
 */
export interface CpiAcct {
  c: string;
  param?: AccountParam;
  /**
   * `named(account, address)` (a Stake CPI's sysvar or config slot): the meta names `address` (a `const SolPubkey *`)
   * while `c`, the slot's account, is the account info handed to the runtime, whatever its key.
   */
  named?: string;
}

/** The program a typed CPI goes to: a declared program parameter, or what `programAt<P>(acct)` checked. */
export interface CpiProgram {
  c: string;
  kind: ParamKind;
}

export interface Value {
  c: string;
  type: ValueType;
  /** Set for bigint literals whose type was inferred, so they can adapt to the other operand. */
  literal?: bigint;
  /** Set for string literals, so seeds can stay compile-time constants. */
  stringLiteral?: string;
  /** The `null` literal; becomes an empty option once the expected Option type is known. */
  isNull?: boolean;
  /** A loadRaw view of a struct ending in a BigVec: the C local holding its capacity, computed once at the load. */
  bigCap?: string;
}

/** A storage location: account data, a nested field, an array element, or a local array. */
export interface Ref {
  lv: string;
  type: FieldType;
  writable: boolean;
  /** Owning account, for diagnostics and IDL seed paths. */
  account?: AccountParam;
  /** A loadRaw view of a struct ending in a BigVec, bound to a local: the C local holding its capacity. */
  bigCap?: string;
  /** Field path from the account root, when it is a plain chain of fields. */
  path?: string[];
  /** For a Vec: the u32 length lvalue, the fixed-part size expression, and whether it may be resized here. */
  /**
   * A Vec place: `len` the u32 length (an lvalue), `items` the element array. A trailing Vec grows the account
   * (`fixed` bytes before it); a FixedVec (`cap`) has room for `cap` elements and never resizes.
   */
  vec?: {
    len: string;
    items: string;
    /** The account's size without this Vec's elements (so with `n` of them: 8 + fixed + n × elemSize). */
    fixed: string;
    elemSize: number;
    resizable: boolean;
    cap?: number;
    /** A heap Vec (in a `@layout borsh` struct): `cap` is the C lvalue of its capacity, grown by ts_hvec_reserve. */
    heap?: boolean;
    /** A BigVec (its room set by the account's size, never resized): the C expression of its capacity. */
    big?: string;
    /** `bigVec.slice(start, end)`: a view of some of its elements (`len` is then a value, not the stored length). */
    slice?: boolean;
    /** A `rawArrayAt` view (with `big` and `slice`): `len` its run-time count, nothing stored. */
    raw?: boolean;
    /** Growable Vecs stored after this one move when it grows or shrinks: where its elements end, and their paths. */
    tail?: { end: string; dataEnd: string; paths: string[] };
  };
}

export interface FunctionChoice {
  sel: string;
  whenTrue: Closure | FunctionChoice;
  whenFalse: Closure | FunctionChoice;
}

export interface Local {
  c: string;
  /** A value, or a local FixedArray / FixedVec (`fixedArray<T, N>(…)`, `const ys = xs.map(…)`) held in place. */
  type: ValueType | (FieldType & { kind: "array" }) | (FieldType & { kind: "vec"; cap: number });
  mutable: boolean;
  /** Pubkey held as a `const SolPubkey *` (helper parameters) rather than a value. */
  ptr?: boolean;
  /** Arrays from instruction arguments: readable, not writable. */
  readonly?: boolean;
  /** For struct / data-enum references: the storage paths they alias (e.g. "book.asks[]"), and the declaration. */
  paths?: string[];
  decl?: ts.VariableDeclaration | ts.ParameterDeclaration;
  /** A struct reference into an element of a list whose elements can move (a growable Vec, a heap Vec, a BigVec). */
  movable?: boolean;
  /** A native view (`loadRaw`, `loadRawMutAt`, `rawArrayMutAt`, `rbTreeMutAt` …): under NATIVE_ACCOUNT_WRITES two views may share bytes. */
  view?: boolean;
  /** For a native view: the account it reads (see `viewAccountKey`), so closeRaw / resizeAccount can end it. */
  viewAcct?: string;
  /** A local closure (`const f = (…) => …` reading the enclosing function's variables), expanded where it is called. */
  closure?: Closure;
  /**
   * `const g = c ? f : h` between functions: the condition, evaluated once where g is declared (`sel`, a C bool), and
   * the two functions, each a closure or another choice. A call runs the chosen one's expansion only.
   */
  choice?: FunctionChoice;
  /** `const t = loadAccount<T>(acct)` / `loadAccountMut`: the account it views (a `TsAccount *`), to pass to helpers. */
  loaded?: { handle: string; struct: string; mut: boolean };
  /** A struct value this function holds itself (a literal, or what a helper returned): never account data. */
  owned?: boolean;
  /** A loadRaw view of a struct ending in a BigVec: the C local holding its capacity, computed at the load. */
  bigCap?: string;
}

/** A closure and the scopes it was declared in (its free names resolve there, wherever it is called). */
export interface Closure {
  /** The function expanded: a closure, or a helper expanded where it is called because it was given one. */
  node: ts.ArrowFunction | ts.FunctionExpression | ts.FunctionDeclaration;
  name: string;
  scopes: Map<string, Local>[];
  /**
   * The instruction arguments and accounts its body may name: those where it was written for a closure, none for a
   * helper or a function a helper made (they see only their parameters and the module).
   */
  env: { args: Map<string, Local>; accounts: Map<string, AccountParam> };
  /** The `typesol` imports of the file it is written in: its type names mean what they mean there. */
  imports: Map<string, string>;
}

export const cBytes = (bytes: number[]) => `{${bytes.join(", ")}}`;
/** C expressions that nothing in a TypeSOL expression can change: temporaries, locals, arguments, account keys, constants. */
export const isStable = (c: string) =>
  /^\w+$/.test(c) ||
  /^\(&\w+\)$/.test(c) ||
  /^&\w+->key$/.test(c) ||
  /^\(\(uint8_t\)\d+\)$/.test(c) ||
  /^\(?-?\d+U?LL\)?$/.test(c) ||
  // A helper's by-pointer parameter (see passedByPointer): nothing the helper does changes what it points at.
  /^\(&?\(\*p_\w+\)\)$/.test(c) ||
  /^\(\*p_\w+\)$/.test(c);

/** A C string literal of the UTF-8 bytes. Octal escapes (at most three digits) cannot swallow following characters. */
export const cString = (s: string) =>
  `"${[...Buffer.from(s, "utf8")].map((b) => (b >= 0x20 && b < 0x7f && b !== 0x22 && b !== 0x5c && b !== 0x3f ? String.fromCharCode(b) : `\\${b.toString(8).padStart(3, "0")}`)).join("")}"`;

export function intLiteral(value: bigint, name: IntName): string {
  if (name === "u256") {
    const w = [0n, 1n, 2n, 3n].map((i) => (value >> (64n * i)) & (2n ** 64n - 1n));
    return `ts_u256_lit(${w.map((x) => `${x}ULL`).join(", ")})`;
  }
  if (name === "i64") {
    if (value === INT_INFO.i64.min) return "(-9223372036854775807LL - 1)";
    return value < 0n ? `(${value}LL)` : `${value}LL`;
  }
  if (name === "u128" || name === "i128") {
    // C has no 128-bit literals: build the two's-complement bits from two 64-bit halves.
    const bits = BigInt.asUintN(128, value);
    const hi = bits >> 64n;
    const lo = bits & (2n ** 64n - 1n);
    const t = INT_INFO[name].c;
    return hi === 0n ? `((${t})${lo}ULL)` : `((${t})((((unsigned __int128)${hi}ULL) << 64) | ${lo}ULL))`;
  }
  if (INT_INFO[name].signed) return `((${INT_INFO[name].c})(${value}LL))`;
  return `${value}ULL`;
}

/** C type of a scalar held in a local or argument. */
export function scalarC(t: ScalarType): string {
  return t.kind === "int" ? INT_INFO[t.name].c : t.kind === "bool" ? "bool" : t.kind === "enum" ? "uint8_t" : "SolPubkey";
}

/** C type of a scalar as stored in account data (bool and enums are one byte). */
export function scalarStorageC(t: ScalarType): string {
  return t.kind === "int" ? INT_INFO[t.name].c : t.kind === "pubkey" ? "SolPubkey" : "uint8_t";
}

export const optC = (inner: OptionInner) => `TS_Opt_${optionKey(inner)}`;

/** C type of any value held in a local. */
export function valueC(t: ValueType): string {
  switch (t.kind) {
    case "string":
      return "TS_Str";
    case "option":
      return optC(t.inner);
    case "vecArg":
      return "TS_VecArg";
    case "account":
      return "TsAccount *";
    case "txIx":
      return "TsIx";
    case "epochRewards":
      return "TsEpochRewards";
    case "structRef":
      return `TSS_${t.struct} *`;
    case "rawArray":
      return `${fieldC(t.elem)} *`;
    case "rbTree":
      return "TsRbt";
    case "rbEntry":
      return "TsRbtEntry";
    case "enumRef":
    case "dataEnumArg":
      return `TSE_${t.name} *`;
    case "remaining":
    case "arrayArg":
    case "optionArg":
    case "signerSeeds":
      throw new Error(`unreachable: ${t.kind} is not held in a C value`);
    default:
      return scalarC(t);
  }
}

/** C type of one fixed-size element (struct, string, option, enum or scalar) as laid out in data. */
export function fieldC(t: FieldType): string {
  switch (t.kind) {
    case "struct":
      return `TSS_${t.name}`;
    case "fstring":
      return `TS_FStr${t.cap}`;
    case "option":
      return optC(t.inner);
    case "dataEnum":
      return `TSE_${t.name}`;
    case "int":
    case "bool":
    case "pubkey":
    case "enum":
      return scalarStorageC(t);
    case "vec":
      if (t.cap !== undefined) return fixedVecC(t);
      if (t.heap) return heapVecName(t);
      throw new Error("unreachable: a Vec is never an element");
    default:
      throw new Error(`unreachable: no element C type for ${t.kind}`);
  }
}

/** C declaration of a field stored in account data (packed, Borsh-identical). */
export function storageDecl(t: FieldType, name: string): string {
  switch (t.kind) {
    case "int":
      return `${INT_INFO[t.name].c} ${name}`;
    case "bool":
      return `uint8_t ${name}`;
    case "pubkey":
      return `SolPubkey ${name}`;
    case "enum":
      return `uint8_t ${name}`;
    case "option":
      return `${optC(t.inner)} ${name}`;
    case "dataEnum":
      return `TSE_${t.name} ${name}`;
    case "fstring":
      return `TS_FStr${t.cap} ${name}`;
    case "struct":
      return `TSS_${t.name} ${name}`;
    case "array":
      return storageDecl(t.elem, `${name}[${t.len}]`);
    case "vec":
      if (t.cap !== undefined) return `${fixedVecC(t)} ${name}`;
      if (t.heap) return `${heapVecName(t)} ${name}`;
      // Borsh Vec as a trailing flexible array: u32 length, then the elements.
      return `uint32_t ${name}__len;
  ${storageDecl(t.elem, `${name}[]`)}`;
    case "string":
      // Only in a variable data enum's payload (arguments, events, locals): a view of the text.
      return `TS_Str ${name}`;
  }
}

/** Why an account of kind `have` cannot be passed where a helper takes `want`, or undefined when it can. */
export function accountMismatch(have: ParamKind, want: ParamKind): string | undefined {
  const name = (k: ParamKind): string => {
    switch (k.kind) {
      case "info":
        return k.mut ? "Mut<AccountInfo>" : "AccountInfo";
      case "signer":
        return k.mut ? "Mut<Signer>" : "Signer";
      case "account":
        return k.mut ? `Mut<${k.struct.name}>` : `Account<${k.struct.name}>`;
      case "token":
        return k.mut ? "Mut<TokenAccount>" : "TokenAccount";
      case "mint":
        return k.mut ? "Mut<Mint>" : "Mint";
      case "program":
        return k.address ? `Program<"${k.address.base58}">` : "UncheckedProgram";
      default:
        return k.kind;
    }
  };
  const mutOk = !("mut" in want) || !want.mut || isWritable(have);
  let ok: boolean;
  switch (want.kind) {
    case "info":
      ok = true;
      break;
    case "signer":
      ok = have.kind === "signer";
      break;
    case "account":
      ok = (have.kind === "account" || have.kind === "init" || have.kind === "initIfNeeded" || have.kind === "zeroed") && have.struct.name === want.struct.name;
      break;
    case "program":
      ok = want.address
        ? have.kind === "program" && have.address?.base58 === want.address.base58
        : have.kind === "program" || have.kind === "system" || have.kind === "tokenProgram" || have.kind === "ataProgram" || have.kind === "metadataProgram";
      break;
    case "tokenProgram":
      ok = have.kind === "tokenProgram" && (want.flavor === "tokenInterface" || have.flavor === want.flavor);
      break;
    case "switchboard":
      ok = have.kind === "switchboard" && have.devnet === want.devnet;
      break;
    default:
      ok = have.kind === want.kind;
  }
  return ok && mutOk ? undefined : name(want);
}

/**
 * Helper parameters held in a C struct (a Pubkey, an Option, a string view, a u256) that are passed as a const pointer
 * instead of by value. The SBF target passes every C struct argument `byval`, as a pointer to the caller's object, and
 * its backend makes no copy: a helper that is not inlined then reads the caller's object itself, and sees its own writes
 * to it (`rotate(v, v.admin)` reading v.admin after `v.admin = …`). A copy written in C does not help either: clang
 * forwards it into the byval argument, as byval promises a copy. So these are pointers, and the call site copies what
 * the helper could write (see Calls.pointerArg); a pointer to a copy is kept, as the helper may write the original.
 */
export const passedByPointer = (t: ValueType): boolean =>
  t.kind === "pubkey" || t.kind === "option" || t.kind === "string" || (t.kind === "int" && t.name === "u256");

/**
 * Whether a C argument names memory that no helper can write: a named C object (a local, a temporary, an instruction
 * argument, a constant), a field of a struct instruction argument (decoded into memory of its own, read-only), an
 * account's key, the program's id, or a helper's own by-pointer parameter. `c` is the pointer for a Pubkey, the
 * value otherwise. A helper's by-pointer parameter points at a copy, or at an object the helper cannot reach: helpers
 * reach memory only through the accounts, remaining accounts and Inout places they are given, and pass on a subset.
 */
export const unreachableArg = (c: string, pubkey: boolean): boolean =>
  pubkey
    ? /^\(&\w+\)$/.test(c) ||
      /^\(?&\w+->key\)?$/.test(c) ||
      /^\(&\(\*p_\w+\)\)$/.test(c) ||
      c === "params->program_id" ||
      /^\(&\(\*arg_\w+\)(?:\.\w+)+\)$/.test(c)
    : /^\w+$/.test(c) || /^\(\*p_\w+\)$/.test(c) || /^\(\*arg_\w+\)(?:\.\w+)+$/.test(c);

/**
 * Helpers get the instruction's parameters (for CPIs and accounts), then their own, then the result slot. `noinline`:
 * the helpers (C names) the build keeps out of line to fit the stack, as if each were `@noinline`.
 */
export function helperSignature(h: Helper, noinline?: ReadonlySet<string>): string {
  const params = ["TsParams *params"];
  for (const p of h.params) {
    if (p.account) {
      params.push(`TsAccount *a_${p.name}`);
      if (p.account.kind === "account" && p.account.struct.layout === "borsh") params.push(`TSS_${p.account.struct.name} *d_${p.name}`);
      // A writable account with a growable Vec: its length at instruction entry, for push / pop / clear.
      if (p.account.kind === "account" && p.account.mut && p.account.struct.vec) params.push(`uint64_t entry_${p.name}`);
    } else if (p.inout?.kind === "vec")
      params.push(`${fixedVecC(p.inout)} *p_${p.name}`); // the caller's list itself (Inout<FixedVec<T, N>>)
    else if (p.type.kind === "signerSeeds") params.push(`const SolSignerSeed *p_${p.name}`, `int p_${p.name}__n`);
    // The remaining accounts: the index of the first one among the instruction's accounts.
    else if (p.type.kind === "remaining") params.push(`uint64_t p_${p.name}`);
    // Pubkeys, Options, strings and u256s by pointer (see passedByPointer), never as a C struct by value. `restrict`:
    // nothing changes what it points at while the helper runs (a copy taken for the call, or memory the helper cannot
    // write), so clang may keep what it read in registers across the helper's other writes, as it did for byval.
    else if (passedByPointer(p.type)) params.push(`const ${p.type.kind === "pubkey" ? "SolPubkey" : valueC(p.type)} *restrict p_${p.name}`);
    else if (p.type.kind === "arrayArg") params.push(storageDecl(p.type.array, `(*p_${p.name})`));
    else params.push(`${valueC(p.type)} p_${p.name}`);
  }
  if (h.returns)
    params.push(h.returns.kind === "struct" ? `TSS_${h.returns.name} *ret` : h.returns.kind === "string" ? `TS_Str *ret` : `${scalarC(h.returns)} *ret`);
  return `${h.noinline || noinline?.has(`fn_${h.name}`) ? "__attribute__((noinline)) " : ""}static uint64_t fn_${h.name}(${params.join(", ")})`;
}

/**
 * How a build that would not fit the stack lays the program out instead (src/compiler/stack.ts). Empty, it changes
 * nothing: the C is what the program builds to without it.
 */
export interface StackPlan {
  /** C functions (`ix_<name>`, `fn_<name>`) whose statements each get a C block of their own, so clang can share their temporaries' slots. */
  scope?: ReadonlySet<string>;
  /** Helpers (`fn_<name>`) kept out of line, as if each were `@noinline`. */
  noinline?: ReadonlySet<string>;
  /** Instruction locals (HeapCandidate.key) kept on the heap, as if each were `@heap`. */
  heap?: ReadonlySet<string>;
  /** When given, the emitter adds every instruction local that could be kept on the heap. */
  candidates?: HeapCandidate[];
}

/**
 * A list or struct an instruction holds itself (declared in its own body, not in a closure or a helper expanded into
 * it): a local declared with its type (`const q: Big = h.b`), or the result of a helper returning a struct.
 */
export interface HeapCandidate {
  /** The declaration (or the helper call) in its file: `<file path>:<offset>`. */
  key: string;
  /** The instruction's C function (`ix_<name>`). */
  fn: string;
  /** What it is, for notes: "`q`", "the result of combine()". */
  name: string;
  /** Its C name in the generated C (`l_q_3`, `t5`), to find which C function holds it. */
  c: string;
  /** `file.ts:line`. */
  at: string;
  bytes: number;
  /** `/** @stack *\/`: never moved. `/** @heap *\/`: on the heap already. */
  stack?: boolean;
  heap?: boolean;
}

export interface EmitOptions {
  /** Log a marker and the remaining compute units before every statement (`typesol build --profile`). */
  profile?: boolean;
  /** Source text by absolute path (an editor's unsaved buffers), read instead of the files on disk. */
  files?: ReadonlyMap<string, string>;
  /** The layout of a program that does not fit the stack otherwise (see StackPlan). */
  stack?: StackPlan;
}

/** C type of a growable Vec stored after the first one of struct `s`: `{ uint32_t len; T items[]; }`. */
export function laterVecC(s: string, field: string): string {
  return `TSW_${s}__${field}`;
}

/** The account size of struct `s` with every growable Vec empty, as C (8-byte discriminator not included). */
export function emptySizeC(s: StructDef): string {
  const n = s.vecs?.length ?? 0;
  return n > 1 ? `(sizeof(TSS_${s.name}) + ${4 * (n - 1)})` : `sizeof(TSS_${s.name})`;
}

/**
 * Where growable Vec `k` of a struct at `base` (a C lvalue of type TSS_<S>) starts, as C: its length and elements.
 * The first is a member of the struct; each further one starts right after the previous one's elements.
 */
export function vecPlace(s: StructDef, base: string, k: number): { len: string; items: string; end: string } {
  const vs = s.vecs!;
  const first = vs[0]!;
  let end = `((uint8_t *)${base}.${first.name} + (uint64_t)${base}.${first.name}__len * ${first.elemSize})`;
  let place = { len: `${base}.${first.name}__len`, items: `${base}.${first.name}`, end };
  for (let j = 1; j <= k; j++) {
    const v = vs[j]!;
    const h = `((${laterVecC(s.name, v.name)} *)${end})`;
    end = `((uint8_t *)${h}->items + (uint64_t)${h}->len * ${v.elemSize})`;
    place = { len: `${h}->len`, items: `${h}->items`, end };
  }
  return place;
}

/**
 * C lines checking that an account's size matches its growable Vecs' lengths (`d`: its TSS_<S> pointer, `a`: its
 * TsAccount, `disc`: its discriminator's length). One Vec after an 8-byte discriminator: ts_check_vec_len; otherwise
 * each length read only once the bytes before it are known to exist.
 */
export function vecLenCheck(s: StructDef, a: string, d: string, pad = "  ", disc = 8): string[] {
  const vs = s.vecs ?? [];
  if (vs.length === 1 && disc === 8) return [`${pad}TS_TRY(ts_check_vec_len(${a}, sizeof(TSS_${s.name}), ${d}->${vs[0]!.name}__len, TS_ELEM_${s.name}));`];
  const o = `${d.replace(/\W/g, "")}__vo`;
  const lines = [`${pad}{`, `${pad}  uint64_t ${o} = sizeof(TSS_${s.name}) + (uint64_t)${d}->${vs[0]!.name}__len * ${vs[0]!.elemSize};`];
  for (const v of vs.slice(1)) {
    lines.push(`${pad}  if (${a}->data_len < ${disc} + ${o} + 4) TS_FAIL(TS_ERR_ACCOUNT_TOO_SMALL, "TypeSOL: account size does not match its Vec lengths");`);
    lines.push(`${pad}  ${o} += 4 + (uint64_t)((${laterVecC(s.name, v.name)} *)(${a}->data + ${disc} + ${o}))->len * ${v.elemSize};`);
  }
  lines.push(
    `${pad}  if (${a}->data_len != ${disc} + ${o}) TS_FAIL(TS_ERR_ACCOUNT_TOO_SMALL, "TypeSOL: account size does not match its Vec lengths");`,
    `${pad}}`,
  );
  return lines;
}

/** C typedef name of a FixedVec<T, N>: `{ uint32_t len; T items[N]; }`. */
export function fixedVecC(t: FieldType & { kind: "vec" }): string {
  return `TSF_${fixedVecName(t)}`;
}

/**
 * The element count of a Vec place to read: a FixedVec's stored length is clamped to its capacity, and so is a
 * BigVec's, to the room its account holds (the length is checked at the load, but the account's bytes may be written
 * again after it: writeData, storeBorsh, another view). A BigVec slice's length is in range already.
 */
export function vecCount(v: NonNullable<Ref["vec"]>): string {
  if (v.big !== undefined && !v.slice) return `((uint64_t)${v.len} < ${v.big} ? (uint64_t)${v.len} : ${v.big})`;
  return v.cap === undefined || v.heap ? `((uint64_t)${v.len})` : `((uint64_t)(${v.len} < ${v.cap} ? ${v.len} : ${v.cap}))`;
}

/** An f64 used where an integer is expected (an assignment, an argument, a return, an index, a cast). */
export const F64_TO_INT = (to: string): string =>
  `an f64 is not an integer, so it is not converted to ${to}: it is held as its IEEE 754 bits, and the integer would be those bits; to use the bits, write f64Bits(x)`;
/** An f64 in a template string or log(). */
export const F64_TEXT =
  "an f64 cannot be written as text: there is no float formatting, and the digits would be its IEEE 754 bits read as an integer; to show the bits, write f64Bits(x)";
/** An integer used where an f64 is expected. */
export const INT_TO_F64 = (from: string): string =>
  `a ${from} is not an f64, so it is not converted: an f64 is made from its IEEE 754 bits with f64FromBits(bits)`;

/**
 * Whether a C lvalue is reached through a pointer the optimizer cannot see behind: account data (`d_acct->f`, a
 * Migrate's `(*df_a)`, a view made in place), a view or reference local, a helper's pointer parameter (`(*p_x).f`). Not a local of the
 * function (`st3.f`, `l_x___v`) nor a helper's result (`(*ret)`, `(*(&t4))`), whose copies clang may fold away when it
 * unrolls them: those take the memory syscalls only where it would emit a loop (runtime/typesol_rt.h).
 */
export function throughPointer(lv: string): boolean {
  const m = /^\(\*([A-Za-z_][A-Za-z0-9_]*)\)/.exec(lv);
  if (m) return m[1] !== "ret";
  // A view made where it is read (`(*((TSS_T *)(acct->data + off)))`, a tree node's value), not a local's address.
  if (lv.startsWith("(*(") && !lv.startsWith("(*(&")) return true;
  return /^d_[A-Za-z0-9_]+->/.test(lv);
}

/** A whole copy between two places of one type: TS_COPY when both are reached through pointers, else TS_COPY_LOCAL. */
export function copyMacro(dst: string, src: string): string {
  return throughPointer(dst) && throughPointer(src) ? "TS_COPY" : "TS_COPY_LOCAL";
}
