// Reads and writes images through the installed OpenImageIO, as a program that links it would.
#include "damaged.h"
#include "images.h"
#include "large.h"

#include <cstdio>
#include <cstdlib>
#include <string>

using namespace OIIO;

namespace {

constexpr int EXIT_USAGE = 2;

bool round_trips() {
    std::printf("formats %s\n", std::string(get_string_attribute("format_list")).c_str());
    bool ok = round_trip("png", "image.png", 4, TypeDesc::UINT8);
    ok = round_trip("tiff", "image.tif", 4, TypeDesc::UINT16) && ok;
    ok = round_trip("openexr", "image.exr", 4, TypeDesc::HALF) && ok;
    ok = round_trip("jpeg", "image.jpg", 3, TypeDesc::UINT8) && ok;
    ok = round_trip("bmp", "image.bmp", 3, TypeDesc::UINT8) && ok;
    ok = round_trip("dpx", "image.dpx", 4, TypeDesc::UINT16) && ok;
    ok = round_trip("hdr", "image.hdr", 3, TypeDesc::FLOAT) && ok;
    return round_trip("targa", "image.tga", 4, TypeDesc::UINT8) && ok;
}

/** Runs `<command> [format file [size]]`, or returns false when it is not a command. */
bool run(const std::string& command, const std::string& format, const std::string& file, int size,
         bool& ok) {
    ok = true;
    if (command == "round-trips") ok = round_trips();
    else if (command == "compare") ok = compare_with_pattern(format, file);
    else if (command == "cut") ok = read_cut_files(format, file);
    else if (command == "corrupt") ok = read_corrupt_files(format, file);
    else if (command == "write-large") ok = write_large(format, file, size);
    else if (command == "read-large") ok = read_large(format, file);
    else return false;
    return true;
}

}  // namespace

int main(int argc, char** argv) {
    const std::string command = argc > 1 ? argv[1] : "";
    const std::string format = argc > 2 ? argv[2] : "";
    const std::string file = argc > 3 ? argv[3] : "";
    const int size = argc > 4 ? std::atoi(argv[4]) : 0;
    bool ok = false;
    if (!run(command, format, file, size, ok)) {
        std::fprintf(stderr, "unknown command: %s\n", command.c_str());
        return EXIT_USAGE;
    }
    return ok ? EXIT_SUCCESS : EXIT_FAILURE;
}
