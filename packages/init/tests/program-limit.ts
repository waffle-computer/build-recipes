/**
 * Programs the full-table test may run at once. The runtime allows 512 by default. A smaller table
 * fills in seconds and keeps the number of live WebAssembly memories low.
 */
export const PROGRAM_LIMIT_LANES = 32
