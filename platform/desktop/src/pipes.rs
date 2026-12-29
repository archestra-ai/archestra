//! The output of a child, read within a time and with no thread: a process
//! that the child started may keep a pipe open after the child ended, and
//! nothing then waits for it, or lives on reading it.

use std::time::Instant;

/// What each of `pipes` gave until it ended, at most `cap` bytes of each
/// (the rest is read and dropped). `None`: `until` came first.
#[cfg(unix)]
pub fn read_all_until<P: std::os::fd::AsFd>(
    pipes: &mut [P],
    until: Instant,
    cap: usize,
) -> Option<Vec<Vec<u8>>> {
    use rustix::event::{PollFd, PollFlags, Timespec, poll};
    use rustix::io::Errno;

    let mut texts = vec![Vec::new(); pipes.len()];
    let mut open: Vec<usize> = (0..pipes.len()).collect();
    let mut chunk = [0_u8; 4096];
    while !open.is_empty() {
        let left = until.saturating_duration_since(Instant::now());
        if left.is_zero() {
            return None;
        }
        let wait = Timespec {
            tv_sec: left.as_secs().try_into().unwrap_or(i64::MAX),
            tv_nsec: left.subsec_nanos().into(),
        };
        let mut fds: Vec<PollFd<'_>> = open
            .iter()
            .map(|&index| PollFd::new(&pipes[index], PollFlags::IN))
            .collect();
        match poll(&mut fds, Some(&wait)) {
            Ok(0) | Err(Errno::INTR) => continue,
            Ok(_) => {}
            Err(_) => return None,
        }
        let ready: Vec<usize> = fds
            .iter()
            .zip(&open)
            .filter(|(fd, _)| !fd.revents().is_empty())
            .map(|(_, &index)| index)
            .collect();
        drop(fds);
        for index in ready {
            match rustix::io::read(&pipes[index], &mut chunk) {
                Ok(0) => open.retain(|&other| other != index),
                Ok(read) => {
                    let text = &mut texts[index];
                    let room = cap.saturating_sub(text.len());
                    text.extend_from_slice(&chunk[..read.min(room)]);
                }
                Err(Errno::INTR | Errno::AGAIN) => {}
                // Not an end: what it said is not known.
                Err(_) => return None,
            }
        }
    }
    Some(texts)
}

/// What each of `pipes` gave until it ended, at most `cap` bytes of each
/// (the rest is read and dropped). `None`: `until` came first, or a pipe
/// could not be read: what it said is not known.
///
/// The pipes of a child of Rust are open for overlapped reads on this side:
/// a read goes through their own `Read`, of only what waits in the pipe, so
/// it does not block.
#[cfg(windows)]
pub fn read_all_until<P: std::os::windows::io::AsRawHandle + std::io::Read>(
    pipes: &mut [P],
    until: Instant,
    cap: usize,
) -> Option<Vec<Vec<u8>>> {
    use windows_sys::Win32::Foundation::{ERROR_BROKEN_PIPE, GetLastError};
    use windows_sys::Win32::System::Pipes::PeekNamedPipe;

    let mut texts = vec![Vec::new(); pipes.len()];
    let mut open: Vec<usize> = (0..pipes.len()).collect();
    let mut chunk = [0_u8; 4096];
    while !open.is_empty() {
        let mut read_any = false;
        for index in open.clone() {
            let handle = pipes[index].as_raw_handle();
            let mut available = 0_u32;
            // SAFETY: the handle is a pipe of the child, open while `pipes`
            // lives; no buffer is given, only the count of what waits.
            let peeked = unsafe {
                PeekNamedPipe(
                    handle,
                    std::ptr::null_mut(),
                    0,
                    std::ptr::null_mut(),
                    &mut available,
                    std::ptr::null_mut(),
                )
            };
            if peeked == 0 {
                // SAFETY: plain call, right after the one that failed.
                if unsafe { GetLastError() } == ERROR_BROKEN_PIPE {
                    // The other end closed: the pipe ended.
                    open.retain(|&other| other != index);
                    continue;
                }
                return None;
            }
            if available == 0 {
                continue;
            }
            let wanted = (available as usize).min(chunk.len());
            match pipes[index].read(&mut chunk[..wanted]) {
                Ok(0) => open.retain(|&other| other != index),
                Ok(read) => {
                    read_any = true;
                    let text = &mut texts[index];
                    let room = cap.saturating_sub(text.len());
                    text.extend_from_slice(&chunk[..read.min(room)]);
                }
                Err(error) if error.kind() == std::io::ErrorKind::BrokenPipe => {
                    open.retain(|&other| other != index);
                }
                Err(error) if error.kind() == std::io::ErrorKind::Interrupted => {}
                Err(_) => return None,
            }
        }
        if open.is_empty() {
            break;
        }
        if Instant::now() >= until {
            return None;
        }
        if !read_any {
            std::thread::sleep(std::time::Duration::from_millis(10));
        }
    }
    Some(texts)
}

#[cfg(all(test, unix))]
mod tests {
    use std::process::{Command, Stdio};
    use std::time::{Duration, Instant};

    use super::read_all_until;

    #[test]
    fn a_pipe_is_read_to_its_end() {
        let mut child = Command::new("/bin/sh")
            .args(["-c", "echo out; echo err >&2"])
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .expect("start");
        let (stdout, stderr) = (child.stdout.take().unwrap(), child.stderr.take().unwrap());
        let texts = read_all_until(
            &mut [
                std::os::fd::OwnedFd::from(stdout),
                std::os::fd::OwnedFd::from(stderr),
            ],
            Instant::now() + Duration::from_secs(5),
            1024,
        )
        .expect("in time");
        assert_eq!(texts, [b"out\n".to_vec(), b"err\n".to_vec()]);
        child.wait().expect("end");
    }

    /// A process that keeps the pipe open holds the read until its time,
    /// not longer.
    #[test]
    fn a_pipe_that_stays_open_ends_the_read_in_its_time() {
        let mut child = Command::new("/bin/sh")
            .args(["-c", "echo out; sleep 30 &"])
            .stdout(Stdio::piped())
            .spawn()
            .expect("start");
        let stdout = child.stdout.take().unwrap();
        let started = Instant::now();
        assert!(
            read_all_until(&mut [stdout], Instant::now() + Duration::from_secs(1), 1024).is_none()
        );
        assert!(started.elapsed() < Duration::from_secs(3));
        child.wait().expect("end");
    }

    /// Only `cap` bytes of a pipe are kept.
    #[test]
    fn a_pipe_keeps_at_most_its_cap() {
        let mut child = Command::new("/bin/sh")
            .args(["-c", "head -c 100000 /dev/zero"])
            .stdout(Stdio::piped())
            .spawn()
            .expect("start");
        let stdout = child.stdout.take().unwrap();
        let texts = read_all_until(&mut [stdout], Instant::now() + Duration::from_secs(5), 10)
            .expect("in time");
        assert_eq!(texts[0].len(), 10);
        child.wait().expect("end");
    }
}
