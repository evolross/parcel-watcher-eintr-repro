/**
 * Minimal reproduction: @parcel/watcher emits EINTR error when child processes
 * deliver SIGCHLD while the native inotify/poll thread is blocked.
 *
 * Expected: Watcher continues running despite SIGCHLD interruptions.
 * Actual:   Watcher emits an error with errno=4 (EINTR) and stops watching.
 *
 * Run inside Docker on Linux (or Docker Desktop on Apple Silicon):
 *   docker build -t parcel-watcher-eintr . && docker run --rm parcel-watcher-eintr
 *
 * On bare metal Linux the race is less likely to be hit; Docker Desktop's
 * Linux VM has heavier signal delivery that makes it trigger reliably.
 */

'use strict';

const watcher = require('@parcel/watcher');
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');

const WATCH_DIR = path.join(__dirname, 'watched-dir');
const TIMEOUT_MS = 30_000; // fail after 30 s if no error observed
const SPAWN_INTERVAL_MS = 50; // spawn a subprocess every 50 ms to deliver SIGCHLD
const FILE_WRITE_INTERVAL_MS = 200; // write a file periodically to generate events

let errorSeen = false;
let eventCount = 0;
let spawnCount = 0;
let fileSeq = 0;

// ── helpers ─────────────────────────────────────────────────────────────────

function log(msg) {
  const ts = new Date().toISOString().replace('T', ' ').replace('Z', '');
  console.log(`[${ts}] ${msg}`);
}

function die(code, msg) {
  log(msg);
  process.exit(code);
}

// ── main ─────────────────────────────────────────────────────────────────────

async function main() {
  // Ensure the watched directory exists
  if (!fs.existsSync(WATCH_DIR)) {
    fs.mkdirSync(WATCH_DIR, { recursive: true });
  }

  log('Node.js ' + process.version);
  log('Platform: ' + process.platform + ' ' + process.arch);
  log(`Starting @parcel/watcher subscription on: ${WATCH_DIR}`);

  // ── subscribe ──────────────────────────────────────────────────────────────
  const subscription = await watcher.subscribe(WATCH_DIR, (err, events) => {
    if (err) {
      // This is the bug: errno 4 == EINTR.
      // The watcher surfaces a fatal error instead of retrying poll/epoll_wait.
      const errno = err.errno ?? (err.cause && err.cause.errno);
      log(`\n❌  WATCHER ERROR (errno=${errno}): ${err.message}`);
      if (errno === 4 || String(err.message).includes('EINTR')) {
        log('   ↳ This is the EINTR bug — poll()/epoll_wait() was interrupted by');
        log('     SIGCHLD from a child-process exit and not retried by the native layer.');
      }
      errorSeen = true;
      cleanup();
      die(1, `Reproduction SUCCEEDED — bug confirmed after ${spawnCount} subprocess spawns and ${eventCount} file events.`);
    }

    eventCount += events.length;
    log(`📂 File event(s) received (total=${eventCount})`);
  });

  log('Subscription active. Beginning SIGCHLD pressure via rapid subprocess spawning…\n');

  // ── subprocess spawner — delivers SIGCHLD repeatedly ──────────────────────
  // Each exiting child sends SIGCHLD to this process, which can interrupt the
  // native poll()/epoll_wait() call inside @parcel/watcher's background thread.
  const spawnTimer = setInterval(() => {
    const child = spawn('true'); // /usr/bin/true exits immediately
    spawnCount++;
    child.on('error', () => {}); // swallow spawn errors
  }, SPAWN_INTERVAL_MS);

  // ── file writer — keeps the watcher busy with real events ─────────────────
  const writeTimer = setInterval(() => {
    const filePath = path.join(WATCH_DIR, `file-${fileSeq++}.txt`);
    try {
      fs.writeFileSync(filePath, `seq=${fileSeq} time=${Date.now()}`);
    } catch (_) {}
  }, FILE_WRITE_INTERVAL_MS);

  // ── progress reporter ──────────────────────────────────────────────────────
  const progressTimer = setInterval(() => {
    log(`  ⏳ Running… spawns=${spawnCount} fs-events-received=${eventCount}`);
  }, 3_000);

  // ── timeout — if we don't hit the bug within TIMEOUT_MS, report that ──────
  const timeoutTimer = setTimeout(() => {
    cleanup();
    log(`\n⚠️  Timeout reached after ${TIMEOUT_MS / 1000}s without triggering the EINTR error.`);
    log(`   Spawns completed: ${spawnCount}`);
    log(`   File events received: ${eventCount}`);
    log('   The race condition may not have been triggered on this host.');
    log('   Try running inside Docker Desktop on Apple Silicon for a reliable trigger.');
    process.exit(0);
  }, TIMEOUT_MS);

  timeoutTimer.unref();

  function cleanup() {
    clearInterval(spawnTimer);
    clearInterval(writeTimer);
    clearInterval(progressTimer);
    clearTimeout(timeoutTimer);
    try { subscription.unsubscribe(); } catch (_) {}
    // Clean up temp files
    try {
      fs.readdirSync(WATCH_DIR).forEach(f => {
        try { fs.unlinkSync(path.join(WATCH_DIR, f)); } catch (_) {}
      });
    } catch (_) {}
  }

  // Keep the event loop alive
  process.on('SIGINT', () => { cleanup(); process.exit(0); });
}

main().catch(err => {
  console.error('Unexpected error starting reproduction:', err);
  process.exit(1);
});
