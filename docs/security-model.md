# Security model

What a program compiled by TypeSOL can rely on, who is trusted, and what is left to the program's author. This is the
specification the tests check and an audit measures the compiler against; [audit.md](audit.md) is the package for
auditors, [SECURITY.md](../SECURITY.md) how to report a problem.

## Trust

| Party | Trusted for |
| --- | --- |
| The program's author | the program's logic: what it allows, to whom, for how much |
| TypeSOL (this repository) | that the binary does what the source and these guarantees say, and nothing an attacker can steer beyond it |
| The toolchain | the TypeScript compiler API (parsing, types), Agave platform-tools (clang, lld), Node.js. The guarantees are tested with one platform-tools release (v1.52, from Agave 3.1.10); a build with another warns, or fails with `--toolchain-strict`, and `<name>.build.json` records which one built a binary and on which host. The compiler builtins (128-bit multiplication, division and shifts, signed 64-bit division) are TypeSOL's own (`runtime/typesol_builtins.c`), compiled with the program; nothing is linked from platform-tools' Rust libraries, whose layout differed by host package, so from 0.45.0 on the programs measured build to the same bytes on macOS arm64, Linux arm64 and Linux x86_64 ([stability.md](stability.md#what-builds-the-same-bytes-where): measured with 0.45.0 over the 76 programs then in the sources for SBPF v0, 14 for v1 and v2). `--docker` builds pin the whole environment in one linux/amd64 container whose inputs are checked by digest, checksum and integrity (base images, release files, the TypeSOL tarball and every npm dependency) |
| The Solana runtime | account ownership and signer flags as passed, the loader's account serialization, CPI privilege rules, sysvars |

Everything a transaction carries is attacker-controlled: the instruction data, which accounts are passed in which
slots (any account, repeated or not), the flags the runtime then enforces, the data of accounts the program does not
own, remaining accounts, and what another program returns or writes.

## Guarantees

Each holds for every instruction of every program the compiler accepts. A break of any of them is a security bug
(SECURITY.md).

### Before the body runs

1. **Account count.** Fewer accounts than parameters fail (3005); more than the program takes (32, or its `MAX_ACCOUNTS`) fail before parsing (5113).
2. **Account types.** Each parameter is checked for what its type says: `Signer` signed (3010); `Mut<…>` writable
   (2000); a program account (`Account<T>`, `Mut<T>`) initialized (3012), owned by this program (3007), at least
   `T`'s size (3003) and with `T`'s discriminator (3002), checked in that order; a `TokenAccount` / `Mint` an
   initialized account of that kind of SPL Token or Token-2022 (3012 for an empty system account (never created, or closed), 3007 for an account of another program, 3003 for a token program's account that is not an initialized token account (or mint) of its length); program parameters at their fixed address and executable
   (3008 / 3009); `SystemAccount` owned by the System Program (3011); `Zeroed<T>` owned, all-zero discriminator and
   rent-exempt.
3. **No aliasing.** Two writable parameters are never the same account (2040), whatever slots the transaction uses,
   unless the program marks one `Dup<…>`, and then only for accounts read and written in place (see below).
4. **Arguments.** Every argument is length-checked before it is read; strings are valid UTF-8; booleans, enums and
   options have valid tags (102).
5. **Constraints.** `Seeds` (2006, with the stored or the canonical bump), `Ata` (2015 / 2009 / 2014), `HasOne`
   (2001), `Owner` (2004), `Executable` (2007), `Address` (2012), `TokenOf` / `MintOf` (2014–2017, 2021, 2022) hold
   before the body, per account in Anchor's order ([errors.md](errors.md#which-error-a-transaction-gets)). A
   constraint naming an optional account is refused at compile time, so leaving the account out cannot skip it.

### While it runs

6. **Arithmetic.** Every `+ - * / % **`, compound assignment, `++` / `--`, unary minus, shift and cast is checked:
   overflow and lost bits fail (5100), division by zero fails (5101), a cast out of range fails (4102). There is no
   unchecked integer operation in the language.
7. **Bounds.** Every index into an array, Vec, FixedVec or remaining-account list is checked (5104); a
   growable Vec's stored length is checked against the account's size before it is used (3003).
8. **Account creation.** `create` / `createIfNeeded` is a top-level statement, and the account cannot be read or
   written before it (compile error). Creation refuses an account that already exists (the System Program's
   own error, custom 0; `initAccount<T>` over an account already holding a T is 3000), and an address someone
   pre-funded still gets created. `createIfNeeded` on an existing account re-derives the canonical PDA and checks
   owner, discriminator and size (token accounts: mint and owner; mints: decimals, authorities and the extensions it
   names). A `Migrate<From, To>` account is checked as an existing `From`; `migrate(…)` is a top-level statement every
   path reaches, builds the new value before rewriting the bytes, and nothing reads the old data after it (compile
   errors).
9. **Writes through references.** A place is never written after the code that computes its value may have moved it:
   replacing or resizing what a live reference points into is a compile error, as is writing a Vec element with a
   right side that may resize the Vec. A helper given a writable struct account may replace anything in it, however
   the account is named at the call (a parameter, an account group's field, a struct loaded with `loadAccountMut`): a
   reference into it read after the call is a compile error. Data that moves (a Vec of the account resized, so the
   Vecs after it shift, or a helper given the account) moves under every name of the account: a reference made
   through another parameter that may be the same account (a `Dup<…>` pair, a read-only and a writable account of one
   type, a struct loaded with `loadAccount` / `loadAccountMut`) is held to the same rule. A helper that can write gets its Pubkey, Option and
   string arguments as they were at the call (a copy unless nothing it is given reaches them), and a closed account
   is not used after `close()` (compile error).
10. **Remaining accounts.** Writing one (`.lamports`, `loadAccountMut`) checks it is writable (3006) and not another
    account of the instruction (2040); `loadAccountMut` loads a given account once per instruction (2040);
    `loadAccount<T>` checks owner, discriminator and size, and validates the data as instruction arguments are.
11. **Growth.** An account grows by at most 10 KiB per instruction (3016), counted from its length when the
    instruction started, the payer is a `Mut<Signer>`, new bytes are zero and the new rent is paid; shrinking keeps
    the lamports in the account.
12. **CPIs.** A program signs only for its own PDAs (the runtime enforces it; the seeds are those written in the
    source, with the values they had where the list was written, also for a named list or one given to a helper; a
    wrapper's arguments are evaluated left to right, as JS evaluates them, the seeds after the arguments before
    them). Token-2022 and SPL Token instruction data is laid out as the program reads it (a `COption` key that is
    None is one byte). `invoke` marks an account writable or signer only when the parameter is `Mut` / `Signer` or the program
    signs for it; remaining accounts keep the flags they were passed with, or are checked for the role requested.
    `invokeInstruction` is the exception by design: its program, account flags and data come from values (stored in
    account data or passed in), so the compiler cannot check them; the runtime does, refusing any account the
    transaction did not pass that way and any signer the program's seeds do not cover. Only programs that store
    instructions to run (a multisig, a DAO) need it; review who can write those values.
    Return data is read only from the program named, at the expected size (5106).
13. **Events.** `emitCpi` is accepted only from this program's event-authority PDA, signed (2002). Under
    `EVENT_AUTHORITY_CHECK = "address"` (0.48.0) the event authority is checked by address among the constraints
    (2012) instead, and the self-program account is not checked at all: an instruction that emits fails in the runtime
    (MissingAccount) when this program is not among its accounts, as Anchor 1.x's does.

### When it ends

14. **Closing.** A `CloseTo<…>` or `close(…)` account has its lamports moved to the destination, its data zeroed and
    its owner reset to the System Program on every successful return, so it cannot be revived as the same account.
15. **No silent success.** Every failed check returns its error code and the transaction fails: no code path continues
    or returns success after a failed check or CPI.

## Left to the author

- **Logic.** Who may call what, limits, prices, fees. TypeSOL checks what the types and constraints say, nothing more.
- **`AccountInfo` / `UncheckedProgram`.** Unchecked by design, as in Anchor: check what you rely on.
- **`requirePda(account, seeds, bump)`.** Any valid bump passes (Anchor's `bump = expr`). Use a stored bump, never one
  from the arguments.
- **`Dup<…>`.** A parameter marked `Dup` may be the same account as another writable one. Reads see every write
  (both are the same bytes), so a value read before a write through the other slot is stale: read, then write. (A
  reference held across a resize through the other slot is a compile error, guarantee 9.)
- **`NATIVE_ACCOUNT_WRITES`.** A program that declares it gives up the up-front writability check and the
  one-view-per-account refusal for `loadRawMut`, `storeBorsh` and BigVec writes, as a native program has neither: the
  runtime still refuses a changed read-only account, but two loads of one account alias each other. Make the
  original's address and type checks before loading.
- **Instruction introspection.** The Instructions sysvar holds what the transaction's author put there. Require things
  of the transaction with it (that a repay instruction follows), never treat it as proof of who did what.
- **Oracles.** `pythPrice` checks the owner and account type, full verification, the feed id, the age and (when
  passed) the exponent; the raw `update.*` fields are unchecked. `switchboardValue` checks the owner, the account
  type, the expected feed, the sample count (`minSamples`, default 1) and staleness, measured in slots from the
  feed's `result.slot`. Neither checks, and both leave to the author:
  - the price's sign and zero: a negative or zero price is returned as it is;
  - the confidence: Pyth's `conf` and Switchboard's spread of samples are not compared with anything;
  - a publish time (Pyth) or result slot (Switchboard) in the future: it counts as fresh;
  - rounding: `switchboardValue` scales the 18-decimal result to `decimals` rounding toward zero, and a price scaled
    by its exponent in the program rounds as that code does.
- **`merkleVerify`.** Leaves and inner nodes hash alike: build leaves as `keccak256(keccak256(data))` in the program.
- **Existing accounts in `createIfNeeded`.** An existing token account's delegate and close authority, and a mint's
  extensions the call does not name, are not checked (as in Anchor).
- **Seeds of variable length.** Two adjacent string seeds can collide (`"ab" + "c"` and `"a" + "bc"`), as in Anchor.

## Where TypeSOL is stricter than Anchor

- Any two writable parameters naming one account are refused unless one is `Dup<…>` (Anchor compares only program
  and token accounts, and `dup` lifts that).
- Arithmetic overflow returns an error code (5100) in every build; Anchor aborts the program, and only when
  overflow checks are enabled.

## Review of 0.44.0 (2026-11-11)

A second internal review, of 0.44.0, found guarantees 9 and 12 and the token wrappers' instruction data broken in the
cases listed in [audit.md](audit.md#0440-2026-11-11); they are fixed in 0.44.1. Of the 76 programs of the 0.44.0
sources, 74 build to the same binary with 0.44.1 and 2 to another (mint-close-authority and allow-block-list-token);
none is refused. A program was exposed only if it uses the construct a defect names:

- `mint.create` / `createIfNeeded` with `transferFee` whose config or withdraw authority is `null` or a run-time None
  (the mint got another fee and no withdraw authority: check the mint), or extensions adding up to 355 bytes (the
  call always failed);
- a `Dup<…>` pair, a read-only and a writable account of one struct type, or a struct loaded with `loadAccount` /
  `loadAccountMut`, with a reference made through one held across a push, pop or clear (or a helper given the
  account) through the other, when the transaction passes one account for both;
- a token or Stake wrapper call with signer seeds and an argument that runs code (a helper call, an assignment) whose
  effects the seeds, the amount or a metadata string read;
- `updateExtraAccountMetas` after the account was already grown in the same instruction.

A program that uses none of them was not exposed to these defects; rebuilding it with 0.44.1 gives the same binary.

## Review of 0.43.0 (2026-11-11)

An internal review of 0.43.0 found that some of the guarantees above did not hold in every case; the defects are
listed in [audit.md](audit.md#0430-2026-11-11) and fixed in 0.44.0. Programs built with 0.43.0 or
earlier should be rebuilt with it and redeployed: the fixes change the binary of programs that have a helper
taking a Pubkey, Option, string or u256, exposed or not (35 of the 76 programs of the 0.43.0 sources build to the same
binary, 41 to another).

The defect that can break an authorization check is the first: a Pubkey, Option, string or u256 argument of a
helper was not a copy. A program was exposed where all of these hold:

- a helper takes a parameter of one of those types and also an account it writes (or remaining accounts, or an
  `Inout` place);
- a call passes that parameter a field of the same account (`rotate(v, v.admin, caller)`), or a value stored in it;
- the helper reads the parameter after writing the field (`v.admin = v.pending`, then a check on `admin`): it read
  the new value;
- the helper was not inlined. A `/** @noinline */` helper never is; for the others it was clang's choice, which the
  source does not show, so count every such call as exposed.

Each of the other defects needs the construct it names: a seed list bound to a name, given to a helper or written
beside an argument with side effects; a reference held across a helper that is given an account-group field or a
loaded account; Borsh input with an Option of a struct that holds an Option (a bounded read past the input, no
write); a closure or callback that changes a local read before it; a string viewing an `Inout` place; `close()` into
the account itself, `Dup<…>` on a closed account, or an account used after `close()`. A program without them was not
exposed to them.

## Status

The compiler and runtime have had internal security reviews, the latest of 0.44.0 (above); its findings are fixed in
0.44.1. It was an internal review, not an independent audit; it covered the token, Token-2022, Metaplex and Stake
wrappers, the oracles and SBPF v1/v2 builds of the examples that the review of 0.43.0 left out, but not the Metaplex
wrappers for unusual argument shapes beyond reading them, the large ports on SBPF v1/v2, or Windows. 0.45.0 to 0.51.0
have had no security review. They add, among others, `runtime/typesol_builtins.c` (the
compiler builtins as TypeSOL's own C, 0.45.0), `transferCheckedWithHook`, `EVENT_AUTHORITY_CHECK` and the reads of
processed sibling instructions (0.48.0), `zeroData`, `log64`,
`PANIC_STYLE = "solana-1.18"`, `executable` on remaining accounts and lamport writes on remaining accounts under
`NATIVE_ACCOUNT_WRITES` (0.49.0), `copyData`, `getReturnData()`, `PANIC_STYLE = "pinocchio"` and whole values
copied and zeroed by the memory syscalls (0.50.0), and the base58 text of keys from a table, derivations without
the run-time seed-limit check, object-type structs, `extends`, struct spreads, labels, logical assignment and the
stack layout the build chooses for a program that does not fit (0.51.0). There has been no external audit: see [audit.md](audit.md).
