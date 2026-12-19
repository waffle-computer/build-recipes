// The calling thread must steal one task from a worker. Prints "stolen" and exits 0, or hangs.
// Without patches/wasi-stack-bounds.patch it hangs: a WASI main stack of 1 MiB or less makes
// can_steal() false on the main thread.
#include <oneapi/tbb/global_control.h>
#include <oneapi/tbb/task_arena.h>
#include <oneapi/tbb/task_group.h>
#include <atomic>
#include <cstdio>
#include <thread>

int main() {
  tbb::global_control two(tbb::global_control::max_allowed_parallelism, 2);
  tbb::task_arena arena(2);
  std::atomic<bool> worker_busy{false}, child_ran{false};
  arena.execute([&] {
    tbb::task_group outer;
    outer.run([&] {
      tbb::task_group inner;
      inner.run([&] { child_ran = true; });
      worker_busy = true;
      while (!child_ran) std::this_thread::yield();  // only another thread can run the child now
      inner.wait();
    });
    while (!worker_busy) std::this_thread::yield();  // the worker has taken the outer task
    outer.wait();
  });
  std::puts("stolen");
}
