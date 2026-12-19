// Stands in for /bin/sh while OpenImageIO's filesystem_test runs. That test reads a file through
// popen("cat testfile"). Any other command fails.
#include <stdio.h>
#include <string.h>

static const char EXPECTED_COMMAND[] = "cat testfile";
enum { EXIT_UNEXPECTED_COMMAND = 127, SHELL_ARGUMENTS = 3 };

int main(int argc, char **argv) {
    if (argc != SHELL_ARGUMENTS || strcmp(argv[1], "-c") != 0 ||
        strcmp(argv[2], EXPECTED_COMMAND) != 0) {
        fprintf(stderr, "test-only sh: expected -c \"%s\", got", EXPECTED_COMMAND);
        for (int i = 1; i < argc; i++) fprintf(stderr, " \"%s\"", argv[i]);
        fputc('\n', stderr);
        return EXIT_UNEXPECTED_COMMAND;
    }
    FILE *file = fopen("testfile", "rb");
    if (!file) {
        perror("test-only sh: testfile");
        return 1;
    }
    for (int byte = fgetc(file); byte != EOF; byte = fgetc(file)) putchar(byte);
    return 0;
}
