//! Process-wide memory governor: every job reserves its working set before it starts and waits
//! (instead of allocating) when the budget is spent. Many parallel requests queue; they never OOM.
use parking_lot::{Condvar, Mutex};
use std::sync::LazyLock;

pub struct Governor {
  state: Mutex<State>,
  cv: Condvar,
}

struct State {
  used: u64,
  budget: u64,
  jobs: u32,
  max_jobs: u32,
}

pub static GOVERNOR: LazyLock<Governor> = LazyLock::new(|| {
  let budget = std::env::var("OPTICAL_MEMORY_MB").ok().and_then(|v| v.parse::<u64>().ok()).map(|mb| mb << 20).unwrap_or_else(default_budget);
  let max_jobs = std::env::var("OPTICAL_MAX_JOBS").ok().and_then(|v| v.parse::<u32>().ok()).unwrap_or_else(default_jobs);
  Governor { state: Mutex::new(State { used: 0, budget, jobs: 0, max_jobs }), cv: Condvar::new() }
});

/// Encoders running side by side. Each already uses up to 4 threads, so more than cores/2 of them
/// adds memory, not throughput (measured: 16 queued 1080×1920 renders finish in the same time
/// with 2, 4, 8 or 16 concurrent encoders on 4 cores; peak RSS 0.8 → 2.7 GB).
fn default_jobs() -> u32 {
  (std::thread::available_parallelism().map(|n| n.get() as u32).unwrap_or(2) / 2).max(1)
}

fn default_budget() -> u64 {
  // Half of physical memory (or of the cgroup limit when lower), at least 256 MB.
  let total = std::fs::read_to_string("/proc/meminfo").ok().and_then(|s| {
    s.lines().find(|l| l.starts_with("MemTotal:")).and_then(|l| l.split_whitespace().nth(1)?.parse::<u64>().ok()).map(|kb| kb << 10)
  });
  let cgroup = std::fs::read_to_string("/sys/fs/cgroup/memory.max").ok().and_then(|s| s.trim().parse::<u64>().ok());
  let lim = match (total, cgroup) { (Some(a), Some(b)) => a.min(b), (Some(a), None) => a, (None, Some(b)) => b, _ => 2 << 30 };
  (lim / 2).max(256 << 20)
}

/// A reservation; releases on drop.
pub struct Permit {
  bytes: u64,
  job: bool,
}

impl Governor {
  /// Reserve `bytes`; a `job` also takes one of the `max_jobs` slots (video encoders).
  /// Blocks the calling worker thread until both are free: excess work queues, it never piles up in RAM.
  pub fn acquire(&self, bytes: u64, job: bool) -> Permit {
    let mut s = self.state.lock();
    let want = bytes.min(s.budget); // a job bigger than the whole budget runs alone
    while s.used + want > s.budget || (job && s.jobs >= s.max_jobs) {
      self.cv.wait(&mut s);
    }
    s.used += want;
    if job { s.jobs += 1; }
    Permit { bytes: want, job }
  }
  /// Non-blocking `acquire`: None when it would have to wait. Callers on a shared worker pool
  /// (libuv) must use this and wait asynchronously, or queued jobs starve the running ones.
  pub fn try_acquire(&self, bytes: u64, job: bool) -> Option<Permit> {
    let mut s = self.state.lock();
    let want = bytes.min(s.budget);
    if s.used + want > s.budget || (job && s.jobs >= s.max_jobs) {
      return None;
    }
    s.used += want;
    if job { s.jobs += 1; }
    Some(Permit { bytes: want, job })
  }
  pub fn set_budget(&self, bytes: u64) {
    self.state.lock().budget = bytes.max(16 << 20);
    self.cv.notify_all();
  }
  pub fn set_max_jobs(&self, n: u32) {
    self.state.lock().max_jobs = n.max(1);
    self.cv.notify_all();
  }
  /// (reserved bytes, budget bytes, running jobs, max jobs)
  pub fn stats(&self) -> (u64, u64, u32, u32) {
    let s = self.state.lock();
    (s.used, s.budget, s.jobs, s.max_jobs)
  }
}

impl Drop for Permit {
  fn drop(&mut self) {
    let mut s = GOVERNOR.state.lock();
    s.used -= self.bytes;
    if self.job { s.jobs -= 1; }
    GOVERNOR.cv.notify_all();
  }
}
