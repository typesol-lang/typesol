/**
 * Reading generated C, for moving a loop into a function of its own (StatementEmitter.outlinedLoop): which names a
 * piece of C uses, which it declares itself, and which are the runtime's, so that every other name it uses is one
 * of the caller's variables the new function has to be given.
 */

/** Identifiers, numbers and punctuation of `c`, without comments, string and character literals. */
export function cTokens(c: string): string[] {
  const bare = c.replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*|"(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'/g, " 0 ");
  return bare.match(/[A-Za-z_]\w*|\d\w*|->|\S/g) ?? [];
}

const isIdent = (t: string | undefined) => t !== undefined && /^[A-Za-z_]/.test(t);

/** C keywords (and the type words of declarations, which never name a variable). */
const KEYWORDS = new Set(
  (
    "auto break case char const continue default do double else enum extern float for goto if inline int long register restrict return short " +
    "signed sizeof static struct switch typedef union unsigned void volatile while _Bool _Static_assert __attribute__ __asm__ __typeof__"
  ).split(" "),
);

/** The names the C uses as variables or functions (not the fields after `.` or `->`). */
export function usedNames(toks: string[]): Set<string> {
  const out = new Set<string>();
  toks.forEach((t, i) => {
    if (isIdent(t) && !KEYWORDS.has(t) && toks[i - 1] !== "." && toks[i - 1] !== "->") out.add(t);
  });
  return out;
}

/**
 * The variables and labels the C declares: `T x = …;`, `T *x, *y = …;`, `T x[n];`, a `for (T i = …;` and `label:`.
 * A declaration starts a statement, so a name it misses is only taken for one of the caller's (and the loop then
 * stays where it is).
 */
export function declaredNames(toks: string[]): Set<string> {
  const out = new Set<string>();
  for (let i = 0; i < toks.length; i++) {
    const prev = toks[i - 1];
    const start = i === 0 || prev === ";" || prev === "{" || prev === "}" || (prev === "(" && toks[i - 2] === "for");
    if (!start || !isIdent(toks[i])) continue;
    if (toks[i + 1] === ":" && !KEYWORDS.has(toks[i]!)) {
      out.add(toks[i]!);
      continue;
    }
    let j = i;
    while (toks[j] === "const" || toks[j] === "static" || toks[j] === "struct" || toks[j] === "unsigned") j++;
    if (!isIdent(toks[j]) || KEYWORDS.has(toks[j]!)) continue;
    j++; // the type
    for (;;) {
      while (toks[j] === "*" || toks[j] === "const") j++;
      const name = toks[j];
      const after = toks[j + 1];
      if (!isIdent(name) || KEYWORDS.has(name!) || !["=", ";", "[", ",", ")"].includes(after!)) break;
      out.add(name!);
      // Past this declarator's initializer, to the next one (a comma at depth 0) or the statement's end.
      j++;
      let depth = 0;
      while (j < toks.length) {
        const t = toks[j]!;
        if (t === "(" || t === "[" || t === "{") depth++;
        else if (t === ")" || t === "]" || t === "}") {
          if (depth === 0) break;
          depth--;
        } else if (depth === 0 && (t === "," || t === ";")) break;
        j++;
      }
      if (toks[j] !== ",") break;
      j++;
    }
  }
  return out;
}

/**
 * Names that are the runtime's or the SDK's, never one of a function's variables: runtime functions and macros,
 * generated types and constants, helpers (`fn_…`), syscalls, other loops' functions. The emitter's own temporaries
 * with a `ts_` prefix are labels (`ts_continue_12`, `ts_next_3`, `ts_ret_7`), which a loop declares itself; runtime
 * functions whose names end in a number (`ts_base58_32`) are global.
 */
export function isGlobalName(n: string): boolean {
  return (
    /^(?:ts_(?!(?:continue|next|ret)_\d+$)|TS_|TSS_|TSE_|TSV_|TSK_|TSF_|TSW_|Ts[A-Z]|fn_|sol_|Sol[A-Z]|SOL_|__builtin_)/.test(n) ||
    /^(?:SUCCESS|NULL|true|false|abort|bool|u?int(?:8|16|32|64)_t|__u?int128_t|size_t)$/.test(n) ||
    /^(?:fn|ix)_\w+__loop\d+$/.test(n) // a loop inside the loop, moved out first
  );
}

/** A C parameter list (`TsParams *params, uint64_t p_rest`) as name → declaration. */
export function parameterDecls(signature: string): Map<string, string> {
  const inner = signature.slice(signature.indexOf("(") + 1, signature.lastIndexOf(")"));
  const out = new Map<string, string>();
  for (const p of inner.split(",")) {
    const decl = p.trim();
    const name = decl.match(/(\w+)\s*$/)?.[1];
    if (name) out.set(name, decl);
  }
  return out;
}

/** The comment that marks the C blocks StackPlan.scope opens around statements: `ts_scope_3{` before the `{`, `ts_scope_3}` before the `}`. */
export const SCOPE_MARK = "ts_scope_";

const SCALAR_C = /^(?:u?int(?:8|16|32|64)_t|bool|int|unsigned|__int128|__uint128_t|__int128_t)$/;
/** Runtime types with no pointer field. */
const POINTER_FREE_C = new Set(["SolPubkey", "TsU256", "ts_u32_unaligned", "ts_u64_unaligned"]);

/**
 * The C of a function (with the loops moved out of it) whose statements were put in blocks of their own: each block
 * stays, without its mark, unless taking its names out of scope could change the program, and then only its braces
 * go. A block keeps its braces only when all of these hold (`own`: the names it declares, C's own types and the
 * runtime's declaring macros included):
 *
 *   1. no name of `own` is used after it (a bump a later check reads, a seed list a later statement reuses);
 *   2. no assignment to a variable declared outside it stores `&x` or an array, pointer or aggregate it declares not
 *      read through a field or an index (storesAddress);
 *   3. no address of its storage can reach memory that outlives it (leaksAddress), with or without an `=`.
 *
 * Rule 3 follows, through every statement of the block until nothing changes, which expressions may hold an address
 * of the block's storage: `&x` of a local of `own` (`&p->f` through a pointer of `own` points where the pointer does),
 * an array of `own` not indexed, a local of `own` that was assigned such an expression (a *holder*, read whole or in
 * part), and what ts_str and ts_fstr_view build of one; a field or element of a local of `own` may be an array that
 * decays to such an address, which a number or a struct cannot take. The block loses its braces when such an
 * expression
 *
 *   - is assigned to anything but a local of `own`: a variable declared outside it, or a place reached through a
 *     pointer, a cast or a macro (`*p`, `p->f`, `p[i]`, `*(T *)…`, the meta list a TS_METAS macro declares, which may
 *     be heap scratch); a field or element only counts where a pointer may be, not in a number or in a struct of a
 *     type with no pointer field (`pointerFree`: the program's types, from the emitter) reached by fields, indexes and
 *     one dereference;
 *   - is returned;
 *   - is an argument of a call other than the runtime functions and macros that keep nothing of their arguments
 *     (KEEPS_NOTHING, the program's helpers and loops among them) and copies (COPIES), or of any call through a
 *     field or a local; a copy takes them away only when what it moves may itself hold such an address (a holder's
 *     own bytes, or what a holder pointing at a holder points to).
 *
 * Anything the analysis cannot follow (a function or macro not on the lists, an unknown declaration) is taken to keep
 * what it is given, so the braces stay only where no address of the block can be read after it.
 */
export function settleScopes(c: string, pointerFree: ReadonlySet<string> = new Set()): string {
  const lines = c.split("\n");
  const open = new Map<string, number>();
  const pairs: [number, number][] = [];
  const openRe = new RegExp(`^\\s*/\\*${SCOPE_MARK}(\\d+)\\{\\*/ \\{$`);
  const closeRe = new RegExp(`^\\s*/\\*${SCOPE_MARK}(\\d+)\\}\\*/ \\}$`);
  lines.forEach((l, i) => {
    const o = openRe.exec(l);
    if (o) open.set(o[1]!, i);
    const e = closeRe.exec(l);
    if (e && open.has(e[1]!)) pairs.push([open.get(e[1]!)!, i]);
  });
  if (!pairs.length) return c;
  // The last line each name is used on.
  const lastUse = new Map<string, number>();
  const toks = lines.map((l) => cTokens(l));
  toks.forEach((t, i) => {
    for (const n of usedNames(t)) lastUse.set(n, i);
  });
  // The names every declaration of which, anywhere in the text, is a number or a struct: not a pointer or an array.
  const kindsAll = declarationKinds(toks.flat());
  const values = new Set([...kindsAll.all].filter(([, ks]) => ks.every((k) => k === "scalar" || k === "aggregate")).map(([n]) => n));
  // The types of every declaration and parameter of the text.
  const types = new Map(kindsAll.types);
  for (const l of lines)
    if (/^\S.*\)\s*\{$/.test(l) && l.includes("("))
      for (const decl of parameterDecls(l.slice(0, l.lastIndexOf(")") + 1)).values()) {
        const m = /(\w+)([\s*]*)(?:restrict\s+)?(\w+)$/.exec(decl.replace(/\bconst\b/g, " ").trim());
        if (m) types.set(m[3]!, (types.get(m[3]!) ?? new Set()).add((SCALAR_C.test(m[1]!) ? "int" : m[1]!) + "*".repeat(m[2]!.split("*").length - 1)));
      }
  // 0: every declaration of `n` is a number or a struct with no pointer field; 1: a pointer to one; -1: anything else.
  const pointerDepth = (n: string): number => {
    const ts_ = types.get(n);
    if (!ts_) return -1;
    let depth = 0;
    for (const x of ts_) {
      const stars = x.length - x.replace(/\*+$/, "").length;
      const base = x.slice(0, x.length - stars);
      if (stars > 1 || !(base === "int" || POINTER_FREE_C.has(base) || pointerFree.has(base))) return -1;
      depth = Math.max(depth, stars);
    }
    return depth;
  };
  const remove = new Set<number>();
  const strip = new Set<number>();
  for (const [from, to] of pairs) {
    const inner = toks.slice(from + 1, to).flat();
    const declared = declaredNames(inner);
    const decls = declarationKinds(inner);
    const own = new Set([...declared, ...decls.kinds.keys()]);
    let keep = ![...own].some((n) => (lastUse.get(n) ?? -1) > to);
    if (keep) {
      // Names that hold or decay to an address: arrays, pointers and every aggregate it declares.
      const addressy = new Set<string>();
      for (let i = from + 1; i < to && keep; i++) {
        const m = /^\s*(?:static\s+)?(?:const\s+)?(?:struct\s+)?(\w+)\s*(\*?)\s*(?:const\s+)?\*?\s*(\w+)\s*(\[)?/.exec(lines[i]!);
        if (m && declared.has(m[3]!) && (m[2] || m[4] || !SCALAR_C.test(m[1]!))) addressy.add(m[3]!);
      }
      for (let i = from + 1; i < to && keep; i++) if (storesAddress(toks[i]!, declared, addressy)) keep = false;
    }
    if (keep && leaksAddress(inner, own, decls, values, pointerDepth)) keep = false;
    if (keep) strip.add(from).add(to);
    else remove.add(from).add(to);
  }
  const out: string[] = [];
  lines.forEach((l, i) => {
    if (remove.has(i)) return;
    out.push(strip.has(i) ? l.replace(/\/\*ts_scope_\d+[{}]\*\/ /, "") : l);
  });
  return out.join("\n");
}

/** `&` after a name, a number or an index is a bitwise and; after anything else (a cast's `)` included) an address. */
const operand = (x: string | undefined) => x !== undefined && (/^\w/.test(x) || x === "]");

/** The `=` at `eq` assigns (it is not `==`, `<=`, `>=` or `!=`; `+=` and the like are). */
const isAssignment = (t: string[], eq: number) => t[eq] === "=" && t[eq + 1] !== "=" && !["=", "!", "<", ">"].includes(t[eq - 1] ?? "");

/** The index of the variable the left side of the `=` at `eq` names: the first name, going left, not read as a field (`(*d_h).a.tag`, `st.xs[i]`). */
function assignmentRoot(t: string[], eq: number): number | undefined {
  for (let k = eq - 1; k >= 0; k--) {
    const x = t[k]!;
    if (x === ";" || x === "{" || x === "}") return undefined;
    if (x === "]") {
      let depth = 0;
      for (; k >= 0; k--) {
        if (t[k] === "]") depth++;
        else if (t[k] === "[" && --depth === 0) break;
      }
      continue;
    }
    if (/^[A-Za-z_]/.test(x) && t[k - 1] !== "." && t[k - 1] !== "->") return k;
  }
  return undefined;
}

/** The end (exclusive) of the right side of the `=` at `eq`: a `;` or `,` outside brackets, or the bracket it is in closing. */
function assignmentEnd(t: string[], eq: number): number {
  let end = eq + 1;
  for (let depth = 0; end < t.length; end++) {
    if (t[end] === "(" || t[end] === "[" || t[end] === "{") depth++;
    else if (t[end] === ")" || t[end] === "]" || t[end] === "}") depth--;
    if (depth < 0 || (depth === 0 && (t[end] === ";" || t[end] === ","))) break;
  }
  return end;
}

/** The index of the bracket opening the one that closes at `close`. */
function opening(t: string[], close: number): number {
  let depth = 0;
  for (let k = close; k >= 0; k--) {
    if (t[k] === ")" || t[k] === "]" || t[k] === "}") depth++;
    else if ((t[k] === "(" || t[k] === "[" || t[k] === "{") && --depth === 0) return k;
  }
  return -1;
}

/** The index of the bracket closing the one at `open`. */
function closing(t: string[], open: number): number {
  let depth = 0;
  for (let k = open; k < t.length; k++) {
    if (t[k] === "(" || t[k] === "[" || t[k] === "{") depth++;
    else if ((t[k] === ")" || t[k] === "]" || t[k] === "}") && --depth === 0) return k;
  }
  return t.length;
}

/**
 * Whether a line of C assigns, to a variable that is not one of `own`, an expression holding the address of one of
 * `own`: `&x`, or a name of `addressy` (an array, a pointer, an aggregate) not read through a field or an index.
 */
function storesAddress(t: string[], own: Set<string>, addressy: Set<string>): boolean {
  for (let eq = 0; eq < t.length; eq++) {
    if (!isAssignment(t, eq)) continue;
    const at = assignmentRoot(t, eq);
    if (at === undefined || own.has(t[at]!)) continue;
    const end = assignmentEnd(t, eq);
    for (let k = eq + 1; k < end; k++) {
      const x = t[k]!;
      if (!own.has(x) || t[k - 1] === "." || t[k - 1] === "->") continue;
      if (t[k - 1] === "&" && !operand(t[k - 2])) return true;
      if (addressy.has(x) && t[k + 1] !== "." && t[k + 1] !== "->" && t[k + 1] !== "[") return true;
    }
  }
  return false;
}

/** What a declared name is, for leaksAddress: its storage is the block's unless it is a pointer. */
type DeclKind = "scalar" | "aggregate" | "array" | "pointer";

/** C's own type words (KEYWORDS, which declaredNames does not take for a type). */
const C_TYPE_WORDS = new Set(["int", "char", "short", "long", "double", "float", "void", "_Bool"]);
const QUALIFIERS = new Set(["const", "static", "struct", "volatile", "register", "unsigned", "signed"]);
/** Runtime macros that declare their first argument: a CPI's meta list (an array, or a pointer to heap scratch). Its kind is an array's; writes into it count as writes through a pointer. */
const DECLARING_MACROS = new Set(["TS_METAS", "TS_METAS_ROOM"]);

/**
 * Every declaration of `toks` (as declaredNames finds them, and also those of C's own types, `int k`, `unsigned char
 * b[4]`, and the runtime's declaring macros): what each name is (`all`: every declaration of it; `kinds`: the most
 * cautious of them, an array when they differ) and where each declared name stands (a declarator, not an assignment).
 */
function declarationKinds(toks: string[]): Declarations {
  const all = new Map<string, DeclKind[]>();
  const types = new Map<string, Set<string>>();
  const at = new Set<number>();
  const add = (name: string, k: DeclKind, i: number, type = "") => {
    all.set(name, [...(all.get(name) ?? []), k]);
    types.set(name, (types.get(name) ?? new Set()).add(type));
    at.add(i);
  };
  for (let i = 0; i < toks.length; i++) {
    const prev = toks[i - 1];
    const start = i === 0 || prev === ";" || prev === "{" || prev === "}" || (prev === "(" && toks[i - 2] === "for");
    if (!start || !isIdent(toks[i])) continue;
    if (DECLARING_MACROS.has(toks[i]!) && toks[i + 1] === "(" && isIdent(toks[i + 2])) {
      add(toks[i + 2]!, "array", i + 2, "SolAccountMeta");
      continue;
    }
    let j = i;
    let words = 0;
    while (QUALIFIERS.has(toks[j]!) || C_TYPE_WORDS.has(toks[j]!)) {
      if (C_TYPE_WORDS.has(toks[j]!) || toks[j] === "unsigned" || toks[j] === "signed") words++;
      j++;
    }
    let scalar = words > 0;
    let type = "int";
    // A type name of its own (`uint64_t`, `TS_Str`), unless C's words were the type (`unsigned k = …`).
    if (isIdent(toks[j]) && !KEYWORDS.has(toks[j]!) && !(words > 0 && ["=", ";", "[", ","].includes(toks[j + 1]!))) {
      type = toks[j]!;
      scalar = SCALAR_C.test(type) || (words > 0 && /^__u?int128(?:_t)?$/.test(type));
      j++;
    } else if (words === 0) continue;
    for (;;) {
      let stars = 0;
      while (toks[j] === "*" || toks[j] === "const" || toks[j] === "restrict") stars += toks[j++] === "*" ? 1 : 0;
      const name = toks[j];
      const after = toks[j + 1];
      if (!isIdent(name) || KEYWORDS.has(name!) || !["=", ";", "[", ",", ")"].includes(after!)) break;
      // The type with its stars (an array of pointers counts as two: indexing it gives a pointer).
      const base = scalar ? "int" : type;
      add(name!, stars ? "pointer" : after === "[" ? "array" : scalar ? "scalar" : "aggregate", j, base + "*".repeat(stars && after === "[" ? 2 : stars));
      j++;
      let depth = 0;
      while (j < toks.length) {
        const t = toks[j]!;
        if (t === "(" || t === "[" || t === "{") depth++;
        else if (t === ")" || t === "]" || t === "}") {
          if (depth === 0) break;
          depth--;
        } else if (depth === 0 && (t === "," || t === ";")) break;
        j++;
      }
      if (toks[j] !== ",") break;
      j++;
    }
  }
  const kinds = new Map<string, DeclKind>();
  for (const [n, ks] of all) kinds.set(n, ks.every((k) => k === ks[0]) ? ks[0]! : "array");
  return { kinds, all, types, at };
}

interface Declarations {
  kinds: Map<string, DeclKind>;
  all: Map<string, DeclKind[]>;
  /** The type (its last word: `uint64_t`, `TSS_Pool`; `int` for every integer and bool) of each declaration. */
  types: Map<string, Set<string>>;
  at: Set<number>;
}

/**
 * Functions and macros that keep nothing of what they are given: they read through their pointer arguments and write
 * numbers, bytes, or pointers to new heap memory, constants or account data into the places those point to, and no
 * pointer they are given or read through one survives the call (ts_invoke's account infos are scratch that every CPI
 * writes again before the runtime reads it; ts_create_owned leaves a pointer to a local of its own in the seed list's
 * spare slot, which nothing reads). The program's helpers and the loops moved out of a function are among them
 * (KEEPS_NOTHING_NAMED): their source cannot keep a reference (a struct of the program has no pointer field, a string
 * result is copied to the heap, and Inout<string> is refused), and Borsh encoders only write bytes.
 */
const KEEPS_NOTHING = new Set(
  (
    "TS_TRY TS_FAIL ts_fail_code " +
    "ts_add_overflow_u64 ts_sub_overflow_u64 ts_mul_overflow_u64 ts_mul_overflow_u128 __builtin_add_overflow __builtin_sub_overflow " +
    "__builtin_mul_overflow ts_mul_div ts_mul_div_u128 ts_u256_add ts_u256_sub ts_u256_mul ts_u256_muldiv ts_isqrt_u256 " +
    "ts_check_writable ts_check_executable ts_check_signer ts_check_unaliased ts_check_program_account ts_key_eq ts_mem_eq " +
    "ts_is_token_program ts_str_eq ts_claim_mut ts_claim_mut_rec ts_claim_mut_at ts_claim_mut_at_rec ts_release_mut " +
    "TS_ZERO TS_ZERO_LOCAL ts_memzero ts_memzero_bulk ts_memzero_run sol_memset_ " +
    "sol_log_ sol_log_64_ sol_log_data sol_log_pubkey sol_log_compute_units sol_set_return_data sol_get_return_data " +
    "ts_return_data ts_return_data_exact sol_sha256 sol_keccak256 ts_log_base64 ts_secp256k1_verify ts_epoch_rewards " +
    "ts_str_u64 ts_str_i64 ts_str_u128 ts_str_join ts_str_concat ts_str_copy ts_str_append ts_str_append_n ts_str_append_parts " +
    "ts_base58_32 ts_fstr_set ts_alloc " +
    "ts_invoke ts_cpi ts_cpi_named sol_invoke_signed ts_token_transfer ts_token_transfer_checked ts_token_mint_to ts_token_burn " +
    "ts_token_close ts_system_transfer ts_system_transfer_signed ts_create_pda ts_create_pda_owned ts_create_pda_if_needed " +
    "ts_create_owned ts_find_pda ts_find_pda_fit ts_create_pda_address ts_create_pda_address_fit ts_require_pda_fit ts_ata_address " +
    "ts_now ts_clock_u64 ts_minimum_balance ts_epoch_schedule ts_stake_history ts_last_restart_slot ts_require_pda ts_metadata_address " +
    "ts_master_edition_address ts_pyth_price ts_switchboard_value ts_token_cpi ts_token_account_space ts_t22_init_metadata " +
    "ts_mpl_create_v3 ts_mpl_update_v2 ts_t22_layout ts_t22_key ts_t22_ext ts_t22_extensions_within ts_t22_transfer_fee " +
    "ts_t22_transfer_fee_inverse ts_t22_epoch_fee ts_read_le ts_write_le ts_key_cmp ts_sibling_load ts_token_transfer_checked_hook"
  ).split(" "),
);
const KEEPS_NOTHING_NAMED = /^(?:fn_\w+|\w+__loop\d+|ts_pack_\w+|ts_benc_\w+)$/;
/**
 * Functions that keep nothing either, but copy bytes from where one argument points to where another does, or hand
 * back a pointer that the memory an argument points to holds (or one past it: a red-black tree's node in its buffer,
 * an account's data, an instruction of the instructions sysvar), never one into that memory itself: what they move
 * is an address of the block's storage only when that memory holds one.
 */
const COPIES = new Set(
  "TS_MEMCPY TS_COPY TS_COPY_LOCAL ts_memcpy ts_copy ts_copy_value ts_memmove sol_memmove_ sol_memcpy_ ts_memcpy_const ts_memcpy_bulk".split(" "),
);
const COPIES_NAMED = /^(?:ts_rbt\w*|TS_RBT_\w+|ts_ix_\w+|ts_sb_randomness_value)$/;
/** Functions whose result is made of their arguments (a string view of a pointer and a length, the bytes after a FixedString's length). */
const PASSES = new Set(["ts_str", "ts_fstr_view"]);
/** Built-in operators written as calls, which only look at their operand's type. */
const TYPE_ONLY = new Set(["sizeof", "_Alignof", "__builtin_offsetof", "__typeof__"]);

/**
 * How much an expression may hold an address of the block's storage: not at all; only as an array that decays to
 * one (a field or element of a local of the block that holds no address: a number or a struct cannot take it, only a
 * pointer can); or as an address.
 */
const Carry = { None: 0, Decay: 1, Address: 2 } as const;
type Carry = (typeof Carry)[keyof typeof Carry];

/**
 * Whether the tokens `t` of a block (whose declarations are `decls`, all of them in `own`) may leave an address of
 * the block's storage where the program reads it after the block (settleScopes, rule 3). `values`: the names declared
 * only as numbers or structs (never a pointer or an array) anywhere in the function; `pointerDepth`: 0 when every
 * declaration of a name (a parameter's included) is a number or a struct of a type with no pointer field, 1 when it
 * may be a pointer to one, -1 otherwise.
 */
function leaksAddress(t: string[], own: Set<string>, decls: Declarations, values: Set<string>, pointerDepth: (n: string) => number): boolean {
  const kind = (n: string): DeclKind => decls.kinds.get(n) ?? "array";
  // The lists the runtime's macros declare: an array of the block, or a pointer to heap scratch (TS_SCRATCH_ON_HEAP).
  const scratch = new Set<string>();
  for (let k = 0; k + 2 < t.length; k++)
    if (DECLARING_MACROS.has(t[k]!) && t[k + 1] === "(" && (k === 0 || [";", "{", "}"].includes(t[k - 1]!))) scratch.add(t[k + 2]!);
  // Locals of the block that may hold an address of its storage; `deep`: that may point to such a local.
  const holders = new Set<string>();
  const deep = new Set<string>();
  let changed = true;
  const hold = (n: string, isDeep: boolean) => {
    if (!holders.has(n)) (holders.add(n), (changed = true));
    if (isDeep && !deep.has(n)) (deep.add(n), (changed = true));
  };
  let leak = false;

  /** Unary `*` or `&` at `k` (not multiplication or a bitwise and). */
  const unary = (k: number, op: string) => t[k] === op && !operand(t[k - 1]);
  /** Past parentheses and `++` / `--` going left from `k`. */
  const skipLeft = (k: number) => {
    for (;;) {
      if (t[k] === "(") k--;
      else if ((t[k] === "-" || t[k] === "+") && t[k - 1] === t[k]) k -= 2;
      else return k;
    }
  };
  /** The operator applied to the name at `k`: `&x`, `&(x)`, `*p`, `*--p`; `*(&x)` is `x`. */
  const prefix = (k: number): { addr: boolean; deref: boolean } => {
    const b = skipLeft(k - 1);
    if (!unary(b, "&")) return { addr: false, deref: unary(b, "*") };
    return unary(skipLeft(b - 1), "*") ? { addr: false, deref: false } : { addr: true, deref: false };
  };
  const isHolder = (k: number) => holders.has(t[k]!) && t[k - 1] !== "." && t[k - 1] !== "->";
  /** What the name of `own` at `k` (not a field name) carries. */
  const occurrence = (k: number): Carry => {
    const n = t[k]!;
    const next = t[k + 1];
    const { addr, deref } = prefix(k);
    const part = next === "." || next === "->" || next === "[";
    const k_ = kind(n);
    if (k_ === "pointer") {
      // The pointer, or (through it) what it points to: the block's only when the block gave it an address.
      if (addr) return !part || holders.has(n) ? Carry.Address : Carry.None;
      if (!holders.has(n)) return Carry.None;
      return !part && !deref ? Carry.Address : deep.has(n) ? Carry.Address : Carry.Decay;
    }
    if (addr || holders.has(n)) return Carry.Address;
    if (k_ === "array") return part ? Carry.Decay : Carry.Address;
    if (k_ === "aggregate") return part ? Carry.Decay : Carry.None;
    return Carry.None;
  };
  /** Whether bytes that a copy (COPIES) of the arguments `t[lo, hi)` moves may be an address of the block's storage. */
  const reachesAddress = (lo: number, hi: number) => {
    for (let k = lo; k < hi; k++) {
      if (!isHolder(k)) continue;
      const n = t[k]!;
      const next = t[k + 1];
      // The holder's own bytes (its address, an array decaying), or what it points to when that holds an address.
      const own_ = (prefix(k).addr && (kind(n) !== "pointer" || (next !== "->" && next !== "["))) || (kind(n) === "array" && next !== "[");
      if (own_ || deep.has(n) || kind(n) === "aggregate" || kind(n) === "scalar") return true;
    }
    return false;
  };
  const mentionsHolder = (lo: number, hi: number) => {
    for (let k = lo; k < hi; k++) if (isHolder(k)) return true;
    return false;
  };
  /** What the expression `t[lo, hi)` carries; a call that may keep what it is given sets `leak`. */
  const carried = (lo: number, hi: number): Carry => {
    let c: Carry = Carry.None;
    for (let k = lo; k < hi; k++) {
      const x = t[k]!;
      if (!isIdent(x)) continue;
      const field = t[k - 1] === "." || t[k - 1] === "->";
      if (t[k + 1] === "(" && (!KEYWORDS.has(x) || TYPE_ONLY.has(x))) {
        const end = closing(t, k + 1);
        // A runtime function by its name; a call through a field or a local (a function pointer) may keep anything.
        const named = !field && !own.has(x);
        if (named && DECLARING_MACROS.has(x)) {
          // TS_METAS(m, {…}, …): the list it declares may be heap scratch, which outlives the block.
          if (carried(assignmentEnd(t, k + 1) + 1, end) !== Carry.None) leak = true;
        } else if (!TYPE_ONLY.has(x)) {
          const args = carried(k + 2, end);
          if (named && PASSES.has(x)) c = Math.max(c, args) as Carry;
          else if (named && (COPIES.has(x) || COPIES_NAMED.test(x))) leak ||= reachesAddress(k + 2, end);
          else if (!named || !(KEEPS_NOTHING.has(x) || KEEPS_NOTHING_NAMED.test(x))) leak ||= args !== Carry.None;
        }
        k = end;
        continue;
      }
      if (!field && own.has(x)) c = Math.max(c, occurrence(k)) as Carry;
    }
    return c;
  };

  /**
   * Whether the left side of the `=` at `eq`, rooted at `at`, is a number or a part of a struct with no pointer field:
   * the root, then fields, indexes and `(*root)` only (no cast, no call), a pointer root dereferenced once.
   */
  const noPointerPlace = (at: number, eq: number) => {
    const depth = pointerDepth(t[at]!);
    if (depth < 0) return false;
    let b = skipLeft(at - 1);
    let derefs = 0;
    if (unary(b, "*")) ((b = skipLeft(b - 1)), derefs++);
    const boundary =
      b < 0 || [";", "{", "}", "else", ":"].includes(t[b]!) || (t[b] === ")" && ["if", "while", "for", "switch"].includes(t[opening(t, b) - 1]!));
    if (!boundary) return false;
    let end = eq;
    while (end - 1 > at && /^[-+*/%&|^<>]$/.test(t[end - 1]!)) end--;
    for (let i = at + 1; i < end; i++) {
      if (t[i] === "[") {
        if (i === at + 1 && depth === 1) derefs++;
        i = closing(t, i);
      } else if ((t[i] === "." || t[i] === "->") && isIdent(t[i + 1])) {
        if (t[i] === "->" && i === at + 1) derefs++;
        i++;
      } else if (t[i] !== ")") return false;
    }
    return derefs === depth;
  };

  while (changed) {
    changed = false;
    leak = false;
    carried(0, t.length);
    for (let eq = 0; eq < t.length; eq++) {
      if (t[eq] === "return" && t[eq - 1] !== "." && t[eq - 1] !== "->") {
        if (carried(eq + 1, assignmentEnd(t, eq)) !== Carry.None) leak = true;
        continue;
      }
      if (!isAssignment(t, eq)) continue;
      const end = assignmentEnd(t, eq);
      const rhs = carried(eq + 1, end);
      if (rhs === Carry.None) continue;
      const at = assignmentRoot(t, eq);
      if (at === undefined) {
        // A designated initializer's `.f = …` inside braces: the `=` of the declaration or assignment takes it whole.
        if (t[eq - 2] === "." && (t[eq - 3] === "{" || t[eq - 3] === ",")) continue;
        leak = true;
        continue;
      }
      const root = t[at]!;
      const declared = decls.at.has(at);
      // Through a pointer, a cast or a macro: `*p = …`, `(*p).f = …`, `p->f = …`, `p[i] = …`, `*(T *)(b + 8) = …`.
      // A `)` before it closes a cast, unless it closes the condition of an `if`, `while` or `for` before the statement.
      const b = skipLeft(at - 1);
      const control = t[b] === ")" && ["if", "while", "for", "switch"].includes(t[opening(t, b) - 1]!);
      const between = t.slice(at + 1, eq);
      const through =
        !declared &&
        (scratch.has(root) ||
          unary(b, "*") ||
          (t[b] === ")" && !control) ||
          between.some((x) => x === "->" || x === "(" || x === ")" || (x === "[" && kind(root) === "pointer")));
      // The variable itself, with `=` or a compound assignment (`+=`, `<<=`), not a part of it.
      const whole = !through && between.every((x) => /^[-+*/%&|^<>]$/.test(x)) && between.length <= 2;
      if (own.has(root) && !through) {
        // A decaying array stored whole in a number or a struct does not compile: it is no address there.
        if (rhs === Carry.Decay && whole && kind(root) !== "pointer") continue;
        if (rhs === Carry.Decay && noPointerPlace(at, eq)) continue;
        hold(root, mentionsHolder(eq + 1, end));
        continue;
      }
      if (rhs === Carry.Decay && whole && !own.has(root) && values.has(root)) continue;
      // A part of a struct with no pointer field (account data, a struct of the program), reached by fields, indexes
      // and dereferences only: a number or a struct, which a decaying array is not.
      if (rhs === Carry.Decay && noPointerPlace(at, eq)) continue;
      leak = true;
    }
  }
  return leak;
}
