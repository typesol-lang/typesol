import ts from "typescript";
import { createHash } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { CompileError, Reporter, type Diagnostic, markAliasUse } from "./diagnostics.js";
import { decodeAddress } from "../keys.js";
import { borshIdentical } from "./emit/borsh.js";
import { MAX_SEEDS } from "./emit/shared.js";
import { ASYNC_HINT, fieldTypeHint, hintForTypeScript, messageForTypeScript, unsupportedSyntax } from "./hints.js";
import {
  type OptionInner,
  optionKey,
  INT_INFO,
  INT_NAMES,
  scalarKey,
  type AccountParam,
  type ArgParam,
  type ConstDef,
  type DataEnumDef,
  type Constraints,
  type EnumDef,
  type ErrorDef,
  type FieldType,
  type GenericHelper,
  fixedVecName,
  type Helper,
  type HelperNode,
  type Instruction,
  type IntName,
  type ParamKind,
  type ProgramModel,
  type ScalarType,
  type StructDecl,
  type StructDef,
  type StructField,
  type IdlMeta,
  type ValueType,
  isScalar,
  scalarSize,
  typeName,
} from "./model.js";

export const LIB_PATH = fileURLToPath(new URL("../../lib/typesol.d.ts", import.meta.url));

/** Names a struct field may not use because account parameters already expose them. */
const RESERVED_FIELDS = new Set(["create", "equals", "get", "set", "length"]);
/** Members every account parameter has (`acct.key`, `acct.isSigner`, …): a struct held in an account cannot use them. */
export const ACCOUNT_MEMBERS = new Set(["key", "lamports", "dataLen", "isSigner", "isWritable", "pdaBump"]);
/** A struct used as account data: none of its fields may shadow an account member. */
export function checkAccountMembers(s: StructDef, at: ts.Node, reporter: Reporter): void {
  const clash = s.fields.find((f) => ACCOUNT_MEMBERS.has(f.name));
  if (clash)
    reporter.fail(
      at,
      `${s.name}.${clash.name}: "${clash.name}" is an account member (acct.${clash.name}); rename the field to hold ${s.name} in an account (${clash.name}_ keeps the name "${snakeCase(clash.name)}" in the IDL)`,
    );
}

/**
 * Struct fields and enum variants become C member names as written. C keywords and the object-like
 * macros of the Solana C SDK / TypeSOL runtime would break or silently change the generated C.
 */
const C_RESERVED = new Set([
  ..."auto break case char const continue default do double else enum extern float for goto if inline int long register restrict return short signed sizeof static struct switch typedef union unsigned void volatile while bool true false asm typeof".split(
    " ",
  ),
  ..."NULL SUCCESS HEAP_LENGTH HEAP_START_ADDRESS MAX_PERMITTED_DATA_INCREASE MAX_RETURN_DATA MAX_SEED_LENGTH_EXCEEDED INVALID_SEEDS SIZE_PUBKEY memcpy memset strlen static_assert offsetof sol_log_64".split(
    " ",
  ),
]);

/** A parameter is a plain name with an explicit type; say what to write instead of the rest. */
function paramShape(p: ts.ParameterDeclaration, reporter: Reporter): asserts p is ts.ParameterDeclaration & { name: ts.Identifier; type: ts.TypeNode } {
  if (p.questionToken) reporter.fail(p, `optional parameters are not supported; use ${p.name.getText()}: Option<T> and pass null for none`);
  if (p.initializer) reporter.fail(p, "default values are not supported; the client passes every argument");
  if (p.dotDotDotToken) reporter.fail(p, "...rest parameters are not supported; take a Vec<T> argument, or remainingAccounts() for accounts");
  if (!ts.isIdentifier(p.name) || !p.type) reporter.fail(p, "parameters need a plain name and an explicit type");
}

/** Why a name cannot be used as a C member, or undefined when it can. */
export function cNameProblem(name: string): string | undefined {
  if (name.includes("__") || name.startsWith("_")) return `"${name}": names starting with "_" or containing "__" are reserved for generated code`;
  if (name.includes("$")) return `"${name}": "$" is not allowed in names`;
  if (C_RESERVED.has(name) || /^(_[A-Z]|ERROR_|TS_|INT\d|UINT\d|ALT_BN128_|SECP256K1_|POSEIDON_|SHA256_|KECCAK_|BLAKE3_)/.test(name))
    return `"${name}" is reserved in the generated C; pick another name`;
  return undefined;
}

/** Report names that differ in TypeScript but meet in snake_case (the IDL and Anchor clients use snake_case). */
function checkSnakeDuplicates(names: { name: string; node: ts.Node }[], what: string, reporter: Reporter) {
  const seen = new Map<string, string>();
  for (const n of names) {
    const snake = snakeCase(n.name);
    const prev = seen.get(snake);
    if (prev !== undefined) reporter.error(n.node, `${what} "${n.name}" and "${prev}" are both "${snake}" in the IDL; rename one`);
    else seen.set(snake, n.name);
  }
}

/** Exports of the `typesol` module that are types (everything else is a function). */
const TYPE_EXPORTS = new Set([
  ...INT_NAMES,
  "f64",
  "Pubkey",
  "AccountMeta",
  "Signer",
  "AccountInfo",
  "Account",
  "Mut",
  "Inout",
  "Init",
  "Seed",
  "TokenAccount",
  "Mint",
  "SystemProgram",
  "TokenProgram",
  "Token2022Program",
  "TokenInterface",
  "FixedArray",
  "FixedString",
  "FixedVec",
  "BigVec",
  "BigVecSlice",
  "RawArray",
  "ReadonlyRawArray",
  "RedBlackTree",
  "ReadonlyRedBlackTree",
  "RbEntry",
  "InstructionBytes",
  "Program",
  "UncheckedProgram",
  "CpiAccount",
  "CpiData",
  "Bytes",
  "Option",
  "Vec",
  "Zeroed",
  "RemainingAccounts",
  "RemainingAccount",
  "Hash",
  "InstructionsSysvar",
  "InitIfNeeded",
  "PythPriceUpdate",
  "AssociatedTokenProgram",
  "TokenMetadataProgram",
  "MemoProgram",
  "StakeProgram",
  "SlotHashesSysvar",
  "StakeHistorySysvar",
  "SwitchboardFeed",
  "SwitchboardRandomness",
  "HasOne",
  "TokenOf",
  "MintOf",
  "Seeds",
  "CloseTo",
  "Address",
  "Ata",
  "Owner",
  "Executable",
  "Dup",
  "Signed",
  "Migrate",
  "Optional",
  "EventAuthority",
  "MplCoreProgram",
  "BubblegumProgram",
  "SelfProgram",
  "ProgramData",
  "SignerSeeds",
  "SystemAccount",
  "EpochRewards",
]);

/** Largest fixed array a struct may declare, and largest FixedString. */
const MAX_ARRAY_LEN = 1_000_000;
const MAX_STRING_CAP = 10_240;
/** Solana's account size limit, and what a program can allocate itself through a CPI (Init<T>). */
export const MAX_ACCOUNT_SIZE = 10 * 1024 * 1024;
/** sol_set_return_data's limit. */
export const MAX_RETURN_DATA = 1024;
export const MAX_CPI_ALLOCATION = 10 * 1024;

export interface Analysis {
  model: ProgramModel;
  /** A generic helper's instance for these type arguments (analyzed once, then kept in `model.helpers`). */
  instantiate(g: GenericHelper, typeArgs: TypeArg[], fnArgs?: string[]): Helper;
  /** TypeScript's checker: used for narrowing (which variant a data-enum value is in a branch). */
  checker: ts.TypeChecker;
  sourceFile: ts.SourceFile;
  /** Every TypeSOL file of the program, entry last. */
  files: string[];
  /** Each of those files' text as the compiler parsed it (a build checks the bytes it records against it). */
  texts: Map<string, string>;
  /** Local identifier -> `typesol` export name, for imports. */
  imports: Map<string, string>;
  reporter: Reporter;
}

/** What a generic helper's type parameter stands for: a scalar, or a fixed-size struct. */
export type TypeArg = ScalarType | { kind: "struct"; name: string };

/** A struct named by a type reference, through the type parameters of a generic helper's instance. */
export function structNameOf(node: ts.TypeNode, scope: Pick<TypeScope, "structArgs">): string | undefined {
  if (!ts.isTypeReferenceNode(node) || !ts.isIdentifier(node.typeName) || node.typeArguments?.length) return undefined;
  return scope.structArgs?.get(node.typeName.text) ?? node.typeName.text;
}

/** What type resolution needs: imports, unit enums, and where to record Option<T> uses. */
export interface TypeScope {
  imports: Map<string, string>;
  /** Inside a generic helper's instance: type parameter -> the type it stands for. */
  typeArgs?: Map<string, ScalarType>;
  /** Inside a generic helper's instance: type parameter -> the struct it stands for. */
  structArgs?: Map<string, string>;
  enums: Map<string, EnumDef>;
  dataEnums?: Map<string, DataEnumDef>;
  options: Map<string, OptionInner>;
}

export function snakeCase(name: string): string {
  return name
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .replace(/([A-Z])([A-Z][a-z])/g, "$1_$2")
    .toLowerCase();
}

/**
 * An argument's IDL name. Anchor keeps arguments and accounts apart, so an instruction may take an account and an
 * argument of one name (`authority`); TypeScript cannot, so the argument is written with a trailing underscore
 * (`authority_`) and recorded without it.
 */
/** `/** @repr c *\/` (packed, align N) / `@repr rust` and `/** @serialization bytemuck *\/` on a type: see IdlMeta. */
function idlMetaOf(decl: ts.Node, reporter: Reporter): IdlMeta | undefined {
  const text = (name: string) => {
    const tag = ts.getJSDocTags(decl).find((t) => t.tagName.text === name);
    return tag ? { tag, words: (typeof tag.comment === "string" ? tag.comment : "").trim().split(/\s+/).filter(Boolean) } : undefined;
  };
  const repr = text("repr");
  const serialization = text("serialization");
  if (!repr && !serialization) return undefined;
  const meta: IdlMeta = {};
  if (repr) {
    const [kind, ...rest] = repr.words;
    if (kind !== "c" && kind !== "rust") reporter.fail(repr.tag, "@repr is c or rust, then optionally packed and align N: @repr c align 8");
    meta.repr = { kind };
    for (let i = 0; i < rest.length; i++) {
      if (rest[i] === "packed") meta.repr.packed = true;
      else if (rest[i] === "align" && /^\d+$/.test(rest[i + 1] ?? "")) meta.repr.align = Number(rest[++i]);
      else reporter.fail(repr.tag, `@repr: unknown "${rest[i]}" (packed, align N)`);
    }
  }
  if (serialization) {
    if (serialization.words.length !== 1) reporter.fail(serialization.tag, "@serialization takes one word: bytemuck, bytemuckunsafe, …");
    meta.serialization = serialization.words[0];
  }
  return meta;
}

/** A struct field's IDL name: snake_case, and an account member's name plus "_" (`key_`) without the "_". */
export function fieldIdlName(name: string): string {
  return name.endsWith("_") && ACCOUNT_MEMBERS.has(name.slice(0, -1)) ? snakeCase(name.slice(0, -1)) : snakeCase(name);
}

export function argIdlName(name: string, accountNames: readonly string[]): string {
  const base = snakeCase(name);
  if (base.length > 1 && base.endsWith("_") && !base.endsWith("__") && accountNames.some((a) => snakeCase(a) === base.slice(0, -1))) return base.slice(0, -1);
  return base;
}

/**
 * An account struct's discriminator: Anchor's sha256("account:<Name>")[..8], or the one a `/** @discriminator … *\/` tag
 * gives (a sha256 preimage such as `account:Counter`, or 0x and 8 bytes), e.g. for an old version of a struct kept under
 * a new name for Migrate<From, To>; 0x and 1 to 7 bytes for another program's account (`Owner<Account<T>, "…">`).
 */
function accountDiscriminator(decl: ts.Node, name: string, reporter: Reporter): number[] {
  const tag = ts.getJSDocTags(decl).find((t) => t.tagName.text === "discriminator");
  if (!tag) return discriminator(`account:${name}`);
  const text = (typeof tag.comment === "string" ? tag.comment : (ts.getTextOfJSDocComment(tag.comment) ?? "")).trim();
  // 8 bytes; another program's account may have a shorter one (Solend's reserve: its version byte).
  if (/^0x([0-9a-fA-F]{2}){1,8}$/.test(text)) return [...Buffer.from(text.slice(2), "hex")];
  if (text && !text.startsWith("0x")) return discriminator(text);
  reporter.fail(decl, "@discriminator on an account struct needs a sha256 preimage (account:<Name>) or 0x and 8 bytes (1 to 8 for another program's account)");
}

export function discriminator(preimage: string): number[] {
  return [...createHash("sha256").update(preimage).digest().subarray(0, 8)];
}

/** Run the TypeScript checker over the entry file with `typesol` mapped to our declarations. */
/**
 * Library declarations (TypeScript's lib files, typesol.d.ts) parsed once per process: an editor checks the same
 * program on every keystroke, and these never change.
 */
const libSourceFiles = new Map<string, ts.SourceFile>();

/** Source text by absolute path: an editor's unsaved buffers, read instead of the files on disk. */
export type SourceOverrides = ReadonlyMap<string, string>;

function typecheck(entry: string, files?: SourceOverrides): { program: ts.Program; sourceFile: ts.SourceFile } {
  const options: ts.CompilerOptions = {
    strict: true,
    noEmit: true,
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    types: [],
    lib: ["lib.es2022.d.ts"],
    paths: { typesol: [LIB_PATH] },
    skipLibCheck: true,
  };
  const host = ts.createCompilerHost(options);
  const getSourceFile = host.getSourceFile.bind(host);
  host.getSourceFile = (fileName, language, onError, shouldCreate) => {
    const text = files?.get(path.resolve(fileName));
    if (text !== undefined) return ts.createSourceFile(fileName, text, language, true);
    const lib = fileName.endsWith(".d.ts") && (path.resolve(fileName) === LIB_PATH || fileName.includes(`${path.sep}typescript${path.sep}lib${path.sep}`));
    if (!lib) return getSourceFile(fileName, language, onError, shouldCreate);
    let sf = libSourceFiles.get(fileName);
    if (!sf) {
      sf = getSourceFile(fileName, language, onError, shouldCreate);
      if (sf) libSourceFiles.set(fileName, sf);
    }
    return sf;
  };
  if (files) {
    const readFile = host.readFile.bind(host);
    const fileExists = host.fileExists.bind(host);
    host.readFile = (f) => files.get(path.resolve(f)) ?? readFile(f);
    host.fileExists = (f) => files.has(path.resolve(f)) || fileExists(f);
  }
  const program = ts.createProgram([entry], options, host);
  const sourceFile = program.getSourceFile(entry);
  if (!sourceFile) throw new CompileError([{ file: entry, line: 1, column: 1, message: "cannot read source file" }]);

  // Every TypeSOL source in the program (the entry and the files it imports), not lib declarations.
  const userFiles = program.getSourceFiles().filter((f) => !f.isDeclarationFile && path.resolve(f.fileName) !== LIB_PATH);
  const tsDiagnostics = userFiles.flatMap((f) => ts.getPreEmitDiagnostics(program, f));
  if (tsDiagnostics.length > 0) {
    const diagnostics: Diagnostic[] = tsDiagnostics.map((d) => {
      const flat = ts.flattenDiagnosticMessageText(d.messageText, "\n");
      const hint = hintForTypeScript(d, flat, LIB_PATH);
      const shown = messageForTypeScript(d, flat);
      const message = hint ? `${shown}\nhint: ${hint}` : shown;
      const extra = hint ? { hint } : {};
      if (!d.file || d.start === undefined) return { file: entry, line: 1, column: 1, message, ...extra };
      const { line, character } = d.file.getLineAndCharacterOfPosition(d.start);
      return { file: d.file.fileName, line: line + 1, column: character + 1, message, length: d.length, ...extra };
    });
    throw new CompileError(diagnostics);
  }
  return { program, sourceFile };
}

const isRelative = (spec: string) => spec.startsWith("./") || spec.startsWith("../");

/** Resolve a relative import to a `.ts` file next to `from`, or undefined. */
export function resolveRelative(from: string, spec: string): string | undefined {
  const base = path.resolve(path.dirname(from), spec.replace(/\.js$/, ""));
  for (const candidate of [base, `${base}.ts`, path.join(base, "index.ts")]) {
    if (candidate.endsWith(".ts") && ts.sys.fileExists(candidate)) return candidate;
  }
  return undefined;
}

/**
 * Reject foreign imports before typechecking so the user sees why, not "cannot find module".
 * Follows relative imports so every file of the program is checked.
 */
function checkImports(entry: string, files?: SourceOverrides): void {
  const reporter: Reporter = new Reporter();
  const seen = new Set<string>();
  const visit = (file: string) => {
    if (seen.has(file)) return;
    seen.add(file);
    const text = files?.get(file) ?? ts.sys.readFile(file);
    if (text === undefined) throw new CompileError([{ file, line: 1, column: 1, message: "cannot read source file" }]);
    const sf = ts.createSourceFile(file, text, ts.ScriptTarget.ES2022, true);
    for (const stmt of sf.statements) {
      if (ts.isImportDeclaration(stmt) || (ts.isExportDeclaration(stmt) && stmt.moduleSpecifier)) {
        const spec = (stmt.moduleSpecifier as ts.StringLiteral).text;
        if (spec === "typesol") continue;
        if (!isRelative(spec)) {
          reporter.error(stmt, `only imports from "typesol" and relative TypeSOL files ("./math") are allowed, got "${spec}"`);
          continue;
        }
        const target = resolveRelative(file, spec);
        if (!target) reporter.error(stmt, `cannot find "${spec}" (looked for ${spec}.ts and ${spec}/index.ts)`);
        else visit(target);
      }
    }
  };
  visit(entry);
  reporter.throwIfAny();
}

/** Program files in dependency order: imported files before the files that import them, entry last. */
function programFiles(program: ts.Program, entry: string): ts.SourceFile[] {
  const order: ts.SourceFile[] = [];
  const seen = new Set<string>();
  const visit = (file: string) => {
    if (seen.has(file)) return;
    seen.add(file);
    const sf = program.getSourceFile(file)!;
    for (const stmt of sf.statements)
      if (ts.isImportDeclaration(stmt)) {
        const spec = (stmt.moduleSpecifier as ts.StringLiteral).text;
        if (isRelative(spec)) visit(resolveRelative(file, spec)!);
      }
    order.push(sf);
  };
  visit(entry);
  return order;
}

/** The failure-line constants that may be `null`: such failures return their error without logging anything. */
const SILENCEABLE_PREFIXES = ["ERROR_LOG_PREFIX", "PROGRAM_ERROR_LOG_PREFIX"];

export function analyze(entry: string, files?: SourceOverrides): Analysis {
  const entryPath = path.resolve(entry);
  checkImports(entryPath, files);
  const { program, sourceFile } = typecheck(entryPath, files);
  const reporter: Reporter = new Reporter();
  const errorEnums = new Map<string, Map<string, ErrorDef>>();
  const enums = new Map<string, EnumDef>();
  const options = new Map<string, OptionInner>();
  const dataEnums = new Map<string, DataEnumDef>();
  const constants = new Map<string, ConstDef>();
  const pendingConstTypes: { def: ConstDef; type?: ts.TypeNode; imports: Map<string, string>; init: ts.Expression }[] = [];
  const errors: ErrorDef[] = [];
  const functions: { node: ts.FunctionDeclaration; imports: Map<string, string> }[] = [];
  const helperNodes: HelperSource[] = [];
  const interfaces: { decl: StructDecl; imports: Map<string, string> }[] = [];
  const groups: AccountGroups = new Map();
  const aliases: { decl: ts.TypeAliasDeclaration; imports: Map<string, string> }[] = [];
  /** `type Price = u64`: plain aliases (not data enums) and the imports of the file declaring each. */
  const simpleAliases = new Map<ts.TypeAliasDeclaration, Map<string, string>>();
  const fileImports = new Map<ts.SourceFile, Map<string, string>>();
  /** Program-wide names (structs, enums, helpers) -> declaring file, for collision errors. */
  const declared = new Map<string, string>();
  let entryImports = new Map<string, string>();
  /** The names of every interface and type alias, to tell which declarations failed (see brokenTypes). */
  const typeDecls = new Set<string>();

  const isExported = (n: ts.Node) => ts.canHaveModifiers(n) && (ts.getModifiers(n) ?? []).some((m) => m.kind === ts.SyntaxKind.ExportKeyword);
  const declare = (name: ts.Identifier, file: ts.SourceFile) => {
    // These prefixes name the IDL types TypeSOL generates for FixedString<N>, Option and data enums in account data.
    if (/^(FixedString\d|FixedVec\d|FixedOption_|FixedEnum_)/.test(name.text))
      reporter.fail(name, `"${name.text}" is reserved for IDL types TypeSOL generates; pick another name`);
    const prev = declared.get(name.text);
    if (prev) reporter.fail(name, `"${name.text}" is already declared in ${path.basename(prev)}; names are program-wide`);
    declared.set(name.text, file.fileName);
  };

  for (const file of programFiles(program, entryPath)) {
    const isEntry = file === sourceFile;
    const imports = new Map<string, string>();
    fileImports.set(file, imports);
    if (isEntry) entryImports = imports;
    for (const stmt of file.statements) {
      reporter.guard(() => {
        if (ts.isImportDeclaration(stmt)) {
          const spec = (stmt.moduleSpecifier as ts.StringLiteral).text;
          const bindings = stmt.importClause?.namedBindings;
          if (!bindings || !ts.isNamedImports(bindings) || stmt.importClause?.name) reporter.fail(stmt, `use named imports: import { ... } from "${spec}"`);
          if (spec === "typesol") {
            for (const el of bindings.elements) imports.set(el.name.text, (el.propertyName ?? el.name).text);
          } else {
            // Structs, enums and helpers share one program-wide namespace in the generated C, so keep names.
            for (const el of bindings.elements)
              if (el.propertyName) reporter.fail(el, `renaming imports from TypeSOL files is not supported; import ${el.propertyName.text} as is`);
          }
        } else if (ts.isInterfaceDeclaration(stmt)) {
          typeDecls.add(stmt.name.text);
          // A struct that is not exported is the file's own (helpers, locals): it stays out of the IDL (see
          // checkLocalStructs). An account group is part of the instructions' accounts, so it is exported.
          if (!isExported(stmt) && isAccountGroup(stmt, imports)) reporter.fail(stmt, "account groups must be exported: export interface …");
          declare(stmt.name, file);
          // An interface of accounts is an account group (Anchor's composite `#[derive(Accounts)]` field), not a struct.
          if (isAccountGroup(stmt, imports) && stmt.heritageClauses?.length)
            reporter.fail(
              stmt.heritageClauses[0]!,
              "an account group cannot extend other types: list its accounts, or hold another group as a field (inner: OtherGroup)",
            );
          if (isAccountGroup(stmt, imports)) groups.set(stmt.name.text, { decl: stmt, imports });
          else interfaces.push({ decl: stmt, imports });
        } else if (ts.isTypeAliasDeclaration(stmt)) {
          typeDecls.add(stmt.name.text);
          declare(stmt.name, file);
          const shape = aliasShape(stmt.type);
          if (stmt.typeParameters?.length)
            reporter.fail(
              stmt,
              shape === "alias"
                ? "type aliases cannot be generic: name one type, type Price = u64"
                : shape === "struct"
                  ? "structs cannot be generic: declare one struct per field type (type PairU64 = { a: u64; b: u64 })"
                  : "data enums cannot be generic",
            );
          // `type Point = { x: u64; y: u64 }`: a struct, as `interface Point { … }` is.
          if (shape === "struct") {
            if (isAccountGroup(stmt, imports)) reporter.fail(stmt, `account groups are interfaces: export interface ${stmt.name.text} { … }`);
            interfaces.push({ decl: stmt, imports });
            return;
          }
          if (shape === "literals")
            reporter.fail(
              stmt.type,
              `a union of literal types (${stmt.type.getText()}) is not supported: use an enum (export enum ${stmt.name.text} { … }) for named choices, or the integer type itself`,
            );
          if (shape === "intersection")
            reporter.fail(
              stmt.type,
              `intersection types (${stmt.type.getText()}) are not supported: declare an interface that extends the named structs and adds the other fields (interface ${stmt.name.text} extends Base { … })`,
            );
          if (shape === "mixed")
            reporter.fail(
              stmt.type,
              'a union of named types is not a data enum: list the variants as object types (type Event = { kind: "Fill"; price: u64 } | { kind: "Place"; … }), or alias a single type (type Price = u64, type Maybe = Point | null)',
            );
          // `type Price = u64`: another name for a type, replaced by that type wherever it is used (substituteAliases).
          if (shape === "alias") simpleAliases.set(stmt, imports);
          else {
            if (!isExported(stmt)) reporter.fail(stmt, "data enums (type X = { kind: ... } | ...) must be exported");
            aliases.push({ decl: stmt, imports });
          }
        } else if (ts.isEnumDeclaration(stmt)) {
          if (!isExported(stmt)) reporter.fail(stmt, "enums must be exported");
          declare(stmt.name, file);
          const isError = stmt.members.some((m) => m.initializer && ts.isStringLiteral(m.initializer));
          if (isError) {
            // String enum: program errors, codes 6000+ in declaration order (imported files first).
            const members = new Map<string, ErrorDef>();
            // A doc comment belongs to the member that starts on a later line. `A = "a", /** @code 6200 */ B = "b"`
            // leaves the tag on no member (TypeScript reads it as trailing A's comma), so B would silently take the
            // next code: refuse it instead, and a tag in a comment that is not a doc comment, or in a doc comment that
            // another one follows (only the last is read). In a doc comment, as TypeScript reads it, a tag is any
            // `@code` after the start, whitespace or `*` (`/** The second. @code 6200 */` is one); in a // or /* … */
            // comment, only one first on a line of the comment is reported, so prose (`// see the @code docs`) is not.
            const scanner = ts.createScanner(ts.ScriptTarget.Latest, false, ts.LanguageVariant.Standard, file.text);
            scanner.resetTokenState(stmt.members.pos);
            const isDoc = (text: string) => text.startsWith("/**") && text !== "/**/";
            const tagged = (text: string) =>
              isDoc(text) ? /(?:^|[\s*])@code\b/.test(text) : /^\/[*/]\**\s*@code\b/.test(text) || /\n\s*\*?\s*@code\b/.test(text);
            // A tag above the enum itself numbers no member: refused, not ignored.
            for (const r of ts.getLeadingCommentRanges(file.text, stmt.pos) ?? []) {
              const text = file.text.slice(r.pos, r.end);
              if (r.kind === ts.SyntaxKind.MultiLineCommentTrivia && isDoc(text) && tagged(text)) {
                const first = stmt.members[0] ? `, ${stmt.members[0].name.getText(file)}` : "";
                reporter.fail(
                  stmt.name,
                  `this @code tag is not read: a tag above the enum numbers no member; put /** @code … */ above its first member${first}`,
                );
              }
            }
            for (let k = scanner.scan(); k !== ts.SyntaxKind.EndOfFileToken && scanner.getTokenStart() < stmt.end; k = scanner.scan()) {
              if (k !== ts.SyntaxKind.MultiLineCommentTrivia && k !== ts.SyntaxKind.SingleLineCommentTrivia) continue;
              const text = scanner.getTokenText();
              if (!tagged(text)) continue;
              const at = scanner.getTokenStart();
              const next = stmt.members.find((m) => m.getStart(file) > at);
              const above = next ? `above ${next.name.getText(file)}` : "above the member it numbers";
              const doc = k === ts.SyntaxKind.MultiLineCommentTrivia && isDoc(text);
              if (!doc) {
                reporter.fail(
                  next ?? stmt,
                  `this @code tag is not read: only a doc comment (/** … */) is, not a ${text.startsWith("//") ? "// comment" : "/* … */ comment"}; write /** @code … */ ${above}`,
                );
                continue;
              }
              const docs = next ? ts.getJSDocCommentsAndTags(next).filter((d) => ts.isJSDoc(d)) : [];
              if (docs.some((d) => d.getStart(file) === at)) continue;
              const lineStart = file.text.lastIndexOf("\n", at - 1) + 1;
              reporter.fail(
                next ?? stmt,
                !next
                  ? "this @code tag is not read: it follows the last member; put /** @code … */ on its own line above the member it numbers"
                  : file.text.slice(lineStart, at).trim()
                    ? `this @code tag is not read: other code comes before it on its line; put /** @code … */ on its own line ${above}`
                    : docs.some((d) => d.getStart(file) > at)
                      ? `this @code tag is not read: another doc comment follows it, and only the last one above ${next.name.getText(file)} is read; put the tag in that one`
                      : `this @code tag is not read; put /** @code … */ on its own line ${above}`,
              );
            }
            for (const m of stmt.members) {
              if (!m.initializer || !ts.isStringLiteral(m.initializer)) reporter.fail(m, 'error enum members need a string message: Name = "message"');
              // Codes run on from the last one; `/** @code 6200 */` sets a member's (Anchor's `Variant = 200`), and the
              // members after it continue from there.
              let code = errors.length ? errors[errors.length - 1]!.code + 1 : 6000;
              const tag = ts.getJSDocTags(m).find((t) => t.tagName.text === "code");
              if (tag) {
                const text = typeof tag.comment === "string" ? tag.comment.trim() : "";
                // The first code may be below 6000: a native program's `ProgramError::Custom(n)` errors start at 0.
                const least = errors.length ? code : 0;
                if (!/^\d+$/.test(text) || Number(text) < least || Number(text) > 4_294_967_295)
                  reporter.fail(m, `@code must be a number from ${least} up (codes only go up; untagged ones start at 6000)`);
                code = Number(text);
              }
              const def = { code, name: m.name.getText(file), msg: m.initializer.text };
              // Names identify errors in the IDL: they must be unique across the program.
              if (errors.some((e) => e.name === def.name)) reporter.fail(m, `error "${def.name}" is already declared; error names are program-wide`);
              if (/^RequireFailed\d+$/.test(def.name)) reporter.fail(m, `"${def.name}" is reserved for require("...") messages`);
              errors.push(def);
              members.set(def.name, def);
            }
            errorEnums.set(stmt.name.text, members);
          } else {
            // Unit-variant value enum: stored as its u8 variant index, like Borsh.
            const variants: string[] = [];
            stmt.members.forEach((m, i) => {
              if (m.initializer && !(ts.isNumericLiteral(m.initializer) && Number(m.initializer.text) === i))
                reporter.fail(m, "value enum members are numbered 0, 1, 2… in order; leave out initializers");
              variants.push(m.name.getText(file));
            });
            if (variants.length === 0 || variants.length > 256) reporter.fail(stmt, "enums need 1..256 variants");
            const idlMeta = idlMetaOf(stmt, reporter);
            enums.set(stmt.name.text, { name: stmt.name.text, variants, ...(idlMeta ? { idlMeta } : {}) });
          }
        } else if (ts.isFunctionDeclaration(stmt)) {
          // Exported functions of the entry file are instructions; everything else is a helper.
          if (isEntry && isExported(stmt)) {
            // Instructions share the program-wide namespace too, so a helper cannot shadow one.
            if (stmt.name) declare(stmt.name, file);
            functions.push({ node: stmt, imports });
          } else {
            // A helper without a body: `declare function` (nothing to compile) or an overload signature.
            if (!stmt.body) {
              const declared = (ts.getModifiers(stmt) ?? []).some((m) => m.kind === ts.SyntaxKind.DeclareKeyword);
              reporter.fail(
                stmt,
                declared
                  ? "declare function has no body to compile: a program calls only the helpers it defines and TypeSOL's built-ins (another program is called with a CPI)"
                  : "overload signatures are not supported: write one function, with an Option<T> parameter for an argument that may be left out",
              );
            }
            if (stmt.name) declare(stmt.name, file);
            if (stmt.name) helperNodes.push({ node: stmt, name: stmt.name.text, display: stmt.name.text, decl: stmt, imports });
          }
        } else if (ts.isVariableStatement(stmt)) {
          // Top-level compile-time constants: const NAME = 4n / true / "seed"
          if (!(stmt.declarationList.flags & ts.NodeFlags.Const)) reporter.fail(stmt, "top-level variables must be const literals");
          for (const d of stmt.declarationList.declarations) {
            if (!ts.isIdentifier(d.name) || !d.initializer) reporter.fail(d, "declare const NAME = literal");
            const init = d.initializer;
            // `const f = (…): T => …` / `const f = function (…) {…}`: a helper.
            if (ts.isArrowFunction(init) || ts.isFunctionExpression(init)) {
              if (isEntry && isExported(stmt)) reporter.fail(d.name, "instructions are function declarations: export function name(…)");
              declare(d.name, file);
              helperNodes.push({ node: init, name: d.name.text, display: d.name.text, decl: d, imports });
              continue;
            }
            let value: ConstDef["value"];
            if (ts.isCallExpression(init) && ts.isIdentifier(init.expression) && imports.get(init.expression.text) === "pubkey") {
              const arg = init.arguments[0];
              if (init.arguments.length !== 1 || !ts.isStringLiteral(arg)) reporter.fail(init, 'pubkey("…") takes one base58 string literal');
              const bytes = decodeAddress(arg.text);
              if (!bytes) reporter.fail(arg, `"${arg.text}" is not a valid base58 Solana address`);
              value = { pubkey: [...bytes] };
            } else if (ts.isBigIntLiteral(init)) value = BigInt(init.text.slice(0, -1).replace(/_/g, ""));
            else if (ts.isPrefixUnaryExpression(init) && init.operator === ts.SyntaxKind.MinusToken && ts.isBigIntLiteral(init.operand))
              value = -BigInt(init.operand.text.slice(0, -1).replace(/_/g, ""));
            else if (init.kind === ts.SyntaxKind.TrueKeyword || init.kind === ts.SyntaxKind.FalseKeyword) value = init.kind === ts.SyntaxKind.TrueKeyword;
            else if (ts.isStringLiteral(init)) value = init.text;
            // `const ERROR_LOG_PREFIX = null`: failures log nothing, as a native program returning an error.
            else if (init.kind === ts.SyntaxKind.NullKeyword && SILENCEABLE_PREFIXES.includes(d.name.text)) {
              if (d.type) reporter.fail(d.type, `leave the type out: const ${d.name.text} = null`);
              value = null;
            } else if (init.kind === ts.SyntaxKind.NullKeyword)
              reporter.fail(
                init,
                `only ${SILENCEABLE_PREFIXES.join(" and ")} can be null (failures that log nothing); other constants are bigint, boolean or string literals, or pubkey("…")`,
              );
            // `const EVENT_ROOM = 1280n - 34n`, `const ASKS_AT = BIDS_AT + 2n * BOOK`: integers folded here.
            else if (isConstantExpression(init)) value = foldConstant(init, constants, reporter);
            else
              reporter.fail(
                init,
                'top-level constants are bigint, boolean or string literals, pubkey("…"), or integer expressions over literals and earlier constants (const ROOM = 1280n - 34n)',
              );
            declare(d.name, file);
            const def: ConstDef = { name: d.name.text, value };
            constants.set(def.name, def);
            // Typed constants are folded again in their type below; untyped expressions are kept in order with them, as
            // they may use one whose value that changes (`~` within an unsigned width).
            if (d.type || (typeof value === "bigint" && isConstantExpression(init))) pendingConstTypes.push({ def, type: d.type, imports, init });
          }
        } else {
          reporter.fail(stmt, unsupportedSyntax(stmt.kind, "top level", stmt));
        }
      });
    }
  }

  const fstrings = new Set<number>();
  const fixedVecs = new Map<string, FieldType & { kind: "vec" }>();
  const scopeFor = (imports: Map<string, string>): TypeScope => ({ imports, enums, options, dataEnums });
  if (simpleAliases.size) substituteAliases(program, entryPath, simpleAliases, fileImports, reporter);
  // Constants whose typed value differs from the first, untyped fold: untyped expressions using them are folded again.
  const refolded = new Set<string>();
  const uses = (e: ts.Node): boolean => (ts.isIdentifier(e) && refolded.has(e.text)) || !!ts.forEachChild(e, (n) => uses(n) || undefined);
  for (const c of pendingConstTypes) {
    reporter.guard(() => {
      if (!c.type) {
        if (!uses(c.init)) return;
        const v = foldConstant(c.init, constants, reporter);
        if (v !== c.def.value) refolded.add(c.def.name);
        c.def.value = v;
        return;
      }
      const t = resolveScalarType(c.type, scopeFor(c.imports));
      if (!t || t.kind !== "int") reporter.fail(c.type, "annotate constants with an integer type, or leave the type out");
      if (typeof c.def.value !== "bigint") reporter.fail(c.type, "only integer constants take a type annotation");
      const info = INT_INFO[t.name];
      // An expression is computed in its type, as Rust's `const X: u64 = …` is: every step must fit, not only the result.
      const literal =
        ts.isBigIntLiteral(c.init) ||
        (ts.isPrefixUnaryExpression(c.init) && c.init.operator === ts.SyntaxKind.MinusToken && ts.isBigIntLiteral(c.init.operand));
      // The typed fold is the value (`~1n` is 254 in a u8, not -2).
      if (!literal && isConstantExpression(c.init)) {
        const v = foldConstant(c.init, constants, reporter, t.name);
        if (v !== c.def.value) refolded.add(c.def.name);
        c.def.value = v;
      }
      if (c.def.value < info.min || c.def.value > info.max) reporter.fail(c.type, `${c.def.value} does not fit in ${t.name}`);
      c.def.type = t;
    });
  }
  const structs = analyzeStructs(interfaces, aliases, dataEnums, reporter, scopeFor, fstrings, fixedVecs, new Set(groups.keys()));
  brokenTypes = new Set(
    [...typeDecls].filter((n) => !structs.has(n) && !groups.has(n) && !dataEnums.has(n) && ![...simpleAliases.keys()].some((d) => d.name.text === n)),
  );
  // u256 is a computation type: nothing stores, sends or returns it (the IDL has no 256-bit integer).
  for (const s of structs.values())
    for (const f of s.fields)
      if (hasU256(f.type)) reporter.error(s.node ?? interfaces[0]!.decl, `${s.name}.${f.name}: u256 is for computation; store a u128 (or two u128s)`);

  const checker = program.getTypeChecker();
  // `{ ...p, x: 1n }` is a struct literal's: one whose type is a struct of the program (a typed local, a field, a helper
  // parameter, a result). Elsewhere (a built-in's object argument) the entries are read by name, which a spread hides.
  for (const file of programFiles(program, entryPath)) {
    const visit = (n: ts.Node): void => {
      if (ts.isSpreadAssignment(n)) {
        let t = checker.getContextualType(n.parent);
        // An Option of a struct (`Point | null`): the struct.
        if (t?.isUnion()) {
          const some = t.types.filter((x) => !(x.flags & (ts.TypeFlags.Null | ts.TypeFlags.Undefined)));
          t = some.length === 1 ? some[0] : undefined;
        }
        const sym = t?.aliasSymbol ?? t?.getSymbol();
        const decls = sym?.declarations ?? [];
        const s = sym && structs.get(sym.name);
        if (!s || !decls.includes(s.node))
          reporter.error(n, "spread (...) is supported in struct literals only (const q: Point = { ...p, x: 1n }); write this object's fields one by one");
      }
      ts.forEachChild(n, visit);
    };
    visit(file);
  }
  // Local `const f = (…) => …` in any function body (and in those local functions): lifted to helpers.
  const locals: HelperSource[] = [];
  const taken = new Set<string>();
  const collectLocals = (body: ts.Node, outer: string, imports: Map<string, string>, fn: HelperNode) => {
    const generic = !!fn.typeParameters?.length;
    const visit = (n: ts.Node): void => {
      if (ts.isVariableDeclaration(n) && n.initializer && (ts.isArrowFunction(n.initializer) || ts.isFunctionExpression(n.initializer))) {
        reporter.guard(() => {
          if (!ts.isIdentifier(n.name)) reporter.fail(n.name, "name local functions: const f = (…) => …");
          if (generic) reporter.fail(n, "local functions inside a generic helper are not supported; declare this one at the top level");
          if (!(n.parent.flags & ts.NodeFlags.Const) || !ts.isVariableStatement(n.parent.parent))
            reporter.fail(n, "declare local functions with const: const f = (…) => …");
          if (n.name.text.includes("__") || n.name.text.includes("$")) reporter.fail(n.name, `"${n.name.text}": "__" and "$" are reserved in names`);
          let name = `${outer}__${n.name.text}`;
          for (let i = 2; taken.has(name); i++) name = `${outer}__${n.name.text}__${i}`;
          taken.add(name);
          const src: HelperSource = { node: n.initializer as ts.ArrowFunction, name, display: n.name.text, decl: n, imports, outer: fn };
          locals.push(src);
          if (src.node.body) collectLocals(src.node.body, name, imports, src.node);
        });
        return;
      }
      // An arrow written as a helper's function argument (`apply((x: u64): u64 => x + 1n, v)`): a local function of
      // its own, passed like a named one. Missing parameter and return types come from the helper's parameter type.
      const found = (ts.isArrowFunction(n) || ts.isFunctionExpression(n)) && ts.isCallExpression(n.parent) ? fnParamType(n, checker) : undefined;
      if (found) {
        reporter.guard(() => {
          const { type: target, owner } = found;
          if (generic) reporter.fail(n, "arrow functions passed inside a generic helper are not supported; declare the function at the top level");
          const lit = n as ts.ArrowFunction | ts.FunctionExpression;
          // Types left out are taken from the helper's parameter type, as written in the helper's file: its names are
          // resolved with that file's imports (added to this function's), and its type parameters cannot be.
          const typeParams = new Set((owner.typeParameters ?? []).map((t) => t.name.text));
          const usesTypeParam = (t: ts.Node): boolean =>
            (ts.isTypeReferenceNode(t) && ts.isIdentifier(t.typeName) && typeParams.has(t.typeName.text)) ||
            !!ts.forEachChild(t, (c) => usesTypeParam(c) || undefined);
          const ownerImports = importsOf.get(owner.getSourceFile()) ?? imports;
          let lifted = imports;
          const graft = (from: ts.TypeNode | undefined, at: ts.Node): ts.TypeNode | undefined => {
            if (!from) return undefined;
            // `T` itself, given at the call (`applyT<u64>((v) => …)`): the type written there.
            const call = n.parent as ts.CallExpression;
            if (ts.isTypeReferenceNode(from) && ts.isIdentifier(from.typeName) && typeParams.has(from.typeName.text) && call.typeArguments) {
              const i = (owner.typeParameters ?? []).findIndex((t) => t.name.text === (from.typeName as ts.Identifier).text);
              const given = call.typeArguments[i];
              if (given) return given;
            }
            if (usesTypeParam(from))
              reporter.fail(at, `write the types here: the parameter's type uses the helper's type parameter (${[...typeParams].join(", ")})`);
            if (ownerImports !== imports) {
              const names = new Set<string>();
              const collect = (t: ts.Node): void => {
                if (ts.isTypeReferenceNode(t) && ts.isIdentifier(t.typeName)) names.add(t.typeName.text);
                ts.forEachChild(t, collect);
              };
              collect(from);
              for (const nm of names) {
                const theirs = ownerImports.get(nm);
                if (theirs === undefined) continue;
                const ours = lifted.get(nm);
                if (ours !== undefined && ours !== theirs)
                  reporter.fail(at, `write the types here: "${nm}" means ${theirs} in the helper's file and ${ours} here`);
                if (ours === undefined) {
                  if (lifted === imports) lifted = new Map(imports);
                  lifted.set(nm, theirs);
                }
              }
            }
            return from;
          };
          lit.parameters.forEach((p, i) => {
            const from = graft(p.type ? undefined : target.parameters[i]?.type, p);
            if (from) (p as { type?: ts.TypeNode }).type = from;
          });
          if (!lit.type) (lit as { type?: ts.TypeNode }).type = graft(target.type, lit);
          let name = `${outer}__fn`;
          for (let i = 2; taken.has(name); i++) name = `${outer}__fn${i}`;
          taken.add(name);
          const src: HelperSource = { node: lit as ts.ArrowFunction, name, display: "the function passed here", decl: lit, imports: lifted, outer: fn };
          locals.push(src);
          if (lit.body) collectLocals(lit.body, name, imports, lit as ts.ArrowFunction);
        });
        return;
      }
      ts.forEachChild(n, visit);
    };
    visit(body);
  };
  const importsOf = new Map<ts.SourceFile, Map<string, string>>();
  for (const f of [...functions, ...helperNodes]) importsOf.set(f.node.getSourceFile(), f.imports);
  for (const f of functions) if (f.node.body && f.node.name) collectLocals(f.node.body, f.node.name.text, f.imports, f.node);
  for (const h of [...helperNodes]) if (h.node.body) collectLocals(h.node.body, h.name, h.imports, h.node);
  const localDecls = new Set(locals.map((l) => l.decl));
  // A local function that reads the enclosing function's variables (or calls one that does) is a closure: it is
  // expanded where it is called, in the enclosing function. The others become helpers of their own.
  const inline = new Set(locals.filter((l) => captures(l, localDecls, checker)).map((l) => l.decl));
  for (let changed = true; changed;) {
    changed = false;
    for (const l of locals)
      if (!inline.has(l.decl) && references(l, inline, checker)) {
        inline.add(l.decl);
        changed = true;
      }
  }
  const closureDecls = new Map(locals.filter((l) => inline.has(l.decl)).map((l) => [l.decl, l.display] as const));

  const helpers = new Map<string, Helper>();
  const generics = new Map<string, GenericHelper>();
  const helperDecls = new Map<ts.Node, string>();
  const factories = new Map<string, { node: HelperNode; imports: Map<string, string> }>();
  for (const fn of [...helperNodes, ...locals.filter((l) => !inline.has(l.decl))]) {
    helperDecls.set(fn.decl, fn.name);
    if (returnsFunction(fn.node)) {
      factories.set(fn.name, { node: fn.node, imports: fn.imports });
      continue;
    }
    const fnParams = fn.node.parameters.map((p, i) => (p.type && ts.isFunctionTypeNode(p.type) ? i : -1)).filter((i) => i >= 0);
    if (fn.node.typeParameters?.length || fnParams.length) {
      reporter.guard(() => {
        for (const tp of fn.node.typeParameters ?? []) if (tp.default) reporter.fail(tp, "type parameters of helpers take no default");
        generics.set(fn.name, {
          name: fn.name,
          display: fn.display,
          node: fn.node,
          typeParams: (fn.node.typeParameters ?? []).map((t) => t.name.text),
          fnParams,
          imports: fn.imports,
        });
      });
      continue;
    }
    const h = reporter.guard(() => analyzeHelper(fn.node, fn.name, fn.display, reporter, scopeFor(fn.imports), structs, undefined, groups));
    if (h) helpers.set(h.name, h);
  }
  const instances = new Map<string, Helper>();
  const instantiate = (g: GenericHelper, typeArgs: TypeArg[], fnArgs: string[] = []): Helper => {
    const argKey = (t: TypeArg) => (t.kind === "struct" ? `S${t.name}` : scalarKey(t));
    const key = [g.name, ...typeArgs.map(argKey), ...fnArgs.map((f) => `fn_${f}`)].join("__");
    const done = instances.get(key);
    if (done) return done;
    const bound = new Map<string, ScalarType>();
    const boundStructs = new Map<string, string>();
    g.typeParams.forEach((n, i) => {
      const t = typeArgs[i]!;
      if (t.kind === "struct") boundStructs.set(n, t.name);
      else bound.set(n, t);
    });
    const display = `${g.display}<${[...typeArgs.map((t) => (t.kind === "struct" ? t.name : typeName(t))), ...fnArgs].join(", ")}>`;
    const h = analyzeHelper(
      g.node,
      key,
      display,
      reporter,
      { ...scopeFor(g.imports), typeArgs: bound, structArgs: boundStructs },
      structs,
      new Set(g.fnParams),
      groups,
    );
    h.typeArgs = bound;
    h.structArgs = boundStructs;
    if (g.fnParams.length) {
      h.fnArgs = new Map(g.fnParams.map((i, k) => [(g.node.parameters[i]!.name as ts.Identifier).text, fnArgs[k]!] as const));
      h.fnArgIndexes = g.fnParams;
    }
    instances.set(key, h);
    helpers.set(key, h);
    return h;
  };
  reporter.guard(() => checkRecursion([...helperNodes, ...locals.filter((l) => !inline.has(l.decl))], helperDecls, checker, reporter));

  const accountStructs = new Set<string>();
  const foreignStructs = new Set<string>();
  const ownStructs = new Set<string>();
  const argStructs = new Set<string>();
  const instructions: Instruction[] = [];
  for (const fn of functions) {
    const ix = reporter.guard(() => analyzeInstruction(fn.node, reporter, scopeFor(fn.imports), structs, groups));
    if (!ix) continue;
    // `/** @fallback */`: Anchor's fallback, run when no instruction matches the data (instead of 101).
    if (ts.getJSDocTags(fn.node).some((t) => t.tagName.text === "fallback")) {
      if (ix.accounts.length || ix.args.length || ix.returns)
        reporter.error(fn.node.name ?? fn.node, "a @fallback takes no parameters and returns nothing: read remainingAccounts() and instructionData()");
      if (instructions.some((o) => o.fallback)) reporter.error(fn.node.name ?? fn.node, "a program has at most one @fallback");
      ix.fallback = true;
    }
    for (const a of ix.args) if (hasU256(a.type)) reporter.error(a.node, `${a.name}: u256 is for computation; take a u128 (or two) and convert with u256(…)`);
    if (ix.returns && hasU256(ix.returns as never)) reporter.error(fn.node.type ?? fn.node, "u256 is for computation; return a u128 (or a struct of them)");
    instructions.push(ix);
    for (const a of ix.args) collectStructs(a.type, structs, dataEnums, argStructs);
    for (const a of ix.args) {
      const seen = new Set<string>();
      collectStructs(a.type, structs, dataEnums, seen);
      // A @layout borsh struct is decoded as a whole argument; inside lists or enums it would need a fixed size.
      const whole = a.type.kind === "structRef" ? a.type.struct : undefined;
      for (const s of seen) {
        if (structs.get(s)!.layout === "borsh" && s !== whole)
          reporter.error(fn.node.name ?? fn.node, `argument ${a.name}: ${s} is @layout borsh; pass it as a whole argument, not inside a list or enum`);
      }
    }
    if (ix.returns?.kind === "struct" && heapVecOf(structs.get(ix.returns.name)!))
      reporter.error(fn.node.name ?? fn.node, `${ix.returns.name} holds a Vec<T>; return data takes a struct with FixedVec<T, N> instead`);
    // A returned struct goes out in its fixed layout, like an argument comes in: it cannot also be a Borsh event.
    if (ix.returns?.kind === "struct") collectStructs(ix.returns, structs, dataEnums, argStructs);
    for (const a of ix.accounts) {
      if (a.kind.kind === "migrate") {
        accountStructs.add(a.kind.from.name);
        accountStructs.add(a.kind.to.name);
      }
      if (a.kind.kind === "account" || a.kind.kind === "init" || a.kind.kind === "zeroed" || a.kind.kind === "initIfNeeded") {
        accountStructs.add(a.kind.struct.name);
        // Owner<Account<T>, "…">: another program's account, which Anchor's IDL lists among the types only.
        if (a.kind.kind === "account" && a.constraints.owner) foreignStructs.add(a.kind.struct.name);
        else {
          ownStructs.add(a.kind.struct.name);
          if (a.kind.struct.accountDiscriminator.length !== 8)
            reporter.error(
              a.node,
              `${a.kind.struct.name}'s discriminator is shorter than 8 bytes: it is another program's account, Owner<Account<${a.kind.struct.name}>, "…">`,
            );
        }
        if (a.kind.struct.viewsOnly)
          reporter.error(
            a.node,
            `${a.kind.struct.name} holds a string (or an enum carrying one), so it is an argument, return value or event; account data uses FixedString<N>`,
          );
      }
    }
  }
  // Arguments are Borsh, where a FixedVec is a Vec (only what it holds). A struct passed as a whole argument and used
  // nowhere else (not account data, not nested, not returned) is read as Anchor sends it: @layout borsh, implied.
  // Anywhere else its FixedVec keeps the padded layout of account data, which an argument cannot have.
  const hasFixedVec = (n: string) => structs.get(n)!.fields.some((f) => f.type.kind === "vec" && f.type.cap !== undefined);
  // An Option anywhere in it (Anchor's BankConfigOpt): Borsh in arguments, one byte when empty.
  const hasOption = (n: string, seen = new Set<string>()): boolean =>
    !seen.has(n) &&
    structs.get(n)!.fields.some((f) => {
      const inner =
        f.type.kind === "option"
          ? "option"
          : f.type.kind === "struct"
            ? f.type.name
            : f.type.kind === "array" && f.type.elem.kind === "struct"
              ? f.type.elem.name
              : undefined;
      return inner === "option" || (inner !== undefined && hasOption(inner, new Set([...seen, n])));
    });
  const holds = (f: StructField, n: string) => {
    const inner = f.type.kind === "array" || f.type.kind === "vec" ? f.type.elem : f.type.kind === "option" ? (f.type.inner as FieldType) : f.type;
    return inner.kind === "struct" && inner.name === n;
  };
  // In another struct, or in a data enum's variant (stored in its fixed layout in account data).
  const nestedSomewhere = (n: string) =>
    [...structs.values()].some((o) => o.fields.some((f) => holds(f, n))) ||
    [...dataEnums.values()].some((e) => e.variants.some((v) => v.fields.some((f) => holds(f, n))));
  for (const ix of instructions)
    for (const a of ix.args) {
      const seen = new Set<string>();
      collectStructs(a.type, structs, dataEnums, seen);
      const whole = a.type.kind === "structRef" ? a.type.struct : undefined;
      for (const n of seen) {
        const sd = structs.get(n)!;
        if (sd.layout === "borsh" || !hasFixedVec(n)) continue;
        const onlyArgument =
          n === whole &&
          !accountStructs.has(n) &&
          !nestedSomewhere(n) &&
          !instructions.some((i) => i.returns?.kind === "struct" && i.returns.name === n) &&
          !instructions.some((i) => i.args.some((x) => x !== a && x.type.kind !== "structRef" && JSON.stringify(x.type).includes(`"${n}"`)));
        if (onlyArgument) {
          sd.layout = "borsh";
          reporter.guard(() => checkBorshLayout(sd, structs, dataEnums, reporter));
          continue;
        }
        reporter.error(
          ix.node.name ?? ix.node,
          `argument ${a.name}: ${n} holds a FixedVec and is also account data, nested or returned: its bytes there are a fixed layout, in instruction data Borsh, and the IDL describes a type one way; declare a separate struct for the argument, or pass the list as its own FixedVec<T, N> argument`,
        );
      }
    }
  // Structs with Options (at any depth) that travel only in instruction data and events (Anchor's BankConfigOpt):
  // Borsh on the wire, an empty Option one byte, while their C layout stays fixed. Not when they are also account
  // data, nested in a fixed-layout struct that is not one of these, or returned.
  {
    const argStructs = new Set<string>();
    for (const ix of instructions) for (const a of ix.args) collectStructs(a.type, structs, dataEnums, argStructs);
    // Also what @layout borsh structs (events, accounts) hold: their bytes there are Borsh at every depth.
    const inBorsh = new Set<string>();
    const collectHeld = (n: string) => {
      for (const f of structs.get(n)?.fields ?? []) {
        const t = f.type.kind === "option" ? (f.type.inner as FieldType) : f.type.kind === "array" ? f.type.elem : f.type;
        if (t.kind === "struct" && !inBorsh.has(t.name)) {
          inBorsh.add(t.name);
          collectHeld(t.name);
        }
      }
    };
    for (const sd of structs.values()) if (sd.layout === "borsh") collectHeld(sd.name);
    const wire = new Set([...argStructs, ...inBorsh].filter((n) => structs.get(n)!.layout !== "borsh" && hasOption(n)));
    const returned = (n: string) => instructions.some((i) => i.returns?.kind === "struct" && i.returns.name === n);
    for (let changed = true; changed;) {
      changed = false;
      for (const n of [...wire]) {
        const heldBy = [...structs.values()].filter((o) => o.fields.some((f) => holds(f, n)));
        if (accountStructs.has(n) || returned(n) || heldBy.some((o) => o.layout !== "borsh" && !wire.has(o.name))) {
          wire.delete(n);
          changed = true;
        }
      }
    }
    for (const n of wire) structs.get(n)!.wire = "borsh";
  }
  // An Option<Vec<T>> field is Borsh, of no fixed size: a field of an event, not of account data, an argument, a
  // returned struct or a struct nested in another.
  for (const sd of structs.values()) {
    const f = sd.fields.find((x) => x.type.kind === "vec" && x.type.optional);
    if (f && (accountStructs.has(sd.name) || argStructs.has(sd.name) || nestedSomewhere(sd.name) || sd.layout === "borsh"))
      reporter.error(sd.node, `${sd.name}.${f.name}: Option<Vec<T>> fields are for events (emit<${sd.name}>), not account data, arguments or nested structs`);
  }
  checkSnakeDuplicates(
    instructions.map((ix) => ({ name: ix.node.name!.text, node: ix.node.name! })),
    "instructions",
    reporter,
  );
  // emitCpi's event instruction (Anchor's EVENT_IX_TAG) is dispatched before every other instruction.
  if (instructions.some((ix) => ix.accounts.some((a) => a.kind.kind === "eventAuthority"))) {
    const tag = [0xe4, 0x45, 0xa5, 0x2e, 0x51, 0xcb, 0x9a, 0x1d];
    for (const ix of instructions) {
      const n = Math.min(ix.discriminator.length, 8);
      if (ix.discriminator.slice(0, n).every((x, k) => x === tag[k]))
        reporter.error(ix.node.name ?? ix.node, `the discriminator of ${ix.name} collides with the emitCpi event instruction tag`);
    }
  }
  // The entrypoint tries discriminators in order: one that is a prefix of another would capture its calls.
  for (let i = 0; i < instructions.length; i++)
    for (let j = 0; j < instructions.length; j++) {
      const [a, b] = [instructions[i], instructions[j]];
      if (
        i !== j &&
        a.discriminator.length <= b.discriminator.length &&
        a.discriminator.every((x, k) => x === b.discriminator[k]) &&
        (a.discriminator.length < b.discriminator.length || i < j)
      )
        reporter.error(
          b.node.name ?? b.node,
          `the discriminator of ${b.name} ${a.discriminator.length < b.discriminator.length ? "starts with" : "equals"} the discriminator of ${a.name}`,
        );
    }
  if (instructions.length === 0 && reporter.diagnostics.length === 0)
    reporter.error(sourceFile, "a TypeSOL program needs at least one exported function (instruction) in its entry file");

  const name = path.basename(sourceFile.fileName).replace(/\.ts$/, "");
  const events = collectEvents([...functions, ...helperNodes], structs);
  // What instructions take or return (collectStructs walks a returned struct only when given it as a reference).
  const surface = new Set(argStructs);
  for (const ix of instructions) {
    if (ix.returns?.kind === "struct") collectStructs({ kind: "structRef", struct: ix.returns.name, writable: false }, structs, dataEnums, surface);
    // An Option<Struct> argument (`p: Pair | null`): its struct too.
    for (const a of ix.args)
      if (a.type.kind === "optionArg" && a.type.option.inner.kind === "struct")
        collectStructs({ kind: "structRef", struct: a.type.option.inner.name, writable: false }, structs, dataEnums, surface);
  }
  checkLocalStructs(structs, dataEnums, accountStructs, surface, events, reporter);
  return {
    model: {
      name: snakeCase(name).replace(/[^a-z0-9_]/g, "_"),
      structs,
      instructions,
      helpers,
      generics,
      helperDecls,
      closureDecls,
      factories,
      errors,
      errorEnums,
      enums,
      dataEnums,
      options,
      constants,
      events,
      accountStructs,
      foreignAccounts: new Set([...foreignStructs].filter((n) => !ownStructs.has(n))),
      argStructs,
      fstrings,
      fixedVecs,
      localVecs: new Map(),
      borshNative: new Set(),
      rbTrees: new Map(),
    },
    sourceFile,
    files: programFiles(program, entryPath).map((f) => f.fileName),
    texts: new Map(programFiles(program, entryPath).map((f) => [f.fileName, f.text])),
    imports: entryImports,
    reporter,
    checker,
    instantiate,
  };
}

/** Every struct an argument type contains (transitively), for IDL layout decisions. */
/** An integer expression a top-level constant may be: operators, parentheses, bigint literals and names. */
function isConstantExpression(e: ts.Expression): boolean {
  if (ts.isParenthesizedExpression(e)) return isConstantExpression(e.expression);
  if (ts.isBigIntLiteral(e) || ts.isIdentifier(e)) return true;
  if (ts.isPrefixUnaryExpression(e))
    return (e.operator === ts.SyntaxKind.MinusToken || e.operator === ts.SyntaxKind.TildeToken) && isConstantExpression(e.operand);
  return ts.isBinaryExpression(e) && CONST_OPS.has(e.operatorToken.kind) && isConstantExpression(e.left) && isConstantExpression(e.right);
}
const CONST_OPS = new Set([
  ts.SyntaxKind.PlusToken,
  ts.SyntaxKind.MinusToken,
  ts.SyntaxKind.AsteriskToken,
  ts.SyntaxKind.SlashToken,
  ts.SyntaxKind.PercentToken,
  ts.SyntaxKind.AsteriskAsteriskToken,
  ts.SyntaxKind.AmpersandToken,
  ts.SyntaxKind.BarToken,
  ts.SyntaxKind.CaretToken,
  ts.SyntaxKind.LessThanLessThanToken,
  ts.SyntaxKind.GreaterThanGreaterThanToken,
]);

/**
 * A top-level constant's integer expression, folded when the program is compiled: literals and integer constants
 * declared before it (in this file or an imported one). JS's bigint results (division truncates, `%` keeps the
 * dividend's sign, `>>` rounds down, as Rust's integers do). With `width` (a typed constant, `const X: u64 = …`), every
 * step must fit in that type, as Rust computes a typed const; without one the result is a literal, checked where it is
 * used. Division by zero, a typed constant's signed minimum divided by or reduced modulo -1, a negative exponent or
 * shift, and a value past 256 bits are compile errors.
 */
function foldConstant(e: ts.Expression, constants: Map<string, ConstDef>, reporter: Reporter, width?: IntName): bigint {
  const fit = (v: bigint, at: ts.Node): bigint => {
    if (width) {
      const info = INT_INFO[width];
      if (v < info.min || v > info.max) reporter.fail(at, `${at.getText()} is ${v}, which does not fit in ${width}: the constant is computed in its type`);
    } else if (v >= 1n << 256n || v < -(1n << 255n)) reporter.fail(at, `${at.getText()} does not fit in 256 bits`);
    return v;
  };
  const fold = (n: ts.Expression): bigint => {
    if (ts.isParenthesizedExpression(n)) return fold(n.expression);
    if (ts.isBigIntLiteral(n)) return fit(BigInt(n.text.slice(0, -1).replace(/_/g, "")), n);
    if (ts.isIdentifier(n)) {
      const c = constants.get(n.text);
      if (!c) reporter.fail(n, `${n.text} is not a top-level constant declared before this one: a constant is folded from literals and earlier constants`);
      if (typeof c.value !== "bigint") reporter.fail(n, `${n.text} is not an integer constant`);
      return fit(c.value, n);
    }
    // A negative literal is one value (i128's minimum is written -170141183460469231731687303715884105728n).
    if (ts.isPrefixUnaryExpression(n) && n.operator === ts.SyntaxKind.MinusToken && ts.isBigIntLiteral(n.operand))
      return fit(-BigInt(n.operand.text.slice(0, -1).replace(/_/g, "")), n);
    if (ts.isPrefixUnaryExpression(n)) {
      const v = fold(n.operand);
      if (n.operator === ts.SyntaxKind.MinusToken) return fit(-v, n);
      // `~x` within the type's width, as at run time; without a type, JS's -x - 1
      if (width && !INT_INFO[width].signed) return fit(INT_INFO[width].max ^ v, n);
      return fit(-v - 1n, n);
    }
    const b = n as ts.BinaryExpression;
    const l = fold(b.left);
    const r = fold(b.right);
    switch (b.operatorToken.kind) {
      case ts.SyntaxKind.PlusToken:
        return fit(l + r, b);
      case ts.SyntaxKind.MinusToken:
        return fit(l - r, b);
      case ts.SyntaxKind.AsteriskToken:
        return fit(l * r, b);
      case ts.SyntaxKind.SlashToken:
      case ts.SyntaxKind.PercentToken:
        if (r === 0n) reporter.fail(b, `${b.getText()} divides by zero`);
        // A signed type's minimum by -1: its quotient does not fit, and its remainder fails with it, as at run time
        // (5100) and in Rust (`i8::MIN % -1` overflows), though JS's bigint gives 0.
        if (width && INT_INFO[width].signed && l === INT_INFO[width].min && r === -1n)
          reporter.fail(b, `${b.getText()} overflows ${width}: ${width}'s minimum divided by -1 does not fit, and its remainder fails with it`);
        return fit(b.operatorToken.kind === ts.SyntaxKind.SlashToken ? l / r : l % r, b);
      case ts.SyntaxKind.AsteriskAsteriskToken:
        if (r < 0n) reporter.fail(b, `${b.getText()} has a negative exponent`);
        if (r > 256n && l !== 0n && l !== 1n && l !== -1n) reporter.fail(b, `${b.getText()} does not fit in 256 bits`);
        return fit(l ** r, b);
      case ts.SyntaxKind.AmpersandToken:
        return fit(l & r, b);
      case ts.SyntaxKind.BarToken:
        return fit(l | r, b);
      case ts.SyntaxKind.CaretToken:
        return fit(l ^ r, b);
      default: {
        // << and >>: an amount from 0 up to the width (256 without a type), and << may not lose bits (as at run time)
        const bits = width ? INT_INFO[width].bytes * 8 : 256;
        if (r < 0n || r >= BigInt(bits)) reporter.fail(b, `${b.getText()} shifts by ${r}: the amount is 0 to ${bits - 1}`);
        return fit(b.operatorToken.kind === ts.SyntaxKind.LessThanLessThanToken ? l << r : l >> r, b);
      }
    }
  };
  return fold(e);
}

/**
 * A struct that is not exported (`interface Pair { … }`) is its file's own: helpers, locals and other such structs use
 * it, and the IDL leaves it out. What the IDL describes cannot hold one: account data, instruction arguments and
 * results, events, an exported struct's fields, a data enum's variants. Each such use is one error naming the fix.
 */
function checkLocalStructs(
  structs: Map<string, StructDef>,
  dataEnums: Map<string, DataEnumDef>,
  accountStructs: Set<string>,
  argStructs: Set<string>,
  events: Set<string>,
  reporter: Reporter,
) {
  const local = (n: string) => structs.get(n)?.local === true;
  const fix = (n: string, what: string) =>
    `${n} is not exported, but ${what} uses it, which puts it in the IDL: export ${structs.get(n) && ts.isTypeAliasDeclaration(structs.get(n)!.node) ? "type" : "interface"} ${n}`;
  const named = (t: FieldType): string[] =>
    t.kind === "struct"
      ? [t.name]
      : t.kind === "array" || t.kind === "vec"
        ? named(t.elem)
        : t.kind === "option" && (t.inner.kind === "struct" || t.inner.kind === "array")
          ? named(t.inner as FieldType)
          : [];
  for (const s of structs.values()) {
    if (s.local) {
      if (accountStructs.has(s.name)) reporter.error(s.node.name, fix(s.name, "account data"));
      else if (argStructs.has(s.name)) reporter.error(s.node.name, fix(s.name, "an instruction's arguments or result"));
      else if (events.has(s.name)) reporter.error(s.node.name, fix(s.name, "an event"));
      continue;
    }
    for (const f of s.fields)
      for (const n of named(f.type)) if (local(n)) reporter.error(structs.get(n)!.node.name, fix(n, `the exported struct ${s.name} (field ${f.name})`));
  }
  for (const e of dataEnums.values())
    for (const v of e.variants)
      for (const f of v.fields)
        for (const n of named(f.type)) if (local(n)) reporter.error(structs.get(n)!.node.name, fix(n, `the data enum ${e.name} (${v.name}.${f.name})`));
}

function collectStructs(t: ValueType | FieldType, structs: Map<string, StructDef>, dataEnums: Map<string, DataEnumDef>, out: Set<string>) {
  const visitField = (f: FieldType): void => {
    if (f.kind === "struct") {
      if (out.has(f.name)) return;
      out.add(f.name);
      for (const x of structs.get(f.name)?.fields ?? []) visitField(x.type);
    } else if (f.kind === "array" || f.kind === "vec") visitField(f.elem);
    else if (f.kind === "option" && f.inner.kind === "struct") visitField(f.inner);
    else if (f.kind === "dataEnum") for (const v of dataEnums.get(f.name)?.variants ?? []) v.fields.forEach((x) => visitField(x.type));
  };
  if (t.kind === "structRef") visitField({ kind: "struct", name: t.struct });
  else if (t.kind === "arrayArg") visitField(t.array);
  else if (t.kind === "vecArg") visitField(t.elem);
}

/**
 * Instruction-argument types beyond scalars: a fixed-size struct (`p: Point`), `FixedArray<T, N>`, or
 * `Vec<Struct>`. They are Borsh-identical to TypeSOL's fixed layouts, so they are copied as is and validated.
 */
export function resolveArgAggregate(node: ts.TypeNode, scope: TypeScope, structs: Map<string, StructDef>): ValueType | undefined {
  const fixed = (t: ts.TypeNode): FieldType | undefined => {
    const scalar = resolveScalarType(t, scope);
    if (scalar) return scalar;
    if (ts.isTypeReferenceNode(t) && ts.isIdentifier(t.typeName) && !t.typeArguments?.length) {
      const s = structs.get(structNameOf(t, scope)!);
      if (s && s.size !== undefined && !s.vec) return { kind: "struct", name: s.name };
    }
    if (typesolName(t, scope.imports) === "FixedArray") {
      const [e, n] = (t as ts.TypeReferenceNode).typeArguments ?? [];
      const elem = e && fixed(e);
      const len = numericLiteralArg(n);
      if (elem && len !== undefined && Number.isInteger(len) && len >= 1 && len <= MAX_ARRAY_LEN) return { kind: "array", elem, len };
    }
    return undefined;
  };
  const top = fixed(node);
  if (top?.kind === "struct") return { kind: "structRef", struct: top.name, writable: false };
  // Option<S> / S | null of a fixed-size struct whose Borsh bytes are its layout (no Options or Vecs inside).
  {
    let inner: ts.TypeNode | undefined;
    if (typesolName(node, scope.imports) === "Option") inner = (node as ts.TypeReferenceNode).typeArguments?.[0];
    else if (ts.isUnionTypeNode(node) && node.types.length === 2) {
      const isNull = (t: ts.TypeNode) => ts.isLiteralTypeNode(t) && t.literal.kind === ts.SyntaxKind.NullKeyword;
      inner = isNull(node.types[1]) ? node.types[0] : isNull(node.types[0]) ? node.types[1] : undefined;
    }
    const s =
      inner && ts.isTypeReferenceNode(inner) && ts.isIdentifier(inner.typeName) && !inner.typeArguments?.length
        ? structs.get(structNameOf(inner, scope)!)
        : undefined;
    if (s && s.size !== undefined && !s.vec && s.layout !== "borsh" && s.wire !== "borsh")
      return { kind: "optionArg", option: { kind: "option", inner: { kind: "struct", name: s.name } } };
  }
  if (top?.kind === "array") return { kind: "arrayArg", array: top };
  const optionalList = optionalVecArg(node, scope, (n) => resolveArgAggregate(n, scope, structs));
  if (optionalList) return optionalList;
  const list = typesolName(node, scope.imports);
  if (list === "Vec" || list === "FixedVec") {
    const [e, n] = (node as ts.TypeReferenceNode).typeArguments ?? [];
    const elem = e && fixed(e);
    const cap = list === "FixedVec" ? numericLiteralArg(n) : undefined;
    if (list === "FixedVec" && !(cap !== undefined && Number.isInteger(cap) && cap >= 1)) return undefined;
    if (elem && (elem.kind === "struct" || elem.kind === "array")) return { kind: "vecArg", elem, ...(cap ? { cap } : {}) };
  }
  return undefined;
}

/** Resolve a type node that names a `typesol` export, returning the export name. */
export function typesolName(node: ts.TypeNode, imports: Map<string, string>): string | undefined {
  if (!ts.isTypeReferenceNode(node) || !ts.isIdentifier(node.typeName)) return undefined;
  const exported = imports.get(node.typeName.text);
  return exported && TYPE_EXPORTS.has(exported) ? exported : undefined;
}

export function resolveScalarType(node: ts.TypeNode, scope: TypeScope): ScalarType | undefined {
  if (node.kind === ts.SyntaxKind.BooleanKeyword) return { kind: "bool" };
  if (scope.typeArgs && ts.isTypeReferenceNode(node) && ts.isIdentifier(node.typeName) && !node.typeArguments) {
    const t = scope.typeArgs.get(node.typeName.text);
    if (t) return t;
  }
  const n = typesolName(node, scope.imports);
  if (n && (INT_NAMES as readonly string[]).includes(n)) return { kind: "int", name: n as IntName };
  if (n === "Pubkey") return { kind: "pubkey" };
  if (n === "Hash") return { kind: "pubkey", hash: true };
  // An f64 is held as its IEEE bits, a u64 (Borsh writes it as those 8 bytes); the IDL calls it f64.
  if (n === "f64") return { kind: "int", name: "u64", f64: true };
  if (ts.isTypeReferenceNode(node) && ts.isIdentifier(node.typeName) && scope.enums.has(node.typeName.text)) return { kind: "enum", name: node.typeName.text };
  return undefined;
}

/** `Option<T>` or `T | null` with a scalar T. Records the use so a C typedef / IDL type is emitted. */
/** The T of `Option<T>` or `T | null`. */
function optionInner(node: ts.TypeNode, scope: TypeScope): ts.TypeNode | undefined {
  if (typesolName(node, scope.imports) === "Option") return (node as ts.TypeReferenceNode).typeArguments?.[0];
  if (ts.isUnionTypeNode(node) && node.types.length === 2) {
    const isNull = (t: ts.TypeNode) => ts.isLiteralTypeNode(t) && t.literal.kind === ts.SyntaxKind.NullKeyword;
    if (isNull(node.types[1])) return node.types[0];
    if (isNull(node.types[0])) return node.types[1];
  }
  return undefined;
}

/**
 * `Option<Vec<T>>` (or `Vec<T> | null`, or a FixedVec) as an instruction argument: Anchor's `Option<Vec<u8>>`. A tag
 * byte, then the Borsh Vec when Some; a None reads as an empty list, and `x !== null` tells them apart.
 */
function optionalVecArg(node: ts.TypeNode, scope: TypeScope, inner: (n: ts.TypeNode) => ValueType | undefined): ValueType | undefined {
  const n = optionInner(node, scope);
  const list = n && typesolName(n, scope.imports);
  if (!n || (list !== "Vec" && list !== "FixedVec")) return undefined;
  const v = inner(n);
  return v?.kind === "vecArg" && v.elem.kind !== "string" ? { ...v, optional: true } : undefined;
}

export function resolveOptionType(node: ts.TypeNode, scope: TypeScope): (ValueType & { kind: "option" }) | undefined {
  const innerNode = optionInner(node, scope);
  if (!innerNode) return undefined;
  const inner = resolveScalarType(innerNode, scope);
  if (!inner) return undefined;
  scope.options.set(scalarKey(inner), inner);
  return { kind: "option", inner };
}

/** Values a local, argument or helper parameter can hold. */
export function resolveValueType(node: ts.TypeNode, scope: TypeScope, allowVec = false): ValueType | undefined {
  if (node.kind === ts.SyntaxKind.StringKeyword) return { kind: "string" };
  const opt = resolveOptionType(node, scope);
  if (opt) return opt;
  if (allowVec) {
    const v = optionalVecArg(node, scope, (n) => resolveValueType(n, scope, true));
    if (v) return v;
  }
  if (ts.isTypeReferenceNode(node) && ts.isIdentifier(node.typeName) && scope.dataEnums?.has(node.typeName.text))
    return { kind: "dataEnumArg", name: node.typeName.text };
  if (allowVec && typesolName(node, scope.imports) === "Vec") {
    const elemNode = (node as ts.TypeReferenceNode).typeArguments?.[0];
    // Vec<string>: Borsh Vec<String>, read as views of the instruction data.
    if (elemNode?.kind === ts.SyntaxKind.StringKeyword) return { kind: "vecArg", elem: { kind: "string" } };
    const elem = elemNode && resolveScalarType(elemNode, scope);
    if (elem) return { kind: "vecArg", elem };
  }
  // FixedVec<T, N> as an argument: a Borsh Vec of at most N elements (more fail to deserialize), read like a Vec argument.
  if (allowVec && typesolName(node, scope.imports) === "FixedVec") {
    const [elemNode, n] = (node as ts.TypeReferenceNode).typeArguments ?? [];
    const elem = elemNode && resolveScalarType(elemNode, scope);
    const cap = numericLiteralArg(n);
    if (elem && cap !== undefined && Number.isInteger(cap) && cap >= 1) return { kind: "vecArg", elem, cap };
  }
  return resolveScalarType(node, scope);
}

function numericLiteralArg(node: ts.TypeNode | undefined): number | undefined {
  if (!node || !ts.isLiteralTypeNode(node) || !ts.isNumericLiteral(node.literal)) return undefined;
  return Number(node.literal.text);
}

/** `kind: "Name"`: the member naming a data enum's variant. */
function isKindTag(m: ts.PropertySignature): boolean {
  return ts.isIdentifier(m.name) && m.name.text === "kind" && !!m.type && ts.isLiteralTypeNode(m.type) && ts.isStringLiteral(m.type.literal);
}

/**
 * What a `type X = …` declares: a data enum (object types, `{ kind: "A"; … } | { kind: "B" }`), an alias of one type
 * (`u64`, `Point`, `FixedVec<u8, 32>`, `Point | null`), or a union mixing named types, which is neither.
 */
function aliasShape(t: ts.TypeNode): "dataEnum" | "struct" | "alias" | "mixed" | "literals" | "intersection" {
  while (ts.isParenthesizedTypeNode(t)) t = t.type;
  // One object type is a data enum of one variant when it names it (`kind: "Pause"`), a struct otherwise.
  if (ts.isTypeLiteralNode(t)) return t.members.some((m) => ts.isPropertySignature(m) && isKindTag(m)) ? "dataEnum" : "struct";
  if (ts.isIntersectionTypeNode(t)) return "intersection";
  if (ts.isUnionTypeNode(t) && t.types.every((m) => ts.isLiteralTypeNode(m) && m.literal.kind !== ts.SyntaxKind.NullKeyword)) return "literals";
  if (!ts.isUnionTypeNode(t)) return "alias";
  const members = t.types.filter((m) => !(ts.isLiteralTypeNode(m) && m.literal.kind === ts.SyntaxKind.NullKeyword));
  if (members.every((m) => ts.isTypeLiteralNode(m))) return "dataEnum";
  // `Point | null` (an Option) is one type; two named types are not.
  return members.length === 1 && !members.some((m) => ts.isTypeLiteralNode(m)) ? "alias" : "mixed";
}

/**
 * Replace every use of a plain alias (`type Price = u64`) in the program's files by the type it names, so everything
 * after sees the type itself. The checker says which declaration a name refers to (a type parameter or a local name
 * may hide an alias). The aliased type keeps its own file's names: the TypeSOL imports it needs are added to the using
 * file's (the same name meaning two things there is an error).
 */
function substituteAliases(
  program: ts.Program,
  entry: string,
  simple: Map<ts.TypeAliasDeclaration, Map<string, string>>,
  fileImports: Map<ts.SourceFile, Map<string, string>>,
  reporter: Reporter,
): void {
  const checker = program.getTypeChecker();
  const aliasOf = (ref: ts.TypeReferenceNode): ts.TypeAliasDeclaration | undefined => {
    if (!ts.isIdentifier(ref.typeName) || ref.typeArguments?.length) return undefined;
    let sym = checker.getSymbolAtLocation(ref.typeName);
    if (sym && sym.flags & ts.SymbolFlags.Alias) sym = checker.getAliasedSymbol(sym);
    const decl = sym?.declarations?.find((x): x is ts.TypeAliasDeclaration => ts.isTypeAliasDeclaration(x) && simple.has(x));
    return decl;
  };
  // The type an alias stands for, itself without aliases (`type A = B; type B = u64`).
  const resolved = new Map<ts.TypeAliasDeclaration, ts.TypeNode>();
  const resolving = new Set<ts.TypeAliasDeclaration>();
  const target = (decl: ts.TypeAliasDeclaration): ts.TypeNode => {
    const done = resolved.get(decl);
    if (done) return done;
    if (resolving.has(decl)) reporter.fail(decl.name, `type ${decl.name.text} refers to itself`);
    resolving.add(decl);
    let t = decl.type;
    while (ts.isParenthesizedTypeNode(t)) t = t.type;
    if (ts.isTypeReferenceNode(t) && aliasOf(t)) t = target(aliasOf(t)!);
    else replaceAliases(t);
    resolving.delete(decl);
    resolved.set(decl, t);
    return t;
  };
  const replaceAliases = (root: ts.Node): void => {
    const found: { ref: ts.TypeReferenceNode; decl: ts.TypeAliasDeclaration }[] = [];
    const visit = (n: ts.Node): void => {
      if (ts.isTypeAliasDeclaration(n) && simple.has(n)) return; // resolved on its own
      if (ts.isTypeReferenceNode(n)) {
        const decl = aliasOf(n);
        if (decl) {
          found.push({ ref: n, decl });
          return;
        }
      }
      ts.forEachChild(n, visit);
    };
    visit(root);
    for (const { ref, decl } of found)
      reporter.guard(() => {
        const to = target(decl);
        if (!replaceChild(ref.parent, ref, copyForUse(to, ref))) reporter.fail(ref, `type ${decl.name.text} cannot be used here; write the type it names`);
        // The names the aliased type uses, from its own file's imports, become the using file's too.
        const from = simple.get(decl)!;
        const into = fileImports.get(ref.getSourceFile());
        if (!into || into === from) return;
        const names = new Set<string>();
        const collect = (n: ts.Node): void => {
          if (ts.isIdentifier(n)) names.add(n.text);
          ts.forEachChild(n, collect);
        };
        collect(to);
        for (const name of names) {
          const meant = from.get(name);
          if (meant === undefined) continue;
          const here = into.get(name);
          if (here !== undefined && here !== meant)
            reporter.fail(ref, `type ${decl.name.text} uses ${name} (${meant} from "typesol"), which names ${here} in this file; rename one import`);
          into.set(name, meant);
        }
      });
  };
  for (const file of programFiles(program, entry)) replaceAliases(file);
}

/**
 * A copy of an alias's type for one use of it: the same nodes field by field (positions, text and parents still in the
 * alias's file, so names and source text read as before), but objects of their own, recorded as standing for `use`, so
 * a diagnostic about the type is reported where the alias is used rather than at its declaration.
 */
function copyForUse(node: ts.Node, use: ts.Node, parent: ts.Node = node.parent): ts.Node {
  const copy = Object.assign(Object.create(Object.getPrototypeOf(node) as object) as ts.Node, node);
  (copy as { parent: ts.Node }).parent = parent;
  markAliasUse(copy, use);
  const nodes = new Set<ts.Node>();
  const lists = new Set<ts.NodeArray<ts.Node>>();
  ts.forEachChild(
    node,
    (n) => void nodes.add(n),
    (l) => void lists.add(l),
  );
  const fields = copy as unknown as Record<string, unknown>;
  for (const key of Object.keys(fields)) {
    if (key === "parent") continue;
    const v = fields[key];
    if (nodes.has(v as ts.Node)) fields[key] = copyForUse(v as ts.Node, use, copy);
    else if (lists.has(v as ts.NodeArray<ts.Node>)) {
      const l = v as ts.NodeArray<ts.Node>;
      fields[key] = Object.assign(
        l.map((n) => copyForUse(n, use, copy)),
        { pos: l.pos, end: l.end, hasTrailingComma: l.hasTrailingComma },
      );
    }
  }
  return copy;
}

/** Put `to` where `from` is among `parent`'s children (a property or an element of a node list). */
function replaceChild(parent: ts.Node, from: ts.Node, to: ts.Node): boolean {
  const p = parent as unknown as Record<string, unknown>;
  for (const key of Object.keys(p)) {
    if (key === "parent") continue;
    const v = p[key];
    if (v === from) {
      p[key] = to;
      return true;
    }
    if (Array.isArray(v)) {
      const i = v.indexOf(from);
      if (i >= 0) {
        (v as unknown[])[i] = to;
        return true;
      }
    }
  }
  return false;
}

/**
 * Resolve every exported interface. Field types may name other interfaces, so names are
 * collected first; sizes are computed after, rejecting cycles.
 */
function analyzeStructs(
  items: { decl: StructDecl; imports: Map<string, string> }[],
  aliases: { decl: ts.TypeAliasDeclaration; imports: Map<string, string> }[],
  dataEnums: Map<string, DataEnumDef>,
  reporter: Reporter,
  scopeFor: (imports: Map<string, string>) => TypeScope,
  fstrings: Set<number>,
  fixedVecs: Map<string, FieldType & { kind: "vec" }>,
  groupNames: Set<string>,
): Map<string, StructDef> {
  const names = new Set(items.map((d) => d.decl.name.text));
  const enumNames = new Set(aliases.map((a) => a.decl.name.text));
  const structs = new Map<string, StructDef>();
  let scope: TypeScope = scopeFor(new Map());
  let imports = scope.imports;

  const isScalarField = (t: FieldType) => t.kind === "int" || t.kind === "bool" || t.kind === "pubkey" || t.kind === "enum";
  const fieldType = (node: ts.TypeNode): FieldType => {
    if (node.kind === ts.SyntaxKind.StringKeyword) return { kind: "string" };
    const scalar = resolveScalarType(node, scope);
    if (scalar) return scalar;
    const opt = resolveOptionType(node, scope);
    if (opt) return opt;
    // Option<Vec<T>> (events only: Anchor's Option<Vec<Pubkey>>): a tag byte, then the Vec when Some.
    {
      const inner = optionInner(node, scope);
      if (inner && typesolName(inner, imports) === "Vec") {
        const v = fieldType(inner);
        if (v.kind === "vec") return { ...v, optional: true };
      }
    }
    // Option of a struct (account data only): Option<Point> or Point | null
    {
      let inner: ts.TypeNode | undefined;
      if (typesolName(node, imports) === "Option") inner = (node as ts.TypeReferenceNode).typeArguments?.[0];
      else if (ts.isUnionTypeNode(node) && node.types.length === 2) {
        const isNull = (t: ts.TypeNode) => ts.isLiteralTypeNode(t) && t.literal.kind === ts.SyntaxKind.NullKeyword;
        inner = isNull(node.types[1]) ? node.types[0] : isNull(node.types[0]) ? node.types[1] : undefined;
      }
      if (inner && ts.isTypeReferenceNode(inner) && ts.isIdentifier(inner.typeName) && names.has(inner.typeName.text)) {
        const t = { kind: "struct" as const, name: inner.typeName.text };
        scope.options.set(optionKey(t), t);
        return { kind: "option", inner: t };
      }
      // Option<FixedArray<T, N>> of fixed-size elements (Anchor's Option<[u16; 3]>).
      if (inner && typesolName(inner, imports) === "FixedArray") {
        const arr = fieldType(inner);
        if (arr.kind === "array" && (isScalarField(arr.elem) || arr.elem.kind === "struct")) {
          const t = { kind: "array" as const, elem: arr.elem, len: arr.len };
          scope.options.set(optionKey(t), t);
          return { kind: "option", inner: t };
        }
      }
    }
    if (ts.isTypeReferenceNode(node) && ts.isIdentifier(node.typeName) && enumNames.has(node.typeName.text))
      return { kind: "dataEnum", name: node.typeName.text };
    if (typesolName(node, imports) === "Vec") {
      const elemNode = (node as ts.TypeReferenceNode).typeArguments?.[0];
      if (!elemNode) reporter.fail(node, "Vec<T> needs an element type");
      const elem = fieldType(elemNode);
      if (elem.kind === "string" || elem.kind === "vec") reporter.fail(elemNode, "Vec elements must have a fixed size (use FixedString<N>)");
      return { kind: "vec", elem };
    }
    const ext = typesolName(node, imports);
    const targs = (node as ts.TypeReferenceNode).typeArguments ?? [];
    if (ext === "BigVec")
      reporter.fail(node, "BigVec<T> is only the last field of a struct (its elements run to the end of the account), not inside another type");
    if (ext === "FixedArray") {
      if (!targs[0]) reporter.fail(node, "FixedArray<T, N> needs an element type");
      const elem = fieldType(targs[0]);
      if (elem.kind === "string") reporter.fail(targs[0], "arrays of variable strings are not supported; use FixedString<N>");
      const len = numericLiteralArg(targs[1]);
      if (len === undefined) reporter.fail(node, "FixedArray<T, N> needs a numeric literal length, e.g. FixedArray<u64, 8>");
      if (!Number.isInteger(len) || len < 1 || len > MAX_ARRAY_LEN) reporter.fail(targs[1], `array length must be 1..${MAX_ARRAY_LEN}`);
      return { kind: "array", elem, len };
    }
    if (ext === "FixedVec") {
      if (!targs[0]) reporter.fail(node, "FixedVec<T, N> needs an element type");
      const elem = fieldType(targs[0]);
      if (elem.kind === "string" || elem.kind === "vec") reporter.fail(targs[0], "FixedVec elements must have a fixed size (use FixedString<N>)");
      const cap = numericLiteralArg(targs[1]);
      if (cap === undefined || !Number.isInteger(cap) || cap < 1 || cap > MAX_ARRAY_LEN)
        reporter.fail(node, `FixedVec<T, N> needs a literal capacity 1..${MAX_ARRAY_LEN}, e.g. FixedVec<u64, 16>`);
      const t = { kind: "vec" as const, elem, cap };
      fixedVecs.set(fixedVecName(t), t);
      return t;
    }
    if (ext === "FixedString") {
      const cap = numericLiteralArg(targs[0]);
      if (cap === undefined || !Number.isInteger(cap) || cap < 1 || cap > MAX_STRING_CAP)
        reporter.fail(node, `FixedString<N> needs a literal capacity 1..${MAX_STRING_CAP}`);
      fstrings.add(cap);
      return { kind: "fstring", cap };
    }
    if (ts.isTypeReferenceNode(node) && ts.isIdentifier(node.typeName) && names.has(node.typeName.text) && !targs.length)
      return { kind: "struct", name: node.typeName.text };
    if (mentionsBroken(node)) reporter.bail();
    const form = unsupportedTypeForm(node, imports);
    if (form) reporter.fail(node, form);
    reporter.fail(
      node,
      "field type must be an integer, boolean, Pubkey, FixedArray<T, N>, FixedString<N>, FixedVec<T, N>, Vec<T>, string (events only) or another struct",
      fieldTypeHint(node),
    );
  };

  // `BigVec<T>`: a u32 length, then elements to the end of the account (SPL's big_vec). Only the last field, so its
  // elements are the account's remaining bytes; T is a scalar or a fixed-size struct.
  const bigVecField = (m: ts.PropertySignature, decl: StructDecl): FieldType => {
    const node = m.type as ts.TypeReferenceNode;
    const elemNode = node.typeArguments?.[0];
    if (!elemNode || node.typeArguments!.length !== 1) reporter.fail(node, "BigVec<T> takes one element type: BigVec<ValidatorStakeInfo>");
    if (structMembers(decl).at(-1) !== m)
      reporter.fail(m, `BigVec<T> must be the last field of ${decl.name.text}: its elements run to the end of the account (move it after the others)`);
    const elem = fieldType(elemNode);
    if (!isScalarField(elem) && elem.kind !== "struct")
      reporter.fail(elemNode, "BigVec elements are integers, booleans, Pubkeys, unit enums or fixed-size structs");
    return { kind: "vec", elem, big: true };
  };

  // `interface B extends A, C`: B's fields are A's, then C's, then its own, so a parent is defined before its children.
  const byName = new Map(items.map((it) => [it.decl.name.text, it]));
  const defining = new Set<string>();
  const failed = new Set<string>();
  const define = (item: { decl: StructDecl; imports: Map<string, string> }): void => {
    const { decl, imports: fileImports } = item;
    if (structs.has(decl.name.text) || failed.has(decl.name.text)) return;
    if (defining.has(decl.name.text)) reporter.fail(decl.name, `struct ${decl.name.text} extends itself`);
    defining.add(decl.name.text);
    const saved = { scope, imports };
    scope = scopeFor(fileImports);
    imports = fileImports;
    reporter.guard(() => {
      if (decl.typeParameters?.length) reporter.fail(decl, "structs cannot be generic: declare one struct per field type");
      // The parents' fields, in the order the extends clause names them; each parent once.
      const fields: StructField[] = [];
      const members = new Map<string, ts.TypeElement>();
      const ancestors: string[] = [];
      const inherited = new Map<string, string>();
      for (const clause of (ts.isInterfaceDeclaration(decl) ? decl.heritageClauses : undefined) ?? []) {
        for (const h of clause.types) {
          if (!ts.isIdentifier(h.expression)) reporter.fail(h, "a struct extends structs of this program by name: interface B extends A { … }");
          const pname = h.expression.text;
          if (h.typeArguments?.length) reporter.fail(h, `a struct cannot extend a generic type (${h.getText()}): extend structs of this program`);
          const parent = byName.get(pname);
          if (!parent)
            reporter.fail(
              h,
              enumNames.has(pname)
                ? `${decl.name.text} cannot extend the data enum ${pname}: a struct extends structs`
                : groupNames.has(pname)
                  ? `${decl.name.text} cannot extend ${pname}, an account group: a struct extends structs; hold the group as a field of an account group instead`
                  : `${decl.name.text} extends ${pname}, which is not a struct of this program: a struct extends interfaces or object types (type ${pname} = { … }) declared in it`,
            );
          define(parent);
          const p = structs.get(pname);
          if (!p) reporter.bail(); // its own error says why
          if (ancestors.includes(pname)) reporter.fail(h, `${decl.name.text} extends ${pname} twice`);
          ancestors.push(pname, ...(p.ancestors ?? []).filter((a) => !ancestors.includes(a)));
          for (const f of p.declared ? p.declared.map((n) => p.fields.find((x) => x.name === n)!) : p.fields) {
            const prev = fields.find((x) => x.name === f.name);
            if (prev) {
              // `interface C extends A, B` with the same field in both: one field, if it has one type.
              if (JSON.stringify(prev.type) !== JSON.stringify(f.type) || prev.idlBytes !== f.idlBytes || prev.idlName !== f.idlName)
                reporter.fail(h, `${pname}.${f.name} and ${inherited.get(f.name)}.${f.name} have different types; ${decl.name.text} cannot extend both`);
              continue;
            }
            // A Vec is held on the heap by a @layout borsh struct only: the child's own layout decides (below).
            const type = f.type.kind === "vec" && f.type.heap ? (({ heap: _, ...rest }) => rest)(f.type) : f.type;
            fields.push({ ...f, type, node: h });
            inherited.set(f.name, pname);
            const m = p.members.get(f.name);
            if (m) members.set(f.name, m);
          }
        }
      }
      for (const m of structMembers(decl)) {
        if (!ts.isPropertySignature(m) || !m.type || !ts.isIdentifier(m.name)) reporter.fail(m, "structs may only contain plain fields");
        if (m.questionToken) reporter.fail(m, `optional fields are not supported; use ${m.name.getText()}: Option<T> (null for none)`);
        const name = m.name.text;
        if (RESERVED_FIELDS.has(name)) reporter.fail(m.name, `"${name}" is reserved; pick another field name`);
        if (inherited.has(name))
          reporter.fail(
            m.name,
            `${decl.name.text} inherits "${name}" from ${inherited.get(name)}: a struct cannot declare an inherited field again; leave it out`,
          );
        const problem = cNameProblem(name);
        if (problem) reporter.fail(m.name, problem);
        const type = typesolName(m.type, imports) === "BigVec" ? bigVecField(m, decl) : fieldType(m.type);
        // `/** @bytes */`: an integer the IDL describes as its bytes (Marginfi's WrappedI80F48 { value: [u8; 16] }), or a
        // FixedArray of them, each its bytes (Marginfi's HealthCache.prices: [[u8; 8]; 16], f64 bits).
        const bytesTag = ts.getJSDocTags(m).find((t) => t.tagName.text === "bytes");
        const bytesOf = type.kind === "int" ? type : type.kind === "array" && type.elem.kind === "int" ? type.elem : undefined;
        if (bytesTag && !bytesOf) reporter.fail(bytesTag, "@bytes is for integer fields (or FixedArrays of integers): the IDL then shows the bytes, [u8; N]");
        const idlBytes = bytesTag && bytesOf ? Number(/\d+/.exec(bytesOf.name)![0]) / 8 : undefined;
        const nameTag = ts.getJSDocTags(m).find((t) => t.tagName.text === "idlName");
        const idlName = typeof nameTag?.comment === "string" ? nameTag.comment.trim() : undefined;
        if (nameTag && !/^[A-Za-z_][A-Za-z0-9_]*$/.test(idlName ?? "")) reporter.fail(nameTag, "@idlName takes the field's name in the IDL: @idlName _pad0");
        fields.push({ name, type, node: m, ...(idlBytes ? { idlBytes } : {}), ...(idlName ? { idlName } : {}) });
      }
      checkSnakeDuplicates(
        fields.map((f) => ({ name: f.name, node: f.node ?? decl })),
        "fields",
        reporter,
      );
      for (const f of fields) if (f.node && ts.isTypeElement(f.node)) members.set(f.name, f.node);
      const name = decl.name.text;
      // `/** @layout borsh */`: stored as Anchor stores it.
      const layoutTag = ts.getJSDocTags(decl).find((t) => t.tagName.text === "layout");
      const layoutText = typeof layoutTag?.comment === "string" ? layoutTag.comment.trim() : undefined;
      if (layoutTag && layoutText !== "borsh" && layoutText !== "fixed")
        reporter.fail(layoutTag, "@layout is borsh (Anchor's account bytes) or fixed (the default)");
      const growable = (f: StructField) => f.type.kind === "vec" && f.type.cap === undefined;
      const big = fields.find((f) => f.type.kind === "vec" && f.type.big);
      if (big && layoutText === "borsh")
        reporter.fail(big.node!, "a @layout borsh struct cannot hold a BigVec: BigVec is read in place (loadRaw / loadRawMut) from a fixed layout");
      if (big && fields.some((f) => f !== big && growable(f)))
        reporter.fail(big.node!, `${decl.name.text} has a Vec and a BigVec: only one list may run to the end of the account`);
      if (big && fields.at(-1) !== big)
        reporter.fail(
          decl.name,
          `${decl.name.text} adds fields after the BigVec it inherits; a BigVec is the last field (its elements run to the end of the account)`,
        );
      // In a @layout borsh struct a Vec<T> is Anchor's: held on the heap while an instruction runs, any field, bounded
      // only by the account when it is written back.
      if (layoutText === "borsh") for (const f of fields) if (growable(f)) f.type = { ...(f.type as FieldType & { kind: "vec" }), heap: true };
      // The fixed layout stores the growable Vecs after the fixed-size fields, in the order declared, so every other
      // field keeps a fixed offset; the IDL lists the fields in this stored order.
      const stored = layoutText === "borsh" ? fields : [...fields.filter((f) => !growable(f)), ...fields.filter(growable)];
      for (const f of stored) delete f.node;
      const idlMeta = idlMetaOf(decl, reporter);
      if (idlMeta?.repr && layoutText === "borsh") reporter.fail(decl.name, "@repr describes a zero-copy (fixed layout) struct, not a @layout borsh one");
      const declared = fields.map((f) => f.name);
      structs.set(name, {
        ...(idlMeta ? { idlMeta } : {}),
        ...((ts.getModifiers(decl) ?? []).some((m) => m.kind === ts.SyntaxKind.ExportKeyword) ? {} : { local: true }),
        ...(stored.some((f, i) => f.name !== declared[i]) ? { declared } : {}),
        name,
        fields: stored,
        size: undefined,
        accountDiscriminator: accountDiscriminator(decl, name, reporter),
        eventDiscriminator: discriminator(`event:${name}`),
        node: decl,
        members,
        ...(ancestors.length ? { ancestors } : {}),
        layout: layoutText === "borsh" ? "borsh" : "fixed",
      });
    });
    if (!structs.has(decl.name.text)) failed.add(decl.name.text);
    defining.delete(decl.name.text);
    ({ scope, imports } = saved);
  };
  for (const item of items) define(item);

  // Data enums: a union of object types, each with a string-literal `kind` naming the variant.
  for (const { decl, imports: fileImports } of aliases) {
    scope = scopeFor(fileImports);
    imports = fileImports;
    reporter.guard(() => {
      if (decl.typeParameters?.length) reporter.fail(decl, "data enums cannot be generic");
      const members = ts.isUnionTypeNode(decl.type) ? decl.type.types : [decl.type];
      const variants: DataEnumDef["variants"] = [];
      for (const m of members) {
        if (!ts.isTypeLiteralNode(m))
          reporter.fail(m, 'each variant of a data enum is an object type, { kind: "Name"; field: Type } (null is not a variant: use Option<Enum>)');
        let vname: string | undefined;
        const fields: StructField[] = [];
        for (const p of m.members) {
          if (!ts.isPropertySignature(p) || !p.type || !ts.isIdentifier(p.name) || p.questionToken) reporter.fail(p, "variants contain plain fields");
          if (p.name.text === "kind") {
            if (!ts.isLiteralTypeNode(p.type) || !ts.isStringLiteral(p.type.literal)) reporter.fail(p.type, 'kind must be a string literal: kind: "Deposit"');
            vname = p.type.literal.text;
            continue;
          }
          const problem = cNameProblem(p.name.text);
          if (problem) reporter.fail(p.name, problem);
          const t = fieldType(p.type);
          if (t.kind === "vec") reporter.fail(p.type, "variant fields must have a fixed size (a Vec cannot be one; use FixedArray<T, N>)");
          fields.push({ name: p.name.text, type: t });
        }
        if (!vname || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(vname)) reporter.fail(m, 'each variant needs kind: "Name" (an identifier)');
        const vproblem = cNameProblem(vname);
        if (vproblem) reporter.fail(m, vproblem);
        checkSnakeDuplicates(
          fields.map((f) => ({ name: f.name, node: m })),
          "fields",
          reporter,
        );
        if (variants.some((v) => v.name === vname)) reporter.fail(m, `duplicate variant "${vname}"`);
        variants.push({ name: vname, fields, size: 0 });
      }
      if (variants.length < 1 || variants.length > 256) reporter.fail(decl, "data enums need 1..256 variants");
      const idlMeta = idlMetaOf(decl, reporter);
      dataEnums.set(decl.name.text, { name: decl.name.text, variants, payload: 0, node: decl, ...(idlMeta ? { idlMeta } : {}) });
    });
  }

  // Sizes, with cycle detection. `string` fields leave the size undefined (event-only struct).
  const state = new Map<string, "visiting" | "done">();
  const sizeOf = (t: FieldType, at: ts.Node): number | undefined => {
    switch (t.kind) {
      case "int":
      case "bool":
      case "pubkey":
      case "enum":
        return scalarSize(t);
      case "option":
        return 1 + (t.inner.kind === "struct" || t.inner.kind === "array" ? sizeOf(t.inner as FieldType, at)! : scalarSize(t.inner));
      case "dataEnum": {
        const e = dataEnums.get(t.name);
        if (!e) return 0; // its declaration failed and was reported

        if (state.get(`enum:${e.name}`) === "visiting") reporter.fail(at, `data enum ${e.name} contains itself`);
        if (state.get(`enum:${e.name}`) !== "done") {
          state.set(`enum:${e.name}`, "visiting");
          // A string field is a TS_Str view (16 bytes) in the C payload and makes the enum variable-size.
          const fieldSize = (f: FieldType): number => {
            if (f.kind === "string") {
              e.variable = true;
              return 16;
            }
            if (f.kind === "dataEnum") {
              const inner = dataEnums.get(f.name);
              const size = sizeOf(f, e.node);
              if (inner?.variable) {
                e.variable = true;
                return 1 + inner.payload;
              }
              return size!;
            }
            return sizeOf(f, e.node)!;
          };
          for (const v of e.variants) v.size = v.fields.reduce((sum, f) => sum + fieldSize(f.type), 0);
          e.payload = Math.max(0, ...e.variants.map((v) => v.size));
          state.set(`enum:${e.name}`, "done");
        }
        // Variable enums have no fixed layout: a struct holding one is event-only, like one holding a string.
        if (e.variable) return undefined;
        return 1 + e.payload;
      }
      case "vec": {
        if (t.heap) return 16; // TSH_*: u32 length, u32 capacity, a pointer to the elements on the heap
        if (t.cap === undefined) return 4; // the u32 length; elements live past the fixed part
        const e = sizeOf(t.elem, at);
        if (e === undefined) reporter.fail(at, "FixedVec elements must have a fixed size");
        return 4 + e * t.cap;
      }
      case "string":
        return undefined;
      case "fstring":
        return 4 + t.cap;
      case "array": {
        const e = sizeOf(t.elem, at);
        if (e === undefined) reporter.fail(at, "arrays of variable-size structs are not supported");
        return e * t.len;
      }
      case "struct": {
        const s = structs.get(t.name);
        if (!s) return 0;
        visit(s);
        if (s.size === undefined) reporter.fail(at, `${t.name} has a string field and cannot be nested; use FixedString<N>`);
        if (s.bigVec) reporter.fail(at, `${t.name} ends in a BigVec and cannot be nested: read it with loadRaw / loadRawMut`);
        if (s.vec) reporter.fail(at, `${t.name} has a growable Vec and can only be account data, not nested`);
        return s.size;
      }
    }
  };
  // A `@repr c` struct that is not packed is Rust's repr(C): each field at a multiple of its alignment and the size a
  // multiple of the struct's. TypeSOL stores fields back to back, so that holds only when C would add no padding.
  const alignOf = (t: FieldType, at: ts.Node): number => {
    switch (t.kind) {
      case "int": {
        const bytes = Number(/\d+/.exec(t.name)![0]) / 8;
        if (bytes > 8)
          reporter.fail(
            at,
            `a ${t.name} field in a repr(C) zero-copy struct: its alignment differs between targets; hold it as /** @bytes */ in a struct of its own (Marginfi's WrappedI80F48) or mark the struct packed`,
          );
        return bytes;
      }
      case "array":
        return alignOf(t.elem, at);
      case "struct": {
        const inner = structs.get(t.name);
        return inner ? Math.max(inner.idlMeta?.repr?.align ?? 1, ...inner.fields.map((f) => (f.idlBytes ? 1 : alignOf(f.type, at)))) : 1;
      }
      case "bool":
      case "pubkey":
      case "enum":
        return 1;
      default:
        return reporter.fail(at, "a zero-copy struct holds integers, booleans, Pubkeys, unit enums, fixed arrays and other such structs");
    }
  };
  const zeroCopyOffsets = (s: StructDef, align?: number) => {
    let offset = 0;
    let max = align ?? 1;
    for (const f of s.fields) {
      const align = f.idlBytes ? 1 : alignOf(f.type, s.node);
      max = Math.max(max, align);
      if (offset % align !== 0)
        reporter.fail(
          s.node.name,
          `${s.name}.${f.name} is at byte ${offset}, which C would pad to a multiple of ${align}: add the padding field repr(C) has there, or mark it packed`,
        );
      offset += sizeOf(f.type, s.node)!;
    }
    if (offset % max !== 0)
      reporter.fail(s.node.name, `${s.name} is ${offset} bytes, which C would pad to a multiple of ${max}: add the trailing padding field repr(C) has`);
  };
  const visit = (s: StructDef) => {
    if (state.get(s.name) === "done") return;
    if (state.get(s.name) === "visiting") reporter.fail(s.node.name, `struct ${s.name} contains itself`);
    state.set(s.name, "visiting");
    let total: number | undefined = 0;
    for (const f of s.fields) {
      // In a @layout borsh struct a string (or a data enum carrying one) is held as a TS_Str view: a C size, no layout.
      const view = s.layout === "borsh" && (f.type.kind === "string" || (f.type.kind === "dataEnum" && sizeOf(f.type, s.node) === undefined));
      if (view) s.viewsOnly = true;
      const fsz = view ? (f.type.kind === "string" ? 16 : 1 + dataEnums.get((f.type as { name: string }).name)!.payload) : sizeOf(f.type, s.node);
      total = total === undefined || fsz === undefined ? undefined : total + fsz;
    }
    s.size = total;
    if (total !== undefined && total + 8 > MAX_ACCOUNT_SIZE)
      reporter.fail(s.node.name, `${s.name} is ${total + 8} bytes with its discriminator; Solana accounts are at most ${MAX_ACCOUNT_SIZE} bytes`);
    // Growable Vecs (stored last, see above): the first one's length and elements end the C struct; the others follow
    // it in the account, each a u32 length and its elements.
    for (const f of s.fields)
      if (f.type.kind === "vec" && f.type.cap === undefined && !f.type.heap) {
        const elemSize = sizeOf(f.type.elem, s.node);
        if (elemSize === undefined) reporter.fail(s.node, "Vec elements must have a fixed size");
        (s.vecs ??= []).push({ name: f.name, elem: f.type.elem, elemSize });
      }
    s.vec = s.vecs?.[0];
    if (s.vec && s.fields.some((f) => f.name === s.vec!.name && f.type.kind === "vec" && f.type.big)) s.bigVec = s.vec;
    // The C struct holds the first Vec's length; each further one adds its own when the account is created.
    if (s.vecs && s.size !== undefined) s.size -= 4 * (s.vecs.length - 1);
    state.set(s.name, "done");
  };
  for (const s of structs.values()) reporter.guard(() => visit(s));
  // The repr(C) offsets matter where the bytes are the struct's memory (bytemuck zero-copy accounts and what they
  // hold), not for a repr(C) struct that only travels as Borsh (an argument).
  {
    const inMemory = new Set<string>();
    const hold = (n: string) => {
      if (inMemory.has(n)) return;
      inMemory.add(n);
      const sd = structs.get(n);
      for (const f of sd?.fields ?? []) {
        const t = f.type.kind === "array" ? f.type.elem : f.type.kind === "option" ? (f.type.inner as FieldType) : f.type;
        if (t.kind === "struct") hold(t.name);
      }
    };
    for (const sd of structs.values()) if (sd.idlMeta?.serialization?.startsWith("bytemuck")) hold(sd.name);
    for (const n of inMemory) {
      const sd = structs.get(n)!;
      if (sd.idlMeta?.repr?.kind === "c" && !sd.idlMeta.repr.packed && sd.size !== undefined)
        reporter.guard(() => zeroCopyOffsets(sd, sd.idlMeta!.repr!.align));
    }
  }
  for (const s of structs.values()) if (s.layout === "borsh") reporter.guard(() => checkBorshLayout(s, structs, dataEnums, reporter));
  for (const e of dataEnums.values()) reporter.guard(() => sizeOf({ kind: "dataEnum", name: e.name }, e.node));
  return structs;
}

/** A function to analyze as a helper: where it is declared and the names it goes by. */
interface HelperSource {
  node: HelperNode;
  /** C name (see Helper.name). */
  name: string;
  display: string;
  /** The function declaration, or the variable declaration of an arrow (what calls resolve to). */
  decl: ts.Node;
  imports: Map<string, string>;
  /** For a local function: the function it is declared in. */
  outer?: ts.Node;
}

const isFunctionNode = (n: ts.Node) => ts.isFunctionDeclaration(n) || ts.isArrowFunction(n) || ts.isFunctionExpression(n) || ts.isMethodDeclaration(n);

/** Whether a local function reads a variable or parameter of a function around it (a closure). */
/**
 * The function type of the helper parameter an arrow is passed for (`f` in `function apply(f: (x: u64) => u64, …)`),
 * when the arrow is an argument of a call to a declared function or const arrow; undefined otherwise.
 */
function fnParamType(arrow: ts.Expression, checker: ts.TypeChecker): { type: ts.FunctionTypeNode; owner: HelperNode } | undefined {
  const call = arrow.parent as ts.CallExpression;
  const i = call.arguments.indexOf(arrow);
  if (i < 0 || !ts.isIdentifier(call.expression)) return undefined;
  let sym = checker.getSymbolAtLocation(call.expression);
  if (sym && sym.flags & ts.SymbolFlags.Alias) sym = checker.getAliasedSymbol(sym);
  for (const d of sym?.declarations ?? []) {
    const fn = ts.isFunctionDeclaration(d)
      ? d
      : ts.isVariableDeclaration(d) && d.initializer && (ts.isArrowFunction(d.initializer) || ts.isFunctionExpression(d.initializer))
        ? d.initializer
        : undefined;
    const t = fn?.parameters[i]?.type;
    if (fn && t && ts.isFunctionTypeNode(t)) return { type: t, owner: fn };
  }
  return undefined;
}

/**
 * The structs a program emits (`emit<T>(…)` / `emitCpi<T>(…)` anywhere in its functions and helpers), known before
 * any code is emitted, so the IDL and the event checks do not depend on the order code is emitted in.
 */
function collectEvents(sources: { node: ts.Node; imports: Map<string, string> }[], structs: Map<string, StructDef>): Set<string> {
  const events = new Set<string>();
  for (const { node, imports } of sources) {
    const visit = (n: ts.Node): void => {
      if (ts.isCallExpression(n) && ts.isIdentifier(n.expression)) {
        const name = imports.get(n.expression.text);
        const t = n.typeArguments?.[0];
        if ((name === "emit" || name === "emitCpi") && t && ts.isTypeReferenceNode(t) && ts.isIdentifier(t.typeName) && structs.has(t.typeName.text))
          events.add(t.typeName.text);
      }
      ts.forEachChild(n, visit);
    };
    visit(node);
  }
  return events;
}

/** Whether a function returns a function: typed so, or its body is (or only returns) an arrow. */
function returnsFunction(fn: HelperNode): boolean {
  if (fn.type) return ts.isFunctionTypeNode(fn.type);
  const strip = (e: ts.Expression | undefined): ts.Expression | undefined => (e && ts.isParenthesizedExpression(e) ? strip(e.expression) : e);
  const body = fn.body;
  const ret =
    body && !ts.isBlock(body)
      ? strip(body)
      : body?.statements.length === 1 && ts.isReturnStatement(body.statements[0]!)
        ? strip(body.statements[0].expression)
        : undefined;
  return !!ret && (ts.isArrowFunction(ret) || ts.isFunctionExpression(ret));
}

function captures(l: HelperSource, localDecls: Set<ts.Node>, checker: ts.TypeChecker): boolean {
  const fn = l.node;
  let found = false;
  const visit = (n: ts.Node): void => {
    if (found) return;
    if (ts.isIdentifier(n)) {
      const sym = ts.isShorthandPropertyAssignment(n.parent) ? checker.getShorthandAssignmentValueSymbol(n.parent) : checker.getSymbolAtLocation(n);
      for (const d of sym?.declarations ?? []) {
        if (!(ts.isVariableDeclaration(d) || ts.isParameter(d) || ts.isBindingElement(d)) || localDecls.has(d)) continue;
        if (d.getSourceFile() !== fn.getSourceFile() || (d.pos >= fn.pos && d.end <= fn.end)) continue;
        for (let p: ts.Node | undefined = d.parent; p; p = p.parent) if (isFunctionNode(p)) found = true;
      }
    }
    ts.forEachChild(n, visit);
  };
  if (fn.body) visit(fn.body);
  return found;
}

/** Whether a function's body names one of `decls` (a closure it calls). */
function references(l: HelperSource, decls: Set<ts.Node>, checker: ts.TypeChecker): boolean {
  let found = false;
  const visit = (n: ts.Node): void => {
    if (found) return;
    if (ts.isIdentifier(n)) for (const d of checker.getSymbolAtLocation(n)?.declarations ?? []) if (decls.has(d)) found = true;
    ts.forEachChild(n, visit);
  };
  if (l.node.body) visit(l.node.body);
  return found;
}

/** The first heap Vec<T> field of a struct (a Vec in a `@layout borsh` struct), if it has one. */
export function heapVecOf(s: StructDef): StructField | undefined {
  return s.fields.find((f) => f.type.kind === "vec" && f.type.heap);
}

/**
 * A `@layout borsh` struct: its own fields may be FixedString (Borsh String), FixedVec (Borsh Vec) and Option; anything
 * nested must already be Borsh-identical (fixed-size scalars, Pubkeys, enums, arrays and structs of them).
 */
function checkBorshLayout(s: StructDef, structs: Map<string, StructDef>, dataEnums: Map<string, DataEnumDef>, reporter: Reporter) {
  const model = { structs };
  const fixed = (t: FieldType) => borshIdentical(t, model);
  // A nested struct with Options in it (at any depth) and otherwise fixed-size values: Borsh, field by field.
  const nestedOptions = (t: FieldType): boolean => {
    if (t.kind !== "struct") return false;
    const n = structs.get(t.name);
    return (
      !!n &&
      n.layout !== "borsh" &&
      n.fields.every(
        (f) =>
          fixed(f.type) ||
          nestedOptions(f.type) ||
          (f.type.kind === "option" && (fixed(f.type.inner as FieldType) || nestedOptions(f.type.inner as FieldType))),
      )
    );
  };
  for (const f of s.fields) {
    const t = f.type;
    const at = s.members.get(f.name) ?? s.node;
    if (fixed(t) || t.kind === "fstring" || t.kind === "string") continue;
    if (t.kind === "dataEnum") {
      // Borsh enum: tag, then the variant's fields; each a fixed-size value or a string.
      for (const v of dataEnums.get(t.name)?.variants ?? [])
        for (const vf of v.fields)
          if (!fixed(vf.type) && vf.type.kind !== "string")
            reporter.fail(at, `${t.name}.${v.name}.${vf.name} in a @layout borsh struct: enum variants hold fixed-size values and strings`);
      continue;
    }
    if (t.kind === "vec" && t.heap) {
      const e = t.elem;
      if (!fixed(e) || e.kind === "array")
        reporter.fail(at, `${typeName(t)} in a @layout borsh struct: its elements are integers, booleans, Pubkeys, unit enums or fixed-size structs`);
      continue;
    }
    if (t.kind === "vec" && (fixed(t.elem) || t.elem.kind === "fstring")) continue;
    if (t.kind === "option" && (fixed(t.inner as FieldType) || nestedOptions(t.inner as FieldType))) continue;
    if (nestedOptions(t)) continue;
    if (t.kind === "struct" && structs.get(t.name)?.layout === "borsh")
      reporter.fail(at, `${t.name} is @layout borsh itself: only account structs take a layout; nest a struct without one`);
    reporter.fail(
      at,
      `${typeName(t)} in a @layout borsh struct: its fields may be fixed-size values, FixedString<N>, FixedVec<T, N> (of those or of FixedString) and Option<T>; nested structs hold fixed-size values and Options, lists fixed-size values only`,
    );
  }
  for (const other of structs.values())
    for (const f of other.fields) {
      const inner = f.type.kind === "array" || f.type.kind === "vec" ? f.type.elem : f.type.kind === "option" ? (f.type.inner as FieldType) : f.type;
      if (inner.kind === "struct" && inner.name === s.name)
        reporter.error(s.node.name, `${s.name} is @layout borsh, so it is account data only; ${other.name}.${f.name} cannot hold one`);
    }
}
function analyzeHelper(
  fn: HelperNode,
  name: string,
  display: string,
  reporter: Reporter,
  scope: TypeScope,
  structs: Map<string, StructDef>,
  skip: Set<number> = new Set(),
  groups: AccountGroups = new Map(),
): Helper {
  if (!fn.body) reporter.fail(fn, "helper functions need a body");
  if (fn.asteriskToken) reporter.fail(fn, "helper functions cannot be generators", ASYNC_HINT);
  if ((ts.getModifiers(fn) ?? []).some((m) => m.kind === ts.SyntaxKind.AsyncKeyword)) reporter.fail(fn, "helper functions cannot be async", ASYNC_HINT);
  if (!fn.type) reporter.fail(fn.name ?? fn, "helper functions need an explicit return type (void, an integer, boolean, Pubkey or a struct)");
  let returns: Helper["returns"] =
    fn.type.kind === ts.SyntaxKind.VoidKeyword
      ? undefined
      : fn.type.kind === ts.SyntaxKind.StringKeyword
        ? { kind: "string" }
        : resolveScalarType(fn.type, scope);
  if (fn.type.kind !== ts.SyntaxKind.VoidKeyword && !returns) {
    const sn = structNameOf(fn.type, scope);
    const s = sn ? structs.get(sn) : undefined;
    if (s && (s.size === undefined || s.vec))
      reporter.fail(fn.type, `${s.name} has variable-size fields and cannot be returned; return a struct of fixed size`);
    if (!s && mentionsBroken(fn.type)) reporter.bail();
    if (!s)
      reporter.fail(
        fn.type,
        unsupportedTypeForm(fn.type, scope.imports) ?? "helpers return void, an integer, boolean, Pubkey, string, a struct or a type parameter",
      );
    returns = { kind: "struct", name: s.name };
  }
  const params = fn.parameters
    .filter((_, i) => !skip.has(i))
    .map((p) => {
      paramShape(p, reporter);
      // `p_<name>__n` carries a SignerSeeds count: "__" in a name could collide with it.
      if (p.name.text.includes("__") || p.name.text.includes("$")) reporter.error(p.name, `"${p.name.text}": "__" and "$" are reserved in names`);
      if (typesolName(p.type, scope.imports) === "Inout") return inoutParam(p, reporter, scope, structs);
      const type = resolveValueType(p.type, scope, true) ?? resolveArgAggregate(p.type, scope, structs);
      if (type?.kind === "optionArg")
        reporter.fail(p.type, "helpers take the struct itself: check the Option argument is not null and pass it (or its fields)");
      if (type?.kind === "vecArg" && type.optional) reporter.fail(p.type, "helpers take the list itself: check the Option argument is not null and pass it");
      if (type) return { name: p.name.text, type, node: p };
      // The instruction data (or a slice of it), read-only: a view like a Vec<u8> argument.
      if (typesolName(p.type, scope.imports) === "InstructionBytes")
        return { name: p.name.text, type: { kind: "vecArg", elem: { kind: "int", name: "u8" } } as ValueType, node: p };
      if (typesolName(p.type, scope.imports) === "SignerSeeds") return { name: p.name.text, type: { kind: "signerSeeds" } as ValueType, node: p };
      // One of the remaining accounts (remainingAccounts().get(i)), as the instruction holds it: read with readData or
      // loadAccount, its key, owner, lamports and data length.
      if (typesolName(p.type, scope.imports) === "RemainingAccount") return { name: p.name.text, type: { kind: "account" } as ValueType, node: p };
      // The remaining accounts as a list (`remainingAccounts()` at the call): `.length` and `.get(i)` in the helper.
      if (typesolName(p.type, scope.imports) === "RemainingAccounts") return { name: p.name.text, type: { kind: "remaining" } as ValueType, node: p };
      // Accounts the caller already checked: Signer, AccountInfo, Account<T>/Mut<T>, token accounts, programs.
      const wrapped = typesolName(p.type, scope.imports);
      if (
        wrapped === "HasOne" ||
        wrapped === "TokenOf" ||
        wrapped === "MintOf" ||
        wrapped === "Seeds" ||
        wrapped === "CloseTo" ||
        wrapped === "Address" ||
        wrapped === "Ata" ||
        wrapped === "Signed"
      )
        reporter.fail(p.type, "constraints belong on instruction parameters; helpers take the plain account type");
      if (ts.isTypeReferenceNode(p.type) && ts.isIdentifier(p.type.typeName) && groups.has(p.type.typeName.text))
        reporter.fail(p.type, `${p.type.typeName.text} is an account group: helpers take its accounts one by one (h(p.pool, p.vault))`);
      const account = resolveAccountKind(p.type, reporter, scope.imports, structs);
      if (account.kind === "init" || account.kind === "initIfNeeded" || account.kind === "zeroed" || account.kind === "migrate")
        reporter.fail(p.type, "helpers take accounts that exist: create Init/InitIfNeeded/Zeroed accounts in the instruction, then pass them as Mut<T>");
      return { name: p.name.text, type: { kind: "account" } as ValueType, account, node: p };
    });
  // `/** @noinline */` on the function (or on the `const f = …` declaring an arrow).
  const tagged = (tag: string) =>
    [fn, ...(ts.isVariableDeclaration(fn.parent) ? [fn.parent] : [])].some((n) => ts.getJSDocTags(n).some((t) => t.tagName.text === tag));
  const noinline = tagged("noinline");
  // `/** @inline */`: the build never keeps it out of line on its own to fit the stack (clang may still).
  const inline = tagged("inline");
  if (noinline && inline) reporter.fail(fn, "a helper is either @noinline or @inline, not both");
  return {
    name,
    display,
    params,
    returns,
    node: fn,
    statements: bodyStatements(fn, !returns),
    imports: scope.imports,
    ...(noinline ? { noinline } : {}),
    ...(inline ? { inline } : {}),
  };
}

/**
 * A helper parameter typed `Inout<T>`: a place of the caller's that the helper may change, passed as a pointer. T is a
 * fixed-size struct, a FixedArray or a FixedVec, which JS passes by reference too; values (integers, Pubkeys, strings,
 * Options) JS copies, so they are refused with what to write instead.
 */
function inoutParam(
  p: ts.ParameterDeclaration & { name: ts.Identifier; type: ts.TypeNode },
  reporter: Reporter,
  scope: TypeScope,
  structs: Map<string, StructDef>,
): Helper["params"][number] {
  const name = p.name.text;
  const args = (p.type as ts.TypeReferenceNode).typeArguments ?? [];
  if (args.length !== 1) reporter.fail(p.type, "Inout<T> takes one type: a struct, FixedArray<T, N> or FixedVec<T, N>");
  const t = args[0]!;
  const list = typesolName(t, scope.imports);
  if (list === "FixedVec") {
    const [e, n] = (t as ts.TypeReferenceNode).typeArguments ?? [];
    const cap = numericLiteralArg(n);
    let elem: FieldType | undefined = e && resolveScalarType(e, scope);
    if (!elem && e && typesolName(e, scope.imports) === "FixedString") {
      const fcap = numericLiteralArg((e as ts.TypeReferenceNode).typeArguments?.[0]);
      if (fcap !== undefined && Number.isInteger(fcap) && fcap >= 1 && fcap <= MAX_STRING_CAP) elem = { kind: "fstring", cap: fcap };
    }
    if (!elem && e) {
      const s = structs.get(structNameOf(e, scope) ?? "");
      if (s && s.size !== undefined && !s.vec && !heapVecOf(s)) elem = { kind: "struct", name: s.name };
    }
    if (!elem || cap === undefined || !Number.isInteger(cap) || cap < 1)
      reporter.fail(t, "Inout<FixedVec<T, N>>: T is an integer, boolean, Pubkey, enum, FixedString<N> or a struct of fixed size, N a literal of at least 1");
    return { name, type: { kind: "vecArg", elem, cap }, inout: { kind: "vec", elem, cap }, node: p };
  }
  const agg = resolveArgAggregate(t, scope, structs);
  if (agg?.kind === "structRef") return { name, type: { ...agg, writable: true }, inout: { kind: "struct", name: agg.struct }, node: p };
  if (agg?.kind === "arrayArg") return { name, type: agg, inout: agg.array, node: p };
  const what = t.getText();
  const scalar = resolveScalarType(t, scope);
  if (scalar || t.kind === ts.SyntaxKind.StringKeyword || optionInner(t, scope) || list === "FixedString")
    reporter.fail(
      p.type,
      `Inout<${what}>: a ${scalar ? typeName(scalar) : what} is a value, which JS copies into a function too, so the helper cannot change the caller's. Return the new value (x = f(x)), or keep it in a struct and take Inout<ThatStruct>`,
    );
  if (list === "Vec" || list === "BigVec")
    reporter.fail(
      p.type,
      `Inout<${what}>: a growable list's elements move when it grows; take Inout<FixedVec<T, N>> (fixed room), the struct holding a BigVec's view stays in the function that loaded it`,
    );
  if (list && ACCOUNT_TYPES.has(list))
    reporter.fail(
      p.type,
      `Inout<${what}>: accounts are passed as they are (Mut<T> is already written in place); Inout<T> takes a struct, FixedArray or FixedVec`,
    );
  const s = structs.get(structNameOf(t, scope) ?? "");
  if (s)
    reporter.fail(
      p.type,
      s.bigVec
        ? `Inout<${s.name}>: ${s.name} ends in a BigVec, whose room depends on its account; pass the account (RemainingAccount) and load it with loadRawMut in the helper, or pass the fields the helper changes`
        : `Inout<${s.name}>: ${s.name} has variable-size fields; Inout<T> takes a struct of fixed size`,
    );
  if (ts.isTypeReferenceNode(t) && ts.isIdentifier(t.typeName) && scope.dataEnums?.has(t.typeName.text))
    reporter.fail(p.type, `Inout<${what}>: a data enum cannot be passed to change yet; keep it in a struct and take Inout<ThatStruct>`);
  reporter.fail(p.type, `Inout<${what}>: Inout<T> takes a struct of fixed size, a FixedArray<T, N> or a FixedVec<T, N>`);
}

/** A function's statements; an arrow's expression body is a `return expr;` (or `expr;` when it returns void). */
function bodyStatements(fn: HelperNode, isVoid: boolean): readonly ts.Statement[] {
  const body = fn.body!;
  if (ts.isBlock(body)) return body.statements;
  const f = ts.factory;
  const stmt = isVoid ? f.createExpressionStatement(body) : f.createReturnStatement(body);
  ts.setTextRange(stmt, body);
  (stmt as { parent?: ts.Node }).parent = fn;
  return [stmt];
}

/** The helper (or generic) a call's callee names: a local function by its declaration, others by name. */
export function calleeName(callee: ts.Identifier, decls: Map<ts.Node, string>, checker: ts.TypeChecker): string | undefined {
  let sym = checker.getSymbolAtLocation(callee);
  if (sym && sym.flags & ts.SymbolFlags.Alias) sym = checker.getAliasedSymbol(sym);
  for (const d of sym?.declarations ?? []) {
    const name = decls.get(d);
    if (name) return name;
  }
  return undefined;
}

/** Helpers may call each other, but not recursively: SBF has a small fixed call depth. */
function checkRecursion(sources: HelperSource[], decls: Map<ts.Node, string>, checker: ts.TypeChecker, reporter: Reporter) {
  const calls = new Map<string, string[]>();
  const byName = new Map(sources.map((s) => [s.name, s]));
  for (const h of sources) {
    const out: string[] = [];
    const visit = (n: ts.Node) => {
      if (ts.isCallExpression(n) && ts.isIdentifier(n.expression)) {
        const c = calleeName(n.expression, decls, checker);
        if (c) out.push(c);
      }
      ts.forEachChild(n, visit);
    };
    if (h.node.body) visit(h.node.body);
    calls.set(h.name, out);
  }
  const state = new Map<string, "visiting" | "done">();
  const walk = (name: string, path: string[]) => {
    if (state.get(name) === "done") return;
    const src = byName.get(name)!;
    if (state.get(name) === "visiting")
      reporter.fail(src.node.name ?? src.node, `recursion is not supported: ${[...path, name].map((n) => byName.get(n)!.display).join(" -> ")}`);
    state.set(name, "visiting");
    for (const c of calls.get(name) ?? []) walk(c, [...path, name]);
    state.set(name, "done");
  };
  for (const name of byName.keys()) walk(name, []);
}

/** Whether a stored, sent or returned type contains a u256. */
function hasU256(t: unknown): boolean {
  if (!t || typeof t !== "object") return false;
  const x = t as Record<string, unknown>;
  if (x.kind === "int") return x.name === "u256";
  return ["elem", "inner", "array"].some((k) => hasU256(x[k]));
}

/** Account groups by interface name: interfaces whose fields are accounts (Anchor's composite accounts). */
type AccountGroups = Map<string, { decl: ts.InterfaceDeclaration; imports: Map<string, string> }>;

/** TypeSOL types an account parameter can have (with the constraint wrappers around them). */
const ACCOUNT_TYPES = new Set([
  "Signer",
  "AccountInfo",
  "AccountMeta",
  "Account",
  "Mut",
  "Init",
  "TokenAccount",
  "Mint",
  "SystemProgram",
  "TokenProgram",
  "Token2022Program",
  "TokenInterface",
  "Program",
  "UncheckedProgram",
  "Zeroed",
  "InstructionsSysvar",
  "InitIfNeeded",
  "PythPriceUpdate",
  "AssociatedTokenProgram",
  "TokenMetadataProgram",
  "MemoProgram",
  "StakeProgram",
  "SlotHashesSysvar",
  "StakeHistorySysvar",
  "SwitchboardFeed",
  "SwitchboardRandomness",
  "HasOne",
  "TokenOf",
  "MintOf",
  "Seeds",
  "CloseTo",
  "Address",
  "Ata",
  "Owner",
  "Executable",
  "Dup",
  "Signed",
  "Migrate",
  "Optional",
  "EventAuthority",
  "MplCoreProgram",
  "BubblegumProgram",
  "SelfProgram",
  "ProgramData",
  "SystemAccount",
]);

const withoutNull = (t: ts.TypeNode): ts.TypeNode =>
  ts.isUnionTypeNode(t) && t.types.length === 2 ? (t.types.find((x) => !(ts.isLiteralTypeNode(x) && x.literal.kind === ts.SyntaxKind.NullKeyword)) ?? t) : t;

/**
 * Struct, account group and data enum declarations of the program being analyzed that failed, with an error saying why:
 * a type naming one of them is not reported again (its error would only repeat that one).
 */
let brokenTypes = new Set<string>();

/** Whether a type names a declaration that failed (brokenTypes). */
function mentionsBroken(node: ts.Node): boolean {
  if (!brokenTypes.size) return false;
  const visit = (n: ts.Node): boolean =>
    (ts.isTypeReferenceNode(n) && ts.isIdentifier(n.typeName) && brokenTypes.has(n.typeName.text)) || !!ts.forEachChild(n, visit);
  return visit(node);
}

/**
 * What to write instead of a TypeScript type form TypeSOL does not have (a parameter's, a field's, a result's or a
 * local's type), or undefined when the type is not one of those forms.
 */
export function unsupportedTypeForm(node: ts.TypeNode, imports: Map<string, string>): string | undefined {
  while (ts.isParenthesizedTypeNode(node)) node = node.type;
  if (ts.isTypeOperatorNode(node)) {
    if (node.operator === ts.SyntaxKind.KeyOfKeyword)
      return "keyof types are not supported: a program picks a field in code; use an enum for the choice (switch on it to read the field)";
    if (node.operator === ts.SyntaxKind.ReadonlyKeyword)
      return "readonly types are not supported: write the type itself (helper parameters are read-only already)";
    return "unique symbol types are not supported";
  }
  if (ts.isIndexedAccessTypeNode(node)) return `indexed access types (${node.getText()}) are not supported: write the field's type itself`;
  if (ts.isTypeQueryNode(node)) return `typeof in a type (${node.getText()}) is not supported: write the type itself`;
  if (ts.isTypePredicateNode(node)) return "type predicates (x is T) are not supported: return a boolean, and test the data enum's kind where you use it";
  if (ts.isFunctionTypeNode(node)) return "a function type is only a helper parameter's type (f: (x: u64) => u64): structs, results and arguments hold data";
  if (ts.isLiteralTypeNode(node) && node.literal.kind !== ts.SyntaxKind.NullKeyword)
    return `literal types (${node.getText()}) are not supported: take the integer, boolean or string type itself, or an enum for named choices`;
  if (ts.isUnionTypeNode(node)) {
    const rest = node.types.filter((t) => !(ts.isLiteralTypeNode(t) && t.literal.kind === ts.SyntaxKind.NullKeyword));
    if (rest.every((t) => ts.isLiteralTypeNode(t)))
      return `a union of literal types (${node.getText()}) is not supported: use an enum for named choices, or the integer type itself`;
    if (rest.length > 1)
      return `union types (${node.getText()}) are not supported: a value has one type; use a data enum (type V = { kind: "A"; … } | { kind: "B"; … }) for a value of several shapes`;
  }
  if (ts.isIntersectionTypeNode(node))
    return "intersection types (A & B) are not supported: declare an interface that extends the structs and adds the other fields";
  if (ts.isTypeReferenceNode(node) && ts.isIdentifier(node.typeName) && !imports.has(node.typeName.text)) {
    const name = node.typeName.text;
    if (name === "Readonly" || name === "ReadonlyArray") return `${name}<T> is not supported: write T itself (helper parameters are read-only already)`;
    if (["Pick", "Omit", "Partial", "Required", "Record", "Exclude", "Extract", "NonNullable", "ReturnType", "Parameters"].includes(name))
      return `${name}<…> is not supported: declare the struct it describes with its fields (interface Name { … })`;
  }
  return undefined;
}

/** The members of a struct's declaration: the interface's, or the object type's (`type P = { … }`). */
export function structMembers(decl: StructDecl): ts.NodeArray<ts.TypeElement> {
  if (ts.isInterfaceDeclaration(decl)) return decl.members;
  let t = decl.type;
  while (ts.isParenthesizedTypeNode(t)) t = t.type;
  return (t as ts.TypeLiteralNode).members;
}

/** An interface with an account-typed field: an account group. */
function isAccountGroup(decl: StructDecl, imports: Map<string, string>): boolean {
  return structMembers(decl).some((m) => ts.isPropertySignature(m) && m.type && ACCOUNT_TYPES.has(typesolName(withoutNull(m.type), imports) ?? ""));
}

function analyzeInstruction(
  fn: ts.FunctionDeclaration,
  reporter: Reporter,
  scope: TypeScope,
  structs: Map<string, StructDef>,
  groups: AccountGroups = new Map(),
): Instruction {
  const imports = scope.imports;
  if (!fn.name || !fn.body) reporter.fail(fn, "instructions need a name and a body");
  if (fn.typeParameters?.length) reporter.fail(fn, "instructions cannot be generic");
  if (fn.asteriskToken || (ts.getModifiers(fn) ?? []).some((m) => m.kind === ts.SyntaxKind.AsyncKeyword))
    reporter.fail(fn, "instructions cannot be async or generators", ASYNC_HINT);
  let returns: Instruction["returns"];
  if (fn.type && fn.type.kind !== ts.SyntaxKind.VoidKeyword) {
    returns = fn.type.kind === ts.SyntaxKind.StringKeyword ? { kind: "string" } : resolveScalarType(fn.type, scope);
    const s =
      !returns && ts.isTypeReferenceNode(fn.type) && ts.isIdentifier(fn.type.typeName) && !fn.type.typeArguments
        ? structs.get(fn.type.typeName.text)
        : undefined;
    if (s) {
      if (s.size === undefined || s.vec) reporter.fail(fn.type, `${s.name} has variable-size fields and cannot be return data`);
      // The runtime caps return data at 1024 bytes.
      if (s.size > MAX_RETURN_DATA) reporter.fail(fn.type, `${s.name} is ${s.size} bytes; return data holds at most ${MAX_RETURN_DATA}`);
      returns = { kind: "struct", name: s.name };
    }
    if (!returns) reporter.fail(fn.type, "instructions return void, one integer, boolean, Pubkey or string, or a fixed-size struct (sent as return data)");
  }

  const accounts: AccountParam[] = [];
  const args: ArgParam[] = [];
  let minArgsSize = 0;
  for (const p of fn.parameters) {
    reporter.guard(() => {
      paramShape(p, reporter);
      const value = resolveValueType(p.type, scope, true) ?? resolveArgAggregate(p.type, scope, structs);
      if (value) {
        args.push({ name: p.name.text, type: value, node: p });
        minArgsSize +=
          value.kind === "vecArg" && value.optional
            ? 1
            : value.kind === "string" || value.kind === "vecArg"
              ? 4
              : value.kind === "option" || value.kind === "optionArg" || value.kind === "dataEnumArg"
                ? 1
                : value.kind === "structRef"
                  ? structs.get(value.struct)!.size!
                  : isScalar(value)
                    ? scalarSize(value)
                    : 0;
        return;
      }
      // An account group: its accounts are this instruction's, in their order, named `<param>__<field>`.
      const bare = withoutNull(p.type);
      if (bare !== p.type && ts.isTypeReferenceNode(bare) && ts.isIdentifier(bare.typeName) && groups.has(bare.typeName.text))
        reporter.fail(p.type, "account groups cannot be optional; make the accounts inside it optional (field: A | null)");
      const group = ts.isTypeReferenceNode(p.type) && ts.isIdentifier(p.type.typeName) ? groups.get(p.type.typeName.text) : undefined;
      if (group) {
        if ((p.type as ts.TypeReferenceNode).typeArguments) reporter.fail(p.type, "account groups take no type arguments");
        for (const a of expandGroup(group, [p.name.text], new Set())) {
          a.index = accounts.length;
          accounts.push(a);
        }
        return;
      }
      const a = accountFrom(p.type, p.name.text, p, imports);
      a.index = accounts.length;
      accounts.push(a);
    });
  }

  /**
   * A group's accounts, in field order, named by their path (`pool__vault`, `pool__fees__vault` for a group inside a
   * group). Constraints in a group name its own fields first (as in Anchor's composite accounts), then the
   * instruction's parameters.
   */
  function expandGroup(group: AccountGroups extends Map<string, infer G> ? G : never, path: string[], visiting: Set<string>): AccountParam[] {
    const name = group.decl.name.text;
    if (visiting.has(name)) reporter.fail(group.decl.name, `${name} contains itself`);
    const prefix = path.join("__");
    const all: AccountParam[] = [];
    const own: AccountParam[] = [];
    for (const m of group.decl.members) {
      if (!ts.isPropertySignature(m) || !m.type || !ts.isIdentifier(m.name)) reporter.fail(m, "account groups hold plain fields");
      if (m.questionToken) reporter.fail(m, `optional accounts are written ${m.name.text}: A | null`);
      const inner = ts.isTypeReferenceNode(m.type) && ts.isIdentifier(m.type.typeName) ? groups.get(m.type.typeName.text) : undefined;
      const innerBare = withoutNull(m.type);
      if (innerBare !== m.type && ts.isTypeReferenceNode(innerBare) && ts.isIdentifier(innerBare.typeName) && groups.has(innerBare.typeName.text))
        reporter.fail(m.type, "account groups cannot be optional; make the accounts inside it optional (field: A | null)");
      if (inner) {
        all.push(...expandGroup(inner, [...path, m.name.text], new Set([...visiting, name])));
        continue;
      }
      if (!ACCOUNT_TYPES.has(typesolName(withoutNull(m.type), group.imports) ?? ""))
        reporter.fail(m.type, `${name} is an account group: every field is an account (pass values as instruction arguments)`);
      const a = accountFrom(m.type, `${prefix}__${m.name.text}`, m, group.imports);
      a.group = { param: prefix, field: m.name.text, type: name, path };
      own.push(a);
      all.push(a);
    }
    const sibling = (n: string) => (own.some((x) => x.group!.field === n) ? `${prefix}__${n}` : n);
    const at = (n: string) => (n.startsWith("@") ? `@${sibling(n.slice(1).split(".")[0]!)}${n.slice(1).includes(".") ? n.slice(n.indexOf(".")) : ""}` : n);
    for (const a of own) {
      const c = a.constraints;
      c.hasOne = c.hasOne.map((e) => {
        if (!e.includes("=")) {
          if (sibling(e) !== e) (c.hasOneParams ??= new Map()).set(e, sibling(e));
          return e;
        }
        const [f, param] = e.split("=") as [string, string];
        return `${f}=${sibling(param)}`;
      });
      if (c.seeds)
        c.seeds = { ...c.seeds, names: c.seeds.names.map(at), bump: c.seeds.bump && at(c.seeds.bump), program: c.seeds.program && at(c.seeds.program) };
      if (c.closeTo) c.closeTo = sibling(c.closeTo);
      if (c.ata) c.ata = { owner: c.ata.owner.startsWith("@") ? at(c.ata.owner) : sibling(c.ata.owner), mint: sibling(c.ata.mint) };
    }
    return all;
  }

  /** An account parameter (or a group's field) of type `typeNode`. */
  function accountFrom(typeNode: ts.TypeNode, name: string, node: ts.ParameterDeclaration | ts.PropertySignature, imports: Map<string, string>): AccountParam {
    // Optional accounts: `Mut<Vault> | null` or `Optional<Mut<Vault>>`.
    let optional = false;
    const isNull = (t: ts.TypeNode) => ts.isLiteralTypeNode(t) && t.literal.kind === ts.SyntaxKind.NullKeyword;
    if (ts.isUnionTypeNode(typeNode) && typeNode.types.length === 2 && typeNode.types.some(isNull)) {
      optional = true;
      typeNode = typeNode.types.find((t) => !isNull(t))!;
    } else if (typesolName(typeNode, imports) === "Optional") {
      optional = true;
      typeNode = (typeNode as ts.TypeReferenceNode).typeArguments?.[0] ?? typeNode;
    }
    const constraints: Constraints = { hasOne: [] };
    const inner = unwrapConstraints(typeNode, reporter, imports, constraints);
    const kind = resolveAccountKind(inner, reporter, imports, structs);
    if (
      optional &&
      (["init", "initIfNeeded", "zeroed", "migrate", "pyth", "eventAuthority", "selfProgram", "programData"].includes(kind.kind) ||
        ((kind.kind === "token" || kind.kind === "mint") && kind.init))
    )
      reporter.fail(node, "Init, InitIfNeeded, Zeroed, PythPriceUpdate, EventAuthority, SelfProgram and ProgramData accounts cannot be optional");
    return { name, index: 0, kind, node, constraints, ...(optional ? { optional } : {}) };
  }

  checkSnakeDuplicates(
    args.map((a) => ({ name: a.name, node: a.node })),
    "arguments",
    reporter,
  );
  checkSnakeDuplicates(
    accounts.map((a) => ({ name: a.name, node: a.node })),
    "accounts",
    reporter,
  );
  for (const p of [...args, ...accounts]) {
    const own = "group" in p && p.group ? p.group.field : p.name;
    if (own.includes("__") || own.includes("$")) reporter.error(p.node, `"${own}": "__" and "$" are reserved in names`);
  }
  // A group parameter's name is taken too: `pool.vault` reads its field, so no other parameter may be `pool`.
  for (const a of accounts)
    if (a.group && [...args, ...accounts].some((o) => o.name === a.group!.path[0]))
      reporter.error(a.node, `"${a.group.path[0]}" names both an account group and another parameter`);
  // Constraints refer to other parameters by name: check them now that all are known.
  for (const a of accounts) {
    const c = a.constraints;
    if (a.kind.kind === "token" && a.kind.init && c.ata && (c.hasOne.length || c.seeds || c.address || c.owner || c.executable))
      reporter.fail(a.node, "an associated token account created here is checked against Ata<…>'s owner and mint; drop HasOne/Seeds/Address/Owner/Executable");
    // Token accounts and mints created in the body are checked there (seeds, mint, authorities).
    if ((a.kind.kind === "token" || a.kind.kind === "mint") && a.kind.init && !c.ata && (c.hasOne.length || c.seeds || c.address || c.owner || c.executable))
      reporter.fail(a.node, `${a.name}.create(...) takes the seeds, mint and authorities; drop HasOne/Seeds/Address/Owner/Executable`);
    if (!c.hasOne.length && !c.seeds && !c.closeTo && !c.ata) continue;
    const struct =
      a.kind.kind === "account" || a.kind.kind === "init" || a.kind.kind === "initIfNeeded" || a.kind.kind === "zeroed" ? a.kind.struct : undefined;
    reporter.guard(() => {
      for (const entry of c.hasOne) {
        const [f, param = f] = entry.split("=") as [string, string?];
        if (entry.includes("=")) {
          if (!accounts.some((o) => o.name === param)) reporter.fail(a.node, `add an account parameter named "${param}"`);
          if (f === "tokenProgram") {
            if (a.kind.kind !== "token" && a.kind.kind !== "mint") reporter.fail(a.node, "TokenOf / MintOf apply to a TokenAccount / Mint");
            if (accounts.find((o) => o.name === param)!.kind.kind !== "tokenProgram")
              reporter.fail(a.node, `"${param}" must be a TokenProgram, Token2022Program or TokenInterface parameter`);
            continue;
          }
          if (a.kind.kind === "token" ? f !== "mint" && f !== "owner" : a.kind.kind === "mint" ? false : true)
            reporter.fail(
              a.node,
              a.kind.kind === "token" || a.kind.kind === "mint" ? "TokenOf<…> applies to a TokenAccount" : "TokenOf / MintOf apply to a TokenAccount / Mint",
            );
          if (a.kind.kind === "mint" && f !== "mintAuthority" && f !== "freezeAuthority") reporter.fail(a.node, "MintOf<…> applies to a Mint");
          continue;
        }
        const target = c.hasOneParams?.get(f) ?? f;
        if (!accounts.some((o) => o.name === target)) reporter.fail(a.node, `HasOne<…, "${f}">: add an account parameter named "${f}"`);
        if (a.kind.kind === "token") {
          if (f !== "mint" && f !== "owner") reporter.fail(a.node, `HasOne on a TokenAccount checks "mint" or "owner", not "${f}"`);
          continue;
        }
        if (a.kind.kind === "mint") {
          if (f !== "mintAuthority" && f !== "freezeAuthority")
            reporter.fail(a.node, `HasOne on a Mint checks "mintAuthority" or "freezeAuthority", not "${f}"`);
          continue;
        }
        if (!struct) reporter.fail(a.node, "HasOne needs a struct account, a TokenAccount or a Mint");
        const field = struct.fields.find((x) => x.name === f);
        if (!field || field.type.kind !== "pubkey" || field.type.hash) reporter.fail(a.node, `HasOne<…, "${f}">: ${struct.name} needs a Pubkey field "${f}"`);
      }
      if (c.seeds?.bump?.startsWith("@")) {
        // "@acct.field": the bump stored in another struct account (Anchor `bump = multisig.nonce`), or in a struct
        // field of it ("@config.bumps.vault", Anchor `bump = config.bumps.vault`).
        const [owner, ...path] = c.seeds.bump.slice(1).split(".");
        const o = accounts.find((x) => x.name === owner);
        let os: StructDef | undefined = o?.kind.kind === "account" ? o.kind.struct : undefined;
        if (!os || !path.length) reporter.fail(a.node, `Seeds bump: "${c.seeds.bump}" must name a u8 field of a struct account parameter ("@config.bump")`);
        for (let i = 0; i < path.length; i++) {
          const bf: StructField | undefined = os!.fields.find((x) => x.name === path[i]);
          if (i < path.length - 1) {
            const inner: StructDef | undefined = bf?.type.kind === "struct" ? structs.get(bf.type.name) : undefined;
            if (!inner) reporter.fail(a.node, `Seeds bump: ${os!.name}.${path[i]} must be a struct field`);
            os = inner;
          } else if (!bf || bf.type.kind !== "int" || bf.type.name !== "u8") reporter.fail(a.node, `Seeds bump: ${os!.name} needs a u8 field "${path[i]}"`);
        }
      } else if (c.seeds?.bump) {
        if (!struct) reporter.fail(a.node, `Seeds with a bump field needs a struct account; for a bump stored elsewhere name it "@acct.field"`);
        const bf = struct.fields.find((x) => x.name === c.seeds!.bump);
        if (!bf || bf.type.kind !== "int" || bf.type.name !== "u8") reporter.fail(a.node, `Seeds bump: ${struct.name} needs a u8 field "${c.seeds.bump}"`);
      }
      if (c.seeds && (a.kind.kind === "init" || a.kind.kind === "initIfNeeded"))
        reporter.fail(a.node, "Init/InitIfNeeded accounts take their seeds in create()/createIfNeeded()");
      if (c.ata) {
        if (a.kind.kind !== "token" && a.kind.kind !== "info")
          reporter.fail(a.node, "Ata<…> applies to a TokenAccount (or an AccountInfo about to be created)");
        // The owner may be a Pubkey field of a struct account parameter, "@acct.field" (Anchor's
        // `associated_token::authority = acct.load()?.field`).
        const owner = c.ata.owner.startsWith("@") ? c.ata.owner.slice(1).split(".")[0]! : c.ata.owner;
        for (const n of [owner, c.ata.mint]) if (!accounts.some((o) => o.name === n)) reporter.fail(a.node, `Ata<…>: add an account parameter named "${n}"`);
      }
      if (c.closeTo) {
        if (a.kind.kind !== "account" || !a.kind.mut) reporter.fail(a.node, "CloseTo needs a Mut<Struct> account");
        const dest = accounts.find((o) => o.name === c.closeTo);
        if (!dest) reporter.fail(a.node, `CloseTo<…, "${c.closeTo}">: add an account parameter named "${c.closeTo}"`);
        // Closing into itself would zero the account and then hand its own lamports back to it: the runtime refuses the
        // instruction (unbalanced), after everything else ran.
        if (dest === a) reporter.fail(a.node, `CloseTo<…, "${c.closeTo}">: the destination is the account being closed; name another writable account`);
      }
    });
  }
  // A constraint may not depend on an optional account: when it is left out the check could not run, and
  // skipping it would let a caller remove the check by omitting the account.
  for (const a of accounts) {
    const c = a.constraints;
    const refs = [
      ...c.hasOne.map((e) => (e.includes("=") ? e.split("=").at(-1)! : (c.hasOneParams?.get(e) ?? e))),
      ...(c.seeds?.names ?? []).filter((n) => n.startsWith("@")).map((n) => n.slice(1).replace(/:be$/, "").split(".")[0]!),
      ...(c.seeds?.program?.startsWith("@") ? [c.seeds.program.slice(1)] : []),
      ...(c.seeds?.bump?.startsWith("@") ? [c.seeds.bump.slice(1).split(".")[0]!] : []),
      ...(c.closeTo ? [c.closeTo] : []),
      ...(c.ata
        ? [
            c.ata.owner.startsWith("@") ? c.ata.owner.slice(1).split(".")[0]! : c.ata.owner,
            c.ata.mint,
            ...(a.kind.kind === "token" ? [] : accounts.filter((o) => o.kind.kind === "tokenProgram").map((o) => o.name)),
          ]
        : []),
    ];
    for (const r of refs) {
      const other = accounts.find((o) => o.name === r);
      if (other && other !== a && other.optional)
        reporter.error(a.node, `${a.name}'s constraint uses "${r}", which is optional: make ${r} required, or check it in the body when it is present`);
    }
  }
  const needs = (kind: ParamKind["kind"]) => accounts.some((a) => a.kind.kind === kind);
  const pushes = (() => {
    let found = false;
    const visit = (n: ts.Node) => {
      // Vec.push(value, payer) grows the account; FixedVec.push(value) does not.
      if (ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression) && n.expression.name.text === "push" && n.arguments.length === 2) found = true;
      ts.forEachChild(n, visit);
    };
    visit(fn.body);
    return found;
  })();
  if (pushes && !needs("system")) reporter.error(fn.name, "instructions that grow a Vec (push) need a SystemProgram parameter to top up rent");
  if (needs("init") && !needs("system")) reporter.error(fn.name, "instructions with Init<...> accounts need a SystemProgram parameter");
  if (accounts.some((a) => a.kind.kind === "migrate" && a.kind.to.size! > a.kind.from.size!) && !needs("system"))
    reporter.error(fn.name, "a Migrate<From, To> that grows the account needs a SystemProgram parameter (the payer tops up its rent)");
  for (const a of accounts)
    if (
      a.kind.kind === "migrate" &&
      (a.constraints.hasOne.length ||
        a.constraints.seeds ||
        a.constraints.closeTo ||
        a.constraints.ata ||
        a.constraints.address ||
        a.constraints.owner ||
        a.constraints.dup)
    )
      reporter.error(a.node, "Migrate<From, To> takes no constraints yet: check the old fields with require(…, …) on acct.from");
  for (const a of accounts)
    if (a.kind.kind === "instructionsSysvar" && a.constraints.address && a.constraints.address.base58 !== "Sysvar1nstructions1111111111111111111111111")
      reporter.error(a.node, "Address<InstructionsSysvar, …> must name the Instructions sysvar (Sysvar1nstructions1111111111111111111111111)");

  const name = snakeCase(fn.name.text);
  // `/** @discriminator spl-transfer-hook-interface:execute */` (sha256 preimage) or `@discriminator 0x...` (raw bytes)
  // lets an instruction implement another program's interface.
  let disc = discriminator(`global:${name}`);
  const tag = ts.getJSDocTags(fn).find((t) => t.tagName.text === "discriminator");
  if (tag) {
    const text = (typeof tag.comment === "string" ? tag.comment : (ts.getTextOfJSDocComment(tag.comment) ?? "")).trim();
    if (/^0x([0-9a-fA-F]{2}){1,8}$/.test(text)) disc = [...Buffer.from(text.slice(2), "hex")];
    else if (text) disc = discriminator(text);
    else reporter.fail(fn.name, "@discriminator needs a sha256 preimage (e.g. spl-transfer-hook-interface:execute) or 0x-hex bytes");
  }
  return {
    name,
    discriminator: disc,
    accounts,
    args,
    minArgsSize,
    returns,
    pdas: new Map(),
    pdaPrograms: new Map(),
    node: fn,
    imports,
  };
}

/** Peel HasOne / Seeds / CloseTo wrappers off a parameter type, recording what they ask for. */
function unwrapConstraints(node: ts.TypeNode, reporter: Reporter, imports: Map<string, string>, out: Constraints): ts.TypeNode {
  const name = typesolName(node, imports);
  const args = (node as ts.TypeReferenceNode).typeArguments ?? [];
  // One of the program's errors in a type position: `ErrorCode.NotOwner` (Anchor's `@ ErrorCode.NotOwner`).
  const customError = (key: string, t: ts.TypeNode | undefined) => {
    if (!t || t.kind === ts.SyntaxKind.NeverKeyword) return;
    const q = ts.isTypeReferenceNode(t) && ts.isQualifiedName(t.typeName) && ts.isIdentifier(t.typeName.left) ? t.typeName : undefined;
    if (!q || (t as ts.TypeReferenceNode).typeArguments) reporter.fail(t, "the error is a member of one of your error enums: ErrorCode.NotOwner");
    (out.errors ??= new Map()).set(key, { enumName: (q.left as ts.Identifier).text, member: q.right.text, node: t });
  };
  // Mut<T, ErrorCode.X>: Anchor's `mut @ ErrorCode.X`.
  if (name === "Mut") {
    if (args.length === 2) customError("mut", args[1]);
    return node;
  }
  if (!["HasOne", "TokenOf", "MintOf", "Seeds", "CloseTo", "Address", "Ata", "Owner", "Executable", "Dup", "Signed"].includes(name ?? "")) return node;
  const lit = (t: ts.TypeNode | undefined): string[] => {
    if (!t) return [];
    if (ts.isLiteralTypeNode(t) && ts.isStringLiteral(t.literal)) return [t.literal.text];
    if (ts.isUnionTypeNode(t)) return t.types.flatMap(lit);
    reporter.fail(t, "expected a string literal type");
  };
  if (name === "HasOne") {
    const fields = lit(args[1]);
    out.hasOne.push(...fields);
    for (const f of fields) customError(`hasOne:${f}`, args[2]);
  }
  // Anchor's `token::mint = m, token::authority = a` / `mint::authority = a, mint::freeze_authority = f` naming the
  // parameters: recorded as "field=param" (`never` leaves one out).
  if (name === "TokenOf" || name === "MintOf") {
    const [first, second] = name === "TokenOf" ? ["mint", "owner"] : ["mintAuthority", "freezeAuthority"];
    const one = (t: ts.TypeNode | undefined) => (t && t.kind !== ts.SyntaxKind.NeverKeyword ? lit(t)[0] : undefined);
    const p1 = one(args[1]);
    const p2 = one(args[2]);
    const p3 = one(args[3]);
    if (!p1 && !p2 && !p3) reporter.fail(node, `${name}<…> names at least one parameter`);
    if (p1) out.hasOne.push(`${first}=${p1}`);
    if (p2) out.hasOne.push(`${second}=${p2}`);
    if (p3) out.hasOne.push(`tokenProgram=${p3}`);
  }
  if (name === "CloseTo") out.closeTo = lit(args[1])[0];
  if (name === "Owner") {
    const text = lit(args[1])[0];
    const bytes = text === undefined ? undefined : decodeAddress(text);
    if (!bytes) reporter.fail(args[1] ?? node, `Owner<…, "base58">: "${text}" is not a valid base58 Solana address`);
    out.owner = { base58: text!, bytes: [...bytes] };
    customError("owner", args[2]);
  }
  if (name === "Executable") out.executable = true;
  if (name === "Dup") out.dup = true;
  if (name === "Signed") {
    out.signed = true;
    customError("signer", args[1]);
  }
  if (name === "Address") {
    const text = lit(args[1])[0];
    const bytes = text === undefined ? undefined : decodeAddress(text);
    if (!bytes) reporter.fail(args[1] ?? node, `Address<…, "base58">: "${text}" is not a valid base58 Solana address`);
    out.address = { base58: text!, bytes: [...bytes] };
    customError("address", args[2]);
  }
  if (name === "Ata") {
    const [owner] = lit(args[1]);
    const [mint] = lit(args[2]);
    if (!owner || !mint) reporter.fail(node, 'Ata<TokenAccount, "ownerParam", "mintParam">');
    out.ata = { owner, mint };
  }
  if (name === "Seeds") {
    const tuple = args[1];
    if (!tuple || !ts.isTupleTypeNode(tuple)) reporter.fail(node, 'Seeds<Account, ["seed", "owner"], "bump"> needs a tuple of string literals');
    const names = tuple.elements.flatMap((e) => lit(e as ts.TypeNode));
    // `never` or "" means no bump field (e.g. to name a program in the fourth slot).
    const bump = args[2] && args[2].kind !== ts.SyntaxKind.NeverKeyword ? lit(args[2])[0] || undefined : undefined;
    const program = args[3] ? lit(args[3])[0] : undefined;
    if (program && !program.startsWith("@") && !decodeAddress(program))
      reporter.fail(args[3], `Seeds program: "${program}" is neither "@param" nor a base58 address`);
    // The same limits as a seed list in code: a stored bump ends the list, a canonical one the derivation adds.
    if (bump !== undefined && names.length + 1 > MAX_SEEDS) reporter.fail(tuple, `at most ${MAX_SEEDS} seeds, the bump included (Solana's limit)`);
    if (bump === undefined && names.length > MAX_SEEDS - 1)
      reporter.fail(tuple, `at most ${MAX_SEEDS - 1} seeds: the bump the derivation adds makes ${MAX_SEEDS}, Solana's limit`);
    out.seeds = { names, bump, program };
  }
  if (!args[0]) reporter.fail(node, `${name}<…> wraps an account type`);
  return unwrapConstraints(args[0], reporter, imports, out);
}

/** Solana: an account grows at most this many bytes per instruction. */
const MAX_PERMITTED_DATA_INCREASE = 10_240;

function resolveAccountKind(node: ts.TypeNode, reporter: Reporter, imports: Map<string, string>, structs: Map<string, StructDef>): ParamKind {
  if (mentionsBroken(node)) reporter.bail();
  const outer = typesolName(node, imports);
  const ref = node as ts.TypeReferenceNode;
  const inner = (): ts.TypeNode => {
    if (ref.typeArguments?.length !== 1) reporter.fail(node, `${outer}<...> takes exactly one type argument`);
    return ref.typeArguments[0];
  };
  const structOf = (t: ts.TypeNode): StructDef | undefined => {
    const s = ts.isTypeReferenceNode(t) && ts.isIdentifier(t.typeName) ? structs.get(t.typeName.text) : undefined;
    if (s && s.size === undefined) reporter.fail(t, `${s.name} has a variable-length string field and cannot be account data; use FixedString<N>`);
    if (s?.bigVec)
      reporter.fail(
        t,
        `${s.name} ends in a BigVec, which is a native program's zero-copy list: take the account as AccountInfo (or a remaining account) and read it with loadRaw<${s.name}> / loadRawMut<${s.name}>`,
      );
    if (s) checkAccountMembers(s, t, reporter);
    return s;
  };

  switch (outer) {
    case "Signer":
      return { kind: "signer", mut: false };
    case "AccountInfo":
    // Any account (helpers that accept every kind, e.g. generated CPI helpers).
    case "AccountMeta":
      return { kind: "info", mut: false };
    case "SystemAccount":
      return { kind: "info", mut: false, systemOwned: true };
    case "TokenAccount":
      return { kind: "token", mut: false };
    case "Mint":
      return { kind: "mint", mut: false };
    case "SystemProgram":
      return { kind: "system" };
    case "InstructionsSysvar":
      return { kind: "instructionsSysvar" };
    case "PythPriceUpdate":
      return { kind: "pyth" };
    case "ProgramData":
      return { kind: "programData" };
    case "EventAuthority":
      return { kind: "eventAuthority" };
    case "MplCoreProgram":
      return { kind: "coreProgram" };
    case "BubblegumProgram":
      return { kind: "bubblegumProgram" };
    case "SelfProgram":
      return { kind: "selfProgram" };
    case "AssociatedTokenProgram":
      return { kind: "ataProgram" };
    case "MemoProgram":
      return { kind: "memoProgram" };
    case "StakeProgram":
      return { kind: "stakeProgram" };
    case "SlotHashesSysvar":
      return { kind: "slotHashes" };
    case "StakeHistorySysvar":
      return { kind: "stakeHistory" };
    case "TokenMetadataProgram":
      return { kind: "metadataProgram" };
    case "SwitchboardRandomness": {
      const arg = ref.typeArguments?.[0];
      const cluster = arg && ts.isLiteralTypeNode(arg) && ts.isStringLiteral(arg.literal) ? arg.literal.text : "mainnet";
      if (cluster !== "mainnet" && cluster !== "devnet") reporter.fail(node, 'SwitchboardRandomness<"mainnet" | "devnet">');
      return { kind: "sbRandomness", devnet: cluster === "devnet" };
    }
    case "SwitchboardFeed": {
      const arg = ref.typeArguments?.[0];
      const cluster = arg && ts.isLiteralTypeNode(arg) && ts.isStringLiteral(arg.literal) ? arg.literal.text : "mainnet";
      if (cluster !== "mainnet" && cluster !== "devnet") reporter.fail(node, 'SwitchboardFeed<"mainnet" | "devnet">');
      return { kind: "switchboard", devnet: cluster === "devnet" };
    }
    case "TokenProgram":
      return { kind: "tokenProgram", flavor: "token" };
    case "Token2022Program":
      return { kind: "tokenProgram", flavor: "token2022" };
    case "TokenInterface":
      return { kind: "tokenProgram", flavor: "tokenInterface" };
    case "UncheckedProgram":
      return { kind: "program" };
    case "Program": {
      const arg = ref.typeArguments?.[0];
      if (!arg || !ts.isLiteralTypeNode(arg) || !ts.isStringLiteral(arg.literal))
        reporter.fail(node, 'pin the program address: Program<"Address...">, or use UncheckedProgram and check .key yourself');
      const bytes = decodeAddress(arg.literal.text);
      if (!bytes) reporter.fail(arg, `"${arg.literal.text}" is not a valid base58 Solana address`);
      return { kind: "program", address: { base58: arg.literal.text, bytes: [...bytes] } };
    }
    case "Account": {
      const s = structOf(inner());
      if (!s) reporter.fail(node, "Account<T> needs a struct declared in this program");
      return { kind: "account", struct: s, mut: false };
    }
    case "Init": {
      if (typesolName(inner(), imports) === "TokenAccount") return { kind: "token", mut: true, init: "create" };
      if (typesolName(inner(), imports) === "Mint") return { kind: "mint", mut: true, init: "create" };
      const s = structOf(inner());
      if (!s) reporter.fail(node, "Init<T> needs a struct declared in this program, TokenAccount or Mint");
      if (s.size! + 8 > MAX_CPI_ALLOCATION)
        reporter.fail(
          node,
          `${s.name} needs ${s.size! + 8} bytes but a program can create at most ${MAX_CPI_ALLOCATION} through Init<T>; have the client allocate it and take it as Zeroed<${s.name}>`,
        );
      return { kind: "init", struct: s };
    }
    case "InitIfNeeded": {
      if (typesolName(inner(), imports) === "TokenAccount") return { kind: "token", mut: true, init: "ifNeeded" };
      if (typesolName(inner(), imports) === "Mint") return { kind: "mint", mut: true, init: "ifNeeded" };
      const s = structOf(inner());
      if (!s) reporter.fail(node, "InitIfNeeded<T> needs a struct declared in this program");
      if (s.size! + 8 > MAX_CPI_ALLOCATION) reporter.fail(node, `${s.name} is too large to create in a program; use Zeroed<${s.name}>`);
      return { kind: "initIfNeeded", struct: s };
    }
    case "Migrate": {
      const [fromNode, toNode] = ref.typeArguments ?? [];
      const from = fromNode && structOf(fromNode);
      const to = toNode && structOf(toNode);
      if (!from || !to || ref.typeArguments!.length !== 2) reporter.fail(node, "Migrate<From, To> takes two account structs declared in this program");
      for (const s of [from, to]) {
        if (s.vec) reporter.fail(node, `${s.name} has a growable Vec; Migrate<From, To> takes fixed-size structs`);
        if (s.layout === "borsh") reporter.fail(node, `${s.name} is @layout borsh; Migrate<From, To> takes fixed layouts`);
      }
      if (from.accountDiscriminator.join() === to.accountDiscriminator.join())
        reporter.fail(
          node,
          `${from.name} and ${to.name} have the same discriminator: give the new struct another name (or the old one /** @discriminator account:<OldName> */)`,
        );
      if (to.size! - from.size! > MAX_PERMITTED_DATA_INCREASE)
        reporter.fail(node, `${to.name} is more than 10 KiB larger than ${from.name}; an account grows at most 10 KiB per instruction`);
      return { kind: "migrate", from, to };
    }
    case "Zeroed": {
      const s = structOf(inner());
      if (!s) reporter.fail(node, "Zeroed<T> needs a struct declared in this program");
      if (s.vec) reporter.fail(node, `${s.name} has a growable Vec; Zeroed<T> is for fixed-size accounts (or @layout borsh with FixedVec)`);
      return { kind: "zeroed", struct: s };
    }
    case "Mut": {
      // Mut<T, ErrorCode.X>: the error is recorded with the constraints.
      const t = ref.typeArguments?.length === 2 ? ref.typeArguments[0] : inner();
      const s = structOf(t);
      if (s) return { kind: "account", struct: s, mut: true };
      const innerName = typesolName(t, imports);
      if (innerName === "Signer") return { kind: "signer", mut: true };
      if (innerName === "AccountInfo" || innerName === "AccountMeta") return { kind: "info", mut: true };
      if (innerName === "SystemAccount") return { kind: "info", mut: true, systemOwned: true };
      if (innerName === "TokenAccount") return { kind: "token", mut: true };
      if (innerName === "Mint") return { kind: "mint", mut: true };
      reporter.fail(t, "Mut<T> takes a struct, Signer, AccountInfo, TokenAccount or Mint");
    }
  }
  const bare = ts.isTypeReferenceNode(node) && ts.isIdentifier(node.typeName) ? structs.get(node.typeName.text) : undefined;
  if (bare?.bigVec)
    reporter.fail(
      node,
      `${bare.name} ends in a BigVec, so it is account data, not an argument: read it with loadRaw<${bare.name}> / loadRawMut<${bare.name}> from an AccountInfo or a remaining account`,
    );
  if (typesolName(node, imports) === "BigVec")
    reporter.fail(node, "BigVec<T> is the last field of a native account's struct (read with loadRaw), not an argument; a list argument is a Vec<T>");
  if (typesolName(node, imports) === "Inout")
    reporter.fail(
      node,
      "Inout<T> is for helper parameters (a place of the caller's the helper may change); an instruction takes struct arguments by value and accounts as Mut<T>",
    );
  reporter.fail(
    node,
    unsupportedTypeForm(node, imports) ??
      "parameter type must be an integer, boolean, Pubkey, string, or an account type (Signer, Account<T>, Mut<T>, Init<T>, AccountInfo, TokenAccount, Mint, SystemProgram, TokenProgram, Token2022Program, TokenInterface, Program<...>)",
  );
}

export { isScalar };
