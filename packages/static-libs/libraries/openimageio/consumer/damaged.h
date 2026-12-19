// Cut-off and corrupted copies of a valid file. Reading one must not throw.
#pragma once

#include <string>

/**
 * Reads the first bytes of a file, for many lengths. Each copy must return an error (for JPEG, a
 * warning) or the whole image: some formats end with bytes a reader can do without. Prints
 * "cut <format> <copies>".
 */
bool read_cut_files(const std::string& format, const std::string& file);

/** Prints "corrupt <format> <copies> <copies that returned an error>". */
bool read_corrupt_files(const std::string& format, const std::string& file);
