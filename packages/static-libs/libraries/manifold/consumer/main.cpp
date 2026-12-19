#include <manifold/manifold.h>

#include <atomic>
#include <chrono>
#include <cmath>
#include <cstdio>
#include <cstdlib>
#include <thread>

#if __has_include(<manifold/cross_section.h>)
#error "Installed the disabled CrossSection API"
#endif

static_assert(MANIFOLD_PAR == 1, "Expected the parallel Manifold library");

namespace {
using manifold::Manifold;
using manifold::MeshGL;
using manifold::OpType;
using manifold::vec3;

void require(bool condition, const char* failure) {
  if (condition) return;
  std::fprintf(stderr, "%s\n", failure);
  std::exit(EXIT_FAILURE);
}

double subtract(const MeshGL& solid, const MeshGL& cutter) {
  const auto result = Manifold::BatchBoolean({Manifold(solid), Manifold(cutter)}, OpType::Subtract);
  const auto mesh = result.GetMeshGL();
  require(result.Status() == Manifold::Error::NoError, "Subtraction failed");
  require(mesh.NumTri() > 0 && mesh.triVerts.size() == 3 * mesh.NumTri(), "Invalid triangle list");
  for (auto index : mesh.triVerts) {
    require(index < mesh.NumVert(), "Triangle index outside the vertex buffer");
  }
  const Manifold roundTrip(mesh);
  require(roundTrip.Status() == Manifold::Error::NoError, "Invalid MeshGL result");
  return roundTrip.Volume();
}

MeshGL denseSphere() {
  const auto caller = std::this_thread::get_id();
  std::atomic<bool> worker{false};
  // The caller can finish the entire sampling pass while Waffle is starting a worker.
  const auto deadline = std::chrono::steady_clock::now() + std::chrono::minutes(1);
  const auto field = [&](vec3 point) {
    if (!worker && std::this_thread::get_id() != caller) worker = true;
    while (!worker) {
      require(std::chrono::steady_clock::now() < deadline, "No worker sampled the level set");
      std::this_thread::yield();
    }
    return 1.0 - length(point);
  };
  const auto sphere = Manifold::LevelSet(field, {vec3(-1.2), vec3(1.2)}, 0.05);
  const auto mesh = sphere.GetMeshGL();
  require(worker, "Level set never called a worker");
  require(sphere.Status() == Manifold::Error::NoError, "Sphere generation failed");
  require(mesh.NumTri() > 10000, "Sphere below the parallel threshold");
  return mesh;
}

void checkOpenMesh() {
  MeshGL triangle;
  triangle.vertProperties = {0, 0, 0, 1, 0, 0, 0, 1, 0};
  triangle.triVerts = {0, 1, 2};
  const Manifold open(triangle);
  require(open.Status() == Manifold::Error::NotManifold && open.IsEmpty(), "Open mesh accepted");
}
}  // namespace

int main() {
  const auto cube = Manifold::Cube(vec3(1), true);
  const double volume = subtract(cube.GetMeshGL(), cube.Translate({0.5, 0, 0}).GetMeshGL());
  require(std::abs(volume - 0.5) < 1e-6, "Overlapping cubes did not leave half a cube");

  const auto sphere = denseSphere();
  const auto cutter = Manifold::Cube(vec3(4), true).Translate({2, 0, 0}).GetMeshGL();
  const double half = subtract(sphere, cutter);
  require(std::abs(half - Manifold(sphere).Volume() / 2) < 1e-5, "Sphere was not bisected");
  require(std::abs(subtract(sphere, cutter) - half) < 1e-6, "Repeated cut changed volume");
  checkOpenMesh();
  std::printf("cube=%g dense=%u worker=ok open=rejected\n", volume, sphere.NumTri());
}
