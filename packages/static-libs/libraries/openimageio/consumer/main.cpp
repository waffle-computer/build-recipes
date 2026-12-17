// Writes a known image in each requested format through OpenImageIO, reads it back, and prints
// what was stored and how far the read pixels are from the written ones.
#include <OpenImageIO/imagebuf.h>
#include <OpenImageIO/imagebufalgo.h>
#include <OpenImageIO/imageio.h>

#include <cstdio>
#include <string>

using namespace OIIO;

namespace {

constexpr int WIDTH = 67;
constexpr int HEIGHT = 41;

/** Values k/255, so 8- and 16-bit storage holds them exactly. */
float pattern(int x, int y, int channel) {
    return float((x * 3 + y * 5 + channel * 61) % 256) / 255.0f;
}

/** Keeps channel 3 as plain data: PNG would otherwise divide the color channels by it. */
void keep_raw_alpha(ImageSpec& spec) {
    spec.attribute("oiio:UnassociatedAlpha", 1);
}

ImageBuf source_image(int channels) {
    ImageSpec spec(WIDTH, HEIGHT, channels, TypeDesc::FLOAT);
    keep_raw_alpha(spec);
    spec.attribute("jpeg:subsampling", "4:4:4");
    ImageBuf image(spec);
    for (ImageBuf::Iterator<float> pixel(image); !pixel.done(); ++pixel) {
        for (int channel = 0; channel < channels; ++channel) {
            pixel[channel] = pattern(pixel.x(), pixel.y(), channel);
        }
    }
    return image;
}

/** Prints "<file> <stored type> <channels> <width> <height> <max error> <mean error>". */
bool round_trip(const std::string& file, int channels, TypeDesc stored) {
    ImageBuf written = source_image(channels);
    if (!written.write(file, stored)) {
        std::fprintf(stderr, "%s: write failed: %s\n", file.c_str(), written.geterror().c_str());
        return false;
    }
    ImageSpec config;
    keep_raw_alpha(config);
    ImageBuf read(file, 0, 0, {}, &config);
    if (!read.read(0, 0, true, TypeDesc::FLOAT)) {
        std::fprintf(stderr, "%s: read failed: %s\n", file.c_str(), read.geterror().c_str());
        return false;
    }
    const ImageSpec& spec = read.nativespec();
    auto result = ImageBufAlgo::compare(read, written, 1.0f, 1.0f);
    std::printf("%s %s %d %d %d %.9f %.9f\n", file.c_str(), spec.format.c_str(), spec.nchannels,
                spec.width, spec.height, result.maxerror, result.meanerror);
    return !result.error;
}

}  // namespace

int main() {
    std::printf("formats %s\n", get_string_attribute("format_list").c_str());
    bool ok = round_trip("image.png", 4, TypeDesc::UINT8);
    ok = round_trip("image.tif", 4, TypeDesc::UINT16) && ok;
    ok = round_trip("image.exr", 4, TypeDesc::HALF) && ok;
    ok = round_trip("image.jpg", 3, TypeDesc::UINT8) && ok;
    return ok ? 0 : 1;
}
