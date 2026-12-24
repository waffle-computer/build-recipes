/**
 * Blender's row of the table in tools/linked-imports.ts. The Blender job checks the linked program
 * against it. It has a file of its own so that a change to it builds Blender again, and a change to
 * another program's row does not.
 */
export const BLENDER_LINKED_IMPORTS: Readonly<Record<string, string>> = {
  runtime_fs:
    "chdir cwd_route fchdir fd_add_seals fd_filestat_ext fd_filestat_set_mode fd_get_seals fd_lock fd_statfs getcwd memfd_create mmap_shared_attach mmap_shared_detach nprocessors path_access path_create_directory_mode path_filestat_ext path_filestat_set_mode path_mkfifo path_open_mode path_statfs path_truncate sync sysinfo umask uname_release",
  runtime_gpu: "append close completions open payload",
  runtime_net:
    "accept4 bind connect getpeername getsockname getsockopt listen recv recvfrom recvmsg send sendmsg sendto setsockopt shutdown socket socketpair",
  runtime_proc:
    "claim_signal clock_nanosleep epoll_create1 epoll_ctl epoll_pwait eventfd exec fd_cloexec fd_dup getpgid getsid itimer_get itimer_set job_of kill kill_group parent_process_id pipe2 poll ppoll prlimit probe_process process_id release_start_status setpgid setsid signal signal_mask signal_pending sigsuspend sigtimedwait spawn start_status thread_exit thread_id thread_id_of thread_kill timerfd_create timerfd_gettime timerfd_settime tty_ioctl tty_openpt waitid",
  wasi: "thread-spawn",
  wasi_snapshot_preview1:
    "args_get args_sizes_get clock_res_get clock_time_get environ_get environ_sizes_get fd_advise fd_allocate fd_close fd_datasync fd_fdstat_get fd_fdstat_set_flags fd_filestat_get fd_filestat_set_size fd_filestat_set_times fd_pread fd_prestat_dir_name fd_prestat_get fd_pwrite fd_read fd_readdir fd_seek fd_sync fd_tell fd_write path_create_directory path_filestat_get path_filestat_set_times path_link path_open path_readlink path_remove_directory path_rename path_symlink path_unlink_file poll_oneoff proc_exit random_get sched_yield",
}
