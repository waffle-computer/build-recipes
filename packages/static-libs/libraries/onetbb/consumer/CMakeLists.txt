cmake_minimum_required(VERSION 3.31)
project(onetbb_consumer CXX)

find_package(TBB CONFIG REQUIRED)
add_executable(consumer main.cpp)
target_link_libraries(consumer PRIVATE TBB::tbb)
