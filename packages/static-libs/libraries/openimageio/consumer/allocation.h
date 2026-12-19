// Images that cannot be held in memory. Each must be an error, not an exception or a smaller buffer.
#pragma once

#include <string>

/**
 * Allocates images whose sizes need more than 32 bits, in the ways a program can ask for one, and
 * reads `file`, whose pixels need that much. Prints "impossible-sizes <checks>".
 */
bool refuse_impossible_sizes(const std::string& file);

/**
 * Reads up to four channels of the file's first image the way Blender does, and prints "read" or
 * "error <message>".
 */
bool read_colors(const std::string& format, const std::string& file);

/**
 * Reads one pixel through an ImageCache that divides the file into tiles of this size, and prints
 * "read" or "error <message>".
 */
bool read_tile(const std::string& file, int tile_size);

/** Reads a truncated HDR row from two threads and a valid row under memory pressure. */
bool check_tile_cache(const std::string& file);
