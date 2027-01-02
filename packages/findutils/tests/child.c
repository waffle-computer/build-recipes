/* A command for find and xargs, which shows what they give it. It is never installed. */
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

enum { CHUNK = 4096, FAILED = 92, UNKNOWN = 94 };

extern char **environ;

/* The folder and the environment. */
static int context(void) {
  char folder[CHUNK];
  if (!getcwd(folder, sizeof folder)) return FAILED;
  puts(folder);
  for (char **entry = environ; *entry; entry++) puts(*entry);
  return 0;
}

/* What another program has opened on a descriptor. */
static int copy(int from) {
  char chunk[CHUNK];
  ssize_t count;
  while ((count = read(from, chunk, sizeof chunk)) > 0) fwrite(chunk, 1, count, stdout);
  return count < 0 ? FAILED : 0;
}

static int wait_for_signal(void) {
  puts("READY");
  fflush(stdout);
  pause();
  return FAILED;
}

int main(int argc, char **argv) {
  const char *what = argc > 1 ? argv[1] : "";
  if (!strcmp(what, "context")) return context();
  if (!strcmp(what, "wait")) return wait_for_signal();
  if (argc < 3) return UNKNOWN;
  if (!strcmp(what, "copy")) return copy(atoi(argv[2]));
  if (!strcmp(what, "raise")) return raise(atoi(argv[2]));
  return UNKNOWN;
}
