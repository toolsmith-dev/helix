use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};

use helix_core::acp::omp::{
    OMP_CAPTAIN_READ_ONLY_TOOLS, OMP_TODO_MIDRUN_NUDGES_OVERLAY_FILENAME,
    OMP_TODO_MIDRUN_NUDGES_OVERLAY_YAML, augment_stdio_args_for_session,
    augment_stdio_for_omp_todo_overlay, ensure_omp_todo_overlay_file, is_omp_stdio_command,
    teamwork_worker_extra_env,
};

struct TempDir {
    path: PathBuf,
}

impl TempDir {
    fn new(prefix: &str) -> Self {
        let path = std::env::temp_dir().join(format!(
            "helix-omp-overlay-{}-{}",
            prefix,
            uuid::Uuid::new_v4()
        ));
        let _ = fs::remove_dir_all(&path);
        fs::create_dir_all(&path).unwrap();
        Self { path }
    }

    fn path(&self) -> &Path {
        &self.path
    }
}

impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.path);
    }
}

/// Env overrides that isolate OMP global/project config lookups from the host
/// environment. Empty overrides for the other OMP dir env vars block fallbacks
/// to the real process environment.
fn isolated_env(home: &Path, omp_home: &Path) -> HashMap<String, String> {
    let mut env = HashMap::new();
    env.insert(
        "USERPROFILE".to_string(),
        home.to_string_lossy().to_string(),
    );
    env.insert("HOME".to_string(), home.to_string_lossy().to_string());
    env.insert(
        "OMP_HOME".to_string(),
        omp_home.to_string_lossy().to_string(),
    );
    env.insert("PI_CODING_AGENT_DIR".to_string(), String::new());
    env.insert("PI_CONFIG_DIR".to_string(), String::new());
    env.insert("PI_CONFIG_FILES".to_string(), String::new());
    env
}

fn omp_test_dirs() -> (TempDir, TempDir, TempDir, HashMap<String, String>) {
    let home = TempDir::new("home");
    let omp_home = TempDir::new("omp-home");
    let overlay_dir = TempDir::new("overlay");
    let env = isolated_env(home.path(), omp_home.path());
    (home, omp_home, overlay_dir, env)
}

fn write_omp_config(dir: &Path, filename: &str, content: &str) -> PathBuf {
    fs::create_dir_all(dir).unwrap();
    let path = dir.join(filename);
    fs::write(&path, content).unwrap();
    path
}

#[test]
fn detects_omp_commands_only() {
    for command in [
        "omp",
        "omp.cmd",
        "omp.exe",
        "OMP.EXE",
        r"C:\Users\dev\AppData\Local\omp\omp.exe",
        "/usr/local/bin/omp",
    ] {
        assert!(
            is_omp_stdio_command(command),
            "expected `{command}` to be detected as OMP"
        );
    }

    for command in [
        "claude-agent-acp",
        "goose",
        "gemini",
        "npx",
        "omp-x",
        "my-omp",
        "omp.sh",
    ] {
        assert!(
            !is_omp_stdio_command(command),
            "expected `{command}` not to be detected as OMP"
        );
    }
}

#[test]
fn teamwork_worker_extra_env_disables_hindsight_only_for_omp_workers() {
    for worker in [true, false] {
        for omp in [true, false] {
            let env = teamwork_worker_extra_env(worker, omp);
            if worker && omp {
                let env = env.unwrap();
                assert_eq!(
                    env.get("HINDSIGHT_AUTO_RECALL").map(String::as_str),
                    Some("false")
                );
                assert_eq!(
                    env.get("HINDSIGHT_AUTO_RETAIN").map(String::as_str),
                    Some("false")
                );
                assert_eq!(env.len(), 2);
            } else {
                assert!(env.is_none());
            }
        }
    }
}

#[test]
fn overlay_file_contains_only_backoff_setting_and_is_repaired_when_stale() {
    let dir = TempDir::new("overlay-file");
    let path = ensure_omp_todo_overlay_file(dir.path()).unwrap();
    assert_eq!(
        path.file_name().unwrap().to_string_lossy(),
        OMP_TODO_MIDRUN_NUDGES_OVERLAY_FILENAME
    );
    assert_eq!(
        fs::read_to_string(&path).unwrap(),
        OMP_TODO_MIDRUN_NUDGES_OVERLAY_YAML
    );
    assert_eq!(
        OMP_TODO_MIDRUN_NUDGES_OVERLAY_YAML,
        "todo:\n  midRunNudges: backoff\n"
    );

    fs::write(&path, "todo:\n  midRunNudges: capped\n").unwrap();
    let repaired = ensure_omp_todo_overlay_file(dir.path()).unwrap();
    assert_eq!(repaired, path);
    assert_eq!(
        fs::read_to_string(&path).unwrap(),
        OMP_TODO_MIDRUN_NUDGES_OVERLAY_YAML
    );

    // Second ensure is a no-op with the same path.
    assert_eq!(ensure_omp_todo_overlay_file(dir.path()).unwrap(), path);
}

#[test]
fn omp_captain_session_gets_existing_tools_guard_and_config_overlay() {
    let (_home, _omp_home, overlay_dir, env) = omp_test_dirs();
    let cwd = TempDir::new("cwd-captain");

    let captain_args = augment_stdio_args_for_session("omp", vec!["acp".to_string()], true);
    assert_eq!(
        captain_args,
        vec![
            "acp".to_string(),
            format!("--tools={}", OMP_CAPTAIN_READ_ONLY_TOOLS),
        ]
    );

    let (args, out_env) = augment_stdio_for_omp_todo_overlay(
        "omp",
        captain_args,
        Some(cwd.path()),
        env.clone(),
        overlay_dir.path(),
    );

    let overlay = overlay_dir
        .path()
        .join(OMP_TODO_MIDRUN_NUDGES_OVERLAY_FILENAME);
    assert_eq!(
        args,
        vec![
            "acp".to_string(),
            format!("--tools={}", OMP_CAPTAIN_READ_ONLY_TOOLS),
            "--config".to_string(),
            overlay.to_string_lossy().to_string(),
        ]
    );
    assert_eq!(
        fs::read_to_string(&overlay).unwrap(),
        OMP_TODO_MIDRUN_NUDGES_OVERLAY_YAML
    );
    assert_eq!(out_env, env);
}

#[test]
fn omp_child_session_gets_config_overlay_for_all_command_forms() {
    for command in [
        "omp",
        "omp.cmd",
        "omp.exe",
        r"C:\Users\dev\AppData\Local\omp\omp.exe",
    ] {
        let (_home, _omp_home, overlay_dir, env) = omp_test_dirs();
        let cwd = TempDir::new("cwd-child");

        let child_args = augment_stdio_args_for_session(command, vec!["acp".to_string()], false);
        assert_eq!(child_args, vec!["acp".to_string()]);

        let (args, out_env) = augment_stdio_for_omp_todo_overlay(
            command,
            child_args,
            Some(cwd.path()),
            env.clone(),
            overlay_dir.path(),
        );

        let overlay = overlay_dir
            .path()
            .join(OMP_TODO_MIDRUN_NUDGES_OVERLAY_FILENAME);
        assert_eq!(
            args,
            vec![
                "acp".to_string(),
                "--config".to_string(),
                overlay.to_string_lossy().to_string(),
            ],
            "unexpected args for command `{command}`"
        );
        assert_eq!(
            fs::read_to_string(&overlay).unwrap(),
            OMP_TODO_MIDRUN_NUDGES_OVERLAY_YAML
        );
        assert_eq!(out_env, env);
    }
}

#[test]
fn skips_overlay_when_global_config_explicitly_sets_todo_midrun_nudges() {
    for value in ["off", "capped", "backoff"] {
        // $OMP_HOME/agent/config.yml
        let (_home, omp_home, overlay_dir, env) = omp_test_dirs();
        let cwd = TempDir::new("cwd-global-omp-home");
        write_omp_config(
            &omp_home.path().join("agent"),
            "config.yml",
            &format!("todo:\n  midRunNudges: {value}\n"),
        );

        let (args, out_env) = augment_stdio_for_omp_todo_overlay(
            "omp",
            vec!["acp".to_string()],
            Some(cwd.path()),
            env.clone(),
            overlay_dir.path(),
        );
        assert_eq!(args, vec!["acp".to_string()]);
        assert_eq!(out_env, env);
        assert!(
            !overlay_dir
                .path()
                .join(OMP_TODO_MIDRUN_NUDGES_OVERLAY_FILENAME)
                .exists()
        );

        // ~/.omp/agent/config.yaml
        let (home, _omp_home, overlay_dir, env) = omp_test_dirs();
        let cwd = TempDir::new("cwd-global-home");
        write_omp_config(
            &home.path().join(".omp").join("agent"),
            "config.yaml",
            &format!("todo:\n  midRunNudges: {value}\n"),
        );

        let (args, out_env) = augment_stdio_for_omp_todo_overlay(
            "omp",
            vec!["acp".to_string()],
            Some(cwd.path()),
            env.clone(),
            overlay_dir.path(),
        );
        assert_eq!(args, vec!["acp".to_string()]);
        assert_eq!(out_env, env);
        assert!(
            !overlay_dir
                .path()
                .join(OMP_TODO_MIDRUN_NUDGES_OVERLAY_FILENAME)
                .exists()
        );
    }
}

#[test]
fn skips_overlay_when_project_config_explicitly_sets_todo_midrun_nudges() {
    for (filename, content) in [
        ("config.yml", "todo:\n  midRunNudges: off\n"),
        ("config.yaml", "todo:\n  midRunNudges: capped\n"),
        ("settings.json", "{\"todo\":{\"midRunNudges\":\"backoff\"}}"),
    ] {
        let (_home, _omp_home, overlay_dir, env) = omp_test_dirs();
        let cwd = TempDir::new("cwd-project");
        write_omp_config(&cwd.path().join(".omp"), filename, content);

        let (args, out_env) = augment_stdio_for_omp_todo_overlay(
            "omp",
            vec!["acp".to_string()],
            Some(cwd.path()),
            env.clone(),
            overlay_dir.path(),
        );
        assert_eq!(
            args,
            vec!["acp".to_string()],
            "expected skip for project {filename}"
        );
        assert_eq!(out_env, env);
        assert!(
            !overlay_dir
                .path()
                .join(OMP_TODO_MIDRUN_NUDGES_OVERLAY_FILENAME)
                .exists()
        );
    }
}

#[test]
fn injects_overlay_when_config_exists_but_does_not_set_todo_midrun_nudges() {
    let (_home, omp_home, overlay_dir, env) = omp_test_dirs();
    let cwd = TempDir::new("cwd-unset");
    write_omp_config(
        &omp_home.path().join("agent"),
        "config.yml",
        "todo:\n  remindersMax: 5\nmodel: test\n",
    );
    write_omp_config(
        &cwd.path().join(".omp"),
        "config.yml",
        "todo:\n  remindersMax: 2\n",
    );

    let (args, out_env) = augment_stdio_for_omp_todo_overlay(
        "omp",
        vec!["acp".to_string()],
        Some(cwd.path()),
        env.clone(),
        overlay_dir.path(),
    );
    let overlay = overlay_dir
        .path()
        .join(OMP_TODO_MIDRUN_NUDGES_OVERLAY_FILENAME);
    assert_eq!(
        args,
        vec![
            "acp".to_string(),
            "--config".to_string(),
            overlay.to_string_lossy().to_string(),
        ]
    );
    assert_eq!(out_env, env);
    assert_eq!(
        fs::read_to_string(&overlay).unwrap(),
        OMP_TODO_MIDRUN_NUDGES_OVERLAY_YAML
    );
}

#[test]
fn respects_global_legacy_settings_only_when_no_main_yaml_exists() {
    // Legacy global settings.json is migrated only when no config.yml/config.yaml exists.
    let (_home, omp_home, overlay_dir, env) = omp_test_dirs();
    let cwd = TempDir::new("cwd-legacy-global");
    write_omp_config(
        &omp_home.path().join("agent"),
        "settings.json",
        "{\"todo\":{\"midRunNudges\":\"off\"}}",
    );
    let (args, _) = augment_stdio_for_omp_todo_overlay(
        "omp",
        vec!["acp".to_string()],
        Some(cwd.path()),
        env.clone(),
        overlay_dir.path(),
    );
    assert_eq!(args, vec!["acp".to_string()]);
    assert!(
        !overlay_dir
            .path()
            .join(OMP_TODO_MIDRUN_NUDGES_OVERLAY_FILENAME)
            .exists()
    );

    // Once config.yml exists, OMP ignores legacy settings.json; our overlay can apply.
    let (_home, omp_home, overlay_dir, env) = omp_test_dirs();
    let cwd = TempDir::new("cwd-stale-legacy-global");
    let global_dir = omp_home.path().join("agent");
    write_omp_config(
        &global_dir,
        "settings.json",
        "{\"todo\":{\"midRunNudges\":\"off\"}}",
    );
    write_omp_config(&global_dir, "config.yml", "todo:\n  remindersMax: 5\n");

    let (args, _) = augment_stdio_for_omp_todo_overlay(
        "omp",
        vec!["acp".to_string()],
        Some(cwd.path()),
        env,
        overlay_dir.path(),
    );
    let overlay = overlay_dir
        .path()
        .join(OMP_TODO_MIDRUN_NUDGES_OVERLAY_FILENAME);
    assert_eq!(
        args,
        vec![
            "acp".to_string(),
            "--config".to_string(),
            overlay.to_string_lossy().to_string(),
        ]
    );
    assert_eq!(
        fs::read_to_string(&overlay).unwrap(),
        OMP_TODO_MIDRUN_NUDGES_OVERLAY_YAML
    );
}

#[test]
fn skips_overlay_when_omp_config_fails_to_parse() {
    // Global parse failure
    {
        let (_home, omp_home, overlay_dir, env) = omp_test_dirs();
        let cwd = TempDir::new("cwd-bad-global");
        write_omp_config(
            &omp_home.path().join("agent"),
            "config.yml",
            "todo: [unterminated\n",
        );
        let (args, out_env) = augment_stdio_for_omp_todo_overlay(
            "omp",
            vec!["acp".to_string()],
            Some(cwd.path()),
            env.clone(),
            overlay_dir.path(),
        );
        assert_eq!(args, vec!["acp".to_string()]);
        assert_eq!(out_env, env);
        assert!(
            !overlay_dir
                .path()
                .join(OMP_TODO_MIDRUN_NUDGES_OVERLAY_FILENAME)
                .exists()
        );
    }

    // Project parse failure
    {
        let (_home, _omp_home, overlay_dir, env) = omp_test_dirs();
        let cwd = TempDir::new("cwd-bad-project");
        write_omp_config(
            &cwd.path().join(".omp"),
            "config.yml",
            "todo: [unterminated\n",
        );
        let (args, out_env) = augment_stdio_for_omp_todo_overlay(
            "omp",
            vec!["acp".to_string()],
            Some(cwd.path()),
            env.clone(),
            overlay_dir.path(),
        );
        assert_eq!(args, vec!["acp".to_string()]);
        assert_eq!(out_env, env);
        assert!(
            !overlay_dir
                .path()
                .join(OMP_TODO_MIDRUN_NUDGES_OVERLAY_FILENAME)
                .exists()
        );
    }
}

#[test]
fn non_omp_commands_receive_identical_args_and_env() {
    let (_home, _omp_home, overlay_dir, env) = omp_test_dirs();
    let cwd = TempDir::new("cwd-claude");
    let args = vec!["acp".to_string(), "--model=sonnet".to_string()];

    let (out_args, out_env) = augment_stdio_for_omp_todo_overlay(
        "claude-agent-acp",
        args.clone(),
        Some(cwd.path()),
        env.clone(),
        overlay_dir.path(),
    );

    assert_eq!(out_args, args);
    assert_eq!(out_env, env);
    assert!(
        !overlay_dir
            .path()
            .join(OMP_TODO_MIDRUN_NUDGES_OVERLAY_FILENAME)
            .exists()
    );
}

#[test]
fn helix_config_overlay_is_inserted_before_user_config_overlays() {
    let (_home, _omp_home, overlay_dir, env) = omp_test_dirs();
    let cwd = TempDir::new("cwd-user-config");
    let overlay = overlay_dir
        .path()
        .join(OMP_TODO_MIDRUN_NUDGES_OVERLAY_FILENAME);
    let overlay_str = overlay.to_string_lossy().to_string();

    let (args, _) = augment_stdio_for_omp_todo_overlay(
        "omp",
        vec!["acp".into(), "--config".into(), "user.yml".into()],
        Some(cwd.path()),
        env.clone(),
        overlay_dir.path(),
    );
    let rendered: Vec<&str> = args.iter().map(String::as_str).collect();
    assert_eq!(
        rendered,
        vec![
            "acp",
            "--config",
            overlay_str.as_str(),
            "--config",
            "user.yml"
        ]
    );

    // Leading `--config` before the `acp` token also keeps the user overlay later.
    let (args, _) = augment_stdio_for_omp_todo_overlay(
        "omp",
        vec!["--config".into(), "user.yml".into(), "acp".into()],
        Some(cwd.path()),
        env.clone(),
        overlay_dir.path(),
    );
    let rendered: Vec<&str> = args.iter().map(String::as_str).collect();
    assert_eq!(
        rendered,
        vec![
            "--config",
            overlay_str.as_str(),
            "--config",
            "user.yml",
            "acp"
        ]
    );

    // `--config=value` form is detected too.
    let (args, _) = augment_stdio_for_omp_todo_overlay(
        "omp",
        vec!["acp".into(), "--config=user.yml".into()],
        Some(cwd.path()),
        env,
        overlay_dir.path(),
    );
    let rendered: Vec<&str> = args.iter().map(String::as_str).collect();
    assert_eq!(
        rendered,
        vec!["acp", "--config", overlay_str.as_str(), "--config=user.yml"]
    );
}

#[test]
fn prepends_overlay_to_existing_pi_config_files_to_keep_user_overlays_authoritative() {
    let (_home, _omp_home, overlay_dir, mut env) = omp_test_dirs();
    let cwd = TempDir::new("cwd-pi-config-files");
    let delimiter = if cfg!(windows) { ";" } else { ":" };
    let existing = format!("user-a.yml{delimiter}user-b.yml");
    env.insert("PI_CONFIG_FILES".to_string(), existing.clone());

    let base_args = vec!["acp".to_string(), "--tools=read".to_string()];
    let (args, out_env) = augment_stdio_for_omp_todo_overlay(
        "omp",
        base_args.clone(),
        Some(cwd.path()),
        env,
        overlay_dir.path(),
    );

    let overlay = overlay_dir
        .path()
        .join(OMP_TODO_MIDRUN_NUDGES_OVERLAY_FILENAME);
    let expected = format!("{}{}{}", overlay.to_string_lossy(), delimiter, existing);
    assert_eq!(args, base_args);
    assert_eq!(
        out_env.get("PI_CONFIG_FILES").map(String::as_str),
        Some(expected.as_str())
    );
    assert_eq!(
        fs::read_to_string(&overlay).unwrap(),
        OMP_TODO_MIDRUN_NUDGES_OVERLAY_YAML
    );
}
