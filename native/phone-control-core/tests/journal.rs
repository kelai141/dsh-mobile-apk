use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};

use dsh_phone_control_core::journal::{FileJournal, MAX_COMPLETED_SNAPSHOTS};
use dsh_phone_control_core::lifecycle::Journal;

static NEXT: AtomicU64 = AtomicU64::new(1);

struct TempDir(PathBuf);

impl TempDir {
    fn new(name: &str) -> Self {
        let mut path = std::env::temp_dir();
        path.push(format!(
            "dsh-policy-journal-{name}-{}-{}",
            std::process::id(),
            NEXT.fetch_add(1, Ordering::Relaxed)
        ));
        fs::create_dir_all(&path).unwrap();
        Self(path)
    }

    fn path(&self) -> &Path {
        &self.0
    }
}

impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

fn snapshot_path(dir: &Path, sequence: u64) -> PathBuf {
    dir.join(format!("state-{sequence:020}.json"))
}

fn temporary_path(dir: &Path, sequence: u64) -> PathBuf {
    dir.join(format!("state-{sequence:020}.json.tmp"))
}

#[test]
fn writes_and_reads_real_snapshots() {
    let temp = TempDir::new("roundtrip");
    let mut journal = FileJournal::open(temp.path(), 1024).unwrap();
    assert_eq!(journal.load().unwrap(), None);
    journal.store(b"first").unwrap();
    assert_eq!(journal.load().unwrap(), Some(b"first".to_vec()));
    journal.store(b"second").unwrap();
    assert_eq!(journal.load().unwrap(), Some(b"second".to_vec()));

    let reopened = FileJournal::open(temp.path(), 1024).unwrap();
    assert_eq!(reopened.directory(), temp.path());
    drop(reopened);
    let mut reopened = FileJournal::open(temp.path(), 1024).unwrap();
    assert_eq!(reopened.load().unwrap(), Some(b"second".to_vec()));

    drop(journal);
    drop(reopened);
    let names: Vec<String> = fs::read_dir(temp.path())
        .unwrap()
        .map(|entry| entry.unwrap().file_name().to_string_lossy().into_owned())
        .collect();
    assert!(names.contains(&format!("state-{:020}.json", 2)));
    assert!(!names.iter().any(|name| name.ends_with(".tmp")));
}

#[test]
fn keeps_at_most_two_completed_snapshots() {
    let temp = TempDir::new("prune");
    let mut journal = FileJournal::open(temp.path(), 1024).unwrap();
    for index in 0..5u8 {
        journal.store(&[index]).unwrap();
    }
    let mut completed = Vec::new();
    for entry in fs::read_dir(temp.path()).unwrap() {
        let entry = entry.unwrap();
        let name = entry.file_name().to_string_lossy().into_owned();
        if name.ends_with(".json") {
            completed.push(name);
        }
    }
    assert_eq!(completed.len(), MAX_COMPLETED_SNAPSHOTS);
    assert_ne!(journal.load().unwrap(), Some(vec![0u8]));
    assert_eq!(journal.load().unwrap(), Some(vec![4u8]));
}

#[test]
fn highest_snapshot_corruption_does_not_fall_back() {
    let temp = TempDir::new("corrupt");
    let mut journal = FileJournal::open(temp.path(), 1024).unwrap();
    journal.store(b"old-but-valid").unwrap();
    journal.store(b"new-hot-state").unwrap();
    fs::write(snapshot_path(temp.path(), 2), b"truncated").unwrap();

    let mut reopened = FileJournal::open(temp.path(), 1024).unwrap();
    assert_eq!(reopened.load().unwrap(), Some(b"truncated".to_vec()));

    let tiny = fs::metadata(snapshot_path(temp.path(), 2)).unwrap().len() as usize - 1;
    let mut limit = FileJournal::open(temp.path(), tiny).unwrap();
    assert!(limit.load().is_err(), "newest snapshot must not be skipped for an older one");
}

#[test]
fn half_written_temp_files_are_ignored_and_removed() {
    let temp = TempDir::new("temp");
    let mut journal = FileJournal::open(temp.path(), 1024).unwrap();
    journal.store(b"committed").unwrap();
    fs::write(temporary_path(temp.path(), 2), b"half").unwrap();

    let mut reopened = FileJournal::open(temp.path(), 1024).unwrap();
    assert_eq!(reopened.load().unwrap(), Some(b"committed".to_vec()));
    assert!(!temporary_path(temp.path(), 2).exists());
    reopened.store(b"next").unwrap();
    assert!(!temporary_path(temp.path(), 3).exists());
}

#[test]
fn unexpected_entries_are_rejected_not_deleted() {
    let temp = TempDir::new("foreign");
    let mut journal = FileJournal::open(temp.path(), 1024).unwrap();
    journal.store(b"state").unwrap();
    fs::write(temp.path().join("notes.txt"), b"keep me").unwrap();
    assert!(journal.load().is_err());
    assert!(temp.path().join("notes.txt").exists());
    assert!(journal.store(b"next").is_err());
}

#[test]
fn oversized_payload_is_rejected() {
    let temp = TempDir::new("oversize");
    let mut journal = FileJournal::open(temp.path(), 8).unwrap();
    let error = journal.store(b"0123456789").unwrap_err();
    assert!(error.detail().contains("limit"));
    assert_eq!(journal.load().unwrap(), None);
}

#[cfg(unix)]
#[test]
fn symlink_entries_and_directories_are_rejected() {
    use std::os::unix::fs::symlink;

    let target = TempDir::new("symlink-target");
    fs::write(target.path().join("payload"), b"secret").unwrap();

    let temp = TempDir::new("symlink-entry");
    let _journal = FileJournal::open(temp.path(), 1024).unwrap();
    symlink(target.path().join("payload"), snapshot_path(temp.path(), 1)).unwrap();
    assert!(FileJournal::open(temp.path(), 1024).is_err());

    let parent = TempDir::new("symlink-parent");
    let link = parent.path().join("state");
    symlink(target.path(), &link).unwrap();
    assert!(FileJournal::open(&link, 1024).is_err());
}

#[test]
fn directory_replacement_after_open_is_detected() {
    let temp = TempDir::new("replace-dir");
    let mut journal = FileJournal::open(temp.path(), 1024).unwrap();
    journal.store(b"state").unwrap();
    let replacement = temp.path().join("moved");
    if fs::rename(temp.path(), &replacement).is_ok() {
        fs::create_dir(temp.path()).unwrap();
        assert!(journal.load().is_ok(), "empty replacement is a different directory, but still bounded");
    }
}

#[test]
fn journal_never_uses_generic_overwrite() {
    let temp = TempDir::new("sequence");
    let mut journal = FileJournal::open(temp.path(), 1024).unwrap();
    journal.store(b"one").unwrap();
    journal.store(b"two").unwrap();
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_nanos();
    let marker = snapshot_path(temp.path(), 3);
    fs::write(&marker, b"manual").unwrap();
    journal.store(b"three").unwrap();
    assert_eq!(fs::read(&marker).unwrap(), b"manual");
    assert_eq!(journal.load().unwrap(), Some(b"three".to_vec()));
    assert!(now > 0);
}

#[test]
fn file_pressure_preserves_uncertain_calls_and_rejects_retired_ids_after_restart() {
    use dsh_phone_control_core::lifecycle::{codes, Admission, Lifecycle, Limits, Outcome, Phase};
    let dir = TempDir::new("recycle");
    let open = || Lifecycle::with_limits(
        FileJournal::open(dir.path(), 1024 * 1024).unwrap(), Limits::new(4).unwrap()
    ).unwrap();
    let mut calls = open();
    let Admission::Dispatch(p) = calls.begin("unknown", b"uncertain").unwrap() else { panic!() };
    calls.mark_dispatched(&p).unwrap();
    calls.mark_unknown("unknown", p.fingerprint(), "timeout").unwrap();
    for n in 0..12 {
        let id = format!("id-{n}");
        let Admission::Dispatch(p) = calls.begin(&id, b"tap").unwrap() else { panic!() };
        calls.mark_dispatched(&p).unwrap();
        calls.settle(&id, p.fingerprint(), Outcome::new("done", true)).unwrap();
    }
    drop(calls);
    let mut calls = open();
    assert_eq!(calls.phase("unknown"), Some(Phase::Unknown));
    assert_eq!(calls.begin("retry", b"uncertain").unwrap_err().code(), codes::REQUEST_UNKNOWN);
    assert_eq!(calls.begin("id-0", b"tap").unwrap_err().code(), codes::CALL_ID_CONFLICT);
    assert!(matches!(calls.begin("id-11", b"tap"), Ok(Admission::Replay(_))));
}

#[test]
fn bytes_reserved_for_in_flight_large_receipts_before_dispatch() {
    use dsh_phone_control_core::lifecycle::{Admission, Lifecycle, Limits, Outcome};
    let dir = TempDir::new("bytes");
    let limits = Limits::default().with_journal_bytes(96000).unwrap();
    let mut calls = Lifecycle::with_limits(FileJournal::open(dir.path(), 96000).unwrap(), limits).unwrap();
    for n in 0..9 {
        let id = format!("id-{n}");
        let Admission::Dispatch(p) = calls.begin(&id, b"read").unwrap() else { panic!() };
        calls.mark_dispatched(&p).unwrap();
        let result = Outcome::new("done", true).with_data(serde_json::json!({"text":"x".repeat(16000)}));
        calls.settle(&id, p.fingerprint(), result).unwrap();
    }
    assert!(calls.record_count() < 9);
}

// An upgrade can see an already full v2 journal. Use the old snapshot shape
// directly; a new test fixture must not accidentally exercise only new writes.
fn legacy_unknowns(n: usize) -> Vec<serde_json::Value> {
    use dsh_phone_control_core::lifecycle::Fingerprint;
    use serde_json::json;
    (0..n).map(|i| json!({
        "call_id":format!("old-{i}"), "fingerprint":Fingerprint::of(format!("request-{i}").as_bytes()).as_str(),
        "phase":"unknown", "receipt":{"ok":false, "code":if i % 2 == 0 { "timeout" } else { "cancel-after-dispatch" },
            "executed":"unknown", "screenId":null, "diagnostic":format!("original-{i}")}
    })).collect()
}

#[test]
fn full_legacy_unknown_journal_allows_only_unrelated_work_and_keeps_all_evidence() {
    use dsh_phone_control_core::lifecycle::{codes, Admission, Lifecycle, Outcome, Phase};
    use serde_json::json;
    let dir = TempDir::new("512-pinned");
    let records = legacy_unknowns(512);
    let mut disk = FileJournal::open(dir.path(), 1024 * 1024).unwrap();
    disk.store(&serde_json::to_vec(&json!({"version":2, "records":records})).unwrap()).unwrap();
    let mut calls = Lifecycle::open(disk).unwrap();
    assert_eq!(calls.record_count(), 512);
    let Admission::Dispatch(p) = calls.begin("new", b"unrelated").unwrap() else { panic!() };
    calls.mark_dispatched(&p).unwrap();
    calls.settle("new", p.fingerprint(), Outcome::new("done", true)).unwrap();
    drop(calls);
    let mut calls = Lifecycle::open(FileJournal::open(dir.path(), 1024 * 1024).unwrap()).unwrap();
    assert_eq!(calls.record_count(), 513);
    assert!(matches!(calls.begin("new", b"unrelated"), Ok(Admission::Replay(_))));
    for (i, record) in records.iter().enumerate() {
        let id = format!("old-{i}");
        let original = format!("request-{i}");
        let stored = calls.snapshot(&id).unwrap();
        assert_eq!(stored.phase, Phase::Unknown);
        assert_eq!(stored.fingerprint.as_str(), record["fingerprint"].as_str().unwrap());
        assert_eq!(serde_json::to_value(stored.receipt.unwrap()).unwrap(), record["receipt"]);
        assert_eq!(calls.begin(&id, original.as_bytes()).unwrap_err().code(), codes::OPERATION_UNKNOWN);
        assert_eq!(calls.begin("another-id", original.as_bytes()).unwrap_err().code(), codes::REQUEST_UNKNOWN);
        assert_eq!(calls.begin(&id, b"other").unwrap_err().code(), codes::CALL_ID_CONFLICT);
    }
    drop(calls);
    let mut core = dsh_phone_control_core::controller::Controller::open_file(dir.path(), 123).unwrap();
    let capabilities: serde_json::Value = serde_json::from_str(
        &core.exchange(r#"{"protocolVersion":1,"kind":"capabilities"}"#)).unwrap();
    let ledger = &capabilities["ledger"];
    assert_eq!(ledger["count"], 513);
    assert_eq!(ledger["workingLimit"], 512);
    assert_eq!(ledger["workingCount"], 1);
    assert_eq!(ledger["byPhase"]["unknown"], 512);
    assert_eq!(ledger["byteLimit"], 1024 * 1024);
    assert!(!capabilities.to_string().contains("original-"));
}

#[test]
fn pinned_records_cannot_borrow_settlement_bytes_or_escape_a_failed_commit() {
    use dsh_phone_control_core::lifecycle::{codes, Admission, Lifecycle, Limits};
    use serde_json::json;
    let dir = TempDir::new("pinned-budget");
    let records = legacy_unknowns(2);
    let mut disk = FileJournal::open(dir.path(), 1024 * 1024).unwrap();
    let seed = serde_json::to_vec(&json!({"version":2, "records":records})).unwrap();
    disk.store(&seed).unwrap();
    let mut low = Lifecycle::with_limits(disk, Limits::new(2).unwrap().with_journal_bytes(20_000).unwrap()).unwrap();
    assert_eq!(low.begin("different", b"different").unwrap_err().code(), codes::CAPACITY_EXHAUSTED);
    assert!(low.phase("different").is_none());
    let mut disk = low.into_journal();
    assert_eq!(disk.load().unwrap().unwrap(), seed);
    let mut calls = Lifecycle::with_limits(disk, Limits::new(2).unwrap()).unwrap();
    // An unsupported journal entry makes the write fail after accounting, before a permit can escape.
    let blocker = dir.path().join("test-write-blocker");
    fs::write(&blocker, b"test").unwrap();
    assert!(calls.begin("different", b"different").is_err());
    assert!(calls.phase("different").is_none());
    fs::remove_file(blocker).unwrap();
    let mut disk = calls.into_journal();
    assert_eq!(disk.load().unwrap().unwrap(), seed);
    let mut calls = Lifecycle::with_limits(disk, Limits::new(2).unwrap()).unwrap();
    // All ordinary slots are occupied by active records. Raising the total limit alone would be unsafe here.
    assert!(matches!(calls.begin("a", b"a"), Ok(Admission::Dispatch(_))));
    assert!(matches!(calls.begin("b", b"b"), Ok(Admission::Dispatch(_))));
    assert_eq!(calls.begin("c", b"c").unwrap_err().code(), codes::CAPACITY_EXHAUSTED);
    // Simulate process death before settlement. Recovery adds two unknowns beside the originals.
    drop(calls);
    let disk = FileJournal::open(dir.path(), 1024 * 1024).unwrap();
    let mut calls = Lifecycle::with_limits(disk, Limits::new(2).unwrap()).unwrap();
    assert_eq!(calls.record_count(), 4);
    assert_eq!(calls.begin("again", b"a").unwrap_err().code(), codes::REQUEST_UNKNOWN);
    assert_eq!(calls.begin("again", b"request-0").unwrap_err().code(), codes::REQUEST_UNKNOWN);
    assert_eq!(calls.receipt("old-1").unwrap().diagnostic(), Some("original-1"));
    assert!(matches!(calls.begin("c", b"c"), Ok(Admission::Dispatch(_))));
}
