import { BLENDER_LINKED_IMPORTS } from "./blender.ts"

// Exact function imports of the final unoptimized family links. Entries with the same import set
// share a row. Names within a namespace are sorted so import numbering can change under optimization.
const contracts: readonly [readonly string[], Readonly<Record<string, string>>][] = [
  [
    ["less-upstream-c/lessecho"],
    {
      runtime_proc: "clock_nanosleep signal",
      wasi_snapshot_preview1:
        "args_get args_sizes_get fd_fdstat_get fd_seek fd_write poll_oneoff proc_exit",
    },
  ],
  [
    ["less-upstream-c/less"],
    {
      runtime_fs:
        "fd_add_seals fd_filestat_ext fd_filestat_set_mode fd_get_seals getcwd nprocessors path_access path_filestat_ext path_open_mode sysinfo",
      runtime_proc:
        "claim_signal clock_nanosleep dup fd_cloexec fd_dup kill kill_group pipe2 prlimit probe_process process_id signal signal_mask sigsuspend spawn tty_ioctl waitid",
      wasi_snapshot_preview1:
        "args_get args_sizes_get clock_time_get environ_get environ_sizes_get fd_close fd_fdstat_get fd_fdstat_set_flags fd_filestat_get fd_read fd_seek fd_sync fd_write path_filestat_get path_open path_readlink path_rename poll_oneoff proc_exit",
    },
  ],
  [
    ["tar-libarchive-c/tar"],
    {
      runtime_fs:
        "chdir fchdir fd_add_seals fd_filestat_ext fd_filestat_set_mode fd_get_seals nprocessors path_access path_create_directory_mode path_filestat_ext path_filestat_set_mode path_mkfifo path_open_mode sysinfo umask uname_release",
      runtime_proc: "claim_signal clock_nanosleep fd_cloexec fd_dup prlimit signal signal_mask",
      wasi_snapshot_preview1:
        "args_get args_sizes_get clock_time_get environ_get environ_sizes_get fd_close fd_fdstat_get fd_fdstat_set_flags fd_filestat_get fd_filestat_set_size fd_filestat_set_times fd_read fd_readdir fd_seek fd_tell fd_write path_create_directory path_filestat_get path_filestat_set_times path_link path_open path_readlink path_remove_directory path_rename path_symlink path_unlink_file poll_oneoff proc_exit random_get",
    },
  ],
  [
    ["libarchive-c/unzip"],
    {
      runtime_fs: "fd_filestat_ext path_create_directory_mode path_filestat_ext path_open_mode",
      runtime_proc:
        "claim_signal clock_nanosleep kill kill_group probe_process process_id signal signal_mask tty_ioctl",
      wasi_snapshot_preview1:
        "args_get args_sizes_get environ_get environ_sizes_get fd_close fd_fdstat_get fd_fdstat_set_flags fd_filestat_get fd_filestat_set_times fd_read fd_seek fd_tell fd_write path_create_directory path_filestat_get path_filestat_set_times path_open path_symlink path_unlink_file poll_oneoff proc_exit",
    },
  ],
  [
    ["tree-upstream-c/tree"],
    {
      runtime_fs:
        "fd_add_seals fd_filestat_ext fd_get_seals getcwd path_filestat_ext path_open_mode uname_release",
      runtime_proc: "clock_nanosleep fd_cloexec fd_dup signal tty_ioctl",
      wasi_snapshot_preview1:
        "args_get args_sizes_get clock_time_get environ_get environ_sizes_get fd_close fd_fdstat_get fd_fdstat_set_flags fd_filestat_get fd_read fd_readdir fd_seek fd_write path_filestat_get path_open path_readlink poll_oneoff proc_exit",
    },
  ],
  [
    ["git-wasi-upstream-c/git"],
    {
      runtime_fs:
        "chdir fd_add_seals fd_filestat_ext fd_get_seals getcwd nprocessors path_access path_create_directory_mode path_filestat_ext path_filestat_set_mode path_open_mode path_statfs sysinfo umask uname_release",
      runtime_net:
        "accept4 bind connect getsockname getsockopt listen recvmsg send sendmsg sendto setsockopt shutdown socket",
      runtime_proc:
        "claim_signal clock_nanosleep dup exec fd_cloexec fd_dup fork_reserve fork_resume getpgid itimer_set kill kill_group parent_process_id pipe2 prlimit probe_process process_id setsid signal signal_mask sigsuspend thread_exit thread_kill tty_ioctl waitid",
      wafflify: "suspend",
      wasi: "thread-spawn",
      wasi_snapshot_preview1:
        "args_get args_sizes_get clock_time_get environ_get environ_sizes_get fd_close fd_fdstat_get fd_fdstat_set_flags fd_filestat_get fd_filestat_set_size fd_pread fd_read fd_readdir fd_renumber fd_seek fd_sync fd_tell fd_write path_create_directory path_filestat_get path_filestat_set_times path_link path_open path_readlink path_remove_directory path_rename path_symlink path_unlink_file poll_oneoff proc_exit random_get sched_yield",
    },
  ],
  [
    ["dash-upstream-c/dash"],
    {
      runtime_fs:
        "chdir fd_add_seals fd_filestat_ext fd_get_seals getcwd nprocessors path_access path_filestat_ext path_open_mode sysinfo umask",
      runtime_proc:
        "children_cpu_time claim_signal clock_nanosleep exec fd_cloexec fd_dup fork_reserve fork_resume getpgid kill kill_group parent_process_id pipe2 prlimit probe_process process_id setpgid signal signal_mask sigsuspend tty_ioctl waitid",
      wafflify: "suspend",
      wasi_snapshot_preview1:
        "args_get args_sizes_get clock_time_get environ_get environ_sizes_get fd_close fd_fdstat_get fd_fdstat_set_flags fd_filestat_get fd_read fd_readdir fd_write path_filestat_get path_open poll_oneoff proc_exit",
    },
  ],
  [
    ["bash-gnu-c/bash"],
    {
      runtime_fs:
        "chdir fd_add_seals fd_filestat_ext fd_filestat_set_mode fd_get_seals getcwd memfd_create nprocessors path_access path_filestat_ext path_open_mode sysinfo umask uname_release",
      runtime_net:
        "bind connect getpeername getsockname getsockopt recvmsg send sendmsg sendto setsockopt socket",
      runtime_proc:
        "children_cpu_time claim_signal clock_nanosleep dup exec fd_cloexec fd_dup fork_reserve fork_resume getpgid itimer_set kill kill_group parent_process_id pipe2 ppoll prlimit probe_process process_id setpgid signal signal_mask sigsuspend tty_ioctl waitid",
      wafflify: "suspend",
      wasi_snapshot_preview1:
        "args_get args_sizes_get clock_time_get environ_get environ_sizes_get fd_close fd_fdstat_get fd_fdstat_set_flags fd_filestat_get fd_read fd_readdir fd_seek fd_tell fd_write path_filestat_get path_open path_readlink path_rename path_unlink_file poll_oneoff proc_exit random_get",
    },
  ],
  [
    ["binutils-gnu-c/strings"],
    {
      runtime_fs:
        "fd_add_seals fd_filestat_ext fd_get_seals getcwd nprocessors path_filestat_ext path_filestat_set_mode path_open_mode sysinfo umask",
      runtime_proc: "clock_nanosleep fd_cloexec fd_dup prlimit signal tty_ioctl",
      wasi_snapshot_preview1:
        "args_get args_sizes_get clock_time_get environ_get environ_sizes_get fd_close fd_fdstat_get fd_fdstat_set_flags fd_filestat_get fd_read fd_seek fd_write path_filestat_get path_open path_readlink path_unlink_file poll_oneoff proc_exit",
    },
  ],
  [["blender-upstream-cxx/blender"], BLENDER_LINKED_IMPORTS],
  [
    ["btop-upstream-cxx/btop"],
    {
      runtime_fs:
        "fd_add_seals fd_filestat_ext fd_get_seals getcwd nprocessors path_access path_create_directory_mode path_filestat_ext path_open_mode path_statfs sysinfo uname_release",
      runtime_proc:
        "claim_signal clock_nanosleep fd_cloexec fd_dup kill kill_group ppoll prlimit probe_process process_id signal signal_mask sigsuspend thread_exit thread_kill tty_ioctl",
      wasi: "thread-spawn",
      wasi_snapshot_preview1:
        "args_get args_sizes_get clock_time_get environ_get environ_sizes_get fd_close fd_fdstat_get fd_fdstat_set_flags fd_filestat_get fd_read fd_readdir fd_seek fd_write path_create_directory path_filestat_get path_open path_readlink path_remove_directory path_rename path_unlink_file poll_oneoff proc_exit random_get sched_yield",
    },
  ],
  [
    ["fastfetch-upstream-c/fastfetch"],
    {
      runtime_fs:
        "fd_add_seals fd_filestat_ext fd_get_seals getcwd nprocessors path_access path_create_directory_mode path_filestat_ext path_open_mode sysinfo uname_release",
      runtime_proc:
        "claim_signal clock_nanosleep fd_cloexec fd_dup kill kill_group pipe2 prlimit probe_process process_id signal signal_mask spawn tty_ioctl waitid",
      wasi_snapshot_preview1:
        "args_get args_sizes_get clock_time_get environ_get environ_sizes_get fd_close fd_fdstat_get fd_fdstat_set_flags fd_filestat_get fd_read fd_readdir fd_seek fd_write path_create_directory path_filestat_get path_open path_readlink poll_oneoff proc_exit",
    },
  ],
  [
    ["file-upstream-c/file"],
    {
      runtime_fs:
        "fd_add_seals fd_filestat_ext fd_get_seals path_access path_filestat_ext path_open_mode umask",
      runtime_proc:
        "claim_signal clock_nanosleep fd_cloexec fd_dup fork_reserve fork_resume pipe2 signal signal_mask sigsuspend spawn tty_ioctl waitid",
      wafflify: "suspend",
      wasi_snapshot_preview1:
        "args_get args_sizes_get environ_get environ_sizes_get fd_close fd_fdstat_get fd_fdstat_set_flags fd_filestat_get fd_pread fd_read fd_readdir fd_seek fd_tell fd_write path_filestat_get path_filestat_set_times path_open path_readlink path_unlink_file poll_oneoff proc_exit random_get",
    },
  ],
  [
    ["sqlite3-upstream-c/sqlite3"],
    {
      runtime_fs:
        "chdir fd_add_seals fd_filestat_ext fd_get_seals fd_lock getcwd nprocessors path_access path_create_directory_mode path_filestat_ext path_filestat_set_mode path_open_mode sysinfo uname_release",
      runtime_proc:
        "children_cpu_time claim_signal clock_nanosleep fd_cloexec fd_dup pipe2 prlimit process_id signal signal_mask spawn tty_ioctl waitid",
      wasi_snapshot_preview1:
        "args_get args_sizes_get clock_time_get environ_get environ_sizes_get fd_close fd_datasync fd_fdstat_get fd_fdstat_set_flags fd_filestat_get fd_filestat_set_size fd_pread fd_pwrite fd_read fd_readdir fd_seek fd_write path_create_directory path_filestat_get path_filestat_set_times path_open path_readlink path_remove_directory path_symlink path_unlink_file poll_oneoff proc_exit",
    },
  ],
  [
    ["init-rust/init"],
    {
      runtime_fs:
        "chdir fd_add_seals fd_filestat_ext fd_get_seals getcwd nprocessors path_create_directory_mode path_filestat_ext path_filestat_set_mode path_open_mode sync sysinfo",
      runtime_net: "accept4 bind connect listen recv send setsockopt socket",
      runtime_proc:
        "claim_signal clock_nanosleep exec fd_cloexec fd_dup fork_reserve fork_resume kill kill_group pipe2 prlimit probe_process process_id reboot setsid signal signal_mask tty_ioctl waitid",
      wafflify: "suspend",
      wasi_snapshot_preview1:
        "args_get args_sizes_get clock_time_get environ_get environ_sizes_get fd_close fd_fdstat_get fd_fdstat_set_flags fd_filestat_get fd_read fd_readdir fd_seek fd_write path_create_directory path_filestat_get path_open path_unlink_file poll_oneoff proc_exit",
    },
  ],
  [
    ["hostctl-rust/hostctl"],
    {
      runtime_fs: "fd_add_seals fd_get_seals getcwd",
      runtime_net: "connect recv send shutdown socket",
      runtime_proc: "claim_signal clock_nanosleep fd_cloexec fd_dup pipe2 signal signal_mask",
      wasi_snapshot_preview1:
        "args_get args_sizes_get environ_get environ_sizes_get fd_close fd_fdstat_get fd_fdstat_set_flags fd_read fd_seek fd_write poll_oneoff proc_exit",
    },
  ],
  [
    ["grep-gnu-c/grep"],
    {
      runtime_fs:
        "fchdir fd_add_seals fd_filestat_ext fd_get_seals nprocessors path_filestat_ext path_open_mode sysinfo",
      runtime_proc: "clock_nanosleep fd_cloexec fd_dup prlimit signal tty_ioctl",
      wasi_snapshot_preview1:
        "args_get args_sizes_get environ_get environ_sizes_get fd_close fd_fdstat_get fd_fdstat_set_flags fd_filestat_get fd_read fd_readdir fd_seek fd_tell fd_write path_filestat_get path_open poll_oneoff proc_exit",
    },
  ],
  [
    ["gzip-gnu-c/gzip"],
    {
      runtime_fs:
        "fd_add_seals fd_filestat_ext fd_filestat_set_mode fd_get_seals path_filestat_ext path_open_mode",
      runtime_proc: "claim_signal clock_nanosleep fd_cloexec fd_dup signal signal_mask tty_ioctl",
      wasi_snapshot_preview1:
        "args_get args_sizes_get clock_time_get environ_get environ_sizes_get fd_close fd_datasync fd_fdstat_get fd_fdstat_set_flags fd_filestat_get fd_filestat_set_times fd_read fd_readdir fd_seek fd_sync fd_tell fd_write path_filestat_get path_filestat_set_times path_open path_remove_directory path_unlink_file poll_oneoff proc_exit",
    },
  ],
  [
    ["make-gnu-c/make"],
    {
      runtime_fs:
        "chdir fd_add_seals fd_filestat_ext fd_get_seals fd_lock getcwd path_access path_filestat_ext path_mkfifo path_open_mode sysinfo umask",
      runtime_proc:
        "claim_signal clock_nanosleep dup exec fd_cloexec fd_dup kill kill_group pipe2 ppoll probe_process process_id signal signal_mask sigsuspend spawn tty_ioctl waitid",
      wasi_snapshot_preview1:
        "args_get args_sizes_get clock_time_get environ_get environ_sizes_get fd_close fd_fdstat_get fd_fdstat_set_flags fd_filestat_get fd_filestat_set_size fd_read fd_readdir fd_seek fd_write path_filestat_get path_open path_readlink path_remove_directory path_unlink_file poll_oneoff proc_exit random_get",
    },
  ],
  [
    ["patch-gnu-c/patch"],
    {
      runtime_fs:
        "chdir fchdir fd_add_seals fd_filestat_ext fd_filestat_set_mode fd_get_seals getcwd path_access path_create_directory_mode path_filestat_ext path_filestat_set_mode path_open_mode",
      runtime_proc:
        "claim_signal clock_nanosleep dup fd_cloexec fd_dup prlimit signal signal_mask spawn tty_ioctl waitid",
      wasi_snapshot_preview1:
        "args_get args_sizes_get clock_time_get environ_get environ_sizes_get fd_close fd_fdstat_get fd_fdstat_set_flags fd_filestat_get fd_filestat_set_times fd_read fd_readdir fd_seek fd_write path_create_directory path_filestat_get path_filestat_set_times path_open path_readlink path_remove_directory path_rename path_symlink path_unlink_file poll_oneoff proc_exit random_get",
    },
  ],
  [
    ["awk-onetrueawk-c/awk"],
    {
      runtime_fs: "fd_add_seals fd_filestat_ext fd_get_seals path_filestat_ext path_open_mode",
      runtime_proc:
        "claim_signal clock_nanosleep fd_cloexec fd_dup pipe2 signal signal_mask spawn waitid",
      wasi_snapshot_preview1:
        "args_get args_sizes_get clock_time_get environ_get environ_sizes_get fd_close fd_fdstat_get fd_fdstat_set_flags fd_filestat_get fd_read fd_renumber fd_seek fd_write path_filestat_get path_open poll_oneoff proc_exit",
    },
  ],
  [
    ["diffutils-gnu-c/diff"],
    {
      runtime_fs: "fd_add_seals fd_filestat_ext fd_get_seals path_filestat_ext path_open_mode",
      runtime_proc:
        "claim_signal clock_nanosleep fd_cloexec fd_dup pipe2 signal signal_mask spawn tty_ioctl waitid",
      wasi_snapshot_preview1:
        "args_get args_sizes_get clock_time_get environ_get environ_sizes_get fd_close fd_fdstat_get fd_fdstat_set_flags fd_filestat_get fd_read fd_readdir fd_seek fd_tell fd_write path_filestat_get path_open path_readlink poll_oneoff proc_exit",
    },
  ],
  [
    ["diffutils-gnu-c/cmp"],
    {
      runtime_fs: "fd_add_seals fd_filestat_ext fd_get_seals path_filestat_ext path_open_mode",
      runtime_proc: "clock_nanosleep fd_cloexec fd_dup signal",
      wasi_snapshot_preview1:
        "args_get args_sizes_get environ_get environ_sizes_get fd_close fd_fdstat_get fd_fdstat_set_flags fd_filestat_get fd_read fd_seek fd_tell fd_write path_filestat_get path_open poll_oneoff proc_exit",
    },
  ],
  [
    ["diffutils-gnu-fork-c/diff3"],
    {
      runtime_fs: "fd_add_seals fd_filestat_ext fd_get_seals path_open_mode",
      runtime_proc:
        "claim_signal clock_nanosleep exec fd_cloexec fd_dup fork_reserve fork_resume pipe2 signal signal_mask waitid",
      wafflify: "suspend",
      wasi_snapshot_preview1:
        "args_get args_sizes_get environ_get environ_sizes_get fd_close fd_fdstat_get fd_fdstat_set_flags fd_filestat_get fd_read fd_renumber fd_seek fd_tell fd_write path_open poll_oneoff proc_exit",
    },
  ],
  [
    ["diffutils-gnu-fork-c/sdiff"],
    {
      runtime_fs:
        "fd_add_seals fd_filestat_ext fd_get_seals path_create_directory_mode path_filestat_ext path_open_mode",
      runtime_proc:
        "claim_signal clock_nanosleep exec fd_cloexec fd_dup fork_reserve fork_resume kill kill_group pipe2 probe_process process_id signal signal_mask waitid",
      wafflify: "suspend",
      wasi_snapshot_preview1:
        "args_get args_sizes_get clock_time_get environ_get environ_sizes_get fd_close fd_fdstat_get fd_fdstat_set_flags fd_filestat_get fd_read fd_seek fd_write path_create_directory path_filestat_get path_open path_unlink_file poll_oneoff proc_exit random_get",
    },
  ],
  [
    [
      "coreutils-utilities-crate-rust/cat",
      "coreutils-utilities-crate-rust/seq",
      "coreutils-checksums-crate-rust/sum",
      "coreutils-cut-crate-rust/cut",
      "coreutils-wc-crate-rust/wc",
      "coreutils-stateless-crates-rust/echo",
      "coreutils-stateless-crates-rust/tr",
      "coreutils-unmodified-crate-rust/basename",
      "coreutils-unmodified-crate-rust/comm",
      "coreutils-unmodified-crate-rust/dirname",
      "coreutils-unmodified-crate-rust/od",
      "coreutils-unmodified-crate-rust/paste",
    ],
    {
      runtime_fs: "fd_filestat_ext getcwd path_filestat_ext path_open_mode",
      runtime_proc: "signal tty_ioctl",
      wasi_snapshot_preview1:
        "args_get args_sizes_get environ_get environ_sizes_get fd_close fd_fdstat_get fd_filestat_get fd_read fd_write path_filestat_get path_open path_readlink proc_exit random_get",
    },
  ],
  [
    [
      "coreutils-utilities-crate-rust/head",
      "coreutils-utilities-crate-rust/tail",
      "coreutils-sort-uniq-rust/uniq",
      "coreutils-checksums-crate-rust/b2sum",
      "coreutils-checksums-crate-rust/cksum",
      "coreutils-checksums-crate-rust/md5sum",
      "coreutils-checksums-crate-rust/sha1sum",
      "coreutils-checksums-crate-rust/sha224sum",
      "coreutils-checksums-crate-rust/sha256sum",
      "coreutils-checksums-crate-rust/sha384sum",
      "coreutils-checksums-crate-rust/sha512sum",
      "coreutils-unmodified-crate-rust/base64",
    ],
    {
      runtime_fs: "fd_filestat_ext getcwd path_filestat_ext path_open_mode",
      runtime_proc: "signal tty_ioctl",
      wasi_snapshot_preview1:
        "args_get args_sizes_get environ_get environ_sizes_get fd_close fd_fdstat_get fd_filestat_get fd_read fd_seek fd_write path_filestat_get path_open path_readlink proc_exit random_get",
    },
  ],
  [
    ["coreutils-utilities-crate-rust/mkdir"],
    {
      runtime_fs:
        "fd_filestat_ext getcwd path_create_directory_mode path_filestat_ext path_filestat_set_mode path_open_mode",
      runtime_proc: "signal tty_ioctl",
      wasi_snapshot_preview1:
        "args_get args_sizes_get environ_get environ_sizes_get fd_close fd_fdstat_get fd_filestat_get fd_prestat_dir_name fd_prestat_get fd_read fd_write path_create_directory path_filestat_get path_open path_readlink path_remove_directory proc_exit random_get",
    },
  ],
  [
    ["coreutils-dd-threads-rust/dd"],
    {
      runtime_fs: "fd_filestat_ext getcwd nprocessors path_filestat_ext path_open_mode sysinfo",
      runtime_proc: "clock_nanosleep prlimit signal thread_exit tty_ioctl",
      wasi: "thread-spawn",
      wasi_snapshot_preview1:
        "args_get args_sizes_get clock_time_get environ_get environ_sizes_get fd_close fd_fdstat_get fd_filestat_get fd_filestat_set_size fd_read fd_seek fd_sync fd_write path_filestat_get path_open path_readlink poll_oneoff proc_exit random_get sched_yield",
    },
  ],
  [
    ["coreutils-file-ops-rust/cp"],
    {
      runtime_fs:
        "fd_filestat_ext getcwd path_create_directory_mode path_filestat_ext path_filestat_set_mode path_open_mode",
      runtime_proc: "signal tty_ioctl",
      wasi_snapshot_preview1:
        "args_get args_sizes_get clock_time_get environ_get environ_sizes_get fd_close fd_fdstat_get fd_filestat_get fd_filestat_set_times fd_read fd_readdir fd_write path_create_directory path_filestat_get path_link path_open path_readlink path_rename path_symlink path_unlink_file proc_exit random_get",
    },
  ],
  [
    ["coreutils-file-ops-rust/mv"],
    {
      runtime_fs:
        "fd_filestat_ext getcwd path_create_directory_mode path_filestat_ext path_open_mode",
      runtime_proc: "signal tty_ioctl",
      wasi_snapshot_preview1:
        "args_get args_sizes_get clock_time_get environ_get environ_sizes_get fd_close fd_fdstat_get fd_filestat_get fd_read fd_readdir fd_write path_create_directory path_filestat_get path_open path_readlink path_remove_directory path_rename path_unlink_file proc_exit random_get",
    },
  ],
  [
    ["coreutils-file-ops-rust/nl", "coreutils-unmodified-crate-rust/nproc"],
    {
      runtime_fs: "fd_filestat_ext getcwd nprocessors path_filestat_ext path_open_mode sysinfo",
      runtime_proc: "prlimit signal tty_ioctl",
      wasi_snapshot_preview1:
        "args_get args_sizes_get environ_get environ_sizes_get fd_close fd_fdstat_get fd_filestat_get fd_read fd_write path_filestat_get path_open path_readlink proc_exit random_get",
    },
  ],
  [
    ["coreutils-file-ops-rust/rm"],
    {
      runtime_fs: "fd_filestat_ext getcwd path_filestat_ext path_open_mode",
      runtime_proc: "signal tty_ioctl",
      wasi_snapshot_preview1:
        "args_get args_sizes_get clock_time_get environ_get environ_sizes_get fd_close fd_fdstat_get fd_filestat_get fd_read fd_readdir fd_write path_filestat_get path_open path_readlink path_remove_directory path_unlink_file proc_exit random_get",
    },
  ],
  [
    ["coreutils-file-ops-rust/touch"],
    {
      runtime_fs: "fd_filestat_ext getcwd path_filestat_ext path_open_mode",
      runtime_proc: "signal tty_ioctl",
      wasi_snapshot_preview1:
        "args_get args_sizes_get clock_time_get environ_get environ_sizes_get fd_close fd_fdstat_get fd_filestat_get fd_read fd_readdir fd_seek fd_write path_filestat_get path_filestat_set_times path_open path_readlink proc_exit random_get",
    },
  ],
  [
    ["coreutils-ls-rust/ls"],
    {
      runtime_fs: "fd_filestat_ext getcwd path_filestat_ext path_open_mode",
      runtime_proc: "signal tty_ioctl",
      wasi_snapshot_preview1:
        "args_get args_sizes_get clock_time_get environ_get environ_sizes_get fd_close fd_fdstat_get fd_filestat_get fd_read fd_readdir fd_seek fd_write path_filestat_get path_open path_readlink proc_exit random_get",
    },
  ],
  [
    ["coreutils-sort-uniq-rust/sort"],
    {
      runtime_fs:
        "fd_filestat_ext getcwd nprocessors path_create_directory_mode path_filestat_ext path_open_mode sysinfo",
      runtime_proc: "clock_nanosleep prlimit signal tty_ioctl",
      wasi_snapshot_preview1:
        "args_get args_sizes_get clock_time_get environ_get environ_sizes_get fd_close fd_fdstat_get fd_filestat_get fd_filestat_set_size fd_read fd_readdir fd_seek fd_write path_create_directory path_filestat_get path_open path_readlink path_remove_directory path_unlink_file poll_oneoff proc_exit random_get sched_yield",
    },
  ],
  [
    ["coreutils-which-rust/which"],
    {
      runtime_fs: "fd_filestat_ext getcwd path_access path_filestat_ext",
      runtime_proc: "signal",
      wasi_snapshot_preview1:
        "args_get args_sizes_get environ_get environ_sizes_get fd_fdstat_get fd_filestat_get fd_write path_filestat_get proc_exit",
    },
  ],
  [
    ["coreutils-env-rust/env"],
    {
      runtime_fs: "chdir fd_filestat_ext getcwd path_filestat_ext path_open_mode",
      runtime_proc: "exec signal tty_ioctl",
      wasi_snapshot_preview1:
        "args_get args_sizes_get environ_get environ_sizes_get fd_close fd_fdstat_get fd_filestat_get fd_read fd_write path_filestat_get path_open path_readlink proc_exit random_get",
    },
  ],
  [
    ["coreutils-date-crate-rust/date"],
    {
      runtime_fs: "fd_filestat_ext getcwd path_filestat_ext path_open_mode",
      runtime_proc: "signal tty_ioctl",
      wasi_snapshot_preview1:
        "args_get args_sizes_get clock_res_get clock_time_get environ_get environ_sizes_get fd_close fd_fdstat_get fd_filestat_get fd_read fd_readdir fd_seek fd_write path_filestat_get path_open path_readlink proc_exit random_get",
    },
  ],
  [
    ["coreutils-sleep-crate-rust/sleep"],
    {
      runtime_fs: "fd_filestat_ext getcwd path_filestat_ext path_open_mode",
      runtime_proc: "clock_nanosleep signal tty_ioctl",
      wasi_snapshot_preview1:
        "args_get args_sizes_get environ_get environ_sizes_get fd_close fd_fdstat_get fd_filestat_get fd_read fd_write path_filestat_get path_open path_readlink poll_oneoff proc_exit random_get",
    },
  ],
  [
    ["coreutils-clear-ncurses-c/clear"],
    {
      runtime_fs:
        "fd_add_seals fd_filestat_ext fd_get_seals nprocessors path_access path_filestat_ext path_open_mode sysinfo",
      runtime_proc: "clock_nanosleep fd_cloexec fd_dup prlimit signal sigsuspend tty_ioctl",
      wasi_snapshot_preview1:
        "args_get args_sizes_get clock_time_get environ_get environ_sizes_get fd_close fd_fdstat_get fd_fdstat_set_flags fd_filestat_get fd_read fd_seek fd_write path_filestat_get path_open poll_oneoff proc_exit",
    },
  ],
  [
    ["coreutils-unmodified-crate-rust/ln"],
    {
      runtime_fs: "fd_filestat_ext getcwd path_filestat_ext path_open_mode",
      runtime_proc: "signal tty_ioctl",
      wasi_snapshot_preview1:
        "args_get args_sizes_get environ_get environ_sizes_get fd_close fd_fdstat_get fd_filestat_get fd_read fd_write path_filestat_get path_link path_open path_readlink path_rename path_symlink path_unlink_file proc_exit random_get",
    },
  ],
  [
    ["coreutils-unmodified-crate-rust/readlink", "coreutils-unmodified-crate-rust/realpath"],
    {
      runtime_fs: "fd_filestat_ext getcwd path_filestat_ext path_open_mode",
      runtime_proc: "signal tty_ioctl",
      wasi_snapshot_preview1:
        "args_get args_sizes_get environ_get environ_sizes_get fd_close fd_fdstat_get fd_filestat_get fd_read fd_readdir fd_write path_filestat_get path_open path_readlink proc_exit random_get",
    },
  ],
  [
    ["coreutils-unmodified-crate-rust/rmdir"],
    {
      runtime_fs: "fd_filestat_ext getcwd path_filestat_ext path_open_mode",
      runtime_proc: "signal tty_ioctl",
      wasi_snapshot_preview1:
        "args_get args_sizes_get environ_get environ_sizes_get fd_close fd_fdstat_get fd_filestat_get fd_read fd_readdir fd_write path_filestat_get path_open path_readlink path_remove_directory proc_exit random_get",
    },
  ],
  [
    ["coreutils-unmodified-crate-rust/tac"],
    {
      runtime_fs: "fd_filestat_ext getcwd nprocessors path_filestat_ext path_open_mode sysinfo",
      runtime_proc: "prlimit signal tty_ioctl",
      wasi_snapshot_preview1:
        "args_get args_sizes_get environ_get environ_sizes_get fd_close fd_fdstat_get fd_filestat_get fd_read fd_seek fd_write path_filestat_get path_open path_readlink proc_exit random_get",
    },
  ],
  [
    ["coreutils-unmodified-crate-rust/tee"],
    {
      runtime_fs:
        "fd_add_seals fd_filestat_ext fd_get_seals getcwd path_filestat_ext path_open_mode",
      runtime_proc: "claim_signal fd_cloexec fd_dup signal signal_mask tty_ioctl",
      wasi_snapshot_preview1:
        "args_get args_sizes_get environ_get environ_sizes_get fd_close fd_fdstat_get fd_fdstat_set_flags fd_filestat_get fd_read fd_write path_filestat_get path_open path_readlink proc_exit random_get",
    },
  ],
  [
    ["coreutils-unmodified-crate-rust/truncate"],
    {
      runtime_fs: "fd_filestat_ext getcwd path_filestat_ext path_open_mode",
      runtime_proc: "signal tty_ioctl",
      wasi_snapshot_preview1:
        "args_get args_sizes_get environ_get environ_sizes_get fd_close fd_fdstat_get fd_filestat_get fd_filestat_set_size fd_read fd_write path_filestat_get path_open path_readlink proc_exit random_get",
    },
  ],
  [
    ["findutils-gnu-c/find"],
    {
      runtime_fs:
        "chdir fchdir fd_add_seals fd_filestat_ext fd_get_seals getcwd nprocessors path_access path_filestat_ext path_open_mode sysinfo uname_release",
      runtime_proc:
        "claim_signal clock_nanosleep exec fd_cloexec fd_dup fork_reserve fork_resume prlimit signal signal_mask tty_ioctl waitid",
      wafflify: "suspend",
      wasi_snapshot_preview1:
        "args_get args_sizes_get clock_time_get environ_get environ_sizes_get fd_close fd_fdstat_get fd_fdstat_set_flags fd_filestat_get fd_read fd_readdir fd_seek fd_write path_filestat_get path_open path_readlink path_remove_directory path_unlink_file poll_oneoff proc_exit",
    },
  ],
  [
    ["findutils-gnu-c/xargs"],
    {
      runtime_fs:
        "fd_add_seals fd_filestat_ext fd_get_seals nprocessors path_filestat_ext path_open_mode sysinfo",
      runtime_proc:
        "claim_signal clock_nanosleep exec fd_cloexec fd_dup fork_reserve fork_resume pipe2 prlimit process_id signal signal_mask tty_ioctl waitid",
      wafflify: "suspend",
      wasi_snapshot_preview1:
        "args_get args_sizes_get environ_get environ_sizes_get fd_close fd_fdstat_get fd_fdstat_set_flags fd_filestat_get fd_read fd_readdir fd_seek fd_write path_filestat_get path_open poll_oneoff proc_exit",
    },
  ],
  [
    ["sed-gnu-c/sed"],
    {
      runtime_fs:
        "fd_add_seals fd_filestat_ext fd_filestat_set_mode fd_get_seals path_filestat_set_mode path_open_mode umask",
      runtime_proc: "clock_nanosleep fd_cloexec fd_dup pipe2 signal spawn tty_ioctl waitid",
      wasi_snapshot_preview1:
        "args_get args_sizes_get environ_get environ_sizes_get fd_close fd_fdstat_get fd_fdstat_set_flags fd_filestat_get fd_read fd_seek fd_write path_open path_readlink path_rename path_unlink_file poll_oneoff proc_exit random_get",
    },
  ],
  [
    ["ripgrep-rust/rg"],
    {
      runtime_fs:
        "fd_add_seals fd_filestat_ext fd_get_seals getcwd nprocessors path_filestat_ext path_open_mode sysinfo",
      runtime_proc: "clock_nanosleep fd_cloexec fd_dup prlimit signal tty_ioctl",
      wasi_snapshot_preview1:
        "args_get args_sizes_get clock_time_get environ_get environ_sizes_get fd_close fd_fdstat_get fd_fdstat_set_flags fd_filestat_get fd_read fd_readdir fd_seek fd_write path_filestat_get path_open path_readlink poll_oneoff proc_exit random_get sched_yield",
    },
  ],
  [
    ["ripgrep-threads-rust/rg-threads"],
    {
      runtime_fs:
        "fd_add_seals fd_filestat_ext fd_get_seals getcwd nprocessors path_filestat_ext path_open_mode sysinfo",
      runtime_proc: "clock_nanosleep fd_cloexec fd_dup prlimit signal thread_exit tty_ioctl",
      wasi: "thread-spawn",
      wasi_snapshot_preview1:
        "args_get args_sizes_get clock_time_get environ_get environ_sizes_get fd_close fd_fdstat_get fd_fdstat_set_flags fd_filestat_get fd_read fd_readdir fd_seek fd_write path_filestat_get path_open path_readlink poll_oneoff proc_exit random_get sched_yield",
    },
  ],
  [
    ["xan-rust/xan"],
    {
      runtime_fs:
        "fd_add_seals fd_filestat_ext fd_filestat_set_mode fd_get_seals fd_lock getcwd mmap_shared_attach mmap_shared_detach nprocessors path_create_directory_mode path_filestat_ext path_open_mode sysinfo",
      runtime_proc:
        "claim_signal clock_nanosleep exec fd_cloexec fd_dup fill_stdio fork_reserve fork_resume kill kill_group pipe2 prlimit probe_process process_id signal signal_mask spawn thread_exit tty_ioctl waitid",
      wafflify: "suspend",
      wasi: "thread-spawn",
      wasi_snapshot_preview1:
        "args_get args_sizes_get clock_time_get environ_get environ_sizes_get fd_close fd_fdstat_get fd_fdstat_set_flags fd_filestat_get fd_filestat_set_size fd_pread fd_read fd_readdir fd_seek fd_write path_create_directory path_filestat_get path_open path_readlink path_remove_directory path_rename path_unlink_file poll_oneoff proc_exit random_get sched_yield",
    },
  ],
  [
    ["jq-upstream-c/jq"],
    {
      runtime_fs:
        "fd_add_seals fd_filestat_ext fd_get_seals getcwd path_filestat_ext path_open_mode",
      runtime_proc: "clock_nanosleep fd_cloexec fd_dup signal tty_ioctl",
      wasi_snapshot_preview1:
        "args_get args_sizes_get clock_time_get environ_get environ_sizes_get fd_close fd_fdstat_get fd_fdstat_set_flags fd_filestat_get fd_read fd_seek fd_write path_filestat_get path_open path_readlink poll_oneoff proc_exit random_get",
    },
  ],
  [
    ["util-linux-upstream-c/column"],
    {
      runtime_fs: "fd_add_seals fd_filestat_ext fd_get_seals path_filestat_ext path_open_mode",
      runtime_proc: "clock_nanosleep dup fd_cloexec fd_dup process_id signal tty_ioctl",
      wasi_snapshot_preview1:
        "args_get args_sizes_get environ_get environ_sizes_get fd_close fd_fdstat_get fd_fdstat_set_flags fd_filestat_get fd_read fd_readdir fd_seek fd_write path_filestat_get path_open poll_oneoff proc_exit",
    },
  ],
  [
    ["util-linux-upstream-c/rev"],
    {
      runtime_fs: "fd_add_seals fd_get_seals path_open_mode",
      runtime_proc: "claim_signal clock_nanosleep dup fd_cloexec fd_dup signal signal_mask",
      wasi_snapshot_preview1:
        "args_get args_sizes_get environ_get environ_sizes_get fd_close fd_fdstat_get fd_fdstat_set_flags fd_read fd_seek fd_write path_open poll_oneoff proc_exit",
    },
  ],
  [
    ["python-cpython-c/python"],
    {
      runtime_fs:
        "chdir fchdir fd_add_seals fd_filestat_ext fd_filestat_set_mode fd_get_seals fd_lock fd_statfs getcwd nprocessors path_access path_create_directory_mode path_filestat_ext path_filestat_set_mode path_mkfifo path_open_mode path_statfs path_truncate sync sysinfo umask uname_release",
      runtime_net:
        "accept4 bind connect getpeername getsockname getsockopt listen recv recvfrom recvmsg send sendmsg sendto setsockopt shutdown socket socketpair",
      runtime_proc:
        "children_cpu_time claim_signal clock_nanosleep epoll_create1 epoll_ctl epoll_pwait eventfd exec fd_cloexec fd_dup getpgid getsid itimer_get itimer_set kill kill_group parent_process_id pipe2 ppoll prlimit probe_process process_id setpgid setsid signal signal_mask signal_pending sigsuspend sigtimedwait spawn thread_id timerfd_create timerfd_gettime timerfd_settime tty_ioctl tty_openpt waitid",
      wasi_snapshot_preview1:
        "args_get args_sizes_get clock_res_get clock_time_get environ_get environ_sizes_get fd_advise fd_close fd_datasync fd_fdstat_get fd_fdstat_set_flags fd_filestat_get fd_filestat_set_size fd_filestat_set_times fd_pread fd_prestat_get fd_pwrite fd_read fd_readdir fd_seek fd_sync fd_tell fd_write path_create_directory path_filestat_get path_filestat_set_times path_link path_open path_readlink path_remove_directory path_rename path_symlink path_unlink_file poll_oneoff proc_exit random_get sched_yield",
    },
  ],
  [
    ["yq-upstream-go/yq"],
    {
      runtime_fs:
        "chdir fd_filestat_ext fd_filestat_set_mode getcwd path_create_directory_mode path_filestat_ext path_filestat_set_mode path_open_mode",
      wasi_snapshot_preview1:
        "args_get args_sizes_get clock_time_get environ_get environ_sizes_get fd_close fd_fdstat_get fd_fdstat_set_flags fd_filestat_set_size fd_pread fd_prestat_dir_name fd_prestat_get fd_pwrite fd_read fd_readdir fd_seek fd_sync fd_write path_open path_readlink path_remove_directory path_rename path_unlink_file poll_oneoff proc_exit random_get sched_yield sock_accept sock_shutdown",
    },
  ],
]

export const linkedImports = new Map<string, readonly string[]>()
for (const [names, namespaces] of contracts) {
  const imports = Object.entries(namespaces).flatMap(([namespace, fields]) =>
    fields.split(" ").map((field) => `${namespace}.${field}`),
  )
  imports.sort()
  for (const contractName of names) {
    if (linkedImports.has(contractName)) {
      throw new Error(`Duplicate import contract for ${contractName}`)
    }
    linkedImports.set(contractName, imports)
  }
}

/** The producer and offline replay both require the process, lock, load and socket imports. */
export const PYTHON_REQUIRED_IMPORTS = [
  "runtime_proc.process_id",
  "runtime_fs.getcwd",
  "runtime_fs.fd_lock",
  "runtime_fs.sysinfo",
  "runtime_net.socket",
  "runtime_net.sendto",
] as const
