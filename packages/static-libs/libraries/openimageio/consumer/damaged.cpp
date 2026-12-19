#include "damaged.h"

#include "images.h"

#include <algorithm>
#include <array>
#include <cstdio>
#include <exception>

namespace {

/** Every length up to this one is tried, which covers the headers. */
constexpr size_t DENSE_LENGTHS = 512;
constexpr size_t SPARSE_LENGTHS = 128;
/** Bytes at the start of a file that are replaced one at a time. */
constexpr size_t CORRUPTED_BYTES = 1024;
/** Extremes for sizes, counts and offsets, whose sign and high bits matter most. */
constexpr std::array<uint8_t, 5> REPLACEMENTS = {0x00, 0x01, 0x7f, 0x80, 0xff};

/** libjpeg fills in the pixels a cut-off file lacks, so the read succeeds with a warning. */
const std::string WARNS_ABOUT_MISSING_PIXELS = "jpeg";

/** Reads damaged copies and counts what went wrong. */
class DamagedReader {
public:
    explicit DamagedReader(const std::string& format) : format_(format) {}

    /** An exception is neither an image nor an error, so it is reported. */
    Pixels read(const std::vector<uint8_t>& bytes, const std::string& damage) {
        ++copies;
        try {
            return decode(format_, bytes);
        } catch (const std::exception& exception) {
            report(damage, exception.what());
            return {};
        }
    }

    void report(const std::string& damage, const char* problem) {
        ++problems;
        std::fprintf(stderr, "%s with %s: %s\n", format_.c_str(), damage.c_str(), problem);
    }

    size_t copies = 0;
    size_t problems = 0;

private:
    const std::string& format_;
};

}  // namespace

bool read_cut_files(const std::string& format, const std::string& file) {
    const std::vector<uint8_t> bytes = read_file(file);
    const std::vector<float> whole = decode(format, bytes).values;
    const size_t sparse_step = std::max<size_t>(1, bytes.size() / SPARSE_LENGTHS);
    DamagedReader reader(format);
    for (size_t length = 0; length < bytes.size();
         length += length < DENSE_LENGTHS ? 1 : sparse_step) {
        const std::string damage = "only " + std::to_string(length) + " bytes";
        const Pixels read = reader.read({bytes.begin(), bytes.begin() + length}, damage);
        if (!read.ok || read.values == whole) continue;
        if (format == WARNS_ABOUT_MISSING_PIXELS && !read.error.empty()) continue;
        reader.report(damage, "no error for missing pixels");
    }
    std::printf("cut %s %zu\n", format.c_str(), reader.copies);
    return reader.problems == 0;
}

bool read_corrupt_files(const std::string& format, const std::string& file) {
    const std::vector<uint8_t> bytes = read_file(file);
    DamagedReader reader(format);
    size_t errors = 0;
    for (size_t index = 0; index < std::min(bytes.size(), CORRUPTED_BYTES); ++index) {
        for (const uint8_t replacement : REPLACEMENTS) {
            std::vector<uint8_t> corrupt = bytes;
            corrupt[index] = replacement;
            const std::string damage =
                "byte " + std::to_string(index) + " = " + std::to_string(replacement);
            if (!reader.read(corrupt, damage).ok) ++errors;
        }
    }
    std::printf("corrupt %s %zu %zu\n", format.c_str(), reader.copies, errors);
    return reader.problems == 0;
}
