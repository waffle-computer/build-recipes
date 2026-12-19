#include "images.h"

#include <OpenImageIO/filesystem.h>

#include <algorithm>
#include <cmath>
#include <cstdio>
#include <new>

using namespace OIIO;

namespace {

/** An application reads no more than it can hold. This is far above the test image's size. */
constexpr uint64_t MAX_DECODED_BYTES = uint64_t(256) << 20;
/** More images than any test file holds. */
constexpr int MAX_SUBIMAGES = 8;

bool failed(const std::string& file, const char* step, const std::string& error) {
    std::fprintf(stderr, "%s: %s failed: %s\n", file.c_str(), step, error.c_str());
    return false;
}

/** Appends the pixels of one image in the file to `result`. */
void read_subimage(ImageInput& input, int subimage, Pixels& result) {
    const ImageSpec spec = input.spec(subimage);
    const uint64_t values = uint64_t(spec.image_pixels()) * spec.nchannels;
    if (values * sizeof(float) > MAX_DECODED_BYTES) {
        result.ok = false;
        result.error = "image too large";
        return;
    }
    const size_t start = result.values.size();
    try {
        result.values.resize(start + values);
    } catch (const std::bad_alloc&) {
        result.ok = false;
        result.error = "no memory for the pixels";
        return;
    }
    result.ok = input.read_image(subimage, 0, 0, spec.nchannels, TypeDesc::FLOAT,
                                 result.values.data() + start);
    result.specs.push_back(spec);
    result.error = input.geterror();
}

}  // namespace

void keep_raw_alpha(ImageSpec& spec) { spec.attribute("oiio:UnassociatedAlpha", 1); }

std::vector<uint8_t> read_file(const std::string& path) {
    std::vector<uint8_t> bytes(Filesystem::file_size(path));
    bytes.resize(Filesystem::read_bytes(path, bytes.data(), bytes.size()));
    return bytes;
}

Pixels decode(const std::string& format, const std::vector<uint8_t>& bytes) {
    Pixels result;
    Filesystem::IOMemReader memory(cspan<uint8_t>(bytes.data(), bytes.size()));
    auto input = ImageInput::create(format);
    if (!input) {
        result.error = geterror();
        return result;
    }
    if (!input->valid_file(&memory)) {
        result.error = "not a file of this format";
        return result;
    }
    ImageSpec first, config;
    keep_raw_alpha(config);
    input->set_ioproxy(&memory);
    if (!input->open("", first, config)) {
        result.error = input->geterror();
        return result;
    }
    read_subimage(*input, 0, result);
    for (int subimage = 1; result.ok && subimage < MAX_SUBIMAGES; ++subimage) {
        if (!input->seek_subimage(subimage, 0)) break;
        read_subimage(*input, subimage, result);
    }
    return result;
}

bool compare_with_pattern(const std::string& format, const std::string& file) {
    const Pixels read = decode(format, read_file(file));
    if (!read.ok) return failed(file, "read", read.error);
    float max_error = 0.0f;
    double total_error = 0.0;
    auto value = read.values.begin();
    for (const ImageSpec& spec : read.specs) {
        for (imagesize_t index = 0; index < spec.image_pixels() * spec.nchannels; ++index) {
            const int pixel = int(index / spec.nchannels);
            const float expected =
                pattern(pixel % spec.width, pixel / spec.width, int(index % spec.nchannels));
            const float error = std::fabs(*value++ - expected);
            max_error = std::max(max_error, error);
            total_error += error;
        }
    }
    const ImageSpec& spec = read.specs.front();
    std::printf("%s %s %d %d %d %zu %.9f %.9f\n", file.c_str(), spec.format.c_str(),
                spec.nchannels, spec.width, spec.height, read.specs.size(), max_error,
                total_error / double(read.values.size()));
    return true;
}

bool round_trip(const std::string& format, const std::string& file, int channels, TypeDesc stored) {
    ImageSpec spec(WIDTH, HEIGHT, channels, stored);
    keep_raw_alpha(spec);
    spec.attribute("jpeg:subsampling", "4:4:4");
    std::vector<float> values;
    for (int y = 0; y < HEIGHT; ++y) {
        for (int x = 0; x < WIDTH; ++x) {
            for (int channel = 0; channel < channels; ++channel) {
                values.push_back(pattern(x, y, channel));
            }
        }
    }
    auto output = ImageOutput::create(format);
    if (!output) return failed(file, "create", geterror());
    if (!output->open(file, spec)) return failed(file, "open", output->geterror());
    if (!output->write_image(TypeDesc::FLOAT, values.data())) {
        return failed(file, "write", output->geterror());
    }
    if (!output->close()) return failed(file, "close", output->geterror());
    return compare_with_pattern(format, file);
}
