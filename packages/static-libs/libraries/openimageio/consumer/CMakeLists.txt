cmake_minimum_required(VERSION 3.31)
project(openimageio_consumer CXX)

find_package(OpenImageIO CONFIG REQUIRED)
add_executable(consumer main.cpp)
target_compile_features(consumer PRIVATE cxx_std_17)
target_link_libraries(consumer PRIVATE OpenImageIO::OpenImageIO)
