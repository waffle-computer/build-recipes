/* SPDX-License-Identifier: MIT */
/*
 * Translates a minimal spirv-val-verified SPIR-V 1.3 compute shader containing
 * OpAtomicCompareExchange on both a StorageBuffer u32 array element (dynamic
 * index) and a Workgroup i32 variable through BOTH Tint's AST reader and IR
 * reader, printing the generated WGSL for each path.
 */
#include <cstdint>
#include <cstdio>
#include <string>
#include <vector>

#include "src/tint/api/tint.h"
#include "src/tint/lang/core/ir/module.h"
#include "src/tint/lang/spirv/reader/reader.h"
#include "src/tint/lang/wgsl/writer/writer.h"

namespace {

/* Assembled with glslangValidator -V --target-env vulkan1.1 & verified with spirv-val:
 *   #version 450
 *   layout(local_size_x = 1) in;
 *   layout(std430, binding = 0) buffer Buf { uint idx; uint out_u; int out_i; uint vals[]; };
 *   shared int wg_i;
 *   void main() {
 *     uint i = idx;
 *     out_u = atomicCompSwap(vals[i], 5u, 9u);
 *     out_i = atomicCompSwap(wg_i, -10, 42);
 *   }
 */
constexpr uint32_t kCasSpirv[] = {
    0x07230203u, 0x00010300u, 0x0008000bu, 0x00000026u, 0x00000000u, 0x00020011u, 0x00000001u, 0x0006000bu,
    0x00000001u, 0x4c534c47u, 0x6474732eu, 0x3035342eu, 0x00000000u, 0x0003000eu, 0x00000000u, 0x00000001u,
    0x0005000fu, 0x00000005u, 0x00000004u, 0x6e69616du, 0x00000000u, 0x00060010u, 0x00000004u, 0x00000011u,
    0x00000001u, 0x00000001u, 0x00000001u, 0x00030003u, 0x00000002u, 0x000001c2u, 0x00040005u, 0x00000004u,
    0x6e69616du, 0x00000000u, 0x00030005u, 0x00000008u, 0x00000069u, 0x00030005u, 0x0000000bu, 0x00667542u,
    0x00040006u, 0x0000000bu, 0x00000000u, 0x00786469u, 0x00050006u, 0x0000000bu, 0x00000001u, 0x5f74756fu,
    0x00000075u, 0x00050006u, 0x0000000bu, 0x00000002u, 0x5f74756fu, 0x00000069u, 0x00050006u, 0x0000000bu,
    0x00000003u, 0x736c6176u, 0x00000000u, 0x00030005u, 0x0000000du, 0x00000000u, 0x00040005u, 0x0000001eu,
    0x695f6777u, 0x00000000u, 0x00040047u, 0x0000000au, 0x00000006u, 0x00000004u, 0x00030047u, 0x0000000bu,
    0x00000002u, 0x00050048u, 0x0000000bu, 0x00000000u, 0x00000023u, 0x00000000u, 0x00050048u, 0x0000000bu,
    0x00000001u, 0x00000023u, 0x00000004u, 0x00050048u, 0x0000000bu, 0x00000002u, 0x00000023u, 0x00000008u,
    0x00050048u, 0x0000000bu, 0x00000003u, 0x00000023u, 0x0000000cu, 0x00040047u, 0x0000000du, 0x00000021u,
    0x00000000u, 0x00040047u, 0x0000000du, 0x00000022u, 0x00000000u, 0x00040047u, 0x00000025u, 0x0000000bu,
    0x00000019u, 0x00020013u, 0x00000002u, 0x00030021u, 0x00000003u, 0x00000002u, 0x00040015u, 0x00000006u,
    0x00000020u, 0x00000000u, 0x00040020u, 0x00000007u, 0x00000007u, 0x00000006u, 0x00040015u, 0x00000009u,
    0x00000020u, 0x00000001u, 0x0003001du, 0x0000000au, 0x00000006u, 0x0006001eu, 0x0000000bu, 0x00000006u,
    0x00000006u, 0x00000009u, 0x0000000au, 0x00040020u, 0x0000000cu, 0x0000000cu, 0x0000000bu, 0x0004003bu,
    0x0000000cu, 0x0000000du, 0x0000000cu, 0x0004002bu, 0x00000009u, 0x0000000eu, 0x00000000u, 0x00040020u,
    0x0000000fu, 0x0000000cu, 0x00000006u, 0x0004002bu, 0x00000009u, 0x00000012u, 0x00000001u, 0x0004002bu,
    0x00000009u, 0x00000013u, 0x00000003u, 0x0004002bu, 0x00000006u, 0x00000016u, 0x00000005u, 0x0004002bu,
    0x00000006u, 0x00000017u, 0x00000009u, 0x0004002bu, 0x00000006u, 0x00000018u, 0x00000001u, 0x0004002bu,
    0x00000006u, 0x00000019u, 0x00000000u, 0x0004002bu, 0x00000009u, 0x0000001cu, 0x00000002u, 0x00040020u,
    0x0000001du, 0x00000004u, 0x00000009u, 0x0004003bu, 0x0000001du, 0x0000001eu, 0x00000004u, 0x0004002bu,
    0x00000009u, 0x0000001fu, 0xfffffff6u, 0x0004002bu, 0x00000009u, 0x00000020u, 0x0000002au, 0x00040020u,
    0x00000022u, 0x0000000cu, 0x00000009u, 0x00040017u, 0x00000024u, 0x00000006u, 0x00000003u, 0x0006002cu,
    0x00000024u, 0x00000025u, 0x00000018u, 0x00000018u, 0x00000018u, 0x00050036u, 0x00000002u, 0x00000004u,
    0x00000000u, 0x00000003u, 0x000200f8u, 0x00000005u, 0x0004003bu, 0x00000007u, 0x00000008u, 0x00000007u,
    0x00050041u, 0x0000000fu, 0x00000010u, 0x0000000du, 0x0000000eu, 0x0004003du, 0x00000006u, 0x00000011u,
    0x00000010u, 0x0003003eu, 0x00000008u, 0x00000011u, 0x0004003du, 0x00000006u, 0x00000014u, 0x00000008u,
    0x00060041u, 0x0000000fu, 0x00000015u, 0x0000000du, 0x00000013u, 0x00000014u, 0x000900e6u, 0x00000006u,
    0x0000001au, 0x00000015u, 0x00000018u, 0x00000019u, 0x00000019u, 0x00000017u, 0x00000016u, 0x00050041u,
    0x0000000fu, 0x0000001bu, 0x0000000du, 0x00000012u, 0x0003003eu, 0x0000001bu, 0x0000001au, 0x000900e6u,
    0x00000009u, 0x00000021u, 0x0000001eu, 0x00000018u, 0x00000019u, 0x00000019u, 0x00000020u, 0x0000001fu,
    0x00050041u, 0x00000022u, 0x00000023u, 0x0000000du, 0x0000001cu, 0x0003003eu, 0x00000023u, 0x00000021u,
    0x000100fdu, 0x00010038u,
};

}  // namespace

int main() {
    tint::Initialize();
    std::vector<uint32_t> spirv(std::begin(kCasSpirv), std::end(kCasSpirv));

    tint::spirv::reader::Options reader_opts;
    reader_opts.allow_non_uniform_derivatives = true;
    reader_opts.allowed_features = tint::wgsl::AllowedFeatures::Everything();

    tint::wgsl::writer::Options writer_opts;
    writer_opts.allow_non_uniform_derivatives = true;
    writer_opts.allowed_features = tint::wgsl::AllowedFeatures::Everything();

    tint::Program ast_program = tint::spirv::reader::Read(spirv, reader_opts);
    if (!ast_program.IsValid()) {
        std::fprintf(stderr, "AST_READ_FAIL: %s\n", ast_program.Diagnostics().Str().c_str());
        return 1;
    }
    auto ast_wgsl = tint::wgsl::writer::Generate(ast_program, writer_opts);
    if (ast_wgsl != tint::Success) {
        std::fprintf(stderr, "AST_WGSL_FAIL: %s\n", ast_wgsl.Failure().reason.c_str());
        return 2;
    }
    std::printf("=== AST_WGSL_BEGIN ===\n%s\n=== AST_WGSL_END ===\n", ast_wgsl->wgsl.c_str());

    auto ir_mod = tint::spirv::reader::ReadIR(spirv, reader_opts);
    if (ir_mod != tint::Success) {
        std::fprintf(stderr, "IR_READ_FAIL: %s\n", ir_mod.Failure().reason.c_str());
        return 3;
    }
    auto ir_wgsl = tint::wgsl::writer::WgslFromIR(ir_mod.Get(), writer_opts);
    if (ir_wgsl != tint::Success) {
        std::fprintf(stderr, "IR_WGSL_FAIL: %s\n", ir_wgsl.Failure().reason.c_str());
        return 4;
    }
    std::printf("=== IR_WGSL_BEGIN ===\n%s\n=== IR_WGSL_END ===\n", ir_wgsl->wgsl.c_str());
    return 0;
}
