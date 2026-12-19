#include <cstdio>
#include <cstring>
#include <memory>
#include <string>
#include <vector>

#include <opensubdiv/far/stencilTable.h>
#include <opensubdiv/far/stencilTableFactory.h>
#include <opensubdiv/far/topologyDescriptor.h>
#include <opensubdiv/osd/cpuEvaluator.h>
#include <opensubdiv/osd/cpuVertexBuffer.h>
#include <opensubdiv/osd/glslPatchShaderSource.h>
#include <opensubdiv/osd/tbbEvaluator.h>

using namespace OpenSubdiv;

namespace {

constexpr int kLevel = 5;
constexpr int kComponents = 3;

const float kCubeVerts[] = {-0.5f, -0.5f, 0.5f,  0.5f, -0.5f, 0.5f,  -0.5f, 0.5f, 0.5f,
                            0.5f,  0.5f,  0.5f,  -0.5f, 0.5f, -0.5f, 0.5f,  0.5f, -0.5f,
                            -0.5f, -0.5f, -0.5f, 0.5f, -0.5f, -0.5f};
const int kVertsPerFace[] = {4, 4, 4, 4, 4, 4};
const int kFaceVerts[] = {0, 1, 3, 2, 2, 3, 5, 4, 4, 5, 7, 6,
                          6, 7, 1, 0, 1, 7, 5, 3, 6, 0, 2, 4};

using Descriptor = Far::TopologyDescriptor;

std::unique_ptr<Far::TopologyRefiner> refineCube() {
  Descriptor desc;
  desc.numVertices = 8;
  desc.numFaces = 6;
  desc.numVertsPerFace = kVertsPerFace;
  desc.vertIndicesPerFace = kFaceVerts;
  Sdc::Options options;
  options.SetVtxBoundaryInterpolation(Sdc::Options::VTX_BOUNDARY_EDGE_ONLY);
  std::unique_ptr<Far::TopologyRefiner> refiner(Far::TopologyRefinerFactory<Descriptor>::Create(
      desc, Far::TopologyRefinerFactory<Descriptor>::Options(Sdc::SCHEME_CATMARK, options)));
  refiner->RefineUniform(Far::TopologyRefiner::UniformOptions(kLevel));
  return refiner;
}

// Evaluates every stencil with one backend and returns the refined positions.
template <typename Evaluator>
std::vector<float> evaluate(Far::StencilTable const* stencils, int coarse) {
  const int refined = stencils->GetNumStencils();
  std::unique_ptr<Osd::CpuVertexBuffer> buffer(
      Osd::CpuVertexBuffer::Create(kComponents, coarse + refined));
  buffer->UpdateData(kCubeVerts, 0, coarse);
  const Osd::BufferDescriptor src(0, kComponents, kComponents);
  const Osd::BufferDescriptor dst(coarse * kComponents, kComponents, kComponents);
  if (!Evaluator::EvalStencils(buffer.get(), src, buffer.get(), dst, stencils)) return {};
  const float* data = buffer->BindCpuBuffer() + coarse * kComponents;
  return std::vector<float>(data, data + refined * kComponents);
}

}  // namespace

int main() {
  const std::unique_ptr<Far::TopologyRefiner> refiner = refineCube();
  Far::StencilTableFactory::Options options;
  options.generateIntermediateLevels = false;
  const std::unique_ptr<Far::StencilTable const> stencils(
      Far::StencilTableFactory::Create(*refiner, options));
  const int coarse = refiner->GetLevel(0).GetNumVertices();
  const int faces = refiner->GetLevel(kLevel).GetNumFaces();

  const std::vector<float> cpu = evaluate<Osd::CpuEvaluator>(stencils.get(), coarse);
  const std::vector<float> tbb = evaluate<Osd::TbbEvaluator>(stencils.get(), coarse);
  const bool same = !cpu.empty() && cpu.size() == tbb.size() &&
                    std::memcmp(cpu.data(), tbb.data(), cpu.size() * sizeof(float)) == 0;
  // Catmull-Clark never moves a point of a unit cube outside it.
  bool inside = true;
  for (float value : cpu) inside = inside && value >= -0.5f && value <= 0.5f;
  if (!same || !inside) {
    std::fprintf(stderr, "same=%d inside=%d\n", same, inside);
    return 1;
  }
  const std::string glsl = Osd::GLSLPatchShaderSource::GetPatchBasisShaderSource();
  if (glsl.find("OsdEvaluatePatchBasis(") == std::string::npos) {
    std::fprintf(stderr, "no patch basis in %zu bytes of GLSL\n", glsl.size());
    return 1;
  }
  std::printf("faces=%d vertices=%zu\n", faces, cpu.size() / kComponents);
  return 0;
}
