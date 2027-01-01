#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/time.h>
#include <unistd.h>

int main(int argc, char **argv) {
  sigset_t mask;
  const char *expected = getenv("EXPECT_USR1");
  if (sigprocmask(SIG_BLOCK, NULL, &mask) ||
      sigismember(&mask, SIGPIPE) != 0 ||
      sigismember(&mask, SIGUSR1) != (expected != NULL))
    return 2;

  if (getenv("REJECT_INPUT")) return 1;
  if (getenv("CLOSE_INPUT")) {
    close(STDIN_FILENO);
    return puts("closed") == EOF;
  }

  int clean = strstr(argv[0], "clean") != NULL;
  if (!clean && getenv("SLOW_SMUDGE")) {
    struct itimerval timer;
    if (getitimer(ITIMER_REAL, &timer) || timer.it_value.tv_sec ||
        timer.it_value.tv_usec || timer.it_interval.tv_sec ||
        timer.it_interval.tv_usec)
      return 1;
    /* Let Git's one-second alarm fire while the filter pipes are blocked. */
    if (sleep(2)) return 1;
  }
  int ch;
  while ((ch = getchar()) != EOF) {
    if (clean && ch == 'a') ch = 'A';
    if (!clean && ch == 'A') ch = 'a';
    if (putchar(ch) == EOF) return 1;
  }
  return ferror(stdin) || fflush(stdout);
}
