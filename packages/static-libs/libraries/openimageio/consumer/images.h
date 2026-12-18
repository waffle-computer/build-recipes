// The test image, and reading a file the way an application with the bytes in memory does.
#pragma once

#include <OpenImageIO/imageio.h>

#include <cstdint>
#include <string>
#include <vector>

constexpr int WIDTH = 67;
constexpr int HEIGHT = 41;

/** Values k/255, so 8- and 16-bit storage holds them exactly. */
inline float pattern(int x, int y, int channel) {
    return float((x * 3 + y * 5 + channel * 61) % 256) / 255.0f;
}

struct Pixels {
    bool ok = false;
    /** Why the read failed, or a warning from one that succeeded. */
    std::string error;
    OIIO::ImageSpec spec;
    std::vector<float> values;
};

/** Keeps channel 3 as plain data: PNG would otherwise divide the color channels by it. */
void keep_raw_alpha(OIIO::ImageSpec& spec);

std::vector<uint8_t> read_file(const std::string& path);

/** Reads an image of the named format. Only this format is tried, as Blender does. */
Pixels decode(const std::string& format, const std::vector<uint8_t>& bytes);

/** Prints "<file> <stored type> <channels> <width> <height> <max error> <mean error>". */
bool compare_with_pattern(const std::string& format, const std::string& file);

/** Writes the test image, then compares what reads back with it. */
bool round_trip(const std::string& format, const std::string& file, int channels,
                OIIO::TypeDesc stored);
