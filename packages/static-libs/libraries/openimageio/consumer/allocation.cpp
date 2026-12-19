#include "allocation.h"

#include "images.h"

#include <OpenImageIO/imagebuf.h>
#include <OpenImageIO/imagebufalgo.h>
#include <OpenImageIO/imagecache.h>
#include <OpenImageIO/texture.h>

#include <algorithm>
#include <array>
#include <cstdio>
#include <cstdlib>
#include <future>
#include <memory>
#include <thread>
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

using Pixel = std::array<float, CHANNELS>;

bool read_pixel(ImageCache& cache, ustring file, int x, Pixel& pixel) {
    return cache.get_pixels(file, 0, 0, x, x + 1, 0, 1, 0, 1, TypeDesc::FLOAT, pixel.data());
}

void check_no_pixels(ImageCache& cache, const std::string& what, Checks& checks) {
    long long bytes = 0;
    const bool ok = cache.getattribute("stat:cache_memory_used", TypeInt64, &bytes);
    checks.expect(ok && bytes == 0, what + " retained bytes: " + std::to_string(bytes));
}

bool failed_with_filename(ImageCache& cache, ustring file, int x) {
    Pixel pixel{};
    const bool ok = read_pixel(cache, file, x, pixel);
    const std::string error = cache.geterror();
    return !ok && error.find(file.string()) != std::string::npos;
}

/** Without tiles in the file, the cache takes the whole image as one. */
void check_image_cache(const std::string& file, Checks& checks) {
    const auto cache = ImageCache::create(false);
    const ustring name(file);
    Pixel pixel{};
    for (const char* attempt : {"first", "second"}) {
        checks.expect(!read_pixel(*cache, name, 0, pixel), std::string(attempt) + " allocation fails");
        const std::string error = cache->geterror();
        checks.expect(error.find("allocate") != std::string::npos && error.find(file) != std::string::npos,
                      std::string(attempt) + " ImageCache error: " + error);
    }
}

void check_eviction(ustring file, Checks& checks) {
    const auto cache = ImageCache::create(false);
    cache->attribute("max_memory_MB", 16);
    const ustring first("first.null?RES=8x8");
    const ustring next("next.null?RES=8x8");
    Pixel pixel{};
    checks.expect(read_pixel(*cache, first, 0, pixel), "cache a small image");
    checks.expect(failed_with_filename(*cache, file, 0), "truncated image fails");
    // A third image pushes the first out of the two thread-local slots.
    checks.expect(read_pixel(*cache, next, 0, pixel), "read a second small image");
    checks.expect(read_pixel(*cache, first, 0, pixel), "read the first image again");
    int created = 0;
    checks.expect(cache->getattribute("stat:tiles_created", created) && created == 3,
                  "failed 48 MiB read evicted a valid tile");
}

void check_failed_row(ustring file, Checks& checks) {
    constexpr int TILE = 2048;
    const auto cache = ImageCache::create(false);
    cache->attribute("autotile", TILE);
    ImageSpec spec;
    checks.expect(cache->get_cache_dimensions(file, spec, 0, 0) && spec.tile_width == TILE, "two tiles in row");

    std::promise<void> ready;
    auto start = ready.get_future();
    bool other_failed = false;
    std::thread other([&] {
        ready.set_value();
        other_failed = failed_with_filename(*cache, file, 0);
    });
    start.wait();
    const bool failed = failed_with_filename(*cache, file, 0);
    other.join();
    checks.expect(failed && other_failed, "both readers get the file error");
    check_no_pixels(*cache, "failed row", checks);
    checks.expect(failed_with_filename(*cache, file, 0), "current tile reports its error again");
    checks.expect(failed_with_filename(*cache, file, TILE), "no pixels cached from a failed row");
    checks.expect(failed_with_filename(*cache, file, 0), "previous tile reports its error again");
    int tiles = 0;
    checks.expect(cache->getattribute("stat:tiles_current", tiles) && tiles == 2,
                  "both failed tiles stay in the shared cache");

    ImageBuf image(file.string(), 0, 0, cache);
    // read() can succeed without fetching pixels on a cache-backed ImageBuf.
    Pixel pixel{};
    checks.expect(!image.get_pixels(ROI(0, 1, 0, 1), TypeDesc::FLOAT, pixel.data()),
                  "ImageBuf fails to fetch a pixel from the cached failed tile");
    checks.expect(image.geterror().find(file.string()) != std::string::npos,
                  "ImageBuf forwards the cached error");
}

// Count tile diagnostics separately from the decoder's own message.
int tile_errors(const std::string& error) {
    const std::string prefix = "Error reading from";
    int count = 0;
    for (size_t i = error.find(prefix); i != std::string::npos; i = error.find(prefix, i + prefix.size()))
        ++count;
    return count;
}

void check_failed_mip(ustring file, Checks& checks) {
    const auto cache = ImageCache::create(false);
    cache->attribute("autotile", 64);
    cache->attribute("automip", 1);
    Pixel pixel{};
    // The first row of source tiles is complete. The next one is truncated.
    checks.expect(read_pixel(*cache, file, 0, pixel), "cache the complete source row");
    long long before = 0;
    checks.expect(cache->getattribute("stat:cache_memory_used", TypeInt64, &before) && before > 0,
                  "complete source row holds pixels");
    const bool ok = cache->get_pixels(file, 0, 1, 0, 1, 0, 1, 0, 1, TypeDesc::FLOAT, pixel.data());
    checks.expect(!ok, "failed source tile stops mip generation");
    checks.expect(tile_errors(cache->geterror()) == 2, "one source error and one mip error");
    long long after = 0;
    checks.expect(cache->getattribute("stat:cache_memory_used", TypeInt64, &after) && after == before,
                  "only the complete source row retains pixels after mip generation fails");
}

void check_failed_texels(ustring file, Checks& checks) {
    constexpr int WIDTH = 256;
    auto textures = TextureSystem::create(false);
    TextureOpt options;
    std::array<float, WIDTH * CHANNELS> pixels;
    pixels.fill(1);
    const bool ok = textures->get_texels(file, options, 0, 0, WIDTH, 0, 1, 0, 1,
                                         0, CHANNELS, TypeDesc::FLOAT, pixels.data());
    checks.expect(!ok, "failed texture row");
    checks.expect(pixels == decltype(pixels){}, "clear all failed texels");
    checks.expect(tile_errors(textures->geterror()) == 1, "report a failed tile once per row");
}

void check_failed_iterator(ustring file, Checks& checks) {
    constexpr int LIMIT = 4;
    const auto cache = ImageCache::create(false);
    cache->attribute("max_errors_per_file", LIMIT);
    ImageBuf image(file.string(), 0, 0, cache);
    ImageBuf::ConstIterator<float> pixel(image, 0, 256, 0, 1);
    for (; !pixel.done(); ++pixel)
        (void)pixel[0];
    checks.expect(pixel.has_error(), "iterator reports failure");
    const int messages = tile_errors(image.geterror());
    checks.expect(messages > 0 && messages <= LIMIT, "iterator respects max_errors_per_file");
}

void check_neighbour(Checks& checks) {
    constexpr int TILE = 4096;
    constexpr size_t MIB = 1024 * 1024;
    const auto cache = ImageCache::create(false);
    cache->attribute("autotile", TILE);
    const ustring file("tiles.null?RES=8192x2304&CHANNELS=4&TYPE=float&PIXEL=1,0.5,0.25,1");
    const Pixel expected = {1, 0.5f, 0.25f, 1};
    // In a 2 GiB guest this leaves 512 MiB. The row and one tile take 432 MiB, both tiles 576.
    void* volatile pressure = std::malloc(1536 * MIB);
    checks.expect(pressure != nullptr, "reserve memory for the neighbour test");
    Pixel pixel{};
    const bool ok = read_pixel(*cache, file, TILE, pixel);
    std::free(pressure);
    checks.expect(ok && pixel == expected, "requested tile survived neighbour allocation failure");
    const std::string error = cache->geterror();
    checks.expect(error.empty(), "unexpected error from prefetch: " + error);
    int tiles = 0;
    checks.expect(cache->getattribute("stat:tiles_current", tiles) && tiles == 1,
                  "only the requested tile was cached");
    pixel = {};
    checks.expect(read_pixel(*cache, file, 0, pixel) && pixel == expected,
                  "skipped neighbour can be read after freeing memory");
    checks.expect(cache->getattribute("stat:tiles_current", tiles) && tiles == 2,
                  "both tiles are now cached");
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
    check_no_pixels(*cache, "failed generated level", checks);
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

bool check_tile_cache(const std::string& file) {
    Checks checks;
    check_neighbour(checks);
    check_eviction(ustring(file), checks);
    check_failed_row(ustring(file), checks);
    check_failed_mip(ustring(file), checks);
    check_failed_texels(ustring(file), checks);
    check_failed_iterator(ustring(file), checks);
    std::printf("tile-cache %d\n", checks.count);
    return checks.passed;
}
