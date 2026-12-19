#include <cstdio>

#include <Eigen/Dense>

namespace {

constexpr double kTolerance = 1e-9;
constexpr int kSize = 24;

// A fixed, well-conditioned matrix: diagonally dominant with deterministic off-diagonal terms.
Eigen::MatrixXd fixture() {
  Eigen::MatrixXd m(kSize, kSize);
  for (int row = 0; row < kSize; ++row) {
    for (int col = 0; col < kSize; ++col) {
      m(row, col) = row == col ? kSize + row : 1.0 / (1 + row + 2 * col);
    }
  }
  return m;
}

}  // namespace

int main() {
  const Eigen::MatrixXd a = fixture();
  const Eigen::JacobiSVD<Eigen::MatrixXd> svd(a, Eigen::ComputeFullU | Eigen::ComputeFullV);
  const Eigen::MatrixXd rebuilt =
      svd.matrixU() * svd.singularValues().asDiagonal() * svd.matrixV().transpose();
  const bool svd_ok = (rebuilt - a).norm() < kTolerance * a.norm();

  const Eigen::MatrixXd symmetric = a + a.transpose();
  const Eigen::SelfAdjointEigenSolver<Eigen::MatrixXd> eigen(symmetric);
  const Eigen::MatrixXd recomposed = eigen.eigenvectors() * eigen.eigenvalues().asDiagonal() *
                                     eigen.eigenvectors().transpose();
  const bool eigen_ok = eigen.info() == Eigen::Success &&
                        (recomposed - symmetric).norm() < kTolerance * symmetric.norm();

  if (!svd_ok || !eigen_ok) {
    std::fprintf(stderr, "svd=%d eigen=%d\n", svd_ok, eigen_ok);
    return 1;
  }
  std::printf("svd=ok eigen=ok\n");
  return 0;
}
