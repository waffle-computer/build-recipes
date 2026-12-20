// Reads and writes images through the installed OpenImageIO, as a program that links it would.
#include "allocation.h"
#include "damaged.h"
#include "images.h"
#include "large.h"

#include <cstdio>
#include <cstdlib>
#include <string>
#include <vector>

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
    ok = round_trip("sgi", "image.sgi", 4, TypeDesc::UINT8) && ok;
    return round_trip("targa", "image.tga", 4, TypeDesc::UINT8) && ok;
}

/**
 * Runs `<command> [format file [number]]`, or returns false when it is not a command. The number is
 * an image size, a row or a tile size.
 */
bool run(const std::string& command, const std::string& format, const std::string& file,
         int number, bool& ok) {
    ok = true;
    if (command == "round-trips") ok = round_trips();
    else if (command == "compare") ok = compare_with_pattern(format, file);
    else if (command == "cut") ok = read_cut_files(format, file);
    else if (command == "corrupt") ok = read_corrupt_files(format, file);
    else if (command == "write-large") ok = write_large(format, file, number);
    else if (command == "read-large") ok = read_large(format, file);
    else if (command == "read-rows") ok = read_rows(format, file, number);
    else if (command == "read-colors") ok = read_colors(format, file);
    else if (command == "tile-cache") ok = check_tile_cache(file);
    else if (command == "read-tile") ok = read_tile(file, number);
    else if (command == "impossible-sizes") ok = refuse_impossible_sizes(file);
    else return false;
    return true;
}

/** Sets one of OpenImageIO's options from `--<name>=<number>`. */
bool set_option(const std::string& argument) {
    const size_t value = argument.find('=');
    if (argument.rfind("--", 0) != 0 || value == std::string::npos) return false;
    return attribute(argument.substr(2, value - 2), std::atoi(argument.c_str() + value + 1));
}

}  // namespace

int main(int argc, char** argv) {
    std::vector<std::string> arguments;
    for (int index = 1; index < argc; ++index) {
        if (!set_option(argv[index])) arguments.push_back(argv[index]);
    }
    arguments.resize(4);
    const std::string& command = arguments[0];
    const std::string& format = arguments[1];
    const std::string& file = arguments[2];
    const int number = std::atoi(arguments[3].c_str());
    bool ok = false;
    if (!run(command, format, file, number, ok)) {
        std::fprintf(stderr, "unknown command: %s\n", command.c_str());
        return EXIT_USAGE;
    }
    return ok ? EXIT_SUCCESS : EXIT_FAILURE;
}
