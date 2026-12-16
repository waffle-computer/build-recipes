#include <algorithm>
#include <cstdint>
#include <cstdio>
#include <string>
#include <unordered_map>
#include <unordered_set>

#include <tsl/robin_map.h>
#include <tsl/robin_set.h>

namespace {

constexpr std::uint32_t kOperations = 200000;
constexpr std::uint32_t kKeySpace = 50000;

std::uint32_t next(std::uint32_t& state) {
  state ^= state << 13;
  state ^= state >> 17;
  state ^= state << 5;
  return state;
}

bool same(const tsl::robin_map<std::string, std::uint32_t>& map,
          const std::unordered_map<std::string, std::uint32_t>& oracle) {
  if (map.size() != oracle.size()) return false;
  for (const auto& [key, value] : oracle) {
    const auto found = map.find(key);
    if (found == map.end() || found->second != value) return false;
  }
  return true;
}

}  // namespace

int main() {
  tsl::robin_map<std::string, std::uint32_t> map;
  tsl::robin_set<std::uint32_t> set;
  std::unordered_map<std::string, std::uint32_t> map_oracle;
  std::unordered_set<std::uint32_t> set_oracle;
  std::uint32_t state = 0x9e3779b9u;
  for (std::uint32_t step = 0; step < kOperations; ++step) {
    const std::uint32_t key = next(state) % kKeySpace;
    const std::string name = "key-" + std::to_string(key);
    if (next(state) % 3 == 0) {
      map.erase(name);
      map_oracle.erase(name);
      set.erase(key);
      set_oracle.erase(key);
      continue;
    }
    map[name] = step;
    map_oracle[name] = step;
    set.insert(key);
    set_oracle.insert(key);
  }
  map.rehash(0);
  const bool sets_match = set.size() == set_oracle.size() &&
                          std::all_of(set_oracle.begin(), set_oracle.end(),
                                      [&](std::uint32_t key) { return set.count(key) == 1; });
  if (!same(map, map_oracle) || !sets_match) {
    std::fprintf(stderr, "robin-map diverged from the standard containers\n");
    return 1;
  }
  std::printf("map=%zu set=%zu\n", map.size(), set.size());
  return 0;
}
