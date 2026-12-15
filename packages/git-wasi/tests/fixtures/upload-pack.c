#include <string.h>
#include <unistd.h>

int main(int argc, char **argv) {
  if (argc != 4 || strcmp(argv[2], argv[3]) || strcmp(argv[1], "-c") ||
      strcmp(argv[2], "git-upload-pack '/repo/origin/.git'"))
    return 1;
  execl("/usr/bin/git", "git", "upload-pack", "/repo/origin/.git", (char *)NULL);
  return 1;
}
