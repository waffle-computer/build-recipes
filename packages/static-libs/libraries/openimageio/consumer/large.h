// A large image, written and read in separate programs so that each one's memory can be measured.
#pragma once

#include <string>

/** Writes a square RGB image one scanline at a time. */
bool write_large(const std::string& format, const std::string& file, int size);

/**
 * Reads it into one buffer and prints
 * "large <format> <pixel bytes> <memory before> <peak memory> <threads>".
 */
bool read_large(const std::string& format, const std::string& file);

/**
 * Reads one row of every image in the file but the first. Prints "row <image> <first value>" or
 * "error <image> <message>" for each, then "memory <memory before> <peak memory>". When the file
 * does not open, it prints only "error 0 <message>".
 */
bool read_rows(const std::string& format, const std::string& file, int row);
