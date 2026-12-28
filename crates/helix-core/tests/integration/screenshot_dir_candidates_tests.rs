use std::path::{Path, PathBuf};

use helix_core::service::helix_screenshot_dir_candidates_from;

fn expected_for_base(base: &Path) -> Vec<PathBuf> {
    vec![
        base.join("helix-server").join("desktop-screenshots"),
        base.join("helix-server").join("browser-screenshots"),
        base.join("com.toolsmithdev.helix")
            .join("desktop-screenshots"),
        base.join("com.toolsmithdev.helix")
            .join("browser-screenshots"),
    ]
}

#[test]
fn screenshot_dir_candidates_preserve_legacy_platform_order() {
    let home = Path::new(r"C:\Users\alice");
    let xdg = Path::new(r"C:\xdg-data");
    let local = Path::new(r"C:\Users\alice\AppData\Local");
    let roaming = Path::new(r"C:\Users\alice\AppData\Roaming");

    let candidates =
        helix_screenshot_dir_candidates_from(Some(home), Some(xdg), Some(local), Some(roaming));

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
fn screenshot_dir_candidates_skip_unset_bases_without_reordering() {
    let home = Path::new("/home/alice");
    let roaming = Path::new("/home/alice/.config/roaming");

    let candidates = helix_screenshot_dir_candidates_from(Some(home), None, None, Some(roaming));

    let mut expected = Vec::new();
    expected.extend(expected_for_base(&home.join(".local").join("share")));
    expected.extend(expected_for_base(
        &home.join("Library").join("Application Support"),
    ));
    expected.extend(expected_for_base(roaming));
    assert_eq!(candidates, expected);

    assert!(helix_screenshot_dir_candidates_from(None, None, None, None).is_empty());
}
