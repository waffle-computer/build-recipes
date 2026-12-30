//! Check the file behind a candidate without loading or running it.
use rustix::fs::{Access, FileType, access, stat};
use rustix::io::Errno;

pub fn registered(path: &str, _cwd: &str) -> Result<bool, i32> {
    // libc resolves relative paths in the same working directory as execvp.
    let result = stat(path).and_then(|file| {
        if FileType::from_raw_mode(file.st_mode) != FileType::RegularFile {
            return Ok(false);
        }
        access(path, Access::EXEC_OK).map(|()| true)
    });
    match result {
        Ok(found) => Ok(found),
        Err(Errno::ACCESS | Errno::LOOP | Errno::NOENT | Errno::NOTDIR | Errno::NAMETOOLONG) => {
            Ok(false)
        }
        Err(errno) => Err(-errno.raw_os_error()),
    }
}
