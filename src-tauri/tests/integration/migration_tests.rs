use std::fs;
use std::path::PathBuf;
use uuid::Uuid;

use helix_acp_harness_lib::migration::{
    cleanup_legacy_macos_launch_agent_in, migrate_legacy_app_data_dir, MigrationOutcome,
    LEGACY_APP_IDENTIFIER, MIGRATION_MARKER_FILENAME,
};

struct TempDirGuard {
    path: PathBuf,
}

impl TempDirGuard {
    fn new(prefix: &str) -> Self {
        let path = std::env::temp_dir().join(format!("helix-{}-{}", prefix, Uuid::new_v4()));
        fs::create_dir_all(&path).expect("failed to create temp dir");
        Self { path }
    }
}

impl Drop for TempDirGuard {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.path);
    }
}

#[test]
fn moves_legacy_app_data_dir_when_new_dir_does_not_exist() {
    let root = TempDirGuard::new("migrate-move");
    let legacy = root.path.join(LEGACY_APP_IDENTIFIER);
    let new_dir = root.path.join("com.toolsmithdev.helix");

    fs::create_dir_all(legacy.join("attachments")).unwrap();
    fs::write(legacy.join("helix.db"), b"sqlite-data").unwrap();
    fs::write(legacy.join("helix.db-wal"), b"wal-data").unwrap();
    fs::write(legacy.join("helix.key"), b"key-data").unwrap();
    fs::write(legacy.join("attachments").join("a.txt"), b"hello").unwrap();

    let outcome = migrate_legacy_app_data_dir(&new_dir, "helix.db").unwrap();
    assert_eq!(outcome, MigrationOutcome::MovedDirectory);
    assert!(!legacy.exists());
    assert_eq!(fs::read(new_dir.join("helix.db")).unwrap(), b"sqlite-data");
    assert_eq!(fs::read(new_dir.join("helix.db-wal")).unwrap(), b"wal-data");
    assert_eq!(fs::read(new_dir.join("helix.key")).unwrap(), b"key-data");
    assert_eq!(
        fs::read(new_dir.join("attachments").join("a.txt")).unwrap(),
        b"hello"
    );
    assert!(new_dir.join(MIGRATION_MARKER_FILENAME).exists());

    // Subsequent runs are idempotent no-ops.
    let second = migrate_legacy_app_data_dir(&new_dir, "helix.db").unwrap();
    assert_eq!(second, MigrationOutcome::AlreadyMigrated);
}

#[test]
fn moves_legacy_app_data_dir_when_new_dir_exists_but_is_empty() {
    let root = TempDirGuard::new("migrate-empty-dest");
    let legacy = root.path.join(LEGACY_APP_IDENTIFIER);
    let new_dir = root.path.join("com.toolsmithdev.helix");

    fs::create_dir_all(&legacy).unwrap();
    fs::create_dir_all(&new_dir).unwrap();
    fs::write(legacy.join("helix.db"), b"legacy-db").unwrap();

    let outcome = migrate_legacy_app_data_dir(&new_dir, "helix.db").unwrap();
    assert_eq!(outcome, MigrationOutcome::MovedDirectory);
    assert_eq!(fs::read(new_dir.join("helix.db")).unwrap(), b"legacy-db");
    assert!(!legacy.exists());
}

#[test]
fn copies_missing_entries_when_new_dir_is_non_empty_without_db() {
    let root = TempDirGuard::new("migrate-copy");
    let legacy = root.path.join(LEGACY_APP_IDENTIFIER);
    let new_dir = root.path.join("com.toolsmithdev.helix");

    fs::create_dir_all(legacy.join("voice")).unwrap();
    fs::write(legacy.join("helix.db"), b"legacy-db").unwrap();
    fs::write(legacy.join("shared.txt"), b"from-legacy").unwrap();
    fs::write(legacy.join("voice").join("model.bin"), b"weights").unwrap();

    fs::create_dir_all(&new_dir).unwrap();
    fs::write(new_dir.join("shared.txt"), b"from-new").unwrap();

    let outcome = migrate_legacy_app_data_dir(&new_dir, "helix.db").unwrap();
    assert_eq!(outcome, MigrationOutcome::CopiedContents);
    assert_eq!(fs::read(new_dir.join("helix.db")).unwrap(), b"legacy-db");
    // Pre-existing file in new_dir is preserved.
    assert_eq!(fs::read(new_dir.join("shared.txt")).unwrap(), b"from-new");
    assert_eq!(
        fs::read(new_dir.join("voice").join("model.bin")).unwrap(),
        b"weights"
    );
    assert!(new_dir.join(MIGRATION_MARKER_FILENAME).exists());
}

#[test]
fn skips_migration_when_new_db_already_exists() {
    let root = TempDirGuard::new("migrate-existing-db");
    let legacy = root.path.join(LEGACY_APP_IDENTIFIER);
    let new_dir = root.path.join("com.toolsmithdev.helix");

    fs::create_dir_all(&legacy).unwrap();
    fs::write(legacy.join("helix.db"), b"legacy-db").unwrap();

    fs::create_dir_all(&new_dir).unwrap();
    fs::write(new_dir.join("helix.db"), b"new-db").unwrap();

    let outcome = migrate_legacy_app_data_dir(&new_dir, "helix.db").unwrap();
    assert_eq!(outcome, MigrationOutcome::AlreadyMigrated);
    assert_eq!(fs::read(new_dir.join("helix.db")).unwrap(), b"new-db");
    assert!(legacy.join("helix.db").exists());
}

#[test]
fn skips_migration_when_legacy_dir_missing_or_empty() {
    let root = TempDirGuard::new("migrate-none");
    let new_dir = root.path.join("com.toolsmithdev.helix");

    let missing = migrate_legacy_app_data_dir(&new_dir, "helix.db").unwrap();
    assert_eq!(missing, MigrationOutcome::NoLegacyData);
    assert!(!new_dir.exists());

    let legacy = root.path.join(LEGACY_APP_IDENTIFIER);
    fs::create_dir_all(&legacy).unwrap();
    let empty = migrate_legacy_app_data_dir(&new_dir, "helix.db").unwrap();
    assert_eq!(empty, MigrationOutcome::NoLegacyData);
    assert!(!new_dir.exists());
}

#[test]
fn removes_legacy_macos_launch_agent_plist_if_present() {
    let root = TempDirGuard::new("migrate-launch-agent");
    let agents_dir = root.path.join("Library").join("LaunchAgents");
    fs::create_dir_all(&agents_dir).unwrap();
    let plist = agents_dir.join(format!("{}.plist", LEGACY_APP_IDENTIFIER));
    fs::write(&plist, b"<plist></plist>").unwrap();

    assert!(cleanup_legacy_macos_launch_agent_in(&root.path));
    assert!(!plist.exists());
    assert!(!cleanup_legacy_macos_launch_agent_in(&root.path));
}

#[test]
fn tauri_conf_uses_toolsmithdev_identifier_and_windows_upgrade_config() {
    let manifest_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
    let conf: serde_json::Value = serde_json::from_str(
        &fs::read_to_string(manifest_dir.join("tauri.conf.json"))
            .expect("src-tauri/tauri.conf.json must exist"),
    )
    .expect("tauri.conf.json must be valid JSON");

    assert_eq!(
        conf["identifier"],
        serde_json::json!("com.toolsmithdev.helix")
    );
    assert_eq!(
        conf["bundle"]["publisher"],
        serde_json::json!("Toolsmith Dev")
    );
    assert_eq!(
        conf["bundle"]["windows"]["wix"]["upgradeCode"],
        serde_json::json!("2d163143-8850-5ced-a0c4-c22b57932804")
    );

    let hooks_rel = conf["bundle"]["windows"]["nsis"]["installerHooks"]
        .as_str()
        .expect("bundle.windows.nsis.installerHooks must be configured");
    let hooks_path = manifest_dir.join(hooks_rel);
    let hooks_content = fs::read_to_string(&hooks_path)
        .unwrap_or_else(|e| panic!("failed to read {}: {}", hooks_path.display(), e));
    assert!(hooks_content.contains("!macro NSIS_HOOK_PREINSTALL"));
    assert!(hooks_content.contains("!macro NSIS_HOOK_POSTINSTALL"));
    assert!(hooks_content.contains(r"Software\justim\${PRODUCTNAME}"));
}
