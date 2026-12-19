cmake_minimum_required(VERSION 3.31)
project(openimageio_consumer C CXX)

find_package(OpenImageIO CONFIG REQUIRED)
add_executable(consumer main.cpp allocation.cpp images.cpp damaged.cpp large.cpp)
target_compile_features(consumer PRIVATE cxx_std_17)
target_link_libraries(consumer PRIVATE OpenImageIO::OpenImageIO)

# The command interpreter that filesystem_test's popen starts.
add_executable(sh ../../../fixtures/openimageio/sh.c)
