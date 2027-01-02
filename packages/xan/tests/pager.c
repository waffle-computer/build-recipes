/* Stands for less: takes the options that xan gives it, and prints what it reads. */
#include <stdio.h>
#include <string.h>

int main(int argc, char **argv) {
  if (argc != 2 || strcmp(argv[1], "-SR")) return 2;
  for (int c; (c = getchar()) != EOF;) putchar(c);
  puts("<end of the pager>");
  return 0;
}
