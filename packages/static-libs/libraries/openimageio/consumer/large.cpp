#include "large.h"

#include "images.h"

#include <cstdio>
#ifndef __wasm__
#    include <sys/resource.h>
#endif

using namespace OIIO;

namespace {

constexpr int CHANNELS = 3;

bool failed(const std::string& file, const std::string& error) {
    std::fprintf(stderr, "%s: %s\n", file.c_str(), error.c_str());
    return false;
}

/** The most memory this process has used so far. */
size_t peak_memory_bytes() {
#ifdef __wasm__
    constexpr size_t PAGE_BYTES = 65536;
    return size_t(__builtin_wasm_memory_size(0)) * PAGE_BYTES;
#else
    rusage usage{};
    getrusage(RUSAGE_SELF, &usage);
    return size_t(usage.ru_maxrss) * 1024;
#endif
}

uint8_t large_pattern(int x, int y, int channel) {
    return uint8_t((x / 8 + y / 8 + channel * 61) % 256);
}

std::vector<uint8_t> large_scanline(int size, int y) {
    std::vector<uint8_t> line;
    line.reserve(size_t(size) * CHANNELS);
    for (int x = 0; x < size; ++x) {
        for (int channel = 0; channel < CHANNELS; ++channel) {
            line.push_back(large_pattern(x, y, channel));
        }
    }
    return line;
}

}  // namespace

bool write_large(const std::string& format, const std::string& file, int size) {
    ImageSpec spec(size, size, CHANNELS, TypeDesc::UINT8);
    spec.attribute("png:compressionLevel", 1);
    auto output = ImageOutput::create(format);
    if (!output) return failed(file, geterror());
    if (!output->open(file, spec)) return failed(file, output->geterror());
    for (int y = 0; y < size; ++y) {
        const std::vector<uint8_t> line = large_scanline(size, y);
        if (!output->write_scanline(y, 0, TypeDesc::UINT8, line.data())) {
            return failed(file, output->geterror());
        }
    }
    return output->close() || failed(file, output->geterror());
}

bool read_large(const std::string& format, const std::string& file) {
    auto input = ImageInput::create(format);
    if (!input) return failed(file, geterror());
    const size_t before = peak_memory_bytes();
    ImageSpec spec;
    if (!input->open(file, spec)) return failed(file, input->geterror());
    std::vector<uint8_t> pixels(size_t(spec.image_pixels()) * spec.nchannels);
    if (!input->read_image(0, 0, 0, spec.nchannels, TypeDesc::UINT8, pixels.data())) {
        return failed(file, input->geterror());
    }
    std::printf("large %s %zu %zu %zu %d\n", format.c_str(), pixels.size(), before,
                peak_memory_bytes(), get_int_attribute("threads"));
    return true;
}

bool read_rows(const std::string& format, const std::string& file, int row) {
    const size_t before = peak_memory_bytes();
    auto input = ImageInput::open(file);
    if (!input) {
        std::printf("error 0 %s\n", geterror().c_str());
        return true;
    }
    if (format != input->format_name()) return failed(file, "opened as another format");
    for (int image = 1; input->seek_subimage(image, 0); ++image) {
        const ImageSpec spec = input->spec_dimensions(image);
        std::vector<uint8_t> pixels(spec.scanline_bytes(TypeDesc::UINT8));
        if (input->read_scanlines(image, 0, row, row + 1, 0, 0, spec.nchannels, TypeDesc::UINT8,
                                  pixels.data())) {
            std::printf("row %d %d\n", image, pixels.front());
        } else {
            std::printf("error %d %s\n", image, input->geterror().c_str());
        }
    }
    std::printf("memory %zu %zu\n", before, peak_memory_bytes());
    return true;
}
