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

/**
 * The C of a function (with the loops moved out of it) whose statements were put in blocks of their own: each block
 * stays, without its mark, unless taking its names out of scope could change the program, and then only its braces
 * go: a name it declares is used after it (a bump a later check reads, a seed list a later statement reuses), or it
 * stores the address of something it declares (or an array or pointer it declares) in a variable declared outside it.
 */
export function settleScopes(c: string): string {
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
  const remove = new Set<number>();
  const strip = new Set<number>();
  for (const [from, to] of pairs) {
    const inner = toks.slice(from + 1, to).flat();
    const own = declaredNames(inner);
    let keep = ![...own].some((n) => (lastUse.get(n) ?? -1) > to);
    if (keep) {
      // Names that hold or decay to an address: arrays, pointers and every aggregate it declares.
      const addressy = new Set<string>();
      for (let i = from + 1; i < to && keep; i++) {
        const m = /^\s*(?:static\s+)?(?:const\s+)?(?:struct\s+)?(\w+)\s*(\*?)\s*(?:const\s+)?\*?\s*(\w+)\s*(\[)?/.exec(lines[i]!);
        if (m && own.has(m[3]!) && (m[2] || m[4] || !SCALAR_C.test(m[1]!))) addressy.add(m[3]!);
      }
      for (let i = from + 1; i < to && keep; i++) if (storesAddress(toks[i]!, own, addressy)) keep = false;
    }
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

/**
 * Whether a line of C assigns, to a variable that is not one of `own`, an expression holding the address of one of
 * `own`: `&x`, or a name of `addressy` (an array, a pointer, an aggregate) not read through a field or an index.
 */
function storesAddress(t: string[], own: Set<string>, addressy: Set<string>): boolean {
  // `&` after a name, a number or an index is a bitwise and; after anything else (a cast's `)` included) an address.
  const operand = (x: string | undefined) => x !== undefined && (/^\w/.test(x) || x === "]");
  for (let eq = 0; eq < t.length; eq++) {
    if (t[eq] !== "=" || t[eq + 1] === "=" || ["=", "!", "<", ">"].includes(t[eq - 1] ?? "")) continue;
    // The variable the left side names: the first name, going left, not read as a field (`(*d_h).a.tag`, `st.xs[i]`).
    let root: string | undefined;
    for (let k = eq - 1; k >= 0; k--) {
      const x = t[k]!;
      if (x === ";" || x === "{" || x === "}") break;
      if (x === "]") {
        let depth = 0;
        for (; k >= 0; k--) {
          if (t[k] === "]") depth++;
          else if (t[k] === "[" && --depth === 0) break;
        }
        continue;
      }
      if (/^[A-Za-z_]/.test(x) && t[k - 1] !== "." && t[k - 1] !== "->") {
        root = x;
        break;
      }
    }
    if (root === undefined || own.has(root)) continue;
    let end = eq + 1;
    for (let depth = 0; end < t.length; end++) {
      if (t[end] === "(" || t[end] === "[" || t[end] === "{") depth++;
      else if (t[end] === ")" || t[end] === "]" || t[end] === "}") depth--;
      if (depth < 0 || (depth === 0 && (t[end] === ";" || t[end] === ","))) break;
    }
    for (let k = eq + 1; k < end; k++) {
      const x = t[k]!;
      if (!own.has(x) || t[k - 1] === "." || t[k - 1] === "->") continue;
      if (t[k - 1] === "&" && !operand(t[k - 2])) return true;
      if (addressy.has(x) && t[k + 1] !== "." && t[k + 1] !== "->" && t[k + 1] !== "[") return true;
    }
  }
  return false;
}
