//! Which files each window may read and write.
//!
//! The webview names paths in its commands, so a script that got into the
//! webview could name any path it liked. This table is what those names are
//! checked against, and it is only ever filled in from Rust, with a path the
//! user picked in a native dialog that Rust itself opened.
//!
//! Like flow.rs, this module imports nothing from `tauri`, so the rules can be
//! tested without a windowing system.
//!
//! Paths are compared as exact strings and are deliberately never
//! canonicalized. Rust hands the frontend the string it recorded and the
//! frontend hands the same string back, so any other spelling (`..`, a
//! different case, a symlink's target) did not come from the user and is
//! refused. Canonicalizing could only add spellings to accept, and it fails
//! outright for a Save As target that does not exist yet. A chosen symlink is
//! followed by the read or write, as in any other editor. That gives a script
//! nothing: `write_file` writes file contents and cannot create or retarget a
//! link.

use std::collections::{HashMap, HashSet};
use std::path::Path;

/// A path that has been checked against a `PathGrants` table. The field is
/// private and `PathGrants::authorize` is the only constructor, so code that
/// takes one of these cannot be reached with an unchecked path.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct GrantedPath(String);

impl GrantedPath {
  pub fn as_str(&self) -> &str {
    &self.0
  }
}

impl AsRef<Path> for GrantedPath {
  fn as_ref(&self) -> &Path {
    Path::new(&self.0)
  }
}

/// Window label -> the paths that window may use.
///
/// Per window rather than app-wide, so a script in one document's window
/// cannot reach the files open in the others.
#[derive(Debug, Default)]
pub struct PathGrants(HashMap<String, HashSet<String>>);

impl PathGrants {
  /// Records a path the user picked in a native dialog. Never call this with
  /// a path that came from the webview.
  pub fn grant_chosen(&mut self, window: &str, path: String) {
    self.0.entry(window.to_string()).or_default().insert(path);
  }

  /// Gives a second window access to a path the first already had: Open
  /// loading the chosen file in a new tab. The first window keeps its own
  /// grant, because the chosen file may be the one it already has open.
  pub fn share(&mut self, path: &GrantedPath, window: &str) {
    self.grant_chosen(window, path.0.clone());
  }

  /// The one check between a path named by the webview and the disk.
  pub fn authorize(&self, window: &str, path: &str) -> Result<GrantedPath, String> {
    if self.0.get(window).is_some_and(|paths| paths.contains(path)) {
      Ok(GrantedPath(path.to_string()))
    } else {
      Err("this file was not chosen in an Open or Save dialog".to_string())
    }
  }

  /// Drops everything a window was granted, once it is destroyed.
  pub fn forget_window(&mut self, window: &str) {
    self.0.remove(window);
  }
}

#[cfg(test)]
mod tests {
  use super::*;

  fn chosen(window: &str, path: &str) -> PathGrants {
    let mut grants = PathGrants::default();
    grants.grant_chosen(window, path.to_string());
    grants
  }

  #[test]
  fn a_chosen_path_is_allowed_in_the_window_that_chose_it() {
    let grants = chosen("main", "/docs/notes.opml");

    let path = grants.authorize("main", "/docs/notes.opml").unwrap();

    assert_eq!(path.as_str(), "/docs/notes.opml");
  }

  #[test]
  fn a_path_nobody_chose_is_refused() {
    assert!(PathGrants::default().authorize("main", "/etc/passwd").is_err());
    assert!(chosen("main", "/docs/notes.opml")
      .authorize("main", "/etc/passwd")
      .is_err());
  }

  #[test]
  fn a_path_chosen_in_one_window_is_refused_in_another() {
    let grants = chosen("main", "/docs/notes.opml");

    assert!(grants.authorize("win-1", "/docs/notes.opml").is_err());
  }

  /// A grant covers one file, not a directory or whatever can be reached from
  /// it, and not another way of writing the same path.
  #[test]
  fn only_the_exact_chosen_path_is_allowed() {
    let grants = chosen("main", "/docs/notes.opml");

    for other in [
      "/docs",
      "/docs/other.opml",
      "/docs/notes.opml/../../etc/passwd",
      "/docs/../docs/notes.opml",
      "/docs/./notes.opml",
      "/docs/NOTES.opml",
      "/docs/notes.opml\0",
      "notes.opml",
      "",
    ] {
      assert!(grants.authorize("main", other).is_err(), "allowed {other:?}");
    }
  }

  #[test]
  fn a_save_as_target_that_does_not_exist_yet_can_be_written_then_read() {
    let path = std::env::temp_dir().join(format!("geekityflow-grants-{}.opml", std::process::id()));
    let _ = std::fs::remove_file(&path);
    let name = path.to_str().unwrap();
    let grants = chosen("main", name);

    let granted = grants.authorize("main", name).unwrap();
    std::fs::write(&granted, "<opml/>").unwrap();

    assert_eq!(std::fs::read_to_string(&path).unwrap(), "<opml/>");
    std::fs::remove_file(&path).unwrap();
  }

  /// The user picks a link and means the document behind it. The link itself
  /// has to survive a save, and the target's own path stays out of reach.
  #[cfg(unix)]
  #[test]
  fn a_chosen_symlink_is_followed_without_granting_its_target_path() {
    let dir = std::env::temp_dir().join(format!("geekityflow-link-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let (target, link) = (dir.join("target.opml"), dir.join("link.opml"));
    std::fs::write(&target, "old").unwrap();
    std::os::unix::fs::symlink(&target, &link).unwrap();
    let grants = chosen("main", link.to_str().unwrap());

    let granted = grants.authorize("main", link.to_str().unwrap()).unwrap();
    std::fs::write(&granted, "new").unwrap();
    let target_allowed = grants.authorize("main", target.to_str().unwrap()).is_ok();
    let still_a_link = link.is_symlink();
    let contents = std::fs::read_to_string(&target).unwrap();
    std::fs::remove_dir_all(&dir).unwrap();

    assert!(still_a_link);
    assert_eq!(contents, "new");
    assert!(!target_allowed);
  }

  #[test]
  fn opening_in_a_new_tab_gives_the_new_tab_the_path_and_leaves_the_first_its_own() {
    let mut grants = chosen("main", "/docs/notes.opml");

    let path = grants.authorize("main", "/docs/notes.opml").unwrap();
    grants.share(&path, "win-1");

    assert!(grants.authorize("win-1", "/docs/notes.opml").is_ok());
    assert!(grants.authorize("main", "/docs/notes.opml").is_ok());
    assert!(grants.authorize("win-1", "/docs/other.opml").is_err());
  }

  #[test]
  fn a_destroyed_window_loses_its_paths_and_no_other_window_does() {
    let mut grants = chosen("main", "/docs/notes.opml");
    grants.grant_chosen("win-1", "/docs/notes.opml".to_string());

    grants.forget_window("win-1");

    assert!(grants.authorize("win-1", "/docs/notes.opml").is_err());
    assert!(grants.authorize("main", "/docs/notes.opml").is_ok());
  }
}
