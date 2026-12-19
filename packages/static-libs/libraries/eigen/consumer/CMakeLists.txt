cmake_minimum_required(VERSION 3.31)
project(eigen_consumer CXX)

find_package(Eigen3 CONFIG REQUIRED)
add_executable(consumer main.cpp)
target_link_libraries(consumer PRIVATE Eigen3::Eigen)
