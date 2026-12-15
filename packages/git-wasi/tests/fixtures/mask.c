#include <signal.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

int main(int argc, char **argv) {
  if (argc < 3) return 1;
  sigset_t mask;
  sigemptyset(&mask);
  if (strcmp(argv[1], "empty")) sigaddset(&mask, SIGPIPE);
  if (!strcmp(argv[1], "both")) {
    sigaddset(&mask, SIGUSR1);
    if (setenv("EXPECT_USR1", "1", 1)) return 1;
  }
  if (sigprocmask(SIG_SETMASK, &mask, NULL)) return 1;
  execv(argv[2], argv + 2);
  return 1;
}
