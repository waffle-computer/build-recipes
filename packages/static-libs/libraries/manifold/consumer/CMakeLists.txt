cmake_minimum_required(VERSION 3.31)
project(manifold_consumer CXX)

find_package(manifold CONFIG REQUIRED)
add_executable(consumer main.cpp)
target_link_libraries(consumer PRIVATE manifold::manifold)
