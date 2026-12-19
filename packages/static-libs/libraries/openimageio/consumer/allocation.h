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
