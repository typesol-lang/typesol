/*
 * TypeSOL runtime support for generated programs.
 *
 * Every generated program includes this header. It holds the error codes, the
 * account checks the compiler emits by default, and thin wrappers over the
 * System / SPL Token CPIs and sysvars the language exposes.
 */
#pragma once
#include <solana_sdk.h>

/*
 * ---- Error codes (returned as Custom(n)) --------------------------------
 * Where Anchor has a framework error with the same meaning, TypeSOL uses Anchor's number, so Anchor and
 * Codama clients name failures correctly. TypeSOL-only conditions live in 5100-5199, which Anchor leaves
 * unused. User errors start at 6000 as in Anchor.
 */
#define TS_ERR_INSTRUCTION_MISSING 100     /* InstructionMissing */
#define TS_ERR_INSTRUCTION_NOT_FOUND 101   /* InstructionFallbackNotFound */
#define TS_ERR_INSTRUCTION_DATA 102        /* InstructionDidNotDeserialize */
#define TS_ERR_NOT_WRITABLE 3006           /* AccountNotMutable */
#define TS_ERR_CONSTRAINT_MUT 2000         /* ConstraintMut */
#define TS_ERR_CONSTRAINT 2001             /* ConstraintHasOne */
#define TS_ERR_NOT_RENT_EXEMPT 2005        /* ConstraintRentExempt */
#define TS_ERR_CONSTRAINT_SIGNER 2002      /* ConstraintSigner */
#define TS_ERR_CONSTRAINT_OWNER 2004       /* ConstraintOwner */
#define TS_ERR_SEEDS 2006                  /* ConstraintSeeds */
#define TS_ERR_CONSTRAINT_EXECUTABLE 2007  /* ConstraintExecutable */
#define TS_ERR_ASSOCIATED 2009             /* ConstraintAssociated */
#define TS_ERR_ADDRESS 2012                /* ConstraintAddress */
#define TS_ERR_CONSTRAINT_ZERO 2013        /* ConstraintZero */
#define TS_ERR_TOKEN_MINT 2014             /* ConstraintTokenMint */
#define TS_ERR_TOKEN_OWNER 2015            /* ConstraintTokenOwner */
#define TS_ERR_MINT_AUTHORITY 2016         /* ConstraintMintMintAuthority */
#define TS_ERR_FREEZE_AUTHORITY 2017       /* ConstraintMintFreezeAuthority */
#define TS_ERR_MINT_DECIMALS 2018          /* ConstraintMintDecimals */
#define TS_ERR_TOKEN_TOKEN_PROGRAM 2021    /* ConstraintTokenTokenProgram */
#define TS_ERR_MINT_TOKEN_PROGRAM 2022     /* ConstraintMintTokenProgram */
#define TS_ERR_DUPLICATE_MUT 2040          /* ConstraintDuplicateMutableAccount */
#define TS_ERR_ALREADY_INITIALIZED 3000    /* AccountDiscriminatorAlreadySet */
#define TS_ERR_INIT_PAYER 4101             /* TryingToInitPayerAsProgramAccount */
#define TS_ERR_DISC_NOT_FOUND 3001         /* AccountDiscriminatorNotFound */
#define TS_ERR_DISCRIMINATOR 3002          /* AccountDiscriminatorMismatch */
#define TS_ERR_ACCOUNT_TOO_SMALL 3003      /* AccountDidNotDeserialize */
#define TS_ERR_DID_NOT_SERIALIZE 3004      /* AccountDidNotSerialize */
#define TS_ERR_TOKEN_ACCOUNT 3003          /* AccountDidNotDeserialize (not an initialized token account) */
#define TS_ERR_MINT 3003                   /* AccountDidNotDeserialize (not an initialized mint) */
#define TS_ERR_NOT_ENOUGH_ACCOUNTS 3005    /* AccountNotEnoughKeys */
#define TS_ERR_WRONG_OWNER 3007            /* AccountOwnedByWrongProgram */
#define TS_ERR_WRONG_PROGRAM 3008          /* InvalidProgramId */
#define TS_ERR_NOT_EXECUTABLE 3009         /* InvalidProgramExecutable */
#define TS_ERR_NOT_SIGNER 3010             /* AccountNotSigner */
#define TS_ERR_NOT_SYSTEM_OWNED 3011       /* AccountNotSystemOwned */
#define TS_ERR_NOT_INITIALIZED 3012        /* AccountNotInitialized */
#define TS_ERR_REALLOC 3016                /* AccountReallocExceedsLimit */
#define TS_ERR_CAST 4102                   /* InvalidNumericConversion */
#define TS_ERR_OVERFLOW 5100
#define TS_ERR_DIV_ZERO 5101
#define TS_ERR_SYSVAR 5103
#define TS_ERR_INDEX 5104
#define TS_ERR_STRING_TOO_LONG 5105
#define TS_ERR_RETURN_DATA 5106
#define TS_ERR_EVENT_TOO_LARGE 5107
#define TS_ERR_UNWRAP 5108
#define TS_ERR_HEAP 5110
#define TS_ERR_ORACLE 5111
#define TS_ERR_ENUM_VARIANT 5112
#define TS_ERR_TOO_MANY_ACCOUNTS 5113
#define TS_ERR_NO_RETURN 5114
#define TS_ERR_ACCOUNT_MISSING 5115

#ifdef TS_PANIC_ABORT
extern __attribute__((noreturn)) void abort(void); /* declared again with the other syscalls below */
#endif
/* Every failure logs through this one sol_log_ call: each syscall call site costs a 16-byte relocation in the binary. */
static __attribute__((noinline)) uint64_t ts_fail(uint64_t code, const char *msg, uint64_t len) {
  sol_log_(msg, len);
#ifdef TS_PANIC_ON_OVERFLOW
  /* PANIC_ON_OVERFLOW: arithmetic fails as a Rust `checked_*().unwrap()` does, with a panic (ProgramFailedToComplete). */
#ifdef TS_PANIC_ABORT
  /* PANIC_STYLE "solana-1.14" or "solana-1.18" (with PANIC_ON_OVERFLOW): a panic ends in the abort syscall ("SBF
   * program panicked"), as those solana_program panic handlers' do. */
  if (code == TS_ERR_OVERFLOW || code == TS_ERR_DIV_ZERO) abort();
#else
  if (code == TS_ERR_OVERFLOW || code == TS_ERR_DIV_ZERO) sol_panic_("", 0, 0, 0);
#endif
#endif
#ifdef TS_CUSTOM_ZERO
  /* An error with code 0 (a native program's first error) is returned as solana_program returns
   * ProgramError::Custom(0): the built-in CUSTOM_ZERO, since 0 itself means success. */
  if (code == 0) return (uint64_t)1 << 32;
#endif
  return code;
}
#define TS_FAIL(code, msg) return ts_fail((code), (msg), sol_strlen(msg))
/* require(condition, code) with a code computed at run time: 0 would read as success, so it fails as an overflow. */
static __attribute__((noinline, unused)) uint64_t ts_fail_code(uint32_t code, const char *msg) {
  return ts_fail(code ? code : TS_ERR_OVERFLOW, msg, sol_strlen(msg));
}

/* A failure that logs nothing (`const ERROR_LOG_PREFIX = null` / `PROGRAM_ERROR_LOG_PREFIX = null`): the code ts_fail
 * would return, as a native program returns an error its own checks already explained (or never explain). */
static inline __attribute__((always_inline, unused)) uint64_t ts_fail_quiet(uint64_t code) {
#ifdef TS_PANIC_ON_OVERFLOW
#ifdef TS_PANIC_ABORT
  if (code == TS_ERR_OVERFLOW || code == TS_ERR_DIV_ZERO) abort();
#else
  if (code == TS_ERR_OVERFLOW || code == TS_ERR_DIV_ZERO) sol_panic_("", 0, 0, 0);
#endif
#endif
#ifdef TS_CUSTOM_ZERO
  if (code == 0) return (uint64_t)1 << 32;
#endif
  return code;
}
/* ts_fail_code's quiet form: a code computed at run time, 0 failing as an overflow. */
static inline __attribute__((always_inline, unused)) uint64_t ts_fail_code_quiet(uint32_t code) { return ts_fail_quiet(code ? code : TS_ERR_OVERFLOW); }

#define TS_TRY(expr)                 \
  do {                               \
    uint64_t ts_r_ = (expr);         \
    if (ts_r_ != SUCCESS) return ts_r_; \
  } while (0)

/*
 * ---- Word-wise memory helpers --------------------------------------------
 * The SDK's sol_memcmp / sol_memcpy / sol_memset and SolPubkey_same walk one byte per iteration (about 11
 * instructions, so 11 CU, per byte). SBF loads and stores may be unaligned, so these move 8 bytes per instruction
 * through a 1-byte-aligned type (clang then emits plain ldxdw/stxdw even where it cannot prove alignment, e.g. the
 * program id, which follows the variable-length instruction data). Constant sizes unroll completely.
 */
typedef uint64_t __attribute__((aligned(1), may_alias)) ts_u64_unaligned;
static inline __attribute__((always_inline)) uint64_t ts_ld64(const void *p) { return *(const ts_u64_unaligned *)p; }
static inline __attribute__((always_inline)) void ts_st64(void *p, uint64_t v) { *(ts_u64_unaligned *)p = v; }
typedef uint32_t __attribute__((aligned(1), may_alias)) ts_u32_unaligned;

/* Byte-for-byte equality (only equality: lexicographic order is ts_bytes_cmp). */
static inline __attribute__((always_inline)) bool ts_mem_eq(const void *a, const void *b, uint64_t n) {
  const uint8_t *x = (const uint8_t *)a, *y = (const uint8_t *)b;
  for (; n >= 8; n -= 8, x += 8, y += 8)
    if (ts_ld64(x) != ts_ld64(y)) return false;
  for (; n; n--, x++, y++)
    if (*x != *y) return false;
  return true;
}

/* Forward copy of non-overlapping bytes (every caller copies between distinct places or onto itself). */
static inline __attribute__((always_inline)) void ts_memcpy(void *dst, const void *src, uint64_t n) {
  uint8_t *d = (uint8_t *)dst;
  const uint8_t *s = (const uint8_t *)src;
  for (; n >= 8; n -= 8, d += 8, s += 8) ts_st64(d, ts_ld64(s));
  for (; n; n--) *d++ = *s++;
}

/* Copy that may overlap (a growable Vec's followers moving when it grows or shrinks): forward or backward as needed. */
static inline void ts_memmove(void *dst, const void *src, uint64_t n) {
  uint8_t *d = (uint8_t *)dst;
  const uint8_t *s = (const uint8_t *)src;
  if (d == s || n == 0) return;
  if (d < s) {
    ts_memcpy(d, s, n); /* forward: each 8-byte load happens before the store that could overlap it */
    return;
  }
  d += n;
  s += n;
  for (; n >= 8; n -= 8) {
    d -= 8;
    s -= 8;
    ts_st64(d, ts_ld64(s));
  }
  while (n--) *--d = *--s;
}

static inline __attribute__((always_inline)) void ts_memzero(void *dst, uint64_t n) {
  uint8_t *d = (uint8_t *)dst;
  for (; n >= 8; n -= 8, d += 8) ts_st64(d, 0);
  for (; n; n--) *d++ = 0;
}

/*
 * ---- Whole values and account data by the memory syscalls -----------------
 * sol_memmove_ and sol_memset_ cost max(10, n / 250) compute units, plus the call (its arguments and the call itself):
 * 16 CU for a copy and 14 for a zero-fill of up to 2,749 bytes, measured in LiteSVM (one more CU per 250 bytes past
 * that). The word loops above cost, measured in the same programs:
 *
 *   bytes                  16   64   80  128  192  256  392  400  424  512  576  600  726 1024 2048 4096
 *   copy, size known        6   22   26   38   54   70  104  405  429  515  581  605  560 1027 2051 4099
 *   zero, size known        3    9   11   17   25   33   50   53   56   65   75  378  366  642 1282 2562
 *   zero, run-time length  17   41   49   73  105  137    -    -  221  265    -    -  394  521 1033 2057
 *
 * (a length 1 to 7 bytes past a multiple of 8 adds up to 18 CU for the byte loop; the run-time row includes the
 * resize around it). Up to 392 bytes clang unrolls a copy of a known size into a load and a store per 8 bytes, and up
 * to 576 a zero-fill into a store per 8 bytes; past that it emits a loop (8 and 5 CU per 8 bytes).
 *
 * - Between places reached through pointers (account data, views, a helper's pointer parameters), which the optimizer
 *   must copy whole: TS_COPY from 80 bytes and TS_ZERO from 192, where the loop costs at least 10 CU more than the
 *   call (a call that needs a live value saved around it still costs less).
 * - Where a side is a local of the function (a struct literal built in a temporary, a helper's result, a local copy):
 *   TS_COPY_LOCAL / TS_MEMCPY from 400 bytes and TS_ZERO_LOCAL from 600, where clang emits a loop. Below that it
 *   unrolls them and drops the stores and loads nothing reads (the literal built in place, the fields nobody reads),
 *   which a call, opaque to it, would prevent: with 80 and 192 there, SPL Stake Pool's UpdateValidatorListBalance cost
 *   up to 2,825 CU more and Phoenix's instructions 7 to 98 more (measured).
 *
 * The sizes are known when compiling (a sizeof, a constant): the condition folds, so a program none of whose copies
 * reaches a threshold neither calls nor imports the syscalls, and its code is exactly what it was. TS_COPY and
 * TS_COPY_LOCAL are copies between two places of one type (TS_COPY's may overlap, through native views of one account
 * at different offsets: below the threshold ts_copy_value loads every byte before storing any; TS_COPY_LOCAL's cannot,
 * one side being a local: ts_copy), TS_MEMCPY any other whole-value copy. All call memmove, never
 * memcpy (which fails the transaction on overlapping ranges): it costs the same.
 *
 * ts_memzero_run (the bytes an account grows by) and TS_CLOSE (an account's data when it is closed) take a run-time
 * length, always a loop before. ts_memzero_run tests the length at run time: one CU more than before below
 * TS_ZERO_RUN_MIN. TS_CLOSE decides when compiling, from the smallest size the account's type allows.
 */
extern void sol_memmove_(void *dst, const void *src, uint64_t n);
extern void sol_memset_(void *dst, uint8_t c, uint64_t n);
#ifndef TS_COPY_SYSCALL_MIN
#define TS_COPY_SYSCALL_MIN 80
#endif
#ifndef TS_ZERO_SYSCALL_MIN
#define TS_ZERO_SYSCALL_MIN 192
#endif
#ifndef TS_LOCAL_COPY_SYSCALL_MIN
#define TS_LOCAL_COPY_SYSCALL_MIN 400
#endif
#ifndef TS_LOCAL_ZERO_SYSCALL_MIN
#define TS_LOCAL_ZERO_SYSCALL_MIN 600
#endif
#ifndef TS_ZERO_RUN_MIN
#define TS_ZERO_RUN_MIN 64
#endif
#define TS_COPY(dst, src, n) ((n) >= TS_COPY_SYSCALL_MIN ? sol_memmove_((dst), (src), (n)) : ts_copy_value((dst), (src), (n)))
#define TS_COPY_LOCAL(dst, src, n) \
  ((n) >= TS_LOCAL_COPY_SYSCALL_MIN ? sol_memmove_((dst), (src), (n)) : ts_copy((dst), (src), (n)))
#define TS_MEMCPY(dst, src, n) \
  ((n) >= TS_LOCAL_COPY_SYSCALL_MIN ? sol_memmove_((dst), (src), (n)) : ts_memcpy((dst), (src), (n)))
#define TS_ZERO(dst, n) ((n) >= TS_ZERO_SYSCALL_MIN ? sol_memset_((dst), 0, (n)) : ts_memzero((dst), (n)))
#define TS_ZERO_LOCAL(dst, n) ((n) >= TS_LOCAL_ZERO_SYSCALL_MIN ? sol_memset_((dst), 0, (n)) : ts_memzero((dst), (n)))
static inline __attribute__((always_inline)) void ts_memzero_run(void *dst, uint64_t n) {
  if (n >= TS_ZERO_RUN_MIN) sol_memset_(dst, 0, n);
  else ts_memzero(dst, n);
}

/*
 * Checked u64 addition and subtraction. Same results as __builtin_add/sub_overflow, but written as one compare
 * on the operands, which clang lowers to a single branch on SBF instead of materializing the carry flag.
 */
static inline __attribute__((always_inline)) bool ts_add_overflow_u64(uint64_t a, uint64_t b, uint64_t *out) {
  *out = a + b;
  return b > ~a;
}
static inline __attribute__((always_inline)) bool ts_sub_overflow_u64(uint64_t a, uint64_t b, uint64_t *out) {
  *out = a - b;
  return b > a;
}

/*
 * Checked u64 multiplication. __builtin_mul_overflow widens to 128 bits and calls __multi3 on SBF (tens of CU;
 * clang also rewrites a division-based test back into that call). When both factors fit in 32 bits the product
 * cannot overflow, so only larger factors pay for the full check.
 */
static inline __attribute__((always_inline)) bool ts_mul_overflow_u64(uint64_t a, uint64_t b, uint64_t *out) {
  if (((a | b) >> 32) == 0) {
    *out = a * b;
    return false;
  }
  return __builtin_mul_overflow(a, b, out);
}

/*
 * u128 arithmetic: the 128-bit library routines (__muloti4, __udivti3) cost hundreds of CU on SBF. Values that fit in
 * 64 bits (most amounts and rates) take the native 64-bit instructions instead; the results are the same.
 */
static inline __attribute__((always_inline)) bool ts_mul_overflow_u128(unsigned __int128 a, unsigned __int128 b, unsigned __int128 *out) {
  if (((a | b) >> 32) == 0) {
    const uint64_t product = (uint64_t)a * (uint64_t)b; /* both below 2^32: the product fits in 64 bits */
    *out = product;
    return false;
  }
  if (((a | b) >> 64) == 0) {
    *out = (unsigned __int128)(uint64_t)a * (uint64_t)b; /* below 2^128: cannot overflow */
    return false;
  }
  return __builtin_mul_overflow(a, b, out);
}
static inline __attribute__((always_inline)) unsigned __int128 ts_div_u128(unsigned __int128 a, unsigned __int128 b) {
  if (((a | b) >> 64) == 0) return (uint64_t)a / (uint64_t)b;
  return a / b;
}
static inline __attribute__((always_inline)) unsigned __int128 ts_rem_u128(unsigned __int128 a, unsigned __int128 b) {
  if (((a | b) >> 64) == 0) return (uint64_t)a % (uint64_t)b;
  return a % b;
}

/*
 * u256: a computation type (locals, helper parameters and results; never stored), for math such as concentrated
 * liquidity's sqrt-price formulas. Four little-endian 64-bit limbs. Additions, subtractions and comparisons work on
 * the 64-bit limbs; multiplication and division on 32-bit limbs with 64-bit products (SBF has no 128-bit instructions,
 * and the __int128 library routines cost hundreds of CU each). Division is Knuth's algorithm D, as Hacker's Delight
 * writes it (divmnu), also used for mulDiv's 512-bit intermediate.
 */
typedef struct {
  uint64_t w[4];
} TsU256;

static inline TsU256 ts_u256_lit(uint64_t a, uint64_t b, uint64_t c, uint64_t d) {
  TsU256 r = {{a, b, c, d}};
  return r;
}
static inline TsU256 ts_u256_from_u128(unsigned __int128 v) { return ts_u256_lit((uint64_t)v, (uint64_t)(v >> 64), 0, 0); }
static inline bool ts_u256_is_zero(TsU256 a) { return (a.w[0] | a.w[1] | a.w[2] | a.w[3]) == 0; }
static inline int ts_u256_cmp(TsU256 a, TsU256 b) {
  for (int i = 3; i >= 0; i--)
    if (a.w[i] != b.w[i]) return a.w[i] < b.w[i] ? -1 : 1;
  return 0;
}
/* Whether the value fits in `bits` (64 or 128) bits. */
static inline bool ts_u256_fits(TsU256 a, int bits) { return bits >= 128 ? (a.w[2] | a.w[3]) == 0 : (a.w[1] | a.w[2] | a.w[3]) == 0; }
static inline unsigned __int128 ts_u256_lo128(TsU256 a) { return ((unsigned __int128)a.w[1] << 64) | a.w[0]; }

static inline bool ts_u256_add(TsU256 a, TsU256 b, TsU256 *out) {
  uint64_t carry = 0;
  for (int i = 0; i < 4; i++) {
    uint64_t s = a.w[i] + b.w[i];
    uint64_t c1 = s < a.w[i];
    uint64_t s2 = s + carry;
    carry = c1 | (s2 < s);
    out->w[i] = s2;
  }
  return carry != 0;
}
static inline bool ts_u256_sub(TsU256 a, TsU256 b, TsU256 *out) {
  uint64_t borrow = 0;
  for (int i = 0; i < 4; i++) {
    uint64_t d = a.w[i] - b.w[i];
    uint64_t b1 = a.w[i] < b.w[i];
    uint64_t d2 = d - borrow;
    borrow = b1 | (d < borrow);
    out->w[i] = d2;
  }
  return borrow != 0;
}
static inline TsU256 ts_u256_bit(TsU256 a, TsU256 b, int op) {
  TsU256 r;
  for (int i = 0; i < 4; i++) r.w[i] = op == 0 ? a.w[i] & b.w[i] : op == 1 ? a.w[i] | b.w[i] : a.w[i] ^ b.w[i];
  return r;
}
static inline TsU256 ts_u256_shl(TsU256 a, uint64_t s) {
  TsU256 r = {{0, 0, 0, 0}};
  int limbs = (int)(s / 64), bits = (int)(s % 64);
  for (int i = 3; i >= limbs; i--) {
    r.w[i] = a.w[i - limbs] << bits;
    if (bits && i - limbs - 1 >= 0) r.w[i] |= a.w[i - limbs - 1] >> (64 - bits);
  }
  return r;
}
static inline TsU256 ts_u256_shr(TsU256 a, uint64_t s) {
  TsU256 r = {{0, 0, 0, 0}};
  int limbs = (int)(s / 64), bits = (int)(s % 64);
  for (int i = 0; i + limbs < 4; i++) {
    r.w[i] = a.w[i + limbs] >> bits;
    if (bits && i + limbs + 1 < 4) r.w[i] |= a.w[i + limbs + 1] << (64 - bits);
  }
  return r;
}

static inline void ts_u256_to32(TsU256 a, uint32_t *x) {
  for (int i = 0; i < 4; i++) {
    x[2 * i] = (uint32_t)a.w[i];
    x[2 * i + 1] = (uint32_t)(a.w[i] >> 32);
  }
}
static inline TsU256 ts_u256_from32(const uint32_t *x) {
  TsU256 r;
  for (int i = 0; i < 4; i++) r.w[i] = (uint64_t)x[2 * i] | ((uint64_t)x[2 * i + 1] << 32);
  return r;
}
/* r[0 .. n+m) = a[0 .. n) * b[0 .. m), 32-bit limbs. */
static __attribute__((noinline)) void ts_mul32(const uint32_t *a, int n, const uint32_t *b, int m, uint32_t *r) {
  for (int i = 0; i < n + m; i++) r[i] = 0;
  for (int j = 0; j < m; j++) {
    uint64_t k = 0;
    for (int i = 0; i < n; i++) {
      uint64_t t = (uint64_t)a[i] * b[j] + r[i + j] + k;
      r[i + j] = (uint32_t)t;
      k = t >> 32;
    }
    r[j + n] = (uint32_t)k;
  }
}
/*
 * Knuth's algorithm D (Hacker's Delight, divmnu): q[0 .. m-n] = u / v and r[0 .. n) = u % v for an m-limb u and an
 * n-limb v whose top limb is not zero, m >= n, 32-bit limbs, m <= 16.
 */
static __attribute__((noinline)) void ts_divmnu(uint32_t *q, uint32_t *r, const uint32_t *u, const uint32_t *v, int m, int n) {
  const uint64_t b = 4294967296ULL;
  if (n == 1) {
    uint64_t k = 0;
    for (int j = m - 1; j >= 0; j--) {
      uint64_t cur = (k << 32) | u[j];
      q[j] = (uint32_t)(cur / v[0]);
      k = cur - (uint64_t)q[j] * v[0];
    }
    r[0] = (uint32_t)k;
    return;
  }
  uint32_t vn[8], un[17];
  int s = __builtin_clz(v[n - 1]);
  for (int i = n - 1; i > 0; i--) vn[i] = (v[i] << s) | (s ? v[i - 1] >> (32 - s) : 0);
  vn[0] = v[0] << s;
  un[m] = s ? u[m - 1] >> (32 - s) : 0;
  for (int i = m - 1; i > 0; i--) un[i] = (u[i] << s) | (s ? u[i - 1] >> (32 - s) : 0);
  un[0] = u[0] << s;
  for (int j = m - n; j >= 0; j--) {
    uint64_t num = ((uint64_t)un[j + n] << 32) | un[j + n - 1];
    uint64_t qhat = num / vn[n - 1];
    uint64_t rhat = num - qhat * vn[n - 1];
    while (qhat >= b || qhat * vn[n - 2] > ((rhat << 32) | un[j + n - 2])) {
      qhat--;
      rhat += vn[n - 1];
      if (rhat >= b) break;
    }
    int64_t t;
    int64_t k = 0;
    for (int i = 0; i < n; i++) {
      uint64_t p = qhat * vn[i];
      t = (int64_t)un[i + j] - k - (int64_t)(p & 0xFFFFFFFFULL);
      un[i + j] = (uint32_t)t;
      k = (int64_t)(p >> 32) - (t >> 32);
    }
    t = (int64_t)un[j + n] - k;
    un[j + n] = (uint32_t)t;
    q[j] = (uint32_t)qhat;
    if (t < 0) {
      q[j]--;
      uint64_t c = 0;
      for (int i = 0; i < n; i++) {
        uint64_t sum = (uint64_t)un[i + j] + vn[i] + c;
        un[i + j] = (uint32_t)sum;
        c = sum >> 32;
      }
      un[j + n] += (uint32_t)c;
    }
  }
  for (int i = 0; i < n; i++) r[i] = (un[i] >> s) | (s ? un[i + 1] << (32 - s) : 0);
}
static inline int ts_len32(const uint32_t *x, int n) {
  while (n > 0 && x[n - 1] == 0) n--;
  return n;
}
/* u / v (div) or u % v (!div), for an m-limb u (up to 16 limbs) and a 256-bit v, not zero. */
static __attribute__((noinline)) void ts_divmod32(const uint32_t *u, int mmax, TsU256 v, uint32_t *q, TsU256 *rem) {
  uint32_t vv[8], r[8] = {0};
  ts_u256_to32(v, vv);
  int n = ts_len32(vv, 8), m = ts_len32(u, mmax);
  for (int i = 0; i < mmax; i++) q[i] = 0;
  if (m < n) {
    for (int i = 0; i < 8 && i < mmax; i++) r[i] = u[i];
  } else {
    ts_divmnu(q, r, u, vv, m, n);
  }
  if (rem) *rem = ts_u256_from32(r);
}
/* Two 64-bit values: one 128-bit product. Otherwise schoolbook over the limbs that are not zero (two 88-bit values
   take 9 products, not 64). */
static inline bool ts_u256_mul(TsU256 a, TsU256 b, TsU256 *out) {
  if (((a.w[1] | a.w[2] | a.w[3]) | (b.w[1] | b.w[2] | b.w[3])) == 0) {
    *out = ts_u256_from_u128((unsigned __int128)a.w[0] * b.w[0]);
    return false;
  }
  uint32_t x[8], y[8], r[16];
  ts_u256_to32(a, x);
  ts_u256_to32(b, y);
  int n = ts_len32(x, 8), m = ts_len32(y, 8);
  if (n == 0 || m == 0) {
    *out = ts_u256_lit(0, 0, 0, 0);
    return false;
  }
  ts_mul32(x, n, y, m, r);
  for (int i = n + m; i < 16; i++) r[i] = 0;
  *out = ts_u256_from32(r);
  for (int i = 8; i < n + m; i++)
    if (r[i]) return true;
  return false;
}
static inline TsU256 ts_u256_divmod(TsU256 a, TsU256 b, bool div) {
  if (ts_u256_fits(a, 128) && ts_u256_fits(b, 128)) {
    unsigned __int128 x = ts_u256_lo128(a), y = ts_u256_lo128(b);
    return ts_u256_from_u128(div ? ts_div_u128(x, y) : ts_rem_u128(x, y));
  }
  uint32_t u[8], q[8];
  TsU256 rem;
  ts_u256_to32(a, u);
  ts_divmod32(u, 8, b, q, &rem);
  return div ? ts_u256_from32(q) : rem;
}
/* floor or ceil(a * b / c) with a 512-bit product; false when c is zero or the result needs more than 256 bits. */
static __attribute__((noinline)) bool ts_u256_muldiv(TsU256 a, TsU256 b, TsU256 c, bool ceil, TsU256 *out) {
  if (ts_u256_is_zero(c)) return false;
  uint32_t x[8], y[8], p[16], q[16];
  ts_u256_to32(a, x);
  ts_u256_to32(b, y);
  ts_mul32(x, 8, y, 8, p);
  TsU256 rem;
  ts_divmod32(p, 16, c, q, &rem);
  for (int i = 8; i < 16; i++)
    if (q[i]) return false;
  *out = ts_u256_from32(q);
  if (ceil && !ts_u256_is_zero(rem)) {
    TsU256 one = {{1, 0, 0, 0}};
    if (ts_u256_add(*out, one, out)) return false;
  }
  return true;
}

/* ---- Well-known program ids --------------------------------------------- */
static const SolPubkey TS_SYSTEM_PROGRAM_ID = {{0}};
/* TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA */
static const SolPubkey TS_TOKEN_PROGRAM_ID = {{
    6,   221, 246, 225, 215, 101, 161, 147, 217, 203, 225, 70,  206, 235, 121, 172,
    28,  180, 133, 237, 95,  91,  55,  145, 58,  140, 245, 133, 126, 255, 0,   169,
}};

/* TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb */
static const SolPubkey TS_TOKEN_2022_PROGRAM_ID = {{
    6,   221, 246, 225, 238, 117, 143, 222, 24,  66,  93,  188, 228, 108, 205, 218,
    182, 26,  252, 77,  131, 185, 13,  39,  254, 189, 249, 40,  216, 161, 139, 252,
}};

/* ---- Strings ------------------------------------------------------------- */
/* A read-only view: string literals, instruction arguments, FixedString contents. */
typedef struct {
  const uint8_t *ptr;
  uint64_t len;
} TS_Str;

static inline TS_Str ts_str(const uint8_t *ptr, uint64_t len) {
  TS_Str s = {ptr, len};
  return s;
}
/* Well-formed UTF-8 (no overlong forms, surrogates or code points past U+10FFFF), as Borsh `String` requires. */
static inline bool ts_utf8_valid(const uint8_t *p, uint64_t n) {
  uint64_t i = 0;
  while (i < n) {
    /* ASCII eight bytes at a time (no high bit set), then byte by byte up to the next multi-byte sequence. */
    while (i + 8 <= n && (ts_ld64(p + i) & 0x8080808080808080ULL) == 0) i += 8;
    while (i < n && p[i] < 0x80) i++;
    if (i == n) break;
    uint8_t c = p[i];
    uint64_t len;
    uint32_t cp;
    if (c >= 0xc2 && c <= 0xdf) { len = 2; cp = c & 0x1f; }
    else if (c >= 0xe0 && c <= 0xef) { len = 3; cp = c & 0x0f; }
    else if (c >= 0xf0 && c <= 0xf4) { len = 4; cp = c & 0x07; }
    else return false;
    if (i + len > n) return false;
    for (uint64_t k = 1; k < len; k++) {
      if ((p[i + k] & 0xc0) != 0x80) return false;
      cp = (cp << 6) | (p[i + k] & 0x3f);
    }
    if ((len == 3 && cp < 0x800) || (len == 4 && (cp < 0x10000 || cp > 0x10ffff)) || (cp >= 0xd800 && cp <= 0xdfff)) return false;
    i += len;
  }
  return true;
}

/* Every byte zero (an empty Option's value must be zeroed, as the IDL documents). */
static inline bool ts_is_zero(const void *p, uint64_t n) {
  const uint8_t *b = (const uint8_t *)p;
  for (uint64_t i = 0; i < n; i++) if (b[i]) return false;
  return true;
}

static inline bool ts_str_eq(TS_Str a, TS_Str b) { return a.len == b.len && ts_mem_eq(a.ptr, b.ptr, a.len); }

/* FixedString<N> layout: u32 length (LE) then N bytes. Lengths past N are clamped on read. */
static inline TS_Str ts_fstr_view(const uint8_t *base, uint64_t cap) {
  uint32_t len;
  ts_memcpy(&len, base, 4);
  return ts_str(base + 4, len > cap ? cap : len);
}
static inline uint64_t ts_fstr_set(uint8_t *base, uint64_t cap, TS_Str v) {
  if (v.len > cap) TS_FAIL(TS_ERR_STRING_TOO_LONG, "TypeSOL: string longer than the field capacity");
  uint32_t len = (uint32_t)v.len;
  ts_memcpy(base, &len, 4);
  ts_memcpy(base + 4, v.ptr, v.len);
  ts_memzero(base + 4 + v.len, cap - v.len);
  return SUCCESS;
}

/* A Vec<T> instruction argument: elements are read with memcpy (instruction data is unaligned). */
typedef struct {
  const uint8_t *ptr;
  uint32_t len;
} TS_VecArg;

/*
 * ---- Entrypoint input ------------------------------------------------------
 * The loader's serialized input: u64 account count, then per account either a duplicate marker (u8 index of the
 * earlier account, 7 bytes padding) or u8 0xff, is_signer, is_writable, executable, 4 bytes padding, key, owner,
 * lamports, data_len, data, 10 KiB realloc room, padding to 8, rent_epoch; then u64 data length, data, program id.
 *
 * Generated code reads every account in place: a TsAccount is the serialized record itself, so parsing the input
 * stores one pointer per account instead of copying each field into a SolAccountInfo. Writes to lamports, owner,
 * data_len and data land directly where the runtime reads them back. A duplicate points at the earlier record.
 */
typedef struct {
  uint8_t dup; /* 0xff (not a duplicate) */
  bool is_signer;
  bool is_writable;
  bool executable;
  uint8_t padding[4];
  SolPubkey key;
  SolPubkey owner;
  uint64_t lamports;
  uint64_t data_len;
  uint8_t data[];
} TsAccount;
_Static_assert(__builtin_offsetof(TsAccount, key) == 8 && __builtin_offsetof(TsAccount, owner) == 40 &&
                   __builtin_offsetof(TsAccount, lamports) == 72 && __builtin_offsetof(TsAccount, data_len) == 80 &&
                   __builtin_offsetof(TsAccount, data) == 88,
               "TsAccount layout");

/* Accounts per instruction: the entry point refuses more (5113). 32 unless the program declares
   `const MAX_ACCOUNTS = …n` (up to 255); above 32 the CPI scratch lists live on the heap (the frame stays small). */
#ifndef TS_MAX_ACCOUNTS
#define TS_MAX_ACCOUNTS 32
#endif
#if TS_MAX_ACCOUNTS > 32
#define TS_SCRATCH_ON_HEAP 1
#endif

/* Lives in the entry point's frame; the arrays are inline so setting it up stores nothing. */
typedef struct {
  uint64_t ka_num;
  const uint8_t *data; /* instruction data */
  uint64_t data_len;
  const SolPubkey *program_id;
  TsAccount *ka[TS_MAX_ACCOUNTS];             /* ka_num entries */
#ifdef TS_SCRATCH_ON_HEAP
  SolAccountInfo *infos;                      /* scratch for CPI account lists, grown on the heap (ts_infos_reserve) */
  uint64_t infos_cap;
  SolAccountMeta *metas;                      /* scratch for CPI meta lists with remaining accounts (TS_METAS) */
#else
  SolAccountInfo infos[TS_MAX_ACCOUNTS];      /* scratch for CPI account lists (ts_invoke) */
#endif
#if TS_MAX_ACCOUNTS > 64
  uint64_t loaded_mut[(TS_MAX_ACCOUNTS + 63) / 64]; /* bit i: ka[i] loaded with loadAccountMut */
#else
  uint64_t loaded_mut;                        /* bit i: ka[i] loaded with loadAccountMut (zeroed by the entrypoint of a program that uses it) */
#endif
#ifdef TS_OWNER_CACHE
  const TsAccount *owned;                     /* the account the last owner check found this program's (see ts_owned) */
#endif
} TsParams;
/* Every CPI and every owner write of the program forgets the cached owner check (an owner may have changed). */
#ifdef TS_OWNER_CACHE
#define TS_OWNER_FORGET(p) ((p)->owned = NULL)
#else
#define TS_OWNER_FORGET(p) ((void)0)
#endif

#ifdef TS_SCRATCH_ON_HEAP
static uint64_t ts_infos_reserve(TsParams *params, uint64_t n);
static uint64_t ts_metas_scratch(TsParams *params, SolAccountMeta **out);
#define TS_INFOS_RESERVE(params, n) TS_TRY(ts_infos_reserve(params, n))
#define TS_METAS_ROOM(m)  \
  SolAccountMeta *m;      \
  TS_TRY(ts_metas_scratch(params, &m))
/* A CPI's meta list with room for every account: on the heap, reused by each such CPI. */
#define TS_METAS(m, ...)                                    \
  SolAccountMeta *m;                                        \
  TS_TRY(ts_metas_scratch(params, &m));                     \
  {                                                         \
    const SolAccountMeta m##_init[] = {__VA_ARGS__};        \
    ts_memcpy(m, m##_init, sizeof(m##_init));               \
  }
#else
#define TS_INFOS_RESERVE(params, n) \
  do {                              \
  } while (0)
#define TS_METAS(m, ...) SolAccountMeta m[TS_MAX_ACCOUNTS] = {__VA_ARGS__}
#define TS_METAS_ROOM(m) SolAccountMeta m[TS_MAX_ACCOUNTS]
#endif

/*
 * Same bounds as the SDK's sol_deserialize, minus its per-account "past the array" branch: the entry point has
 * already refused counts above TS_MAX_ACCOUNTS (the size of `params->ka`), so every account fits.
 */
static inline __attribute__((always_inline)) void ts_deserialize(const uint8_t *input, TsParams *params) {
  uint64_t n = *(const uint64_t *)input;
  input += 8;
  params->ka_num = n;
  for (uint64_t i = 0; i < n; i++) {
    uint8_t dup = input[0];
    if (dup != UINT8_MAX) {
      params->ka[i] = params->ka[dup]; /* the loader only ever points back at an earlier account */
      input += 8;
      continue;
    }
    TsAccount *a = (TsAccount *)input;
    params->ka[i] = a;
#ifdef TS_RECORD_ENTRY_LEN
    /* resizeAccount on a remaining account: its size now, in the record's padding, as solana_program 1.14's
       entrypoint keeps original_data_len there for AccountInfo::realloc (ts_entry_len). */
    *(ts_u32_unaligned *)a->padding = (uint32_t)a->data_len;
#endif
    input = (const uint8_t *)(((uint64_t)(input + 88 + a->data_len + MAX_PERMITTED_DATA_INCREASE) + 7) & ~(uint64_t)7) + 8;
  }
  params->data_len = *(const uint64_t *)input;
  params->data = input + 8;
  params->program_id = (const SolPubkey *)(input + 8 + params->data_len);
}

/*
 * ---- CPI account lists -----------------------------------------------------
 * sol_invoke_signed takes SolAccountInfo records. They are built at the call, and only for the accounts the
 * instruction lists: every SolAccountMeta the runtime and generated code build points at the key inside an account
 * record (&a->key), so the record starts 8 bytes before it. Keys, owners, lamports and data point into the input,
 * which the runtime updates after the call. `params->infos` (room for every account) is the scratch space.
 */
static inline __attribute__((always_inline)) void ts_info(const TsAccount *a, SolAccountInfo *out) {
  out->key = (SolPubkey *)&a->key;
  out->lamports = (uint64_t *)&a->lamports;
  out->data_len = a->data_len;
  out->data = (uint8_t *)a->data;
  out->owner = (SolPubkey *)&a->owner;
  out->rent_epoch = 0; /* not read by the runtime (Pinocchio passes 0 too) */
  /* is_signer, is_writable, executable: adjacent in both layouts, so one 4-byte move copies all three (the fourth
     byte lands in SolAccountInfo's tail padding). */
  _Static_assert(__builtin_offsetof(SolAccountInfo, executable) == __builtin_offsetof(SolAccountInfo, is_signer) + 2 &&
                     __builtin_offsetof(SolAccountInfo, is_signer) + 4 <= sizeof(SolAccountInfo),
                 "SolAccountInfo flag layout");
  *(ts_u32_unaligned *)&out->is_signer = *(const ts_u32_unaligned *)&a->is_signer;
}

static inline __attribute__((always_inline)) uint64_t ts_invoke(TsParams *params, const SolInstruction *ix, const SolSignerSeeds *signers, int nsigners) {
  /* At most TS_MAX_ACCOUNTS metas (the compiler refuses longer lists), the size of `params->infos`. A repeated
     account gets a record per mention, which the runtime accepts. */
  TS_INFOS_RESERVE(params, ix->account_len);
  SolAccountInfo *infos = params->infos;
  for (uint64_t i = 0; i < ix->account_len; i++) ts_info((const TsAccount *)((const uint8_t *)ix->accounts[i].pubkey - 8), &infos[i]);
  TS_OWNER_FORGET(params);
  return sol_invoke_signed(ix, infos, ix->account_len, signers, nsigners);
}

/*
 * ---- Program derived addresses ------------------------------------------------
 * The same addresses sol_create_program_address / sol_try_find_program_address compute — sha256 of the seeds, the
 * program id and "ProgramDerivedAddress", valid only off the ed25519 curve — from the sha256 and curve-validation
 * syscalls, which cost a fraction of the 1500 compute units the PDA syscalls charge per attempt. The seed limits are the
 * syscalls' (at most 16 seeds of at most 32 bytes, the bump included), and so is the result for every input. The
 * `_fit` forms leave the limits out: the compiler calls them for seed lists it proved within them (every seed of a
 * length known at compile time, and few enough seeds), where the check cannot fail.
 */
uint64_t sol_curve_validate_point(uint64_t curve_id, const uint8_t *point, uint8_t *result);
#define TS_MAX_PDA_SEEDS 16

/* The address of `seeds` (and `bump`, when given) under `program`; false when it lies on the curve (no PDA). */
static inline bool ts_pda_hash(const SolSignerSeed *seeds, int n, const uint8_t *bump, const SolPubkey *program, SolPubkey *out) {
  SolBytes parts[TS_MAX_PDA_SEEDS + 2];
  int k = 0;
  for (int i = 0; i < n; i++) parts[k++] = (SolBytes){seeds[i].addr, seeds[i].len};
  if (bump) parts[k++] = (SolBytes){bump, 1};
  parts[k++] = (SolBytes){program->x, 32};
  parts[k++] = (SolBytes){(const uint8_t *)"ProgramDerivedAddress", 21};
  sol_sha256(parts, k, out->x);
  uint8_t ignored;
  return sol_curve_validate_point(0 /* CURVE25519_EDWARDS */, out->x, &ignored) != 0; /* 0: a valid curve point */
}

static inline bool ts_pda_seeds_ok(const SolSignerSeed *seeds, int n, int max) {
  if (n > max) return false;
  for (int i = 0; i < n; i++)
    if (seeds[i].len > 32) return false;
  return true;
}

/* sol_create_program_address: the bump is the last of `seeds`. */
static inline uint64_t ts_create_pda_address(const SolSignerSeed *seeds, int n, const SolPubkey *program, SolPubkey *out) {
  if (!ts_pda_seeds_ok(seeds, n, TS_MAX_PDA_SEEDS) || !ts_pda_hash(seeds, n, NULL, program, out)) return 1; /* not SUCCESS: the PDA syscalls fail the same inputs */
  return SUCCESS;
}
static inline uint64_t ts_create_pda_address_fit(const SolSignerSeed *seeds, int n, const SolPubkey *program, SolPubkey *out) {
  if (!ts_pda_hash(seeds, n, NULL, program, out)) return 1; /* not SUCCESS: on the curve, no PDA */
  return SUCCESS;
}

/* msg!("{prefix}{base64(bytes)}") with standard padding, as Raydium's ray_log writes it (at most 300 bytes in). */
static __attribute__((noinline, unused)) void ts_log_base64(const char *prefix, uint64_t plen, const uint8_t *data, uint64_t len) {
  static const char tbl[] = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  char out[64 + 4 * ((300 + 2) / 3)];
  if (plen > 64 || len > 300) return;
  uint64_t o = 0;
  for (uint64_t i = 0; i < plen; i++) out[o++] = prefix[i];
  uint64_t i = 0;
  for (; i + 3 <= len; i += 3) {
    uint32_t v = ((uint32_t)data[i] << 16) | ((uint32_t)data[i + 1] << 8) | data[i + 2];
    out[o++] = tbl[(v >> 18) & 63]; out[o++] = tbl[(v >> 12) & 63]; out[o++] = tbl[(v >> 6) & 63]; out[o++] = tbl[v & 63];
  }
  if (len - i == 1) {
    uint32_t v = (uint32_t)data[i] << 16;
    out[o++] = tbl[(v >> 18) & 63]; out[o++] = tbl[(v >> 12) & 63]; out[o++] = '='; out[o++] = '=';
  } else if (len - i == 2) {
    uint32_t v = ((uint32_t)data[i] << 16) | ((uint32_t)data[i + 1] << 8);
    out[o++] = tbl[(v >> 18) & 63]; out[o++] = tbl[(v >> 12) & 63]; out[o++] = tbl[(v >> 6) & 63]; out[o++] = '=';
  }
  sol_log_(out, o);
}

/*
 * sol_try_find_program_address: the canonical (highest) bump. As the syscall (and Pubkey::find_program_address), it
 * tries the bumps 255 down to 1: bump 0 is never tried, and seeds whose 255 attempts all land on the curve have no
 * address.
 */
static inline uint64_t ts_find_pda_fit(const SolSignerSeed *seeds, int n, const SolPubkey *program, SolPubkey *out, uint8_t *bump_out) {
  /* The seed list is built once; each attempt only changes the bump byte it points at. */
  SolBytes parts[TS_MAX_PDA_SEEDS + 2];
  int k = 0;
  for (int i = 0; i < n; i++) parts[k++] = (SolBytes){seeds[i].addr, seeds[i].len};
  uint8_t bump = 255;
  parts[k++] = (SolBytes){&bump, 1};
  parts[k++] = (SolBytes){program->x, 32};
  parts[k++] = (SolBytes){(const uint8_t *)"ProgramDerivedAddress", 21};
  for (int b = 255; b >= 1; b--) {
    bump = (uint8_t)b;
    sol_sha256(parts, k, out->x);
    uint8_t ignored;
    if (sol_curve_validate_point(0 /* CURVE25519_EDWARDS */, out->x, &ignored) != 0) {
      *bump_out = bump;
      return SUCCESS;
    }
  }
  return 1; /* not SUCCESS: the PDA syscalls fail the same inputs */
}
static inline uint64_t ts_find_pda(const SolSignerSeed *seeds, int n, const SolPubkey *program, SolPubkey *out, uint8_t *bump_out) {
  if (!ts_pda_seeds_ok(seeds, n, TS_MAX_PDA_SEEDS - 1)) return 1; /* not SUCCESS: the PDA syscalls fail the same inputs */
  return ts_find_pda_fit(seeds, n, program, out, bump_out);
}

/*
 * The account-creating helpers below (ts_create_pda_owned, ts_create_pda, ts_create_pda_if_needed, ts_create_owned,
 * ts_token_existing) take seed lists from the program. Where the compiler proved every list a program passes them within the limits, it
 * defines TS_PDA_SEEDS_FIT and they leave the check out; a program with one list it could not prove keeps the check in
 * all of them, so that they stay one copy each.
 */
#ifdef TS_PDA_SEEDS_FIT
#define ts_find_pda_given ts_find_pda_fit
#else
#define ts_find_pda_given ts_find_pda
#endif

/* ---- Account checks ------------------------------------------------------ */
/* Copy between two places of the same type that cannot overlap (TS_COPY_LOCAL: one is a local of the function):
   distinct, or the very same place (then nothing to do). */
static inline void ts_copy(void *dst, const void *src, uint64_t n) {
  if (dst != src) ts_memcpy(dst, src, n);
}

/*
 * TS_COPY below TS_COPY_SYSCALL_MIN: a whole value between two places of one type reached through pointers, which may
 * overlap (views of one account at run-time offsets, an account passed twice under NATIVE_ACCOUNT_WRITES). Every byte
 * is loaded before any is stored, so the destination ends with the source's old bytes in either direction, as the
 * memmove syscall leaves them from the threshold on. The size is known when compiling: the loops unroll into a load
 * per 8 bytes, then a store per 8 bytes; a length past a multiple of 8 ends with one 8-byte load and store of the last
 * 8 bytes (they overlap the previous word), 4 to 7 bytes are two 4-byte loads and stores, 1 to 3 bytes byte by byte.
 * Measured against the forward word loop it replaces (ts_copy, which re-read bytes it had already written when the
 * destination was ahead of an overlapping source): 1 to 2 CU less for 16 and 40 bytes, the same for 72, 10 less for
 * 6 and 79 bytes (test/language/bulk-copies.test.ts); more registers are live between the loads and the stores.
 */
static inline __attribute__((always_inline)) void ts_copy_value(void *dst, const void *src, uint64_t n) {
  uint8_t *d = (uint8_t *)dst;
  const uint8_t *s = (const uint8_t *)src;
  if (n >= 8) {
    uint64_t w[TS_COPY_SYSCALL_MIN / 8];
    uint64_t k = n / 8 < TS_COPY_SYSCALL_MIN / 8 ? n / 8 : TS_COPY_SYSCALL_MIN / 8;
    for (uint64_t i = 0; i < k; i++) w[i] = ts_ld64(s + 8 * i);
    uint64_t t = ts_ld64(s + n - 8);
    for (uint64_t i = 0; i < k; i++) ts_st64(d + 8 * i, w[i]);
    if (n % 8) ts_st64(d + n - 8, t);
  } else if (n >= 4) {
    uint32_t a = *(const ts_u32_unaligned *)s, b = *(const ts_u32_unaligned *)(s + n - 4);
    *(ts_u32_unaligned *)d = a;
    *(ts_u32_unaligned *)(d + n - 4) = b;
  } else {
    uint8_t b[3];
    for (uint64_t i = 0; i < n && i < 3; i++) b[i] = s[i];
    for (uint64_t i = 0; i < n && i < 3; i++) d[i] = b[i];
  }
}

static inline __attribute__((always_inline)) bool ts_key_eq(const SolPubkey *a, const SolPubkey *b);
#ifdef TS_OWNER_CACHE
/* Is account `a` this program's? The views of native accounts (loadRaw, loadRawAt, rawArrayAt, rbTreeAt) check it each
   time they are made, often of one account again and again (helpers that each make their own view, views in loops).
   The last account found this program's is remembered until a CPI or an owner write (TS_OWNER_FORGET): until then
   its owner cannot have changed, so the same record passes with one pointer compare instead of 32 bytes. */
static inline __attribute__((always_inline)) bool ts_owned(TsParams *params, const TsAccount *a) {
  if (params->owned == a) return true;
  if (!ts_key_eq(&a->owner, params->program_id)) return false;
  params->owned = a;
  return true;
}
#endif
static inline __attribute__((always_inline)) bool ts_key_eq(const SolPubkey *a, const SolPubkey *b) {
  return ts_ld64(a->x) == ts_ld64(b->x) && ts_ld64(a->x + 8) == ts_ld64(b->x + 8) && ts_ld64(a->x + 16) == ts_ld64(b->x + 16) &&
         ts_ld64(a->x + 24) == ts_ld64(b->x + 24);
}

static inline uint64_t ts_check_signer(const TsAccount *a) {
  if (!a->is_signer) TS_FAIL(TS_ERR_NOT_SIGNER, "TypeSOL: account must sign");
  return SUCCESS;
}

static inline uint64_t ts_check_writable(const TsAccount *a) {
  if (!a->is_writable) TS_FAIL(TS_ERR_NOT_WRITABLE, "TypeSOL: account must be writable");
  return SUCCESS;
}
/* A Mut<…> parameter passed read-only: Anchor's `#[account(mut)]` (ConstraintMut). ts_check_writable is for accounts
   the program makes writable at runtime (remaining accounts, CPI metas). */
static inline uint64_t ts_check_mut(const TsAccount *a) {
  if (!a->is_writable) TS_FAIL(TS_ERR_CONSTRAINT_MUT, "TypeSOL: account must be writable (mut)");
  return SUCCESS;
}

static inline uint64_t ts_check_program_account(const TsAccount *a, const SolPubkey *program_id,
                                                const uint8_t disc[8], uint64_t size) {
  /* Like Anchor: an empty system account (never created, or closed) is "not initialized". */
  if (a->lamports == 0 && ts_key_eq(&a->owner, &TS_SYSTEM_PROGRAM_ID)) TS_FAIL(TS_ERR_NOT_INITIALIZED, "TypeSOL: account is not initialized");
  if (!ts_key_eq(&a->owner, program_id)) TS_FAIL(TS_ERR_WRONG_OWNER, "TypeSOL: account not owned by this program");
  if (a->data_len < 8 + size) TS_FAIL(TS_ERR_ACCOUNT_TOO_SMALL, "TypeSOL: account data too small");
  if (!ts_mem_eq(a->data, disc, 8)) TS_FAIL(TS_ERR_DISCRIMINATOR, "TypeSOL: account discriminator mismatch");
  return SUCCESS;
}

/* A zero-copy (`@serialization bytemuck`) account, as Anchor's AccountLoader checks one: owner, then a discriminator to
   read and match, with no "not initialized" case. Anchor's load() then panics on data shorter than the struct; this
   refuses it (3003). */
static inline uint64_t ts_check_loader_account(const TsAccount *a, const SolPubkey *program_id, const uint8_t disc[8],
                                               uint64_t size) {
  if (!ts_key_eq(&a->owner, program_id)) TS_FAIL(TS_ERR_WRONG_OWNER, "TypeSOL: account not owned by this program");
  if (a->data_len < 8) TS_FAIL(TS_ERR_DISC_NOT_FOUND, "TypeSOL: account has no discriminator");
  if (!ts_mem_eq(a->data, disc, 8)) TS_FAIL(TS_ERR_DISCRIMINATOR, "TypeSOL: account discriminator mismatch");
  if (a->data_len < 8 + size) TS_FAIL(TS_ERR_ACCOUNT_TOO_SMALL, "TypeSOL: account data too small");
  return SUCCESS;
}

/* An account ending in Vec<T>: data must be exactly fixed part + len * element size. */
static inline uint64_t ts_check_vec_len(const TsAccount *a, uint64_t fixed, uint32_t len, uint64_t elem) {
  if (a->data_len != 8 + fixed + (uint64_t)len * elem)
    TS_FAIL(TS_ERR_ACCOUNT_TOO_SMALL, "TypeSOL: account size does not match its Vec length");
  return SUCCESS;
}

/* No other account in the instruction may be the same account (remaining accounts written in place). */
static inline uint64_t ts_check_unaliased(const TsParams *params, const TsAccount *a) {
  /* The loader passes each account once and marks repeats as duplicates, which share its record. */
  uint64_t seen = 0;
  for (uint64_t i = 0; i < params->ka_num; i++) seen += params->ka[i] == a;
  if (seen > 1) TS_FAIL(TS_ERR_DUPLICATE_MUT, "TypeSOL: account passed more than once");
  return SUCCESS;
}

/* loadAccountMut: unaliased, and not already loaded mutably in this instruction. Two loads of the same slot would be
   two writable views of one account, as two slots naming it would (read both, write both: the classic drain). */
static inline uint64_t ts_claim_mut(TsParams *params, const TsAccount *a) {
  uint64_t seen = 0, at = 0;
  for (uint64_t i = 0; i < params->ka_num; i++)
    if (params->ka[i] == a) seen++, at = i;
  if (seen > 1) TS_FAIL(TS_ERR_DUPLICATE_MUT, "TypeSOL: account passed more than once");
#if TS_MAX_ACCOUNTS > 64
  if (params->loaded_mut[at >> 6] >> (at & 63) & 1) TS_FAIL(TS_ERR_DUPLICATE_MUT, "TypeSOL: account already loaded with loadAccountMut");
  params->loaded_mut[at >> 6] |= (uint64_t)1 << (at & 63);
#else
  if (params->loaded_mut >> at & 1) TS_FAIL(TS_ERR_DUPLICATE_MUT, "TypeSOL: account already loaded with loadAccountMut");
  params->loaded_mut |= (uint64_t)1 << at;
#endif
  return SUCCESS;
}

/* loadAccountMut of the account parameter at index `at`: its aliasing was checked on entry, a second load is refused. */
static inline uint64_t ts_claim_mut_at(TsParams *params, uint64_t at) {
#if TS_MAX_ACCOUNTS > 64
  if (params->loaded_mut[at >> 6] >> (at & 63) & 1) TS_FAIL(TS_ERR_DUPLICATE_MUT, "TypeSOL: account already loaded with loadAccountMut");
  params->loaded_mut[at >> 6] |= (uint64_t)1 << (at & 63);
#else
  if (params->loaded_mut >> at & 1) TS_FAIL(TS_ERR_DUPLICATE_MUT, "TypeSOL: account already loaded with loadAccountMut");
  params->loaded_mut |= (uint64_t)1 << at;
#endif
  return SUCCESS;
}

/* A loadAccountMut inside a loop whose view cannot outlive the iteration: the claim's index is kept in `*slot`, so the
   iteration's end can drop it (ts_release_mut) and the next iteration may load the same account again.
   A remaining account may be passed more than once here (a route through one pool twice): its slots share one record,
   and the claim bit is the last slot's, so two live views of it are still refused. It may not also be one of the
   instruction's own accounts (`declared`: their count), whose views last the whole instruction. */
static inline uint64_t ts_claim_mut_rec(TsParams *params, const TsAccount *a, uint64_t *slot, uint64_t declared) {
  uint64_t seen = 0, at = 0, first = (uint64_t)-1;
  for (uint64_t i = 0; i < params->ka_num; i++)
    if (params->ka[i] == a) {
      seen++, at = i;
      if (first == (uint64_t)-1) first = i;
    }
  if (seen > 1 && first < declared) TS_FAIL(TS_ERR_DUPLICATE_MUT, "TypeSOL: account passed more than once");
#if TS_MAX_ACCOUNTS > 64
  if (params->loaded_mut[at >> 6] >> (at & 63) & 1) TS_FAIL(TS_ERR_DUPLICATE_MUT, "TypeSOL: account already loaded with loadAccountMut");
  params->loaded_mut[at >> 6] |= (uint64_t)1 << (at & 63);
#else
  if (params->loaded_mut >> at & 1) TS_FAIL(TS_ERR_DUPLICATE_MUT, "TypeSOL: account already loaded with loadAccountMut");
  params->loaded_mut |= (uint64_t)1 << at;
#endif
  *slot = at;
  return SUCCESS;
}
static inline uint64_t ts_claim_mut_at_rec(TsParams *params, uint64_t at, uint64_t *slot) {
  TS_TRY(ts_claim_mut_at(params, at));
  *slot = at;
  return SUCCESS;
}
static inline void ts_release_mut(TsParams *params, uint64_t *slot) {
  if (*slot == (uint64_t)-1) return;
#if TS_MAX_ACCOUNTS > 64
  params->loaded_mut[*slot >> 6] &= ~((uint64_t)1 << (*slot & 63));
#else
  params->loaded_mut &= ~((uint64_t)1 << *slot);
#endif
  *slot = (uint64_t)-1;
}

static inline uint64_t ts_check_address(const TsAccount *a, const SolPubkey *expected) {
  if (!ts_key_eq(&a->key, expected)) TS_FAIL(TS_ERR_WRONG_PROGRAM, "TypeSOL: unexpected program address");
  return SUCCESS;
}

static inline uint64_t ts_check_executable(const TsAccount *a) {
  if (!a->executable) TS_FAIL(TS_ERR_NOT_EXECUTABLE, "TypeSOL: account is not an executable program");
  return SUCCESS;
}

/*
 * SPL token account layout: mint[0..32] owner[32..64] amount[64..72] ... state[108].
 * Token-2022 keeps the same base and appends extensions after an account-type byte at [165]
 * (1 = mint, 2 = account). Mints are 82 bytes, or padded to 165 + type byte with extensions.
 */
#define TS_TOKEN_ACCOUNT_LEN 165
#define TS_MINT_LEN 82
static inline bool ts_is_token_program(const SolPubkey *k) {
  return ts_key_eq(k, &TS_TOKEN_PROGRAM_ID) || ts_key_eq(k, &TS_TOKEN_2022_PROGRAM_ID);
}
/* A Token-2022 Multisig is 355 bytes and its signer bytes are attacker-chosen: never accept that length. */
#define TS_MULTISIG_LEN 355
/* A token account or mint not owned by a token program. As Anchor's (Interface)Account: an empty system account (never
   created) is "not initialized", anything else a wrong owner. Out of line: the checks that pass stay as small as before. */
static __attribute__((noinline)) uint64_t ts_token_owner_fail(const TsAccount *a) {
  if (a->lamports == 0 && ts_key_eq(&a->owner, &TS_SYSTEM_PROGRAM_ID)) TS_FAIL(TS_ERR_NOT_INITIALIZED, "TypeSOL: account is not initialized");
  TS_FAIL(TS_ERR_WRONG_OWNER, "TypeSOL: not owned by a token program");
}
static inline uint64_t ts_check_token_account(const TsAccount *a) {
  bool ok = false;
  if (ts_key_eq(&a->owner, &TS_TOKEN_PROGRAM_ID)) ok = a->data_len == TS_TOKEN_ACCOUNT_LEN;
  else if (ts_key_eq(&a->owner, &TS_TOKEN_2022_PROGRAM_ID))
    ok = a->data_len == TS_TOKEN_ACCOUNT_LEN ||
         (a->data_len > TS_TOKEN_ACCOUNT_LEN && a->data_len != TS_MULTISIG_LEN && a->data[TS_TOKEN_ACCOUNT_LEN] == 2);
  else return ts_token_owner_fail(a);
  if (!ok || a->data[108] == 0) TS_FAIL(TS_ERR_TOKEN_ACCOUNT, "TypeSOL: not an initialized token account");
  return SUCCESS;
}
/* Mint layout: mint_authority COption[0..36] supply[36..44] decimals[44] is_initialized[45] freeze[46..82] */
static inline uint64_t ts_check_mint(const TsAccount *a) {
  bool ok = false;
  if (ts_key_eq(&a->owner, &TS_TOKEN_PROGRAM_ID)) ok = a->data_len == TS_MINT_LEN;
  else if (ts_key_eq(&a->owner, &TS_TOKEN_2022_PROGRAM_ID))
    ok = a->data_len == TS_MINT_LEN ||
         (a->data_len > TS_TOKEN_ACCOUNT_LEN && a->data_len != TS_MULTISIG_LEN && a->data[TS_TOKEN_ACCOUNT_LEN] == 1);
  else return ts_token_owner_fail(a);
  if (!ok || a->data[45] != 1) TS_FAIL(TS_ERR_MINT, "TypeSOL: not an initialized mint");
  return SUCCESS;
}
static inline uint64_t ts_check_token_program(const TsAccount *a) {
  if (!ts_is_token_program(&a->key)) TS_FAIL(TS_ERR_WRONG_PROGRAM, "TypeSOL: not a token program");
  return SUCCESS;
}
static inline const SolPubkey *ts_token_mint(const TsAccount *a) { return (const SolPubkey *)a->data; }
static inline const SolPubkey *ts_token_owner(const TsAccount *a) { return (const SolPubkey *)(a->data + 32); }
static inline uint64_t ts_token_amount(const TsAccount *a) {
  uint64_t v;
  ts_memcpy(&v, a->data + 64, 8);
  return v;
}

/* ---- Little-endian scalar IO (account data is packed Borsh) ------------- */
static inline uint64_t ts_read_le(const uint8_t *p, int n) {
  uint64_t v = 0;
  ts_memcpy(&v, p, n);
  return v;
}
static inline void ts_write_le(uint8_t *p, uint64_t v, int n) { ts_memcpy(p, &v, n); }

/* ---- Sysvars --------------------------------------------------------------- */
uint64_t sol_get_rent_sysvar(void *ret);
uint64_t sol_get_clock_sysvar(void *ret);
uint64_t sol_get_epoch_schedule_sysvar(void *ret);
uint64_t sol_get_last_restart_slot(void *ret);

/* EpochSchedule { slots_per_epoch, leader_schedule_slot_offset, warmup (bool, padded), first_normal_epoch,
   first_normal_slot }: one u64 of it by index (2 is warmup's word, whose first byte is the bool). */
static inline uint64_t ts_epoch_schedule(int field, uint64_t *out) {
  uint64_t es[5];
  if (sol_get_epoch_schedule_sysvar(es) != SUCCESS) TS_FAIL(TS_ERR_SYSVAR, "TypeSOL: epoch schedule sysvar unavailable");
  *out = field == 2 ? (es[2] & 0xff) : es[field];
  return SUCCESS;
}
static inline uint64_t ts_last_restart_slot(uint64_t *out) {
  if (sol_get_last_restart_slot(out) != SUCCESS) TS_FAIL(TS_ERR_SYSVAR, "TypeSOL: last restart slot sysvar unavailable");
  return SUCCESS;
}

/* EpochRewards, as the syscall writes it: Rust's #[repr(C, align(16))] struct (81 bytes of fields, 96 in memory). The
   runtime checks the destination's 16-byte alignment, hence the attribute. */
typedef struct __attribute__((aligned(16))) {
  uint64_t distribution_starting_block_height;
  uint64_t num_partitions;
  SolPubkey parent_blockhash;
  unsigned __int128 total_points;
  uint64_t total_rewards;
  uint64_t distributed_rewards;
  uint8_t active;
} TsEpochRewards;
_Static_assert(sizeof(TsEpochRewards) == 96 && __builtin_offsetof(TsEpochRewards, total_points) == 48 &&
                   __builtin_offsetof(TsEpochRewards, active) == 80,
               "EpochRewards layout");
uint64_t sol_get_epoch_rewards_sysvar(void *ret);
static inline uint64_t ts_epoch_rewards(TsEpochRewards *out) {
  if (sol_get_epoch_rewards_sysvar(out) != SUCCESS) TS_FAIL(TS_ERR_SYSVAR, "TypeSOL: epoch rewards sysvar unavailable");
  return SUCCESS;
}

/* The general case, in integers: exactly (uint64_t)((double)per_year * threshold) as soft-float computes it (the
   conversion and the product rounded to nearest, ties to even; NaN, negative and < 1 give 0), or UINT64_MAX when that
   product is >= 2^64 (no double below 2^64 converts to UINT64_MAX: the largest is 2^64 - 2048). No soft-float routine
   is linked, which keeps about 1.7 KB out of every program that creates accounts. */
static __attribute__((noinline, minsize)) uint64_t ts_rent_slow(uint64_t per_year, uint64_t tbits) {
  uint64_t e = (tbits >> 52) & 0x7ff, f = tbits & 0xfffffffffffffULL;
  if (e == 0x7ff) return !f && per_year && !(tbits >> 63) ? UINT64_MAX : 0; /* +inf overflows; NaN, inf * 0, -inf: 0 */
  if ((tbits >> 63) || !per_year || (!e && !f)) return 0;                   /* a negative or zero product */
  /* Round v * 2^ex (with a sticky bit for bits already dropped) to 53 bits, nearest-even, twice: per_year to a double,
     then the exact product of the two significands. */
  uint64_t v = per_year, sticky = 0, mt = e ? f | (1ULL << 52) : f;
  int64_t ex = (e ? (int64_t)e : 1) - 1075;
  for (int pass = 0; pass < 2; pass++) {
    int top = 63;
    while (!(v >> top)) top--;
    if (top > 52) {
      int sh = top - 52;
      uint64_t rem = v & ((1ULL << sh) - 1), half = 1ULL << (sh - 1);
      v >>= sh;
      ex += sh;
      if (rem > half || (rem == half && (sticky || (v & 1)))) v++;
      if (v >> 53) v >>= 1, ex++;
    }
    if (pass) break;
    /* v (< 2^53) * mt (< 2^53) as hi:lo, folded to 64 bits with the dropped low bits as the sticky bit. */
    uint64_t a0 = v & 0xffffffff, a1 = v >> 32, b0 = mt & 0xffffffff, b1 = mt >> 32;
    uint64_t lo = a0 * b0, mid = a0 * b1 + a1 * b0, hi = a1 * b1;
    uint64_t lo2 = lo + (mid << 32);
    hi += (mid >> 32) + (lo2 < lo);
    lo = lo2;
    int s = 0;
    while (hi >> s) s++;
    v = s ? (hi << (64 - s)) | (lo >> s) : lo;
    sticky = s ? (lo & ((1ULL << s) - 1)) != 0 : 0;
    ex += s;
  }
  int top = 63;
  while (!(v >> top)) top--;
  if (top + ex >= 64) return UINT64_MAX;
  if (ex >= 0) return v << ex;
  return ex > -64 ? v >> -ex : 0;
}

/* The minimum balance of `data_len` bytes under `rent`, the Rent sysvar
   { lamports_per_byte_year: u64, exemption_threshold: f64, burn_percent: u8 }. */
static inline uint64_t ts_minimum_balance_of(const uint64_t rent[3], uint64_t data_len, uint64_t *out) {
  uint64_t bytes, per_year;
  if (ts_add_overflow_u64(data_len, 128, &bytes) || ts_mul_overflow_u64(bytes, rent[0], &per_year))
    TS_FAIL(TS_ERR_OVERFLOW, "TypeSOL: arithmetic overflow");
  /* Fast path, bit-identical to the double math below: when the threshold is a positive whole number t (2.0 on
     every cluster) and per_year * t < 2^53, both factors and the product are exact doubles, so the integer product
     is the answer. Soft-float multiplication and conversions cost hundreds of CU; anything else takes that path. */
  uint64_t exp = (rent[1] >> 52) & 0x7ff;
  if (!(rent[1] >> 63) && exp >= 1023 && exp <= 1023 + 52) {
    uint64_t mant = (rent[1] & 0xfffffffffffffULL) | (1ULL << 52), frac = 52 - (exp - 1023), exact;
    if ((mant & ((1ULL << frac) - 1)) == 0 && !ts_mul_overflow_u64(per_year, mant >> frac, &exact) && exact < (1ULL << 53)) {
      *out = exact;
      return SUCCESS;
    }
  }
  uint64_t lamports = ts_rent_slow(per_year, rent[1]);
  if (lamports == UINT64_MAX) TS_FAIL(TS_ERR_OVERFLOW, "TypeSOL: arithmetic overflow");
  *out = lamports;
  return SUCCESS;
}

static inline uint64_t ts_rent(uint64_t rent[3]) {
  rent[0] = rent[1] = rent[2] = 0;
  if (sol_get_rent_sysvar(rent) != SUCCESS) TS_FAIL(TS_ERR_SYSVAR, "TypeSOL: rent sysvar unavailable");
  return SUCCESS;
}

static inline uint64_t ts_minimum_balance(uint64_t data_len, uint64_t *out) {
  uint64_t rent[3];
  TS_TRY(ts_rent(rent));
  return ts_minimum_balance_of(rent, data_len, out);
}

/* Clock sysvar word `i`: 0 slot, 2 epoch (u64). */
static inline uint64_t ts_clock_u64(int i, uint64_t *out) {
  uint64_t clock[5] = {0};
  if (sol_get_clock_sysvar(clock) != SUCCESS) TS_FAIL(TS_ERR_SYSVAR, "TypeSOL: clock sysvar unavailable");
  *out = clock[i];
  return SUCCESS;
}

/* BPF upgradeable loader (BPFLoaderUpgradeab1e…) and this program's ProgramData account, PDA [program_id]. */
static const SolPubkey TS_BPF_UPGRADEABLE_LOADER_ID = {{2, 168, 246, 145, 78, 136, 161, 176, 226, 16, 21, 62, 247, 99, 174, 43, 0, 194, 185, 61, 22, 193, 36, 210, 192, 83, 122, 16, 4, 128, 0, 0}};
static inline uint64_t ts_check_program_data(const TsAccount *a, const SolPubkey *program_id) {
  if (!ts_key_eq(&a->owner, &TS_BPF_UPGRADEABLE_LOADER_ID)) TS_FAIL(TS_ERR_WRONG_OWNER, "TypeSOL: not owned by the upgradeable loader");
  if (a->data_len < 45 || ts_read_le(a->data, 4) != 3) TS_FAIL(TS_ERR_ACCOUNT_TOO_SMALL, "TypeSOL: not a ProgramData account");
  SolSignerSeed seed = {(const uint8_t *)program_id, 32};
  SolPubkey expected;
  uint8_t bump;
  if (ts_find_pda_fit(&seed, 1, &TS_BPF_UPGRADEABLE_LOADER_ID, &expected, &bump) != SUCCESS || !ts_key_eq(&expected, &a->key))
    TS_FAIL(TS_ERR_ADDRESS, "TypeSOL: not this program's ProgramData account");
  return SUCCESS;
}

/* Anchor emit_cpi: the instruction-data tag of self-CPI events and the authority PDA ["__event_authority"]. */
static const uint8_t TS_EVENT_IX_TAG[8] = {0xe4, 0x45, 0xa5, 0x2e, 0x51, 0xcb, 0x9a, 0x1d};
static inline uint64_t ts_check_event_authority(const TsAccount *a, const SolPubkey *program_id, uint8_t *bump) {
  SolSignerSeed seed = {(const uint8_t *)"__event_authority", 17};
  SolPubkey expected;
  if (ts_find_pda_fit(&seed, 1, program_id, &expected, bump) != SUCCESS || !ts_key_eq(&expected, &a->key))
    TS_FAIL(TS_ERR_SEEDS, "TypeSOL: not this program's event authority");
  return SUCCESS;
}
static inline uint64_t ts_event_dispatch(TsParams *params) {
  if (params->ka_num < 1) TS_FAIL(TS_ERR_NOT_ENOUGH_ACCOUNTS, "TypeSOL: not enough accounts");
  if (!params->ka[0]->is_signer) TS_FAIL(TS_ERR_CONSTRAINT_SIGNER, "TypeSOL: the event authority must sign");
  uint8_t bump;
  return ts_check_event_authority(params->ka[0], params->program_id, &bump);
}

/* The Clock sysvar into `clock` (an instruction keeps it: the Clock does not change within a transaction). */
static inline uint64_t ts_read_clock(uint64_t clock[5]) {
  if (sol_get_clock_sysvar(clock) != SUCCESS) TS_FAIL(TS_ERR_SYSVAR, "TypeSOL: clock sysvar unavailable");
  return SUCCESS;
}

static inline uint64_t ts_now(int64_t *out) {
  /* Clock { slot, epoch_start_timestamp, epoch, leader_schedule_epoch, unix_timestamp } */
  uint64_t clock[5] = {0};
  if (sol_get_clock_sysvar(clock) != SUCCESS) TS_FAIL(TS_ERR_SYSVAR, "TypeSOL: clock sysvar unavailable");
  *out = (int64_t)clock[4];
  return SUCCESS;
}

/*
 * Zeroed<T>: a large account the client allocated with System CreateAccount (up to 10 MiB) and assigned
 * to this program. It must be writable, rent-exempt, big enough and still all-zero in its discriminator;
 * the discriminator is written here so the account can never be initialized twice.
 */
/* Zeroed<T> (Anchor's `zero`), in Anchor's order: a discriminator already set (2013), then owner and size as the
 * account type checks them; the rent check and the discriminator write come after the mut / signer checks. */
static inline uint64_t ts_check_zeroed(const TsAccount *a, const SolPubkey *program_id, uint64_t size) {
  if (a->data_len >= 8 && ts_ld64(a->data) != 0) TS_FAIL(TS_ERR_CONSTRAINT_ZERO, "TypeSOL: account already initialized");
  if (!ts_key_eq(&a->owner, program_id)) TS_FAIL(TS_ERR_WRONG_OWNER, "TypeSOL: account not owned by this program");
  if (a->data_len < 8 + size) TS_FAIL(TS_ERR_ACCOUNT_TOO_SMALL, "TypeSOL: account data too small");
  return SUCCESS;
}
static inline uint64_t ts_init_zeroed(TsAccount *a, const uint8_t disc[8]) {
  uint64_t need;
  TS_TRY(ts_minimum_balance(a->data_len, &need));
  if (a->lamports < need) TS_FAIL(TS_ERR_NOT_RENT_EXEMPT, "TypeSOL: account is not rent-exempt");
  ts_memcpy(a->data, disc, 8);
  return SUCCESS;
}

/* initAccount<T>: Anchor's AccountLoader::load_init on an account the body created. */
static inline uint64_t ts_init_account(TsAccount *a, const SolPubkey *program_id, const uint8_t disc[8], uint64_t size) {
  if (!ts_key_eq(&a->owner, program_id)) TS_FAIL(TS_ERR_WRONG_OWNER, "TypeSOL: account not owned by this program");
  if (!a->is_writable) TS_FAIL(TS_ERR_NOT_WRITABLE, "TypeSOL: account is not writable");
  if (a->data_len < 8 + size) TS_FAIL(TS_ERR_ACCOUNT_TOO_SMALL, "TypeSOL: account data too small");
  if (ts_ld64(a->data) != 0) TS_FAIL(TS_ERR_ALREADY_INITIALIZED, "TypeSOL: account already initialized");
  ts_memcpy(a->data, disc, 8);
  return SUCCESS;
}

/* Pubkey order: Rust's Ord on [u8; 32], lexicographic. Eight bytes at a time: a word read big-endian orders as its
   bytes do, so the first word that differs decides. */
static inline int64_t ts_key_cmp(const SolPubkey *a, const SolPubkey *b) {
  for (int i = 0; i < 32; i += 8) {
    uint64_t x = ts_ld64(a->x + i), y = ts_ld64(b->x + i);
    if (x != y) return __builtin_bswap64(x) < __builtin_bswap64(y) ? -1 : 1;
  }
  return 0;
}

/* ---- PDA ----------------------------------------------------------------- */
static inline uint64_t ts_require_pda(const TsAccount *a, const SolSignerSeed *seeds, int n,
                                      const SolPubkey *program_id) {
  SolPubkey derived;
  if (ts_create_pda_address(seeds, n, program_id, &derived) != SUCCESS || !ts_key_eq(&derived, &a->key))
    TS_FAIL(TS_ERR_SEEDS, "TypeSOL: PDA seeds do not match account");
  return SUCCESS;
}
static inline uint64_t ts_require_pda_fit(const TsAccount *a, const SolSignerSeed *seeds, int n, const SolPubkey *program_id) {
  SolPubkey derived;
  if (ts_create_pda_address_fit(seeds, n, program_id, &derived) != SUCCESS || !ts_key_eq(&derived, &a->key))
    TS_FAIL(TS_ERR_SEEDS, "TypeSOL: PDA seeds do not match account");
  return SUCCESS;
}

/* ---- System program CPIs ------------------------------------------------- */
static inline uint64_t ts_system_transfer_signed(TsParams *params, TsAccount *from, TsAccount *to,
                                                 uint64_t lamports, const SolSignerSeed *seeds, int nseeds) {
  uint8_t data[12];
  uint32_t tag = 2;
  ts_memcpy(data, &tag, 4);
  ts_memcpy(data + 4, &lamports, 8);
  SolAccountMeta metas[2] = {{&from->key, true, true}, {&to->key, true, false}};
  SolInstruction ix = {(SolPubkey *)&TS_SYSTEM_PROGRAM_ID, metas, 2, data, sizeof(data)};
  if (nseeds == 0) return ts_invoke(params, &ix, NULL, 0);
  SolSignerSeeds signer = {seeds, (uint64_t)nseeds};
  return ts_invoke(params, &ix, &signer, 1);
}

static inline uint64_t ts_system_transfer(TsParams *params, TsAccount *from, TsAccount *to,
                                          uint64_t lamports) {
  return ts_system_transfer_signed(params, from, to, lamports, NULL, 0);
}

/*
 * Create `acct` as a PDA of this program, owned by `owner` (Anchor's `init` with `owner = …`). `seeds` must have room
 * for one extra entry: the bump is appended there.
 */
static inline uint64_t ts_create_pda_owned(TsParams *params, TsAccount *payer, TsAccount *acct,
                                           SolSignerSeed *seeds, int n, const SolPubkey *owner, uint64_t space,
                                           uint8_t *bump_out) {
  SolPubkey derived;
  uint8_t bump;
  if (ts_find_pda_given(seeds, n, params->program_id, &derived, &bump) != SUCCESS ||
      !ts_key_eq(&derived, &acct->key))
    TS_FAIL(TS_ERR_SEEDS, "TypeSOL: PDA seeds do not match account");
  /* No check that the address is free: as Anchor's init, the System Program refuses one in use (AccountAlreadyInUse,
     custom 0), so a second create fails with the same error under both. */
  uint64_t lamports;
  TS_TRY(ts_minimum_balance(space, &lamports));
  seeds[n].addr = &bump;
  seeds[n].len = 1;
  SolSignerSeeds signer = {seeds, (uint64_t)(n + 1)};

  if (acct->lamports == 0) {
    uint8_t data[52];
    uint32_t tag = 0; /* CreateAccount */
    ts_memcpy(data, &tag, 4);
    ts_memcpy(data + 4, &lamports, 8);
    ts_memcpy(data + 12, &space, 8);
    ts_memcpy(data + 20, owner, 32);
    SolAccountMeta metas[2] = {{&payer->key, true, true}, {&acct->key, true, true}};
    SolInstruction ix = {(SolPubkey *)&TS_SYSTEM_PROGRAM_ID, metas, 2, data, sizeof(data)};
    TS_TRY(ts_invoke(params, &ix, &signer, 1));
  } else {
    /* Someone pre-funded the address (CreateAccount would fail): top up, allocate, assign. */
    if (ts_key_eq(&payer->key, &acct->key)) TS_FAIL(TS_ERR_INIT_PAYER, "TypeSOL: the payer cannot be the account created");
    if (acct->lamports < lamports) TS_TRY(ts_system_transfer(params, payer, acct, lamports - acct->lamports));
    uint8_t alloc[12];
    uint32_t alloc_tag = 8; /* Allocate */
    ts_memcpy(alloc, &alloc_tag, 4);
    ts_memcpy(alloc + 4, &space, 8);
    SolAccountMeta one[1] = {{&acct->key, true, true}};
    SolInstruction alloc_ix = {(SolPubkey *)&TS_SYSTEM_PROGRAM_ID, one, 1, alloc, sizeof(alloc)};
    TS_TRY(ts_invoke(params, &alloc_ix, &signer, 1));
    uint8_t assign[36];
    uint32_t assign_tag = 1; /* Assign */
    ts_memcpy(assign, &assign_tag, 4);
    ts_memcpy(assign + 4, owner, 32);
    SolInstruction assign_ix = {(SolPubkey *)&TS_SYSTEM_PROGRAM_ID, one, 1, assign, sizeof(assign)};
    TS_TRY(ts_invoke(params, &assign_ix, &signer, 1));
  }

  acct->data_len = space;
  *bump_out = bump;
  return SUCCESS;
}

/* Create `acct` as a PDA of this program, owned by it; writes the discriminator on success. */
static inline uint64_t ts_create_pda(TsParams *params, TsAccount *payer, TsAccount *acct,
                                     SolSignerSeed *seeds, int n, const uint8_t disc[8], uint64_t space,
                                     uint8_t *bump_out) {
  TS_TRY(ts_create_pda_owned(params, payer, acct, seeds, n, params->program_id, space, bump_out));
  ts_memcpy(acct->data, disc, 8);
  return SUCCESS;
}

/*
 * Create `acct` with `space` bytes owned by `owner` (a token program), funded by `payer`: a PDA of this program when
 * `n` > 0 (seeds without the bump; a pre-funded address is topped up, allocated and assigned), otherwise a new keypair
 * account that signed the transaction. Writes the bump (0 for a keypair).
 */
static inline uint64_t ts_create_owned(TsParams *params, TsAccount *payer, TsAccount *acct, SolSignerSeed *seeds, int n,
                                       const SolPubkey *owner, uint64_t space, uint8_t *bump_out) {
  uint8_t bump = 0;
  if (n > 0) {
    SolPubkey derived;
    if (ts_find_pda_given(seeds, n, params->program_id, &derived, &bump) != SUCCESS || !ts_key_eq(&derived, &acct->key))
      TS_FAIL(TS_ERR_SEEDS, "TypeSOL: PDA seeds do not match account");
    seeds[n].addr = &bump;
    seeds[n].len = 1;
  } else if (!acct->is_signer) {
    TS_FAIL(TS_ERR_NOT_SIGNER, "TypeSOL: a new keypair account must sign");
  }
  /* No check that the address is free: as Anchor's init, the System Program refuses one in use (AccountAlreadyInUse,
     custom 0), so a second create fails with the same error under both. */
  uint64_t lamports;
  TS_TRY(ts_minimum_balance(space, &lamports));
  SolSignerSeeds signer = {seeds, (uint64_t)(n + 1)};
  SolSignerSeeds *signers = n > 0 ? &signer : NULL;
  int nsigners = n > 0 ? 1 : 0;
  if (acct->lamports == 0) {
    uint8_t data[52];
    uint32_t tag = 0; /* CreateAccount */
    ts_memcpy(data, &tag, 4);
    ts_memcpy(data + 4, &lamports, 8);
    ts_memcpy(data + 12, &space, 8);
    ts_memcpy(data + 20, owner, 32);
    SolAccountMeta metas[2] = {{&payer->key, true, true}, {&acct->key, true, true}};
    SolInstruction ix = {(SolPubkey *)&TS_SYSTEM_PROGRAM_ID, metas, 2, data, sizeof(data)};
    TS_TRY(ts_invoke(params, &ix, signers, nsigners));
  } else {
    if (ts_key_eq(&payer->key, &acct->key)) TS_FAIL(TS_ERR_INIT_PAYER, "TypeSOL: the payer cannot be the account created");
    if (acct->lamports < lamports) TS_TRY(ts_system_transfer(params, payer, acct, lamports - acct->lamports));
    uint8_t alloc[12];
    uint32_t alloc_tag = 8; /* Allocate */
    ts_memcpy(alloc, &alloc_tag, 4);
    ts_memcpy(alloc + 4, &space, 8);
    SolAccountMeta one[1] = {{&acct->key, true, true}};
    SolInstruction alloc_ix = {(SolPubkey *)&TS_SYSTEM_PROGRAM_ID, one, 1, alloc, sizeof(alloc)};
    TS_TRY(ts_invoke(params, &alloc_ix, signers, nsigners));
    uint8_t assign[36];
    uint32_t assign_tag = 1; /* Assign */
    ts_memcpy(assign, &assign_tag, 4);
    ts_memcpy(assign + 4, owner, 32);
    SolInstruction assign_ix = {(SolPubkey *)&TS_SYSTEM_PROGRAM_ID, one, 1, assign, sizeof(assign)};
    TS_TRY(ts_invoke(params, &assign_ix, signers, nsigners));
  }
  *bump_out = bump;
  return SUCCESS;
}

/* InitializeMint2: decimals, mint authority, optional freeze authority. */
static inline uint64_t ts_token_init_mint(TsParams *params, TsAccount *tp, TsAccount *mint, uint8_t decimals,
                                          const SolPubkey *authority, const SolPubkey *freeze) {
  uint8_t data[67];
  data[0] = 20;
  data[1] = decimals;
  ts_memcpy(data + 2, authority, 32);
  data[34] = freeze ? 1 : 0;
  if (freeze) ts_memcpy(data + 35, freeze, 32);
  SolAccountMeta metas[1] = {{&mint->key, true, false}};
  SolInstruction ix = {(SolPubkey *)&tp->key, metas, 1, data, freeze ? 67 : 35};
  return ts_invoke(params, &ix, NULL, 0);
}

/* Bytes a token account of `mint` needs: 165 under SPL Token, Token-2022's GetAccountDataSize answer otherwise
   (a mint's extensions can add account extensions). */
static inline uint64_t ts_token_account_space(TsParams *params, TsAccount *tp, TsAccount *mint, uint64_t *space) {
  if (ts_key_eq(&tp->key, &TS_TOKEN_PROGRAM_ID)) {
    *space = TS_TOKEN_ACCOUNT_LEN;
    return SUCCESS;
  }
  uint8_t data[1] = {21}; /* GetAccountDataSize */
  SolAccountMeta metas[1] = {{&mint->key, false, false}};
  SolInstruction ix = {(SolPubkey *)&tp->key, metas, 1, data, 1};
  TS_TRY(ts_invoke(params, &ix, NULL, 0));
  SolPubkey from;
  uint64_t size = 0;
  if (sol_get_return_data((uint8_t *)&size, 8, &from) != 8 || !ts_key_eq(&from, &tp->key))
    TS_FAIL(TS_ERR_TOKEN_ACCOUNT, "TypeSOL: the token program did not report an account size");
  *space = size;
  return SUCCESS;
}

/* InitializeAccount3: `acct` holds `mint` tokens for `owner`. */
static inline uint64_t ts_token_init_account(TsParams *params, TsAccount *tp, TsAccount *acct, TsAccount *mint, const SolPubkey *owner) {
  uint8_t data[33];
  data[0] = 18;
  ts_memcpy(data + 1, owner, 32);
  SolAccountMeta metas[2] = {{&acct->key, true, false}, {&mint->key, false, false}};
  SolInstruction ix = {(SolPubkey *)&tp->key, metas, 2, data, sizeof(data)};
  return ts_invoke(params, &ix, NULL, 0);
}

/* An existing account `init_if_needed` found: the PDA it must be (when seeds are given) and owned by token program `tp`. */
static inline uint64_t ts_token_existing(TsParams *params, TsAccount *acct, TsAccount *tp, SolSignerSeed *seeds, int n,
                                         uint8_t *bump_out) {
  *bump_out = 0;
  if (n > 0) {
    SolPubkey derived;
    if (ts_find_pda_given(seeds, n, params->program_id, &derived, bump_out) != SUCCESS || !ts_key_eq(&derived, &acct->key))
      TS_FAIL(TS_ERR_SEEDS, "TypeSOL: PDA seeds do not match account");
  }
  if (!ts_key_eq(&acct->owner, &tp->key)) TS_FAIL(TS_ERR_WRONG_OWNER, "TypeSOL: account not owned by the token program");
  return SUCCESS;
}

/* An existing mint must have these decimals and authorities (Anchor's mint:: constraints on init_if_needed). */
static inline uint64_t ts_check_mint_is(const TsAccount *mint, uint8_t decimals, const SolPubkey *authority, const SolPubkey *freeze) {
  const uint8_t *d = mint->data;
  uint32_t tag;
  ts_memcpy(&tag, d, 4);
  if (tag != 1 || !ts_key_eq((const SolPubkey *)(d + 4), authority)) TS_FAIL(TS_ERR_MINT_AUTHORITY, "TypeSOL: mint authority does not match");
  ts_memcpy(&tag, d + 46, 4);
  if (freeze ? (tag != 1 || !ts_key_eq((const SolPubkey *)(d + 50), freeze)) : tag != 0)
    TS_FAIL(TS_ERR_FREEZE_AUTHORITY, "TypeSOL: freeze authority does not match");
  if (d[44] != decimals) TS_FAIL(TS_ERR_MINT_DECIMALS, "TypeSOL: mint decimals do not match");
  return SUCCESS;
}

/*
 * Resize a program-owned account to `new_len` bytes (realloc). Growth is limited to 10 KiB past the
 * size the account had when the instruction started; new bytes are zeroed. When growing, `payer`
 * tops up the rent-exempt minimum through the System Program.
 */
static inline uint64_t ts_resize(TsParams *params, TsAccount *payer, TsAccount *acct, uint64_t new_len,
                                 uint64_t entry_len) {
  if (new_len > entry_len + MAX_PERMITTED_DATA_INCREASE)
    TS_FAIL(TS_ERR_REALLOC, "TypeSOL: account would grow more than 10 KiB in one instruction");
  uint64_t old_len = acct->data_len;
  if (new_len > old_len) {
    /* The payer always funds the extra rent, even when the account already holds enough lamports: those may be
       deposits, which must not become rent (and shrinking never pays anything back, see ts_realloc). */
    uint64_t rent[3], old_rent, new_rent;
    TS_TRY(ts_rent(rent)); /* read once: the sysvar cannot change within the instruction */
    TS_TRY(ts_minimum_balance_of(rent, old_len, &old_rent));
    TS_TRY(ts_minimum_balance_of(rent, new_len, &new_rent));
    if (new_rent > old_rent) {
      if (payer == NULL) TS_FAIL(TS_ERR_REALLOC, "TypeSOL: growing an account needs a payer");
      TS_TRY(ts_system_transfer(params, payer, acct, new_rent - old_rent));
    }
    ts_memzero_run(acct->data + old_len, new_len - old_len);
  }
  acct->data_len = new_len;
  return SUCCESS;
}

#ifdef TS_RECORD_ENTRY_LEN
/* A remaining account's data length when the instruction started (recorded by ts_deserialize). */
static inline __attribute__((always_inline)) uint64_t ts_entry_len(const TsAccount *a) { return *(const ts_u32_unaligned *)a->padding; }
#endif

/* resizeAccount(): the data length only (AccountInfo::resize), new bytes zeroed; no rent moves. */
static inline uint64_t ts_resize_raw(TsAccount *acct, uint64_t new_len, uint64_t entry_len) {
  if (new_len > entry_len + MAX_PERMITTED_DATA_INCREASE)
    TS_FAIL(TS_ERR_REALLOC, "TypeSOL: account would grow more than 10 KiB in one instruction");
  if (new_len > acct->data_len) ts_memzero_run(acct->data + acct->data_len, new_len - acct->data_len);
  acct->data_len = new_len;
  return SUCCESS;
}

/*
 * InitIfNeeded: create the PDA like ts_create_pda, or accept it when it already exists as this program's
 * account of the right type (owner, discriminator, size). The PDA is re-derived either way.
 */
/* realloc(): resize, keep at least `min_len`, refund the rent no longer needed to the payer on shrink. */
static inline uint64_t ts_realloc(TsParams *params, TsAccount *payer, TsAccount *acct, uint64_t new_len,
                                  uint64_t entry_len, uint64_t min_len) {
  if (new_len < min_len) TS_FAIL(TS_ERR_REALLOC, "TypeSOL: realloc below the account's struct size");
  /* Shrinking leaves every lamport in the account: who paid which rent is unknown here, so refunding the caller
     would let anyone grow-then-shrink their way into other people's deposits. The program can move the freed
     rent out itself (lamports), under its own authorization. */
  return ts_resize(params, payer, acct, new_len, entry_len);
}

/* `space` for a new account; an existing one needs `min_space` (less for a @layout borsh account). */
static inline uint64_t ts_create_pda_if_needed(TsParams *params, TsAccount *payer, TsAccount *acct,
                                               SolSignerSeed *seeds, int n, const uint8_t disc[8], uint64_t space,
                                               uint64_t min_space, uint8_t *bump_out, bool *created) {
  if (ts_key_eq(&acct->owner, params->program_id)) {
    SolPubkey derived;
    uint8_t bump;
    if (ts_find_pda_given(seeds, n, params->program_id, &derived, &bump) != SUCCESS ||
        !ts_key_eq(&derived, &acct->key))
      TS_FAIL(TS_ERR_SEEDS, "TypeSOL: PDA seeds do not match account");
    if (acct->data_len < min_space) TS_FAIL(TS_ERR_ACCOUNT_TOO_SMALL, "TypeSOL: account data too small");
    if (!ts_mem_eq(acct->data, disc, 8)) TS_FAIL(TS_ERR_DISCRIMINATOR, "TypeSOL: account discriminator mismatch");
    *bump_out = bump;
    *created = false;
    return SUCCESS;
  }
  *created = true;
  return ts_create_pda(params, payer, acct, seeds, n, disc, space, bump_out);
}

/* Move every lamport to `dest`, zero the data, shrink to 0 and hand back to System. */
static inline uint64_t ts_close(TsAccount *acct, TsAccount *dest) {
  uint64_t total;
  if (ts_add_overflow_u64(dest->lamports, acct->lamports, &total))
    TS_FAIL(TS_ERR_OVERFLOW, "TypeSOL: arithmetic overflow");
  dest->lamports = total;
  acct->lamports = 0;
  ts_memzero(acct->data, acct->data_len);
  acct->data_len = 0;
  ts_memcpy(&acct->owner, &TS_SYSTEM_PROGRAM_ID, 32);
  return SUCCESS;
}
/* ts_close for an account known to hold at least TS_ZERO_RUN_MIN bytes (its type's smallest size; TS_CLOSE decides
   when compiling): the data zeroed by the memset syscall. */
static inline uint64_t ts_close_big(TsAccount *acct, TsAccount *dest) {
  uint64_t total;
  if (ts_add_overflow_u64(dest->lamports, acct->lamports, &total))
    TS_FAIL(TS_ERR_OVERFLOW, "TypeSOL: arithmetic overflow");
  dest->lamports = total;
  acct->lamports = 0;
  sol_memset_(acct->data, 0, acct->data_len);
  acct->data_len = 0;
  ts_memcpy(&acct->owner, &TS_SYSTEM_PROGRAM_ID, 32);
  return SUCCESS;
}
#define TS_CLOSE(acct, dest, min) ((min) >= TS_ZERO_RUN_MIN ? ts_close_big((acct), (dest)) : ts_close((acct), (dest)))

/* A CPI to `program` (an account passed in), signed by one PDA when `nseeds` > 0. */
static inline uint64_t ts_cpi(TsParams *params, const TsAccount *program, uint8_t *data, uint64_t len,
                              SolAccountMeta *metas, uint64_t n, const SolSignerSeed *seeds, int nseeds) {
  SolInstruction ix = {(SolPubkey *)&program->key, metas, n, data, len};
  SolSignerSeeds signer = {seeds, (uint64_t)nseeds};
  return ts_invoke(params, &ix, &signer, nseeds > 0 ? 1 : 0);
}

/* A CPI whose account infos are `accounts` (one per meta, in order), as Rust's invoke_signed(&ix, &[a, b, …]) takes
   them: a meta may name an address other than its account's key (`named(account, address)`: a sysvar, as
   solana_program's stake instruction builders name them). The runtime looks each meta's key up among these infos only,
   so a slot holding another account fails the call (MissingAccount) as it fails the original's, wherever else in the
   instruction the named account is. */
static inline uint64_t ts_cpi_named(TsParams *params, const TsAccount *program, uint8_t *data, uint64_t len, SolAccountMeta *metas,
                                    uint64_t n, const TsAccount *const *accounts, const SolSignerSeed *seeds, int nseeds) {
  SolInstruction ix = {(SolPubkey *)&program->key, metas, n, data, len};
  SolSignerSeeds signer = {seeds, (uint64_t)nseeds};
  TS_INFOS_RESERVE(params, n);
  SolAccountInfo *infos = params->infos;
  for (uint64_t i = 0; i < n; i++) ts_info(accounts[i], &infos[i]);
  TS_OWNER_FORGET(params);
  return sol_invoke_signed(&ix, infos, n, &signer, nseeds > 0 ? 1 : 0);
}

/* ---- Token-2022 extensions (TLV after the 165-byte base and the account-type byte) ---- */
/* `a` must be a token-program mint (want 1) or account (want 2), or either (want 0): legacy SPL Token accounts
   simply have no extensions; a Token-2022 multisig or a foreign account is refused. */
static inline uint64_t ts_t22_layout(const TsAccount *a, uint8_t want) {
  bool t22 = ts_key_eq(&a->owner, &TS_TOKEN_2022_PROGRAM_ID);
  if (!t22 && !ts_key_eq(&a->owner, &TS_TOKEN_PROGRAM_ID)) TS_FAIL(TS_ERR_WRONG_OWNER, "TypeSOL: not a token program account");
  uint64_t n = a->data_len;
  if (n == TS_MULTISIG_LEN) TS_FAIL(TS_ERR_ACCOUNT_TOO_SMALL, "TypeSOL: a multisig, not a mint or token account");
  uint8_t kind;
  if (n == TS_MINT_LEN) kind = 1;
  else if (n == TS_TOKEN_ACCOUNT_LEN) kind = 2;
  else if (t22 && n > TS_TOKEN_ACCOUNT_LEN) kind = a->data[TS_TOKEN_ACCOUNT_LEN];
  else kind = 0;
  if ((kind != 1 && kind != 2) || (want != 0 && kind != want))
    TS_FAIL(TS_ERR_ACCOUNT_TOO_SMALL, want == 1 ? "TypeSOL: not a mint" : "TypeSOL: not a mint or token account");
  return SUCCESS;
}

static inline bool ts_t22_ext(const TsAccount *a, uint16_t type, uint64_t *off, uint64_t *len) {
  if (!ts_key_eq(&a->owner, &TS_TOKEN_2022_PROGRAM_ID) || a->data_len <= TS_TOKEN_ACCOUNT_LEN + 1) return false;
  uint64_t at = TS_TOKEN_ACCOUNT_LEN + 1;
  while (at + 4 <= a->data_len) {
    uint16_t t = (uint16_t)ts_read_le(a->data + at, 2);
    uint16_t n = (uint16_t)ts_read_le(a->data + at + 2, 2);
    if (t == 0) return false; /* uninitialized: end of the entries */
    if (at + 4 + n > a->data_len) return false;
    if (t == type) {
      *off = at + 4;
      *len = n;
      return true;
    }
    at += 4 + (uint64_t)n;
  }
  return false;
}

/* An OptionalNonZeroPubkey at `field` of extension `type` (zero means none). */
static inline bool ts_t22_key(const TsAccount *a, uint16_t type, uint64_t field, SolPubkey *out) {
  uint64_t off, len;
  if (!ts_t22_ext(a, type, &off, &len) || len < field + 32) return false;
  ts_memcpy(out, a->data + off + field, 32);
  static const SolPubkey zero = {{0}};
  return !ts_key_eq(out, &zero);
}

/* The transfer fee on `amount` for the current epoch (TransferFeeConfig, extension 1), like spl-token-2022. */
static inline uint64_t ts_t22_transfer_fee(const TsAccount *mint, uint64_t amount, uint64_t *out) {
  uint64_t off, len;
  *out = 0;
  if (!ts_t22_ext(mint, 1, &off, &len) || len < 108) return SUCCESS;
  uint64_t epoch;
  TS_TRY(ts_clock_u64(2, &epoch));
  const uint8_t *newer = mint->data + off + 90;
  const uint8_t *fee = epoch >= ts_read_le(newer, 8) ? newer : mint->data + off + 72;
  uint64_t maximum = ts_read_le(fee + 8, 8);
  uint64_t bps = ts_read_le(fee + 16, 2);
  if (bps == 0 || amount == 0) return SUCCESS;
  unsigned __int128 raw = ((unsigned __int128)amount * bps + 9999) / 10000;
  *out = raw > maximum ? maximum : (uint64_t)raw;
  return SUCCESS;
}

/* The TransferFee in force this epoch (TransferFeeConfig, extension 1): basis points and maximum, both 0 without one. */
static inline uint64_t ts_t22_epoch_fee(const TsAccount *mint, uint64_t *bps, uint64_t *maximum) {
  uint64_t off, len;
  *bps = 0;
  *maximum = 0;
  if (!ts_t22_ext(mint, 1, &off, &len) || len < 108) return SUCCESS;
  uint64_t epoch;
  TS_TRY(ts_clock_u64(2, &epoch));
  const uint8_t *newer = mint->data + off + 90;
  const uint8_t *fee = epoch >= ts_read_le(newer, 8) ? newer : mint->data + off + 72;
  *maximum = ts_read_le(fee + 8, 8);
  *bps = ts_read_le(fee + 16, 2);
  return SUCCESS;
}

/* The fee withheld when the recipient is to get `post` (spl-token-2022's calculate_inverse_epoch_fee): the amount to
   send, as calculate_pre_fee_amount finds it, then the fee on it. Fails (5100) where spl-token-2022 returns None. */
static inline uint64_t ts_t22_transfer_fee_inverse(const TsAccount *mint, uint64_t post, uint64_t *out) {
  uint64_t bps, maximum, pre;
  *out = 0;
  TS_TRY(ts_t22_epoch_fee(mint, &bps, &maximum));
  if (bps == 0) pre = post;
  else if (post == 0) pre = 0;
  else if (bps == 10000) {
    if (__builtin_add_overflow(maximum, post, &pre)) TS_FAIL(TS_ERR_OVERFLOW, "TypeSOL: transfer fee overflow");
  } else {
    unsigned __int128 raw = ((unsigned __int128)post * 10000 + (10000 - bps) - 1) / (10000 - bps);
    if (raw - post >= maximum) {
      if (__builtin_add_overflow(post, maximum, &pre)) TS_FAIL(TS_ERR_OVERFLOW, "TypeSOL: transfer fee overflow");
    } else {
      if (raw > UINT64_MAX) TS_FAIL(TS_ERR_OVERFLOW, "TypeSOL: transfer fee overflow");
      pre = (uint64_t)raw;
    }
  }
  if (bps == 0 || pre == 0) return SUCCESS;
  unsigned __int128 fee = ((unsigned __int128)pre * bps + 9999) / 10000;
  *out = fee > maximum ? maximum : (uint64_t)fee;
  return SUCCESS;
}

/* Whether every extension of a Token-2022 mint or account is one of `allowed` (true for legacy SPL Token ones). */
static inline bool ts_t22_extensions_within(const TsAccount *a, const uint16_t *allowed, uint64_t n) {
  if (!ts_key_eq(&a->owner, &TS_TOKEN_2022_PROGRAM_ID) || a->data_len <= TS_TOKEN_ACCOUNT_LEN + 1) return true;
  uint64_t at = TS_TOKEN_ACCOUNT_LEN + 1;
  while (at + 4 <= a->data_len) {
    uint16_t t = (uint16_t)ts_read_le(a->data + at, 2);
    uint16_t len = (uint16_t)ts_read_le(a->data + at + 2, 2);
    if (t == 0) return true; /* uninitialized: end of the entries */
    bool ok = false;
    for (uint64_t i = 0; i < n; i++) ok = ok || allowed[i] == t;
    if (!ok) return false;
    at += 4 + (uint64_t)len;
  }
  return true;
}

/* ---- Metaplex Core and Bubblegum ----------------------------------------- */
static const SolPubkey TS_MPL_CORE_ID = {{175, 84, 171, 16, 189, 151, 165, 66, 160, 158, 247, 179, 152, 137, 221, 12, 211, 148, 164, 204, 233, 223, 166, 205, 201, 126, 190, 45, 35, 91, 167, 72}};
static const SolPubkey TS_BUBBLEGUM_ID = {{152, 139, 128, 235, 121, 53, 40, 105, 178, 36, 116, 95, 89, 221, 191, 138, 38, 88, 202, 19, 220, 104, 129, 33, 38, 53, 28, 174, 7, 193, 165, 165}};

/* A Core asset (Key::AssetV1 = 1, owner at 1, update authority enum at 33: 2 = Collection + key). */
static inline uint64_t ts_core_asset(const TsAccount *a) {
  if (!ts_key_eq(&a->owner, &TS_MPL_CORE_ID)) TS_FAIL(TS_ERR_WRONG_OWNER, "TypeSOL: not a Metaplex Core account");
  if (a->data_len < 34 || a->data[0] != 1) TS_FAIL(TS_ERR_ACCOUNT_TOO_SMALL, "TypeSOL: not a Metaplex Core asset");
  return SUCCESS;
}

/* ---- SPL Token / Token-2022 CPIs ---------------------------------------- */
/* `program` is the token program account passed in (Tokenkeg or Token-2022). */
static inline uint64_t ts_token_cpi(TsParams *params, const TsAccount *program, uint8_t *data, uint64_t len,
                                    SolAccountMeta *metas, uint64_t n, const SolSignerSeed *seeds, int nseeds) {
  SolInstruction ix = {(SolPubkey *)&program->key, metas, n, data, len};
  SolSignerSeeds signer = {seeds, (uint64_t)nseeds};
  return ts_invoke(params, &ix, &signer, nseeds > 0 ? 1 : 0);
}

static inline uint64_t ts_token_transfer(TsParams *params, const TsAccount *program, TsAccount *from,
                                         TsAccount *to, TsAccount *authority, uint64_t amount,
                                         const SolSignerSeed *seeds, int n) {
  uint8_t data[9] = {3}; /* Transfer */
  ts_memcpy(data + 1, &amount, 8);
  SolAccountMeta metas[3] = {{&from->key, true, false}, {&to->key, true, false}, {&authority->key, false, true}};
  return ts_token_cpi(params, program, data, sizeof(data), metas, 3, seeds, n);
}

static inline uint64_t ts_token_transfer_checked(TsParams *params, const TsAccount *program,
                                                 TsAccount *from, TsAccount *mint, TsAccount *to,
                                                 TsAccount *authority, uint64_t amount, const SolSignerSeed *seeds,
                                                 int n) {
  uint8_t data[10] = {12}; /* TransferChecked */
  ts_memcpy(data + 1, &amount, 8);
  data[9] = mint->data[44];
  SolAccountMeta metas[4] = {
      {&from->key, true, false}, {&mint->key, false, false}, {&to->key, true, false}, {&authority->key, false, true}};
  return ts_token_cpi(params, program, data, sizeof(data), metas, 4, seeds, n);
}

static inline uint64_t ts_token_mint_to(TsParams *params, const TsAccount *program, TsAccount *mint,
                                        TsAccount *to, TsAccount *authority, uint64_t amount,
                                        const SolSignerSeed *seeds, int n) {
  uint8_t data[9] = {7}; /* MintTo */
  ts_memcpy(data + 1, &amount, 8);
  SolAccountMeta metas[3] = {{&mint->key, true, false}, {&to->key, true, false}, {&authority->key, false, true}};
  return ts_token_cpi(params, program, data, sizeof(data), metas, 3, seeds, n);
}

static inline uint64_t ts_token_burn(TsParams *params, const TsAccount *program, TsAccount *from,
                                     TsAccount *mint, TsAccount *authority, uint64_t amount,
                                     const SolSignerSeed *seeds, int n) {
  uint8_t data[9] = {8}; /* Burn */
  ts_memcpy(data + 1, &amount, 8);
  SolAccountMeta metas[3] = {{&from->key, true, false}, {&mint->key, true, false}, {&authority->key, false, true}};
  return ts_token_cpi(params, program, data, sizeof(data), metas, 3, seeds, n);
}

static inline uint64_t ts_token_close(TsParams *params, const TsAccount *program, TsAccount *account,
                                      TsAccount *dest, TsAccount *authority, const SolSignerSeed *seeds, int n) {
  uint8_t data[1] = {9}; /* CloseAccount */
  SolAccountMeta metas[3] = {{&account->key, true, false}, {&dest->key, true, false}, {&authority->key, false, true}};
  return ts_token_cpi(params, program, data, sizeof(data), metas, 3, seeds, n);
}

/* ---- Return data ----------------------------------------------------------- */
static inline uint64_t ts_return_data(const TsAccount *program, uint8_t *out, uint64_t size) {
  uint8_t buf[32];
  SolPubkey from;
  uint64_t n = sol_get_return_data(buf, sizeof(buf), &from);
  if (n != size || !ts_key_eq(&from, &program->key))
    TS_FAIL(TS_ERR_RETURN_DATA, "TypeSOL: missing or mismatched return data");
  ts_memcpy(out, buf, size);
  return SUCCESS;
}

/* Return data of exactly `size` bytes (a struct), copied straight into `out`. */
static inline uint64_t ts_return_data_exact(const TsAccount *program, void *out, uint64_t size) {
  SolPubkey from;
  uint64_t n = sol_get_return_data((uint8_t *)out, size, &from);
  if (n != size || !ts_key_eq(&from, &program->key))
    TS_FAIL(TS_ERR_RETURN_DATA, "TypeSOL: missing or mismatched return data");
  return SUCCESS;
}

/* ---- Crypto ---------------------------------------------------------------- */
static const SolPubkey TS_ED25519_PROGRAM_ID = {{3,125,70,214,124,147,251,190,18,249,66,143,131,141,64,255,5,112,116,73,39,244,138,100,252,202,112,68,128,0,0,0}};
static const SolPubkey TS_INSTRUCTIONS_SYSVAR_ID = {{6,167,213,23,24,123,209,102,53,218,212,4,85,253,194,192,193,36,198,143,33,86,117,165,219,186,203,95,8,0,0,0}};

/*
 * Merkle proof over keccak256 with sorted pairs (the OpenZeppelin MerkleProof convention used by most
 * airdrop tooling): node = keccak(min(a, b) || max(a, b)). `proof` holds `n` 32-byte siblings, unaligned.
 */
/*
 * Lexicographic byte order. (The SDK's sol_memcmp only answers "equal or not": it returns the
 * difference as uint8_t, so any difference is positive.)
 */
static inline int ts_bytes_cmp(const uint8_t *a, const uint8_t *b, uint64_t n) {
  uint64_t i = 0;
  for (; i + 8 <= n; i += 8) {
    uint64_t x = ts_ld64(a + i), y = ts_ld64(b + i);
    if (x != y) return __builtin_bswap64(x) < __builtin_bswap64(y) ? -1 : 1;
  }
  for (; i < n; i++)
    if (a[i] != b[i]) return a[i] < b[i] ? -1 : 1;
  return 0;
}

static inline bool ts_merkle_verify(const SolPubkey *leaf, const uint8_t *proof, uint32_t n, const SolPubkey *root) {
  uint8_t node[32];
  ts_memcpy(node, leaf, 32);
  for (uint32_t i = 0; i < n; i++) {
    uint8_t sib[32];
    ts_memcpy(sib, proof + (uint64_t)i * 32, 32);
    SolBytes pair[2];
    bool node_first = ts_bytes_cmp(node, sib, 32) <= 0;
    pair[0].addr = node_first ? node : sib;
    pair[1].addr = node_first ? sib : node;
    pair[0].len = 32;
    pair[1].len = 32;
    uint8_t out[32];
    sol_keccak256(pair, 2, out);
    ts_memcpy(node, out, 32);
  }
  return ts_mem_eq(node, root, 32);
}

/*
 * The Instructions sysvar: u16 count, u16 offsets[count], then per instruction u16 num_accounts,
 * num_accounts * (u8 flags: bit 0 signer, bit 1 writable; 32-byte key), 32-byte program id, u16 data_len, data; the
 * last two bytes of the account are the index of the instruction being executed. Everything here is the transaction
 * author's data: bounds-checked, never trusted for anything but what it says.
 */
typedef struct {
  const uint8_t *accounts; /* num_accounts * 33 bytes */
  const SolPubkey *program_id;
  const uint8_t *data;
  uint16_t num_accounts;
  uint16_t data_len;
} TsIx;

/* Instruction `index` of the transaction; false when out of range or malformed. */
static inline bool ts_ix_at(const TsAccount *ixs, uint64_t index, TsIx *out) {
  const uint8_t *d = ixs->data;
  uint64_t len = ixs->data_len;
  if (len < 2) return false;
  uint16_t count;
  ts_memcpy(&count, d, 2);
  if (index >= count || 2 + (uint64_t)count * 2 > len) return false;
  uint16_t at;
  ts_memcpy(&at, d + 2 + index * 2, 2);
  uint64_t p = at;
  if (p + 2 > len) return false;
  ts_memcpy(&out->num_accounts, d + p, 2);
  p += 2;
  out->accounts = d + p;
  p += (uint64_t)out->num_accounts * 33;
  if (p + 34 > len) return false;
  out->program_id = (const SolPubkey *)(d + p);
  p += 32;
  ts_memcpy(&out->data_len, d + p, 2);
  p += 2;
  if (p + out->data_len > len) return false;
  out->data = d + p;
  return true;
}
static inline uint64_t ts_ix_load(const TsAccount *ixs, uint64_t index, TsIx *out) {
  if (!ts_ix_at(ixs, index, out)) TS_FAIL(TS_ERR_INDEX, "TypeSOL: no such instruction in the transaction");
  return SUCCESS;
}
static inline uint64_t ts_ix_count(const TsAccount *ixs, uint64_t *out) {
  if (ixs->data_len < 2) TS_FAIL(TS_ERR_INDEX, "TypeSOL: empty instructions sysvar");
  uint16_t n;
  ts_memcpy(&n, ixs->data, 2);
  *out = n;
  return SUCCESS;
}
static inline uint64_t ts_ix_current(const TsAccount *ixs, uint64_t *out) {
  if (ixs->data_len < 4) TS_FAIL(TS_ERR_INDEX, "TypeSOL: empty instructions sysvar");
  uint16_t i;
  ts_memcpy(&i, ixs->data + ixs->data_len - 2, 2);
  *out = i;
  return SUCCESS;
}
static inline uint64_t ts_ix_account(const TsIx *ix, uint64_t i, const uint8_t **out) {
  if (i >= ix->num_accounts) TS_FAIL(TS_ERR_INDEX, "TypeSOL: the instruction has no account at that index");
  *out = ix->accounts + i * 33;
  return SUCCESS;
}
/* `n` bytes of the instruction's data at `off` (little-endian integers, keys). */
static inline uint64_t ts_ix_read(const TsIx *ix, uint64_t off, uint64_t n, void *out) {
  if (off > ix->data_len || n > ix->data_len - off) TS_FAIL(TS_ERR_INDEX, "TypeSOL: read past the end of the instruction's data");
  ts_memcpy(out, ix->data + off, n);
  return SUCCESS;
}
/* Is it `program`'s instruction with this 8-byte discriminator (Anchor's sha256("global:<name>")[..8])? */
static inline bool ts_ix_is(const TsIx *ix, const SolPubkey *program, const uint8_t disc[8]) {
  return ts_key_eq(ix->program_id, program) && ix->data_len >= 8 && ts_mem_eq(ix->data, disc, 8);
}
/* How deep in CPIs the program runs: 1 when the transaction calls it directly. */
extern uint64_t sol_get_stack_height(void);
/* The runtime's `abort` syscall (Rust's abort on SBF, e.g. the allocator's out-of-memory error): ProgramFailedToComplete,
 * logged as "SBF program panicked", with no location. */
extern __attribute__((noreturn)) void abort(void);
#ifdef TS_PANIC_PINOCCHIO
/* PANIC_STYLE "pinocchio": a Rust panic as pinocchio's `default_panic_handler!` hook reports it under std: the file of
 * the panic's location verbatim (`location.file()`, no line or column, no message), then "** PANICKED **", then std's
 * abort ("SBF program panicked"). One out-of-line copy: every panic site is a call with its file. */
static __attribute__((noinline, noreturn, cold, unused)) void ts_panic_file(const char *file, uint64_t len) {
  sol_log_(file, len);
  sol_log_("** PANICKED **", 14);
  abort();
}
#endif

/*
 * ---- BigVec (SPL's big_vec) ------------------------------------------------
 * Follows SPL Stake Pool's big_vec.rs (solana-program/stake-pool, program/src/big_vec.rs), licensed under the Apache
 * License, Version 2.0; see NOTICE.
 * The memmove syscall, for BigVec::retain's block moves as the Rust does: it costs max(10, n / 250) CU, where the
 * word loop of ts_memmove costs about n / 2 (a 1.4 MB validator list moves in a few thousand CU, not hundreds of
 * thousands). Overlapping ranges are allowed. The "no SDK byte loops" rule is about the SDK's C loops, not this.
 */
extern void sol_memmove_(void *dst, const void *src, uint64_t n);
/* copyData: the memmove syscall from TS_MEMCPY_SYSCALL_MIN bytes (the ranges may overlap), the word loop below it. */
static inline __attribute__((always_inline, unused)) void ts_memmove_bulk(void *dst, const void *src, uint64_t n) {
  if (n >= 32) sol_memmove_(dst, src, n);
  else ts_memmove(dst, src, n);
}
/* The memcpy syscall, for bulk copies of a length known only at run time (FixedVec.pushAll): max(10, n / 250) CU plus
 * the call, against about 0.74 CU a byte for ts_memcpy's word loop over unaligned data (measured: 1000 bytes of
 * instruction data), so copies under 32 bytes keep the loop. The ranges never overlap (a FixedVec's free slots and
 * another list, or its own elements). */
extern void sol_memcpy_(void *dst, const void *src, uint64_t n);
#define TS_MEMCPY_SYSCALL_MIN 32
static inline __attribute__((always_inline)) void ts_memcpy_bulk(void *dst, const void *src, uint64_t n) {
  if (n >= TS_MEMCPY_SYSCALL_MIN) sol_memcpy_(dst, src, n);
  else ts_memcpy(dst, src, n);
}
/* The memset syscall, for zeroing large regions (a local FixedVec's free slots, so bytes past its length read as zero
 * wherever its whole layout is copied: account data, events): max(10, n / 250) CU plus the call, against n / 8 stores
 * for ts_memzero's words (constant sizes unroll), so regions under 128 bytes keep the stores. */
extern void sol_memset_(void *dst, uint8_t c, uint64_t n);
#define TS_MEMSET_SYSCALL_MIN 128
static inline __attribute__((always_inline, unused)) void ts_memzero_bulk(void *dst, uint64_t n) {
  if (n >= TS_MEMSET_SYSCALL_MIN) sol_memset_(dst, 0, n);
  else ts_memzero(dst, n);
}
/* A copy of a size known when compiling (a whole local FixedVec): the syscall from TS_MEMCPY_CONST_MIN bytes, where
 * the unrolled words (a load and a store per 8 bytes) cost more than the call. */
#define TS_MEMCPY_CONST_MIN 128
static inline __attribute__((always_inline, unused)) void ts_memcpy_const(void *dst, const void *src, uint64_t n) {
  if (n >= TS_MEMCPY_CONST_MIN) sol_memcpy_(dst, src, n);
  else ts_memcpy(dst, src, n);
}
/* A BigVec's room: a BigVec struct is only ever a loadRaw view, which sits at a TsAccount's data, right after its
 * data_len (see TsAccount); the elements that fit in the account past the struct (its fixed fields and the length). */
static inline __attribute__((always_inline)) uint64_t ts_bigvec_cap(const uint8_t *data, uint64_t fixed, uint64_t elem) {
  uint64_t len = ts_ld64(data - 8);
  return len < fixed ? 0 : (len - fixed) / elem;
}
/* The same pointer, but one the optimizer cannot relate to `p`. BigVec::retain's scan loop steps one pointer over the
 * elements; its removal branch computes the moves from this copy, so clang's loop strength reduction does not rebuild
 * the scan around offsets the moves share (measured: 5 instructions per kept element, against 6 to 9 without). */
static inline __attribute__((always_inline)) uint8_t *ts_opaque_ptr(uint8_t *p) {
  __asm__("" : "+r"(p));
  return p;
}

/*
 * ---- A Rust panic as solana-program up to 1.17 reports it ----------------------------------------------------
 * The program's panic handler logs the PanicInfo ("panicked at '<msg>', <file>:<line>:<col>", Rust before 1.73) and
 * the runtime's abort ends the program ("SBF program panicked", ProgramFailedToComplete). The built-in
 * RedBlackTree panics this way, where lib-sokoban 0.3 does, with sokoban's own messages and source locations.
 */
static __attribute__((noinline, noreturn, unused)) void ts_rust_panic(const char *msg, uint64_t msg_len, const char *loc, uint64_t loc_len) {
  char line[160];
  uint64_t n = 0;
  const char *head = "panicked at '";
  for (uint64_t i = 0; head[i]; i++) line[n++] = head[i];
  for (uint64_t i = 0; i < msg_len && n < sizeof(line) - 4 - loc_len; i++) line[n++] = msg[i];
  line[n++] = '\'';
  line[n++] = ',';
  line[n++] = ' ';
  for (uint64_t i = 0; i < loc_len && n < sizeof(line); i++) line[n++] = loc[i];
  sol_log_(line, n);
  abort();
}
/* `msg` then the decimal digits of `v` (Rust's `panic!("Buffer is full, size {}", self.size)`). */
static __attribute__((noinline, noreturn, unused)) void ts_rust_panic_u64(const char *msg, uint64_t msg_len, uint64_t v, const char *loc, uint64_t loc_len) {
  char text[112];
  uint64_t n = 0;
  for (; n < msg_len && n < 88; n++) text[n] = msg[n];
  char digits[20];
  uint64_t d = 0;
  do {
    digits[d++] = (char)('0' + v % 10);
    v /= 10;
  } while (v);
  while (d) text[n++] = digits[--d];
  ts_rust_panic(text, n, loc, loc_len);
}
#define TS_RUST_PANIC(msg, loc) ts_rust_panic((msg), sizeof(msg) - 1, (loc), sizeof(loc) - 1)

/*
 * ---- RedBlackTree (lib-sokoban 0.3's RedBlackTree<K, V, N>, byte for byte) ------------------------------------
 * Ported from lib-sokoban 0.3.0 (https://github.com/jarry-xiao/sokoban), Copyright (c) 2022 Jarry Xiao, used under
 * the MIT License (the crate is "MIT OR Apache-2.0"); the licence text is in NOTICE.
 * At `base`: root u32 (0 = SENTINEL), padding [u32; 3], then the NodeAllocator: size u64, bump_index u32,
 * free_list_head u32, then N nodes. Node i (1-based) is at base + 32 + (i - 1) * stride: registers [u32; 4] =
 * [left, right, parent, color (0 black, 1 red)], then the key, then the value. These functions are sokoban's own,
 * statement for statement (red_black_tree.rs, node_allocator.rs), so every register, size, bump index and free-list
 * write is the one sokoban makes: the free list is LIFO through register 0 and ends at the bump index (not at 0);
 * a node taken from the bump index has no register written, one taken from the free list only register 0; removing a
 * node clears its registers and leaves its key and value bytes. `stride` is a constant at every call (the per-tree
 * functions the compiler writes), so a node's address is one multiply or shift. Every node index read is checked
 * against the capacity (as Rust's `nodes[i - 1]` is): a damaged tree panics instead of reading outside the account.
 */
typedef struct {
  uint8_t *base;
  uint64_t cap;
} TsRbt;
/* A node handed out by min / max / nodeAt / iteration: its index (0: none) and its first byte. */
typedef struct {
  uint8_t *node;
  uint32_t index;
} TsRbtEntry;
#define TS_RBT_ROOT(b) (*(ts_u32_unaligned *)(b))
#define TS_RBT_SIZE(b) (*(ts_u64_unaligned *)((b) + 16))
#define TS_RBT_BUMP(b) (*(ts_u32_unaligned *)((b) + 24))
#define TS_RBT_FREE(b) (*(ts_u32_unaligned *)((b) + 28))
#define TS_RBT_LEFT 0
#define TS_RBT_RIGHT 1
#define TS_RBT_PARENT 2
#define TS_RBT_COLOR 3

/* Rust's `&self.nodes[(i - 1) as usize]` out of range: index 0 underflows (overflow checks on), past N is out of bounds. */
static __attribute__((noinline, noreturn, unused)) void ts_rbt_bad_index(uint64_t cap, uint32_t i) {
  if (i == 0) TS_RUST_PANIC("attempt to subtract with overflow", "src/node_allocator.rs:255:21");
  char text[96];
  uint64_t n = 0;
  const char *a = "index out of bounds: the len is ";
  for (uint64_t k = 0; a[k]; k++) text[n++] = a[k];
  char digits[20];
  uint64_t d = 0, v = cap;
  do {
    digits[d++] = (char)('0' + v % 10);
    v /= 10;
  } while (v);
  while (d) text[n++] = digits[--d];
  const char *b = " but the index is ";
  for (uint64_t k = 0; b[k]; k++) text[n++] = b[k];
  ts_rust_panic_u64(text, n, (uint64_t)i - 1, "src/node_allocator.rs:255:10", 28);
}
static inline __attribute__((always_inline)) uint8_t *ts_rbt_node(const TsRbt *t, uint64_t stride, uint32_t i) {
  if ((uint64_t)i - 1 >= t->cap) ts_rbt_bad_index(t->cap, i);
  return t->base + 32 + ((uint64_t)i - 1) * stride;
}
/* allocator.get_register / set_register / connect: SENTINEL reads 0 and ignores writes. */
/* Node i's first byte, for an index already checked against the capacity (a walk checks each node once, when it
   steps onto it). */
static inline __attribute__((always_inline)) uint8_t *ts_rbt_node_checked(const TsRbt *t, uint64_t stride, uint32_t i) {
  return t->base + 32 + ((uint64_t)i - 1) * stride;
}
static inline __attribute__((always_inline)) uint32_t ts_rbt_reg(const TsRbt *t, uint64_t stride, uint32_t i, uint32_t r) {
  return i ? ((ts_u32_unaligned *)ts_rbt_node(t, stride, i))[r] : 0;
}
static inline __attribute__((always_inline)) void ts_rbt_set(const TsRbt *t, uint64_t stride, uint32_t i, uint32_t r, uint32_t v) {
  if (i) ((ts_u32_unaligned *)ts_rbt_node(t, stride, i))[r] = v;
}
/* _connect(parent, child, dir): parent's register `dir` takes the child (0 too), the child's parent register the parent. */
static inline __attribute__((always_inline)) void ts_rbt_connect(const TsRbt *t, uint64_t stride, uint32_t parent, uint32_t child, uint32_t dir) {
  ts_rbt_set(t, stride, parent, dir, child);
  ts_rbt_set(t, stride, child, TS_RBT_PARENT, parent);
}
static inline __attribute__((always_inline)) bool ts_rbt_is_red(const TsRbt *t, uint64_t stride, uint32_t i) {
  return ts_rbt_reg(t, stride, i, TS_RBT_COLOR) == 1;
}
static inline __attribute__((always_inline)) bool ts_rbt_is_black(const TsRbt *t, uint64_t stride, uint32_t i) {
  return ts_rbt_reg(t, stride, i, TS_RBT_COLOR) == 0;
}
static inline __attribute__((always_inline)) uint32_t ts_rbt_child_dir(const TsRbt *t, uint64_t stride, uint32_t parent, uint32_t child) {
  uint32_t left = ts_rbt_reg(t, stride, parent, TS_RBT_LEFT);
  uint32_t right = ts_rbt_reg(t, stride, parent, TS_RBT_RIGHT);
  if (child == left) return TS_RBT_LEFT;
  if (child == right) return TS_RBT_RIGHT;
  TS_RUST_PANIC("Nodes are not connected", "src/red_black_tree.rs:429:13");
}
static inline __attribute__((always_inline)) void ts_rbt_rotate(const TsRbt *t, uint64_t stride, uint32_t parent, uint32_t dir) {
  uint32_t grandparent = ts_rbt_reg(t, stride, parent, TS_RBT_PARENT);
  uint32_t sibling = ts_rbt_reg(t, stride, parent, 1 - dir);
  if (sibling == 0) return;
  uint32_t child = ts_rbt_reg(t, stride, sibling, dir);
  ts_rbt_connect(t, stride, sibling, parent, dir);
  ts_rbt_connect(t, stride, parent, child, 1 - dir);
  if (grandparent != 0) {
    ts_rbt_connect(t, stride, grandparent, sibling, ts_rbt_child_dir(t, stride, grandparent, parent));
  } else {
    ts_rbt_set(t, stride, sibling, TS_RBT_PARENT, 0);
    TS_RBT_ROOT(t->base) = sibling;
  }
}
/* NodeAllocator::initialize: size, bump index and free list all 0, else "Cannot reinitialize NodeAllocator". */
static inline void ts_rbt_initialize(const TsRbt *t) {
  uint8_t *b = t->base;
  if (TS_RBT_SIZE(b) == 0 && TS_RBT_BUMP(b) == 0 && TS_RBT_FREE(b) == 0) {
    TS_RBT_BUMP(b) = 1;
    TS_RBT_FREE(b) = 1;
  } else {
    TS_RUST_PANIC("Cannot reinitialize NodeAllocator", "src/node_allocator.rs:249:13");
  }
}
/* NodeAllocator::add_node: the free list's head, or the bump index when the list is used up; then the key and value. */
static inline __attribute__((always_inline)) uint32_t ts_rbt_add_node(const TsRbt *t, uint64_t stride, const void *key, uint64_t ksz,
                                                                      const void *value, uint64_t vsz) {
  uint8_t *b = t->base;
  uint32_t i = TS_RBT_FREE(b);
  if (i == TS_RBT_BUMP(b)) {
    if ((uint64_t)TS_RBT_BUMP(b) == t->cap + 1) ts_rust_panic_u64("Buffer is full, size ", 21, TS_RBT_SIZE(b), "src/node_allocator.rs:269:17", 28);
    TS_RBT_BUMP(b) += 1;
    TS_RBT_FREE(b) = TS_RBT_BUMP(b);
  } else {
    uint8_t *n = ts_rbt_node(t, stride, i);
    TS_RBT_FREE(b) = ((ts_u32_unaligned *)n)[0];
    ((ts_u32_unaligned *)n)[0] = 0;
  }
  uint8_t *n = ts_rbt_node(t, stride, i);
  ts_memcpy(n + 16, key, ksz);
  ts_memcpy(n + 16 + ksz, value, vsz);
  TS_RBT_SIZE(b) += 1;
  return i;
}
static inline __attribute__((always_inline)) void ts_rbt_fix_insert(const TsRbt *t, uint64_t stride, uint32_t node) {
  while (ts_rbt_is_red(t, stride, ts_rbt_reg(t, stride, node, TS_RBT_PARENT))) {
    uint32_t parent = ts_rbt_reg(t, stride, node, TS_RBT_PARENT);
    uint32_t grandparent = ts_rbt_reg(t, stride, parent, TS_RBT_PARENT);
    if (grandparent == 0) {
      if (TS_RBT_ROOT(t->base) != parent) TS_RUST_PANIC("assertion failed: self.is_root(parent)", "src/red_black_tree.rs:503:17");
      break;
    }
    uint32_t dir = ts_rbt_child_dir(t, stride, grandparent, parent);
    uint32_t uncle = ts_rbt_reg(t, stride, grandparent, 1 - dir);
    if (ts_rbt_is_red(t, stride, uncle)) {
      ts_rbt_set(t, stride, uncle, TS_RBT_COLOR, 0);
      ts_rbt_set(t, stride, parent, TS_RBT_COLOR, 0);
      ts_rbt_set(t, stride, grandparent, TS_RBT_COLOR, 1);
      node = grandparent;
    } else {
      if (ts_rbt_child_dir(t, stride, parent, node) == 1 - dir) {
        ts_rbt_rotate(t, stride, parent, dir);
        node = parent;
      }
      parent = ts_rbt_reg(t, stride, node, TS_RBT_PARENT);
      grandparent = ts_rbt_reg(t, stride, parent, TS_RBT_PARENT);
      ts_rbt_set(t, stride, parent, TS_RBT_COLOR, 0);
      ts_rbt_set(t, stride, grandparent, TS_RBT_COLOR, 1);
      ts_rbt_rotate(t, stride, grandparent, 1 - dir);
    }
  }
  ts_rbt_set(t, stride, TS_RBT_ROOT(t->base), TS_RBT_COLOR, 0);
}
/* _insert's new leaf under `parent` (on side `dir`): red, linked, then _fix_insert unless the parent is the root. */
static inline __attribute__((always_inline)) void ts_rbt_link_leaf(const TsRbt *t, uint64_t stride, uint32_t parent, uint32_t node, uint32_t dir) {
  ts_rbt_set(t, stride, node, TS_RBT_COLOR, 1);
  ts_rbt_connect(t, stride, parent, node, dir);
  if (ts_rbt_reg(t, stride, parent, TS_RBT_PARENT) != 0) ts_rbt_fix_insert(t, stride, node);
}
static inline __attribute__((always_inline)) uint32_t ts_rbt_find_min(const TsRbt *t, uint64_t stride, uint32_t node) {
  while (ts_rbt_reg(t, stride, node, TS_RBT_LEFT) != 0) node = ts_rbt_reg(t, stride, node, TS_RBT_LEFT);
  return node;
}
static inline __attribute__((always_inline)) uint32_t ts_rbt_find_max(const TsRbt *t, uint64_t stride, uint32_t node) {
  while (ts_rbt_reg(t, stride, node, TS_RBT_RIGHT) != 0) node = ts_rbt_reg(t, stride, node, TS_RBT_RIGHT);
  return node;
}
static inline __attribute__((always_inline)) void ts_rbt_transplant(const TsRbt *t, uint64_t stride, uint32_t target, uint32_t source) {
  uint32_t parent = ts_rbt_reg(t, stride, target, TS_RBT_PARENT);
  if (parent == 0) {
    TS_RBT_ROOT(t->base) = source;
    ts_rbt_set(t, stride, source, TS_RBT_PARENT, 0);
    return;
  }
  ts_rbt_connect(t, stride, parent, source, ts_rbt_child_dir(t, stride, parent, target));
}
static inline __attribute__((always_inline)) void ts_rbt_fix_remove(const TsRbt *t, uint64_t stride, uint32_t node, bool has_pd, uint32_t parent, uint32_t dir) {
  /* `parent_and_dir.unwrap_or({ … })` evaluates its argument first: a pure read here (node is SENTINEL whenever
     parent_and_dir is Some), kept for the panic it could raise on a damaged tree. */
  uint32_t p0 = ts_rbt_reg(t, stride, node, TS_RBT_PARENT);
  uint32_t d0 = ts_rbt_child_dir(t, stride, p0, node);
  if (!has_pd) {
    parent = p0;
    dir = d0;
  }
  for (;;) {
    uint32_t sibling = ts_rbt_reg(t, stride, parent, 1 - dir);
    if (ts_rbt_is_red(t, stride, sibling)) {
      ts_rbt_set(t, stride, sibling, TS_RBT_COLOR, 0);
      ts_rbt_set(t, stride, parent, TS_RBT_COLOR, 1);
      ts_rbt_rotate(t, stride, parent, dir);
      sibling = ts_rbt_reg(t, stride, parent, 1 - dir);
    }
    if (ts_rbt_is_black(t, stride, ts_rbt_reg(t, stride, sibling, TS_RBT_LEFT)) &&
        ts_rbt_is_black(t, stride, ts_rbt_reg(t, stride, sibling, TS_RBT_RIGHT))) {
      ts_rbt_set(t, stride, sibling, TS_RBT_COLOR, 1);
      node = parent;
    } else {
      if (ts_rbt_is_black(t, stride, ts_rbt_reg(t, stride, sibling, 1 - dir))) {
        ts_rbt_set(t, stride, ts_rbt_reg(t, stride, sibling, dir), TS_RBT_COLOR, 0);
        ts_rbt_set(t, stride, sibling, TS_RBT_COLOR, 1);
        ts_rbt_rotate(t, stride, sibling, 1 - dir);
        sibling = ts_rbt_reg(t, stride, parent, 1 - dir);
      }
      ts_rbt_set(t, stride, sibling, TS_RBT_COLOR, ts_rbt_reg(t, stride, parent, TS_RBT_COLOR));
      ts_rbt_set(t, stride, parent, TS_RBT_COLOR, 0);
      ts_rbt_set(t, stride, ts_rbt_reg(t, stride, sibling, 1 - dir), TS_RBT_COLOR, 0);
      ts_rbt_rotate(t, stride, parent, dir);
      node = TS_RBT_ROOT(t->base);
    }
    if (TS_RBT_ROOT(t->base) == node || ts_rbt_is_red(t, stride, node)) break;
    parent = ts_rbt_reg(t, stride, node, TS_RBT_PARENT);
    dir = ts_rbt_child_dir(t, stride, parent, node);
  }
  ts_rbt_set(t, stride, node, TS_RBT_COLOR, 0);
}
/* _remove_tree_node: unlink node `n` (a leaf, one child transplanted, or replaced by its predecessor), free it, rebalance. */
static inline __attribute__((always_inline)) void ts_rbt_remove_node(const TsRbt *t, uint64_t stride, uint32_t n) {
  uint8_t *b = t->base;
  bool black = ts_rbt_is_black(t, stride, n);
  uint32_t left = ts_rbt_reg(t, stride, n, TS_RBT_LEFT);
  uint32_t right = ts_rbt_reg(t, stride, n, TS_RBT_RIGHT);
  uint32_t pivot;
  bool has_pd = false;
  uint32_t pd_parent = 0, pd_dir = 0;
  if (ts_rbt_reg(t, stride, n, TS_RBT_LEFT) == 0 && ts_rbt_reg(t, stride, n, TS_RBT_RIGHT) == 0) {
    if (TS_RBT_ROOT(b) != n) {
      uint32_t parent = ts_rbt_reg(t, stride, n, TS_RBT_PARENT);
      uint32_t dir = ts_rbt_child_dir(t, stride, parent, n);
      ts_rbt_connect(t, stride, parent, 0, dir);
      pivot = 0;
      has_pd = true;
      pd_parent = parent;
      pd_dir = dir;
    } else {
      TS_RBT_ROOT(b) = 0;
      pivot = 0;
    }
  } else if (left == 0) {
    ts_rbt_transplant(t, stride, n, right);
    pivot = right;
  } else if (right == 0) {
    ts_rbt_transplant(t, stride, n, left);
    pivot = left;
  } else {
    uint32_t max_left = ts_rbt_find_max(t, stride, left);
    uint32_t max_left_parent = ts_rbt_reg(t, stride, max_left, TS_RBT_PARENT);
    uint32_t max_left_child = ts_rbt_reg(t, stride, max_left, TS_RBT_LEFT);
    black = ts_rbt_is_black(t, stride, max_left);
    if (ts_rbt_reg(t, stride, max_left, TS_RBT_PARENT) != n) {
      ts_rbt_transplant(t, stride, max_left, max_left_child);
      ts_rbt_connect(t, stride, max_left, ts_rbt_reg(t, stride, n, TS_RBT_LEFT), TS_RBT_LEFT);
      if (max_left_child == 0) {
        has_pd = true;
        pd_parent = max_left_parent;
        pd_dir = TS_RBT_RIGHT;
      }
    } else if (max_left_child == 0) {
      if (ts_rbt_reg(t, stride, max_left, TS_RBT_LEFT) != 0 || ts_rbt_reg(t, stride, max_left, TS_RBT_RIGHT) != 0)
        TS_RUST_PANIC("assertion failed: self.is_leaf(max_left)", "src/red_black_tree.rs:598:17");
      has_pd = true;
      pd_parent = max_left;
      pd_dir = TS_RBT_LEFT;
    }
    ts_rbt_transplant(t, stride, n, max_left);
    ts_rbt_connect(t, stride, max_left, ts_rbt_reg(t, stride, n, TS_RBT_RIGHT), TS_RBT_RIGHT);
    ts_rbt_set(t, stride, max_left, TS_RBT_COLOR, ts_rbt_reg(t, stride, n, TS_RBT_COLOR));
    pivot = max_left_child;
  }
  /* _remove_allocator_node: registers cleared, then onto the free list (key and value bytes stay). */
  ts_rbt_set(t, stride, n, TS_RBT_PARENT, 0);
  ts_rbt_set(t, stride, n, TS_RBT_COLOR, 0);
  ts_rbt_set(t, stride, n, TS_RBT_LEFT, 0);
  ts_rbt_set(t, stride, n, TS_RBT_RIGHT, 0);
  if (n != 0) {
    ts_rbt_set(t, stride, n, 0, TS_RBT_FREE(b));
    TS_RBT_FREE(b) = n;
    if (TS_RBT_SIZE(b) == 0) TS_RUST_PANIC("attempt to subtract with overflow", "src/node_allocator.rs:291:9");
    TS_RBT_SIZE(b) -= 1;
  }
  if (black) {
    if (TS_RBT_ROOT(b) == pivot)
      ts_rbt_set(t, stride, pivot, TS_RBT_COLOR, 0);
    else
      ts_rbt_fix_remove(t, stride, pivot, has_pd, pd_parent, pd_dir);
  }
}
/* For iteration: an in-order walk keeps at most the tree's height of nodes, under 64 for any red-black tree a u32
   index can address; a deeper (damaged) tree stops with a panic. */
#define TS_RBT_STACK 64
static __attribute__((noinline, noreturn, unused)) void ts_rbt_too_deep(void) {
  TS_RUST_PANIC("TypeSOL: RedBlackTree deeper than a red-black tree can be", "rbtree");
}

/*
 * Did an Ed25519 precompile instruction in this transaction verify `message` signed by `signer`?
 * Reads the Instructions sysvar (data: u16 count, u16 offsets[count], then per instruction
 * u16 num_accounts, num_accounts * (u8 flags, 32-byte key), 32-byte program id, u16 data_len, data).
 * The precompile has already checked the signature itself; we check it was over our pubkey and
 * message, with offsets pointing into the precompile's own data (instruction index 0xFFFF).
 */
static inline bool ts_ed25519_verified(const TsAccount *ixs, const SolPubkey *signer, TS_Str message) {
  if (ixs->data_len < 2) return false;
  uint16_t count;
  ts_memcpy(&count, ixs->data, 2);
  for (uint16_t i = 0; i < count; i++) {
    TsIx t;
    if (!ts_ix_at(ixs, i, &t)) return false;
    if (!ts_key_eq(t.program_id, &TS_ED25519_PROGRAM_ID) || t.data_len < 2) continue;
    uint16_t dlen = t.data_len;
    const uint8_t *ix = t.data;
    uint8_t nsig = ix[0];
    for (uint8_t k = 0; k < nsig; k++) {
      uint64_t o = 2 + (uint64_t)k * 14;
      if (o + 14 > dlen) break;
      uint16_t f[7];
      ts_memcpy(f, ix + o, 14); /* sig_off, sig_ix, pk_off, pk_ix, msg_off, msg_len, msg_ix */
      if (f[1] != 0xFFFF || f[3] != 0xFFFF || f[6] != 0xFFFF) continue;
      if ((uint64_t)f[2] + 32 > dlen || (uint64_t)f[4] + f[5] > dlen) continue;
      if (!ts_mem_eq(ix + f[2], signer, 32)) continue;
      if (f[5] != message.len || !ts_mem_eq(ix + f[4], message.ptr, message.len)) continue;
      return true;
    }
  }
  return false;
}

/* secp256k1: recover the signer of `hash` and compare with an Ethereum address left-padded to 32 bytes. */
static inline bool ts_secp256k1_verify(const SolPubkey *hash, uint64_t recovery_id, const SolPubkey *r, const SolPubkey *s,
                                       const SolPubkey *eth_address) {
  uint8_t sig[64];
  ts_memcpy(sig, r, 32);
  ts_memcpy(sig + 32, s, 32);
  /* Reject high-s signatures: (r, n - s) would otherwise verify too (malleability). */
  static const uint8_t half_n[32] = {0x7f, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff,
                                     0xff, 0xff, 0xff, 0xff, 0xff, 0x5d, 0x57, 0x6e, 0x73, 0x57, 0xa4,
                                     0x50, 0x1d, 0xdf, 0xe9, 0x2f, 0x46, 0x68, 0x1b, 0x20, 0xa0};
  if (ts_bytes_cmp((const uint8_t *)s, half_n, 32) > 0) return false;
  uint8_t pub[64];
  if (sol_secp256k1_recover((const uint8_t *)hash, recovery_id, sig, pub) != 0) return false;
  SolBytes b = {pub, 64};
  uint8_t h[32];
  sol_keccak256(&b, 1, h);
  static const uint8_t zero12[12] = {0};
  return ts_mem_eq(eth_address, zero12, 12) && ts_mem_eq((const uint8_t *)eth_address + 12, h + 12, 20);
}

/* ---- Heap: a bump allocator for strings built at runtime ----------------- */
/* The first 8 bytes of the 32 KiB heap hold the next free offset (the heap starts zeroed). */
/* The heap the program may use: 32 KiB, or what `const HEAP_SIZE_KIB = …` declared (clients must then request
   that heap frame with ComputeBudget requestHeapFrame). */
#ifndef TS_HEAP_LENGTH
#define TS_HEAP_LENGTH HEAP_LENGTH
#endif
static inline uint64_t ts_alloc(uint64_t n, uint8_t **out) {
  uint64_t *next = (uint64_t *)HEAP_START_ADDRESS;
  uint64_t at = *next == 0 ? 8 : *next;
  at = (at + 7) & ~(uint64_t)7;
  /* Not `at + n > …`: a size computed from untrusted lengths could wrap that sum. */
  if (at > TS_HEAP_LENGTH || n > TS_HEAP_LENGTH - at) TS_FAIL(TS_ERR_HEAP, "TypeSOL: out of heap");
  *next = at + n;
  *out = (uint8_t *)(HEAP_START_ADDRESS + at);
  return SUCCESS;
}

/* Return data of any size (Borsh, at most 1024 bytes) into a heap buffer: its bytes and length. */
static inline uint64_t ts_return_data_any(const TsAccount *program, uint8_t **out, uint64_t *len) {
  TS_TRY(ts_alloc(1024, out));
  SolPubkey from;
  uint64_t n = sol_get_return_data(*out, 1024, &from);
  if (n == 0 || n > 1024 || !ts_key_eq(&from, &program->key))
    TS_FAIL(TS_ERR_RETURN_DATA, "TypeSOL: missing or mismatched return data");
  *len = n;
  return SUCCESS;
}

/* A heap Vec (a Vec<T> in a @layout borsh struct, held on the heap while the instruction runs): room for at least
   `need` elements of `size` bytes, doubling as Rust's Vec does. Elements move when it grows (the compiler refuses
   references into it that would outlive a push). Bounded by the heap; the account bounds it when it is packed (3004).
   The generated code reads the Vec through its own struct type, of this layout: may_alias lets these accesses alias
   that type, so the build needs no -fno-strict-aliasing for the compiler to see the writes here. */
typedef struct __attribute__((packed, may_alias)) {
  uint32_t len;
  uint32_t cap;
  uint8_t *items;
} TsHeapVec;
static uint64_t ts_hvec_reserve(void *vec, uint64_t need, uint64_t size) {
  TsHeapVec *v = (TsHeapVec *)vec;
  if (need <= v->cap) return SUCCESS;
  uint64_t cap = v->cap ? (uint64_t)v->cap * 2 : 4;
  if (cap < need) cap = need;
  if (cap > 0xffffffffULL) TS_FAIL(TS_ERR_HEAP, "TypeSOL: out of heap");
  uint8_t *items;
  TS_TRY(ts_alloc(cap * size, &items));
  if (v->len) ts_memcpy(items, v->items, (uint64_t)v->len * size);
  v->items = items;
  v->cap = (uint32_t)cap;
  return SUCCESS;
}

#ifdef TS_SCRATCH_ON_HEAP
/* Room for `n` SolAccountInfo records in the CPI scratch, doubling (the heap is never freed). */
static uint64_t ts_infos_reserve(TsParams *params, uint64_t n) {
  if (n <= params->infos_cap) return SUCCESS;
  uint64_t cap = params->infos_cap ? params->infos_cap * 2 : 16;
  if (cap < n) cap = n;
  TS_TRY(ts_alloc(cap * sizeof(SolAccountInfo), (uint8_t **)&params->infos));
  params->infos_cap = cap;
  return SUCCESS;
}
static uint64_t ts_metas_scratch(TsParams *params, SolAccountMeta **out) {
  if (!params->metas) TS_TRY(ts_alloc(TS_MAX_ACCOUNTS * sizeof(SolAccountMeta), (uint8_t **)&params->metas));
  *out = params->metas;
  return SUCCESS;
}
#endif

/* The base-58^5 limbs of a value below 2^96 (the last 12 bytes of `in`; the first 20 are zero), by long division:
   cheaper there than the products of ts_base58_32. Five limbs hold it (58^25 > 2^96); the four above are zero. */
static __attribute__((noinline)) void ts_base58_low(const uint8_t *in, uint64_t r[9]) {
  const uint64_t R = 656356768ULL; /* 58^5 */
  uint64_t a = __builtin_bswap32(*(const ts_u32_unaligned *)(in + 20));
  uint64_t b = __builtin_bswap32(*(const ts_u32_unaligned *)(in + 24));
  uint64_t c = __builtin_bswap32(*(const ts_u32_unaligned *)(in + 28));
  for (int j = 0; j < 4; j++) r[j] = 0;
  for (int j = 8; j >= 4; j--) {
    uint64_t q = a / R, rem = a - q * R;
    a = q;
    uint64_t cur = (rem << 32) | b;
    q = cur / R;
    rem = cur - q * R;
    b = q;
    cur = (rem << 32) | c;
    q = cur / R;
    r[j] = cur - q * R;
    c = q;
  }
}

/*
 * Base58 text of a 32-byte value (a Pubkey or Hash in a template), on the heap. The value is eight big-endian u32 limbs
 * (limb i weighs 2^(32*(7-i))), turned into nine limbs of base 58^5 that give five digits each, at once: row i of T is
 * 2^(32*(7-i)) written in base 58^5, most significant limb first, so limb j of the result is the sum over i of
 * limb[i] * T[i][j] plus the carries from the limbs after it (Firedancer's fd_base58 does the same). A value below
 * 2^96 takes a long division instead (ts_base58_low). Both give the same text for every value
 * (test/language/base58.test.ts).
 */
static uint64_t ts_base58_32(const uint8_t *in, TS_Str *out) {
  static const char digits[] = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
  const uint64_t R = 656356768ULL; /* 58^5 */
  uint64_t r[9];
  if ((*(const ts_u64_unaligned *)in | *(const ts_u64_unaligned *)(in + 8) | *(const ts_u32_unaligned *)(in + 16)) == 0) {
    if ((*(const ts_u64_unaligned *)(in + 20) | *(const ts_u32_unaligned *)(in + 28)) == 0) {
      /* Zero (the System Program's address): a '1' for each byte. */
      uint8_t *p;
      TS_TRY(ts_alloc(32, &p));
      for (int i = 0; i < 4; i++) *(ts_u64_unaligned *)(p + 8 * i) = 0x3131313131313131ULL; /* "11111111" */
      *out = ts_str(p, 32);
      return SUCCESS;
    }
    ts_base58_low(in, r);
  } else {
    static const uint32_t T[8][9] = {
      {0u, 513735u, 77223048u, 437087610u, 300156666u, 605448490u, 214625350u, 141436834u, 379377856u},
      {0u, 0u, 78508u, 646269101u, 118408823u, 91512303u, 209184527u, 413102373u, 153715680u},
      {0u, 0u, 0u, 11997u, 486083817u, 3737691u, 294005210u, 247894721u, 289024608u},
      {0u, 0u, 0u, 0u, 1833u, 324463681u, 385795061u, 551597588u, 21339008u},
      {0u, 0u, 0u, 0u, 0u, 280u, 127692781u, 389432875u, 357132832u},
      {0u, 0u, 0u, 0u, 0u, 0u, 42u, 537767569u, 410450016u},
      {0u, 0u, 0u, 0u, 0u, 0u, 0u, 6u, 356826688u},
      {0u, 0u, 0u, 0u, 0u, 0u, 0u, 0u, 1u},
    };
    uint64_t limb[8];
    for (int i = 0; i < 8; i++) limb[i] = __builtin_bswap32(*(const ts_u32_unaligned *)(in + 4 * i)); /* big-endian words */
    for (int j = 0; j < 9; j++) {
      /* Each product is below 2^32 * 58^5 < 2^62, so four of them fit in 64 bits: two sums of four. */
      uint64_t a = 0, b = 0;
      for (int i = 0; i < 4; i++) a += limb[i] * (uint64_t)T[i][j];
      for (int i = 4; i < 8; i++) b += limb[i] * (uint64_t)T[i][j];
      r[j] = a % R + b % R;
      if (j > 0) r[j - 1] += a / R + b / R; /* column 0 of T is 0: r[0] gets only carries */
    }
    for (int j = 8; j > 0; j--) {
      r[j - 1] += r[j] / R;
      r[j] %= R;
    }
  }
  /* r[0] < 58^5 now, as the value is below 2^256 < 58^45. Five digits per limb from the first nonzero one (the limbs
     above it give none). */
  int top = 0;
  while (top < 8 && r[top] == 0) top++;
  /* Digits are written from the end of `buf`; 32 bytes need at most 44. */
  char buf[45];
  uint64_t pos = sizeof(buf);
  for (int j = 8; j >= top; j--) {
    uint64_t v = r[j];
    for (int k = 0; k < 5; k++) {
      buf[--pos] = digits[v % 58];
      v /= 58;
    }
  }
  /* Leading zero digits of the number are not printed; each leading zero byte is a '1'. */
  while (pos < sizeof(buf) && buf[pos] == '1') pos++;
  uint64_t zeros = 0;
  while (zeros < 32 && in[zeros] == 0) zeros++;
  uint64_t len = sizeof(buf) - pos;
  uint8_t *p;
  TS_TRY(ts_alloc(zeros + len, &p));
  for (uint64_t i = 0; i < zeros; i++) p[i] = '1';
  ts_memcpy(p + zeros, buf + pos, len);
  *out = ts_str(p, zeros + len);
  return SUCCESS;
}

/*
 * `s += …` on a local string: the pieces are copied right after `s` when it ends where the heap's free space starts
 * (it was the last thing allocated), and `s` grows in place; otherwise `s` and the pieces are joined into a new string.
 * Other views of the old `s` keep their length, so they still read the same bytes. The bytes written are past the
 * heap's top, where no view can point (ts_alloc is the only source of heap pointers and never hands out memory past
 * the top), so no piece is overwritten while it is copied.
 */
static uint64_t ts_str_append_parts(TS_Str *s, const TS_Str *parts, uint64_t n) {
  uint64_t *next = (uint64_t *)HEAP_START_ADDRESS;
  uint64_t add = 0;
  for (uint64_t i = 0; i < n; i++) add += parts[i].len;
  if (*next != 0 && s->len > 0 && (uint64_t)(s->ptr + s->len) == HEAP_START_ADDRESS + *next && add <= TS_HEAP_LENGTH - *next) {
    for (uint64_t i = 0; i < n; i++) {
      ts_memcpy((uint8_t *)s->ptr + s->len, parts[i].ptr, parts[i].len);
      s->len += parts[i].len;
    }
    *next += add;
    return SUCCESS;
  }
  uint8_t *p;
  TS_TRY(ts_alloc(s->len + add, &p));
  ts_memcpy(p, s->ptr, s->len);
  uint64_t at = s->len;
  for (uint64_t i = 0; i < n; i++) {
    ts_memcpy(p + at, parts[i].ptr, parts[i].len);
    at += parts[i].len;
  }
  *s = ts_str(p, at);
  return SUCCESS;
}

/* `s += b` (and `a + b`, with `s` a copy of `a`): the one-piece case of ts_str_append_parts. The piece comes as its
   pointer and length: `s += s` passes `*s` itself, and the SBF target hands a C struct argument over as a pointer to
   the caller's object without copying it (see passedByPointer in the compiler), so a struct `b` would change with `*s`. */
static uint64_t ts_str_append_n(TS_Str *s, const uint8_t *bp, uint64_t bl) {
  uint64_t *next = (uint64_t *)HEAP_START_ADDRESS;
  if (*next != 0 && s->len > 0 && (uint64_t)(s->ptr + s->len) == HEAP_START_ADDRESS + *next && bl <= TS_HEAP_LENGTH - *next) {
    ts_memcpy((uint8_t *)s->ptr + s->len, bp, bl);
    *next += bl;
    s->len += bl;
    return SUCCESS;
  }
  uint8_t *p;
  TS_TRY(ts_alloc(s->len + bl, &p));
  ts_memcpy(p, s->ptr, s->len);
  ts_memcpy(p + s->len, bp, bl);
  *s = ts_str(p, s->len + bl);
  return SUCCESS;
}
/* Always inlined, so `b` is read here, into scalars, before anything writes `*s`. */
static inline __attribute__((always_inline)) uint64_t ts_str_append(TS_Str *s, TS_Str b) { return ts_str_append_n(s, b.ptr, b.len); }

/* The pieces of a template literal, joined with one heap allocation and one copy each. */
static uint64_t ts_str_join(const TS_Str *parts, uint64_t n, TS_Str *out) {
  uint64_t total = 0;
  for (uint64_t i = 0; i < n; i++) total += parts[i].len;
  uint8_t *p;
  TS_TRY(ts_alloc(total, &p));
  uint64_t at = 0;
  for (uint64_t i = 0; i < n; i++) {
    ts_memcpy(p + at, parts[i].ptr, parts[i].len);
    at += parts[i].len;
  }
  *out = ts_str(p, total);
  return SUCCESS;
}

/* `a + b`: a new string (`a` grows in place when it is the newest heap string; its own view keeps its length). */
static inline uint64_t ts_str_concat(TS_Str a, TS_Str b, TS_Str *out) {
  *out = a;
  return ts_str_append(out, b);
}

/* Decimal text of an integer, on the heap. */
/* Copy a string's bytes to the heap (a stable value, independent of where the view pointed). */
static inline uint64_t ts_str_copy(TS_Str a, TS_Str *out) {
  uint8_t *p;
  TS_TRY(ts_alloc(a.len, &p));
  ts_memcpy(p, a.ptr, a.len);
  *out = ts_str(p, a.len);
  return SUCCESS;
}

/* floor or ceil of a * b / c through a 128-bit product; fails on c == 0 or a result above u64. */
static inline uint64_t ts_mul_div(uint64_t a, uint64_t b, uint64_t c, bool ceil, uint64_t *out) {
  if (c == 0) TS_FAIL(TS_ERR_DIV_ZERO, "TypeSOL: division by zero");
  unsigned __int128 p = (unsigned __int128)a * b;
  unsigned __int128 q = p / c;
  if (ceil && p % c != 0) q += 1;
  if (q > UINT64_MAX) TS_FAIL(TS_ERR_OVERFLOW, "TypeSOL: arithmetic overflow");
  *out = (uint64_t)q;
  return SUCCESS;
}

/* floor or ceil of a * b / c for u128 through a 256-bit product; fails on c == 0 or a result above u128. */
static uint64_t ts_mul_div_u128(unsigned __int128 a, unsigned __int128 b, unsigned __int128 c, bool ceil, unsigned __int128 *out) {
  if (c == 0) TS_FAIL(TS_ERR_DIV_ZERO, "TypeSOL: division by zero");
  const unsigned __int128 M = (unsigned __int128)UINT64_MAX;
  unsigned __int128 a0 = a & M, a1 = a >> 64, b0 = b & M, b1 = b >> 64;
  unsigned __int128 p00 = a0 * b0, p01 = a0 * b1, p10 = a1 * b0, p11 = a1 * b1;
  unsigned __int128 mid = (p00 >> 64) + (p01 & M) + (p10 & M);
  unsigned __int128 lo = (p00 & M) | (mid << 64);
  unsigned __int128 hi = p11 + (p01 >> 64) + (p10 >> 64) + (mid >> 64);
  unsigned __int128 q, r;
  if (hi == 0) {
    q = lo / c;
    r = lo % c;
  } else {
    /* The quotient fits in 128 bits only when hi < c; then long division of hi:lo by c, one bit at a time. */
    if (hi >= c) TS_FAIL(TS_ERR_OVERFLOW, "TypeSOL: arithmetic overflow");
    q = 0;
    r = hi;
    for (int i = 127; i >= 0; i--) {
      bool carry = (r >> 127) != 0;
      r = (r << 1) | ((lo >> i) & 1);
      if (carry || r >= c) {
        r -= c;
        q |= (unsigned __int128)1 << i;
      }
    }
  }
  if (ceil && r != 0) {
    if (q == ~(unsigned __int128)0) TS_FAIL(TS_ERR_OVERFLOW, "TypeSOL: arithmetic overflow");
    q += 1;
  }
  *out = q;
  return SUCCESS;
}

/* Integer square roots (floor), by Newton's method from an over-estimate. */
static inline uint64_t ts_isqrt_u64(uint64_t x) {
  if (x < 2) return x;
  uint64_t r = (uint64_t)1 << ((64 - __builtin_clzll(x) + 1) / 2);
  while (1) {
    uint64_t n = (r + x / r) / 2;
    if (n >= r) return r;
    r = n;
  }
}
static inline unsigned __int128 ts_isqrt_u128(unsigned __int128 x) {
  if (x < 2) return x;
  uint64_t hi = (uint64_t)(x >> 64);
  int bits = hi ? 128 - __builtin_clzll(hi) : 64 - __builtin_clzll((uint64_t)x);
  unsigned __int128 r = (unsigned __int128)1 << ((bits + 1) / 2);
  while (1) {
    unsigned __int128 n = (r + x / r) / 2;
    if (n >= r) return r;
    r = n;
  }
}

/* floor(sqrt(x)) of a u256 (the `uint` crate's U256::integer_sqrt): Newton's method from a power of two above it. */
static inline TsU256 ts_isqrt_u256(TsU256 x) {
  int top = 3;
  while (top > 0 && x.w[top] == 0) top--;
  if (top == 0 && x.w[0] < 2) return x;
  int bits = 64 * top + (64 - __builtin_clzll(x.w[top]));
  TsU256 r = ts_u256_shl(ts_u256_lit(1, 0, 0, 0), (uint64_t)((bits + 1) / 2));
  while (1) {
    TsU256 q = ts_u256_divmod(x, r, true), s;
    ts_u256_add(r, q, &s); /* r + x / r stays below 2^256: r <= 2^128 and x / r < 2^256 / r */
    TsU256 n = ts_u256_shr(s, 1);
    if (ts_u256_cmp(n, r) >= 0) return r;
    r = n;
  }
}

/* Decimal text of a 128-bit integer on the heap. */
static inline uint64_t ts_str_u128(unsigned __int128 v, bool negative, TS_Str *out) {
  char tmp[40];
  int n = 0;
  do {
    tmp[n++] = (char)('0' + (int)(v % 10));
    v /= 10;
  } while (v);
  if (negative) tmp[n++] = '-';
  uint8_t *p;
  TS_TRY(ts_alloc((uint64_t)n, &p));
  for (int i = 0; i < n; i++) p[i] = (uint8_t)tmp[n - 1 - i];
  *out = ts_str(p, (uint64_t)n);
  return SUCCESS;
}
static inline uint64_t ts_str_i128(__int128 v, TS_Str *out) {
  unsigned __int128 mag = v < 0 ? (unsigned __int128)0 - (unsigned __int128)v : (unsigned __int128)v;
  return ts_str_u128(mag, v < 0, out);
}

/* "00" … "99": two digits per division. */
static const char TS_DIGIT_PAIRS[201] =
    "00010203040506070809101112131415161718192021222324252627282930313233343536373839"
    "40414243444546474849505152535455565758596061626364656667686970717273747576777879"
    "8081828384858687888990919293949596979899";
static inline uint64_t ts_str_u64(uint64_t v, bool negative, TS_Str *out) {
  /* Written from the end, two digits at a time, then copied out in one go. */
  uint8_t tmp[21];
  int i = 21;
  while (v >= 100) {
    uint64_t q = v / 100, r = v - q * 100;
    tmp[--i] = (uint8_t)TS_DIGIT_PAIRS[2 * r + 1];
    tmp[--i] = (uint8_t)TS_DIGIT_PAIRS[2 * r];
    v = q;
  }
  if (v >= 10) {
    tmp[--i] = (uint8_t)TS_DIGIT_PAIRS[2 * v + 1];
    tmp[--i] = (uint8_t)TS_DIGIT_PAIRS[2 * v];
  } else
    tmp[--i] = (uint8_t)('0' + v);
  if (negative) tmp[--i] = '-';
  uint64_t n = (uint64_t)(21 - i);
  uint8_t *p;
  TS_TRY(ts_alloc(n, &p));
  ts_memcpy(p, tmp + i, n);
  *out = ts_str(p, n);
  return SUCCESS;
}
static inline uint64_t ts_str_i64(int64_t v, TS_Str *out) {
  uint64_t mag = v < 0 ? (uint64_t)(-(v + 1)) + 1 : (uint64_t)v;
  return ts_str_u64(mag, v < 0, out);
}

/* ---- Oracles ------------------------------------------------------------------ */
/* Pyth Solana Receiver (rec5EKMGg6MxZYaMdyBfgwp4d5rB9T1VQH5pJv5LtFJ), PriceUpdateV2 accounts. */
static const SolPubkey TS_PYTH_RECEIVER_ID = {{12,183,250,187,82,247,166,72,187,91,49,125,154,1,139,144,87,203,2,71,116,250,254,1,230,196,223,152,204,56,88,129}};
static const uint8_t TS_PYTH_PRICE_UPDATE_DISC[8] = {34, 241, 35, 99, 157, 126, 244, 205};

/*
 * PriceUpdateV2 (Borsh): disc 8 | write_authority 32 | verification_level (enum: 0 Partial{u8} = 2 bytes,
 * 1 Full = 1 byte) | PriceFeedMessage { feed_id 32, price i64, conf u64, exponent i32, publish_time i64,
 * prev_publish_time i64, ema_price i64, ema_conf u64 } | posted_slot u64. Returns the message offset.
 */
static inline uint64_t ts_pyth_message(const TsAccount *a, uint64_t *msg, bool *full) {
  if (!ts_key_eq(&a->owner, &TS_PYTH_RECEIVER_ID)) TS_FAIL(TS_ERR_WRONG_OWNER, "TypeSOL: not a Pyth price update (owner)");
  if (a->data_len < 8 + 32 + 1 + 84 || !ts_mem_eq(a->data, TS_PYTH_PRICE_UPDATE_DISC, 8))
    TS_FAIL(TS_ERR_DISCRIMINATOR, "TypeSOL: not a Pyth PriceUpdateV2 account");
  uint8_t level = a->data[40];
  if (level == 0) *msg = 42;
  else if (level == 1) *msg = 41;
  else TS_FAIL(TS_ERR_ORACLE, "TypeSOL: bad Pyth verification level");
  if (a->data_len < *msg + 84) TS_FAIL(TS_ERR_ACCOUNT_TOO_SMALL, "TypeSOL: Pyth price update too small");
  *full = level == 1;
  return SUCCESS;
}
static inline int64_t ts_le_i64(const uint8_t *p) {
  int64_t v;
  ts_memcpy(&v, p, 8);
  return v;
}

/* Like get_price_no_older_than: fully verified, matching feed id, publish_time + max_age >= now. */
/* expo: the exponent the caller scales by; checked when check_expo (a feed's exponent can change). */
static inline uint64_t ts_pyth_price(const TsAccount *a, const SolPubkey *feed, uint64_t max_age, bool check_expo, int32_t expo, int64_t *out) {
  uint64_t m;
  bool full;
  TS_TRY(ts_pyth_message(a, &m, &full));
  if (!full) TS_FAIL(TS_ERR_ORACLE, "TypeSOL: Pyth update is not fully verified");
  if (!ts_mem_eq(a->data + m, feed, 32)) TS_FAIL(TS_ERR_ORACLE, "TypeSOL: Pyth feed id mismatch");
  int64_t now;
  TS_TRY(ts_now(&now));
  int64_t published = ts_le_i64(a->data + m + 52);
  int64_t deadline;
  if (__builtin_add_overflow(published, (int64_t)(max_age > INT64_MAX ? INT64_MAX : max_age), &deadline)) deadline = INT64_MAX;
  if (deadline < now) TS_FAIL(TS_ERR_ORACLE, "TypeSOL: Pyth price is too old");
  if (check_expo) {
    int32_t e;
    ts_memcpy(&e, a->data + m + 48, 4);
    if (e != expo) TS_FAIL(TS_ERR_ORACLE, "TypeSOL: Pyth exponent is not the expected one");
  }
  *out = ts_le_i64(a->data + m + 32);
  return SUCCESS;
}

/* Switchboard On-Demand PullFeedAccountData (zero-copy, repr(C)). */
static const SolPubkey TS_SWITCHBOARD_MAINNET_ID = {{6,115,189,70,242,228,126,4,241,43,217,47,183,49,150,142,205,157,151,87,194,116,218,135,71,111,70,92,4,12,101,115}};
static const SolPubkey TS_SWITCHBOARD_DEVNET_ID = {{144,110,20,100,197,248,183,99,60,192,90,66,76,221,179,174,205,109,171,184,174,199,71,188,79,62,17,48,30,64,99,203}};
static const uint8_t TS_SWITCHBOARD_FEED_DISC[8] = {196, 27, 108, 196, 10, 215, 219, 40};
/* Offsets in account data (8-byte discriminator + struct): result.value (i128), result.num_samples, result.slot. */
#define TS_SB_RESULT_VALUE (8 + 2256)
#define TS_SB_RESULT_SAMPLES (8 + 2256 + 96)
#define TS_SB_RESULT_SLOT (8 + 2256 + 104)

/* RandomnessAccountData: discriminator, authority, queue, seed slot hash, seed_slot @104, oracle, reveal_slot @144,
   value[32] @152, reserved; 384 bytes. */
static const uint8_t TS_SWITCHBOARD_RANDOMNESS_DISC[8] = {10, 66, 229, 135, 220, 239, 217, 114};
#define TS_SB_RAND_SEED_SLOT 104
#define TS_SB_RAND_REVEAL_SLOT 144
#define TS_SB_RAND_VALUE 152

static inline uint64_t ts_check_sb_randomness(const TsAccount *a, bool devnet) {
  if (!ts_key_eq(&a->owner, devnet ? &TS_SWITCHBOARD_DEVNET_ID : &TS_SWITCHBOARD_MAINNET_ID))
    TS_FAIL(TS_ERR_WRONG_OWNER, "TypeSOL: not a Switchboard randomness account (owner)");
  if (a->data_len < 384 || !ts_mem_eq(a->data, TS_SWITCHBOARD_RANDOMNESS_DISC, 8))
    TS_FAIL(TS_ERR_DISCRIMINATOR, "TypeSOL: not a Switchboard RandomnessAccountData account");
  return SUCCESS;
}

/* The revealed value, only in the slot it was revealed in (Switchboard's get_value). */
static inline uint64_t ts_sb_randomness_value(const TsAccount *a, const uint8_t **out) {
  uint64_t clock[5];
  if (sol_get_clock_sysvar(clock) != SUCCESS) TS_FAIL(TS_ERR_SYSVAR, "TypeSOL: clock sysvar unavailable");
  if (ts_read_le(a->data + TS_SB_RAND_REVEAL_SLOT, 8) != clock[0])
    TS_FAIL(TS_ERR_ORACLE, "TypeSOL: the randomness was not revealed in this slot");
  *out = a->data + TS_SB_RAND_VALUE;
  return SUCCESS;
}

static inline uint64_t ts_check_switchboard(const TsAccount *a, bool devnet) {
  if (!ts_key_eq(&a->owner, devnet ? &TS_SWITCHBOARD_DEVNET_ID : &TS_SWITCHBOARD_MAINNET_ID))
    TS_FAIL(TS_ERR_WRONG_OWNER, "TypeSOL: not a Switchboard feed (owner)");
  if (a->data_len < TS_SB_RESULT_SLOT + 8 || !ts_mem_eq(a->data, TS_SWITCHBOARD_FEED_DISC, 8))
    TS_FAIL(TS_ERR_DISCRIMINATOR, "TypeSOL: not a Switchboard PullFeedAccountData account");
  return SUCCESS;
}

/*
 * The feed's current result (an 18-decimal fixed-point i128) scaled to `decimals`, if it has samples
 * and was produced within `max_stale_slots` slots of now.
 */
static inline uint64_t ts_switchboard_value(const TsAccount *a, uint64_t max_stale_slots, uint8_t decimals, uint8_t min_samples, int64_t *out) {
  if (decimals > 18) TS_FAIL(TS_ERR_ORACLE, "TypeSOL: at most 18 decimals");
  if (a->data[TS_SB_RESULT_SAMPLES] == 0 || a->data[TS_SB_RESULT_SAMPLES] < min_samples)
    TS_FAIL(TS_ERR_ORACLE, "TypeSOL: Switchboard feed has too few samples");
  uint64_t clock[5] = {0};
  if (sol_get_clock_sysvar(clock) != SUCCESS) TS_FAIL(TS_ERR_SYSVAR, "TypeSOL: clock sysvar unavailable");
  uint64_t slot = (uint64_t)ts_le_i64(a->data + TS_SB_RESULT_SLOT);
  uint64_t fresh_until;
  if (__builtin_add_overflow(slot, max_stale_slots, &fresh_until)) fresh_until = UINT64_MAX;
  if (fresh_until < clock[0]) TS_FAIL(TS_ERR_ORACLE, "TypeSOL: Switchboard value is stale");
  __int128 v;
  ts_memcpy(&v, a->data + TS_SB_RESULT_VALUE, 16);
  __int128 scale = 1;
  for (int i = decimals; i < 18; i++) scale *= 10;
  __int128 r = v / scale;
  if (r > (__int128)INT64_MAX || r < (__int128)INT64_MIN) TS_FAIL(TS_ERR_OVERFLOW, "TypeSOL: oracle value does not fit in i64");
  *out = (int64_t)r;
  return SUCCESS;
}

/* ---- Associated token accounts, token metadata, transfer hooks ------------------- */
static const SolPubkey TS_STAKE_PROGRAM_ID = {{6,161,216,23,145,55,84,42,152,52,55,189,254,42,122,178,85,127,83,92,138,120,114,43,104,164,157,192,0,0,0,0}};
static const SolPubkey TS_MEMO_PROGRAM_ID = {{5,74,83,90,153,41,33,6,77,36,232,113,96,218,56,124,124,53,181,221,188,146,187,129,228,31,168,64,65,5,68,141}};
static const SolPubkey TS_STAKE_HISTORY_ID = {{6,167,213,23,25,53,132,208,254,237,155,179,67,29,19,32,107,229,68,40,27,87,184,86,108,197,55,95,244,0,0,0}};
/* StakeHistory: u64 count, then (epoch, effective, activating, deactivating) u64 entries, newest first. The entry for
   `epoch` (field 1..3 of it), or 0 when it is not listed; `found` says which. */
static inline uint64_t ts_stake_history(const TsAccount *a, uint64_t epoch, int field, bool *found) {
  uint64_t n = a->data_len < 8 ? 0 : ts_read_le(a->data, 8);
  if (n > 0 && n > (a->data_len - 8) / 32) n = (a->data_len - 8) / 32;
  for (uint64_t i = 0; i < n; i++) {
    const uint8_t *e = a->data + 8 + 32 * i;
    if (ts_read_le(e, 8) == epoch) {
      *found = true;
      return ts_read_le(e + 8 * field, 8);
    }
  }
  *found = false;
  return 0;
}
static const SolPubkey TS_SLOT_HASHES_ID = {{6,167,213,23,25,47,10,175,198,242,101,227,251,119,204,122,218,130,197,41,208,190,59,19,110,45,0,85,32,0,0,0}};
static const SolPubkey TS_ATA_PROGRAM_ID = {{140,151,37,143,78,36,137,241,187,61,16,41,20,142,13,131,11,90,19,153,218,255,16,132,4,142,123,216,219,233,248,89}};
static const SolPubkey TS_MPL_METADATA_ID = {{11,112,101,177,227,209,124,69,56,157,82,127,107,4,195,205,88,184,108,115,26,160,253,181,73,182,209,188,3,248,41,70}};

/* ATA address: PDA of [owner, token_program, mint] under the Associated Token Account program. */
static inline uint64_t ts_ata_address(const SolPubkey *owner, const SolPubkey *mint, const SolPubkey *token_program, SolPubkey *out) {
  SolSignerSeed seeds[3] = {{(const uint8_t *)owner, 32}, {(const uint8_t *)token_program, 32}, {(const uint8_t *)mint, 32}};
  uint8_t bump;
  if (ts_find_pda_fit(seeds, 3, &TS_ATA_PROGRAM_ID, out, &bump) != SUCCESS)
    TS_FAIL(TS_ERR_SEEDS, "TypeSOL: cannot derive the associated token address");
  return SUCCESS;
}

/* Create (or, idempotent, keep) the ATA of `owner` for `mint`. Data: [] = Create, [1] = CreateIdempotent. */
static inline uint64_t ts_ata_create(TsParams *params, const TsAccount *program, TsAccount *payer, TsAccount *ata,
                                     TsAccount *owner, TsAccount *mint, TsAccount *system, TsAccount *token_program,
                                     bool idempotent) {
  uint8_t data[1] = {1};
  SolAccountMeta metas[6] = {{&payer->key, true, true},  {&ata->key, true, false},    {&owner->key, false, false},
                             {&mint->key, false, false}, {&system->key, false, false}, {&token_program->key, false, false}};
  SolInstruction ix = {(SolPubkey *)&program->key, metas, 6, data, idempotent ? 1 : 0};
  return ts_invoke(params, &ix, NULL, 0);
}

/* Append a Borsh string to a heap buffer. */
static inline void ts_put_str(uint8_t *buf, uint64_t *at, TS_Str s) {
  uint32_t n = (uint32_t)s.len;
  ts_memcpy(buf + *at, &n, 4);
  ts_memcpy(buf + *at + 4, s.ptr, s.len);
  *at += 4 + s.len;
}

/*
 * Token-2022 metadata extension (spl-token-metadata-interface Initialize) on a mint whose MetadataPointer
 * points at itself: data = sha256("spl_token_metadata_interface:initialize_account")[..8] | name | symbol | uri.
 * Accounts: metadata (the mint, writable), update authority, mint, mint authority (signer).
 */
static inline uint64_t ts_t22_init_metadata(TsParams *params, const TsAccount *program, TsAccount *mint,
                                            TsAccount *update_authority, TsAccount *mint_authority, TS_Str name,
                                            TS_Str symbol, TS_Str uri, const SolSignerSeed *seeds, int n) {
  uint8_t *data;
  TS_TRY(ts_alloc(8 + 12 + name.len + symbol.len + uri.len, &data));
  static const uint8_t disc[8] = {210, 225, 30, 162, 88, 184, 77, 141};
  ts_memcpy(data, disc, 8);
  uint64_t at = 8;
  ts_put_str(data, &at, name);
  ts_put_str(data, &at, symbol);
  ts_put_str(data, &at, uri);
  SolAccountMeta metas[4] = {{&mint->key, true, false}, {&update_authority->key, false, false}, {&mint->key, false, false}, {&mint_authority->key, false, true}};
  SolInstruction ix = {(SolPubkey *)&program->key, metas, 4, data, at};
  SolSignerSeeds signer = {seeds, (uint64_t)n};
  return ts_invoke(params, &ix, &signer, n > 0 ? 1 : 0);
}

/*
 * ---- Processed sibling instructions ----------------------------------------------------------------------------------
 * sol_get_processed_sibling_instruction, as solana-instruction's get_processed_sibling_instruction calls it: the
 * instructions the program that invoked this one has already invoked at this stack height (index 0 the latest), or the
 * transaction's earlier top-level instructions when this program runs at the top. A first call with zero lengths
 * reads the sizes, a second one the program id, data and accounts (Rust's AccountMeta: key, is_signer, is_writable),
 * which are copied to the heap in the Instructions sysvar's account layout (flags, then key) for TsIx.
 */
typedef struct {
  uint64_t data_len;
  uint64_t accounts_len;
} TsSiblingMeta;
extern uint64_t sol_get_processed_sibling_instruction(uint64_t index, TsSiblingMeta *meta, SolPubkey *program_id, uint8_t *data, uint8_t *accounts);

/* How many processed sibling instructions there are: indexes 0, 1, … until the syscall finds none. */
static __attribute__((unused)) uint64_t ts_sibling_count(void) {
  uint64_t n = 0;
  for (;;) {
    TsSiblingMeta meta = {0, 0};
    SolPubkey program;
    uint8_t data = 0;
    uint8_t account[34];
    if (sol_get_processed_sibling_instruction(n, &meta, &program, &data, account) != 1) return n;
    n++;
  }
}

static __attribute__((unused)) uint64_t ts_sibling_load(uint64_t index, TsIx *out) {
  TsSiblingMeta meta = {0, 0};
  SolPubkey *program;
  TS_TRY(ts_alloc(sizeof(SolPubkey), (uint8_t **)&program));
  uint8_t byte = 0;
  uint8_t account[34];
  if (sol_get_processed_sibling_instruction(index, &meta, program, &byte, account) != 1)
    TS_FAIL(TS_ERR_INDEX, "TypeSOL: no processed sibling instruction at that index");
  if (meta.data_len > 0xffff || meta.accounts_len > 0xffff) TS_FAIL(TS_ERR_INDEX, "TypeSOL: the sibling instruction is too large to read");
  uint8_t *data, *raw, *accounts;
  TS_TRY(ts_alloc(meta.data_len + 1, &data));
  TS_TRY(ts_alloc(meta.accounts_len * 34 + 1, &raw));
  TS_TRY(ts_alloc(meta.accounts_len * 33 + 1, &accounts));
  sol_get_processed_sibling_instruction(index, &meta, program, data, raw);
  for (uint64_t i = 0; i < meta.accounts_len; i++) {
    accounts[i * 33] = (uint8_t)((raw[i * 34 + 32] ? 1 : 0) | (raw[i * 34 + 33] ? 2 : 0));
    ts_memcpy(accounts + i * 33 + 1, raw + i * 34, 32);
  }
  out->accounts = accounts;
  out->program_id = program;
  out->data = data;
  out->num_accounts = (uint16_t)meta.accounts_len;
  out->data_len = (uint16_t)meta.data_len;
  return SUCCESS;
}

/*
 * ---- TransferChecked with a transfer hook's extra accounts ----------------------------------------------------------
 * Rust's `spl_token_2022::instruction::transfer_checked` followed, when the mint's TransferHook extension names a
 * program, by spl-transfer-hook-interface 2.1's `onchain::add_extra_accounts_for_execute_cpi` (with
 * spl-tlv-account-resolution 0.11's ExtraAccountMetaList::add_to_cpi_instruction), then `invoke_signed`. The extra
 * accounts are resolved from the hook's validation account (["extra-account-metas", mint] of the hook program) among
 * `ka[lo..hi]`, with the same refusals and codes as those crates: TransferHookError::IncorrectAccount when the hook
 * program is not among them, AccountResolutionError (2724315840 + n), TlvError::TypeNotFound, PodSliceError
 * BufferTooSmall (Custom(1)), InvalidAccountData and InvalidArgument. PDA seeds go to sol_try_find_program_address as
 * Rust's find_program_address sends them, and a failed search panics as it does.
 */
#define TS_HOOK_INCORRECT_ACCOUNT 2110272652u
#define TS_ACCT_RES(n) ((uint64_t)(2724315840u + (n)))
#define TS_ACCT_RES_INCORRECT_ACCOUNT TS_ACCT_RES(0)
#define TS_ACCT_RES_INVALID_BYTES_FOR_SEED TS_ACCT_RES(9)
#define TS_ACCT_RES_INSTRUCTION_DATA_TOO_SMALL TS_ACCT_RES(11)
#define TS_ACCT_RES_ACCOUNT_NOT_FOUND TS_ACCT_RES(12)
#define TS_ACCT_RES_ACCOUNT_DATA_TOO_SMALL TS_ACCT_RES(15)
#define TS_TLV_TYPE_NOT_FOUND 1202666432u

/* The program id of a Token-2022 mint's TransferHook extension (type 14: authority, program id), NULL for none. */
static __attribute__((unused)) const SolPubkey *ts_mint_hook_program(const TsAccount *mint) {
  if (!ts_key_eq(&mint->owner, &TS_TOKEN_2022_PROGRAM_ID)) return NULL;
  uint64_t off = 166;
  while (off + 4 <= mint->data_len) {
    uint64_t t = mint->data[off] | ((uint64_t)mint->data[off + 1] << 8);
    uint64_t len = mint->data[off + 2] | ((uint64_t)mint->data[off + 3] << 8);
    if (t == 0) return NULL;
    if (t == 14) {
      if (off + 4 + 64 > mint->data_len) return NULL;
      const SolPubkey *program = (const SolPubkey *)(mint->data + off + 4 + 32);
      for (int i = 0; i < 32; i++)
        if (program->x[i]) return program;
      return NULL; /* OptionalNonZeroPubkey: all zeros is None */
    }
    off += 4 + len;
  }
  return NULL;
}

static __attribute__((unused)) const TsAccount *ts_hook_find(const TsParams *params, uint64_t lo, uint64_t hi, const SolPubkey *key) {
  for (uint64_t i = lo; i < hi; i++)
    if (ts_key_eq(&params->ka[i]->key, key)) return params->ka[i];
  return NULL;
}

static __attribute__((unused)) uint64_t ts_token_transfer_checked_hook(TsParams *params, const TsAccount *program, TsAccount *from, TsAccount *mint,
                                               TsAccount *to, TsAccount *authority, uint64_t amount, uint64_t lo, uint64_t hi,
                                               const SolSignerSeed *seeds, int n) {
  uint8_t data[10] = {12}; /* TransferChecked */
  ts_memcpy(data + 1, &amount, 8);
  data[9] = mint->data[44];
  const SolPubkey *hook = ts_mint_hook_program(mint);
  if (!hook) {
    SolAccountMeta metas[4] = {{&from->key, true, false}, {&mint->key, false, false}, {&to->key, true, false}, {&authority->key, false, true}};
    return ts_token_cpi(params, program, data, sizeof(data), metas, 4, seeds, n);
  }
  const TsAccount *hook_program = ts_hook_find(params, lo, hi, hook);
  if (!hook_program) return TS_HOOK_INCORRECT_ACCOUNT;
  SolSignerSeed vseeds[2] = {{(const uint8_t *)"extra-account-metas", 19}, {mint->key.x, 32}};
  SolPubkey vaddr;
  uint8_t vbump;
  if (sol_try_find_program_address(vseeds, 2, hook, &vaddr, &vbump) != SUCCESS) sol_panic_("", 0, 0, 0);
  const TsAccount *validation = ts_hook_find(params, lo, hi, &vaddr);
  uint64_t count = 0;
  const uint8_t *list = NULL;
  if (validation) {
    const uint8_t *d = validation->data;
    uint64_t len = validation->data_len;
    /* TlvStateBorrowed::unpack: every entry must fit (zeros may follow the last) */
    uint64_t i = 0;
    while (i < len) {
      if (len < i + 8) {
        for (uint64_t k = i; k < len; k++)
          if (d[k]) return ERROR_INVALID_ACCOUNT_DATA;
        break;
      }
      bool zero = true;
      for (int k = 0; k < 8; k++)
        if (d[i + k]) zero = false;
      if (zero) break;
      if (len < i + 12) return ERROR_INVALID_ACCOUNT_DATA;
      uint64_t end = i + 12 + *(const ts_u32_unaligned *)(d + i + 8);
      if (end > len) return ERROR_INVALID_ACCOUNT_DATA;
      i = end;
    }
    /* get_first_bytes::<ExecuteInstruction>() */
    static const uint8_t exec_disc[8] = {105, 37, 101, 197, 75, 251, 102, 26};
    uint64_t at = 0;
    bool found = false;
    while (at < len) {
      if (len < at + 12) return ERROR_INVALID_ACCOUNT_DATA;
      bool zero = true, match = true;
      for (int k = 0; k < 8; k++) {
        if (d[at + k]) zero = false;
        if (d[at + k] != exec_disc[k]) match = false;
      }
      if (match) {
        found = true;
        break;
      }
      if (zero) return TS_TLV_TYPE_NOT_FOUND;
      at = at + 12 + *(const ts_u32_unaligned *)(d + at + 8);
    }
    if (!found) return ERROR_INVALID_ACCOUNT_DATA;
    uint64_t vlen = *(const ts_u32_unaligned *)(d + at + 8);
    if (len < at + 12 + vlen) return ERROR_INVALID_ACCOUNT_DATA;
    /* ListView<ExtraAccountMeta, PodU32>::unpack */
    if (vlen < 4) return 1; /* PodSliceError::BufferTooSmall */
    if ((vlen - 4) % 35 != 0) return ERROR_INVALID_ARGUMENT;
    count = *(const ts_u32_unaligned *)(d + at + 12);
    if (count > (vlen - 4) / 35) return 1;
    list = d + at + 16;
  }
  /* The execute instruction's accounts as resolution reads them: source, mint, destination, authority, the validation
     account (all read-only), then each extra account as it is resolved. */
  const TsAccount **ex = NULL;
  bool *exw = NULL;
  SolAccountMeta *metas = NULL;
  TS_TRY(ts_alloc((5 + count) * sizeof(TsAccount *) + 1, (uint8_t **)&ex));
  TS_TRY(ts_alloc(5 + count + 1, (uint8_t **)&exw));
  TS_TRY(ts_alloc((6 + count) * sizeof(SolAccountMeta) + 1, (uint8_t **)&metas));
  uint64_t exn = 5;
  ex[0] = from, ex[1] = mint, ex[2] = to, ex[3] = authority, ex[4] = validation;
  for (int k = 0; k < 5; k++) exw[k] = false;
  uint8_t ixdata[16];
  static const uint8_t exec_disc2[8] = {105, 37, 101, 197, 75, 251, 102, 26};
  ts_memcpy(ixdata, exec_disc2, 8);
  ts_memcpy(ixdata + 8, &amount, 8);
  for (uint64_t j = 0; j < count; j++) {
    const uint8_t *e = list + 35 * j;
    const uint8_t *cfg = e + 1;
    SolPubkey key;
    bool writable = e[34] != 0;
    if (e[0] == 0) {
      ts_memcpy(key.x, cfg, 32);
    } else if (e[0] == 1 || e[0] >= 128) {
      const SolPubkey *owner = hook;
      if (e[0] >= 128) {
        uint64_t idx = e[0] - 128;
        if (idx >= exn) return TS_ACCT_RES_ACCOUNT_NOT_FOUND;
        owner = &ex[idx]->key;
      }
      /* Seed::unpack_address_config, then resolve_pda */
      uint8_t kind[16], a0[16], a1[16], a2[16];
      int ns = 0;
      uint64_t i = 0;
      while (i < 32) {
        uint8_t dsc = cfg[i];
        uint64_t rest = 31 - i;
        if (dsc == 0) break;
        if (dsc == 1) {
          if (rest < 1 || rest - 1 < cfg[i + 1]) return TS_ACCT_RES_INVALID_BYTES_FOR_SEED;
          a0[ns] = (uint8_t)(i + 2), a1[ns] = cfg[i + 1];
          i += 2 + cfg[i + 1];
        } else if (dsc == 2) {
          if (rest < 2) return TS_ACCT_RES_INVALID_BYTES_FOR_SEED;
          a0[ns] = cfg[i + 1], a1[ns] = cfg[i + 2];
          i += 3;
        } else if (dsc == 3) {
          if (rest < 1) return TS_ACCT_RES_INVALID_BYTES_FOR_SEED;
          a0[ns] = cfg[i + 1];
          i += 2;
        } else if (dsc == 4) {
          if (rest < 3) return TS_ACCT_RES_INVALID_BYTES_FOR_SEED;
          a0[ns] = cfg[i + 1], a1[ns] = cfg[i + 2], a2[ns] = cfg[i + 3];
          i += 4;
        } else
          return ERROR_INVALID_ACCOUNT_DATA;
        kind[ns++] = dsc;
      }
      SolSignerSeed pseeds[16];
      for (int k = 0; k < ns; k++) {
        if (kind[k] == 1) pseeds[k] = (SolSignerSeed){cfg + a0[k], a1[k]};
        else if (kind[k] == 2) {
          if ((uint64_t)a0[k] + a1[k] > 16) return TS_ACCT_RES_INSTRUCTION_DATA_TOO_SMALL;
          pseeds[k] = (SolSignerSeed){ixdata + a0[k], a1[k]};
        } else if (kind[k] == 3) {
          if (a0[k] >= exn) return TS_ACCT_RES_ACCOUNT_NOT_FOUND;
          pseeds[k] = (SolSignerSeed){ex[a0[k]]->key.x, 32};
        } else {
          if (a0[k] >= exn) return TS_ACCT_RES_ACCOUNT_NOT_FOUND;
          if (ex[a0[k]]->data_len < (uint64_t)a1[k] + a2[k]) return TS_ACCT_RES_ACCOUNT_DATA_TOO_SMALL;
          pseeds[k] = (SolSignerSeed){ex[a0[k]]->data + a1[k], a2[k]};
        }
      }
      uint8_t bump;
      if (sol_try_find_program_address(pseeds, ns, owner, &key, &bump) != SUCCESS) sol_panic_("", 0, 0, 0);
    } else if (e[0] == 2) {
      /* PubkeyData: from the instruction data (16 bytes, too short for a key) or from an account's data */
      if (cfg[0] == 1) return TS_ACCT_RES_INSTRUCTION_DATA_TOO_SMALL;
      if (cfg[0] != 2) return ERROR_INVALID_ACCOUNT_DATA;
      if (cfg[1] >= exn) return TS_ACCT_RES_ACCOUNT_NOT_FOUND;
      if (ex[cfg[1]]->data_len < (uint64_t)cfg[2] + 32) return TS_ACCT_RES_ACCOUNT_DATA_TOO_SMALL;
      ts_memcpy(key.x, ex[cfg[1]]->data + cfg[2], 32);
    } else
      return ERROR_INVALID_ACCOUNT_DATA;
    /* de_escalate_account_meta: read-only when every earlier mention of the key is; never a signer */
    bool seen = false, any_writable = false;
    for (uint64_t k = 0; k < exn; k++)
      if (ts_key_eq(&ex[k]->key, &key)) seen = true, any_writable = any_writable || exw[k];
    if (seen && !any_writable) writable = false;
    const TsAccount *acct = ts_hook_find(params, lo, hi, &key);
    if (!acct) return TS_ACCT_RES_INCORRECT_ACCOUNT;
    ex[exn] = acct;
    exw[exn++] = writable;
  }
  uint64_t m = 0;
  metas[m++] = (SolAccountMeta){&from->key, true, false};
  metas[m++] = (SolAccountMeta){&mint->key, false, false};
  metas[m++] = (SolAccountMeta){&to->key, true, false};
  metas[m++] = (SolAccountMeta){&authority->key, false, true};
  if (validation) {
    for (uint64_t k = 5; k < exn; k++) metas[m++] = (SolAccountMeta){(SolPubkey *)&ex[k]->key, exw[k], false};
    metas[m++] = (SolAccountMeta){(SolPubkey *)&validation->key, false, false};
  }
  metas[m++] = (SolAccountMeta){(SolPubkey *)&hook_program->key, false, false};
  if (m > TS_MAX_ACCOUNTS) TS_FAIL(TS_ERR_TOO_MANY_ACCOUNTS, "TypeSOL: the transfer lists more accounts than the program's MAX_ACCOUNTS");
  return ts_token_cpi(params, program, data, sizeof(data), metas, m, seeds, n);
}

/* Metaplex metadata PDA: ["metadata", program, mint] under Token Metadata. */
static inline uint64_t ts_metadata_address(const SolPubkey *mint, SolPubkey *out) {
  SolSignerSeed seeds[3] = {{(const uint8_t *)"metadata", 8}, {(const uint8_t *)&TS_MPL_METADATA_ID, 32}, {(const uint8_t *)mint, 32}};
  uint8_t bump;
  if (ts_find_pda_fit(seeds, 3, &TS_MPL_METADATA_ID, out, &bump) != SUCCESS)
    TS_FAIL(TS_ERR_SEEDS, "TypeSOL: cannot derive the metadata address");
  return SUCCESS;
}

static inline uint64_t ts_master_edition_address(const SolPubkey *mint, SolPubkey *out) {
  SolSignerSeed seeds[4] = {{(const uint8_t *)"metadata", 8},
                            {(const uint8_t *)&TS_MPL_METADATA_ID, 32},
                            {(const uint8_t *)mint, 32},
                            {(const uint8_t *)"edition", 7}};
  uint8_t bump;
  if (ts_find_pda_fit(seeds, 4, &TS_MPL_METADATA_ID, out, &bump) != SUCCESS)
    TS_FAIL(TS_ERR_SEEDS, "TypeSOL: cannot derive the master edition address");
  return SUCCESS;
}

/*
 * Metaplex CreateMetadataAccountV3 (instruction 33): DataV2 { name, symbol, uri, seller_fee_basis_points u16,
 * creators Option<Vec<Creator>>, collection Option<Collection>, uses None }, is_mutable bool, collection_details
 * None, or Some(V1 { size: 0 }) when `sized_collection`.
 * `creators` holds `ncreators` packed Creator records (address, verified, share: 34 bytes); ncreators < 0 is None.
 * `collection` (NULL for None) is written unverified, as Metaplex requires at creation.
 * Accounts: metadata (w), mint, mint authority (s), payer (ws), update authority, system program.
 */
static inline uint64_t ts_mpl_create_v3(TsParams *params, const TsAccount *program, TsAccount *metadata,
                                        TsAccount *mint, TsAccount *mint_authority, TsAccount *payer,
                                        TsAccount *update_authority, TsAccount *system, TS_Str name, TS_Str symbol,
                                        TS_Str uri, uint16_t fee_bps, bool is_mutable, const uint8_t *creators, int ncreators,
                                        const SolPubkey *collection, bool sized_collection, const SolSignerSeed *seeds, int n) {
  uint8_t *data;
  uint64_t ncr = ncreators > 0 ? (uint64_t)ncreators : 0;
  TS_TRY(ts_alloc(1 + 12 + name.len + symbol.len + uri.len + 2 + (1 + 4 + 34 * ncr) + (1 + 33) + 1 + 1 + (1 + 9), &data));
  uint64_t at = 0;
  data[at++] = 33;
  ts_put_str(data, &at, name);
  ts_put_str(data, &at, symbol);
  ts_put_str(data, &at, uri);
  ts_memcpy(data + at, &fee_bps, 2);
  at += 2;
  if (ncreators < 0) {
    data[at++] = 0; /* creators: None */
  } else {
    data[at++] = 1;
    uint32_t count = (uint32_t)ncreators;
    ts_memcpy(data + at, &count, 4);
    at += 4;
    ts_memcpy(data + at, creators, 34 * ncr);
    at += 34 * ncr;
  }
  if (collection) {
    data[at++] = 1;
    data[at++] = 0; /* verified: false */
    ts_memcpy(data + at, collection, 32);
    at += 32;
  } else {
    data[at++] = 0; /* collection: None */
  }
  data[at++] = 0; /* uses: None */
  data[at++] = is_mutable ? 1 : 0;
  if (sized_collection) {
    /* collection_details: Some(V1 { size: 0 }): this NFT is a collection items can be verified into */
    data[at++] = 1;
    data[at++] = 0;
    ts_memzero(data + at, 8);
    at += 8;
  } else {
    data[at++] = 0; /* collection_details: None */
  }
  bool ua_signs = update_authority->is_signer || ts_key_eq(&update_authority->key, &mint_authority->key);
  SolAccountMeta metas[6] = {{&metadata->key, true, false},          {&mint->key, false, false},
                             {&mint_authority->key, false, true},     {&payer->key, true, true},
                             {&update_authority->key, false, ua_signs}, {&system->key, false, false}};
  SolInstruction ix = {(SolPubkey *)&program->key, metas, 6, data, at};
  SolSignerSeeds signer = {seeds, (uint64_t)n};
  return ts_invoke(params, &ix, &signer, n > 0 ? 1 : 0);
}

/*
 * UpdateMetadataAccountV2 (15): each part optional. `has_data` sets the whole DataV2 (name, symbol, uri, fee, creators
 * (ncreators < 0: None), collection (NULL: None), uses None); `new_ua` NULL leaves the update authority; `primary` and
 * `mutable` are -1 to leave them, else 0 / 1. The update authority signs.
 */
static inline uint64_t ts_mpl_update_v2(TsParams *params, const TsAccount *program, TsAccount *metadata,
                                        TsAccount *update_authority, bool has_data, TS_Str name, TS_Str symbol, TS_Str uri,
                                        uint16_t fee_bps, const uint8_t *creators, int ncreators, const SolPubkey *collection,
                                        const SolPubkey *new_ua, int primary, int mutable_, const SolSignerSeed *seeds, int n) {
  uint8_t *data;
  uint64_t ncr = ncreators > 0 ? (uint64_t)ncreators : 0;
  TS_TRY(ts_alloc(1 + 1 + 12 + name.len + symbol.len + uri.len + 2 + (1 + 4 + 34 * ncr) + (1 + 33) + 1 + 33 + 2 + 2, &data));
  uint64_t at = 0;
  data[at++] = 15;
  if (!has_data) {
    data[at++] = 0;
  } else {
    data[at++] = 1;
    ts_put_str(data, &at, name);
    ts_put_str(data, &at, symbol);
    ts_put_str(data, &at, uri);
    ts_memcpy(data + at, &fee_bps, 2);
    at += 2;
    if (ncreators < 0) {
      data[at++] = 0;
    } else {
      data[at++] = 1;
      uint32_t count = (uint32_t)ncreators;
      ts_memcpy(data + at, &count, 4);
      at += 4;
      ts_memcpy(data + at, creators, 34 * ncr);
      at += 34 * ncr;
    }
    if (collection) {
      data[at++] = 1;
      data[at++] = 0; /* verified: false */
      ts_memcpy(data + at, collection, 32);
      at += 32;
    } else {
      data[at++] = 0;
    }
    data[at++] = 0; /* uses: None */
  }
  if (new_ua) {
    data[at++] = 1;
    ts_memcpy(data + at, new_ua, 32);
    at += 32;
  } else {
    data[at++] = 0;
  }
  if (primary < 0) data[at++] = 0;
  else data[at++] = 1, data[at++] = (uint8_t)primary;
  if (mutable_ < 0) data[at++] = 0;
  else data[at++] = 1, data[at++] = (uint8_t)mutable_;
  SolAccountMeta metas[2] = {{&metadata->key, true, false}, {&update_authority->key, false, true}};
  SolInstruction ix = {(SolPubkey *)&program->key, metas, 2, data, at};
  SolSignerSeeds signer = {seeds, (uint64_t)n};
  return ts_invoke(params, &ix, &signer, n > 0 ? 1 : 0);
}

/*
 * Transfer hook validation account (ExtraAccountMetaList with no extra accounts) at PDA
 * ["extra-account-metas", mint]: TLV = execute discriminator | u32 length 4 | u32 count 0.
 */
static const uint8_t TS_TRANSFER_HOOK_EXECUTE_DISC[8] = {105, 37, 101, 197, 75, 251, 102, 26};
/*
 * The ExtraAccountMetaList (spl-tlv-account-resolution) at PDA ["extra-account-metas", mint]: the execute
 * discriminator, a u32 length, then a PodSlice of `n` 35-byte ExtraAccountMeta records (discriminator, 32-byte address
 * or packed seeds, is_signer, is_writable), which the compiler encodes into `entries`.
 */
static inline uint64_t ts_init_extra_metas(TsParams *params, TsAccount *payer, TsAccount *acct, const SolPubkey *mint, const uint8_t *entries,
                                           uint32_t n) {
  SolSignerSeed seeds[3] = {{(const uint8_t *)"extra-account-metas", 19}, {(const uint8_t *)mint, 32}};
  uint8_t bump;
  uint64_t space = 16 + 35 * (uint64_t)n;
  TS_TRY(ts_create_pda(params, payer, acct, seeds, 2, TS_TRANSFER_HOOK_EXECUTE_DISC, space, &bump));
  uint32_t len = 4 + 35 * n;
  ts_memcpy(acct->data + 8, &len, 4);
  ts_memcpy(acct->data + 12, &n, 4);
  if (n) ts_memcpy(acct->data + 16, entries, 35 * (uint64_t)n);
  return SUCCESS;
}

/*
 * ExtraAccountMetaList::update: rewrite an existing list (this program's PDA ["extra-account-metas", mint], holding the
 * execute discriminator), resizing it to `n` records. The payer tops it up to the rent of the new size when its
 * lamports fall short, as the program-examples do before `resize`. `entry_len` is the account's length when the
 * instruction started: the runtime's room for growth is 10 KiB past that, however the account was resized since.
 */
static inline uint64_t ts_update_extra_metas(TsParams *params, TsAccount *payer, TsAccount *acct, const SolPubkey *mint, const uint8_t *entries,
                                             uint32_t n, uint64_t entry_len) {
  SolSignerSeed seeds[2] = {{(const uint8_t *)"extra-account-metas", 19}, {(const uint8_t *)mint, 32}};
  SolPubkey pda;
  uint8_t bump;
  if (ts_find_pda_fit(seeds, 2, params->program_id, &pda, &bump) != SUCCESS || !ts_key_eq(&pda, &acct->key))
    TS_FAIL(TS_ERR_SEEDS, "TypeSOL: not the mint's extra-account-metas PDA");
  if (!ts_key_eq(&acct->owner, params->program_id)) TS_FAIL(TS_ERR_WRONG_OWNER, "TypeSOL: the extra-account-metas account is not this program's");
  if (acct->data_len < 16 || ts_ld64(acct->data) != ts_ld64(TS_TRANSFER_HOOK_EXECUTE_DISC))
    TS_FAIL(TS_ERR_DISCRIMINATOR, "TypeSOL: not an ExtraAccountMetaList");
  uint64_t new_len = 16 + 35 * (uint64_t)n;
  uint64_t rent;
  TS_TRY(ts_minimum_balance(new_len, &rent));
  if (rent > acct->lamports) TS_TRY(ts_system_transfer(params, payer, acct, rent - acct->lamports));
  if (new_len > entry_len + MAX_PERMITTED_DATA_INCREASE) TS_FAIL(TS_ERR_REALLOC, "TypeSOL: account would grow more than 10 KiB in one instruction");
  if (new_len > acct->data_len) ts_memzero(acct->data + acct->data_len, new_len - acct->data_len);
  acct->data_len = new_len;
  uint32_t len = 4 + 35 * n;
  ts_memcpy(acct->data + 8, &len, 4);
  ts_memcpy(acct->data + 12, &n, 4);
  if (n) ts_memcpy(acct->data + 16, entries, 35 * (uint64_t)n);
  return SUCCESS;
}

