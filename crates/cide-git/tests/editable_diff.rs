mod support;

use cide_git::{image_diff, repo, revision};
use cide_ipc::{
    git::{DiffSide, FileState},
    history::RevSide,
};
use support::TempRepo;

#[test]
fn restoring_the_last_change_keeps_the_working_document_available() {
    let repo = TempRepo::new("editable-clean");
    repo.write("file.txt", b"head\n");
    repo.commit_all("original");
    let handle = repo::open(&repo.root).unwrap();
    let commit = RevSide::Commit {
        oid: handle.head().unwrap().target().unwrap().to_string(),
    };
    repo.write("file.txt", b"index\n");
    repo.git(&["add", "file.txt"]);
    repo.write("file.txt", b"work\n");

    for (side, original) in [
        (DiffSide::Unstaged, "index\n"),
        (DiffSide::Combined, "head\n"),
    ] {
        let (before, _) = image_diff::file_diff(&handle, "file.txt", side).unwrap();
        assert_eq!(before.old_text.as_deref(), Some(original));
        repo.write("file.txt", original.as_bytes());
        let (after, _) = image_diff::file_diff(&handle, "file.txt", side).unwrap();
        assert_eq!(after.status, FileState::Unmodified);
        assert!(after.hunks.is_empty());
        assert_eq!(after.old_text, after.new_text);
        assert_eq!(after.new_text.as_deref(), Some(original));
    }

    let (history, _) =
        revision::revision_diff_with_images(&repo.root, "file.txt", &RevSide::WorkingTree, &commit)
            .unwrap();
    assert!(history.hunks.is_empty());
    assert_eq!(history.new_text.as_deref(), Some("head\n"));
    assert_eq!(history.old_text, history.new_text);
    assert!(revision::revision_diff_with_images(&repo.root, "file.txt", &commit, &commit).is_err());
}

#[test]
fn an_absent_working_file_has_no_editable_text_and_empty_files_do() {
    let repo = TempRepo::new("editable-empty");
    repo.write("empty.txt", b"");
    repo.commit_all("empty");
    let handle = repo::open(&repo.root).unwrap();
    let (empty, _) = image_diff::file_diff(&handle, "empty.txt", DiffSide::Unstaged).unwrap();
    assert_eq!(empty.new_text.as_deref(), Some(""));
    assert!(image_diff::file_diff(&handle, "empty.txt", DiffSide::Staged).is_err());
    std::fs::remove_file(repo.root.join("empty.txt")).unwrap();
    let (deleted, _) = image_diff::file_diff(&handle, "empty.txt", DiffSide::Unstaged).unwrap();
    assert!(deleted.new_text.is_none());
    assert!(!repo.root.join("empty.txt").exists());
}
