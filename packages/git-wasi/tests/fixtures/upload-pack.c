#include <stdio.h>
#include <string.h>
#include <unistd.h>

static const char *const SERVICES[] = {"upload-pack", "receive-pack"};
static const char *const ADDRESSES[] = {"/repo/origin/.git", "../origin/.git"};

/* Stands in for the shell, for the commands that a local transport asks of it. */
int main(int argc, char **argv) {
  if (argc != 4 || strcmp(argv[2], argv[3]) || strcmp(argv[1], "-c"))
    return 1;
  for (int service = 0; service < 2; service++)
    for (int address = 0; address < 2; address++) {
      char command[64];
      snprintf(command, sizeof command, "git-%s '%s'", SERVICES[service], ADDRESSES[address]);
      if (!strcmp(argv[2], command))
        execl("/usr/bin/git", "git", SERVICES[service], ADDRESSES[address], (char *)NULL);
    }
  return 1;
}
