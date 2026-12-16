cmake_minimum_required(VERSION 3.31)
project(robin_map_consumer CXX)

find_package(tsl-robin-map CONFIG REQUIRED)
add_executable(consumer main.cpp)
target_link_libraries(consumer PRIVATE tsl::robin_map)
