/**
 * Programs the full-table test may run at once. The runtime's default of 512 takes minutes to fill,
 * and a host can run out of WebAssembly memory first.
 */
export const PROGRAM_LIMIT_LANES = 32
