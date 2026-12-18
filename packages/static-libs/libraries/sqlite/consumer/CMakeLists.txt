cmake_minimum_required(VERSION 3.31)
project(sqlite_consumer C)

find_package(SQLite3 REQUIRED)
add_executable(consumer main.c)
target_link_libraries(consumer PRIVATE SQLite::SQLite3)
