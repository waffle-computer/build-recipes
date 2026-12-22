/* SPDX-License-Identifier: MIT */
/*
 * Translates one fragment shader twice through Wink's own entry point, the
 * second time with its input under another name. Tint's SPIR-V reader has no
 * PrimitiveId, so the driver passes the number of the triangle as a flat input
 * named wink_primitive_index, and the translator makes the builtin of it.
 */
#include <cstdint>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <iterator>

extern "C" char *gex_wgpu_spirv_to_wgsl(const uint32_t *words, size_t word_count, char **error_out);

namespace {

/* Assembled with glslangValidator -V --target-env vulkan1.1, `Aliased` added to `dst` as Mesa writes it, and
 * verified with spirv-val:
 *   #version 450
 *   layout(location = 0) in vec2 uv;
 *   layout(location = 5) flat in uint wink_primitive_index;
 *   layout(std140, set = 0, binding = 0) uniform Params { vec4 scale; } params;
 *   layout(set = 0, binding = 1, r32ui) writeonly uniform uimage2D dst;
 *   layout(location = 0) out vec4 color;
 *   void main() {
 *     imageStore(dst, ivec2(gl_FragCoord.xy), uvec4(wink_primitive_index));
 *     color = vec4(uv, 0.0, 1.0) * params.scale;
 *   }
 */
constexpr uint32_t kFragmentSpirv[] = {
    0x07230203u, 0x00010300u, 0x00070000u, 0x0000002cu, 0x00000000u, 0x00020011u, 0x00000001u, 0x0006000bu,
    0x00000001u, 0x4c534c47u, 0x6474732eu, 0x3035342eu, 0x00000000u, 0x0003000eu, 0x00000000u, 0x00000001u,
    0x0009000fu, 0x00000004u, 0x00000002u, 0x6e69616du, 0x00000000u, 0x00000003u, 0x00000004u, 0x00000005u,
    0x00000006u, 0x00030010u, 0x00000002u, 0x00000007u, 0x00030003u, 0x00000002u, 0x000001c2u, 0x00040005u,
    0x00000002u, 0x6e69616du, 0x00000000u, 0x00030005u, 0x00000007u, 0x00747364u, 0x00060005u, 0x00000003u,
    0x465f6c67u, 0x43676172u, 0x64726f6fu, 0x00000000u, 0x00080005u, 0x00000004u, 0x6b6e6977u, 0x6972705fu,
    0x6974696du, 0x695f6576u, 0x7865646eu, 0x00000000u, 0x00040005u, 0x00000005u, 0x6f6c6f63u, 0x00000072u,
    0x00030005u, 0x00000006u, 0x00007675u, 0x00040005u, 0x00000008u, 0x61726150u, 0x0000736du, 0x00050006u,
    0x00000008u, 0x00000000u, 0x6c616373u, 0x00000065u, 0x00040005u, 0x00000009u, 0x61726170u, 0x0000736du,
    0x00030047u, 0x00000007u, 0x00000019u, 0x00030047u, 0x00000007u, 0x00000014u, 0x00040047u, 0x00000007u,
    0x00000021u, 0x00000001u, 0x00040047u, 0x00000007u, 0x00000022u, 0x00000000u, 0x00040047u, 0x00000003u,
    0x0000000bu, 0x0000000fu, 0x00030047u, 0x00000004u, 0x0000000eu, 0x00040047u, 0x00000004u, 0x0000001eu,
    0x00000005u, 0x00040047u, 0x00000005u, 0x0000001eu, 0x00000000u, 0x00040047u, 0x00000006u, 0x0000001eu,
    0x00000000u, 0x00030047u, 0x00000008u, 0x00000002u, 0x00050048u, 0x00000008u, 0x00000000u, 0x00000023u,
    0x00000000u, 0x00040047u, 0x00000009u, 0x00000021u, 0x00000000u, 0x00040047u, 0x00000009u, 0x00000022u,
    0x00000000u, 0x00020013u, 0x0000000au, 0x00030021u, 0x0000000bu, 0x0000000au, 0x00040015u, 0x0000000cu,
    0x00000020u, 0x00000000u, 0x00090019u, 0x0000000du, 0x0000000cu, 0x00000001u, 0x00000000u, 0x00000000u,
    0x00000000u, 0x00000002u, 0x00000021u, 0x00040020u, 0x0000000eu, 0x00000000u, 0x0000000du, 0x0004003bu,
    0x0000000eu, 0x00000007u, 0x00000000u, 0x00030016u, 0x0000000fu, 0x00000020u, 0x00040017u, 0x00000010u,
    0x0000000fu, 0x00000004u, 0x00040020u, 0x00000011u, 0x00000001u, 0x00000010u, 0x0004003bu, 0x00000011u,
    0x00000003u, 0x00000001u, 0x00040017u, 0x00000012u, 0x0000000fu, 0x00000002u, 0x00040015u, 0x00000013u,
    0x00000020u, 0x00000001u, 0x00040017u, 0x00000014u, 0x00000013u, 0x00000002u, 0x00040020u, 0x00000015u,
    0x00000001u, 0x0000000cu, 0x0004003bu, 0x00000015u, 0x00000004u, 0x00000001u, 0x00040017u, 0x00000016u,
    0x0000000cu, 0x00000004u, 0x00040020u, 0x00000017u, 0x00000003u, 0x00000010u, 0x0004003bu, 0x00000017u,
    0x00000005u, 0x00000003u, 0x00040020u, 0x00000018u, 0x00000001u, 0x00000012u, 0x0004003bu, 0x00000018u,
    0x00000006u, 0x00000001u, 0x0004002bu, 0x0000000fu, 0x00000019u, 0x00000000u, 0x0004002bu, 0x0000000fu,
    0x0000001au, 0x3f800000u, 0x0003001eu, 0x00000008u, 0x00000010u, 0x00040020u, 0x0000001bu, 0x00000002u,
    0x00000008u, 0x0004003bu, 0x0000001bu, 0x00000009u, 0x00000002u, 0x0004002bu, 0x00000013u, 0x0000001cu,
    0x00000000u, 0x00040020u, 0x0000001du, 0x00000002u, 0x00000010u, 0x00050036u, 0x0000000au, 0x00000002u,
    0x00000000u, 0x0000000bu, 0x000200f8u, 0x0000001eu, 0x0004003du, 0x0000000du, 0x0000001fu, 0x00000007u,
    0x0004003du, 0x00000010u, 0x00000020u, 0x00000003u, 0x0007004fu, 0x00000012u, 0x00000021u, 0x00000020u,
    0x00000020u, 0x00000000u, 0x00000001u, 0x0004006eu, 0x00000014u, 0x00000022u, 0x00000021u, 0x0004003du,
    0x0000000cu, 0x00000023u, 0x00000004u, 0x00070050u, 0x00000016u, 0x00000024u, 0x00000023u, 0x00000023u,
    0x00000023u, 0x00000023u, 0x00040063u, 0x0000001fu, 0x00000022u, 0x00000024u, 0x0004003du, 0x00000012u,
    0x00000025u, 0x00000006u, 0x00050051u, 0x0000000fu, 0x00000026u, 0x00000025u, 0x00000000u, 0x00050051u,
    0x0000000fu, 0x00000027u, 0x00000025u, 0x00000001u, 0x00070050u, 0x00000010u, 0x00000028u, 0x00000026u,
    0x00000027u, 0x00000019u, 0x0000001au, 0x00050041u, 0x0000001du, 0x00000029u, 0x00000009u, 0x0000001cu,
    0x0004003du, 0x00000010u, 0x0000002au, 0x00000029u, 0x00050085u, 0x00000010u, 0x0000002bu, 0x00000028u,
    0x0000002au, 0x0003003eu, 0x00000005u, 0x0000002bu, 0x000100fdu, 0x00010038u,
};

constexpr char kInputName[] = "wink_primitive_index";
constexpr char kOtherName[] = "blob_primitive_index";
static_assert(sizeof(kInputName) == sizeof(kOtherName));

bool print_translation(const char *marker, const uint32_t *words) {
    char *error = nullptr;
    char *wgsl = gex_wgpu_spirv_to_wgsl(words, std::size(kFragmentSpirv), &error);
    if (!wgsl) {
        std::fprintf(stderr, "%s_FAIL: %s\n", marker, error ? error : "no message");
        std::free(error);
        return false;
    }
    std::printf("=== %s_WGSL_BEGIN ===\n%s\n=== %s_WGSL_END ===\n", marker, wgsl, marker);
    std::free(wgsl);
    return true;
}

/* The words with every use of the input's name replaced by one of the same length. */
bool rename_input(uint32_t *words) {
    char *bytes = reinterpret_cast<char *>(words);
    const size_t length = sizeof(kInputName) - 1;
    unsigned renamed = 0;
    for (size_t at = 0; at + length <= sizeof(kFragmentSpirv); ++at) {
        if (std::memcmp(bytes + at, kInputName, length) != 0) continue;
        std::memcpy(bytes + at, kOtherName, length);
        ++renamed;
    }
    return renamed == 1;
}

}  // namespace

int main() {
    static uint32_t words[std::size(kFragmentSpirv)];
    std::memcpy(words, kFragmentSpirv, sizeof(words));
    if (!print_translation("NAMED", words)) return 1;
    if (!rename_input(words)) return 2;
    return print_translation("OTHER", words) ? 0 : 3;
}
