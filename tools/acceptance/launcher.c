/*
 * Sets up descriptors and the umask, and then becomes another program. A runtime gives a command only pipes or a terminal
 * and its path as argv[0], while a shell can also give it files, folders, closed descriptors and another name.
 *
 * Usage: launcher [STEP]... -- EXECUTABLE ARGV0 [ARGUMENT]...
 * The step run:COUNT takes that many words after it, EXECUTABLE ARGV0 [ARGUMENT]..., and waits for the program.
 */
#include <errno.h>
#include <fcntl.h>
#include <poll.h>
#include <spawn.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <sys/wait.h>
#include <unistd.h>

extern char **environ;

enum { NOT_FOUND = 127, CHUNK = 4096, FIRST_FREE = 3, LAST_FREE = 15, POLL_US = 1000 };

static char *self;

static void fail(const char *what) {
  dprintf(2, "launcher: %s: %s\n", what, strerror(errno));
  _exit(NOT_FOUND);
}

/* The number before the next colon, and the text after it. */
static long number(char **rest, int base) {
  char *end;
  long value = strtol(*rest, &end, base);
  *rest = *end == ':' ? end + 1 : end;
  return value;
}

static void place(int from, int to) {
  if (from == to) return;
  if (dup2(from, to) < 0) fail("dup2");
  close(from);
}

static void read_file(char *rest) {
  int to = (int)number(&rest, 10);
  off_t offset = number(&rest, 10);
  int from = open(rest, O_RDONLY);
  if (from < 0) fail(rest);
  if (offset > 0 && lseek(from, offset, SEEK_SET) < 0) fail(rest);
  place(from, to);
}

static void open_pipe(int ends[2]) {
  if (pipe(ends) < 0) fail("pipe");
}

/* A pipe with the bytes of a file, which must fit into it. */
static void filled_pipe(char *rest) {
  char chunk[CHUNK];
  int to = (int)number(&rest, 10);
  int ends[2];
  ssize_t count;
  int from = open(rest, O_RDONLY);
  if (from < 0) fail(rest);
  open_pipe(ends);
  while ((count = read(from, chunk, sizeof chunk)) > 0)
    if (write(ends[1], chunk, count) != count) fail("write");
  if (count < 0) fail(rest);
  close(from);
  close(ends[1]);
  place(ends[0], to);
}

/* A pipe that nobody reads. */
static void broken_pipe(char *rest) {
  int to = (int)number(&rest, 10);
  int ends[2];
  open_pipe(ends);
  close(ends[0]);
  place(ends[1], to);
}

/* A pipe that nobody reads yet: its other end stays open in the program itself, so writes wait once it is full. */
static void unread_pipe(char *rest) {
  int to = (int)number(&rest, 10);
  int ends[2];
  open_pipe(ends);
  place(ends[1], to);
}

/* Starts this program again, to say when the pipe behind a descriptor is full. */
static void report_full(char *rest) {
  char step[32];
  pid_t child;
  char *words[] = {self, step, NULL};
  snprintf(step, sizeof step, "await-full:%s", rest);
  errno = posix_spawn(&child, self, NULL, NULL, words, environ);
  if (errno) fail(self);
}

static void await_full(char *rest) {
  struct pollfd out = {.fd = (int)number(&rest, 10), .events = POLLOUT};
  int ready;
  /* It must not be the one that keeps the pipe's other end open. */
  for (int fd = FIRST_FREE; fd <= LAST_FREE; fd++) close(fd);
  while ((ready = poll(&out, 1, 0)) > 0 && out.revents == POLLOUT) usleep(POLL_US);
  if (ready < 0) fail("poll");
  if (!ready) dprintf(2, "pipe is full\n");
  _exit(0);
}

static void step(char *text) {
  char *rest = strchr(text, ':');
  if (!rest) fail(text);
  *rest++ = 0;
  if (!strcmp(text, "close")) close((int)number(&rest, 10));
  else if (!strcmp(text, "read")) read_file(rest);
  else if (!strcmp(text, "pipe")) filled_pipe(rest);
  else if (!strcmp(text, "broken-pipe")) broken_pipe(rest);
  else if (!strcmp(text, "unread-pipe")) unread_pipe(rest);
  else if (!strcmp(text, "report-full")) report_full(rest);
  else if (!strcmp(text, "await-full")) await_full(rest);
  else if (!strcmp(text, "umask")) umask((mode_t)number(&rest, 8));
  else {
    errno = EINVAL;
    fail(text);
  }
}

/* Another program on the same descriptors, which has to succeed. */
static void run(char **words, int count) {
  int status;
  pid_t child;
  char *after = words[count];
  words[count] = NULL;
  errno = posix_spawn(&child, words[0], NULL, NULL, words + 1, environ);
  if (errno) fail(words[0]);
  if (waitpid(child, &status, 0) < 0) fail(words[0]);
  if (status) _exit(NOT_FOUND);
  words[count] = after;
}

int main(int argc, char **argv) {
  int at = 1;
  self = argv[0];
  while (at < argc && strcmp(argv[at], "--")) {
    char *text = argv[at++];
    int count = strncmp(text, "run:", 4) ? 0 : atoi(text + 4);
    if (!count) step(text);
    else if (at + count < argc) run(argv + at, count);
    at += count;
  }
  if (argc - at < 3) {
    errno = EINVAL;
    fail("usage");
  }
  execve(argv[at + 1], argv + at + 2, environ);
  fail(argv[at + 1]);
}
