/*
 * Loads one font three ways (plain TrueType, gzip-compressed through FT_Gzip_Uncompress, and
 * WOFF2 through the Brotli decoder), renders the glyph for 'A' from each and prints its coverage,
 * so the caller can check that all three decode to the same outline.
 *
 * Usage: consumer <font.ttf> <font.ttf.gz> <font.woff2>
 */
#include <stdio.h>
#include <stdlib.h>

#include <ft2build.h>
#include FT_FREETYPE_H
#include FT_GZIP_H
#include FT_SYSTEM_H

enum { PIXEL_SIZE = 64, EXPECTED_ARGS = 4 };

static void* memory_alloc(FT_Memory memory, long size) {
  (void)memory;
  return malloc((size_t)size);
}

static void memory_free(FT_Memory memory, void* block) {
  (void)memory;
  free(block);
}

static void* memory_realloc(FT_Memory memory, long current, long size, void* block) {
  (void)memory;
  (void)current;
  return realloc(block, (size_t)size);
}

static struct FT_MemoryRec_ gzip_memory = {NULL, memory_alloc, memory_free, memory_realloc};

static unsigned char* read_file(const char* path, unsigned long* size) {
  FILE* file = fopen(path, "rb");
  if (!file) return NULL;
  fseek(file, 0, SEEK_END);
  long length = ftell(file);
  fseek(file, 0, SEEK_SET);
  unsigned char* bytes = malloc((size_t)length);
  if (bytes && fread(bytes, 1, (size_t)length, file) != (size_t)length) {
    free(bytes);
    bytes = NULL;
  }
  fclose(file);
  *size = (unsigned long)length;
  return bytes;
}

static int report(FT_Library library, const char* label, const unsigned char* bytes,
                  unsigned long size) {
  FT_Face face;
  FT_Error error = FT_New_Memory_Face(library, bytes, (FT_Long)size, 0, &face);
  if (error) {
    fprintf(stderr, "%s: FT_New_Memory_Face failed: %d\n", label, error);
    return 1;
  }
  error = FT_Set_Pixel_Sizes(face, 0, PIXEL_SIZE);
  if (!error) error = FT_Load_Char(face, 'A', FT_LOAD_RENDER);
  if (error) {
    fprintf(stderr, "%s: rendering 'A' failed: %d\n", label, error);
    FT_Done_Face(face);
    return 1;
  }
  const FT_Bitmap* bitmap = &face->glyph->bitmap;
  unsigned long ink = 0;
  for (unsigned int row = 0; row < bitmap->rows; ++row) {
    const unsigned char* line = bitmap->buffer + (long)row * bitmap->pitch;
    for (unsigned int column = 0; column < bitmap->width; ++column) ink += line[column];
  }
  printf("%s glyphs=%ld width=%u rows=%u ink=%lu\n", label, face->num_glyphs, bitmap->width,
         bitmap->rows, ink);
  FT_Done_Face(face);
  return 0;
}

int main(int argc, char** argv) {
  if (argc != EXPECTED_ARGS) {
    fprintf(stderr, "usage: %s <font.ttf> <font.ttf.gz> <font.woff2>\n", argv[0]);
    return 2;
  }
  FT_Library library;
  if (FT_Init_FreeType(&library)) return 1;
  FT_Int major, minor, patch;
  FT_Library_Version(library, &major, &minor, &patch);
  printf("freetype %d.%d.%d\n", major, minor, patch);

  unsigned long ttf_size, gz_size, woff2_size;
  unsigned char* ttf = read_file(argv[1], &ttf_size);
  unsigned char* gz = read_file(argv[2], &gz_size);
  unsigned char* woff2 = read_file(argv[3], &woff2_size);
  unsigned char* inflated = malloc(ttf_size);
  FT_ULong inflated_size = ttf_size;
  int failures = !ttf || !gz || !woff2 || !inflated;
  if (!failures && FT_Gzip_Uncompress(&gzip_memory, inflated, &inflated_size,
                                      gz, gz_size)) {
    fprintf(stderr, "gzip: FT_Gzip_Uncompress failed\n");
    failures = 1;
  }
  if (!failures) {
    failures += report(library, "ttf", ttf, ttf_size);
    failures += report(library, "gzip", inflated, inflated_size);
    failures += report(library, "woff2", woff2, woff2_size);
  }
  free(ttf);
  free(gz);
  free(woff2);
  free(inflated);
  FT_Done_FreeType(library);
  return failures ? 1 : 0;
}
