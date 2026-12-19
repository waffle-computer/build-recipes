cmake_minimum_required(VERSION 3.31)
project(opensubdiv_consumer CXX)

# OpenSubdivConfig.cmake does not look up the TBB target its osdCPU_static target links.
find_package(TBB CONFIG REQUIRED)
find_package(OpenSubdiv CONFIG REQUIRED)
add_executable(consumer main.cpp)
target_link_libraries(consumer PRIVATE OpenSubdiv::osdGPU_static OpenSubdiv::osdCPU_static)
