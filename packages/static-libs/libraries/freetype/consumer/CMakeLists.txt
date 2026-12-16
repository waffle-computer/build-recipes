cmake_minimum_required(VERSION 3.31)
project(freetype_consumer C)

find_package(freetype CONFIG REQUIRED)
add_executable(consumer main.c)
target_link_libraries(consumer PRIVATE Freetype::Freetype)
