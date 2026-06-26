# Minimal Reproduction: `@parcel/watcher` EINTR bug in Docker

Demonstrates that `@parcel/watcher`'s native background thread does **not** retry
`poll()` / `epoll_wait()` when interrupted by `SIGCHLD`, causing it to surface
a fatal `EINTR` error (errno 4) instead of continuing to watch.

## Background

`@parcel/watcher` uses a native background thread to call `poll()` or
`epoll_wait()` and receive filesystem events from the kernel (inotify on Linux).

When the Node.js process spawns child subprocesses (as Meteor does during
`meteor build` for npm installs, rspack, etc.), each exiting child delivers
`SIGCHLD` to the parent process. This can interrupt any blocking syscall in
another thread. The kernel returns `-1` with `errno = EINTR` (4) to indicate
the interruption — this is normal POSIX behaviour, and the correct response
is to retry the syscall immediately.

`@parcel/watcher`'s native code does not retry. It treats `EINTR` as a fatal
error and surfaces it to the Node.js callback. The watcher then stops working,
and any consumer waiting for its callbacks will hang indefinitely.

The race is more likely to trigger inside **Docker Desktop's Linux VM** because
the container runtime's signal delivery makes the `poll()` → `SIGCHLD` →
`EINTR` race much more frequent than on bare metal.

## Reproduce

**Requirements:** Docker

```bash
# Clone / copy this directory, then:

# Recommended: linux/amd64 via QEMU on Apple Silicon (most reliable trigger)
npm run docker:build:amd64
npm run docker:run:amd64

# Also works on native linux/arm64 in Docker Desktop
npm run docker:build
npm run docker:run

# Or run directly on a Linux host (less reliable — race is harder to hit)
npm install
node reproduce.js
```

## Expected output

The watcher runs for 30 seconds and exits cleanly:

```
[...] Node.js v20.x.x
[...] Platform: linux x64
[...] Starting @parcel/watcher subscription on: /app/watched-dir
[...] Subscription active. Beginning SIGCHLD pressure via rapid subprocess spawning…
[...] ⏳ Running… spawns=60 fs-events-received=14
[...] ⏳ Running… spawns=120 fs-events-received=29
...
[...] ⚠️  Timeout reached after 30s without triggering the EINTR error.
```

## Actual output (the bug)

Within a few seconds the watcher emits an EINTR error and the process exits 1:

```
[...] Node.js v20.x.x
[...] Platform: linux x64
[...] Starting @parcel/watcher subscription on: /app/watched-dir
[...] Subscription active. Beginning SIGCHLD pressure via rapid subprocess spawning…

[...] ❌  WATCHER ERROR (errno=4): EINTR
[...]    ↳ This is the EINTR bug — poll()/epoll_wait() was interrupted by
[...]      SIGCHLD from a child-process exit and not retried by the native layer.
[...] Reproduction SUCCEEDED — bug confirmed after 47 subprocess spawns and 3 file events.
```

## What the fix should look like

In `@parcel/watcher`'s native Rust source, the `poll()` / `epoll_wait()` call
site should wrap the syscall in an `EINTR` retry loop — standard POSIX practice:

```rust
// Pseudocode — the exact location depends on the inotify backend source
loop {
    let result = unsafe { libc::epoll_wait(epfd, events.as_mut_ptr(), max, timeout) };
    if result == -1 {
        let err = std::io::Error::last_os_error();
        if err.raw_os_error() == Some(libc::EINTR) {
            continue; // interrupted by signal — retry
        }
        return Err(err.into());
    }
    break result;
}
```

## Related

- Upstream Meteor issue: https://github.com/meteor/meteor/issues/14445
- POSIX `poll()` docs: https://pubs.opengroup.org/onlinepubs/9699919799/functions/poll.html
- Linux `epoll_wait(2)` man page: https://man7.org/linux/man-pages/man2/epoll_wait.2.html
