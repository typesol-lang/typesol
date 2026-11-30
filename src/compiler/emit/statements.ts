import ts from "typescript";
import {
  MAX_RETURN_DATA,
  type TypeScope,
  calleeName,
  resolveScalarType,
  resolveValueType,
  structNameOf,
  typesolName,
  unsupportedTypeForm,
} from "../analyze.js";
import {
  INT_INFO,
  type AccountParam,
  type FieldType,
  type HelperNode,
  type ScalarType,
  type ValueType,
  isScalar,
  optionKey,
  sameType,
  scalarSize,
  typeName,
} from "../model.js";
import {
  STRING,
  U64,
  BOOL,
  PUBKEY,
  type Value,
  type Local,
  type Closure,
  type FunctionChoice,
  type Ref,
  cString,
  fitSuffix,
  fixedVecC,
  helperSignature,
  optC,
  scalarC,
  scalarStorageC,
  storageDecl,
  valueC,
} from "./shared.js";
import { Bail } from "../diagnostics.js";
import { CpiEmitter } from "./cpi.js";
import { SCOPE_MARK, cTokens, declaredNames, isGlobalName, parameterDecls, usedNames } from "./outline.js";

/**
 * Statements: variables, assignment, control flow and return.
 */
/** The statements that get a C block of their own under StackPlan.scope: every kind that declares no name of the program. */
const scopedStatement = (s: ts.Statement): boolean =>
  ts.isExpressionStatement(s) ||
  ts.isIfStatement(s) ||
  ts.isSwitchStatement(s) ||
  ts.isForStatement(s) ||
  ts.isForOfStatement(s) ||
  ts.isWhileStatement(s) ||
  ts.isDoStatement(s) ||
  ts.isReturnStatement(s) ||
  ts.isLabeledStatement(s);

/** The built-ins that return whether a proof or signature holds, and fail nothing by themselves. */
const VERIFIERS = new Set(["merkleVerify", "verifyEd25519", "verifySecp256k1"]);
/** A call whose result is a proof or signature check: a built-in, or a helper (`name`) returning the result of one (`wraps`). */
interface CheckCall {
  name: string;
  wraps?: string;
}
/** A proof or signature check whose result decides nothing: `how` says why (discarded, never read, an empty if). */
const VERIFIER_UNUSED = (call: CheckCall, how: string) =>
  `the result of ${call.name} ${how}, so nothing is checked: ${
    call.wraps ? `it returns the result of ${call.wraps}` : `it returns whether the ${call.name === "merkleVerify" ? "proof" : "signature"} holds`
  }; write require(${call.name}(…), error)`;

export abstract class StatementEmitter extends CpiEmitter {
  protected statement(stmt: ts.Statement, topLevel = false): void {
    const outer = this.where;
    this.where = this.location(stmt);
    // --profile: a marker and the remaining compute units before every statement (see profile.ts).
    if (this.profile && !ts.isBlock(stmt)) {
      this.line(`sol_log(${cString(`ts:${this.where}`)});`);
      this.line(`sol_log_compute_units();`);
    }
    // A statement using a name whose declaration failed is skipped: that error explains it.
    if (this.brokenDecls.size && this.usesBrokenName(stmt)) {
      this.where = outer;
      return;
    }
    try {
      // To fit the stack (StackPlan.scope), each statement that declares no name of the program gets a C block of its
      // own, so clang can give the temporaries of different statements one slot. Blocks whose names are used after
      // them are taken out again when the function is done (settleScopes).
      if (this.scopeTemps && scopedStatement(stmt)) {
        const n = ++this.scopeBlocks;
        // The mark goes before the brace: read as C tokens (outlinedLoop), a comment is a lone 0, and a declaration
        // right after a brace must still start a statement.
        this.line(`/*${SCOPE_MARK}${n}{*/ {`);
        try {
          this.block(() => this.statementInner(stmt, topLevel));
        } finally {
          this.line(`/*${SCOPE_MARK}${n}}*/ }`);
        }
      } else this.statementInner(stmt, topLevel);
    } catch (e) {
      if (e instanceof Bail && ts.isVariableStatement(stmt)) for (const d of stmt.declarationList.declarations) this.brokenDecls.add(d);
      throw e;
    } finally {
      this.where = outer;
    }
  }

  /** Declarations that failed (a refused const, a nested function declaration): later uses are not reported again. */
  private readonly brokenDecls = new Set<ts.Node>();

  private usesBrokenName(stmt: ts.Node): boolean {
    const visit = (n: ts.Node): boolean => {
      if (ts.isIdentifier(n)) {
        const sym = this.checker.getSymbolAtLocation(n);
        const decl = sym?.valueDeclaration ?? sym?.declarations?.[0];
        if (decl && this.brokenDecls.has(decl)) return true;
      }
      return !!ts.forEachChild(n, visit);
    };
    return visit(stmt);
  }

  protected statementInner(stmt: ts.Statement, topLevel: boolean): void {
    if (ts.isVariableStatement(stmt)) return this.variable(stmt.declarationList, topLevel);
    if (ts.isExpressionStatement(stmt)) return this.expressionStatement(stmt.expression, topLevel);
    if (ts.isIfStatement(stmt)) {
      // `if (merkleVerify(…)) {}` (or `{} else {}`): the result decides nothing.
      const checker = this.verifierCall(stmt.expression, true);
      const empty = (s: ts.Statement) => ts.isEmptyStatement(s) || (ts.isBlock(s) && s.statements.length === 0);
      if (checker && (!stmt.elseStatement || empty(stmt.elseStatement)) && empty(stmt.thenStatement))
        this.fail(stmt, `${VERIFIER_UNUSED(checker, "is not acted on: the if around it has an empty body")}`);
      const cond = this.expect(this.expr(stmt.expression, BOOL), BOOL, stmt.expression);
      this.line(`if (${cond.c}) {`);
      this.block(() => this.body(stmt.thenStatement));
      if (stmt.elseStatement) {
        this.line(`} else {`);
        this.block(() => this.body(stmt.elseStatement!));
      }
      this.line(`}`);
      return;
    }
    if (ts.isBlock(stmt)) {
      this.line(`{`);
      this.block(() => stmt.statements.forEach((s) => this.reporter.guard(() => this.statement(s))));
      this.line(`}`);
      return;
    }
    if (ts.isReturnStatement(stmt)) return this.returnStatement(stmt);
    if (ts.isSwitchStatement(stmt)) return this.switchStatement(stmt);
    if (ts.isForStatement(stmt)) return this.forLoop(stmt);
    if (ts.isForOfStatement(stmt)) return this.forOf(stmt);
    if (ts.isWhileStatement(stmt)) return this.loop(stmt.expression, stmt.statement, undefined);
    if (ts.isLabeledStatement(stmt)) return this.labeled(stmt);
    if ((ts.isBreakStatement(stmt) || ts.isContinueStatement(stmt)) && stmt.label) return this.labeledJump(stmt);
    if (ts.isBreakStatement(stmt) || ts.isContinueStatement(stmt)) {
      if (!this.loops.length) this.fail(stmt, `${ts.isBreakStatement(stmt) ? "break" : "continue"} outside a loop`);
      // Inside a switch, `break` leaves the switch (as in JS) and `continue` targets the enclosing loop.
      if (ts.isContinueStatement(stmt) && !this.loops.at(-1)) this.fail(stmt, "continue outside a loop");
      // `break` out of a loop (not out of a switch in it) ends its pass early: the loadAccountMut views it held are
      // dropped first, as the pass's end drops them, so the accounts can be loaded again after the loop.
      if (ts.isBreakStatement(stmt))
        for (let n: ts.Node = stmt.parent; n && !ts.isFunctionLike(n) && !ts.isSwitchStatement(n); n = n.parent)
          if (ts.isIterationStatement(n, false)) {
            for (const slot of this.loopClaims.get(n.statement) ?? []) this.line(`ts_release_mut(params, &${slot});`);
            break;
          }
      this.line(ts.isBreakStatement(stmt) ? `break;` : `goto ${this.loops.at(-1)};`);
      return;
    }
    if (ts.isDoStatement(stmt)) return this.doLoop(stmt);
    if (ts.isForInStatement(stmt)) this.fail(stmt, "for … in is not supported: use for (init; cond; step), for (const x of list), while or do … while");
    if (ts.isThrowStatement(stmt)) this.fail(stmt, 'throw is not supported: fail the instruction with require(false, ErrorCode.X) or require(cond, "message")');
    if (ts.isTryStatement(stmt))
      this.fail(stmt, "try/catch is not supported: a failed check or CPI aborts the whole instruction, so check first with require(…)");
    if (ts.isEmptyStatement(stmt)) return; // a lone `;`: nothing to do, as in JS
    if (ts.isFunctionDeclaration(stmt)) {
      this.brokenDecls.add(stmt);
      const name = stmt.name?.text ?? "f";
      this.fail(
        stmt.name ?? stmt,
        `function declarations inside a function are not supported: write const ${name} = (…): T => { … } (a closure), or declare ${name} at the top level`,
      );
    }
    if (stmt.kind === ts.SyntaxKind.DebuggerStatement)
      this.fail(stmt, "debugger is not supported: a program runs on chain, with no debugger; log values with log(…)");
    if (ts.isClassDeclaration(stmt)) this.fail(stmt, "classes are not supported: describe account data with an interface and logic with functions");
    if (ts.isWithStatement(stmt)) this.fail(stmt, "with is not supported: name the value it reads from");
    this.fail(stmt, statementMessage(stmt.kind));
  }

  /**
   * `outer: for (…) { … }` (any loop) or `done: { … }`: the statement, then a C label after it for `break outer`, emitted
   * when a jump uses it. `continue outer` goes to the loop's own `continue` label, so the step of a `for` runs, as in
   * JS.
   */
  protected labeled(stmt: ts.LabeledStatement) {
    const inner = stmt.statement;
    const loop = ts.isForStatement(inner) || ts.isForOfStatement(inner) || ts.isWhileStatement(inner) || ts.isDoStatement(inner) ? inner : undefined;
    if (ts.isLabeledStatement(inner)) this.fail(inner.label, "one label per statement: break and continue name the nearest one");
    if (ts.isForInStatement(inner)) return this.statement(inner);
    if (!loop && !ts.isBlock(inner))
      this.fail(
        stmt.label,
        `a label goes on a loop or a block: ${stmt.label.text}: for (…) { … } (break / continue ${stmt.label.text}) or ${stmt.label.text}: { … } (break ${stmt.label.text})`,
      );
    if (this.labels.some((l) => l.name === stmt.label.text)) this.fail(stmt.label, `"${stmt.label.text}" already labels an enclosing statement`);
    const entry = { name: stmt.label.text, node: stmt, depth: this.loops.length, brk: this.tmp("ts_break_"), loop, used: false };
    this.labels.push(entry);
    try {
      this.statement(inner);
    } finally {
      this.labels.pop();
    }
    if (entry.used) this.line(`${entry.brk}:;`);
  }

  /**
   * `break outer` / `continue outer`: a jump to the label after the statement, or to the labeled loop's `continue`
   * label. The views of loadAccountMut held by the loops it leaves are dropped first, as each loop drops them at the end
   * of an iteration.
   */
  protected labeledJump(stmt: ts.BreakStatement | ts.ContinueStatement) {
    const name = stmt.label!.text;
    const entry = [...this.labels].reverse().find((l) => l.name === name);
    const word = ts.isBreakStatement(stmt) ? "break" : "continue";
    if (!entry) this.fail(stmt, `${word} ${name}: no enclosing statement is labeled ${name}`);
    if (ts.isContinueStatement(stmt) && !entry.loop) this.fail(stmt, `continue ${name}: ${name} labels a block, not a loop; continue goes to a loop`);
    const target = this.loops[entry.depth];
    if (ts.isContinueStatement(stmt) && !target) this.fail(stmt, `continue ${name} cannot leave the function it is in`);
    // The loops left: those around the jump up to the labeled one (included for break, whose iteration ends too).
    for (let n: ts.Node = stmt.parent; n && n !== entry.node; n = n.parent) {
      if (ts.isFunctionLike(n)) break;
      if (ts.isIterationStatement(n, false) && (n !== entry.loop || ts.isBreakStatement(stmt)))
        for (const slot of this.loopClaims.get(n.statement) ?? []) this.line(`ts_release_mut(params, &${slot});`);
    }
    if (ts.isBreakStatement(stmt)) {
      entry.used = true;
      this.line(`goto ${entry.brk};`);
    } else this.line(`goto ${target};`);
  }

  /**
   * Before a `return` from a helper or a closure: the loadAccountMut views of the loops it leaves are dropped, as each
   * loop drops them at the end of an iteration, so the caller may load the same accounts again (JavaScript has no such
   * claims to leak). An instruction's own return needs none: nothing of the instruction runs after it.
   */
  protected releaseOnReturn(stmt: ts.ReturnStatement): void {
    if (!this.helper && !this.inlineFrames.length) return;
    for (let n: ts.Node = stmt.parent; n && !ts.isFunctionLike(n); n = n.parent)
      if (ts.isIterationStatement(n, false)) for (const slot of this.loopClaims.get(n.statement) ?? []) this.line(`ts_release_mut(params, &${slot});`);
  }

  protected returnStatement(stmt: ts.ReturnStatement) {
    const frame = this.inlineFrames.at(-1);
    if (frame) return this.closureReturn(stmt, frame);
    const returns = this.helper ? this.helper.returns : this.ix!.returns;
    if (!returns) {
      if (stmt.expression) this.fail(stmt, this.helper ? "this helper returns void" : "this instruction returns void; use `return;`");
      this.releaseOnReturn(stmt);
      for (const l of this.epilogue()) this.line(l);
      this.line(`return SUCCESS;`);
      return;
    }
    if (returns.kind === "struct") {
      if (!stmt.expression) this.fail(stmt, `return a ${returns.name}`);
      if (this.helper) {
        // Write the struct through the caller's out pointer (a literal, a place or another helper's result).
        this.writeAggregate({ lv: "(*ret)", type: returns, writable: true }, stmt.expression);
        this.releaseOnReturn(stmt);
        this.line(`return SUCCESS;`);
        return;
      }
      // Return data: the struct's fixed layout, which the IDL describes field by field.
      const t = this.tmp("ret");
      this.line(`TSS_${returns.name} ${t};`);
      this.writeAggregate({ lv: t, type: returns, writable: true }, stmt.expression);
      if (this.model.structs.get(returns.name)!.layout === "borsh") {
        // A @layout borsh struct returns its Borsh bytes, as Anchor's return data does.
        const b = this.tmp("retb");
        const w = this.tmp("retw");
        this.line(`uint8_t *${b};`);
        this.line(`TS_TRY(ts_alloc(sizeof(${t}), &${b}));`);
        this.line(`uint64_t ${w} = 0;`);
        this.line(`TS_TRY(ts_pack_${returns.name}(&${t}, ${b}, sizeof(${t}), &${w}));`);
        this.line(`sol_set_return_data(${b}, ${w});`);
      } else this.line(`sol_set_return_data((const uint8_t *)&${t}, sizeof(${t}));`);
      for (const l of this.epilogue()) this.line(l);
      this.line(`return SUCCESS;`);
      return;
    }
    if (!stmt.expression) this.fail(stmt, `return a ${typeName(returns)}`);
    const v = this.expect(this.expr(stmt.expression, returns), returns, stmt.expression);
    if (this.helper && returns.kind === "string") {
      // The caller gets its own copy: the text may be account data the caller then changes.
      this.line(`TS_TRY(ts_str_copy(${v.c}, ret));`);
      this.releaseOnReturn(stmt);
    } else if (this.helper) {
      this.line(returns.kind === "pubkey" ? `*ret = *(${v.c});` : `*ret = ${v.c};`);
      this.releaseOnReturn(stmt);
    } else if (returns.kind === "string") {
      // Return data is the Borsh String: u32 length, then the bytes (at most 1024 in all).
      const s = this.tmp("rets");
      const b = this.tmp("retb");
      this.line(`TS_Str ${s} = ${v.c};`);
      this.line(
        `if (${s}.len > ${MAX_RETURN_DATA - 4}) TS_FAIL(TS_ERR_INSTRUCTION_DATA, "TypeSOL: returned string longer than ${MAX_RETURN_DATA - 4} bytes");`,
      );
      this.line(`uint8_t *${b};`);
      this.line(`TS_TRY(ts_alloc(4 + ${s}.len, &${b}));`);
      this.line(`ts_write_le(${b}, ${s}.len, 4);`);
      this.line(`ts_memcpy(${b} + 4, ${s}.ptr, ${s}.len);`);
      this.line(`sol_set_return_data(${b}, 4 + ${s}.len);`);
    } else if (returns.kind === "pubkey") this.line(`sol_set_return_data((const uint8_t *)(${v.c}), 32);`);
    else {
      // Return data is the Borsh encoding: little-endian at the declared width, bool as one byte.
      const t = this.tmp("ret");
      const ct = scalarStorageC(returns);
      this.line(`${ct} ${t} = (${ct})(${v.c});`);
      this.line(`sol_set_return_data((const uint8_t *)&${t}, ${scalarSize(returns)});`);
    }
    // CloseTo runs after the return value is computed (it wipes the account).
    for (const l of this.epilogue()) this.line(l);
    this.line(`return SUCCESS;`);
  }

  /** `switch` on integers, enums and `.kind` of data enums: a C switch, with JS fallthrough/break semantics. */
  protected switchStatement(stmt: ts.SwitchStatement) {
    const kindPlace = this.kindOf(stmt.expression);
    if (kindPlace) {
      const enumName = (kindPlace.type as { name: string }).name;
      const t = this.tmp("sw");
      this.line(`uint8_t ${t} = ${kindPlace.lv}.tag;`);
      this.line(`switch (${t}) {`);
      const seenVariants = new Set<number>();
      for (const clause of stmt.caseBlock.clauses) {
        if (ts.isCaseClause(clause)) {
          const vi = this.variantIndex(enumName, clause.expression);
          if (seenVariants.has(vi)) this.fail(clause.expression, "duplicate case");
          seenVariants.add(vi);
        }
        this.line(ts.isCaseClause(clause) ? `case ${this.variantIndex(enumName, clause.expression)}: {` : `default: {`);
        this.loops.push(this.loops.at(-1) ?? "");
        this.block(() => clause.statements.forEach((s) => this.reporter.guard(() => this.statement(s))));
        this.loops.pop();
        this.line(`}`);
      }
      this.line(`}`);
      return;
    }
    const subject = this.expr(stmt.expression);
    const typed = subject.literal !== undefined ? this.literal(subject.literal, U64, stmt.expression) : subject;
    this.refuseF64(stmt.expression, "switch", typed);
    if (typed.type.kind !== "int" && typed.type.kind !== "enum") this.fail(stmt.expression, "switch works on integers and enums");
    // C cannot switch on 128-bit values or u256 limbs: pick the case's index with comparisons, then switch on that.
    const limbs = typed.type.kind === "int" && typed.type.name === "u256";
    const wide = limbs || (typed.type.kind === "int" && INT_INFO[typed.type.name].bytes === 16);
    const t = this.tmp("sw");
    this.line(`${scalarC(typed.type as ScalarType)} ${t} = ${typed.c};`);
    const pick = wide ? this.tmp("swi") : undefined;
    const pickAt = this.lines.length;
    const cases: string[] = [];
    if (pick) this.line(`int ${pick} = -1;`);
    this.line(`switch (${pick ?? t}) {`);
    const seen = new Set<string>();
    for (const clause of stmt.caseBlock.clauses) {
      if (ts.isCaseClause(clause)) {
        // C case labels must be compile-time constants: literals, top-level constants or enum members.
        const e = clause.expression;
        const isConstLabel =
          ts.isBigIntLiteral(e) ||
          (ts.isPrefixUnaryExpression(e) && e.operator === ts.SyntaxKind.MinusToken && ts.isBigIntLiteral(e.operand)) ||
          (ts.isIdentifier(e) && !this.lookup(e.text) && this.model.constants.has(e.text)) ||
          (ts.isPropertyAccessExpression(e) && ts.isIdentifier(e.expression) && !this.lookup(e.expression.text) && this.model.enums.has(e.expression.text));
        if (!isConstLabel) this.fail(e, "case labels must be literals, constants or enum members");
        const label = this.expect(this.expr(e, typed.type), typed.type, e);
        if (seen.has(label.c)) this.fail(clause.expression, "duplicate case");
        seen.add(label.c);
        if (pick) {
          cases.push(label.c);
          this.line(`case ${cases.length - 1}: {`);
        } else this.line(`case ${label.c}: {`);
      } else this.line(`default: {`);
      this.loops.push(this.loops.at(-1) ?? "");
      this.block(() => clause.statements.forEach((s) => this.reporter.guard(() => this.statement(s))));
      this.loops.pop();
      this.line(`}`);
    }
    this.line(`}`);
    if (pick && cases.length) {
      const pad = "  ".repeat(this.indent);
      const eq = (c: string) => (limbs ? `ts_u256_cmp(${t}, ${c}) == 0` : `${t} == ${c}`);
      this.lines.splice(pickAt + 1, 0, ...cases.map((c, i) => `${pad}${i ? "else " : ""}if (${eq(c)}) ${pick} = ${i};`));
    }
  }

  protected forLoop(stmt: ts.ForStatement) {
    this.line(`{`);
    this.block(() => {
      const init = stmt.initializer;
      if (init) {
        if (ts.isVariableDeclarationList(init)) this.variable(init);
        else for (const e of commaList(init)) this.expressionStatement(e, false);
      }
      this.loop(stmt.condition, stmt.statement, stmt.incrementor);
    });
    this.line(`}`);
  }

  /**
   * `for (const x of list)` over a Vec or FixedArray: an index loop that binds `x` as `const x = list.get(i)` would,
   * so elements are values (scalars, strings) or references into the data (structs), with the same aliasing rules.
   * As in JS, the length is read again before every step, so a body that pushes or pops sees the new length.
   */
  protected forOf(stmt: ts.ForOfStatement) {
    if (stmt.awaitModifier) this.fail(stmt, "for await is not supported");
    const list = stmt.initializer;
    const d = ts.isVariableDeclarationList(list) && list.declarations.length === 1 ? list.declarations[0] : undefined;
    if (!d || !(list.flags & ts.NodeFlags.Const) || !ts.isIdentifier(d.name) || d.type)
      this.fail(stmt.initializer, "write for (const x of list): one const name, no type annotation");
    if (this.isRemaining(stmt.expression)) this.fail(stmt.expression, "iterate remaining accounts with for (let i = 0n; i < rest.length; i++) and rest.get(i)");
    if (this.checker.getTypeAtLocation(stmt.expression).flags & ts.TypeFlags.StringLike)
      this.fail(stmt.expression, "for … of over a string is not supported: a program handles text as UTF-8 bytes (byteLength(s) gives their count)");
    if (ts.isArrayLiteralExpression(stmt.expression) && this.functionList(stmt.expression)) return this.forOfFunctions(stmt, d!.name as ts.Identifier);
    if (this.treeForOf(stmt, d!)) return;
    // Synthetic `list.length` / `list.get(i)` nodes placed at the loop, so errors and checks point at the source.
    const f = ts.factory;
    const index = `__of${this.temp++}`;
    const place = <T extends ts.Node>(n: T): T => {
      ts.setTextRange(n, stmt.expression);
      (n as { parent?: ts.Node }).parent = stmt;
      return n;
    };
    void place;
    const ci = this.tmp("of_i");
    const label = this.tmp("ts_continue_");
    const release = this.iterationClaims(stmt.statement);
    this.eachElement(stmt.expression, stmt, { index, ci, next: label, alwaysNext: true, atNext: release, body: stmt.statement }, (element) => {
      // The element's declaration: the source's own name (so aliasing checks find its uses) bound to the element.
      const decl = f.createVariableDeclaration(d.name, undefined, undefined, element);
      ts.setTextRange(decl, d);
      (decl as { parent?: ts.Node }).parent = list;
      const declList = { ...list, flags: ts.NodeFlags.Const, declarations: [decl] } as unknown as ts.VariableDeclarationList;
      this.variable(declList);
      this.loops.push(label);
      this.line(`{`);
      this.block(() => this.body(stmt.statement));
      this.line(`}`);
      this.loops.pop();
    });
  }

  /**
   * `for (const e of tree)` / `for (const e of tree.reversed())` over a RedBlackTree: lib-sokoban's in-order
   * iterator (a stack of nodes, left registers down, then the right one), smallest key first or, reversed, largest
   * first. `e` is the node (`e.key`, `e.value`, `e.index`), each read where it lies. The body may change values
   * but not the tree's structure (insert / remove / initialize on it are compile errors, as Rust's borrow forbids).
   */
  protected treeForOf(stmt: ts.ForOfStatement, d: ts.VariableDeclaration): boolean {
    let src = stmt.expression;
    while (ts.isParenthesizedExpression(src)) src = src.expression;
    let reversed = false;
    if (
      ts.isCallExpression(src) &&
      ts.isPropertyAccessExpression(src.expression) &&
      src.expression.name.text === "reversed" &&
      this.treeOf(src.expression.expression)
    ) {
      if (src.arguments.length) this.fail(src, "reversed() takes no arguments");
      reversed = true;
      src = src.expression.expression;
    }
    const tree = this.treeOf(src);
    if (!tree) return false;
    const t = tree.local.c;
    const S = tree.inst.stride;
    const [down, next] = reversed ? ["TS_RBT_RIGHT", "TS_RBT_LEFT"] : ["TS_RBT_LEFT", "TS_RBT_RIGHT"];
    const stack = this.tmp("rbs");
    const sp = this.tmp("rbsp");
    const ptr = this.tmp("rbp");
    const cur = this.tmp("rbc");
    const e = this.tmp("rbe");
    const label = this.tmp("ts_continue_");
    const release = this.iterationClaims(stmt.statement);
    this.line(`{`);
    this.block(() => {
      // The stack is walked with a pointer (no index arithmetic per step).
      this.line(`uint32_t ${stack}[TS_RBT_STACK];`);
      this.line(`uint32_t *${sp} = ${stack};`);
      this.line(`uint32_t ${ptr} = TS_RBT_ROOT(${t}.base);`);
      this.line(`while (1) {`);
      this.block(() => {
        // Each node's index is checked against the capacity once, when the walk steps onto it (the same panic, at the
        // same point, as sokoban's indexing); popping it again reads its registers without a second check.
        this.line(`while (${ptr} != 0) {`);
        this.line(`  if (${sp} == ${stack} + TS_RBT_STACK) ts_rbt_too_deep();`);
        this.line(`  *${sp}++ = ${ptr};`);
        this.line(`  ${ptr} = ((ts_u32_unaligned *)ts_rbt_node(&${t}, ${S}, ${ptr}))[${down}];`);
        this.line(`}`);
        this.line(`if (${sp} == ${stack}) break;`);
        this.line(`uint32_t ${cur} = *--${sp};`);
        this.line(`TsRbtEntry ${e} = {ts_rbt_node_checked(&${t}, ${S}, ${cur}), ${cur}};`);
        // sokoban reads the next pointer when it yields the node, before the caller sees it.
        this.line(`${ptr} = ((ts_u32_unaligned *)${e}.node)[${next}];`);
        this.scopes.at(-1)!.set((d.name as ts.Identifier).text, {
          c: e,
          type: { kind: "rbEntry", inst: tree.inst.key, writable: tree.writable },
          mutable: false,
          paths: [`@${t}[]`],
          decl: d,
        });
        const walking = !this.iteratingTrees.has(t);
        this.iteratingTrees.set(t, { name: src.getText(), acct: tree.local.viewAcct ?? "?" });
        this.loops.push(label);
        try {
          this.line(`{`);
          this.block(() => this.body(stmt.statement));
          this.line(`}`);
        } finally {
          this.loops.pop();
          if (walking) this.iteratingTrees.delete(t);
        }
        this.line(`${label}:;`);
        release();
      });
      this.line(`}`);
    });
    this.line(`}`);
    return true;
  }

  /** The functions a list literal names (`[f, g]`: closures, helpers or choices), or undefined when it holds anything else. */
  protected functionList(list: ts.ArrayLiteralExpression): (Closure | FunctionChoice)[] | undefined {
    if (!list.elements.length) return undefined;
    const fns: (Closure | FunctionChoice)[] = [];
    for (const el of list.elements) {
      if (!ts.isIdentifier(el)) return undefined;
      const l = this.lookup(el.text);
      const f = l?.choice ?? this.functionNamed(el);
      if (!f) return undefined;
      fns.push(f);
    }
    return fns;
  }

  /**
   * `for (const f of [g, h]) …`: unrolled, the body once per function with f bound to it, in order. `continue` goes to
   * the next function, `break` past the last (the copies sit in a do { } while (0)).
   */
  protected forOfFunctions(stmt: ts.ForOfStatement, name: ts.Identifier) {
    const fns = this.functionList(stmt.expression as ts.ArrayLiteralExpression)!;
    this.line(`do {`);
    this.block(() => {
      for (const f of fns) {
        const next = this.tmp("ts_continue_");
        this.line(`{`);
        this.block(() => {
          this.scopes.at(-1)!.set(name.text, "sel" in f ? { c: "", type: BOOL, mutable: false, choice: f } : { c: "", type: BOOL, mutable: false, closure: f });
          this.loops.push(next);
          try {
            this.body(stmt.statement);
          } finally {
            this.loops.pop();
          }
        });
        this.line(`}`);
        this.line(`${next}:;`);
      }
    });
    this.line(`} while (0);`);
  }

  /**
   * `c ? f : h` where both sides name functions (or other choices): the condition is evaluated here, once, into a C bool,
   * and a call later expands only the chosen function. Undefined when the expression is not such a choice.
   */
  protected functionChoice(init: ts.Expression, name: string): FunctionChoice | undefined {
    const strip = (x: ts.Expression): ts.Expression => (ts.isParenthesizedExpression(x) ? strip(x.expression) : x);
    const e = strip(init);
    if (!ts.isConditionalExpression(e)) return undefined;
    const inline = (x: ts.Expression): boolean => ts.isArrowFunction(strip(x)) || ts.isFunctionExpression(strip(x));
    // What a side names, decided from the names alone (nothing is evaluated): a function, a choice, or neither.
    const named = (x: ts.Expression): boolean => {
      const y = strip(x);
      if (ts.isIdentifier(y)) return !!(this.lookup(y.text)?.choice ?? this.functionNamed(y));
      return ts.isConditionalExpression(y) && named(y.whenTrue) && named(y.whenFalse);
    };
    const fnSide = (x: ts.Expression): boolean => {
      const y = strip(x);
      return named(y) || (ts.isConditionalExpression(y) && (fnSide(y.whenTrue) || fnSide(y.whenFalse)));
    };
    if (!fnSide(e.whenTrue) && !fnSide(e.whenFalse)) {
      if (inline(e.whenTrue) && inline(e.whenFalse)) this.fail(e, "declare each function with const first, then choose between them: const g = c ? f : h");
      return undefined; // a choice between values: an ordinary conditional
    }
    if (inline(e.whenTrue) || inline(e.whenFalse)) this.fail(e, "declare each function with const first, then choose between them: const g = c ? f : h");
    if (!named(e)) this.fail(e, "choose between functions on both sides: const g = c ? f : h");
    return this.bindChoice(e, name);
  }

  /**
   * Evaluate a function choice's conditions into C bools, as JS does: the outer one first, an inner one only when its
   * side is taken (`a ? f : b ? g : h` reads b only when a is false). Its sides are known to name functions.
   */
  private bindChoice(e: ts.ConditionalExpression, name: string, guard?: string): FunctionChoice {
    const strip = (x: ts.Expression): ts.Expression => (ts.isParenthesizedExpression(x) ? strip(x.expression) : x);
    const sel = `l_${name}_sel_${this.temp++}`;
    if (guard === undefined) {
      const cond = this.expect(this.expr(e.condition, BOOL), BOOL, e.condition);
      this.line(`bool ${sel} = ${cond.c};`);
    } else {
      this.line(`bool ${sel} = false;`);
      this.line(`if (${guard}) {`);
      this.block(() => {
        const cond = this.expect(this.expr(e.condition, BOOL), BOOL, e.condition);
        this.line(`${sel} = ${cond.c};`);
      });
      this.line(`}`);
    }
    const within = (taken: string) => (guard === undefined ? taken : `(${guard}) && ${taken}`);
    const side = (x: ts.Expression, taken: string): Closure | FunctionChoice => {
      const y = strip(x);
      if (ts.isIdentifier(y)) return (this.lookup(y.text)?.choice ?? this.functionNamed(y))!;
      return this.bindChoice(y as ts.ConditionalExpression, name, within(taken));
    };
    return { sel, whenTrue: side(e.whenTrue, sel), whenFalse: side(e.whenFalse, `!${sel}`) };
  }

  /** A call of a function chosen at run time: an if / else, each side expanding its function with the same arguments. */
  protected callChoice(choice: FunctionChoice, args: readonly ts.Expression[], node: ts.Node): Value | undefined {
    const t = this.tmp("chosen");
    const declAt = this.lines.length;
    this.line(`/* ${t} */`);
    let type: ValueType | undefined;
    let anyValue = false;
    const branch = (f: Closure | FunctionChoice) => {
      const v = "sel" in f ? this.callChoice(f, args, node) : this.expandClosure(f, args, node);
      if (!v) return;
      anyValue = true;
      if (!type) type = v.type;
      const w = this.ownedString(this.expect(v, type, node));
      this.line(w.type.kind === "pubkey" ? `${t} = *(${w.c});` : `${t} = ${w.c};`);
    };
    this.line(`if (${choice.sel}) {`);
    this.block(() => branch(choice.whenTrue));
    this.line(`} else {`);
    this.block(() => branch(choice.whenFalse));
    this.line(`}`);
    if (!anyValue || !type) return undefined;
    const vt: ValueType = type;
    if (vt.kind === "account" || vt.kind === "remaining" || vt.kind === "structRef" || vt.kind === "vecArg")
      this.fail(node, "functions chosen at run time return plain values (integers, booleans, Pubkeys, strings, options)");
    this.lines[declAt] = this.lines[declAt]!.replace(`/* ${t} */`, `${vt.kind === "pubkey" ? "SolPubkey" : valueC(vt)} ${t};`);
    return vt.kind === "pubkey" ? { c: `(&${t})`, type: vt } : { c: t, type: vt };
  }

  /** The function an identifier names (a closure, a local function or a helper), as something to expand; else undefined. */
  protected functionNamed(id: ts.Identifier): Closure | undefined {
    const l = this.lookup(id.text);
    if (l) return l.closure;
    const name = calleeName(id, this.model.helperDecls, this.checker);
    const h = name ? (this.model.helpers.get(name) ?? this.model.generics.get(name)) : undefined;
    return h ? { node: h.node, name: h.display, scopes: [], env: this.noEnv(), imports: h.imports } : undefined;
  }

  /** `xs.map(…)` / `xs.filter(…)` (or a chain of them): a list built element by element, not stored anywhere yet. */
  protected isPipeline(e: ts.Expression): e is ts.CallExpression {
    return ts.isCallExpression(e) && ts.isPropertyAccessExpression(e.expression) && (e.expression.name.text === "map" || e.expression.name.text === "filter");
  }

  /** The list under a chain of map / filter calls, and the calls in the order they run. */
  protected pipelineStages(e: ts.Expression) {
    const stages: { kind: "map" | "filter"; fn: ts.ArrowFunction | ts.FunctionExpression }[] = [];
    let base = e;
    while (this.isPipeline(base)) {
      const access = base.expression as ts.PropertyAccessExpression;
      const kind = access.name.text as "map" | "filter";
      if (base.arguments.length !== 1) this.fail(base, `${kind}() takes one argument: the callback`);
      const fn = base.arguments[0]!;
      if (!ts.isArrowFunction(fn) && !ts.isFunctionExpression(fn)) this.fail(fn, `pass ${kind} an arrow function written here: xs.${kind}((x) => …)`);
      if (fn.parameters.length > 2) this.fail(fn.parameters[2]!, `${kind}'s callback takes the element and its index`);
      stages.unshift({ kind, fn });
      base = access.expression;
    }
    if (stages.length) {
      const l = ts.isIdentifier(base) ? this.lookup(base.text) : undefined;
      if (!(l?.type.kind === "vecArg" || l?.type.kind === "array" || this.peekArray(base) || this.isVecArgView(base) || this.isInlineArray(base)))
        this.fail(base, "map and filter work on a Vec, FixedArray or FixedVec");
    }
    return { base, stages };
  }

  /** List bases already made into locals (see holdList), so a list method and the loop under it make them once. */
  protected heldLists = new Map<ts.Node, ts.Identifier>();

  /**
   * A list written inline that must be made before it is read: `fixedArray<T, N>(fill)` (a local array, filled once)
   * or a slice of a Vec argument or the instruction data (a view, range-checked once). Made here, in a local named by
   * a synthetic identifier the loop reads; undefined for any other list (read in place).
   */
  protected holdList(base: ts.Expression): ts.Identifier | undefined {
    const held = this.heldLists.get(base);
    if (held) return held;
    let made: Local | undefined;
    if (this.isInlineArray(base)) {
      let call = base;
      while (ts.isParenthesizedExpression(call)) call = call.expression;
      const c = this.tmp("fa");
      made = { c, type: this.localArray(call as ts.CallExpression, c), mutable: false };
    } else if (!ts.isIdentifier(base) && this.isVecArgView(base)) {
      const v = this.vecArgView(base)!;
      made = { c: v.c, type: v.type, mutable: false };
    }
    if (!made) return undefined;
    const id = ts.factory.createIdentifier(`__hl${this.temp++}`);
    ts.setTextRange(id, base);
    (id as { parent?: ts.Node }).parent = base.parent;
    this.scopes.at(-1)!.set(id.text, made);
    return id;
  }

  /** The type of an inline `fixedArray<T, N>(fill)` from its type arguments, without emitting code. */
  protected inlineArrayType(e: ts.Expression): (FieldType & { kind: "array" }) | undefined {
    while (ts.isParenthesizedExpression(e)) e = e.expression;
    if (!this.isInlineArray(e)) return undefined;
    const [elemNode, lenNode] = (e as ts.CallExpression).typeArguments ?? [];
    const elem = elemNode && this.localElem(elemNode);
    const len = lenNode && ts.isLiteralTypeNode(lenNode) && ts.isNumericLiteral(lenNode.literal) ? Number(lenNode.literal.text) : NaN;
    return elem && Number.isInteger(len) ? { kind: "array", elem, len } : undefined;
  }

  /**
   * Run `body` for each element of a list, or of a chain of `map` / `filter` calls on one (`xs.filter(f).map(g)`):
   * one index loop over the list (its length read every step, as `for … of`), each callback expanded in it. A
   * filter skips to the next element, a map binds its result, so a chain builds no list. `body` gets the element (as
   * `list.get(i)` gives it, structs by reference, or the mapped value) and its index in the chain's output (after a
   * filter, the count of elements it let through, as JS gives callbacks).
   */
  protected eachElement(
    list: ts.Expression,
    at: ts.Node,
    names: { index: string; ci: string; next?: string; alwaysNext?: boolean; atNext?: () => void; body?: ts.Node },
    body: (element: ts.Expression, index: ts.Expression) => void,
  ): void {
    const stagesOf = this.pipelineStages(list);
    const { stages } = stagesOf;
    // An inline fixedArray(…) or a slice of a Vec argument / the instruction data: made once, before the loop.
    const base: ts.Expression = this.holdList(stagesOf.base) ?? stagesOf.base;
    // A BigVec slice is lowered (and range-checked) once, here; the loop reads its length and elements from that.
    const sliced =
      ts.isCallExpression(base) && ts.isPropertyAccessExpression(base.expression) && base.expression.name.text === "slice" ? this.ref(base) : undefined;
    if (sliced?.vec?.slice) this.sliceViews.set(base, sliced);
    try {
      // A BigVec runs to the size of its account (20,000 validators): its loops get a C function of their own.
      const big = (sliced ?? this.probe(() => this.ref(base)))?.vec?.big !== undefined;
      if (!big || !this.outlinedLoop(names.body, () => this.eachElementLoop(base, stages, at, names, body)))
        this.eachElementLoop(base, stages, at, names, body);
    } finally {
      this.sliceViews.delete(base);
    }
  }

  private eachElementLoop(
    base: ts.Expression,
    stages: ReturnType<StatementEmitter["pipelineStages"]>["stages"],
    at: ts.Node,
    names: { index: string; ci: string; next?: string; alwaysNext?: boolean; atNext?: () => void; body?: ts.Node },
    body: (element: ts.Expression, index: ts.Expression) => void,
  ): void {
    const f = ts.factory;
    const place = <T extends ts.Node>(n: T): T => {
      ts.setTextRange(n, at);
      (n as { parent?: ts.Node }).parent = at;
      return n;
    };
    const { index, ci } = names;
    const indexId = place(f.createIdentifier(index));
    const length = place(f.createPropertyAccessExpression(base, "length"));
    const get = place(f.createCallExpression(place(f.createPropertyAccessExpression(base, "get")), undefined, [indexId]));
    const next = names.next ?? (stages.some((s) => s.kind === "filter") ? this.tmp("ts_next_") : undefined);
    this.line(`{`);
    this.block(() => {
      this.line(`uint64_t ${ci} = 0;`);
      this.scopes.at(-1)!.set(index, { c: ci, type: U64, mutable: false });
      const counters = stages
        .filter((st) => st.kind === "filter")
        .map(() => {
          const k = this.tmp("lm_k");
          this.line(`uint64_t ${k} = 0;`);
          return k;
        });
      this.line(`while (1) {`);
      this.block(() => {
        const n = this.expect(this.expr(length, U64), U64, base);
        this.line(`if (!(${ci} < ${n.c})) break;`);
        let element: ts.Expression = get;
        let idx: ts.Expression = indexId;
        let k = 0;
        for (const st of stages) {
          if (st.kind === "map") {
            const ret = st.fn.body && !ts.isBlock(st.fn.body) ? st.fn.body : undefined;
            const bare = ret && ts.isParenthesizedExpression(ret) ? ret.expression : ret;
            if (bare && ts.isObjectLiteralExpression(bare)) {
              // A map to structs inside a chain: each element built in a struct of its own, which the next stage reads.
              const sname = st.fn.type ? structNameOf(st.fn.type, this.scope) : undefined;
              const S = sname ? this.model.structs.get(sname) : undefined;
              if (!S)
                this.fail(
                  st.fn,
                  "name the struct the callback builds: xs.map((x): MyStruct => ({ … })) (or store the list: const ys: FixedVec<MyStruct, N> = xs.map(…))",
                );
              if (S.size === undefined || S.vec) this.fail(st.fn, `${S.name} has variable-size fields and cannot be built in a chain`);
              const closure: Closure = { node: st.fn, name: "map's callback", scopes: [...this.scopes], env: this.envNow(), imports: this.scope.imports };
              const sc = this.tmp("lm_s");
              this.line(`TSS_${S.name} ${sc}__v;`);
              this.line(`TS_ZERO_LOCAL(&${sc}__v, sizeof(${sc}__v));`);
              this.expandClosure(closure, [element, idx].slice(0, st.fn.parameters.length), st.fn, {
                lv: `${sc}__v`,
                type: { kind: "struct", name: S.name },
                writable: true,
              });
              this.line(`TSS_${S.name} *${sc} = &${sc}__v;`);
              const id = `__ls${this.temp++}`;
              this.scopes
                .at(-1)!
                .set(id, { c: sc, type: { kind: "structRef", struct: S.name, writable: true }, mutable: false, paths: [`@${sc}`], owned: true });
              element = place(f.createIdentifier(id));
              continue;
            }
          }
          const closure: Closure = { node: st.fn, name: `${st.kind}'s callback`, scopes: [...this.scopes], env: this.envNow(), imports: this.scope.imports };
          const v = this.expandClosure(closure, [element, idx].slice(0, st.fn.parameters.length), st.fn);
          if (st.kind === "filter") {
            if (!v) this.fail(st.fn, "filter's callback returns a boolean");
            const b = this.expect(v, BOOL, st.fn);
            this.line(`if (!(${b.c})) goto ${next};`);
            const id = `__lk${this.temp++}`;
            const ic = this.tmp("lm_ki");
            this.line(`uint64_t ${ic} = ${counters[k++]}++;`);
            this.scopes.at(-1)!.set(id, { c: ic, type: U64, mutable: false });
            idx = place(f.createIdentifier(id));
          } else {
            if (!v) this.fail(st.fn, "map's callback returns the new element");
            const mv = v.literal !== undefined ? this.literal(v.literal, U64, st.fn) : v;
            if (!["int", "bool", "pubkey", "enum"].includes(mv.type.kind))
              this.fail(st.fn, `map's callback returns integers, booleans, Pubkeys or enums (the new list's elements), not ${typeName(mv.type)}`);
            const id = `__lv${this.temp++}`;
            const mc = this.tmp("lm_v");
            this.line(mv.type.kind === "pubkey" ? `SolPubkey ${mc} = *(${mv.c});` : `${valueC(mv.type)} ${mc} = ${mv.c};`);
            this.scopes.at(-1)!.set(id, { c: mc, type: mv.type, mutable: false });
            element = place(f.createIdentifier(id));
          }
        }
        body(element, idx);
        if (next && (names.alwaysNext || counters.length)) this.line(`${next}:;`);
        names.atNext?.();
        this.line(`${ci}++;`);
      });
      this.line(`}`);
    });
    this.line(`}`);
  }

  /**
   * Run `emit` (a loop) as a C function of its own, called here: `TS_TRY(fn__loopN(params, …))`. SBF has ten
   * registers, four of them kept across calls; a loop inside a large function shares them with every value the
   * function holds across it, and clang spills the loop's own (the stake pool's pass over 20,000 validators paid a
   * reload and a store per entry). A function of its own has them all. It gets the caller's variables the loop uses:
   * by value when the loop only reads them, else through a pointer, copied in and back out when it is done (a failure
   * returns at once, as it would here). False, with nothing emitted, when the loop cannot move: its body returns from
   * the function, declares an account (create), or uses a variable of the caller that is not one of its locals or
   * parameters (a claim slot, a list held in place); it then stays where it is.
   */
  protected outlinedLoop(body: ts.Node | undefined, emit: () => void): boolean {
    const returns = (n: ts.Node): boolean => ts.isReturnStatement(n) || (!ts.isFunctionLike(n) && !ts.isClassLike(n) && (ts.forEachChild(n, returns) ?? false));
    if (body && returns(body)) return false;
    // `break outer` / `continue outer` to a statement around the loop jumps within this function.
    const jumpsOut = (n: ts.Node): boolean =>
      ((ts.isBreakStatement(n) || ts.isContinueStatement(n)) && !!n.label && this.labels.some((l) => l.name === n.label!.text)) ||
      (!ts.isFunctionLike(n) && (ts.forEachChild(n, jumpsOut) ?? false));
    if (body && jumpsOut(body)) return false;
    // The variables visible here, by C name (innermost first, as lookup finds them).
    const visible = new Map<string, Local>();
    for (const scope of [...[...this.scopes].reverse(), this.args]) for (const l of scope.values()) if (!visible.has(l.c)) visible.set(l.c, l);
    const saved = {
      lines: this.lines,
      hoisted: this.hoisted,
      indent: this.indent,
      temp: this.temp,
      diagnostics: this.reporter.diagnostics.length,
      outlined: this.outlinedLoops.length,
      seedArrays: new Map(this.seedArrays),
      state: () => JSON.stringify([[...this.created], [...this.pendingInit], [...this.bumps]]),
    };
    const state = saved.state();
    this.lines = [];
    this.hoisted = [];
    this.indent = 1;
    let lines: string[];
    let hoisted: string[];
    try {
      emit();
    } finally {
      lines = this.lines;
      hoisted = this.hoisted;
      this.lines = saved.lines;
      this.hoisted = saved.hoisted;
      this.indent = saved.indent;
      // Seed arrays the loop declared live in its function (their positions are in its lines).
      this.seedArrays.clear();
      saved.seedArrays.forEach((v, k) => this.seedArrays.set(k, v));
    }
    const plan = saved.state() === state ? this.outlinedParams([...hoisted, ...lines].join("\n"), visible) : undefined;
    if (!plan) {
      this.temp = saved.temp;
      this.reporter.diagnostics.length = saved.diagnostics;
      this.outlinedLoops.length = saved.outlined;
      return false;
    }
    // Heap buffers taken on first use stay declared in the caller, which passes each in by pointer: declared in the
    // loop's function, every call of it would take a new one (an emit or a helper's argument copy in a loop run many
    // times would exhaust the heap).
    const lazy = hoisted.filter((l) => this.lazyHoists.has(l));
    for (const l of lazy) {
      const { name: buffer, decl } = this.lazyHoists.get(l)!;
      this.hoisted.push(l);
      plan.params.push(decl(`*cp_${buffer}`));
      plan.args.push(`&${buffer}`);
      plan.copyIn.push(`  ${decl(buffer)} = *cp_${buffer};`);
      plan.copyOut.push(`  *cp_${buffer} = ${buffer};`);
    }
    hoisted = hoisted.filter((l) => !lazy.includes(l));
    const name = `${this.helper ? `fn_${this.helper.name}` : `ix_${this.ix!.name}`}__loop${this.outlinedLoops.length}`;
    this.outlinedLoops.push(
      [
        `static __attribute__((noinline)) uint64_t ${name}(${["TsParams *params", ...plan.params].join(", ")}) {`,
        ...plan.copyIn,
        ...hoisted,
        ...lines,
        ...plan.copyOut,
        `  return SUCCESS;`,
        `}`,
        ``,
      ].join("\n"),
    );
    this.line(`TS_TRY(${name}(${["params", ...plan.args].join(", ")}));`);
    return true;
  }

  /**
   * The parameters a loop moved out of this function takes for the caller's variables its C uses, or undefined when
   * it uses one that cannot be passed (or that is not a local or parameter at all).
   */
  private outlinedParams(c: string, visible: Map<string, Local>): { params: string[]; args: string[]; copyIn: string[]; copyOut: string[] } | undefined {
    const toks = cTokens(c);
    const own = declaredNames(toks);
    const signature = this.helper ? parameterDecls(helperSignature(this.helper, this.stack.noinline)) : new Map<string, string>();
    const out = { params: [] as string[], args: [] as string[], copyIn: [] as string[], copyOut: [] as string[] };
    for (const n of [...usedNames(toks)].sort()) {
      if (own.has(n) || n === "params" || isGlobalName(n)) continue;
      const param = signature.get(n);
      if (param) {
        out.params.push(param);
        out.args.push(n);
        continue;
      }
      if (this.ix && n.startsWith("a_") && this.accounts.has(n.slice(2))) {
        out.params.push(`TsAccount *${n}`);
        out.args.push(n);
        continue;
      }
      const l = visible.get(n);
      if (!l || l.closure || l.choice) return undefined;
      const t = l.type;
      if (
        t.kind === "array" ||
        t.kind === "vec" ||
        t.kind === "remaining" ||
        t.kind === "arrayArg" ||
        t.kind === "optionArg" ||
        t.kind === "signerSeeds" ||
        t.kind === "dataEnumArg"
      )
        return undefined;
      const ct = t.kind === "pubkey" ? (l.ptr ? "const SolPubkey *" : "SolPubkey") : valueC(t);
      const decl = (name: string) => (ct.endsWith("*") ? `${ct}${name}` : `${ct} ${name}`);
      if (!l.mutable && (ct.endsWith("*") || t.kind === "int" || t.kind === "bool" || t.kind === "enum")) {
        out.params.push(decl(n));
        out.args.push(n);
        continue;
      }
      out.params.push(decl(`*cp_${n}`));
      out.args.push(`&${n}`);
      out.copyIn.push(`  ${decl(n)} = *cp_${n};`);
      if (l.mutable) out.copyOut.push(`  *cp_${n} = ${n};`);
    }
    return out;
  }

  /**
   * `const ys = xs.map(…)` / `xs.filter(…)`: the chain's elements in a local FixedVec, as big as the list it starts
   * from (a FixedArray's length, a FixedVec's capacity) or as annotated (`const ys: FixedVec<u64, 16> = …`, needed
   * when it starts from a Vec). It lives on the stack, so it holds at most 2 KiB; one more element than it holds aborts.
   */
  protected localList(d: ts.VariableDeclaration, init: ts.CallExpression, c: string): FieldType & { kind: "vec"; cap: number } {
    const { base, stages } = this.pipelineStages(init);
    let cap: number | undefined;
    let annotatedElem: FieldType | undefined;
    if (d.type) {
      const t = d.type;
      const args = ts.isTypeReferenceNode(t) ? (t.typeArguments ?? []) : [];
      const n = args[1] && ts.isLiteralTypeNode(args[1]) && ts.isNumericLiteral(args[1].literal) ? Number(args[1].literal.text) : NaN;
      const elemNode = args[0];
      const sn = elemNode && structNameOf(elemNode, this.scope);
      const fs = elemNode && typesolName(elemNode, this.scope.imports) === "FixedString" ? (elemNode as ts.TypeReferenceNode).typeArguments?.[0] : undefined;
      const fcap = fs && ts.isLiteralTypeNode(fs) && ts.isNumericLiteral(fs.literal) ? Number(fs.literal.text) : NaN;
      if (Number.isInteger(fcap) && fcap >= 1) this.model.fstrings.add(fcap);
      annotatedElem = elemNode
        ? (resolveScalarType(elemNode, this.scope) ??
          (sn && this.model.structs.has(sn) ? { kind: "struct", name: sn } : Number.isInteger(fcap) && fcap >= 1 ? { kind: "fstring", cap: fcap } : undefined))
        : undefined;
      if (!ts.isTypeReferenceNode(t) || typesolName(t, this.scope.imports) !== "FixedVec" || !annotatedElem || !Number.isInteger(n) || n < 1)
        this.fail(t, "annotate the new list as FixedVec<T, N> (N a literal)");
      cap = n;
    } else if (this.inlineArrayType(base)) cap = this.inlineArrayType(base)!.len;
    else {
      if (this.isVecArgView(base)) this.fail(init, "this list has no fixed size: annotate the new one with its capacity, const ys: FixedVec<T, N> = …");
      const r = this.reporter.guard(() => this.ref(base));
      const l = ts.isIdentifier(base) ? this.lookup(base.text) : undefined;
      if (r?.type.kind === "array") cap = r.type.len;
      else if (r?.type.kind === "vec" && r.type.cap !== undefined) cap = r.type.cap;
      if (cap === undefined || l?.type.kind === "vecArg")
        this.fail(init, "this list has no fixed size: annotate the new one with its capacity, const ys: FixedVec<T, N> = …");
    }
    // The element type: the last map's result, else the list's own elements (known once the loop is emitted).
    const declAt = this.lines.length;
    this.line(`/* ${c} */`);
    let elem: FieldType | undefined = stages.some((st) => st.kind === "map") ? undefined : this.listElem(base);
    const cap0 = cap!;
    // A last map to structs or FixedStrings (annotated) writes each result straight into its slot.
    const last = stages.at(-1);
    if (last?.kind === "map" && annotatedElem && !isScalar(annotatedElem)) {
      const target = annotatedElem;
      const inner = (init.expression as ts.PropertyAccessExpression).expression;
      this.eachElement(inner, init, { index: `__ml${this.temp++}`, ci: this.tmp("ml_i") }, (element, index) => {
        this.line(`if (${c}.len >= ${cap0}) TS_FAIL(TS_ERR_INDEX, "TypeSOL: the new list is full");`);
        const closure: Closure = { node: last.fn, name: "map's callback", scopes: [...this.scopes], env: this.envNow(), imports: this.scope.imports };
        this.expandClosure(closure, [element, index].slice(0, last.fn.parameters.length), last.fn, {
          lv: `${c}.items[${c}.len]`,
          type: target,
          writable: true,
        });
        this.line(`${c}.len++;`);
      });
      elem = target;
    } else
      this.eachElement(init, init, { index: `__ml${this.temp++}`, ci: this.tmp("ml_i") }, (element) => {
        if (!elem) {
          const v = this.expr(element);
          elem = v.type as FieldType;
        }
        const target = annotatedElem ?? elem;
        const sub = { lv: `${c}.items[${c}.len]`, type: target, writable: true };
        this.line(`if (${c}.len >= ${cap0}) TS_FAIL(TS_ERR_INDEX, "TypeSOL: the new list is full");`);
        const vt = this.storageValueType(target);
        if (vt) this.line(this.writeStorage(sub, this.ownedString(this.expect(this.expr(element, vt), vt, element)).c) + ";");
        else this.writeAggregate(sub, element);
        this.line(`${c}.len++;`);
      });
    const t = { kind: "vec", elem: annotatedElem ?? elem!, cap: cap0 } as FieldType & { kind: "vec"; cap: number };
    this.checkLocalListSize(t, init, "the new list");
    this.model.localVecs.set(fixedVecC(t), t);
    const pad = "  ".repeat(this.indent);
    this.lines[declAt] = `${pad}${fixedVecC(t)} ${c};\n${pad}ts_memzero_bulk(&${c}, sizeof(${c}));`;
    return t;
  }
  /** The element type of a Vec, FixedArray, FixedVec or Vec argument. */
  protected listElem(list: ts.Expression): FieldType {
    const inline = this.inlineArrayType(list);
    if (inline) return inline.elem;
    // A slice of a Vec argument or the instruction data: the elements of the list it slices.
    let root = list;
    for (;;) {
      if (ts.isParenthesizedExpression(root)) root = root.expression;
      else if (ts.isCallExpression(root) && ts.isPropertyAccessExpression(root.expression) && root.expression.name.text === "slice" && this.isVecArgView(root))
        root = root.expression.expression;
      else break;
    }
    const l = ts.isIdentifier(root) ? this.lookup(root.text) : undefined;
    if (l?.type.kind === "vecArg") return l.type.elem;
    const r = this.ref(list);
    if (r && (r.type.kind === "array" || r.type.kind === "vec")) return r.type.elem;
    this.fail(list, "expected a Vec, FixedArray or FixedVec");
  }

  /** Whether `e` is the remaining accounts (or a const bound to them). */
  protected isRemaining(e: ts.Expression): boolean {
    if (ts.isCallExpression(e) && this.exportName(e.expression) === "remainingAccounts") return true;
    return ts.isIdentifier(e) && this.lookup(e.text)?.type.kind === "remaining";
  }

  /**
   * `while (1) { cond; if (!cond) break; body; continue_label: step }`. The condition is lowered
   * inside the loop so its checked-arithmetic temporaries are recomputed every iteration.
   */
  protected loop(cond: ts.Expression | undefined, body: ts.Statement, step: ts.Expression | undefined) {
    const label = this.tmp("ts_continue_");
    this.line(`while (1) {`);
    this.block(() => {
      if (cond) {
        const c = this.expect(this.expr(cond, BOOL), BOOL, cond);
        this.line(`if (!${c.c}) break;`);
      }
      const release = this.iterationClaims(body);
      this.loops.push(label);
      this.line(`{`);
      this.block(() => this.body(body));
      this.line(`}`);
      this.loops.pop();
      this.line(`${label}:;`);
      release();
      // `i++, j--`: each update in order, all after the `continue` label.
      if (step) for (const e of commaList(step)) this.expressionStatement(e, false);
    });
    this.line(`}`);
  }

  /**
   * Expand a closure where it is called: the arguments are evaluated here, in order, into the parameters (scalars,
   * Pubkeys and strings by value, structs by reference, as JS passes objects); the body then runs with the names it
   * was declared with, so a block around the call that declares the same name does not change what it reads, and
   * writes to captured `let`s are seen by the enclosing function. Returns the result (undefined for no value).
   */
  /**
   * An `Inout<T>` parameter of a function expanded where it is called: a pointer to the caller's place (a struct,
   * FixedArray or FixedVec), which must be writable, bound as a reference local.
   */
  protected inoutBinding(p: ts.ParameterDeclaration, arg: ts.Expression, calleeScope: TypeScope, fnName: string): Local {
    const inner = (p.type as ts.TypeReferenceNode).typeArguments?.[0];
    if (!inner || (p.type as ts.TypeReferenceNode).typeArguments!.length !== 1)
      this.fail(p.type!, "Inout<T> takes one type: a struct, FixedArray<T, N> or FixedVec<T, N>");
    const saved = this.scope;
    this.scope = calleeScope;
    let list: ReturnType<typeof this.listAnnotation>;
    let struct: string | undefined;
    try {
      list = this.listAnnotation(inner);
      const sn = list ? undefined : structNameOf(inner, calleeScope);
      struct = sn && this.model.structs.has(sn) ? sn : undefined;
    } finally {
      this.scope = saved;
    }
    const name = (p.name as ts.Identifier).text;
    const c2 = `l_${name}_${this.temp++}`;
    const extra = { paths: this.pathsOf(arg), decl: p, ...(this.throughMovableList(arg) ? { movable: true } : {}) };
    if (struct) {
      const place = this.structPlace(arg);
      if (!place || place.struct !== struct)
        this.fail(arg, `${fnName}() takes ${name} as Inout<${struct}>: pass a ${struct} place of yours (a local, a field, a list element)`);
      if (!place.writable) this.fail(arg, `${fnName}() changes ${name} (Inout), and this place is read-only`);
      this.line(`TSS_${struct} *${c2} = ${place.ptr};`);
      return { c: c2, type: { kind: "structRef", struct, writable: true }, mutable: false, ...extra };
    }
    if (!list) this.fail(inner, `Inout<${inner.getText()}>: Inout<T> takes a struct of fixed size, a FixedArray<T, N> or a FixedVec<T, N>`);
    const r = this.ref(arg);
    if (!r || !sameType(r.type, list)) this.fail(arg, `${fnName}() takes ${name} as Inout<${typeName(list)}>: pass a ${typeName(list)} of yours`);
    if (!r.writable) this.fail(arg, `${fnName}() changes ${name} (Inout): ${this.readOnly(r)}`);
    if (list.kind === "vec") {
      this.model.localVecs.set(fixedVecC(list), list);
      this.line(`${fixedVecC(list)} *${c2} = &${r.lv};`);
    } else this.line(`${storageDecl(list, `(*${c2})`)} = &${r.lv};`);
    return { c: `(*${c2})`, type: list, mutable: false, ...extra };
  }

  protected expandClosure(c: Closure, args: readonly ts.Expression[], node: ts.Node, into?: Ref): Value | undefined {
    const fn = c.node;
    if (this.inlining.has(fn)) this.fail(node, `${c.name} calls itself: closures cannot be recursive`);
    // Its types are written in its own file: they mean what that file's imports say (the arguments are the caller's).
    const calleeScope = c.imports === this.scope.imports ? this.scope : { ...this.scope, imports: c.imports };
    if (args.length !== fn.parameters.length) this.fail(node, `${c.name}() takes ${fn.parameters.length} argument(s)`);
    const params = new Map<string, Local>();
    // Account parameters (of a helper expanded here) name the caller's accounts while the body runs.
    const aliases = new Map<string, AccountParam>();
    fn.parameters.forEach((p, i) => {
      if (!ts.isIdentifier(p.name) || p.initializer || p.dotDotDotToken) this.fail(p, "closure parameters are plain names");
      const arg = args[i]!;
      const name = p.name.text;
      // A function parameter (of a helper expanded here): the function given, expanded where the body calls it.
      if (p.type && ts.isFunctionTypeNode(p.type)) {
        params.set(name, { c: "", type: BOOL, mutable: false, closure: this.closureOf(arg) });
        return;
      }
      // `Inout<T>` (a helper expanded here because it was given a closure): the caller's place, by reference.
      if (p.type && typesolName(p.type, calleeScope.imports) === "Inout") {
        params.set(name, this.inoutBinding(p, arg, calleeScope, c.name));
        return;
      }
      const passed = ts.isIdentifier(arg) && this.lookup(arg.text) ? undefined : this.accountAt(arg);
      if (p.type && passed && !resolveValueType(p.type, calleeScope)) {
        aliases.set(name, passed);
        return;
      }
      const c2 = `l_${name}_${this.temp++}`;
      const annotated = p.type ? resolveValueType(p.type, calleeScope) : undefined;
      if (!annotated && this.looksLikeStructPlace(arg)) {
        const place = this.structPlace(arg)!;
        this.line(`TSS_${place.struct} *${c2} = ${place.ptr};`);
        params.set(name, {
          c: c2,
          type: { kind: "structRef", struct: place.struct, writable: place.writable },
          mutable: false,
          paths: this.pathsOf(arg),
          ...(this.throughMovableList(arg) ? { movable: true } : {}),
          decl: p,
        });
        return;
      }
      let v = this.expr(arg, annotated);
      if (v.isNull && !annotated) this.fail(arg, "give the parameter a type to pass null");
      if (v.literal !== undefined && !annotated) v = this.literal(v.literal, U64, arg);
      const type = annotated ?? v.type;
      v = this.expect(v, type, arg);
      if (type.kind === "pubkey") this.line(`SolPubkey ${c2} = *(${v.c});`);
      else this.line(`${valueC(type)}${type.kind === "account" ? "" : " "}${c2} = ${this.ownedString(v).c};`);
      params.set(name, { c: c2, type, mutable: true });
    });
    const declared = fn.type && fn.type.kind !== ts.SyntaxKind.VoidKeyword ? resolveValueType(fn.type, calleeScope) : undefined;
    if (fn.type && fn.type.kind !== ts.SyntaxKind.VoidKeyword && !declared && !into)
      this.fail(fn.type, "closures return integers, booleans, Pubkeys, strings, enums or Options");
    const frame = {
      label: this.tmp("ts_ret_"),
      result: this.tmp("ret"),
      type: declared,
      declAt: this.lines.length,
      pad: "  ".repeat(this.indent),
      node: fn,
      into,
    };
    this.line(declared ? `${declared.kind === "pubkey" ? "SolPubkey" : valueC(declared)} ${frame.result};` : `/* ${frame.result} */`);
    // The body names what it could where it was written: a closure the caller's arguments and accounts, a helper
    // only its own parameters (its account parameters name the caller's accounts) and the module.
    const swap = <K, V>(m: Map<K, V>, to: Map<K, V>) => {
      const before = new Map(m);
      m.clear();
      for (const [k, v] of to) m.set(k, v);
      return before;
    };
    const bodyAccounts = new Map(c.env.accounts);
    for (const [n, a] of aliases) bodyAccounts.set(n, a);
    // Accounts are found by name before locals: a parameter named like one the body can see would read the account.
    for (const n of params.keys())
      if (bodyAccounts.has(n))
        this.fail(fn.parameters.find((p) => ts.isIdentifier(p.name) && p.name.text === n) ?? node, `"${n}" shadows the account "${n}"; use another name`);
    const saved = {
      scope: this.scope,
      scopes: this.scopes,
      loops: this.loops.splice(0),
      labels: this.labels.splice(0),
      args: swap(this.args, c.env.args),
      accounts: swap(this.accounts, bodyAccounts),
    };
    this.scopes = [...c.scopes, params];
    this.scope = calleeScope;
    this.inlining.add(fn);
    this.inlineFrames.push(frame);
    try {
      this.line(`{`);
      this.block(() => {
        const body = fn.body;
        if (!body) this.fail(fn, `${c.name} has no body`);
        if (ts.isBlock(body)) body.statements.forEach((s) => this.reporter.guard(() => this.statement(s)));
        else {
          // An expression body: its value is the result (a call may have none).
          const ret = ts.factory.createReturnStatement(body);
          ts.setTextRange(ret, body);
          (ret as { parent?: ts.Node }).parent = fn;
          if (ts.isCallExpression(body) && !frame.type && !into) {
            const v = this.call(body, false);
            if (v) this.closureResult(v, body, frame);
          } else this.closureReturn(ret, frame);
        }
      });
      this.line(`}`);
      this.line(`${frame.label}:;`);
    } finally {
      this.inlineFrames.pop();
      this.inlining.delete(fn);
      swap(this.args, saved.args);
      swap(this.accounts, saved.accounts);
      this.scopes = saved.scopes;
      this.scope = saved.scope;
      this.loops.push(...saved.loops);
      this.labels.push(...saved.labels);
    }
    if (!frame.type) {
      if (this.lines[frame.declAt]!.includes(`/* ${frame.result} */`)) this.lines[frame.declAt] = "";
      return undefined;
    }
    return frame.type.kind === "pubkey" ? { c: `(&${frame.result})`, type: frame.type } : { c: frame.result, type: frame.type };
  }

  /**
   * `xs.forEach / some / every / find / findIndex / reduce / includes / indexOf` on a Vec, FixedArray, FixedVec or Vec
   * argument: an index loop (the length read each step, as `for … of`), the callback (an arrow written at the call)
   * expanded with each element as `xs.get(i)` gives it (structs by reference) and, if it takes one, the index.
   * `find` gives an Option of the element (scalar elements), `findIndex` / `indexOf` an i64 (-1 when absent).
   */
  protected listMethod(node: ts.CallExpression, method: string): Value | undefined {
    // A list written inline is made first, as JS evaluates the receiver before the arguments (reduce's initial value).
    const base = this.pipelineStages((node.expression as ts.PropertyAccessExpression).expression).base;
    const held = this.holdList(base);
    if (!held) return this.listMethodLoop(node, method);
    this.heldLists.set(base, held);
    try {
      return this.listMethodLoop(node, method);
    } finally {
      this.heldLists.delete(base);
    }
  }

  private listMethodLoop(node: ts.CallExpression, method: string): Value | undefined {
    const access = node.expression as ts.PropertyAccessExpression;
    const list = access.expression;
    const args = node.arguments;
    const f = ts.factory;
    const place = <T extends ts.Node>(n: T): T => {
      ts.setTextRange(n, node);
      (n as { parent?: ts.Node }).parent = node;
      return n;
    };
    const valueForm = method === "includes" || method === "indexOf";
    if (args.length !== (method === "reduce" ? 2 : 1))
      this.fail(node, method === "reduce" ? "reduce(callback, initial) takes two arguments" : `${method}() takes one argument`);
    const cb = args[0]!;
    if (!valueForm && !ts.isArrowFunction(cb) && !ts.isFunctionExpression(cb))
      this.fail(cb, `pass ${method} an arrow function written here: xs.${method}((x) => …)`);
    const fn = cb as ts.ArrowFunction | ts.FunctionExpression;
    const index = `__lm${this.temp++}`;
    void place;
    const I64: ValueType = { kind: "int", name: "i64" };

    // The result, declared before the loop.
    const res = this.tmp("lm");
    let result: Value | undefined;
    let elemType: ValueType | undefined;
    let accType: ValueType | undefined;
    let needle: string | undefined;
    if (method === "some" || method === "includes") (this.line(`bool ${res} = false;`), (result = { c: res, type: BOOL }));
    if (method === "every") (this.line(`bool ${res} = true;`), (result = { c: res, type: BOOL }));
    if (method === "findIndex" || method === "indexOf") (this.line(`int64_t ${res} = -1;`), (result = { c: res, type: I64 }));
    if (method === "reduce") {
      const accParam = fn.parameters[0];
      const annotated = accParam?.type ? resolveValueType(accParam.type, this.scope) : undefined;
      let init = this.expr(args[1]!, annotated);
      if (init.literal !== undefined && !annotated) init = this.literal(init.literal, U64, args[1]!);
      accType = annotated ?? init.type;
      init = this.expect(init, accType, args[1]!);
      if (!["int", "bool", "pubkey", "string", "enum", "option"].includes(accType.kind))
        this.fail(args[1]!, `reduce accumulates integers, booleans, Pubkeys, strings, enums or Options, not ${typeName(accType)}`);
      this.line(accType.kind === "pubkey" ? `SolPubkey ${res} = *(${init.c});` : `${valueC(accType)} ${res} = ${this.ownedString(init).c};`);
      result = accType.kind === "pubkey" ? { c: `(&${res})`, type: accType } : { c: res, type: accType };
    }
    if (valueForm) {
      // The value looked for, read once, compared with === (scalars and strings).
      const v = this.expr(cb);
      needle = `__lv${this.temp++}`;
      const t = this.tmp("needle");
      const vt = v.literal !== undefined ? U64 : v.type;
      if (!["int", "bool", "pubkey", "string", "enum"].includes(vt.kind)) this.fail(cb, `${method} compares integers, booleans, Pubkeys, strings or enums`);
      const typed = v.literal !== undefined ? v : this.expect(v, vt, cb);
      this.line(vt.kind === "pubkey" ? `SolPubkey ${t} = *(${typed.c});` : `${valueC(vt)} ${t} = ${typed.c};`);
      this.scopes.at(-1)!.set(needle, { c: t, type: vt, mutable: false });
    }
    if (method === "find") {
      // Typed from the first element read inside the loop; declared here.
      result = { c: res, type: BOOL };
      this.line(`/* ${res} */`);
    }
    const findDecl = method === "find" ? this.lines.length - 1 : -1;
    // The result is the loop's to set: named in scope, so a loop moved into a function of its own gets it (outlinedLoop).
    if (result && method !== "find") this.scopes.at(-1)!.set(`__${res}`, { c: res, type: result.type, mutable: true });

    const ci = this.tmp("lm_i");
    this.eachElement(list, node, { index, ci }, (element, indexId) => {
      if (valueForm) {
        const eq = place(f.createBinaryExpression(element, ts.SyntaxKind.EqualsEqualsEqualsToken, place(f.createIdentifier(needle!))));
        const hit = this.expect(this.expr(eq, BOOL), BOOL, node);
        this.line(`if (${hit.c}) {`);
        this.line(method === "includes" ? `  ${res} = true;` : `  ${res} = (int64_t)${this.expr(indexId, U64).c};`);
        this.line(`  break;`);
        this.line(`}`);
      } else {
        const closure: Closure = { node: fn, name: `${method}'s callback`, scopes: [...this.scopes], env: this.envNow(), imports: this.scope.imports };
        const accId = method === "reduce" ? place(f.createIdentifier(`__acc${this.temp++}`)) : undefined;
        if (accId) this.scopes.at(-1)!.set(accId.text, { c: res, type: accType!, mutable: true });
        const all = method === "reduce" ? [accId!, element, indexId] : [element, indexId];
        const v = this.expandClosure(closure, all.slice(0, fn.parameters.length), cb);
        if (method === "forEach") {
          if (v) this.fail(cb, "forEach's callback returns nothing");
        } else if (method === "reduce") {
          if (!v) this.fail(cb, "reduce's callback returns the new accumulator");
          const nv = this.expect(v, accType!, cb);
          this.line(accType!.kind === "pubkey" ? `${res} = *(${nv.c});` : `${res} = ${nv.c};`);
        } else {
          if (!v) this.fail(cb, `${method}'s callback returns a boolean`);
          const b = this.expect(v, BOOL, cb);
          if (method === "some") this.line(`if (${b.c}) { ${res} = true; break; }`);
          if (method === "every") this.line(`if (!(${b.c})) { ${res} = false; break; }`);
          if (method === "findIndex") this.line(`if (${b.c}) { ${res} = (int64_t)${this.expr(indexId, U64).c}; break; }`);
          if (method === "find") {
            this.line(`if (${b.c}) {`);
            this.block(() => {
              const e = this.expr(element);
              elemType = e.type;
              if (!["int", "bool", "pubkey", "enum"].includes(e.type.kind))
                this.fail(node, "find returns an Option of the element, so the elements must be integers, booleans, Pubkeys or enums; use findIndex");
              this.line(`${res}.some = 1;`);
              this.line(e.type.kind === "pubkey" ? `${res}.v = *(${e.c});` : `${res}.v = ${e.c};`);
              this.line(`break;`);
            });
            this.line(`}`);
          }
        }
      }
    });
    if (method === "find") {
      const inner = elemType as ScalarType;
      this.model.options.set(optionKey(inner), inner);
      this.lines[findDecl] = `${"  ".repeat(this.indent)}${optC(inner)} ${res};\n${"  ".repeat(this.indent)}ts_memzero(&${res}, sizeof(${res}));`;
      return { c: res, type: { kind: "option", inner } as ValueType };
    }
    return result;
  }

  /** `return` inside an expanded closure: the value goes to the closure's result, then past its body. */
  protected closureReturn(stmt: ts.ReturnStatement, frame: (typeof this.inlineFrames)[number]) {
    if (frame.into && stmt.expression) {
      // Written straight into its place (an object literal for a struct, text for a FixedString, or a value).
      const target = frame.into;
      const vt = this.storageValueType(target.type);
      if (vt) this.line(this.writeStorage(target, this.ownedString(this.expect(this.expr(stmt.expression, vt), vt, stmt.expression)).c) + ";");
      else this.writeAggregate(target, stmt.expression);
      this.releaseOnReturn(stmt);
      this.line(`goto ${frame.label};`);
      return;
    }
    if (!stmt.expression) {
      if (frame.type) this.fail(stmt, "this function returns a value");
      this.releaseOnReturn(stmt);
      this.line(`goto ${frame.label};`);
      return;
    }
    this.closureResult(this.expr(stmt.expression, frame.type), stmt.expression, frame, stmt);
  }

  /** Store a closure's result (fixing its type on the first one) and jump past the rest of its body. */
  protected closureResult(value: Value, at: ts.Expression, frame: (typeof this.inlineFrames)[number], ret?: ts.ReturnStatement) {
    let v = value;
    const stmt = { expression: at };
    if (v.isNull && !frame.type) this.fail(stmt.expression, "give the function a return type to return null");
    if (!frame.type) {
      if (v.literal !== undefined) v = this.literal(v.literal, U64, stmt.expression);
      const t = v.type;
      if (!["int", "bool", "pubkey", "string", "enum", "option"].includes(t.kind))
        this.fail(stmt.expression, `closures return integers, booleans, Pubkeys, strings, enums or Options, not ${typeName(t)}`);
      frame.type = t;
      this.lines[frame.declAt] = `${frame.pad}${t.kind === "pubkey" ? "SolPubkey" : valueC(t)} ${frame.result};`;
    }
    v = this.expect(v, frame.type, stmt.expression);
    if (frame.type.kind === "pubkey") this.line(`${frame.result} = *(${v.c});`);
    else if (frame.type.kind === "option" && v.isNull) this.line(`TS_ZERO_LOCAL(&${frame.result}, sizeof(${frame.result}));`);
    else this.line(`${frame.result} = ${this.ownedString(v).c};`);
    if (ret) this.releaseOnReturn(ret);
    this.line(`goto ${frame.label};`);
  }

  /** `do { … } while (cond)`: the body once, then the test; `continue` goes to the test. */
  protected doLoop(stmt: ts.DoStatement) {
    const label = this.tmp("ts_continue_");
    this.line(`while (1) {`);
    this.block(() => {
      const release = this.iterationClaims(stmt.statement);
      this.loops.push(label);
      this.line(`{`);
      this.block(() => this.body(stmt.statement));
      this.line(`}`);
      this.loops.pop();
      this.line(`${label}:;`);
      release();
      const c = this.expect(this.expr(stmt.expression, BOOL), BOOL, stmt.expression);
      this.line(`if (!${c.c}) break;`);
    });
    this.line(`}`);
  }

  /**
   * The loadAccountMut calls of a loop body whose views end with the iteration: `const v = loadAccountMut<T>(…)` in the
   * body (not in a loop nested in it, which handles its own), with `v` never assigned or copied to a name, returned, put in
   * an object, or used in a function written in the body (other than a const closure of the body that stays in it). Their claims are recorded (declared here) and dropped at each iteration's end, so a
   * later iteration may load the same account again: the earlier view is out of scope by then. Returns the release.
   */
  protected iterationClaims(body: ts.Statement): () => void {
    const sites: ts.CallExpression[] = [];
    const isLoop = (n: ts.Node) => ts.isForStatement(n) || ts.isForOfStatement(n) || ts.isForInStatement(n) || ts.isWhileStatement(n) || ts.isDoStatement(n);
    const isFunction = (n: ts.Node) => ts.isArrowFunction(n) || ts.isFunctionExpression(n) || ts.isFunctionDeclaration(n);
    // A function written in the body may use the view when it is a const of the body that does not escape either (a
    // closure TypeSOL expands where it is called, within the iteration).
    const localFunction = (n: ts.Node, seen: Set<string>): boolean => {
      const d = n.parent;
      if (!d || !ts.isVariableDeclaration(d) || d.initializer !== n || !ts.isIdentifier(d.name)) return false;
      const list = d.parent;
      if (!ts.isVariableDeclarationList(list) || !(list.flags & ts.NodeFlags.Const)) return false;
      return !seen.has(d.name.text) && !escapes(d.name.text, new Set([...seen, d.name.text]));
    };
    const escapes = (name: string, seen = new Set([name])): boolean => {
      let found = false;
      const scan = (n: ts.Node, inFunction: boolean): void => {
        if (found) return;
        if (ts.isIdentifier(n) && n.text === name) {
          const p = n.parent;
          if (inFunction) found = true;
          else if (p && ts.isBinaryExpression(p) && p.right === n && p.operatorToken.kind === ts.SyntaxKind.EqualsToken) found = true;
          else if (p && ts.isReturnStatement(p)) found = true;
          else if (p && ts.isVariableDeclaration(p) && p.initializer === n) found = true;
          else if (p && (ts.isShorthandPropertyAssignment(p) || (ts.isPropertyAssignment(p) && p.initializer === n))) found = true;
        }
        ts.forEachChild(n, (c) => scan(c, inFunction || (isFunction(n) && !localFunction(n, seen))));
      };
      scan(body, false);
      return found;
    };
    const visit = (n: ts.Node): void => {
      if (n !== body && (isLoop(n) || isFunction(n))) return;
      if (ts.isVariableDeclarationList(n) && n.flags & ts.NodeFlags.Const)
        for (const d of n.declarations) {
          let init = d.initializer;
          while (init && ts.isParenthesizedExpression(init)) init = init.expression;
          if (
            ts.isIdentifier(d.name) &&
            init &&
            ts.isCallExpression(init) &&
            ts.isIdentifier(init.expression) &&
            init.expression.text === "loadAccountMut" &&
            !escapes(d.name.text)
          )
            sites.push(init);
        }
      ts.forEachChild(n, visit);
    };
    visit(body);
    const slots = sites.map((call) => {
      const slot = this.tmp("claim");
      this.line(`uint64_t ${slot} = (uint64_t)-1;`);
      this.claimSlots.set(call, slot);
      return slot;
    });
    if (slots.length) this.loopClaims.set(body, slots);
    return () => {
      for (const slot of slots) this.line(`ts_release_mut(params, &${slot});`);
    };
  }

  protected body(stmt: ts.Statement) {
    if (ts.isBlock(stmt)) stmt.statements.forEach((s) => this.reporter.guard(() => this.statement(s)));
    else this.statement(stmt);
  }

  protected variable(list: ts.VariableDeclarationList, topLevel = false) {
    const mutable = !(list.flags & ts.NodeFlags.Const);
    if (!(list.flags & (ts.NodeFlags.Const | ts.NodeFlags.Let))) this.fail(list, "use const or let, not var");
    for (const d of list.declarations) {
      if (ts.isIdentifier(d.name) && d.initializer) this.refuseUnreadVerifier(d.name, d.initializer);
      if (ts.isObjectBindingPattern(d.name) && d.initializer) {
        this.destructure(list, d, d.name, d.initializer, topLevel);
        continue;
      }
      if (ts.isArrayBindingPattern(d.name)) {
        const init = d.initializer;
        if (init && ts.isCallExpression(init) && this.exportName(init.expression) === "getReturnData") this.programAndReturnData(d, d.name, init, mutable);
        else this.addressAndBump(d, d.name, mutable);
        continue;
      }
      if (!ts.isIdentifier(d.name) || !d.initializer) this.fail(d, "declare one plain name with an initializer");
      // A local function is a helper of its own (lifted when the program was analyzed): nothing to run here.
      if (ts.isArrowFunction(d.initializer) || ts.isFunctionExpression(d.initializer)) {
        // A closure: remembered with the scopes it can see, and expanded where it is called.
        if (this.model.closureDecls.has(d)) {
          this.scopes.at(-1)!.set(d.name.text, {
            c: "",
            type: BOOL,
            mutable: false,
            closure: { node: d.initializer, name: d.name.text, scopes: [...this.scopes], env: this.envNow(), imports: this.scope.imports },
          });
          continue;
        }
        if (!this.model.helperDecls.has(d)) this.fail(d, "declare local functions with const: const f = (…) => …");
        continue;
      }
      const name = d.name.text;
      if (this.scopes.at(-1)!.has(name)) this.fail(d.name, `"${name}" is already declared`);
      // Account lookups go by name, so a local must not hide a parameter (it would read the parameter instead).
      if (this.accounts.has(name) || this.args.has(name) || this.isGroup(name))
        this.fail(d.name, `"${name}" shadows the parameter "${name}"; use another name`);
      const c = `l_${name}_${this.temp++}`;

      const init = d.initializer;
      // `/** @heap */` names a list or struct type (checked again where such locals are made).
      const aggregateType =
        !!d.type && (["FixedVec", "FixedArray"].includes(typesolName(d.type, this.scope.imports) ?? "") || !!structNameOf(d.type, this.scope));
      if ([d, d.parent?.parent].some((n) => n && ts.getJSDocTags(n).some((t) => t.tagName.text === "heap")) && !aggregateType) this.heapLocal(d, false);
      // `/** @stack */`: a list or struct the build never moves to the heap (one declared with its type, or a helper's result).
      if (this.stackTagged(d)) {
        if ([d, d.parent?.parent].some((n) => n && ts.getJSDocTags(n).some((t) => t.tagName.text === "heap")))
          this.fail(d, "a local is either @heap or @stack, not both");
        let bare = init;
        while (bare && ts.isParenthesizedExpression(bare)) bare = bare.expression;
        const result = !d.type && !!bare && ts.isCallExpression(bare) && this.helperOf(bare)?.returns?.kind === "struct";
        if (!aggregateType && !result)
          this.fail(d, "@stack is for a local list or struct (declared with its type, or a helper's struct result): the build never moves it to the heap");
      }
      // Run-time offset views (loadRawAt, rawArrayAt, rbTreeAt) and references into a tree's nodes (views.ts).
      if (this.bindView(d, init, name, c, mutable)) continue;
      // A function as a value: another name for one (`const h = g`), or the one a function returns (`adder(5n)`).
      const made = ts.isCallExpression(init) ? this.madeFunction(init) : undefined;
      const alias = ts.isIdentifier(init) ? this.functionNamed(init) : undefined;
      const choice = this.functionChoice(init, name);
      if (choice) {
        if (mutable) this.fail(d, "bind functions with const");
        this.scopes.at(-1)!.set(name, { c: "", type: BOOL, mutable: false, choice });
        continue;
      }
      if (made || alias) {
        if (mutable) this.fail(d, "bind functions with const");
        this.scopes.at(-1)!.set(name, { c: "", type: BOOL, mutable: false, closure: (made ?? alias)! });
        continue;
      }
      const fn = ts.isCallExpression(init) ? this.exportName(init.expression) : undefined;
      if (d.type && typesolName(d.type, this.scope.imports) === "Inout")
        this.fail(
          d.type,
          "Inout<T> is for helper parameters; a local needs none (const r = acct.rec refers to that place and changes it, const copy: Rec = acct.rec is a copy)",
        );
      // The instruction's data as sent, discriminator included (a @fallback's input): a list of u8.
      if (fn === "instructionData") {
        if ((init as ts.CallExpression).arguments.length) this.fail(init, "instructionData() takes no arguments");
        this.line(`TS_VecArg ${c} = {params->data, (uint32_t)params->data_len};`);
        this.scopes.at(-1)!.set(name, { c, type: { kind: "vecArg", elem: { kind: "int", name: "u8" } }, mutable: false });
        continue;
      }
      // One of two seed lists, picked at run time: `const pool = indexed ? signer([…, index, bump]) : signer([…, bump])`.
      // Both lists are built (seeds have no side effects to skip), then one is chosen.
      if (
        init &&
        ts.isConditionalExpression(init) &&
        [init.whenTrue, init.whenFalse].every((b) => ts.isCallExpression(b) && this.exportName(b.expression) === "signer")
      ) {
        if (mutable) this.fail(d, "bind seed lists with const");
        const cond = this.expect(this.expr(init.condition, BOOL), BOOL, init.condition);
        const flag = this.tmp("which");
        this.line(`bool ${flag} = ${cond.c};`);
        const a = this.signerSeedsArg(init.whenTrue);
        const b = this.signerSeedsArg(init.whenFalse);
        this.line(`const SolSignerSeed *${c} = ${flag} ? ${a.name} : ${b.name};`);
        this.line(`int ${c}__n = ${flag} ? ${a.count} : ${b.count};`);
        this.line(`(void)${c}; (void)${c}__n;`);
        this.scopes.at(-1)!.set(name, { c, type: { kind: "signerSeeds" }, mutable: false });
        continue;
      }
      // A seed list to sign with more than once: `const vault = signer(["vault", owner.key, bump])`.
      if (fn === "signer") {
        if (mutable) this.fail(d, "bind seed lists with const");
        const s = this.signerSeedsArg(init);
        this.line(`const SolSignerSeed *${c} = ${s.name};`);
        this.line(`int ${c}__n = ${s.count};`);
        this.line(`(void)${c}; (void)${c}__n;`);
        this.scopes.at(-1)!.set(name, { c, type: { kind: "signerSeeds" }, mutable: false });
        continue;
      }
      if (fn === "fixedArray") {
        const t = this.localArray(init as ts.CallExpression, c, d.type);
        this.scopes.at(-1)!.set(name, { c, type: t, mutable });
        continue;
      }
      if (this.isPipeline(init)) {
        const t = this.localList(d, init, c);
        this.scopes.at(-1)!.set(name, { c, type: t, mutable });
        continue;
      }
      if (fn === "loadAccount" || fn === "loadAccountMut" || fn === "loadForeign" || fn === "loadRaw" || fn === "loadRawMut") {
        if (mutable) this.fail(d, "bind loaded accounts with const");
        const t =
          fn === "loadForeign"
            ? this.loadForeign(init as ts.CallExpression)
            : fn === "loadRaw" || fn === "loadRawMut"
              ? this.loadRaw(init as ts.CallExpression, fn === "loadRawMut")
              : this.loadAccount(init as ts.CallExpression, fn === "loadAccountMut");
        this.line(`${valueC(t.type)}${c} = ${t.c};`);
        // The account it views, kept to pass the struct on to a helper that takes Account<T> / Mut<T>.
        let loaded: Local["loaded"];
        if ((fn === "loadAccount" || fn === "loadAccountMut") && t.type.kind === "structRef") {
          // The view is `((TSS_T *)(h->data + 8))` over a `TsAccount *h` that stays in scope with it.
          const h = /^\(\(TSS_\w+ \*\)\((\w+)->data \+ 8\)\)$/.exec(t.c)?.[1];
          if (h) loaded = { handle: h, struct: t.type.struct, mut: fn === "loadAccountMut" };
        }
        this.scopes.at(-1)!.set(name, {
          c,
          type: t.type,
          mutable: false,
          paths: [`@${c}`],
          decl: d,
          loaded,
          ...(fn === "loadRaw" || fn === "loadRawMut" ? { view: true, viewAcct: this.viewAccountKey((init as ts.CallExpression).arguments[0]!) } : {}),
          ...(t.bigCap ? { bigCap: t.bigCap } : {}),
        });
        continue;
      }
      // A local decoded from an account's Borsh bytes: `const pool = loadBorsh<StakePool>(acct)` (a copy, as Rust's).
      if (fn === "loadBorsh") {
        if (mutable) this.fail(d, "bind loadBorsh<T>(...) with const (its fields can still be updated)");
        const named = d.type && structNameOf(d.type, this.scope);
        const declared = named ? this.model.structs.get(named) : undefined;
        if (d.type && !declared) this.fail(d.type, "loadBorsh returns a struct: declare the local as one (or leave the type out)");
        const s = this.loadBorsh(init as ts.CallExpression, c, declared);
        this.scopes
          .at(-1)!
          .set(name, { c, type: { kind: "structRef", struct: s.name, writable: true }, mutable: false, paths: [`@${c}`], decl: d, owned: true });
        continue;
      }
      // A struct another program returned: `const q = returnData<Quote>(amm)` (Anchor's `get_return_data` + deserialize).
      if (fn === "returnData" && this.returnedStruct(init as ts.CallExpression)) {
        if (mutable) this.fail(d, "bind return data with const (its fields can still be updated)");
        const S = this.returnedStruct(init as ts.CallExpression)!;
        const call = init as ts.CallExpression;
        if (call.arguments.length !== 1) this.fail(call, "returnData<T>(program) takes the program that returned it");
        const program = this.anyAccount(call.arguments[0], "returnData's program");
        const bad = `TS_FAIL(TS_ERR_RETURN_DATA, "TypeSOL: invalid ${S.name} return data")`;
        if (S.layout === "borsh") {
          // Borsh of any size: unpacked into the fixed-layout struct, every byte used.
          const raw = `${c}__raw`;
          this.line(`uint8_t *${raw};`);
          this.line(`uint64_t ${raw}_len = 0, ${raw}_used = 0;`);
          this.line(`TS_TRY(ts_return_data_any(${program}, &${raw}, &${raw}_len));`);
          this.line(`TSS_${S.name} *${c};`);
          this.line(`TS_TRY(ts_alloc(sizeof(TSS_${S.name}), (uint8_t **)&${c}));`);
          this.line(`if (ts_unpack_${S.name}(${raw}, ${raw}_len, ${c}, &${raw}_used) != SUCCESS || ${raw}_used != ${raw}_len) ${bad};`);
          for (const f of S.fields) if (f.type.kind === "fstring") this.line(`if (!ts_utf8_valid(${c}->${f.name}.bytes, ${c}->${f.name}.len)) ${bad};`);
        } else {
          // A fixed layout whose bytes are its Borsh form: copied in, then bools and enums checked.
          this.line(`TSS_${S.name} ${c}__v;`);
          this.line(`TS_TRY(ts_return_data_exact(${program}, &${c}__v, sizeof(TSS_${S.name})));`);
          for (const l of this.validation(`${c}__v`, { kind: "struct", name: S.name }, "", bad)) this.line(l.trim());
          this.line(`TSS_${S.name} *${c} = &${c}__v;`);
        }
        // A copy of the return data: never account data (owned).
        this.scopes
          .at(-1)!
          .set(name, { c, type: { kind: "structRef", struct: S.name, writable: true }, mutable: false, paths: [`@${c}`], decl: d, owned: true });
        continue;
      }
      // A local list declared with its type: `const metas: FixedVec<Meta, 4> = fixedVec([{ pubkey, isSigner, … }])`,
      // `const buf: FixedVec<u8, 600> = fixedVec([])`, or a copy of another list (a Vec argument, instruction data).
      const listType = d.type ? this.listAnnotation(d.type) : undefined;
      // Struct values: `const p: Point = { x, y }` (or a copy of another Point) is a local of its own.
      const structType = d.type && structNameOf(d.type, this.scope) ? this.model.structs.get(structNameOf(d.type, this.scope)!) : undefined;
      // `/** @heap */`: the local lives on the heap instead of the 4 KiB stack frame.
      const tagged = this.heapLocal(d, !!listType || !!structType);
      const stackTag = this.stackTagged(d);
      if (listType) {
        // To fit the stack, the build may keep it on the heap as if it were /** @heap */ (src/compiler/stack.ts).
        const heap = this.autoHeap(d, { name: `\`${name}\``, c, bytes: this.fieldBytes(listType), stack: stackTag, heap: tagged }) || tagged;
        if (heap) this.checkHeapRoom(this.fieldBytes(listType), d.type!);
        else this.checkLocalListSize(listType, d.type!, undefined, true);
        let lv = c;
        if (listType.kind === "vec") this.model.localVecs.set(fixedVecC(listType), listType);
        if (heap) {
          // One allocation per declaration and instruction (a loop reuses it): the heap is never freed.
          this.hoistLazy(c, (n) => (listType.kind === "vec" ? `${fixedVecC(listType)} *${n}` : storageDecl(listType, `(*${n})`)));
          this.line(`if (${c} == NULL) TS_TRY(ts_alloc(sizeof(*${c}), (uint8_t **)&${c}));`);
          lv = `(*${c})`;
        } else this.line(listType.kind === "vec" ? `${fixedVecC(listType)} ${c};` : `${storageDecl(listType, c)};`);
        // A literal zeroes its own free slots; anything else (a copy of another list) may fill only the first ones.
        if (listType.kind === "vec" && !this.isListLiteral(init)) this.line(`ts_memzero_bulk(&${lv}, sizeof(${lv}));`);
        this.writeAggregate({ lv, type: listType, writable: true }, init, true);
        this.scopes.at(-1)!.set(name, { c: lv, type: listType, mutable });
        continue;
      }
      if (structType) {
        if (mutable)
          this.fail(
            d,
            `let on a struct is not supported: bind it with const (its fields can still be updated, ${d.name.getText()}.field = …); to replace it whole, assign each field`,
          );
        if (structType.size === undefined || structType.vec) this.fail(d.type!, `${structType.name} has variable-size fields and cannot be a local`);
        const heap = this.autoHeap(d, { name: `\`${name}\``, c: `${c}__v`, bytes: structType.size, stack: stackTag, heap: tagged }) || tagged;
        if (heap) {
          this.checkHeapRoom(structType.size, d.type!);
          this.hoistLazy(`${c}__h`, (n) => `TSS_${structType.name} *${n}`);
          this.line(`if (${c}__h == NULL) TS_TRY(ts_alloc(sizeof(TSS_${structType.name}), (uint8_t **)&${c}__h));`);
          this.writeAggregate({ lv: `(*${c}__h)`, type: { kind: "struct", name: structType.name }, writable: true }, init, true);
          this.line(`TSS_${structType.name} *${c} = ${c}__h;`);
        } else {
          this.line(`TSS_${structType.name} ${c}__v;`);
          this.writeAggregate({ lv: `${c}__v`, type: { kind: "struct", name: structType.name }, writable: true }, init, true);
          this.line(`TSS_${structType.name} *${c} = &${c}__v;`);
        }
        this.scopes
          .at(-1)!
          .set(name, { c, type: { kind: "structRef", struct: structType.name, writable: true }, mutable: false, paths: [`@${c}`], decl: d, owned: true });
        continue;
      }
      // Data enums: `const a: Action = { kind: "X", ... }` builds a local; `const a = acct.action` aliases storage.
      const enumType =
        d.type && ts.isTypeReferenceNode(d.type) && ts.isIdentifier(d.type.typeName) ? this.model.dataEnums.get(d.type.typeName.text) : undefined;
      if (enumType || (!d.type && this.looksLikeDataEnum(init))) {
        let name2: string;
        let ptr: string;
        let writable = true;
        let paths = [`@${c}`];
        // A literal, or `cond ? { kind: "A", … } : { kind: "B" }`: built in place (only the chosen branch runs).
        if (enumType && (ts.isObjectLiteralExpression(init) || ts.isConditionalExpression(init))) {
          name2 = enumType.name;
          this.line(`TSE_${name2} ${c}__v;`);
          this.writeAggregate({ lv: `${c}__v`, type: { kind: "dataEnum", name: name2 }, writable: true }, init);
          ptr = `&${c}__v`;
        } else {
          const r = this.ref(init);
          if (!r || r.type.kind !== "dataEnum" || (enumType && r.type.name !== enumType.name))
            this.fail(
              init,
              `expected a ${enumType?.name ?? "data enum"}: a literal ({ kind: "…", … }), a choice between them (c ? { … } : { … }) or another one`,
            );
          name2 = r.type.name;
          ptr = `(&${r.lv})`;
          writable = r.writable;
          paths = this.pathsOf(init) ?? paths;
        }
        if (mutable) this.fail(d, "bind data enums with const (the value itself can still be updated)");
        this.line(`TSE_${name2} *${c} = ${ptr};`);
        this.scopes.at(-1)!.set(name, { c, type: { kind: "enumRef", name: name2, writable }, mutable: false, paths, decl: d });
        continue;
      }
      // `const o = book.asks.get(i)` (or a ternary of two such places) aliases account data, like a JS object reference.
      const target = d.type ? undefined : this.structPlace(init);
      if (target) {
        if (mutable) this.fail(d, "bind struct references with const");
        this.line(`TSS_${target.struct} *${c} = ${target.ptr};`);
        // A struct a helper returned lives in a local this function owns, not in account data.
        const owned = ts.isCallExpression(init) && !!this.helperOf(init);
        this.scopes.at(-1)!.set(name, {
          c,
          type: { kind: "structRef", struct: target.struct, writable: target.writable },
          mutable: false,
          paths: owned ? [`@${c}`] : this.pathsOf(init),
          ...(!owned && this.throughMovableList(init) ? { movable: true } : {}),
          decl: d,
          ...(owned ? { owned } : {}),
        });
        continue;
      }
      let declared: ValueType | undefined;
      if (d.type && typesolName(d.type, this.scope.imports) === "EpochRewards") declared = { kind: "epochRewards" };
      else if (d.type) {
        declared = resolveValueType(d.type, this.scope);
        if (!declared || declared.kind === "vecArg")
          this.fail(d.type, unsupportedTypeForm(d.type, this.scope.imports) ?? "local type must be an integer, boolean, Pubkey, enum, option or string");
      }
      // `const bump = acct.create(...)` / `const fresh = acct.createIfNeeded(...)` count as top-level statements.
      const isCreate =
        topLevel && ts.isCallExpression(init) && ts.isPropertyAccessExpression(init.expression) && /^create(IfNeeded)?$/.test(init.expression.name.text);
      const raw = isCreate ? this.call(init as ts.CallExpression, true) : undefined;
      const v = this.expect(raw ?? this.expr(init, declared), declared, init);
      const type = declared ?? v.type;
      if (type.kind === "remaining") {
        if (mutable) this.fail(d, "bind remainingAccounts() with const");
        this.scopes.at(-1)!.set(name, { c: v.c, type, mutable: false });
        continue;
      }
      // A tree node reached any other way than `const e = tree.min()` (`c ? t.min() : t.max()`, `t.get(k)!`): it
      // aliases the tree like the direct form, so it keeps the paths it may name; one whose tree is unknown is refused.
      if (type.kind === "rbEntry" || (type.kind === "structRef" && type.nullable)) {
        if (mutable) this.fail(d, "bind a tree node with const: it refers to a node of the tree");
        const paths = this.pathsOf(init);
        if (!paths)
          this.fail(
            init,
            "this refers to a node of a tree, and which tree is not clear here: bind the tree's own call to a const (const e = tree.min(), const o = tree.get(key))",
          );
        this.line(`${valueC(type)} ${c} = ${v.c};`);
        this.scopes.at(-1)!.set(name, { c, type, mutable: false, paths, decl: d });
        continue;
      }
      if ((type.kind === "account" || type.kind === "structRef") && mutable) this.fail(d, "bind accounts with const");
      if (type.kind === "pubkey") this.line(`SolPubkey ${c} = *(${v.c});`);
      else this.line(`${valueC(type)}${type.kind === "account" ? "" : " "}${c} = ${this.ownedString(v).c};`);
      // A struct a helper returned lives in a local this function owns, not in account data.
      const owned = type.kind === "structRef" && ts.isCallExpression(init) && !!this.helperOf(init);
      this.scopes.at(-1)!.set(name, { c, type, mutable, ...(owned ? { paths: [`@${c}`], owned } : {}) });
    }
  }

  /**
   * Whether a declaration is `/** @heap *\/`: a local list or struct kept on the heap (the bump allocator) rather
   * than in the function's 4 KiB stack frame. Only in an instruction, which runs once per instruction: a helper may
   * run any number of times and the heap is never freed.
   */
  protected heapLocal(d: ts.VariableDeclaration, aggregate: boolean): boolean {
    const tag = [d, d.parent?.parent].flatMap((n) => (n ? ts.getJSDocTags(n) : [])).find((t) => t.tagName.text === "heap");
    if (!tag) return false;
    if (!aggregate) this.fail(d, "@heap is for a local list or struct declared with its type (const buf: FixedVec<u8, 1024> = …)");
    if (this.helper)
      this.fail(
        d,
        "@heap locals belong to instructions: a helper may run many times per instruction and the heap is never freed; declare it in the instruction and pass it (Inout<T>)",
      );
    return true;
  }

  /** A `@heap` local must fit in the heap (32 KiB, or HEAP_SIZE_KIB), which other allocations share. */
  protected checkHeapRoom(bytes: number, at: ts.Node): void {
    const kib = this.model.constants.get("HEAP_SIZE_KIB")?.value;
    const room = (typeof kib === "bigint" ? Number(kib) : 32) * 1024 - 8;
    if (bytes > room) this.fail(at, `this local takes ${bytes} bytes and the heap holds ${room} (raise HEAP_SIZE_KIB, at most 256)`);
  }

  /**
   * `const [program, data] = getReturnData()`: Rust's `get_return_data()`, the return data as the runtime holds it
   * (sol_get_return_data): the program that set it and its bytes, read into 1 KiB of this function's stack frame (the
   * runtime's maximum, so nothing is cut). Rust's `None` is `data.length === 0n` (the runtime keeps no empty return
   * data), with `program` then all zeros.
   */
  protected programAndReturnData(d: ts.VariableDeclaration, pattern: ts.ArrayBindingPattern, call: ts.CallExpression, mutable: boolean) {
    const usage = "const [program, data] = getReturnData()";
    if (mutable) this.fail(d, `bind them with const: ${usage}`);
    if (d.type) this.fail(d.type, "leave the type out: the program is a Pubkey and the data a read-only list of u8 (InstructionBytes)");
    if (call.arguments.length) this.fail(call, "getReturnData() takes no arguments");
    if (pattern.elements.length > 2) this.fail(pattern, `getReturnData gives two values: ${usage}`);
    const names: (string | undefined)[] = pattern.elements.map((el) => {
      if (ts.isOmittedExpression(el)) return undefined;
      if (el.dotDotDotToken || el.initializer || !ts.isIdentifier(el.name)) this.fail(el, `name the program and the data: ${usage}`);
      const name = el.name.text;
      if (this.scopes.at(-1)!.has(name)) this.fail(el.name, `"${name}" is already declared`);
      if (this.accounts.has(name) || this.args.has(name) || this.isGroup(name))
        this.fail(el.name, `"${name}" shadows the parameter "${name}"; use another name`);
      return name;
    });
    const [program, data] = names;
    const key = program ? `l_${program}_${this.temp++}` : this.tmp("rdfrom");
    const buf = this.tmp("rdbuf");
    const len = this.tmp("rdlen");
    this.line(`SolPubkey ${key} = {0}; uint8_t ${buf}[1024];`);
    this.line(`uint64_t ${len} = sol_get_return_data(${buf}, sizeof(${buf}), &${key});`);
    if (program) this.scopes.at(-1)!.set(program, { c: key, type: PUBKEY, mutable: false });
    if (data) {
      const c = `l_${data}_${this.temp++}`;
      this.line(`TS_VecArg ${c} = {${buf}, (uint32_t)(${len} < sizeof(${buf}) ? ${len} : sizeof(${buf}))};`);
      this.scopes.at(-1)!.set(data, { c, type: { kind: "vecArg", elem: { kind: "int", name: "u8" } }, mutable: false });
    } else this.line(`(void)${len};`);
  }

  /**
   * `const [address, bump] = findProgramAddressWithBump(seeds, program)`: Rust's `let (address, bump) =
   * Pubkey::find_program_address(…)`, both from one search (with getReturnData, the only array destructuring).
   */
  protected addressAndBump(d: ts.VariableDeclaration, pattern: ts.ArrayBindingPattern, mutable: boolean) {
    const init = d.initializer;
    const call = init && ts.isCallExpression(init) && this.exportName(init.expression) === "findProgramAddressWithBump" ? init : undefined;
    if (!call)
      this.fail(
        d.name,
        "array destructuring is only for const [address, bump] = findProgramAddressWithBump(seeds, program) and const [program, data] = getReturnData()",
      );
    if (mutable) this.fail(d, "bind them with const: const [address, bump] = findProgramAddressWithBump(seeds, program)");
    if (d.type) this.fail(d.type, "leave the type out: the address is a Pubkey and the bump a u8");
    if (pattern.elements.length > 2) this.fail(pattern, "findProgramAddressWithBump gives two values: const [address, bump] = …");
    const names: (string | undefined)[] = pattern.elements.map((el) => {
      if (ts.isOmittedExpression(el)) return undefined;
      if (el.dotDotDotToken || el.initializer || !ts.isIdentifier(el.name))
        this.fail(el, "name the address and the bump: const [address, bump] = findProgramAddressWithBump(seeds, program)");
      const name = el.name.text;
      if (this.scopes.at(-1)!.has(name)) this.fail(el.name, `"${name}" is already declared`);
      if (this.accounts.has(name) || this.args.has(name) || this.isGroup(name))
        this.fail(el.name, `"${name}" shadows the parameter "${name}"; use another name`);
      return name;
    });
    if (call.arguments.length !== 2) this.fail(call, "findProgramAddressWithBump(seeds, program) takes the seeds and the program's address");
    const seeds = this.seeds(call.arguments[0]!, 0);
    const program = this.expect(this.expr(call.arguments[1]!, PUBKEY), PUBKEY, call.arguments[1]!);
    const [address, bump] = names;
    const key = address ? `l_${address}_${this.temp++}` : this.tmp("pda");
    const b = bump ? `l_${bump}_${this.temp++}` : this.tmp("bump");
    this.line(`SolPubkey ${key}; uint8_t ${b};`);
    this.line(
      `if (ts_find_pda${fitSuffix(seeds)}(${seeds.name}, ${seeds.count}, ${program.c}, &${key}, &${b}) != SUCCESS) TS_FAIL(TS_ERR_SEEDS, "TypeSOL: no program address for these seeds");`,
    );
    if (address) this.scopes.at(-1)!.set(address, { c: key, type: PUBKEY, mutable: false });
    if (bump) this.scopes.at(-1)!.set(bump, { c: b, type: { kind: "int", name: "u8" }, mutable: false });
  }

  /**
   * `const { a, b: c } = s`: one declaration per name, `const a = s.a`, in source order. The source must be a name or
   * a field path (no calls), so reading it once per name reads the same thing JS reads once.
   */
  protected destructure(list: ts.VariableDeclarationList, d: ts.VariableDeclaration, pattern: ts.ObjectBindingPattern, init: ts.Expression, topLevel: boolean) {
    if (d.type) this.fail(d.type, "destructuring takes the types from the source; drop the annotation");
    const plain = (e: ts.Expression): boolean =>
      ts.isIdentifier(e) ||
      (ts.isPropertyAccessExpression(e) && !e.questionDotToken && plain(e.expression)) ||
      (ts.isParenthesizedExpression(e) && plain(e.expression));
    if (!plain(init)) this.fail(init, "destructure a variable or a field (a.b.c); bind a call to a const first");
    const f = ts.factory;
    for (const el of pattern.elements) {
      if (el.dotDotDotToken) this.fail(el, "...rest is not supported in destructuring");
      if (el.initializer) this.fail(el, "default values are not supported in destructuring");
      if (!ts.isIdentifier(el.name)) this.fail(el, "nested destructuring is not supported; destructure in two steps");
      const prop = el.propertyName ?? el.name;
      if (!ts.isIdentifier(prop)) this.fail(el, "use plain field names");
      const access = f.createPropertyAccessExpression(init, prop.text);
      ts.setTextRange(access, el);
      (access as { parent?: ts.Node }).parent = d;
      // The element's own name node, so aliasing checks and the type checker find its uses.
      const decl = f.createVariableDeclaration(el.name, undefined, undefined, access);
      ts.setTextRange(decl, el);
      (decl as { parent?: ts.Node }).parent = list;
      this.variable({ ...list, declarations: [decl] } as unknown as ts.VariableDeclarationList, topLevel);
    }
  }

  /**
   * The check `e` (in parentheses, or under `!` if `negated`) calls: merkleVerify, verifyEd25519 or verifySecp256k1,
   * or a helper that returns the result of one (see returnedCheck).
   */
  protected verifierCall(e: ts.Expression, negated = false): CheckCall | undefined {
    while (ts.isParenthesizedExpression(e) || (negated && ts.isPrefixUnaryExpression(e) && e.operator === ts.SyntaxKind.ExclamationToken))
      e = ts.isParenthesizedExpression(e) ? e.expression : (e as ts.PrefixUnaryExpression).operand;
    if (!ts.isCallExpression(e) || !ts.isIdentifier(e.expression)) return undefined;
    const builtin = this.exportName(e.expression);
    if (builtin) return VERIFIERS.has(builtin) ? { name: builtin } : undefined;
    // The helper the call runs, found as helperOf finds it but without instantiating a generic one.
    const callee = e.expression;
    const name =
      this.helper?.fnArgs?.get(callee.text) ?? calleeName(callee, this.model.helperDecls, this.checker) ?? (this.lookup(callee.text) ? undefined : callee.text);
    const wraps = name !== undefined ? this.helperCheck(name) : this.localFunctionCheck(callee, this.imports);
    return wraps ? { name: callee.text, wraps } : undefined;
  }

  /** The built-in whose result a function declared where it is called (a closure) returns, if it does. */
  private localFunctionCheck(callee: ts.Identifier, imports: Map<string, string>): string | undefined {
    const decl = this.checker.getSymbolAtLocation(callee)?.valueDeclaration;
    const init = decl && ts.isVariableDeclaration(decl) ? decl.initializer : undefined;
    const fn = init && (ts.isArrowFunction(init) || ts.isFunctionExpression(init)) ? init : decl && ts.isFunctionDeclaration(decl) ? decl : undefined;
    return fn ? this.returnedCheck(fn, imports) : undefined;
  }

  /** Helpers whose returnedCheck is known (null: none), and the ones being looked at (recursion). */
  private readonly checkMemo = new Map<HelperNode, string | null>();
  private readonly checkActive = new Set<HelperNode>();
  private checkMetActive = false;

  /** The built-in whose result the helper or generic helper `name` returns, if it does. */
  private helperCheck(name: string): string | undefined {
    const h = this.model.helpers.get(name) ?? this.model.generics.get(name);
    return h ? this.returnedCheck(h.node, h.imports) : undefined;
  }

  /**
   * The built-in check (merkleVerify, verifyEd25519 or verifySecp256k1) a helper's result comes from: a `return` that
   * yields its result, or a helper's that returns one, directly, in parentheses or under `as`, combined with `&&`,
   * `||`, `!` or `?:`, or through a local of the helper that was given such a value and is read only in returns. A
   * helper that acts on the result itself (requires it, branches on it) and returns something else returns no check.
   * A helper still being looked at (recursion) counts as returning none.
   */
  private returnedCheck(fn: HelperNode, imports: Map<string, string>): string | undefined {
    const known = this.checkMemo.get(fn);
    if (known !== undefined) return known ?? undefined;
    if (this.checkActive.has(fn)) {
      this.checkMetActive = true;
      return undefined;
    }
    const outer = this.checkMetActive;
    this.checkMetActive = false;
    this.checkActive.add(fn);
    let found: string | undefined;
    try {
      const returns: ts.Expression[] = [];
      if (fn.body && !ts.isBlock(fn.body)) returns.push(fn.body);
      else if (fn.body) {
        const visit = (n: ts.Node): void => {
          if (ts.isFunctionLike(n)) return;
          if (ts.isReturnStatement(n) && n.expression) returns.push(n.expression);
          ts.forEachChild(n, visit);
        };
        visit(fn.body);
      }
      for (const r of returns) if ((found = this.checkIn(r, fn, imports, new Set()))) break;
    } finally {
      this.checkActive.delete(fn);
    }
    // "None" found while a helper further up was still open may change once it is known: not kept.
    if (found || !this.checkMetActive) this.checkMemo.set(fn, found ?? null);
    this.checkMetActive ||= outer;
    return found;
  }

  /** The built-in check whose result the value `e`, returned by `fn`, carries (see returnedCheck). */
  private checkIn(e: ts.Expression, fn: HelperNode, imports: Map<string, string>, seen: Set<ts.Symbol>): string | undefined {
    while (ts.isParenthesizedExpression(e) || ts.isAsExpression(e) || ts.isNonNullExpression(e) || ts.isSatisfiesExpression(e)) e = e.expression;
    if (ts.isCallExpression(e)) {
      if (!ts.isIdentifier(e.expression)) return undefined;
      const builtin = imports.get(e.expression.text);
      if (builtin) return VERIFIERS.has(builtin) ? builtin : undefined;
      const name = calleeName(e.expression, this.model.helperDecls, this.checker);
      return name !== undefined ? this.helperCheck(name) : this.localFunctionCheck(e.expression, imports);
    }
    if (ts.isPrefixUnaryExpression(e)) return e.operator === ts.SyntaxKind.ExclamationToken ? this.checkIn(e.operand, fn, imports, seen) : undefined;
    if (ts.isBinaryExpression(e)) {
      const op = e.operatorToken.kind;
      if (op !== ts.SyntaxKind.AmpersandAmpersandToken && op !== ts.SyntaxKind.BarBarToken) return undefined;
      return this.checkIn(e.left, fn, imports, seen) ?? this.checkIn(e.right, fn, imports, seen);
    }
    if (ts.isConditionalExpression(e))
      return this.checkIn(e.condition, fn, imports, seen) ?? this.checkIn(e.whenTrue, fn, imports, seen) ?? this.checkIn(e.whenFalse, fn, imports, seen);
    if (!ts.isIdentifier(e)) return undefined;
    // A local of `fn` (not of a closure in it), every value it is given, when nothing but a return reads it.
    const symbol = this.checker.getSymbolAtLocation(e);
    const decl = symbol?.valueDeclaration;
    if (!symbol || !decl || !ts.isVariableDeclaration(decl) || seen.has(symbol)) return undefined;
    let owner: ts.Node | undefined = decl.parent;
    while (owner && !ts.isFunctionLike(owner)) owner = owner.parent;
    if (owner !== fn) return undefined;
    seen.add(symbol);
    const values: ts.Expression[] = decl.initializer ? [decl.initializer] : [];
    const inReturn = (n: ts.Node): boolean => {
      for (let p = n.parent; p && p !== fn; p = p.parent) {
        if (ts.isReturnStatement(p)) return true;
        if (ts.isFunctionLike(p)) return false; // read in a closure: it may act on it
      }
      return !!fn.body && !ts.isBlock(fn.body);
    };
    let actedOn = false;
    const visit = (n: ts.Node): void => {
      if (actedOn) return;
      if (ts.isIdentifier(n) && n !== decl.name && this.checker.getSymbolAtLocation(n) === symbol) {
        const p = n.parent;
        if (ts.isBinaryExpression(p) && p.left === n && p.operatorToken.kind === ts.SyntaxKind.EqualsToken) values.push(p.right);
        else if (!inReturn(n)) actedOn = true;
      }
      ts.forEachChild(n, visit);
    };
    if (fn.body) visit(fn.body);
    if (actedOn) return undefined;
    for (const v of values) {
      const found = this.checkIn(v, fn, imports, seen);
      if (found) return found;
    }
    return undefined;
  }

  /**
   * `const ok = merkleVerify(…)` (or `ok = …`, the call in parentheses or under `as`) where the function that
   * declares `ok` never reads it: nothing is checked. A read anywhere in that function counts, in a closure inside it
   * and before the assignment too: this catches a result left unused, not every path.
   */
  protected refuseUnreadVerifier(name: ts.Identifier, value: ts.Expression): void {
    while (ts.isParenthesizedExpression(value) || ts.isAsExpression(value)) value = value.expression;
    const checker = this.verifierCall(value);
    if (!checker) return;
    const symbol = this.checker.getSymbolAtLocation(name);
    let fn: ts.Node | undefined = symbol?.valueDeclaration;
    while (fn && !ts.isFunctionLike(fn)) fn = fn.parent;
    if (!symbol || !fn) return;
    let read = false;
    const visit = (n: ts.Node): void => {
      if (read) return;
      if (ts.isIdentifier(n) && n !== name && this.checker.getSymbolAtLocation(n) === symbol) {
        const p = n.parent;
        const written =
          (ts.isVariableDeclaration(p) && p.name === n) || (ts.isBinaryExpression(p) && p.left === n && p.operatorToken.kind === ts.SyntaxKind.EqualsToken);
        if (!written) read = true;
      }
      ts.forEachChild(n, visit);
    };
    visit(fn);
    if (!read) this.fail(value, VERIFIER_UNUSED(checker, `is never read (${name.text} is not used)`));
  }

  protected expressionStatement(e: ts.Expression, topLevel: boolean) {
    if (ts.isBinaryExpression(e)) {
      const op = e.operatorToken.kind;
      if (op === ts.SyntaxKind.EqualsToken) {
        if (ts.isIdentifier(e.left)) this.refuseUnreadVerifier(e.left, e.right);
        return this.assign(e.left, e.right, undefined, topLevel);
      }
      const compound: Partial<Record<ts.SyntaxKind, ts.BinaryOperator>> = {
        [ts.SyntaxKind.PlusEqualsToken]: ts.SyntaxKind.PlusToken,
        [ts.SyntaxKind.MinusEqualsToken]: ts.SyntaxKind.MinusToken,
        [ts.SyntaxKind.AsteriskEqualsToken]: ts.SyntaxKind.AsteriskToken,
        [ts.SyntaxKind.SlashEqualsToken]: ts.SyntaxKind.SlashToken,
        [ts.SyntaxKind.PercentEqualsToken]: ts.SyntaxKind.PercentToken,
        [ts.SyntaxKind.AmpersandEqualsToken]: ts.SyntaxKind.AmpersandToken,
        [ts.SyntaxKind.BarEqualsToken]: ts.SyntaxKind.BarToken,
        [ts.SyntaxKind.CaretEqualsToken]: ts.SyntaxKind.CaretToken,
        [ts.SyntaxKind.LessThanLessThanEqualsToken]: ts.SyntaxKind.LessThanLessThanToken,
        [ts.SyntaxKind.GreaterThanGreaterThanEqualsToken]: ts.SyntaxKind.GreaterThanGreaterThanToken,
      };
      const base = compound[op];
      if (base !== undefined) return this.assign(e.left, e.right, base);
      if (op === ts.SyntaxKind.BarBarEqualsToken || op === ts.SyntaxKind.AmpersandAmpersandEqualsToken || op === ts.SyntaxKind.QuestionQuestionEqualsToken)
        return this.logicalAssign(e, op);
      if (op === ts.SyntaxKind.AsteriskAsteriskEqualsToken) {
        // x **= n is x = x ** n; the target is read twice, so it must not run anything (no calls in it).
        let hasCall = false;
        const visit = (n: ts.Node): void => {
          if (ts.isCallExpression(n) && !this.isStorageCall(n)) hasCall = true;
          ts.forEachChild(n, visit);
        };
        visit(e.left);
        if (hasCall) this.fail(e.left, "**= on a target that calls a function: write x = x ** n with the target in a local");
        const f = ts.factory;
        const pow = f.createBinaryExpression(e.left, ts.SyntaxKind.AsteriskAsteriskToken, e.right);
        ts.setTextRange(pow, e);
        (pow as { parent?: ts.Node }).parent = e;
        return this.assign(e.left, pow);
      }
    }
    if (
      (ts.isPostfixUnaryExpression(e) || ts.isPrefixUnaryExpression(e)) &&
      (e.operator === ts.SyntaxKind.PlusPlusToken || e.operator === ts.SyntaxKind.MinusMinusToken)
    ) {
      const place = this.place(e.operand);
      this.refuseF64(e, e.operator === ts.SyntaxKind.PlusPlusToken ? "++" : "--", { c: place.read, type: place.type });
      if (place.type.kind !== "int") this.fail(e, "++ and -- need an integer");
      const one = this.literal(1n, place.type, e);
      const op = e.operator === ts.SyntaxKind.PlusPlusToken ? ts.SyntaxKind.PlusToken : ts.SyntaxKind.MinusToken;
      this.line(place.write(this.arith(op, { c: place.read, type: place.type }, one, e).c) + ";");
      return;
    }
    // These return whether a proof or signature holds and fail nothing by themselves: a bare call checks nothing.
    const checker = this.verifierCall(e);
    if (checker) this.fail(e, VERIFIER_UNUSED(checker, "is discarded"));
    if (ts.isCallExpression(e)) {
      this.call(e, topLevel);
      return;
    }
    if (ts.isVoidExpression(e)) this.fail(e, "void is not supported: call the function as a statement (its result is then unused)");
    this.fail(e, "this expression has no effect; only assignments and calls can be statements");
  }

  /**
   * `x ||= b`, `x &&= b` (booleans) and `x ??= b` (Options), as JS runs them: the place is found once, its value read,
   * and only when that decides it (false, true, empty) is `b` evaluated and written; otherwise nothing runs or is
   * written.
   */
  protected logicalAssign(e: ts.BinaryExpression, op: ts.SyntaxKind) {
    const word = ts.tokenToString(op as ts.SyntaxKind)!;
    const target = e.left;
    if (this.writesThroughVec(target) && this.mayResizeVecs(e.right))
      this.fail(target, "the right side may change this Vec (a helper, closure or push/pop/clear); store its result in a local first");
    if (op === ts.SyntaxKind.QuestionQuestionEqualsToken) {
      // An Option of a struct or an array is a place of its own: written whole, as `=` writes it.
      const r = this.probe(() => this.ref(target));
      if (r?.type.kind === "option" && (r.type.inner.kind === "struct" || r.type.inner.kind === "array")) {
        const ref = this.ref(target)!;
        if (!ref.writable) this.fail(target, this.readOnly(ref));
        this.assertNotAliased(this.pathsOf(target), target);
        this.line(`if (!${ref.lv}.some) {`);
        this.block(() => this.writeAggregate(ref, e.right));
        this.line(`}`);
        return;
      }
    }
    const place = this.place(target);
    let test: string;
    if (op === ts.SyntaxKind.QuestionQuestionEqualsToken) {
      if (place.type.kind !== "option") this.fail(e, `??= needs an Option on the left (${typeName(place.type)} is never null): write ${target.getText()} = …`);
      const cur = this.tmp("opt");
      this.line(`${optC(place.type.inner)} ${cur} = ${place.read};`);
      test = `!${cur}.some`;
    } else {
      if (place.type.kind !== "bool")
        this.fail(
          e,
          `${word} works on booleans; on ${typeName(place.type)} JavaScript would test ${place.type.kind === "int" ? "for 0n" : "truthiness"}: write if (…) ${target.getText()} = …`,
        );
      test = op === ts.SyntaxKind.BarBarEqualsToken ? `!(${place.read})` : `(${place.read})`;
    }
    this.line(`if (${test}) {`);
    this.block(() => {
      const value = this.expect(this.expr(e.right, place.type), place.type, e.right);
      this.line(place.write(value.c) + ";");
    });
    this.line(`}`);
  }

  protected assign(target: ts.Expression, valueNode: ts.Expression, op?: ts.BinaryOperator, topLevel = false) {
    // The place is resolved before the right side runs (JS order). A right side that can resize a Vec of the account
    // would move the element out from under it: the write would land in the bytes that follow.
    if (this.writesThroughVec(target) && this.mayResizeVecs(valueNode))
      this.fail(target, "the right side may change this Vec (a helper, closure or push/pop/clear); store its result in a local first");
    if (op !== undefined) {
      const place = this.place(target);
      let current: Value = { c: place.read, type: place.type };
      if (place.type.kind === "string") {
        // s += x: concatenation into a fresh heap string (x may be a string, integer or boolean).
        if (op !== ts.SyntaxKind.PlusToken) this.fail(target, "strings support += only");
        // Account text is read before the right side runs (which may change it), as in JS.
        let cur = current.c;
        if (!/^\w+$/.test(cur)) {
          cur = this.tmp("cur");
          this.line(`TS_Str ${cur};`);
          this.line(`TS_TRY(ts_str_copy(${current.c}, &${cur}));`);
        }
        // A local grows in place when it is the newest heap string (a loop of `s += …` copies each piece once); a
        // template on the right is appended piece by piece.
        const local = cur === current.c && place.write("X") === `${cur} = X`;
        const bare = (e: ts.Expression): ts.Expression => (ts.isParenthesizedExpression(e) ? bare(e.expression) : e);
        const rhsNode = bare(valueNode);
        // JS reads the left side before the right side runs. A right side that assigns the local (a closure called in
        // it) leaves the local's old text in a snapshot taken before it ran (settle), which is then appended to and
        // stored; otherwise the local itself is appended to, as before.
        const mark = this.lines.length;
        const old = () => this.settle({ c: cur, type: STRING }, mark).c;
        if (local && ts.isTemplateExpression(rhsNode)) {
          const pieces = this.templatePieces(rhsNode);
          const to = old();
          if (pieces.text !== undefined)
            this.line(`TS_TRY(ts_str_append(&${to}, ts_str((const uint8_t *)${cString(pieces.text)}, ${Buffer.byteLength(pieces.text, "utf8")})));`);
          else if (pieces.only !== undefined) this.line(`TS_TRY(ts_str_append(&${to}, ${pieces.only}));`);
          else this.line(`TS_TRY(ts_str_append_parts(&${to}, ${pieces.arr}, ${pieces.n}));`);
          if (to !== cur) this.line(place.write(to) + ";");
          return;
        }
        const rhs = this.toText(valueNode);
        const from = old();
        if (local) {
          this.line(`TS_TRY(ts_str_append(&${from}, ${rhs}));`);
          if (from !== cur) this.line(place.write(from) + ";");
          return;
        }
        const t = this.tmp("cat");
        this.line(`TS_Str ${t};`);
        this.line(`TS_TRY(ts_str_concat(${from}, ${rhs}, &${t}));`);
        this.line(place.write(t) + ";");
        return;
      }
      const mark = this.lines.length;
      // `x <<= n` / `x >>= n`: the amount has a type of its own, as in `x << n` (a literal is a u64).
      const shift = op === ts.SyntaxKind.LessThanLessThanToken || op === ts.SyntaxKind.GreaterThanGreaterThanToken;
      let rhs: Value;
      if (shift) {
        rhs = this.expr(valueNode);
        if (rhs.literal !== undefined) rhs = this.literal(rhs.literal, U64, valueNode);
        if (rhs.type.kind !== "int") this.fail(valueNode, "shift amounts must be integers");
      } else {
        rhs = this.expr(valueNode, place.type);
        // `n += x` with an f64 on either side is the operator on an f64, refused as such (not as a conversion).
        this.refuseF64(target, `${ts.tokenToString(op)}=`, current, rhs);
        rhs = this.expect(rhs, place.type, valueNode);
      }
      current = this.settle(current, mark);
      this.refuseF64(target, `${ts.tokenToString(op)}=`, current, rhs);
      this.line(place.write(this.arith(op, current, rhs, target).c) + ";");
      return;
    }
    // JS evaluates the target (`a.get(i).x`: which element) before the right side. The exception is
    // `acct.field = acct.create(...)`, which must create the account before the field can be touched.
    // `fixedVec([…])` is a value written in place, not a call.
    const isCall = ts.isCallExpression(valueNode) && !this.isStorageCall(valueNode) && this.exportName(valueNode.expression) !== "fixedVec";
    const createsFirst = isCall && ts.isPropertyAccessExpression(valueNode.expression) && ["create", "createIfNeeded"].includes(valueNode.expression.name.text);
    let raw = createsFirst ? this.call(valueNode as ts.CallExpression, topLevel) : undefined;
    if (createsFirst && !raw) this.fail(valueNode, "this call does not produce a value");
    // A helper's struct result is copied like any struct (the target first, as JS evaluates it first).
    const structCall =
      isCall && ts.isIdentifier((valueNode as ts.CallExpression).expression)
        ? this.helperOf(valueNode as ts.CallExpression)?.returns?.kind === "struct"
        : false;
    // Whole arrays / structs: copy between identical layouts.
    const targetRef = isCall && !structCall ? undefined : this.ref(target);
    if (
      targetRef &&
      (targetRef.type.kind === "array" ||
        targetRef.type.kind === "struct" ||
        targetRef.type.kind === "dataEnum" ||
        (targetRef.type.kind === "vec" && (targetRef.type.cap !== undefined || !!targetRef.type.heap)) ||
        (targetRef.type.kind === "option" && targetRef.type.inner.kind === "struct"))
    ) {
      if (!targetRef.writable) this.fail(target, this.readOnly(targetRef));
      this.assertNotAliased(this.pathsOf(target), target);
      this.writeAggregate(targetRef, valueNode);
      return;
    }
    const place = this.place(target);
    if (isCall && !createsFirst) {
      raw = this.call(valueNode as ts.CallExpression, topLevel);
      if (!raw) this.fail(valueNode, "this call does not produce a value");
    }
    let value = this.expect(raw ?? this.expr(valueNode, place.type), place.type, valueNode);
    // A local, or a string field of a variable enum (a view), keeps its own copy of account text.
    if (ts.isIdentifier(target) || (value.type.kind === "string" && this.peekKind(target) === "string")) value = this.ownedString(value);
    this.line(place.write(value.c) + ";");
  }
}

/** The expressions of a comma list (`i++, j--` in a for loop's update or initializer), left to right. */
function commaList(e: ts.Expression): ts.Expression[] {
  while (ts.isParenthesizedExpression(e)) e = e.expression;
  if (ts.isBinaryExpression(e) && e.operatorToken.kind === ts.SyntaxKind.CommaToken) return [...commaList(e.left), ...commaList(e.right)];
  return [e];
}

/** Why a statement is refused (`ts.SyntaxKind[kind]` names some kinds by an alias, such as LastStatement). */
function statementMessage(kind: ts.SyntaxKind): string {
  const top: Partial<Record<ts.SyntaxKind, string>> = {
    [ts.SyntaxKind.InterfaceDeclaration]: "interfaces",
    [ts.SyntaxKind.TypeAliasDeclaration]: "type aliases",
    [ts.SyntaxKind.EnumDeclaration]: "enums",
  };
  const what = top[kind];
  if (what) return `${what} are declared at the top level of a file, not inside a function`;
  return `${ts.SyntaxKind[kind]} is not supported in TypeSOL`;
}
