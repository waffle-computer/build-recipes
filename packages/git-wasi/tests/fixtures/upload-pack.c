#include <string.h>
#include <unistd.h>

/* Stands in for the shell, for the two commands that a local transport asks of it. */
int main(int argc, char **argv) {
  if (argc != 4 || strcmp(argv[2], argv[3]) || strcmp(argv[1], "-c"))
    return 1;
  if (!strcmp(argv[2], "git-upload-pack '/repo/origin/.git'"))
    execl("/usr/bin/git", "git", "upload-pack", "/repo/origin/.git", (char *)NULL);
  if (!strcmp(argv[2], "git-receive-pack '/repo/origin/.git'"))
    execl("/usr/bin/git", "git", "receive-pack", "/repo/origin/.git", (char *)NULL);
  return 1;
}
