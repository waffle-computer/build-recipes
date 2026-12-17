// Loads an OCIO config and prints what the caller checks: its displays, and grey ramps and
// primaries pushed through colorspace and display/view transforms.
#include <OpenColorIO/OpenColorIO.h>

#include <cstdio>
#include <exception>
#include <vector>

namespace OCIO = OCIO_NAMESPACE;

namespace {

const std::vector<float> GREY_RAMP = {0.0f, 0.001f, 0.18f, 0.5f, 1.0f};

void print_pixels(const char* label, const std::vector<float>& rgb) {
    std::printf("%s", label);
    for (float value : rgb) std::printf(" %.7f", value);
    std::printf("\n");
}

std::vector<float> grey_pixels() {
    std::vector<float> rgb;
    for (float value : GREY_RAMP) rgb.insert(rgb.end(), {value, value, value});
    return rgb;
}

std::vector<float> transform_pixels(const OCIO::ConstProcessorRcPtr& processor, std::vector<float> rgb) {
    OCIO::PackedImageDesc image(rgb.data(), long(rgb.size() / 3), 1, 3);
    processor->getDefaultCPUProcessor()->apply(image);
    return rgb;
}

OCIO::ConstProcessorRcPtr display_view(const OCIO::ConstConfigRcPtr& config, const char* view) {
    auto transform = OCIO::DisplayViewTransform::Create();
    transform->setSrc(OCIO::ROLE_SCENE_LINEAR);
    transform->setDisplay("sRGB");
    transform->setView(view);
    return config->getProcessor(transform);
}

void run(const char* path) {
    OCIO::ConstConfigRcPtr config = OCIO::Config::CreateFromFile(path);
    std::printf("version %d.%d\n", config->getMajorVersion(), config->getMinorVersion());
    std::printf("displays");
    for (int index = 0; index < config->getNumDisplays(); ++index) {
        std::printf(" [%s]", config->getDisplay(index));
    }
    std::printf("\nscene_linear [%s]\n", config->getColorSpace(OCIO::ROLE_SCENE_LINEAR)->getName());
    const std::vector<float> primaries = {1, 0, 0, 0, 1, 0, 0, 0, 1};
    print_pixels("srgb", transform_pixels(config->getProcessor("Linear Rec.709", "sRGB"), grey_pixels()));
    print_pixels("rec2020", transform_pixels(config->getProcessor("Linear Rec.709", "Linear Rec.2020"), primaries));
    print_pixels("standard", transform_pixels(display_view(config, "Standard"), grey_pixels()));
    print_pixels("aces2", transform_pixels(display_view(config, "ACES 2.0"), grey_pixels()));
}

}  // namespace

int main(int argc, char** argv) {
    if (argc != 2) {
        std::fprintf(stderr, "usage: consumer <config.ocio>\n");
        return 2;
    }
    try {
        run(argv[1]);
    } catch (const std::exception& error) {
        std::fprintf(stderr, "OCIO error: %s\n", error.what());
        return 1;
    }
    return 0;
}
