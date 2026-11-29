import ts from "typescript";
import { base58 } from "../../keys.js";
import { calleeName, resolveValueType } from "../analyze.js";
import { INT_INFO, unsignedC, type FieldType, type IntName, type ScalarType, type ValueType, optionKey, sameType, typeName } from "../model.js";
import {
  U64,
  U8,
  I64,
  BOOL,
  PUBKEY,
  STRING,
  HASH,
  F64_TEXT,
  F64_TO_INT,
  INT_TO_F64,
  type Value,
  cString,
  intLiteral,
  scalarStorageC,
  optC,
  valueC,
  vecCount,
} from "./shared.js";
import { StorageEmitter } from "./storage.js";
import { unsupportedSyntax } from "../hints.js";

/**
 * Expressions: literals, operators with checked arithmetic, property reads, conditionals, text and casts.
 */
export abstract class ExpressionEmitter extends StorageEmitter {
  /**
   * An f64 is held as its IEEE 754 bits in a u64 and TypeSOL has no float arithmetic: an integer operator on one
   * would work on the bits (1.0 + 1.0 would add 0x3FF0… twice), so every operator with an f64 operand is refused.
   * Equality too: the bits are not the number (NaN would equal itself, 0 would not equal -0), so comparing them is
   * written out as f64Bits(a) === f64Bits(b).
   */
  protected refuseF64(node: ts.Node, what: string, ...values: Value[]): void {
    const isF64 = (t: ValueType): boolean => (t.kind === "int" && t.f64 === true) || (t.kind === "option" && isF64(t.inner));
    if (!values.some((v) => isF64(v.type))) return;
    if (what === "===" || what === "!==" || what === "==" || what === "!=" || what === "switch")
      this.fail(
        node,
        `${what} on an f64 is not supported: an f64 is held as its IEEE 754 bits, and equal bits are not equal numbers (NaN would equal itself, 0 would not equal -0); to compare the bits, write f64Bits(a) === f64Bits(b)`,
      );
    this.fail(
      node,
      `${what} on an f64 is not supported: an f64 is held as its IEEE 754 bits and there is no float arithmetic (this would compute on the bits); compute in integers and make the result with f64FromBits(bits), or take an f64's bits with f64Bits(x)`,
    );
  }

  protected expect(v: Value, want: ValueType | undefined, node: ts.Node): Value {
    if (v.isNull) {
      if (want?.kind !== "option") this.fail(node, "null is only valid where an Option<T> is expected");
      return { c: `((${optC(want.inner)}){0})`, type: want };
    }
    if (!want) {
      if (v.literal !== undefined && v.type.kind === "int") return this.literal(v.literal, U64, node);
      return v;
    }
    if (want.kind === "option" && v.type.kind !== "option") {
      // Wrap a plain value: Some(v).
      const inner = this.expect(v, want.inner, node);
      const stored = inner.type.kind === "pubkey" ? `*(${inner.c})` : inner.type.kind === "bool" ? `(uint8_t)(${inner.c})` : inner.c;
      return { c: `((${optC(want.inner)}){1, ${stored}})`, type: want };
    }
    if (v.type.kind === "option" && want.kind !== "option") return this.expect(this.unwrap(v, node), want, node);
    this.refuseF64Conversion(node, v.type, want);
    if (v.literal !== undefined && want.kind === "int") return this.literal(v.literal, want, node);
    if (!sameType(v.type, want)) this.fail(node, `expected ${typeName(want)}, got ${typeName(v.type)}`);
    return v;
  }

  /**
   * An f64 is not an integer: its u64 of bits never becomes an integer's value, nor an integer an f64's, without
   * saying so with f64Bits(x) / f64FromBits(bits). (Options are compared by their inner types.)
   */
  /** An f64 as text (a template, log()): the digits would be its bits' integer, not the number. */
  protected refuseF64Text(node: ts.Node, t: ValueType): void {
    const inner = t.kind === "option" ? (t.inner as ValueType) : t;
    if (inner.kind === "int" && inner.f64) this.fail(node, F64_TEXT);
  }

  protected refuseF64Conversion(node: ts.Node, from: ValueType, to: ValueType): void {
    const inner = (t: ValueType): ValueType => (t.kind === "option" ? (t.inner as ValueType) : t);
    const a = inner(from);
    const b = inner(to);
    if (a.kind !== "int" || b.kind !== "int" || !a.f64 === !b.f64) return;
    if (a.f64) this.fail(node, F64_TO_INT(typeName(b)));
    this.fail(node, INT_TO_F64(typeName(a)));
  }

  /**
   * Use an Option's value. TypeScript only allows this after narrowing (`x !== null`), so the runtime
   * check is a backstop: an empty option aborts with 5108.
   */
  protected unwrap(v: Value, node: ts.Node): Value {
    if (v.type.kind !== "option") return v;
    const inner = v.type.inner;
    if ((inner as { kind: string }).kind === "struct") this.fail(node, "read the fields of an Option<struct> after checking it is not null");
    const t = this.tmp("opt");
    this.line(`${optC(inner)} ${t} = ${v.c};`);
    this.line(`if (!${t}.some) TS_FAIL(TS_ERR_UNWRAP, "TypeSOL: option is empty");`);
    void node;
    if (inner.kind === "pubkey") return { c: `(&${t}.v)`, type: inner };
    if (inner.kind === "bool") return { c: `(${t}.v != 0)`, type: inner };
    return { c: `${t}.v`, type: inner };
  }

  /**
   * `acct?.field` on an optional account, `x.home?.field` on an Option<struct> place: the field as an Option, empty
   * when the account was left out / the option is empty. (A method call through `?.` is not supported.)
   */
  protected optionalChain(node: ts.PropertyAccessExpression): Value {
    const base = node.expression;
    const optAccount = this.accountAt(base);
    let present: string;
    if (optAccount?.optional) present = `a_${optAccount.name} != NULL`;
    else {
      const r = this.ref(base);
      if (!r || r.type.kind !== "option" || r.type.inner.kind !== "struct")
        this.fail(node, "?. works on optional accounts and Option<struct> values (other values are never null)");
      present = `${r.lv}.some`;
    }
    // The same access without `?.`, lowered where the base is known to be there.
    const f = ts.factory;
    const plain = f.createPropertyAccessExpression(base, node.name);
    ts.setTextRange(plain, node);
    (plain as { parent?: ts.Node }).parent = node.parent;
    const t = this.tmp("oc");
    const declAt = this.lines.length;
    this.line(`/* ${t} */`);
    let inner: ValueType | undefined;
    this.line(`if (${present}) {`);
    this.block(() => {
      const v = this.expr(plain);
      const typed = v.literal !== undefined ? this.literal(v.literal, U64, node) : v;
      if (typed.type.kind === "option") {
        inner = typed.type.inner as ValueType;
        this.line(`ts_memcpy(&${t}, &${typed.c}, sizeof(${t}));`);
        return;
      }
      if (typed.type.kind !== "int" && typed.type.kind !== "bool" && typed.type.kind !== "pubkey" && typed.type.kind !== "enum")
        this.fail(node, `?. gives an Option, so the field must be an integer, boolean, Pubkey or enum, not ${typeName(typed.type)}`);
      inner = typed.type;
      this.line(`${t}.some = 1;`);
      this.line(inner.kind === "pubkey" ? `${t}.v = *(${typed.c});` : `${t}.v = ${typed.c};`);
    });
    this.line(`}`);
    const scalar = inner as ScalarType;
    this.model.options.set(optionKey(scalar), scalar);
    this.lines[declAt] = `${"  ".repeat(this.indent)}${optC(scalar)} ${t};\n${"  ".repeat(this.indent)}ts_memzero(&${t}, sizeof(${t}));`;
    return { c: t, type: { kind: "option", inner: scalar } as ValueType };
  }

  /**
   * `xs.find(cb)!.a.b` and `xs.find(cb)?.a` on a list of structs: the element is located with findIndex, then read as
   * `xs.get(i).a.b`. With `!` an element that is not found fails the instruction (5108, as `x!` on an empty Option);
   * with `?.` the field comes back as an Option, empty when nothing matched. Undefined for any other expression.
   */
  protected foundAccess(node: ts.Expression, hint?: ValueType): Value | undefined {
    if (!ts.isPropertyAccessExpression(node)) return undefined;
    const names: ts.MemberName[] = [];
    let e: ts.Expression = node;
    let optional = false;
    while (ts.isPropertyAccessExpression(e)) {
      names.unshift(e.name);
      if (e.questionDotToken) optional = true;
      e = e.expression;
      while (ts.isParenthesizedExpression(e)) e = e.expression;
    }
    let bang = false;
    if (ts.isNonNullExpression(e)) {
      bang = true;
      e = e.expression;
      while (ts.isParenthesizedExpression(e)) e = e.expression;
    }
    if (!ts.isCallExpression(e) || !ts.isPropertyAccessExpression(e.expression) || e.expression.name.text !== "find") return undefined;
    if (!bang && !optional) return undefined;
    if (bang && optional) return undefined; // `find(…)!.x?.y`: not this shape
    const list = e.expression.expression;
    if (this.isRemaining(list)) return undefined;
    const f = ts.factory;
    const place = <T extends ts.Node>(n: T): T => {
      ts.setTextRange(n, node);
      (n as { parent?: ts.Node }).parent = node.parent;
      return n;
    };
    const findIndex = place(f.createCallExpression(place(f.createPropertyAccessExpression(list, "findIndex")), undefined, e.arguments));
    const at = this.expr(findIndex);
    const found = this.tmp("found");
    this.line(`int64_t ${found} = ${at.c};`);
    const index = `__found${this.temp++}`;
    this.scopes.at(-1)!.set(index, { c: `((uint64_t)${found})`, type: U64, mutable: false });
    let access: ts.Expression = place(
      f.createCallExpression(place(f.createPropertyAccessExpression(list, "get")), undefined, [place(f.createIdentifier(index))]),
    );
    for (const n of names) access = place(f.createPropertyAccessExpression(access, n as ts.Identifier));
    if (bang && !optional) {
      this.line(`if (${found} < 0) TS_FAIL(TS_ERR_UNWRAP, "TypeSOL: find matched no element");`);
      return this.expr(access, hint);
    }
    // `?.`: an Option of the field, empty when nothing matched.
    const t = this.tmp("oc");
    const declAt = this.lines.length;
    this.line(`/* ${t} */`);
    let inner: ValueType | undefined;
    this.line(`if (${found} >= 0) {`);
    this.block(() => {
      const v = this.expr(access);
      const typed = v.literal !== undefined ? this.literal(v.literal, U64, node) : v;
      if (typed.type.kind === "option") {
        inner = typed.type.inner as ValueType;
        this.line(`ts_memcpy(&${t}, &${typed.c}, sizeof(${t}));`);
        return;
      }
      if (typed.type.kind !== "int" && typed.type.kind !== "bool" && typed.type.kind !== "pubkey" && typed.type.kind !== "enum")
        this.fail(node, `?. gives an Option, so the field must be an integer, boolean, Pubkey or enum, not ${typeName(typed.type)}`);
      inner = typed.type;
      this.line(`${t}.some = 1;`);
      this.line(inner.kind === "pubkey" ? `${t}.v = *(${typed.c});` : `${t}.v = ${typed.c};`);
    });
    this.line(`}`);
    const scalar = inner as ScalarType;
    this.model.options.set(optionKey(scalar), scalar);
    this.lines[declAt] = `${"  ".repeat(this.indent)}${optC(scalar)} ${t};\n${"  ".repeat(this.indent)}ts_memzero(&${t}, sizeof(${t}));`;
    return { c: t, type: { kind: "option", inner: scalar } as ValueType };
  }

  protected literal(value: bigint, type: ValueType, node: ts.Node): Value {
    if (type.kind !== "int") this.fail(node, `expected ${typeName(type)}, got an integer literal`);
    const info = INT_INFO[type.name];
    if (value < info.min || value > info.max) this.fail(node, `${value} does not fit in ${type.name}`);
    return { c: intLiteral(value, type.name), type };
  }

  protected expr(node: ts.Expression, hint?: ValueType): Value {
    if (ts.isParenthesizedExpression(node)) return this.expr(node.expression, hint);
    // `x as T`: an annotation the value must already match (no conversion: use u8(x) etc. for that). Inside a
    // generic helper it names the instance's type: `return (a + b) as T`.
    if (ts.isAsExpression(node) || ts.isSatisfiesExpression(node)) {
      if (ts.isAsExpression(node) && ts.isTypeReferenceNode(node.type) && ts.isIdentifier(node.type.typeName) && node.type.typeName.text === "const")
        return this.expr(node.expression, hint);
      const t = resolveValueType(node.type, this.scope);
      if ((!t || t.kind === "vecArg" || t.kind === "dataEnumArg") && ts.isSatisfiesExpression(node))
        this.fail(node.type, `satisfies ${node.type.getText()} is not supported here: annotate the binding instead (const q: ${node.type.getText()} = …)`);
      if (!t || t.kind === "vecArg" || t.kind === "dataEnumArg")
        this.fail(node.type, "`as` names an integer, boolean, Pubkey, enum, option or string type the value already has");
      const v = this.expr(node.expression, t);
      if (!v.isNull) this.refuseF64Conversion(node, v.type, t);
      // Not a conversion: `x as u64 | null` does not make an Option of a u64.
      if (v.literal === undefined && !v.isNull && !sameType(v.type, t))
        this.fail(node, `this is a ${typeName(v.type)}, not a ${typeName(t)}: \`as\` does not convert (use u64(x) and the like for integers)`);
      return this.expect(v, t, node.expression);
    }
    // `x!` on an Option: its value, aborting with 5108 when it is empty (JS would carry the null on).
    if (ts.isNonNullExpression(node)) {
      const v = this.expr(node.expression, hint && hint.kind !== "option" ? ({ kind: "option", inner: hint } as ValueType) : hint);
      if (v.type.kind !== "option") this.fail(node, "! works on Option values and optional accounts (acct!.field); check other values with `x !== null`");
      return this.unwrap(v, node);
    }
    const viaFind = this.foundAccess(node, hint);
    if (viaFind) return viaFind;
    if (ts.isPropertyAccessExpression(node) && node.questionDotToken) return this.optionalChain(node);
    const unbanged = this.withoutBang(node);
    if (unbanged) return this.expr(unbanged, hint);
    this.noOptionalChain(node);
    if (ts.isBigIntLiteral(node)) {
      const value = BigInt(node.text.slice(0, -1).replace(/_/g, ""));
      if (hint?.kind === "int") return this.literal(value, hint, node);
      return { c: intLiteral(value, "u64"), type: U64, literal: value };
    }
    if (ts.isNumericLiteral(node))
      this.fail(
        node,
        /^\d+$/.test(node.text)
          ? `use a bigint literal (${node.text}n): TypeSOL integers are bigints`
          : "TypeSOL has no floating-point numbers: use integers in base units (e.g. lamports, or a fixed-point scale)",
      );
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
      const len = Buffer.byteLength(node.text, "utf8");
      return { c: `ts_str((const uint8_t *)${cString(node.text)}, ${len})`, type: STRING, stringLiteral: node.text };
    }
    if (ts.isTemplateExpression(node)) {
      // `a${x}b${y}c`: one join on the heap (or a literal when every piece is known at compile time).
      const pieces = this.templatePieces(node);
      if (pieces.only !== undefined) return { c: pieces.only, type: STRING };
      if (pieces.text !== undefined)
        return { c: `ts_str((const uint8_t *)${cString(pieces.text)}, ${Buffer.byteLength(pieces.text, "utf8")})`, type: STRING, stringLiteral: pieces.text };
      const t = this.tmp("tpl");
      this.line(`TS_Str ${t};`);
      this.line(`TS_TRY(ts_str_join(${pieces.arr}, ${pieces.n}, &${t}));`);
      return { c: t, type: STRING };
    }
    if (node.kind === ts.SyntaxKind.NullKeyword) return { c: "", type: BOOL, isNull: true };
    if (node.kind === ts.SyntaxKind.TrueKeyword) return { c: "true", type: BOOL };
    if (node.kind === ts.SyntaxKind.FalseKeyword) return { c: "false", type: BOOL };
    if (ts.isIdentifier(node)) {
      const l = this.lookup(node.text);
      if (l) {
        if (l.closure)
          this.fail(
            node,
            `"${node.text}" is a function: call it (${node.text}(…)), bind it with const, or pass it to a helper or list method; it cannot be stored or returned as a value`,
          );
        if (l.type.kind === "array") this.fail(node, `"${node.text}" is an array; use .get(i)`);
        if (l.type.kind === "vec" || l.type.kind === "rawArray") this.fail(node, `"${node.text}" is a list; use .get(i) and .length`);
        if (l.type.kind === "rbTree") this.fail(node, `"${node.text}" is a RedBlackTree; use its methods (get, insert, remove, min, max, for … of)`);
        if (l.type.kind === "remaining") return { c: l.c, type: l.type };
        return l.type.kind === "pubkey" && !l.ptr ? { c: `(&${l.c})`, type: l.type } : { c: l.c, type: l.type };
      }
      const k = this.model.constants.get(node.text);
      if (k) {
        if (typeof k.value === "boolean") return { c: k.value ? "true" : "false", type: BOOL };
        if (k.value === null) this.fail(node, `${k.name} = null only tells failures to log nothing; it is not a value`);
        if (typeof k.value === "object") return { c: `(&TSK_${k.name})`, type: PUBKEY };
        if (typeof k.value === "string") {
          const len = Buffer.byteLength(k.value, "utf8");
          return { c: `ts_str((const uint8_t *)${cString(k.value)}, ${len})`, type: STRING, stringLiteral: k.value };
        }
        if (k.type) return this.literal(k.value, k.type, node);
        if (hint?.kind === "int") return this.literal(k.value, hint, node);
        return { c: intLiteral(k.value, k.value < 0n ? "i64" : "u64"), type: k.value < 0n ? I64 : U64, literal: k.value };
      }
      const exported = this.exportName(node);
      if (exported === "TOKEN_ACCOUNT_SIZE" || exported === "MINT_SIZE") {
        const v = exported === "MINT_SIZE" ? 82n : 165n;
        return hint?.kind === "int" ? this.literal(v, hint, node) : { c: intLiteral(v, "u64"), type: U64, literal: v };
      }
      if (this.accounts.has(node.text)) this.fail(node, `"${node.text}" is an account; use ${node.text}.key for its address`);
      if (this.isGroup(node.text)) this.fail(node, `"${node.text}" is a group of accounts; use one of its fields (${node.text}.…)`);
      if (calleeName(node, this.model.helperDecls, this.checker) || this.model.helpers.has(node.text))
        this.fail(
          node,
          `"${node.text}" is a function: call it (${node.text}(…)), bind it with const, or pass it to a helper or list method; it cannot be stored or returned as a value`,
        );
      this.fail(node, `unknown name "${node.text}"`);
    }
    if (ts.isPropertyAccessExpression(node)) return this.property(node);
    if (ts.isPrefixUnaryExpression(node)) {
      if (node.operator === ts.SyntaxKind.ExclamationToken) {
        const v = this.expect(this.expr(node.operand, BOOL), BOOL, node.operand);
        return { c: `(!${v.c})`, type: BOOL };
      }
      if (node.operator === ts.SyntaxKind.MinusToken) {
        if (ts.isBigIntLiteral(node.operand)) {
          const value = -BigInt(node.operand.text.slice(0, -1).replace(/_/g, ""));
          return this.literal(value, hint?.kind === "int" ? hint : I64, node);
        }
        const v = this.expr(node.operand, hint);
        this.refuseF64(node, "unary -", v);
        if (v.type.kind !== "int" || !INT_INFO[v.type.name].signed) this.fail(node, "unary minus needs a signed integer (i8 … i128)");
        return this.arith(ts.SyntaxKind.MinusToken, { c: intLiteral(0n, v.type.name), type: v.type }, v, node);
      }
      if (node.operator === ts.SyntaxKind.TildeToken) {
        // Bitwise not within the type's width (for signed types this equals JS's -(x + 1)).
        const v = this.expr(node.operand, hint);
        this.refuseF64(node, "~", v);
        const typed = v.literal !== undefined ? this.literal(v.literal, hint?.kind === "int" ? hint : U64, node) : v;
        if (typed.type.kind !== "int") this.fail(node, "~ needs an integer");
        if (typed.type.name === "u256") return { c: `ts_u256_bit(${typed.c}, ts_u256_lit(~0ULL, ~0ULL, ~0ULL, ~0ULL), 2)`, type: typed.type };
        return { c: `((${INT_INFO[typed.type.name].c})~${typed.c})`, type: typed.type };
      }
      if (node.operator === ts.SyntaxKind.PlusPlusToken || node.operator === ts.SyntaxKind.MinusMinusToken) this.fail(node, incrementAsValue(node));
      this.fail(node, "this operator is not supported");
    }
    if (ts.isPostfixUnaryExpression(node)) this.fail(node, incrementAsValue(node));
    if (ts.isVoidExpression(node)) this.fail(node, "void is not supported: call the function as a statement (its result is then unused)");
    if (ts.isNewExpression(node))
      this.fail(
        node,
        `new is not supported: ${/^new\s+(Map|Set)\b/.test(node.getText()) ? "a program has no Map or Set; keep entries in a FixedVec<T, N> of structs (or a FixedArray), or one account per key (a PDA)" : "there are no classes; build structs with object literals and lists with fixedVec([…]) / fixedArray<T, N>(fill)"}`,
      );
    if (ts.isBinaryExpression(node)) return this.binary(node, hint);
    if (ts.isConditionalExpression(node)) return this.conditional(node, hint);
    if (ts.isArrayLiteralExpression(node))
      this.fail(node, "arrays are only allowed inline as seeds/CPI lists; declare local arrays with fixedArray<T, N>(fill)");
    if (ts.isObjectLiteralExpression(node))
      this.fail(
        node,
        "an object literal needs a struct type here: give it one (const p: Point = { … }), or pass it where one is known (emit<T>(…), a helper's struct parameter, a struct field, storeBorsh<T>(…))",
      );
    if (ts.isCallExpression(node)) {
      const h = this.handle(node);
      if (h) return { c: h, type: { kind: "account" } };
      const r = this.ref(node);
      if (r) return this.readStorage(r, node);
      const v = this.call(node, false);
      if (!v && ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === "pop")
        this.fail(node, "pop() returns integers, booleans, Pubkeys and strings; for structs read .get(length - 1) first, then pop()");
      if (!v) this.fail(node, "this call does not produce a value");
      return v;
    }
    this.fail(node, unsupportedSyntax(node.kind, "expression"));
  }

  protected property(node: ts.PropertyAccessExpression): Value {
    const field = node.name.text;
    const view = this.viewProperty(node);
    if (view) return view;
    // A BigVec's room: the elements the account holds past the struct.
    if (field === "capacity" && this.peekKind(node.expression) === "vec") {
      const r = this.ref(node.expression);
      if (r?.vec?.big !== undefined && !r.vec.slice) return { c: r.vec.big, type: U64 };
    }
    if (field === "length") {
      if (this.isRemaining(node.expression)) return { c: `((uint64_t)(params->ka_num - ${this.remainingBase(node.expression)}))`, type: U64 };
      const sysvar = this.instructionsParam(node.expression);
      if (sysvar) {
        this.assertUsable(sysvar, node.expression);
        const t = this.tmp("ixn");
        this.line(`uint64_t ${t};`);
        this.line(`TS_TRY(ts_ix_count(a_${sysvar.name}, &${t}));`);
        return { c: t, type: U64 };
      }
      // The number of elements a map / filter chain gives: counted, nothing stored.
      if (this.isPipeline(node.expression)) {
        const n = this.tmp("count");
        this.line(`uint64_t ${n} = 0;`);
        this.eachElement(node.expression, node, { index: `__ln${this.temp++}`, ci: this.tmp("ln_i") }, () => this.line(`${n}++;`));
        return { c: n, type: U64 };
      }
      const arr = this.ref(node.expression);
      if (arr?.type.kind === "array") return { c: `${arr.type.len}ULL`, type: U64 };
      if (arr?.type.kind === "vec") return { c: vecCount(arr.vec!), type: U64 };
      if (ts.isIdentifier(node.expression)) {
        const l = this.lookup(node.expression.text);
        if (l?.type.kind === "vecArg") return { c: `((uint64_t)${l.c}.len)`, type: U64 };
      }
      // A slice of a Vec argument or the instruction data.
      if (this.isVecArgView(node.expression)) return { c: `((uint64_t)${this.vecArgView(node.expression)!.c}.len)`, type: U64 };
      let what = "this value";
      try {
        what = this.checker.typeToString(this.checker.getTypeAtLocation(node.expression));
      } catch {
        // a synthetic node: no type to name
      }
      if (/^string$|^FixedString/.test(what)) this.fail(node, "use byteLength(s) for strings; .length is available on arrays, Vecs and remainingAccounts()");
      this.fail(node, `.length is available on arrays, Vecs, map / filter chains and remainingAccounts(), not on ${what}`);
    }
    if (this.isEpochRewards(node.expression)) {
      const er = this.expr(node.expression).c;
      const fields: Record<string, Value> = {
        distributionStartingBlockHeight: { c: `(${er}.distribution_starting_block_height)`, type: U64 },
        numPartitions: { c: `(${er}.num_partitions)`, type: U64 },
        parentBlockhash: { c: `(&${er}.parent_blockhash)`, type: HASH },
        totalPoints: { c: `(${er}.total_points)`, type: { kind: "int", name: "u128" } },
        totalRewards: { c: `(${er}.total_rewards)`, type: U64 },
        distributedRewards: { c: `(${er}.distributed_rewards)`, type: U64 },
        active: { c: `(${er}.active != 0)`, type: BOOL },
      };
      const v = Object.hasOwn(fields, field) ? fields[field] : undefined;
      if (!v) this.fail(node.name, `EpochRewards has ${Object.keys(fields).join(", ")}, not ${field}`);
      return v;
    }
    if (this.isTxIx(node.expression)) {
      const ix = this.expr(node.expression);
      if (field === "programId") return { c: `(${ix.c}.program_id)`, type: PUBKEY };
      if (field === "accountsLength") return { c: `((uint64_t)${ix.c}.num_accounts)`, type: U64 };
      if (field === "dataLength") return { c: `((uint64_t)${ix.c}.data_len)`, type: U64 };
      this.fail(node.name, `a TransactionInstruction has programId, accountsLength and dataLength, not ${field}`);
    }
    const h = this.handle(node.expression);
    // `sysvarAt<StakeHistorySysvar>(acct)`: its count and newest epoch, as on a StakeHistorySysvar parameter.
    const sysvar = h && ts.isIdentifier(node.expression) ? this.lookup(node.expression.text)?.type : undefined;
    if (h && sysvar?.kind === "account" && sysvar.program?.kind === "stakeHistory") {
      if (field === "count") return { c: `ts_read_le(${h}->data, 8)`, type: U64 };
      if (field === "latestEpoch") return { c: `(${h}->data_len >= 16 && ts_read_le(${h}->data, 8) ? ts_read_le(${h}->data + 8, 8) : 0)`, type: U64 };
    }
    if (h) {
      switch (field) {
        case "key":
          return { c: `&${h}->key`, type: PUBKEY };
        case "owner":
          return { c: `&${h}->owner`, type: PUBKEY };
        case "lamports":
          return { c: `${h}->lamports`, type: U64 };
        case "dataLen":
          return { c: `${h}->data_len`, type: U64 };
        case "isSigner":
          return { c: `${h}->is_signer`, type: BOOL };
        case "isWritable":
          return { c: `${h}->is_writable`, type: BOOL };
        case "executable":
          return { c: `${h}->executable`, type: BOOL };
      }
      this.fail(node.name, `remaining accounts expose key, owner, lamports, dataLen, isSigner, isWritable and executable, not ${field}`);
    }
    // A struct loaded with loadAccount / loadAccountMut is also its account: key, lamports, dataLen, isSigner, isWritable.
    if (ts.isIdentifier(node.expression)) {
      const l = this.lookup(node.expression.text);
      // A field of the struct by that name comes first (as before loaded structs were accounts too).
      const own = l?.loaded && this.model.structs.get(l.loaded.struct)?.fields.some((f) => f.name === field);
      const acct = own ? undefined : l?.loaded?.handle;
      if (acct && field === "key") return { c: `&${acct}->key`, type: PUBKEY };
      if (acct && field === "lamports") return { c: `${acct}->lamports`, type: U64 };
      if (acct && field === "dataLen") return { c: `${acct}->data_len`, type: U64 };
      if (acct && field === "isSigner") return { c: `${acct}->is_signer`, type: BOOL };
      if (acct && field === "isWritable") return { c: `${acct}->is_writable`, type: BOOL };
    }
    if (this.accountAt(node)) this.fail(node, `"${node.getText()}" is an account; use ${node.getText()}.key for its address`);
    if (this.isGroupValue(node)) this.fail(node, `"${node.getText()}" is a group of accounts; use one of its fields (${node.getText()}.…)`);
    if (ts.isIdentifier(node.expression) || this.accountAt(node.expression)) {
      const a = this.accountAt(node.expression);
      if (a) {
        const v = `a_${a.name}`;
        // The address is known before an Init account is created (Anchor seeds use `mint.key()` that way).
        if (field === "key" && !a.optional) return { c: `&${v}->key`, type: PUBKEY };
        this.assertUsable(a, node);
        if (field === "key") return { c: `&${v}->key`, type: PUBKEY };
        if (field === "lamports") return { c: `${v}->lamports`, type: U64 };
        if (field === "dataLen") return { c: `${v}->data_len`, type: U64 };
        if (field === "pdaBump") {
          const b = this.bumps.get(a.name);
          if (!b) this.fail(node, `pdaBump is available on Seeds<…> accounts and on Init/InitIfNeeded accounts after create()/createIfNeeded()`);
          return { c: b, type: U8 };
        }
        const k = a.kind;
        if (field === "isSigner") return { c: `${v}->is_signer`, type: BOOL };
        if (field === "isWritable") return { c: `${v}->is_writable`, type: BOOL };
        if (k.kind === "token") {
          if (field === "mint") return { c: `ts_token_mint(${v})`, type: PUBKEY };
          if (field === "owner") return { c: `ts_token_owner(${v})`, type: PUBKEY };
          if (field === "amount") return { c: `ts_token_amount(${v})`, type: U64 };
          // SPL token account layout: delegate COption<Pubkey> @72, state @108, is_native COption<u64> @109,
          // delegated_amount @121, close_authority COption<Pubkey> @129.
          if (field === "delegate") return this.coptionKey(`${v}->data + 72`);
          if (field === "isFrozen") return { c: `(${v}->data[108] == 2)`, type: BOOL };
          if (field === "isNative") return { c: `(ts_read_le(${v}->data + 109, 4) == 1)`, type: BOOL };
          if (field === "delegatedAmount") return { c: `ts_read_le(${v}->data + 121, 8)`, type: U64 };
          if (field === "closeAuthority") return this.coptionKey(`${v}->data + 129`);
          if (field === "tokenProgram") return { c: `&${v}->owner`, type: PUBKEY };
        }
        if (k.kind === "sbRandomness") {
          if (field === "seedSlot") return { c: `ts_read_le(${v}->data + TS_SB_RAND_SEED_SLOT, 8)`, type: U64 };
          if (field === "revealSlot") return { c: `ts_read_le(${v}->data + TS_SB_RAND_REVEAL_SLOT, 8)`, type: U64 };
          this.fail(node.name, "SwitchboardRandomness has seedSlot, revealSlot, value() and valueU64()");
        }
        if (k.kind === "stakeHistory") {
          if (field === "count") return { c: `ts_read_le(${v}->data, 8)`, type: U64 };
          if (field === "latestEpoch") return { c: `(${v}->data_len >= 16 && ts_read_le(${v}->data, 8) ? ts_read_le(${v}->data + 8, 8) : 0)`, type: U64 };
          this.fail(node.name, "StakeHistorySysvar has count, latestEpoch, has(epoch), effective(epoch), activating(epoch) and deactivating(epoch)");
        }
        if (k.kind === "slotHashes") {
          // u64 count, then (u64 slot, 32-byte hash) entries, newest first; the entry check ran at entry.
          if (field === "count") return { c: `ts_read_le(${v}->data, 8)`, type: U64 };
          if (field === "latestSlot") return { c: `ts_read_le(${v}->data + 8, 8)`, type: U64 };
          if (field === "latestHash") return { c: `((const SolPubkey *)(${v}->data + 16))`, type: HASH };
          this.fail(node.name, "SlotHashesSysvar has count, latestSlot and latestHash");
        }
        if (k.kind === "pyth") {
          // Raw fields of the update; pythPrice() is the checked read.
          const m = `${v}->data + pm_${a.name}`;
          if (field === "feedId") return { c: `((const SolPubkey *)(${m}))`, type: HASH };
          if (field === "price") return { c: `ts_le_i64(${m} + 32)`, type: I64 };
          if (field === "conf") return { c: `((uint64_t)ts_le_i64(${m} + 40))`, type: U64 };
          if (field === "exponent") return { c: `((int64_t)(int32_t)ts_read_le(${m} + 48, 4))`, type: I64 };
          if (field === "publishTime") return { c: `ts_le_i64(${m} + 52)`, type: I64 };
          if (field === "fullyVerified") return { c: `pf_${a.name}`, type: BOOL };
        }
        if (k.kind === "programData") {
          // UpgradeableLoaderState::ProgramData: u32 tag 3, u64 slot, Option<Pubkey> (u8 tag + 32 bytes).
          if (field === "deploySlot") return { c: `ts_read_le(${v}->data + 4, 8)`, type: U64 };
          if (field === "upgradeAuthority") {
            this.model.options.set("pubkey", PUBKEY);
            const t = this.tmp("ua");
            this.line(`${optC(PUBKEY)} ${t};`);
            this.line(`${t}.some = ${v}->data[12] == 1;`);
            this.line(`if (${t}.some) ts_memcpy(&${t}.v, ${v}->data + 13, 32); else ts_memzero(&${t}.v, 32);`);
            return { c: t, type: { kind: "option", inner: PUBKEY } };
          }
        }
        if (k.kind === "mint") {
          if (field === "decimals") return { c: `${v}->data[44]`, type: U8 };
          if (field === "supply") return { c: `ts_read_le(${v}->data + 36, 8)`, type: U64 };
          // mint_authority COption<Pubkey> @0, freeze_authority COption<Pubkey> @46.
          if (field === "mintAuthority") return this.coptionKey(`${v}->data`);
          if (field === "freezeAuthority") return this.coptionKey(`${v}->data + 46`);
          if (field === "tokenProgram") return { c: `&${v}->owner`, type: PUBKEY };
        }
        // Struct accounts are always ours; their own fields (an `owner` field is common) take these names.
        if (k.kind === "info" || k.kind === "signer" || k.kind === "program") {
          if (field === "owner") return { c: `&${v}->owner`, type: PUBKEY };
          if (field === "executable") return { c: `${v}->executable`, type: BOOL };
        }
        const r = this.ref(node);
        if (r) return this.readStorage(r, node);
        this.fail(node.name, `"${field}" is not available on ${a.name}`);
      }
      if (!ts.isIdentifier(node.expression)) this.fail(node, "unreachable: an account group's field");
      if (this.model.errorEnums.has(node.expression.text)) this.fail(node, "error enum members can only be used as the second argument of require()");
      if (this.exportName(node.expression) === "AuthorityType") {
        const i = ["MintTokens", "FreezeAccount", "AccountOwner", "CloseAccount"].indexOf(field);
        if (i < 0) this.fail(node.name, `AuthorityType has MintTokens, FreezeAccount, AccountOwner and CloseAccount`);
        return { c: `((uint8_t)${i})`, type: U8 };
      }
      const en = this.model.enums.get(node.expression.text);
      if (en) {
        const i = en.variants.indexOf(field);
        if (i < 0) this.fail(node.name, `${en.name} has no variant "${field}"`);
        return { c: `((uint8_t)${i})`, type: { kind: "enum", name: en.name } };
      }
    }
    const r = this.ref(node);
    if (r) return this.readStorage(r, node);
    // Surface the more specific message a call might give (e.g. loadAccount used inline).
    if (ts.isCallExpression(node.expression)) this.call(node.expression, false);
    if (node.expression.kind === ts.SyntaxKind.ThisKeyword)
      this.fail(node.expression, "there is no this in TypeSOL: a function takes what it uses as parameters (p: Point, then p.x)");
    this.fail(node, "unsupported property access");
  }

  /** Whether TypeScript sees this expression as a string (decides `+` between concatenation and arithmetic). */
  protected looksLikeString(node: ts.Expression): boolean {
    // Ask the checker (constant time) rather than lowering the operand, which is exponential in nested `+`.
    const isText = (t: ts.Type): boolean =>
      !!(t.flags & ts.TypeFlags.StringLike) || (t.isIntersection() && t.types.some(isText)) || (t.isUnion() && t.types.every(isText));
    return isText(this.checker.getTypeAtLocation(node));
  }

  /** A string view of a string, integer or boolean (for concatenation and templates). */
  /**
   * A template literal's pieces in order, text known at compile time folded in: all text (`text`), or a C array of
   * TS_Str (`arr`, `n` entries). When a later piece runs statements, earlier pieces that view account text are copied
   * first, as JS reads them then.
   */
  protected templatePieces(
    node: ts.TemplateExpression,
  ):
    | { text: string; arr?: undefined; n?: undefined; only?: undefined }
    | { text?: undefined; arr: string; n: number; only?: undefined }
    | { only: string; text?: undefined } {
    const parts: { c?: string; text?: string; converted?: boolean }[] = [];
    const lit = (text: string) => {
      if (!text) return;
      const last = parts.at(-1);
      if (last?.text !== undefined) last.text += text;
      else parts.push({ text });
    };
    lit(node.head.text);
    for (const span of node.templateSpans) {
      const known = this.constantText(span.expression);
      if (known !== undefined) lit(known);
      else {
        const mark = this.lines.length;
        const converted = { yes: false };
        const c = this.toText(span.expression, converted);
        for (const p of parts) if (p.c !== undefined) p.c = this.settle({ c: p.c, type: STRING }, mark).c;
        parts.push({ c, converted: converted.yes });
      }
      lit(span.literal.text);
    }
    if (parts.every((p) => p.text !== undefined)) return { text: parts.map((p) => p.text).join("") };
    // `${n}` alone: the text a conversion just made (or a constant one) is already a string of its own; no join.
    if (parts.length === 1 && parts[0]!.converted) return { only: parts[0]!.c! };
    const strOf = (text: string) => `ts_str((const uint8_t *)${cString(text)}, ${Buffer.byteLength(text, "utf8")})`;
    const arr = this.tmp("parts");
    this.line(`TS_Str ${arr}[${parts.length}] = {${parts.map((p) => (p.text !== undefined ? strOf(p.text) : p.c)).join(", ")}};`);
    return { arr, n: parts.length };
  }

  /**
   * The text of `${e}` when it is known at compile time: a string literal or constant, a non-negative integer
   * literal, a boolean literal, or a Pubkey constant (its base58). Undefined otherwise.
   */
  protected constantText(e: ts.Expression): string | undefined {
    if (ts.isParenthesizedExpression(e)) return this.constantText(e.expression);
    if (ts.isStringLiteral(e) || ts.isNoSubstitutionTemplateLiteral(e)) return e.text;
    if (e.kind === ts.SyntaxKind.TrueKeyword) return "true";
    if (e.kind === ts.SyntaxKind.FalseKeyword) return "false";
    if (ts.isBigIntLiteral(e)) return BigInt(e.text.slice(0, -1).replace(/_/g, "")).toString();
    if (ts.isIdentifier(e) && !this.lookup(e.text)) {
      const k = this.model.constants.get(e.text);
      if (k && typeof k.value === "string") return k.value;
      if (k && typeof k.value === "object" && k.value !== null) return base58(Uint8Array.from(k.value.pubkey));
    }
    return undefined;
  }

  /** `${node}`'s text; `converted.yes` when it was made from a non-string value (new text, not a view of other text). */
  protected toText(node: ts.Expression, converted?: { yes: boolean }): string {
    const v = this.expr(node);
    if (v.type.kind === "string") return v.c;
    this.refuseF64Text(node, v.type);
    if (converted) converted.yes = true;
    if (v.type.kind === "option" && v.type.inner.kind === "pubkey") {
      // `${key}` of an Option<Pubkey> (or Hash), narrowed or not: its base58, or "null" like JS.
      const o = this.tmp("o");
      const t = this.tmp("txt");
      this.line(`${optC(v.type.inner)} ${o} = ${v.c};`);
      this.line(`TS_Str ${t} = ts_str((const uint8_t *)"null", 4);`);
      this.line(`if (${o}.some) TS_TRY(ts_base58_32((const uint8_t *)&${o}.v, &${t}));`);
      return t;
    }
    if (v.type.kind === "option" && (v.type.inner.kind === "int" || v.type.inner.kind === "bool")) {
      // `${opt}`: the value, or "null" like JS.
      const inner = v.type.inner;
      const o = this.tmp("o");
      const t = this.tmp("txt");
      this.line(`${optC(inner)} ${o} = ${v.c};`);
      this.line(`TS_Str ${t} = ts_str((const uint8_t *)"null", 4);`);
      this.line(`if (${o}.some) {`);
      this.indent++;
      if (inner.kind === "bool") this.line(`${t} = ${o}.v ? ts_str((const uint8_t *)"true", 4) : ts_str((const uint8_t *)"false", 5);`);
      else this.line(this.textOfInt(inner.name, `${o}.v`, t));
      this.indent--;
      this.line(`}`);
      return t;
    }
    const typed = v.literal !== undefined ? this.literal(v.literal, U64, node) : v;
    if (typed.type.kind === "bool") return `(${typed.c} ? ts_str((const uint8_t *)"true", 4) : ts_str((const uint8_t *)"false", 5))`;
    if (typed.type.kind === "int") {
      const t = this.tmp("num");
      this.line(`TS_Str ${t};`);
      this.line(this.textOfInt(typed.type.name, typed.c, t));
      return t;
    }
    if (typed.type.kind === "pubkey") {
      // A Pubkey (or Hash) as base58, as Rust's `{}` prints it.
      const t = this.tmp("b58");
      this.line(`TS_Str ${t};`);
      this.line(`TS_TRY(ts_base58_32((const uint8_t *)(${typed.c}), &${t}));`);
      return t;
    }
    this.fail(node, `only strings, integers, booleans and Pubkeys can be joined into text, not ${typeName(typed.type)}`);
  }

  /** C statement writing the decimal text of an integer into the TS_Str `out`. */
  protected textOfInt(name: IntName, c: string, out: string): string {
    const info = INT_INFO[name];
    // u256 prints as text when it fits in 128 bits (logs of larger values are refused at run time: 5100).
    if (name === "u256")
      return `if (!ts_u256_fits(${c}, 128)) TS_FAIL(TS_ERR_OVERFLOW, "TypeSOL: u256 too large to print"); TS_TRY(ts_str_u128(ts_u256_lo128(${c}), false, &${out}));`;
    if (info.bytes === 16) return info.signed ? `TS_TRY(ts_str_i128(${c}, &${out}));` : `TS_TRY(ts_str_u128(${c}, false, &${out}));`;
    return info.signed ? `TS_TRY(ts_str_i64((int64_t)(${c}), &${out}));` : `TS_TRY(ts_str_u64((uint64_t)(${c}), false, &${out}));`;
  }

  /** `c ? a : b` on values: only the chosen branch runs (its checks and side effects included). */
  protected conditional(node: ts.ConditionalExpression, hint?: ValueType): Value {
    // One of two accounts: `ephemeral ? rest.get(5n) : reserve`.
    if (this.looksLikeAccountHandle(node)) return this.accountChoice(node);
    if (this.looksLikeAccountHandle(node.whenTrue) || this.looksLikeAccountHandle(node.whenFalse))
      this.fail(
        node,
        "choose between accounts of one kind: remaining accounts (rest.get(i), a local or RemainingAccount parameter bound to one) or AccountInfo parameters",
      );
    if (this.looksLikeStructPlace(node.whenTrue)) this.fail(node, "bind a choice between structs to a const: const o = c ? a.get(i) : b.get(i)");
    const cond = this.expect(this.expr(node.condition, BOOL), BOOL, node.condition);
    const t = this.tmp("cond");
    const declAt = this.lines.length;
    this.line(`/* ${t} */`);
    this.line(`if (${cond.c}) {`);
    let a!: Value;
    let b!: Value;
    let type: ValueType | undefined = hint;
    // When neither side fixes the type, an integer literal defaults to u64.
    const bothLiteral =
      (ts.isBigIntLiteral(node.whenTrue) || ts.isPrefixUnaryExpression(node.whenTrue)) &&
      (ts.isBigIntLiteral(node.whenFalse) || ts.isPrefixUnaryExpression(node.whenFalse));
    if (!type && !bothLiteral && (ts.isBigIntLiteral(node.whenTrue) || node.whenTrue.kind === ts.SyntaxKind.NullKeyword)) {
      // Type the non-literal branch first, without emitting it, to give the literal its type.
      const probe = this.probe(() => this.expr(node.whenFalse));
      if (probe && probe.literal === undefined && !probe.isNull) type = probe.type;
    }
    this.block(() => {
      a = this.expr(node.whenTrue, type);
      if (!type && a.literal === undefined && !a.isNull) type = a.type;
      a = this.ownedString(this.expect(a, type ?? U64, node.whenTrue));
      type = a.type;
      this.line(a.type.kind === "pubkey" ? `${t} = *(${a.c});` : `${t} = ${a.c};`);
    });
    this.line(`} else {`);
    this.block(() => {
      b = this.ownedString(this.expect(this.expr(node.whenFalse, type), type, node.whenFalse));
      this.line(b.type.kind === "pubkey" ? `${t} = *(${b.c});` : `${t} = ${b.c};`);
    });
    this.line(`}`);
    const vt = type!;
    if (vt.kind === "account")
      this.fail(
        node,
        "choose between accounts of one kind: remaining accounts (rest.get(i), a local or RemainingAccount parameter bound to one) or AccountInfo parameters",
      );
    if (vt.kind === "remaining" || vt.kind === "structRef" || vt.kind === "vecArg")
      this.fail(node, "choose between plain values (integers, booleans, Pubkeys, strings, options)");
    this.lines[declAt] = this.lines[declAt].replace(`/* ${t} */`, `${vt.kind === "pubkey" ? "SolPubkey" : valueC(vt)} ${t};`);
    return vt.kind === "pubkey" ? { c: `(&${t})`, type: vt } : { c: t, type: vt };
  }

  /**
   * `a ?? b` on an Option: a's value when it has one, else b, which runs only then (as in JS). The result is an
   * Option itself when b can be null.
   */
  protected nullish(node: ts.BinaryExpression, hint?: ValueType): Value {
    const left = this.expr(node.left, hint?.kind === "option" ? hint : hint ? ({ kind: "option", inner: hint } as ValueType) : undefined);
    if (left.isNull) return this.expect(this.expr(node.right, hint), hint, node.right);
    if (left.type.kind !== "option") return left; // never null: JS never evaluates b
    const inner = left.type.inner;
    if ((inner as { kind: string }).kind === "struct") this.fail(node, "?? works on Options of integers, booleans and Pubkeys");
    const nullable = (t: ts.Type): boolean => !!(t.flags & ts.TypeFlags.Null) || (t.isUnion() && t.types.some(nullable));
    // Over an Option<f64> the result is an f64 whatever the context expects: an integer hint would make it the bits.
    const f64 = inner.kind === "int" && inner.f64 === true;
    const type: ValueType = (f64 ? undefined : hint) ?? (nullable(this.checker.getTypeAtLocation(node)) ? left.type : inner);
    const lo = this.tmp("opt");
    this.line(`${optC(inner)} ${lo} = ${left.c};`);
    const t = this.tmp("nn");
    this.line(`${type.kind === "pubkey" ? "SolPubkey" : valueC(type)} ${t};`);
    const set = (v: Value) => this.line(v.type.kind === "pubkey" ? `${t} = *(${v.c});` : `${t} = ${v.c};`);
    this.line(`if (${lo}.some) {`);
    this.block(() => {
      const some: Value =
        inner.kind === "pubkey"
          ? { c: `(&${lo}.v)`, type: inner }
          : inner.kind === "bool"
            ? { c: `(${lo}.v != 0)`, type: inner }
            : { c: `${lo}.v`, type: inner };
      set(this.expect(some, type, node.left));
    });
    this.line(`} else {`);
    this.block(() => set(this.expect(this.expr(node.right, type), type, node.right)));
    this.line(`}`);
    return type.kind === "pubkey" ? { c: `(&${t})`, type } : { c: t, type };
  }

  /**
   * `a ** b` on integers, every multiplication checked (5100 on overflow, like `*`). A literal exponent unrolls by
   * squaring at compile time; otherwise a square-and-multiply loop runs, squaring only while bits remain (a square
   * that overflows then would make the result overflow too). A negative exponent aborts, as JS throws a RangeError.
   */
  protected power(node: ts.BinaryExpression, hint?: ValueType): Value {
    let base = this.expr(node.left, hint?.kind === "int" ? hint : undefined);
    const mark = this.lines.length;
    const exp = this.expr(node.right);
    // JS reads the base first: if the exponent ran statements (a helper that changes it), use the value read before.
    base = this.settle(base, mark);
    // Inside panicsAt the operands keep its location, but `**` itself keeps TypeSOL's failure (5100 on overflow):
    // Rust's `pow` panics with other messages, so its multiplications do not take the panic.
    const outer = this.panicAt;
    this.panicAt = undefined;
    try {
      return this.powerOf(node, hint, base, exp);
    } finally {
      this.panicAt = outer;
    }
  }

  private powerOf(node: ts.BinaryExpression, hint: ValueType | undefined, base: Value, exp: Value): Value {
    this.refuseF64(node, "**", base, exp);
    if (base.literal !== undefined) base = this.literal(base.literal, hint?.kind === "int" ? hint : U64, node.left);
    if (base.type.kind !== "int") this.fail(node.left, "** needs an integer base");
    const type = base.type;
    const ct = INT_INFO[type.name].c;
    const K = ts.SyntaxKind;
    if (exp.literal !== undefined) {
      if (exp.literal < 0n) this.fail(node.right, "the exponent of ** cannot be negative");
      if (exp.literal > 255n)
        this.fail(node.right, "the exponent of ** must be at most 255 when it is a literal (larger ones always overflow unless the base is 0 or 1)");
      const n = exp.literal;
      if (n === 0n) return this.literal(1n, type, node);
      // Bits from high to low: square, then multiply by the base when the bit is set.
      const b = this.tmp("pb");
      this.line(`${ct} ${b} = ${base.c};`);
      let acc: Value = { c: b, type };
      const bits = n.toString(2);
      for (const bit of bits.slice(1)) {
        acc = this.arith(K.AsteriskToken, acc, acc, node);
        if (bit === "1") acc = this.arith(K.AsteriskToken, acc, { c: b, type }, node);
      }
      return acc;
    }
    if (exp.type.kind !== "int") this.fail(node.right, "the exponent of ** must be an integer");
    // Any exponent past 255 overflows unless the base is 0 or 1: a u256 one is not needed, and has no C shift.
    if (exp.type.name === "u256") this.fail(node.right, "the exponent of ** is a u128 or smaller integer: convert it (u64(e))");
    const r = this.tmp("pr");
    const sq = this.tmp("ps");
    const e = this.tmp("pe");
    this.line(`${ct} ${r} = ${type.name === "u256" ? intLiteral(1n, "u256") : "1"};`);
    this.line(`${ct} ${sq} = ${base.c};`);
    if (INT_INFO[exp.type.name].signed) this.line(`if (${exp.c} < 0) TS_FAIL(TS_ERR_OVERFLOW, "TypeSOL: negative exponent");`);
    this.line(
      `${INT_INFO[exp.type.name].bytes === 16 ? "unsigned __int128" : "uint64_t"} ${e} = (${INT_INFO[exp.type.name].bytes === 16 ? "unsigned __int128" : "uint64_t"})(${exp.c});`,
    );
    this.line(`while (${e}) {`);
    this.block(() => {
      this.line(`if (${e} & 1) {`);
      this.block(() => this.line(`${r} = ${this.arith(K.AsteriskToken, { c: r, type }, { c: sq, type }, node).c};`));
      this.line(`}`);
      this.line(`${e} >>= 1;`);
      this.line(`if (${e}) {`);
      this.block(() => this.line(`${sq} = ${this.arith(K.AsteriskToken, { c: sq, type }, { c: sq, type }, node).c};`));
      this.line(`}`);
    });
    this.line(`}`);
    return { c: r, type };
  }

  protected binary(node: ts.BinaryExpression, hint?: ValueType): Value {
    const op = node.operatorToken.kind;
    const K = ts.SyntaxKind;
    if (op === K.AsteriskAsteriskToken) return this.power(node, hint);
    if (op === K.QuestionQuestionToken) return this.nullish(node, hint);
    if (op === K.AmpersandAmpersandToken || op === K.BarBarToken) {
      const left = this.expect(this.expr(node.left, BOOL), BOOL, node.left);
      const t = this.tmp();
      this.line(`bool ${t} = ${left.c};`);
      this.line(op === K.AmpersandAmpersandToken ? `if (${t}) {` : `if (!${t}) {`);
      this.block(() => {
        const right = this.expect(this.expr(node.right, BOOL), BOOL, node.right);
        this.line(`${t} = ${right.c};`);
      });
      this.line(`}`);
      return { c: t, type: BOOL };
    }

    // x.kind === "Variant" on a data enum
    if (op === K.EqualsEqualsEqualsToken || op === K.ExclamationEqualsEqualsToken || op === K.EqualsEqualsToken || op === K.ExclamationEqualsToken) {
      const leftKind = this.kindOf(node.left);
      const rightKind = leftKind ? undefined : this.kindOf(node.right);
      const place = leftKind ?? rightKind;
      if (place) {
        const idx = this.variantIndex((place.type as { name: string }).name, leftKind ? node.right : node.left);
        const neg = op === K.ExclamationEqualsEqualsToken || op === K.ExclamationEqualsToken;
        return { c: `(${place.lv}.tag ${neg ? "!=" : "=="} ${idx})`, type: BOOL };
      }
    }
    if (op === K.PlusToken && (this.looksLikeString(node.left) || this.looksLikeString(node.right))) {
      const leftText = this.toText(node.left);
      const mark = this.lines.length;
      const b = this.toText(node.right);
      const a = this.settle({ c: leftText, type: STRING }, mark).c;
      const t = this.tmp("cat");
      this.line(`TS_Str ${t};`);
      this.line(`TS_TRY(ts_str_concat(${a}, ${b}, &${t}));`);
      return { c: t, type: STRING };
    }
    const isEq = op === K.EqualsEqualsEqualsToken || op === K.ExclamationEqualsEqualsToken || op === K.EqualsEqualsToken || op === K.ExclamationEqualsToken;
    // x === null / x !== null on an Option
    const isNullNode = (n: ts.Expression) => n.kind === ts.SyntaxKind.NullKeyword;
    if (isEq && (isNullNode(node.left) || isNullNode(node.right))) {
      const other = isNullNode(node.left) ? node.right : node.left;
      const optionalAccount = this.accountAt(other);
      if (optionalAccount?.optional) {
        const neg = op === K.ExclamationEqualsEqualsToken || op === K.ExclamationEqualsToken;
        return { c: `(a_${optionalAccount.name} ${neg ? "!=" : "=="} NULL)`, type: BOOL };
      }
      const v = this.expr(other);
      const neg = op === K.ExclamationEqualsEqualsToken || op === K.ExclamationEqualsToken;
      // An Option<Vec<T>> argument: None leaves its view's pointer NULL (a Some, empty or not, points into the data).
      if (v.type.kind === "vecArg" && v.type.optional) return { c: `((${v.c}).ptr ${neg ? "!=" : "=="} NULL)`, type: BOOL };
      // A RedBlackTree's get / remove of a struct value (a reference, NULL when absent) and its min / max node.
      if (v.type.kind === "structRef" && v.type.nullable) return { c: `(${v.c} ${neg ? "!=" : "=="} NULL)`, type: BOOL };
      if (v.type.kind === "rbEntry") return { c: `((${v.c}).index ${neg ? "!=" : "=="} 0)`, type: BOOL };
      if (v.type.kind !== "option" && v.type.kind !== "optionArg") this.fail(other, "only Option values can be compared with null");
      return { c: neg ? `((${v.c}).some != 0)` : `((${v.c}).some == 0)`, type: BOOL };
    }
    const isCmp = op === K.LessThanToken || op === K.LessThanEqualsToken || op === K.GreaterThanToken || op === K.GreaterThanEqualsToken;
    if (op === K.LessThanLessThanToken || op === K.GreaterThanGreaterThanToken) {
      // The shift amount may be any integer type; the result has the left operand's type.
      const leftIsLiteral = ts.isBigIntLiteral(node.left) || (ts.isPrefixUnaryExpression(node.left) && ts.isBigIntLiteral(node.left.operand));
      let left = this.expr(node.left, hint?.kind === "int" ? hint : undefined);
      if (leftIsLiteral && left.literal !== undefined) left = this.literal(left.literal, hint?.kind === "int" ? hint : U64, node.left);
      const mark = this.lines.length;
      let right = this.expr(node.right);
      if (right.literal !== undefined) right = this.literal(right.literal, U64, node.right);
      left = this.settle(left, mark);
      this.refuseF64(node, ts.tokenToString(op) ?? "this operator", left, right);
      if (left.type.kind !== "int" || right.type.kind !== "int") this.fail(node, "shifts need integer operands");
      return this.arith(op as ts.BinaryOperator, left, right, node);
    }
    if (op === K.GreaterThanGreaterThanGreaterThanToken) this.fail(node.operatorToken, ">>> does not exist for bigint; use >>");
    const isBit = op === K.AmpersandToken || op === K.BarToken || op === K.CaretToken;
    const isArith = op === K.PlusToken || op === K.MinusToken || op === K.AsteriskToken || op === K.SlashToken || op === K.PercentToken || isBit;
    if (!isEq && !isCmp && !isArith && op >= K.FirstAssignment && op <= K.LastAssignment)
      this.fail(
        node.operatorToken,
        `an assignment (${node.operatorToken.getText()}) is a statement in TypeSOL, not a value: write ${node.left.getText()} ${node.operatorToken.getText()} …; on its own line, then read ${node.left.getText()}`,
      );
    if (!isEq && !isCmp && !isArith) this.fail(node.operatorToken, `operator ${node.operatorToken.getText()} is not supported`);

    // Lower the non-literal side first so a literal on the other side takes its type.
    const leftIsLit = ts.isBigIntLiteral(node.left) || (ts.isPrefixUnaryExpression(node.left) && ts.isBigIntLiteral(node.left.operand));
    let left: Value, right: Value;
    if (leftIsLit) {
      right = this.expr(node.right, isArith ? hint : undefined);
      left = this.expr(node.left, right.type.kind === "int" ? right.type : hint);
    } else {
      left = this.expr(node.left, isArith ? hint : undefined);
      const mark = this.lines.length;
      right = this.expr(
        node.right,
        left.type.kind === "int" ? left.type : left.type.kind === "option" && left.type.inner.kind === "int" ? left.type.inner : undefined,
      );
      left = this.settle(left, mark);
    }
    this.refuseF64(node, ts.tokenToString(op) ?? "this operator", left, right);
    // Option equality follows JS: null equals null, and an empty option equals no value.
    if (isEq && (left.type.kind === "option" || right.type.kind === "option")) {
      const neg = op === K.ExclamationEqualsEqualsToken || op === K.ExclamationEqualsToken;
      const opt = (left.type.kind === "option" ? left.type : right.type) as ValueType & { kind: "option" };
      const inner = opt.inner;
      this.refuseReferenceEquality(node, opt);
      const valueEq = (a: string, b: string) =>
        inner.kind === "pubkey" ? `ts_key_eq(&${a}, &${b})` : inner.kind === "bool" ? `((${a} != 0) == (${b} != 0))` : `(${a} == ${b})`;
      const hold = (v: Value, nodeOf: ts.Node) => {
        const t = this.tmp("oq");
        if (v.type.kind === "option") {
          if (!sameType(v.type, opt)) this.fail(nodeOf, `operands have different types: ${typeName(left.type)} and ${typeName(right.type)}`);
          this.line(`${optC(inner)} ${t} = ${v.c};`);
          return { opt: true, c: t };
        }
        const x = this.expect(v, inner, nodeOf);
        this.line(inner.kind === "pubkey" ? `SolPubkey ${t} = *(${x.c});` : `${scalarStorageC(inner)} ${t} = (${scalarStorageC(inner)})(${x.c});`);
        return { opt: false, c: t };
      };
      const l = hold(left, node.left);
      const r = hold(right, node.right);
      let c: string;
      if (l.opt && r.opt) c = `(${l.c}.some == ${r.c}.some && (!${l.c}.some || ${valueEq(`${l.c}.v`, `${r.c}.v`)}))`;
      else if (l.opt) c = `(${l.c}.some && ${valueEq(`${l.c}.v`, r.c)})`;
      else c = `(${r.c}.some && ${valueEq(l.c, `${r.c}.v`)})`;
      return { c: neg ? `(!${c})` : c, type: BOOL };
    }
    // Narrowed options compute by value.
    if (left.type.kind === "option") left = this.unwrap(left, node.left);
    if (right.type.kind === "option") right = this.unwrap(right, node.right);
    if (left.literal !== undefined && right.literal !== undefined) {
      const t = hint?.kind === "int" ? hint : U64;
      left = this.literal(left.literal, t, node.left);
      right = this.literal(right.literal, t, node.right);
    } else if (left.literal !== undefined) left = this.expect(left, right.type, node.left);
    else if (right.literal !== undefined) right = this.expect(right, left.type, node.right);
    if (!sameType(left.type, right.type))
      this.fail(node, `operands have different types: ${typeName(left.type)} and ${typeName(right.type)}; convert with u64(...) etc.`);

    if (isEq) {
      const neg = op === K.ExclamationEqualsEqualsToken || op === K.ExclamationEqualsToken;
      this.refuseReferenceEquality(node, left.type);
      const c =
        left.type.kind === "pubkey"
          ? `ts_key_eq(${left.c}, ${right.c})`
          : left.type.kind === "string"
            ? `ts_str_eq(${left.c}, ${right.c})`
            : left.type.kind === "int" && left.type.name === "u256"
              ? `(ts_u256_cmp(${left.c}, ${right.c}) == 0)`
              : `(${left.c} == ${right.c})`;
      return { c: neg ? `(!${c})` : c, type: BOOL };
    }
    if (left.type.kind !== "int") this.fail(node, `${node.operatorToken.getText()} needs integer operands`);
    if (isCmp && left.type.name === "u256") return { c: `(ts_u256_cmp(${left.c}, ${right.c}) ${node.operatorToken.getText()} 0)`, type: BOOL };
    if (isCmp) return { c: `(${left.c} ${node.operatorToken.getText()} ${right.c})`, type: BOOL };
    return this.arith(op as ts.BinaryOperator, left, right, node);
  }

  /**
   * `===`, `!==`, `==` and `!=` compare integers, booleans, enums, Pubkeys and strings by value. Every other value is
   * held in C by a pointer (or a view), and comparing those would compare where the values are, not what they hold:
   * the compiler copies structs, lists and data enums where JavaScript would pass the same object (a helper's
   * argument, a local declared with its type), so the result would not be JavaScript's. Refused, with what to compare.
   */
  protected refuseReferenceEquality(node: ts.BinaryExpression, type: ValueType | FieldType): void {
    // The token's own text: the comparison may be one the compiler built (no source text behind it).
    const op = ts.tokenToString(node.operatorToken.kind) ?? "this comparison";
    const t = type as { kind: string; inner?: { kind: string } };
    switch (t.kind) {
      case "int":
      case "bool":
      case "enum":
      case "pubkey":
      case "string":
        return;
      case "option":
      case "optionArg":
        if (t.kind === "option" && t.inner && ["int", "bool", "enum", "pubkey"].includes(t.inner.kind)) return;
        this.fail(
          node,
          `${op} on two Options of a struct is not supported (it would compare where they are held, not their contents): compare each with null, then compare the fields you need`,
        );
      case "struct":
      case "structRef":
        this.fail(
          node,
          `${op} on two structs is not supported: it would compare where they are held, not their contents, and a struct passed to a helper or declared with its type is a copy; compare the fields you need (a.x === b.x && …)`,
        );
      case "dataEnum":
      case "enumRef":
      case "dataEnumArg":
        this.fail(
          node,
          `${op} on two data enums is not supported: it would compare where they are held, not their contents; compare .kind, then the fields of the narrowed variants`,
        );
      case "vec":
      case "vecArg":
      case "array":
      case "arrayArg":
      case "rawArray":
        this.fail(
          node,
          `${op} on two lists is not supported: it would compare where they are held, not their contents; compare .length and the elements (.get(i))`,
        );
      case "account":
        this.fail(node, `${op} on two accounts is not supported: it would compare where their records are held; compare their addresses (a.key === b.key)`);
      default:
        this.fail(node, `${op} is not supported on ${typeName(type as ValueType)} values: compare their fields or their integer values`);
    }
  }

  /** Checked integer arithmetic into a fresh temporary. */
  protected arith(op: ts.BinaryOperator, left: Value, right: Value, node: ts.Node): Value {
    this.refuseF64(node, ts.tokenToString(op) ?? "arithmetic", left, right);
    if (left.type.kind !== "int") this.fail(node, "arithmetic needs integer operands");
    const type = left.type;
    const ct = INT_INFO[type.name].c;
    const t = this.tmp();
    const K = ts.SyntaxKind;
    this.line(`${ct} ${t};`);
    const failOverflow = `TS_FAIL(TS_ERR_OVERFLOW, "TypeSOL: arithmetic overflow")`;
    if (type.name === "u256") return this.arith256(op, left, right, node, t, failOverflow);
    // Inside panicsAt(location, …): Rust's panic, with the message its overflow checks give this operator.
    const at = this.panicAt;
    const rust = (message: string) => `{ ${this.panicC(message, at!).join(" ")} }`;
    const negate = ts.isPrefixUnaryExpression(node) && node.operator === K.MinusToken;
    const rustOverflow: Partial<Record<ts.SyntaxKind, string>> = {
      [K.PlusToken]: "attempt to add with overflow",
      [K.MinusToken]: negate ? "attempt to negate with overflow" : "attempt to subtract with overflow",
      [K.AsteriskToken]: "attempt to multiply with overflow",
      [K.SlashToken]: "attempt to divide with overflow",
      [K.PercentToken]: "attempt to calculate the remainder with overflow",
    };
    const overflow = at && rustOverflow[op] ? rust(rustOverflow[op]!) : failOverflow;
    const divZero =
      at && (op === K.SlashToken || op === K.PercentToken)
        ? rust(op === K.SlashToken ? "attempt to divide by zero" : "attempt to calculate the remainder with a divisor of zero")
        : `TS_FAIL(TS_ERR_DIV_ZERO, "TypeSOL: division by zero")`;
    switch (op) {
      case K.PlusToken:
        // u64 through the runtime helpers: one compare instead of a materialized carry flag on SBF.
        this.line(`if (${type.name === "u64" ? "ts_add_overflow_u64" : "__builtin_add_overflow"}(${left.c}, ${right.c}, &${t})) ${overflow};`);
        break;
      case K.MinusToken:
        this.line(`if (${type.name === "u64" ? "ts_sub_overflow_u64" : "__builtin_sub_overflow"}(${left.c}, ${right.c}, &${t})) ${overflow};`);
        break;
      case K.AsteriskToken:
        // u64: skips the 128-bit __multi3 call when both factors fit in 32 bits (see ts_mul_overflow_u64).
        // u128: the native 64-bit multiply when both factors fit in 64 bits (see ts_mul_overflow_u128).
        this.line(
          `if (${type.name === "u64" ? "ts_mul_overflow_u64" : type.name === "u128" ? "ts_mul_overflow_u128" : "__builtin_mul_overflow"}(${left.c}, ${right.c}, &${t})) ${overflow};`,
        );
        break;
      case K.SlashToken:
      case K.PercentToken: {
        this.line(`if (${right.c} == 0) ${divZero};`);
        if (INT_INFO[type.name].signed) this.line(`if (${left.c} == ${intLiteral(INT_INFO[type.name].min, type.name)} && ${right.c} == -1) ${overflow};`);
        if (type.name === "u128") this.line(`${t} = ${op === K.SlashToken ? "ts_div_u128" : "ts_rem_u128"}(${left.c}, ${right.c});`);
        else this.line(`${t} = ${left.c} ${op === K.SlashToken ? "/" : "%"} ${right.c};`);
        break;
      }
      case K.AmpersandToken:
      case K.BarToken:
      case K.CaretToken:
        this.line(`${t} = (${ct})(${left.c} ${op === K.AmpersandToken ? "&" : op === K.BarToken ? "|" : "^"} ${right.c});`);
        break;
      case K.LessThanLessThanToken:
      case K.GreaterThanGreaterThanToken: {
        // Checked like the other operators: the amount must be below the width, and `<<` may not lose bits
        // (in JS the bigint would just grow). `>>` on signed types is arithmetic, as in JS.
        if (right.type.kind !== "int") this.fail(node, "shift amounts must be integers");
        if (right.type.name === "u256") this.fail(node, "a shift amount is a u128 or smaller integer: convert it (u64(n))");
        const bits = INT_INFO[type.name].bytes * 8;
        const sh = this.tmp("sh");
        const rinfo = INT_INFO[right.type.name];
        // Rust's shift check is the amount only; the bits `<<` loses below stay TypeSOL's failure (JS's bigint keeps them).
        const range =
          at !== undefined
            ? rust(op === K.LessThanLessThanToken ? "attempt to shift left with overflow" : "attempt to shift right with overflow")
            : `TS_FAIL(TS_ERR_OVERFLOW, "TypeSOL: shift amount out of range")`;
        this.line(`if (${rinfo.signed ? `${right.c} < 0 || ` : ""}${right.c} >= ${bits}) ${range};`);
        this.line(`uint64_t ${sh} = (uint64_t)(${right.c});`);
        if (op === K.GreaterThanGreaterThanToken) this.line(`${t} = (${ct})(${left.c} >> ${sh});`);
        else {
          this.line(`${t} = (${ct})((${unsignedC(type.name)})${left.c} << ${sh});`);
          this.line(`if ((${ct})(${t} >> ${sh}) != ${left.c}) ${failOverflow};`);
        }
        break;
      }
      default:
        this.fail(node, "unsupported arithmetic operator");
    }
    return { c: t, type };
  }

  /** u256 arithmetic through the runtime's limb routines (checked like the other integers). */
  private arith256(op: ts.BinaryOperator, left: Value, right: Value, node: ts.Node, t: string, overflow: string): Value {
    const K = ts.SyntaxKind;
    const type = left.type;
    switch (op) {
      case K.PlusToken:
      case K.MinusToken:
      case K.AsteriskToken:
        this.line(`if (ts_u256_${op === K.PlusToken ? "add" : op === K.MinusToken ? "sub" : "mul"}(${left.c}, ${right.c}, &${t})) ${overflow};`);
        break;
      case K.SlashToken:
      case K.PercentToken:
        this.line(`if (ts_u256_is_zero(${right.c})) TS_FAIL(TS_ERR_DIV_ZERO, "TypeSOL: division by zero");`);
        this.line(`${t} = ts_u256_divmod(${left.c}, ${right.c}, ${op === K.SlashToken});`);
        break;
      case K.AmpersandToken:
      case K.BarToken:
      case K.CaretToken:
        this.line(`${t} = ts_u256_bit(${left.c}, ${right.c}, ${op === K.AmpersandToken ? 0 : op === K.BarToken ? 1 : 2});`);
        break;
      case K.LessThanLessThanToken:
      case K.GreaterThanGreaterThanToken: {
        if (right.type.kind !== "int") this.fail(node, "shift amounts must be integers");
        if (right.type.name === "u256") this.fail(node, "a shift amount is a u128 or smaller integer: convert it (u64(n))");
        const sh = this.tmp("sh");
        this.line(
          `if (${INT_INFO[right.type.name].signed ? `${right.c} < 0 || ` : ""}${right.c} >= 256) TS_FAIL(TS_ERR_OVERFLOW, "TypeSOL: shift amount out of range");`,
        );
        this.line(`uint64_t ${sh} = (uint64_t)(${right.c});`);
        if (op === K.GreaterThanGreaterThanToken) this.line(`${t} = ts_u256_shr(${left.c}, ${sh});`);
        else {
          this.line(`${t} = ts_u256_shl(${left.c}, ${sh});`);
          this.line(`if (ts_u256_cmp(ts_u256_shr(${t}, ${sh}), ${left.c}) != 0) ${overflow};`);
        }
        break;
      }
      default:
        this.fail(node, "unsupported arithmetic operator");
    }
    return { c: t, type };
  }

  protected cast(arg: ts.Expression, to: ScalarType & { kind: "int" }): Value {
    const v = this.expr(arg);
    if (v.literal !== undefined) return this.literal(v.literal, to, arg);
    if (v.type.kind !== "int") this.fail(arg, `${to.name}() needs an integer`);
    if (v.type.f64) this.fail(arg, F64_TO_INT(to.name));
    if (v.type.name === to.name) return v;
    const from = INT_INFO[v.type.name];
    const target = INT_INFO[to.name];
    if (to.name === "u256") {
      // Widen: any unsigned value, or a signed one that is not negative.
      if (from.signed) this.line(`if (${v.c} < 0) TS_FAIL(TS_ERR_CAST, "TypeSOL: value does not fit in u256");`);
      const t = this.tmp();
      this.line(`TsU256 ${t} = ts_u256_from_u128((unsigned __int128)${v.c});`);
      return { c: t, type: to };
    }
    if (v.type.name === "u256") {
      // Narrow: the value must fit the target (checked on the limbs, then on the low 128 bits).
      const t = this.tmp();
      const lo = this.tmp("lo");
      this.line(`if (!ts_u256_fits(${v.c}, 128)) TS_FAIL(TS_ERR_CAST, "TypeSOL: value does not fit in ${to.name}");`);
      this.line(`unsigned __int128 ${lo} = ts_u256_lo128(${v.c});`);
      if (target.max < 2n ** 128n - 1n)
        this.line(`if (${lo} > ${intLiteral(target.max, "u128")}) TS_FAIL(TS_ERR_CAST, "TypeSOL: value does not fit in ${to.name}");`);
      this.line(`${target.c} ${t} = (${target.c})${lo};`);
      return { c: t, type: to };
    }
    const conds: string[] = [];
    if (from.min < target.min) conds.push(`${v.c} < ${intLiteral(target.min, v.type.name)}`);
    if (from.max > target.max) conds.push(`${v.c} > ${intLiteral(target.max, v.type.name)}`);
    const t = this.tmp();
    if (conds.length) this.line(`if (${conds.join(" || ")}) TS_FAIL(TS_ERR_CAST, "TypeSOL: value does not fit in ${to.name}");`);
    this.line(`${target.c} ${t} = (${target.c})${v.c};`);
    return { c: t, type: to };
  }
}

/** `const old = i++`: what to write for ++ / -- used as a value. */
function incrementAsValue(node: ts.PrefixUnaryExpression | ts.PostfixUnaryExpression): string {
  const op = node.operator === ts.SyntaxKind.PlusPlusToken ? "++" : "--";
  const x = node.operand.getText();
  return ts.isPostfixUnaryExpression(node)
    ? `${x}${op} is a statement in TypeSOL, not a value: read ${x} into a const first, then write ${x}${op}; on its own line`
    : `${op}${x} is a statement in TypeSOL, not a value: write ${x}${op}; on its own line, then read ${x}`;
}
