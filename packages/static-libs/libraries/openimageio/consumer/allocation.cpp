#include "allocation.h"

#include "images.h"

#include <OpenImageIO/imagebuf.h>
#include <OpenImageIO/imagebufalgo.h>
#include <OpenImageIO/imagecache.h>
#include <OpenImageIO/texture.h>

#include <algorithm>
#include <array>
#include <cstdio>
#include <memory>
#include <vector>

using namespace OIIO;

namespace {

struct Size {
    int width;
    int height;
};

constexpr int CHANNELS = 4;
/** As RGBA floats these need 4 GiB and 34,632,704 bytes, and 4 GiB. */
constexpr std::array<Size, 2> IMPOSSIBLE_SIZES = {{{16500, 16400}, {16384, 16384}}};

/** Counts checks and reports the ones that fail. */
class Checks {
public:
    void expect(bool ok, const std::string& what) {
        ++count;
        if (ok) return;
        passed = false;
        std::fprintf(stderr, "failed: %s\n", what.c_str());
    }

    int count = 0;
    bool passed = true;
};

std::string named(const Size& size, const char* what) {
    return std::to_string(size.width) + "x" + std::to_string(size.height) + " " + what;
}

void check_image_buffer(const Size& size, Checks& checks) {
    const ImageSpec spec(size.width, size.height, CHANNELS, TypeDesc::FLOAT);
    ImageBuf image(spec, InitializePixels::No);
    checks.expect(!image.localpixels(), named(size, "ImageBuf has no pixels"));
    checks.expect(!image.geterror().empty(), named(size, "ImageBuf has an error"));

    const ImageBuf source(ImageSpec(8, 8, CHANNELS, TypeDesc::FLOAT));
    checks.expect(!image.copy_pixels(source), named(size, "copy_pixels fails"));
    const ROI roi(0, size.width, 0, size.height, 0, 1, 0, CHANNELS);
    ImageBuf copy;
    checks.expect(!ImageBufAlgo::copy(copy, source, TypeDesc::FLOAT, roi), named(size, "copy fails"));
    checks.expect(!copy.geterror().empty(), named(size, "copy has an error"));
    ImageBuf filled;
    const std::array<float, CHANNELS> color = {1, 1, 1, 1};
    checks.expect(!ImageBufAlgo::fill(filled, color, roi), named(size, "fill fails"));
    checks.expect(!filled.geterror().empty(), named(size, "fill has an error"));
}

void check_image_file(const std::string& file, Checks& checks) {
    ImageBuf image(file);
    checks.expect(!image.read(0, 0, true, TypeDesc::FLOAT), "ImageBuf::read fails");
    const std::string error = image.geterror();
    checks.expect(error.find("allocate") != std::string::npos, "ImageBuf::read error: " + error);
}

/** Without tiles in the file, the cache takes the whole image as one. */
void check_image_cache(const std::string& file, Checks& checks) {
    const std::shared_ptr<ImageCache> cache = ImageCache::create(false);
    std::array<float, CHANNELS> pixel{};
    const ustring name(file);
    for (const char* attempt : {"first", "second"}) {
        const bool ok = cache->get_pixels(name, 0, 0, 0, 1, 0, 1, 0, 1, TypeDesc::FLOAT, pixel.data());
        checks.expect(!ok, std::string(attempt) + " ImageCache::get_pixels fails");
    }
    const std::string error = cache->geterror();
    checks.expect(error.find("allocate") != std::string::npos, "ImageCache error: " + error);
}

/** The cache makes the smaller level from the file's only one, and needs twice its size for that. */
void check_generated_level(const std::string& file, Checks& checks) {
    const std::shared_ptr<ImageCache> cache = ImageCache::create(false);
    cache->attribute("automip", 1);
    std::array<float, CHANNELS> pixel{};
    const bool ok = cache->get_pixels(ustring(file), 0, 1, 0, 1, 0, 1, 0, 1, TypeDesc::FLOAT, pixel.data());
    checks.expect(!ok, "ImageCache::get_pixels fails for a generated level");
    const std::string error = cache->geterror();
    checks.expect(error.find("allocate") != std::string::npos, "generated level error: " + error);
}

void check_texels(const std::string& file, Checks& checks) {
    constexpr int POSITION = 18000;
    const std::shared_ptr<TextureSystem> textures = TextureSystem::create(false);
    TextureOpt options;
    std::array<float, CHANNELS> texel = {1, 1, 1, 1};
    const bool ok = textures->get_texels(ustring(file), options, 0, POSITION, POSITION + 1, POSITION,
                                         POSITION + 1, 0, 1, 0, CHANNELS, TypeDesc::FLOAT, texel.data());
    checks.expect(!ok, "TextureSystem::get_texels fails");
    checks.expect(texel == std::array<float, CHANNELS>{}, "TextureSystem::get_texels clears the texel");
    const std::string error = textures->geterror();
    checks.expect(error.find("allocate") != std::string::npos, "TextureSystem error: " + error);
}

std::string read_error(ImageInput& input, const std::string& file) {
    ImageSpec spec;
    if (!input.open(file, spec)) return input.geterror();
    const int channels = std::min(spec.nchannels, CHANNELS);
    std::vector<uint8_t> pixels(size_t(spec.width) * spec.height * channels);
    if (input.read_image(0, 0, 0, channels, TypeDesc::UINT8, pixels.data())) return "";
    return input.geterror();
}

bool print_result(const std::string& error) {
    std::printf("%s%s\n", error.empty() ? "read" : "error ", error.c_str());
    return true;
}

}  // namespace

bool refuse_impossible_sizes(const std::string& file) {
    Checks checks;
    for (const Size& size : IMPOSSIBLE_SIZES) check_image_buffer(size, checks);
    check_image_file(file, checks);
    check_image_cache(file, checks);
    check_generated_level(file, checks);
    check_texels(file, checks);
    std::printf("impossible-sizes %d\n", checks.count);
    return checks.passed;
}

bool read_colors(const std::string& format, const std::string& file) {
    const std::unique_ptr<ImageInput> input = ImageInput::create(format);
    if (!input) return false;
    return print_result(read_error(*input, file));
}

bool read_tile(const std::string& file, int tile_size) {
    const std::shared_ptr<ImageCache> cache = ImageCache::create(false);
    cache->attribute("autotile", tile_size);
    std::array<float, CHANNELS> pixel{};
    const bool ok = cache->get_pixels(ustring(file), 0, 0, 0, 1, 0, 1, 0, 1, TypeDesc::FLOAT, pixel.data());
    return print_result(ok ? "" : cache->geterror());
}
