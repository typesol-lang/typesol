/*
 * The runtime's canonical-bump search (ts_find_pda, ts_find_pda_fit) for test/language/pda-search.test.ts, with the
 * sha256 and curve-validation syscalls replaced: an attempt's "hash" is its bump in byte 0 (zeros after it), and it is
 * off the curve, a PDA, when that bump is below a limit given in the instruction data. The test so chooses which
 * bumps give an address, as real seeds cannot (only bump 0 giving one happens with probability 2^-255).
 *
 * Instruction data: one byte (0: ts_find_pda, 1: ts_find_pda_fit) and the limit as a u16. Return data: the result (0
 * found, else not), the bump written (0xAA when none), and the number of attempts as a u16.
 */
#define sol_sha256 ts_stub_sha256
#define sol_curve_validate_point ts_stub_curve
#include "typesol_rt.h"

/* SBF programs have no writable globals: the stubs keep their state at the start of the heap. */
typedef struct {
  uint64_t limit;
  uint64_t attempts;
} StubState;
#define STUB ((StubState *)HEAP_START_ADDRESS)

uint64_t ts_stub_sha256(const SolBytes *parts, int n, uint8_t *out) {
  STUB->attempts++;
  for (int i = 0; i < 32; i++) out[i] = 0;
  out[0] = parts[n - 3].addr[0]; /* the bump, before the program id and "ProgramDerivedAddress" */
  return 0;
}

uint64_t ts_stub_curve(uint64_t curve_id, const uint8_t *point, uint8_t *result) {
  (void)curve_id;
  (void)result;
  return point[0] < STUB->limit ? 1 : 0; /* 0: a valid curve point, so no PDA */
}

extern uint64_t entrypoint(const uint8_t *input) {
  SolAccountInfo accounts[1];
  SolParameters params = (SolParameters){.ka = accounts};
  if (!sol_deserialize(input, &params, 0) || params.data_len != 3) return ERROR_INVALID_INSTRUCTION_DATA;
  STUB->limit = (uint64_t)params.data[1] | ((uint64_t)params.data[2] << 8);
  STUB->attempts = 0;
  SolSignerSeed seed = {(const uint8_t *)"seed", 4};
  SolPubkey address;
  uint8_t bump = 0xAA;
  uint64_t rc = params.data[0] ? ts_find_pda_fit(&seed, 1, params.program_id, &address, &bump)
                               : ts_find_pda(&seed, 1, params.program_id, &address, &bump);
  uint8_t ret[4] = {(uint8_t)rc, bump, (uint8_t)STUB->attempts, (uint8_t)(STUB->attempts >> 8)};
  sol_set_return_data(ret, sizeof(ret));
  return SUCCESS;
}
