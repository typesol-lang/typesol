import ts from "typescript";
import { type Analysis, type TypeArg, type TypeScope, calleeName, resolveScalarType, structNameOf } from "../analyze.js";
import type { Reporter } from "../diagnostics.js";
import {
  type AccountParam,
  type GenericHelper,
  type Helper,
  type IdlSeed,
  type Instruction,
  type ProgramModel,
  type ScalarType,
  type ValueType,
  isScalar,
} from "../model.js";
import {
  type Value,
  type Ref,
  type Local,
  type Closure,
  type FunctionChoice,
  isStable,
  cString,
  valueC,
  fixedVecC,
  passedByPointer,
  type EmitOptions,
  type CpiProgram,
  type HeapCandidate,
  type StackPlan,
} from "./shared.js";

/**
 * State of one function being lowered, and the primitives every layer uses: emitting lines, temporaries,
 * scopes, evaluation-order snapshots and account lookups.
 */
export abstract class EmitterBase {
  protected readonly reporter: Reporter;
  protected readonly model: ProgramModel;
  /**
   * `const EVENT_AUTHORITY_CHECK = "address"`: Anchor 1.x's #[event_cpi] accounts. The event authority is checked by
   * address among the constraints (ConstraintAddress, 2012) instead of by seeds when the accounts load (2006), and the
   * program account is not checked: the event's self-CPI names this program's id, as Anchor's emit_cpi! does.
   */
  protected get eventAuthorityByAddress(): boolean {
    return this.model.constants.get("EVENT_AUTHORITY_CHECK")?.value === "address";
  }
  protected readonly imports: Map<string, string>;
  protected readonly accounts = new Map<string, AccountParam>();
  protected readonly args = new Map<string, Local>();
  protected scopes: Map<string, Local>[] = [];
  protected lines: string[] = [];
  /** Declarations placed at the top of the function (buffers reused by every pass through a loop). */
  protected hoisted: string[] = [];
  /**
   * The hoisted declarations of heap buffers taken on first use (`T *name = NULL;`), by line: a loop moved into a
   * function of its own leaves them in its caller and is given a pointer to each (see outlinedLoop), so the buffer is
   * still taken once per function, not once per call of the loop's.
   */
  protected readonly lazyHoists = new Map<string, { name: string; decl: (name: string) => string }>();
  /** Loops moved into C functions of their own (see outlinedLoop), placed before this function. */
  protected outlinedLoops: string[] = [];
  protected indent = 1;
  protected temp = 0;
  /** Init accounts whose create() has run (top-level, in order). */
  protected readonly created = new Set<string>();
  protected readonly pendingInit = new Set<string>();
  /** Bump temporaries from create()/createIfNeeded(), for `acct.pdaBump`. */
  protected readonly bumps = new Map<string, string>();
  /**
   * Seed arrays already declared (no spare slot, every seed read in place): the C entries, and where the array is.
   * An identical list in the same or an inner block reuses it (see seeds()).
   */
  protected readonly seedArrays = new Map<string, { name: string; scope: Map<string, Local>; at: number; text: string }>();
  /** Closures being expanded, innermost last: a `return` inside one assigns `result` and jumps to `label`. */
  protected inlineFrames: {
    label: string;
    result: string;
    type?: ValueType;
    declAt: number;
    pad: string;
    node: ts.Node;
    /** A place the result is written to (a stored `map` element), instead of a value. */
    into?: Ref;
  }[] = [];
  /** Closures being expanded (a closure calling itself cannot be expanded). */
  protected readonly inlining = new Set<ts.Node>();
  /** Enclosing loops, innermost last; each has a `continue` label. */
  protected readonly loops: string[] = [];
  /**
   * Enclosing labeled statements (`outer: for …`, `done: { … }`), innermost last: the name, the `loops` depth its loop
   * has (its `continue` label is `loops[depth]` while its body is emitted), the C label after it that `break name`
   * jumps to, and whether a jump used that label.
   */
  protected readonly labels: { name: string; node: ts.LabeledStatement; depth: number; brk: string; loop: ts.IterationStatement | undefined; used: boolean }[] =
    [];
  /** The claim slots each loop body drops at its iteration's end (see iterationClaims), for a labeled jump out of it. */
  protected readonly loopClaims = new Map<ts.Node, string[]>();
  /** loadAccountMut calls whose claim a loop drops at each iteration's end: the C variable that records it. */
  protected readonly claimSlots = new Map<ts.Node, string>();
  protected readonly ix: Instruction | undefined;
  protected readonly helper: Helper | undefined;
  /** Type names in effect (a generic helper expanded where it is called binds its type parameters here). */
  protected scope: TypeScope;
  protected readonly checker: ts.TypeChecker;
  protected readonly analysis: Analysis;
  /** Calls already resolved to a helper (a generic one's instance is found by probing its arguments). */
  private readonly calleeCache = new Map<ts.CallExpression, Helper | null>();

  /** `file.ts:line` of the statement being lowered. */
  protected where: string | undefined;
  /**
   * Inside `panicsAt(location, expression)`: the Rust location ("file:line:col") its checked arithmetic panics at,
   * with Rust's messages ("attempt to add with overflow"), instead of failing with 5100 / 5101.
   */
  protected panicAt: string | undefined;
  protected readonly profile: boolean;
  /** The layout chosen for a program that does not fit the stack otherwise (empty: none). */
  protected readonly stack: StackPlan;
  /** This function's statements each get a C block of their own (StackPlan.scope; see statement()). */
  protected readonly scopeTemps: boolean;
  /** The blocks opened for scopeTemps, numbered within the function. */
  protected scopeBlocks = 0;

  constructor(analysis: Analysis, target: Instruction | Helper, opts: EmitOptions = {}) {
    this.profile = !!opts.profile;
    this.stack = opts.stack ?? {};
    this.scopeTemps = !!this.stack.scope?.has("accounts" in target ? `ix_${target.name}` : `fn_${target.name}`);
    this.reporter = analysis.reporter;
    this.model = analysis.model;
    // Each function resolves `typesol` names through its own file's imports.
    this.imports = target.imports;
    this.scope = {
      imports: target.imports,
      enums: analysis.model.enums,
      options: analysis.model.options,
      dataEnums: analysis.model.dataEnums,
      typeArgs: "accounts" in target ? undefined : target.typeArgs,
      structArgs: "accounts" in target ? undefined : target.structArgs,
    };
    this.checker = analysis.checker;
    this.analysis = analysis;
    if ("accounts" in target) {
      this.ix = target;
      for (const a of target.accounts) {
        this.accounts.set(a.name, a);
        if (
          a.kind.kind === "init" ||
          a.kind.kind === "initIfNeeded" ||
          a.kind.kind === "migrate" ||
          ((a.kind.kind === "token" || a.kind.kind === "mint") && a.kind.init)
        )
          this.pendingInit.add(a.name);
      }
      // A struct, FixedArray or data enum argument is decoded into memory of its own (`owned`: never account data, so a
      // helper taking accounts reads it in place instead of a copy).
      for (const a of target.args)
        this.args.set(
          a.name,
          a.type.kind === "dataEnumArg"
            ? { c: `arg_${a.name}`, type: { kind: "enumRef", name: a.type.name, writable: false }, mutable: false, owned: true }
            : a.type.kind === "arrayArg"
              ? { c: `(*arg_${a.name})`, type: a.type.array, mutable: false, readonly: true, owned: true }
              : { c: `arg_${a.name}`, type: a.type, mutable: false, ...(a.type.kind === "structRef" ? { owned: true } : {}) },
        );
    } else {
      this.helper = target;
      // A helper that takes accounts gets its struct, FixedArray and data enum arguments as a copy or as a pointer to
      // memory its caller owns, never account data (see snapshotPlace): `owned`, so it passes them on in place.
      const owned = target.params.some((p) => p.account || p.type.kind === "account" || p.type.kind === "remaining") ? { owned: true } : {};
      for (const p of target.params) {
        if (p.account) this.accounts.set(p.name, { name: p.name, index: -1, kind: p.account, node: p.node, constraints: { hasOne: [] } });
        else if (p.inout) {
          // Inout<T>: the caller's place, read and written through its pointer. Its paths let the aliasing rules see
          // references into it (`const e = rec.items.get(i)` before `rec.items.pop()`).
          const paths = [`@p_${p.name}`];
          if (p.inout.kind === "struct")
            this.args.set(p.name, { c: `p_${p.name}`, type: { kind: "structRef", struct: p.inout.name, writable: true }, mutable: false, paths, decl: p.node });
          else {
            if (p.inout.kind === "vec") this.model.localVecs.set(fixedVecC(p.inout), p.inout);
            const elem = p.inout.elem;
            if (elem.kind === "fstring") this.model.fstrings.add(elem.cap);
            this.args.set(p.name, { c: `(*p_${p.name})`, type: p.inout as Local["type"], mutable: false, paths, decl: p.node });
          }
        } else if (p.type.kind === "arrayArg") this.args.set(p.name, { c: `(*p_${p.name})`, type: p.type.array, mutable: false, readonly: true, ...owned });
        else if (p.type.kind === "dataEnumArg")
          this.args.set(p.name, { c: `p_${p.name}`, type: { kind: "enumRef", name: p.type.name, writable: false }, mutable: false, ...owned });
        // A Pubkey, Option, string or u256 comes as a const pointer (see passedByPointer): read through it.
        else if (passedByPointer(p.type)) this.args.set(p.name, { c: `(*p_${p.name})`, type: p.type, mutable: false });
        else this.args.set(p.name, { c: `p_${p.name}`, type: p.type, mutable: false, ...(p.type.kind === "structRef" ? owned : {}) });
      }
    }
  }

  /** The helper a call runs: a function, a const arrow function (top-level or local), or a generic one's instance. */
  protected helperOf(node: ts.CallExpression): Helper | undefined {
    if (!ts.isIdentifier(node.expression)) return undefined;
    // Given a closure, the helper is expanded where it is called (helperWithClosure), not called.
    if (this.givenClosure(node)) return undefined;
    const cached = this.calleeCache.get(node);
    if (cached !== undefined) return cached ?? undefined;
    const callee = node.expression;
    // A function parameter of this helper instance: the function it was given.
    const passed = this.helper?.fnArgs?.get(callee.text);
    const name = passed ?? calleeName(callee, this.model.helperDecls, this.checker) ?? (this.lookup(callee.text) ? undefined : callee.text);
    const g = name ? this.model.generics.get(name) : undefined;
    let h = name ? this.model.helpers.get(name) : undefined;
    if (g) h = this.analysis.instantiate(g, g.typeParams.length ? this.typeArgsOf(node, g) : [], this.fnArgsOf(node, g));
    else if (h && node.typeArguments) this.fail(node, `${h.display} takes no type arguments`);
    this.calleeCache.set(node, h ?? null);
    return h;
  }

  /** The helper a call runs, when it is given a closure for a function parameter (so it is expanded there). */
  protected givenClosure(node: ts.CallExpression): GenericHelper | undefined {
    if (!ts.isIdentifier(node.expression)) return undefined;
    const name = calleeName(node.expression, this.model.helperDecls, this.checker) ?? (this.lookup(node.expression.text) ? undefined : node.expression.text);
    const g = name ? this.model.generics.get(name) : undefined;
    if (!g?.fnParams.length) return undefined;
    const closureArg = (a: ts.Expression | undefined) =>
      !!a && (ts.isArrowFunction(a) || ts.isFunctionExpression(a) ? !this.model.helperDecls.has(a) : ts.isIdentifier(a) && !!this.lookup(a.text)?.closure);
    return g.fnParams.some((i) => closureArg(node.arguments[i])) ? g : undefined;
  }

  /**
   * The functions passed for a helper's function parameters: named functions only (a helper, or a local function that
   * captures nothing). A closure can only run where it is declared, so it cannot be passed.
   */
  private fnArgsOf(node: ts.CallExpression, g: GenericHelper): string[] {
    return g.fnParams.map((i) => {
      const arg = node.arguments[i];
      const pname = (g.node.parameters[i]!.name as ts.Identifier).text;
      // An arrow written here: lifted to a local function when it reads nothing around it.
      if (arg && (ts.isArrowFunction(arg) || ts.isFunctionExpression(arg))) {
        const lifted = this.model.helperDecls.get(arg);
        if (lifted) return lifted;
        this.fail(
          arg,
          `this function reads the variables of the function around it, so it can only run there, not be passed to ${g.display}; pass the values it needs as arguments`,
        );
      }
      if (!arg || !ts.isIdentifier(arg)) this.fail(arg ?? node, `pass ${g.display}'s ${pname} a named function (declare it: const f = (…) => …)`);
      const passed = this.helper?.fnArgs?.get(arg.text);
      if (passed) return passed;
      if (this.lookup(arg.text)?.closure)
        this.fail(arg, `${arg.text} reads the variables of the function around it, so it can only be called there, not passed to ${g.display}`);
      const name = calleeName(arg, this.model.helperDecls, this.checker) ?? arg.text;
      if (this.model.generics.has(name)) this.fail(arg, `${arg.text} is generic or takes functions itself: pass a plain function`);
      if (!this.model.helpers.has(name)) this.fail(arg, `${arg.text} is not a function of this program`);
      return name;
    });
  }

  /** A struct written as a type argument (`pick<Point>(…)`). */
  private structArg(t: ts.TypeNode): TypeArg | undefined {
    const name = structNameOf(t, this.scope);
    return name && this.model.structs.has(name) ? this.fixedStruct(name, t) : undefined;
  }

  private fixedStruct(name: string, at: ts.Node): TypeArg {
    const s = this.model.structs.get(name)!;
    if (s.size === undefined || s.vec) this.fail(at, `${name} has variable-size fields; type parameters stand for fixed-size structs`);
    return { kind: "struct", name };
  }

  /** A generic call's type arguments: written out (`max<u64>(a, b)`), or the types of the arguments in `T` positions. */
  protected typeArgsOf(node: ts.CallExpression, g: GenericHelper): TypeArg[] {
    const usage = `write ${g.display}<u64>(…) with the types`;
    if (node.typeArguments) {
      if (node.typeArguments.length !== g.typeParams.length) this.fail(node, `${g.display} takes ${g.typeParams.length} type argument(s)`);
      return node.typeArguments.map(
        (t) =>
          resolveScalarType(t, this.scope) ?? this.structArg(t) ?? this.fail(t, "type arguments are integers, boolean, Pubkey, enums or fixed-size structs"),
      );
    }
    return g.typeParams.map((tp) => {
      for (const [i, p] of g.node.parameters.entries()) {
        const arg = node.arguments[i];
        if (!arg || !p.type || !ts.isTypeReferenceNode(p.type) || !ts.isIdentifier(p.type.typeName) || p.type.typeName.text !== tp || p.type.typeArguments)
          continue;
        // Type the argument without emitting it: it is lowered again, once, by the call.
        const probe = this.probe(() => this.expr(arg));
        if (probe?.type.kind === "structRef") return this.fixedStruct(probe.type.struct, arg);
        if (!probe) {
          // A struct place (`p.a`) is not a value: type it as a reference, again without emitting anything.
          const r = this.probe(() => this.ref(arg));
          if (r?.type.kind === "struct") return this.fixedStruct(r.type.name, arg);
        }
        if (!probe || probe.literal !== undefined || probe.isNull) continue;
        if (!isScalar(probe.type as never)) this.fail(arg, `${tp} stands for an integer, boolean, Pubkey, enum or struct, not ${probe.type.kind}`);
        const t = probe.type as ScalarType;
        return t.kind === "pubkey" ? (t.hash ? { kind: "pubkey", hash: true } : { kind: "pubkey" }) : t;
      }
      return this.fail(node, `cannot tell what ${tp} is from these arguments (literals, lists and functions do not say); ${usage}`);
    });
  }

  protected line(s: string) {
    // Runtime failures name the TypeScript line they come from: "TypeSOL: arithmetic overflow (vault.ts:42)".
    if (this.where) s = s.replace(/"TypeSOL: ((?:[^"\\]|\\.)*)"\)/g, (_, msg: string) => `"TypeSOL: ${msg} (${cString(this.where!).slice(1, -1)})")`);
    // `*(&a_x->key)` reads the key in place: write it as `a_x->key`.
    s = s.replace(/\*\(&(\w+->(?:key|owner))\)/g, "$1");
    this.lines.push("  ".repeat(this.indent) + s);
  }

  /**
   * A list or struct this instruction holds itself, which the build may keep on the heap to fit the stack: the key of
   * `node` (a declaration or a helper call) and whether StackPlan.heap names it. Only in an instruction's own body (not
   * in a closure or a helper expanded into it), and recorded among StackPlan.candidates when the build asks for them.
   */
  protected autoHeap(node: ts.Node, what: Omit<HeapCandidate, "key" | "fn" | "at">): boolean {
    if (!this.ix || this.helper || node.flags & ts.NodeFlags.Synthesized || node.pos < 0) return false;
    if (ts.findAncestor(node.parent, ts.isFunctionLike) !== this.ix.node) return false;
    const key = `${node.getSourceFile().fileName}:${node.getStart()}`;
    this.stack.candidates?.push({ key, fn: `ix_${this.ix.name}`, at: this.location(node), ...what });
    return !what.stack && !what.heap && !!this.stack.heap?.has(key);
  }

  /** `/** @stack *\/` on a declaration (or its statement): never kept on the heap by the build. */
  protected stackTagged(d: ts.VariableDeclaration): boolean {
    return [d, d.parent?.parent].some((n) => n && ts.getJSDocTags(n).some((t) => t.tagName.text === "stack"));
  }

  /** `file.ts:line` of a node, for messages. */
  protected location(node: ts.Node): string {
    const sf = node.getSourceFile();
    return `${sf.fileName.split("/").pop()}:${sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1}`;
  }

  protected tmp(prefix = "t"): string {
    return `${prefix}${this.temp++}`;
  }

  /** Declare a heap buffer pointer at the top of the function, NULL until first use (`decl(name)` declares it). */
  protected hoistLazy(name: string, decl: (name: string) => string): void {
    const line = `  ${decl(name)} = NULL;`;
    this.lazyHoists.set(line, { name, decl });
    this.hoisted.push(line);
  }

  /**
   * JS evaluates operands left to right, but a lowered Value is a C expression read where it is used.
   * When lowering a later operand emitted statements (from line `mark` on, e.g. a pop() or a helper call),
   * copy an earlier operand that reads storage into a temporary just before them, so it sees the old state.
   */
  protected settle(v: Value, mark: number): Value {
    if (this.lines.length === mark || v.isNull || v.literal !== undefined || v.stringLiteral !== undefined) return v;
    // A local (or a temporary) is stable unless what was emitted since writes it: a closure or list callback expanded
    // in the later operand (`x + bump()` with `bump` doing `x += 1n`), or an outlined loop given its address.
    if (isStable(v.c)) {
      const name = /^(?:\w+|\(&(\w+)\))$/.exec(v.c) ? (/^\w+$/.test(v.c) ? v.c : v.c.slice(2, -1)) : undefined;
      if (!name || !this.writtenSince(name, mark)) return v;
    }
    const t = this.tmp("snap");
    const pad = "  ".repeat(this.indent);
    const decl: string[] = [];
    let out: Value;
    switch (v.type.kind) {
      case "pubkey":
        decl.push(`SolPubkey ${t} = *(${v.c});`);
        out = { c: `(&${t})`, type: v.type };
        break;
      case "string":
        // A view of account text: copy the bytes, not just the view.
        if (v.c.startsWith("ts_fstr_view")) decl.push(`TS_Str ${t};`, `TS_TRY(ts_str_copy(${v.c}, &${t}));`);
        else decl.push(`TS_Str ${t} = ${v.c};`);
        out = { c: t, type: v.type };
        break;
      case "int":
      case "bool":
      case "enum":
      case "option":
        decl.push(`${valueC(v.type)} ${t} = ${v.c};`);
        out = { c: t, type: v.type };
        break;
      default:
        return v; // handles and references: pointers that later operands do not move
    }
    this.lines.splice(mark, 0, ...decl.map((l) => pad + l));
    return out;
  }

  /** Whether a C line emitted from `mark` on assigns, increments or takes the address of the C variable `name`. */
  protected writtenSince(name: string, mark: number): boolean {
    const n = name.replace(/\W/g, "");
    const w = new RegExp(
      `(?:\\b${n}(?:\\.\\w+|\\[[^\\]]*\\])*\\s*(?:[-+*/%&|^]|<<|>>)?=(?!=)|&\\s*\\(?\\s*${n}\\b|\\b${n}\\s*(?:\\+\\+|--)|(?:\\+\\+|--)\\s*${n}\\b)`,
    );
    for (let i = mark; i < this.lines.length; i++) if (this.lines[i]!.includes(n) && w.test(this.lines[i]!)) return true;
    return false;
  }

  /** A string that stays valid when account data changes: views of account text are copied to the heap. */
  protected ownedString(v: Value): Value {
    if (v.type.kind !== "string" || !v.c.startsWith("ts_fstr_view")) return v;
    const t = this.tmp("str");
    this.line(`TS_Str ${t};`);
    this.line(`TS_TRY(ts_str_copy(${v.c}, &${t}));`);
    return { c: t, type: v.type };
  }

  /** Reject `a?.b` / `f?.()`: there is no undefined in TypeSOL. */
  protected noOptionalChain(node: ts.Node) {
    if ((ts.isPropertyAccessExpression(node) || ts.isCallExpression(node) || ts.isElementAccessExpression(node)) && node.questionDotToken)
      this.fail(node, "optional chaining (?.) is not supported; check `x !== null` first");
    if (ts.isNonNullExpression(node))
      this.fail(node, "the ! assertion works on Option values and optional accounts only; check `x !== null` so TypeScript narrows it");
  }

  protected lookup(name: string): Local | undefined {
    for (let i = this.scopes.length - 1; i >= 0; i--) {
      const l = this.scopes[i].get(name);
      if (l) return l;
    }
    return this.args.get(name);
  }

  protected block(fn: () => void) {
    this.scopes.push(new Map());
    this.indent++;
    try {
      fn();
    } finally {
      this.indent--;
      this.scopes.pop();
    }
  }

  /**
   * Run `fn` to learn something (a type, a storage kind) without keeping anything it did: the emitted and hoisted
   * lines, temporaries, diagnostics and emitter state are put back. Undefined when `fn` fails.
   */
  protected probe<T>(fn: () => T): T | undefined {
    const saved = {
      lines: this.lines.length,
      hoisted: this.hoisted.length, // a probed helper call may hoist declarations
      outlined: this.outlinedLoops.length,
      temp: this.temp,
      diagnostics: this.reporter.diagnostics.length,
      scopes: this.scopes.length,
      indent: this.indent,
      loops: this.loops.length,
      labels: this.labels.length,
      frames: this.inlineFrames.length,
      created: new Set(this.created),
      pendingInit: new Set(this.pendingInit),
      bumps: new Map(this.bumps),
      seedArrays: new Map(this.seedArrays),
    };
    try {
      return this.reporter.guard(fn);
    } finally {
      this.lines.length = saved.lines;
      this.hoisted.length = saved.hoisted;
      this.outlinedLoops.length = saved.outlined;
      this.temp = saved.temp;
      this.reporter.diagnostics.length = saved.diagnostics;
      this.scopes.length = saved.scopes;
      this.indent = saved.indent;
      this.loops.length = saved.loops;
      this.labels.length = saved.labels;
      this.inlineFrames.length = saved.frames;
      for (const [set, from] of [
        [this.created, saved.created],
        [this.pendingInit, saved.pendingInit],
      ] as const) {
        set.clear();
        from.forEach((x) => set.add(x));
      }
      this.bumps.clear();
      saved.bumps.forEach((v, k) => this.bumps.set(k, v));
      this.seedArrays.clear();
      saved.seedArrays.forEach((v, k) => this.seedArrays.set(k, v));
    }
  }

  protected fail(node: ts.Node, message: string): never {
    return this.reporter.fail(node, message);
  }

  protected exportName(node: ts.Expression): string | undefined {
    return ts.isIdentifier(node) ? this.imports.get(node.text) : undefined;
  }

  /**
   * `const NATIVE_ACCOUNT_WRITES = true`: loadRawMut, storeBorsh and BigVec writes follow a native program, which
   * writes data in place and leaves writability to the runtime (ReadonlyDataModified when a read-only account's data
   * changed) and lets one account be viewed twice. Without it they check writability (3006) and claim the account
   * once (2040) up front.
   */
  protected nativeAccountWrites(): boolean {
    return this.model.constants.get("NATIVE_ACCOUNT_WRITES")?.value === true;
  }

  /**
   * `const PANIC_STYLE = "solana-1.14"` / `"solana-1.18"`: a Rust panic logs what that solana-program's panic handler
   * logs and then aborts, so the runtime reports "SBF program panicked". rustc before 1.73 (solana-program 1.14 to
   * 1.17) formats a panic as `panicked at '<message>', <file>:<line>:<col>`; from 1.73 (solana-program 1.18's toolchain)
   * as `panicked at <file>:<line>:<col>:\n<message>`, one log line holding the newline. `"pinocchio"`: pinocchio's
   * `default_panic_handler!` hook logs the location's file alone, then "** PANICKED **", and std aborts. By default it
   * logs the message and calls sol_panic_ with the location.
   */
  protected panicStyle(): "solana-1.14" | "solana-1.18" | "pinocchio" | undefined {
    const v = this.model.constants.get("PANIC_STYLE")?.value;
    return v === "solana-1.14" || v === "solana-1.18" || v === "pinocchio" ? v : undefined;
  }

  /** The C statements of a Rust panic with `message` (undefined: nothing logged) at `location` ("file:line:col"). */
  protected panicC(message: string | undefined, location: string): string[] {
    const style = this.panicStyle();
    if (style === "solana-1.14") return [`sol_log(${cString(`panicked at '${message}', ${location}`)});`, `abort();`, `__builtin_unreachable();`];
    if (style === "solana-1.18") return [`sol_log(${cString(`panicked at ${location}:\n${message}`)});`, `abort();`, `__builtin_unreachable();`];
    if (style === "pinocchio") {
      // `location.file()` verbatim: the location without its ":line" / ":line:column" (a bare file is kept whole).
      const file = location.replace(/:\d+(?::\d+)?$/, "");
      return [`ts_panic_file(${cString(file)}, ${Buffer.byteLength(file)});`];
    }
    const m = /^(.*?):(\d+)(?::(\d+))?$/.exec(location);
    const [file, line, col] = m ? [m[1]!, m[2]!, m[3] ?? "0"] : [location, "0", "0"];
    return [
      ...(message !== undefined ? [`sol_log(${cString(message)});`] : []),
      `sol_panic_(${cString(file)}, ${Buffer.byteLength(file)}, ${line}, ${col});`,
      `__builtin_unreachable();`,
    ];
  }

  /** `file.ts:line:column` of a node (1-based, as Rust reports a location). */
  protected locationWithColumn(node: ts.Node): string {
    const sf = node.getSourceFile();
    const lc = sf.getLineAndCharacterOfPosition(node.getStart(sf));
    return `${sf.fileName.split("/").pop()}:${lc.line + 1}:${lc.character + 1}`;
  }

  /** Whether `node` is an EpochRewards value: `epochRewards()` or a local holding one. */
  protected isEpochRewards(node: ts.Expression): boolean {
    if (ts.isParenthesizedExpression(node)) return this.isEpochRewards(node.expression);
    if (ts.isIdentifier(node)) return this.lookup(node.text)?.type.kind === "epochRewards";
    return ts.isCallExpression(node) && this.exportName(node.expression) === "epochRewards";
  }

  /**
   * `acct!.field` on an optional account: the same access without `!` (using the account checks that it was passed,
   * failing with 5115 otherwise). Returns undefined for anything else.
   */
  protected withoutBang(node: ts.Expression): ts.PropertyAccessExpression | undefined {
    if (!ts.isPropertyAccessExpression(node) || !ts.isNonNullExpression(node.expression)) return undefined;
    const inner = node.expression.expression;
    if (!this.accountAt(inner)?.optional) return undefined;
    const plain = ts.factory.createPropertyAccessExpression(inner, node.name);
    ts.setTextRange(plain, node);
    (plain as { parent?: ts.Node }).parent = node.parent;
    return plain;
  }

  /** The account an expression names: a parameter (`vault`) or a field of an account group (`pool.vault`). */
  protected accountAt(node: ts.Expression): AccountParam | undefined {
    if (ts.isIdentifier(node)) return this.accounts.get(node.text);
    const path = this.groupPath(node);
    return path && path.length > 1 ? this.accounts.get(path.join("__")) : undefined;
  }

  /** `pool.fees.vault` as ["pool", "fees", "vault"] when `pool` is an account group parameter. */
  protected groupPath(node: ts.Expression): string[] | undefined {
    const names: string[] = [];
    let e: ts.Expression = node;
    while (ts.isPropertyAccessExpression(e)) {
      names.unshift(e.name.text);
      e = e.expression;
    }
    if (!ts.isIdentifier(e) || !this.isGroup(e.text)) return undefined;
    return [e.text, ...names];
  }

  /** An account group parameter's name. */
  protected isGroup(name: string): boolean {
    for (const a of this.accounts.values()) if (a.group?.path[0] === name) return true;
    return false;
  }

  /** `pool` or `pool.fees`: a group (or a group inside one), not an account. */
  protected isGroupValue(node: ts.Expression): boolean {
    const path = ts.isIdentifier(node) ? (this.isGroup(node.text) ? [node.text] : undefined) : this.groupPath(node);
    if (!path) return false;
    const prefix = `${path.join("__")}__`;
    for (const a of this.accounts.values()) if (a.name.startsWith(prefix)) return true;
    return false;
  }

  protected accountParam(node: ts.Expression, what: string): AccountParam {
    // `acct!` on an optional account: the account (its use checks it was passed).
    if (ts.isNonNullExpression(node) && this.accountAt(node.expression)?.optional) return this.accountParam(node.expression, what);
    const a = this.accountAt(node);
    if (!a) {
      if (this.isGroupValue(node))
        this.fail(node, `${what} must be an account; "${node.getText()}" is a group of accounts: pass one of its fields (${node.getText()}.…)`);
      if (!ts.isIdentifier(node)) this.fail(node, `${what} must be an account parameter`);
      this.fail(node, `${what} must be an account parameter, "${node.text}" is not one`);
    }
    this.assertUsable(a, node);
    return a;
  }

  protected assertUsable(a: AccountParam, node: ts.Node) {
    // TypeScript makes you check `x !== null` first; this is the runtime backstop.
    if (a.optional) this.line(`if (a_${a.name} == NULL) TS_FAIL(TS_ERR_ACCOUNT_MISSING, "TypeSOL: optional account ${a.name} was not passed");`);
    const createdBy =
      a.kind.kind === "init"
        ? "create"
        : a.kind.kind === "initIfNeeded"
          ? "createIfNeeded"
          : (a.kind.kind === "token" || a.kind.kind === "mint") && a.kind.init
            ? a.kind.init === "create"
              ? "create"
              : "createIfNeeded"
            : undefined;
    if (createdBy && !this.created.has(a.name)) this.fail(node, `"${a.name}" is used before ${a.name}.${createdBy}(...) runs`);
  }

  // ---- implemented by later layers --------------------------------------------------

  protected abstract expect(v: Value, want: ValueType | undefined, node: ts.Node): Value;
  protected abstract literal(value: bigint, type: ValueType, node: ts.Node): Value;
  protected abstract expr(node: ts.Expression, hint?: ValueType): Value;
  protected abstract ref(node: ts.Expression): Ref | undefined;
  protected abstract call(node: ts.CallExpression, topLevel: boolean): Value | undefined;
  protected abstract isRemaining(node: ts.Expression): boolean;
  protected abstract remainingBase(node: ts.Expression): string;
  protected abstract handle(node: ts.Expression): string | undefined;
  protected abstract looksLikeAccountHandle(node: ts.Expression): boolean;
  protected abstract isVecArgView(node: ts.Expression): boolean;
  protected abstract vecArgView(node: ts.Expression): { c: string; type: ValueType & { kind: "vecArg" } } | undefined;
  protected abstract accountChoice(node: ts.ConditionalExpression): Value;
  protected abstract instructionsParam(node: ts.Expression): AccountParam | undefined;
  protected abstract isTxIx(node: ts.Expression): boolean;
  protected abstract seeds(
    node: ts.Expression,
    extra: number,
    bound?: boolean,
    withBump?: boolean,
  ): { name: string; count: number; idl: IdlSeed[] | undefined; fit: boolean };
  protected abstract recordPda(account: AccountParam, idl: IdlSeed[] | undefined): void;
  protected abstract create(node: ts.CallExpression, target: AccountParam, topLevel: boolean, ifNeeded?: boolean): Value;
  protected abstract createAta(node: ts.CallExpression, target: AccountParam, topLevel: boolean): Value | undefined;
  protected abstract createToken(node: ts.CallExpression, target: AccountParam, topLevel: boolean): Value;
  protected abstract systemTransfer(node: ts.CallExpression): undefined;
  protected abstract createAccount(node: ts.CallExpression, system: CpiProgram): undefined;
  protected abstract createPda(node: ts.CallExpression): Value;
  protected abstract allocateOrAssign(node: ts.CallExpression, system: CpiProgram, method: "allocate" | "assign"): undefined;
  protected abstract tokenOp(node: ts.CallExpression, program: CpiProgram, method: string): undefined;
  protected abstract ataOp(node: ts.CallExpression, program: CpiProgram, method: string): undefined;
  protected abstract memoOp(node: ts.CallExpression, program: CpiProgram, method: string): undefined;
  protected abstract stakeOp(node: ts.CallExpression, program: CpiProgram, method: string): Value | undefined;
  protected abstract metadataOp(node: ts.CallExpression, program: AccountParam, method: string): undefined;
  protected abstract coreOp(node: ts.CallExpression, core: AccountParam, method: string): undefined;
  protected abstract bubblegumOp(node: ts.CallExpression, bg: AccountParam, method: string): undefined;
  protected abstract invoke(node: ts.CallExpression): undefined;
  protected abstract invokeInstruction(node: ts.CallExpression): undefined;
  protected abstract emitEvent(node: ts.CallExpression, cpi?: { authority: string; program: string }): undefined;
  protected abstract epilogue(): string[];
  protected abstract expandClosure(c: Closure, args: readonly ts.Expression[], node: ts.Node): Value | undefined;
  protected abstract callChoice(choice: FunctionChoice, args: readonly ts.Expression[], node: ts.Node): Value | undefined;
  protected abstract listMethod(node: ts.CallExpression, method: string): Value | undefined;
  protected abstract expressionStatement(e: ts.Expression, topLevel: boolean): void;
  protected abstract byteListMethod(node: ts.CallExpression, method: string, v: Ref): Value | undefined;
  protected abstract programErrorFail(name: string, node: ts.Node): string;
  protected abstract isPipeline(e: ts.Expression): e is ts.CallExpression;
  /** views.ts: a RedBlackTree method call, or undefined when `node` is not one. */
  protected abstract treeCall(node: ts.CallExpression): { value: Value | undefined } | undefined;
  /** views.ts: the place a RawArray, a tree node's `.key` / `.value` or a narrowed tree result names. */
  protected abstract viewRef(node: ts.Expression): Ref | undefined;
  /** views.ts: `.length` / `.capacity` of a tree, `.index` of a tree node. */
  protected abstract viewProperty(node: ts.PropertyAccessExpression): Value | undefined;
  protected abstract closureOf(arg: ts.Expression): Closure;

  /** The arguments and accounts code written here can name (what a closure written here keeps). */
  protected envNow(): Closure["env"] {
    return { args: new Map(this.args), accounts: new Map(this.accounts) };
  }

  /** None: a helper's or factory's body sees its own parameters and the module only. */
  protected noEnv(): Closure["env"] {
    return { args: new Map(), accounts: new Map() };
  }
  protected abstract madeFunction(call: ts.CallExpression): Closure | undefined;
  protected abstract eachElement(
    list: ts.Expression,
    at: ts.Node,
    names: { index: string; ci: string; next?: string; alwaysNext?: boolean; atNext?: () => void; body?: ts.Node },
    body: (element: ts.Expression, index: ts.Expression) => void,
  ): void;
}
