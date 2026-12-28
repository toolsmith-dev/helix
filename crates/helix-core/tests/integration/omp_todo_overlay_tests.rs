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
/// environment. Empty overrides for the other OMP dir/profile env vars block
/// fallbacks to the real process environment.
fn isolated_env(home: &Path) -> HashMap<String, String> {
    let mut env = HashMap::new();
    env.insert(
        "USERPROFILE".to_string(),
        home.to_string_lossy().to_string(),
    );
    env.insert("HOME".to_string(), home.to_string_lossy().to_string());
    env.insert("OMP_HOME".to_string(), String::new());
    env.insert("OMP_PROFILE".to_string(), String::new());
    env.insert("PI_PROFILE".to_string(), String::new());
    env.insert("PI_CODING_AGENT_DIR".to_string(), String::new());
    env.insert("PI_CONFIG_DIR".to_string(), String::new());
    env.insert("PI_CONFIG_FILES".to_string(), String::new());
    env
}

fn omp_test_dirs() -> (TempDir, TempDir, TempDir, HashMap<String, String>) {
    let home = TempDir::new("home");
    let omp_home = TempDir::new("omp-home");
    let overlay_dir = TempDir::new("overlay");
    let env = isolated_env(home.path());
    (home, omp_home, overlay_dir, env)
}

fn set_omp_home(env: &mut HashMap<String, String>, omp_home: &Path) {
    env.insert(
        "OMP_HOME".to_string(),
        omp_home.to_string_lossy().to_string(),
    );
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
        let (_home, omp_home, overlay_dir, mut env) = omp_test_dirs();
        set_omp_home(&mut env, omp_home.path());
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
    let (_home, omp_home, overlay_dir, mut env) = omp_test_dirs();
    set_omp_home(&mut env, omp_home.path());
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
    let (_home, omp_home, overlay_dir, mut env) = omp_test_dirs();
    set_omp_home(&mut env, omp_home.path());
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
    let (_home, omp_home, overlay_dir, mut env) = omp_test_dirs();
    set_omp_home(&mut env, omp_home.path());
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
        let (_home, omp_home, overlay_dir, mut env) = omp_test_dirs();
        set_omp_home(&mut env, omp_home.path());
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

fn run_overlay_with_args(
    args: Vec<String>,
    working_dir: &Path,
    env: HashMap<String, String>,
    overlay_dir: &Path,
) -> bool {
    let (out_args, _) = augment_stdio_for_omp_todo_overlay(
        "omp",
        args.clone(),
        Some(working_dir),
        env,
        overlay_dir,
    );
    let overlay = overlay_dir.join(OMP_TODO_MIDRUN_NUDGES_OVERLAY_FILENAME);
    if out_args == args {
        assert!(!overlay.exists());
        false
    } else {
        assert!(out_args.contains(&overlay.to_string_lossy().to_string()));
        assert_eq!(
            fs::read_to_string(&overlay).unwrap(),
            OMP_TODO_MIDRUN_NUDGES_OVERLAY_YAML
        );
        true
    }
}

fn overlay_injected_for_acp(
    working_dir: &Path,
    env: HashMap<String, String>,
    overlay_dir: &Path,
) -> bool {
    run_overlay_with_args(vec!["acp".to_string()], working_dir, env, overlay_dir)
}

#[test]
fn falls_back_to_home_dot_omp_agent_when_pi_coding_agent_dir_unset() {
    // `isolated_env` keeps an empty PI_CODING_AGENT_DIR sentinel, which resolves
    // as unset while blocking a fallback to the host process environment.
    let (home, _omp_home, overlay_dir, env) = omp_test_dirs();
    let cwd = TempDir::new("cwd-home-fallback");
    write_omp_config(
        &home.path().join(".omp").join("agent"),
        "config.yml",
        "todo:\n  midRunNudges: off\n",
    );

    assert!(!overlay_injected_for_acp(
        cwd.path(),
        env,
        overlay_dir.path()
    ));
}

#[test]
fn null_todo_midrun_nudges_is_treated_as_unset_globally_and_in_project() {
    // Global config null
    let (_home, omp_home, overlay_dir, mut env) = omp_test_dirs();
    set_omp_home(&mut env, omp_home.path());
    let cwd = TempDir::new("cwd-global-null");
    write_omp_config(
        &omp_home.path().join("agent"),
        "config.yml",
        "todo:\n  midRunNudges: null\n",
    );
    assert!(overlay_injected_for_acp(
        cwd.path(),
        env,
        overlay_dir.path()
    ));

    // Project config null
    let (_home, _omp_home, overlay_dir, env) = omp_test_dirs();
    let cwd = TempDir::new("cwd-project-null");
    write_omp_config(
        &cwd.path().join(".omp"),
        "config.yml",
        "todo:\n  midRunNudges: null\n",
    );
    assert!(overlay_injected_for_acp(
        cwd.path(),
        env,
        overlay_dir.path()
    ));
}

#[test]
fn project_null_tombstone_clears_project_legacy_settings_value() {
    let (_home, _omp_home, overlay_dir, env) = omp_test_dirs();
    let cwd = TempDir::new("cwd-project-tombstone");
    write_omp_config(
        &cwd.path().join(".omp"),
        "settings.json",
        "{\"todo\":{\"midRunNudges\":\"off\"}}",
    );
    write_omp_config(
        &cwd.path().join(".omp"),
        "config.yml",
        "todo:\n  midRunNudges: null\n",
    );

    assert!(overlay_injected_for_acp(
        cwd.path(),
        env,
        overlay_dir.path()
    ));
}

#[test]
fn project_null_tombstone_clears_global_explicit_value() {
    let (_home, omp_home, overlay_dir, mut env) = omp_test_dirs();
    set_omp_home(&mut env, omp_home.path());
    write_omp_config(
        &omp_home.path().join("agent"),
        "config.yml",
        "todo:\n  midRunNudges: off\n",
    );
    let cwd = TempDir::new("cwd-project-clears-global");
    write_omp_config(
        &cwd.path().join(".omp"),
        "config.yml",
        "todo:\n  midRunNudges: null\n",
    );

    assert!(overlay_injected_for_acp(
        cwd.path(),
        env,
        overlay_dir.path()
    ));
}

#[test]
fn higher_project_layer_non_null_wins_over_global_null_tombstone() {
    let (_home, omp_home, overlay_dir, mut env) = omp_test_dirs();
    set_omp_home(&mut env, omp_home.path());
    write_omp_config(
        &omp_home.path().join("agent"),
        "config.yml",
        "todo:\n  midRunNudges: null\n",
    );
    let cwd = TempDir::new("cwd-global-null-project-set");
    write_omp_config(
        &cwd.path().join(".omp"),
        "config.yml",
        "todo:\n  midRunNudges: capped\n",
    );

    assert!(!overlay_injected_for_acp(
        cwd.path(),
        env,
        overlay_dir.path()
    ));
}

#[test]
fn project_todo_group_null_does_not_clear_global_explicit_value() {
    let cwd = TempDir::new("cwd-project-todo-group-null");
    write_omp_config(&cwd.path().join(".omp"), "config.yml", "todo: null\n");

    let (_home, omp_home, overlay_dir, mut env) = omp_test_dirs();
    set_omp_home(&mut env, omp_home.path());
    write_omp_config(
        &omp_home.path().join("agent"),
        "config.yml",
        "todo:\n  midRunNudges: off\n",
    );
    assert!(!overlay_injected_for_acp(
        cwd.path(),
        env.clone(),
        overlay_dir.path()
    ));

    // Same via project legacy settings.json.
    let cwd_legacy = TempDir::new("cwd-project-todo-group-null-legacy");
    write_omp_config(
        &cwd_legacy.path().join(".omp"),
        "settings.json",
        "{\"todo\":null}",
    );
    assert!(!overlay_injected_for_acp(
        cwd_legacy.path(),
        env,
        overlay_dir.path()
    ));
}

#[test]
fn todo_group_null_alone_is_unset() {
    // Project config only.
    let (_home, _omp_home, overlay_dir, env) = omp_test_dirs();
    let cwd = TempDir::new("cwd-project-todo-null-only");
    write_omp_config(&cwd.path().join(".omp"), "config.yml", "todo: null\n");
    assert!(overlay_injected_for_acp(
        cwd.path(),
        env.clone(),
        overlay_dir.path()
    ));

    // Global config only.
    let (_home, omp_home, overlay_dir, mut env) = omp_test_dirs();
    set_omp_home(&mut env, omp_home.path());
    let cwd = TempDir::new("cwd-global-todo-null-only");
    write_omp_config(&omp_home.path().join("agent"), "config.yml", "todo: null\n");
    assert!(overlay_injected_for_acp(
        cwd.path(),
        env,
        overlay_dir.path()
    ));
}

#[test]
fn skips_overlay_for_active_omp_profile_config() {
    let (home, _omp_home, overlay_dir, mut env) = omp_test_dirs();
    env.insert("OMP_PROFILE".to_string(), "work".to_string());
    let override_dir = TempDir::new("pi-agent-override");
    env.insert(
        "PI_CODING_AGENT_DIR".to_string(),
        override_dir.path().to_string_lossy().to_string(),
    );
    let cwd = TempDir::new("cwd-profile-env");
    write_omp_config(
        &home
            .path()
            .join(".omp")
            .join("profiles")
            .join("work")
            .join("agent"),
        "config.yml",
        "todo:\n  midRunNudges: off\n",
    );

    assert!(!overlay_injected_for_acp(
        cwd.path(),
        env,
        overlay_dir.path()
    ));
}

#[test]
fn active_profile_ignores_pi_coding_agent_dir_and_omp_home() {
    let (home, omp_home, overlay_dir, mut env) = omp_test_dirs();
    env.insert("OMP_PROFILE".to_string(), "work".to_string());

    let override_dir = TempDir::new("pi-agent-override-off");
    write_omp_config(
        override_dir.path(),
        "config.yml",
        "todo:\n  midRunNudges: off\n",
    );
    env.insert(
        "PI_CODING_AGENT_DIR".to_string(),
        override_dir.path().to_string_lossy().to_string(),
    );
    write_omp_config(
        &omp_home.path().join("agent"),
        "config.yml",
        "todo:\n  midRunNudges: off\n",
    );
    set_omp_home(&mut env, omp_home.path());

    let cwd = TempDir::new("cwd-profile-no-key");
    write_omp_config(
        &home
            .path()
            .join(".omp")
            .join("profiles")
            .join("work")
            .join("agent"),
        "config.yml",
        "todo:\n  remindersMax: 5\n",
    );

    assert!(overlay_injected_for_acp(
        cwd.path(),
        env,
        overlay_dir.path()
    ));
}

#[test]
fn profile_flag_in_args_selects_profile_config() {
    for args in [
        vec!["acp".to_string(), "--profile".into(), "work".into()],
        vec!["--profile=work".into(), "acp".into()],
    ] {
        let (home, _omp_home, overlay_dir, mut env) = omp_test_dirs();
        env.insert("OMP_PROFILE".to_string(), "other".to_string());
        let cwd = TempDir::new("cwd-profile-flag");
        write_omp_config(
            &home
                .path()
                .join(".omp")
                .join("profiles")
                .join("work")
                .join("agent"),
            "config.yml",
            "todo:\n  midRunNudges: capped\n",
        );

        assert!(!run_overlay_with_args(
            args,
            cwd.path(),
            env,
            overlay_dir.path()
        ));
    }
}

#[test]
fn profile_flag_after_end_of_options_marker_is_ignored() {
    let (home, _omp_home, overlay_dir, env) = omp_test_dirs();
    let cwd = TempDir::new("cwd-profile-double-dash");
    write_omp_config(
        &home
            .path()
            .join(".omp")
            .join("profiles")
            .join("work")
            .join("agent"),
        "config.yml",
        "todo:\n  midRunNudges: off\n",
    );

    let args = vec![
        "acp".to_string(),
        "--".to_string(),
        "--profile".to_string(),
        "work".to_string(),
    ];
    let (out_args, _) =
        augment_stdio_for_omp_todo_overlay("omp", args, Some(cwd.path()), env, overlay_dir.path());
    let overlay = overlay_dir
        .path()
        .join(OMP_TODO_MIDRUN_NUDGES_OVERLAY_FILENAME);
    assert_eq!(
        out_args,
        vec![
            "acp".to_string(),
            "--config".to_string(),
            overlay.to_string_lossy().to_string(),
            "--".to_string(),
            "--profile".to_string(),
            "work".to_string(),
        ]
    );
}

#[test]
fn omp_profile_env_precedence_matches_omp_resolver() {
    // OMP_PROFILE is canonical and wins over legacy PI_PROFILE.
    let (home, _omp_home, overlay_dir, mut env) = omp_test_dirs();
    env.insert("OMP_PROFILE".to_string(), "alpha".to_string());
    env.insert("PI_PROFILE".to_string(), "beta".to_string());
    let cwd = TempDir::new("cwd-profile-precedence");
    write_omp_config(
        &home
            .path()
            .join(".omp")
            .join("profiles")
            .join("alpha")
            .join("agent"),
        "config.yml",
        "todo:\n  midRunNudges: off\n",
    );
    write_omp_config(
        &home
            .path()
            .join(".omp")
            .join("profiles")
            .join("beta")
            .join("agent"),
        "config.yml",
        "todo:\n  midRunNudges: capped\n",
    );
    assert!(!overlay_injected_for_acp(
        cwd.path(),
        env,
        overlay_dir.path()
    ));

    // Explicitly-empty OMP_PROFILE selects the default profile and does not fall
    // back to PI_PROFILE.
    let (home, _omp_home, overlay_dir, mut env) = omp_test_dirs();
    env.insert("OMP_PROFILE".to_string(), String::new());
    env.insert("PI_PROFILE".to_string(), "beta".to_string());
    let cwd = TempDir::new("cwd-profile-empty-omp");
    write_omp_config(
        &home
            .path()
            .join(".omp")
            .join("profiles")
            .join("beta")
            .join("agent"),
        "config.yml",
        "todo:\n  midRunNudges: off\n",
    );
    assert!(overlay_injected_for_acp(
        cwd.path(),
        env,
        overlay_dir.path()
    ));
}

#[test]
fn config_overlay_is_inserted_before_double_dash_end_of_options() {
    let (_home, _omp_home, overlay_dir, env) = omp_test_dirs();
    let cwd = TempDir::new("cwd-config-double-dash");
    let overlay = overlay_dir
        .path()
        .join(OMP_TODO_MIDRUN_NUDGES_OVERLAY_FILENAME);
    let overlay_str = overlay.to_string_lossy().to_string();

    let (args, _) = augment_stdio_for_omp_todo_overlay(
        "omp",
        vec!["acp".to_string(), "--".to_string()],
        Some(cwd.path()),
        env.clone(),
        overlay_dir.path(),
    );
    assert_eq!(
        args,
        vec![
            "acp".to_string(),
            "--config".to_string(),
            overlay_str.clone(),
            "--".to_string(),
        ]
    );

    let (args, _) = augment_stdio_for_omp_todo_overlay(
        "omp",
        vec![
            "acp".to_string(),
            "--config".to_string(),
            "user.yml".to_string(),
            "--".to_string(),
        ],
        Some(cwd.path()),
        env.clone(),
        overlay_dir.path(),
    );
    assert_eq!(
        args,
        vec![
            "acp".to_string(),
            "--config".to_string(),
            overlay_str.clone(),
            "--config".to_string(),
            "user.yml".to_string(),
            "--".to_string(),
        ]
    );

    let (args, _) = augment_stdio_for_omp_todo_overlay(
        "omp",
        vec![
            "acp".to_string(),
            "--".to_string(),
            "--config".to_string(),
            "user.yml".to_string(),
        ],
        Some(cwd.path()),
        env,
        overlay_dir.path(),
    );
    assert_eq!(
        args,
        vec![
            "acp".to_string(),
            "--config".to_string(),
            overlay_str,
            "--".to_string(),
            "--config".to_string(),
            "user.yml".to_string(),
        ]
    );
}
