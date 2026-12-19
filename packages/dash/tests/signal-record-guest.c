// Checks the bytes behind each signal record the kernel writes. It reserves the 24 bytes that
// wasi-libc waffle-v0.4.27 and older reserve on the stack, and calls the kernel itself so that
// the size does not follow the pinned wasi-libc.
#include <stdint.h>
#include <stdio.h>

#define PROC_IMPORT(name) __attribute__((__import_module__("runtime_proc"), __import_name__(#name)))

PROC_IMPORT(signal) int32_t rp_signal(int32_t signal, int32_t mode);
PROC_IMPORT(signal_mask) int32_t rp_signal_mask(int32_t how, const uint64_t *set, uint64_t *old);
PROC_IMPORT(claim_signal) int32_t rp_claim_signal(void *record);
PROC_IMPORT(sigtimedwait)
int32_t rp_sigtimedwait(const uint64_t *set, int32_t *signal, void *record, const void *timeout);
PROC_IMPORT(getpid) int32_t rp_getpid(void);
PROC_IMPORT(kill) int32_t rp_kill(int32_t pid, int32_t signal);

enum { SIGNAL_HANDLE = 2, MASK_BLOCK = 0, DISPATCH_RAN = 1 };
enum { SIGNAL_USR1 = 10, SIGNAL_USR2 = 12 };
enum { RESERVED_WORDS = 6, GUARD_WORDS = 8 };
#define GUARD 0x5ca1ab1eu

struct guarded_record {
  uint32_t record[RESERVED_WORDS];
  uint32_t guard[GUARD_WORDS];
};

static void arm(struct guarded_record *guarded) {
  for (int i = 0; i < GUARD_WORDS; i++) guarded->guard[i] = GUARD;
}

static void report(const char *from, int32_t signal, const struct guarded_record *guarded) {
  int overwritten = 0;
  for (int i = 0; i < GUARD_WORDS; i++) overwritten += guarded->guard[i] != GUARD;
  printf("%s: signal %d, %d words overwritten\n", from, (int)signal, overwritten);
}

__attribute__((export_name("__waffle_signal_dispatch"))) int32_t dispatch(void) {
  struct guarded_record guarded;
  arm(&guarded);
  int32_t signal = rp_claim_signal(guarded.record);
  if (signal <= 0) return 0;
  report("handler", signal, &guarded);
  return DISPATCH_RAN;
}

int main(void) {
  int32_t self = rp_getpid();
  rp_signal(SIGNAL_USR1, SIGNAL_HANDLE);
  rp_kill(self, SIGNAL_USR1);

  uint64_t set = UINT64_C(1) << (SIGNAL_USR2 - 1);
  rp_signal_mask(MASK_BLOCK, &set, NULL);
  rp_kill(self, SIGNAL_USR2);
  struct guarded_record guarded;
  arm(&guarded);
  int32_t signal = 0;
  int32_t error = rp_sigtimedwait(&set, &signal, guarded.record, NULL);
  if (error != 0) printf("sigtimedwait error %d\n", (int)error);
  report("sigtimedwait", signal, &guarded);
  return 0;
}
