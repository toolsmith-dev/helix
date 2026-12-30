use std::path::{Path, PathBuf};

use helix_core::service::helix_artifact_dir_candidates_from;

fn expected_for_base(base: &Path) -> Vec<PathBuf> {
    const APP_DIRS: &[&str] = &["Helix", "helix-server", "com.toolsmithdev.helix"];
    const SUBDIRS: &[&str] = &[
        "previews",
        "mockups",
        "research",
        "desktop-screenshots",
        "browser-screenshots",
    ];
    let mut expected = Vec::new();
    for app_dir in APP_DIRS {
        for sub in SUBDIRS {
            expected.push(base.join(app_dir).join(sub));
        }
    }
    expected
}

#[test]
fn artifact_dir_candidates_preserve_platform_order() {
    let home = Path::new(r"C:\Users\alice");
    let xdg = Path::new(r"C:\xdg-data");
    let local = Path::new(r"C:\Users\alice\AppData\Local");
    let roaming = Path::new(r"C:\Users\alice\AppData\Roaming");

    let candidates =
        helix_artifact_dir_candidates_from(Some(home), Some(xdg), Some(local), Some(roaming));

    let mut expected = Vec::new();
    expected.extend(expected_for_base(xdg));
    expected.extend(expected_for_base(&home.join(".local").join("share")));
    expected.extend(expected_for_base(
        &home.join("Library").join("Application Support"),
    ));
    expected.extend(expected_for_base(local));
    expected.extend(expected_for_base(roaming));
    assert_eq!(candidates, expected);
}

#[test]
fn artifact_dir_candidates_skip_unset_bases_without_reordering() {
    let home = Path::new("/home/alice");
    let roaming = Path::new("/home/alice/.config/roaming");

    let candidates = helix_artifact_dir_candidates_from(Some(home), None, None, Some(roaming));

    let mut expected = Vec::new();
    expected.extend(expected_for_base(&home.join(".local").join("share")));
    expected.extend(expected_for_base(
        &home.join("Library").join("Application Support"),
    ));
    expected.extend(expected_for_base(roaming));
    assert_eq!(candidates, expected);

    assert!(helix_artifact_dir_candidates_from(None, None, None, None).is_empty());
}
