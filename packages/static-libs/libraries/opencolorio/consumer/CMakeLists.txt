cmake_minimum_required(VERSION 3.31)
project(opencolorio_consumer CXX)

find_package(OpenColorIO CONFIG REQUIRED)
add_executable(consumer main.cpp)
target_compile_features(consumer PRIVATE cxx_std_17)
target_link_libraries(consumer PRIVATE OpenColorIO::OpenColorIO)
