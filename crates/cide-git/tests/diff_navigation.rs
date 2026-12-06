mod support;

use cide_git::{image_diff, navigation};
use cide_ipc::git::DiffSide;
use std::process::Command;
use support::TempRepo;

#[test]
fn navigation_checks_out_the_displayed_head_and_index_including_other_files() {
    let repo = TempRepo::new("navigation");
    repo.write("caller.go", b"package sample\nvar _ = Original\n");
    repo.write("declaration.go", b"package sample\nconst Original = 1\n");
    repo.commit_all("original");
    repo.git(&["mv", "caller.go", "renamed.go"]);
    repo.write("renamed.go", b"package sample\nvar _ = Staged\n");
    repo.write("declaration.go", b"package sample\n\nconst Staged = 2\n");
    repo.git(&["add", "-A"]);
    let handle = cide_git::repo::open(&repo.root).unwrap();
    let (diff, _) = image_diff::file_diff(&handle, "renamed.go", DiffSide::Staged).unwrap();
    let head = diff.head_oid.unwrap();
    let index = diff.index_tree.unwrap();
    assert_eq!(head, repo.git(&["rev-parse", "HEAD"]).trim());
    assert_eq!(index, repo.git(&["write-tree"]).trim());

    // Both the branch and the index move after the diff arrives in the webview.
    repo.write("declaration.go", b"package sample\nconst Later = 3\n");
    repo.commit_all("later");
    repo.write("renamed.go", b"package sample\nvar _ = Working\n");
    let status = repo.git(&["status", "--porcelain"]);

    let original = TempRepo::new("navigation-head");
    let staged = TempRepo::new("navigation-index");
    navigation::checkout(&repo.root, &head, &original.root).unwrap();
    navigation::checkout(&repo.root, &index, &staged.root).unwrap();
    let read = |r: &TempRepo, path: &str| std::fs::read_to_string(r.root.join(path)).unwrap();
    assert_eq!(
        read(&original, "caller.go"),
        "package sample\nvar _ = Original\n"
    );
    assert!(!original.root.join("renamed.go").exists());
    assert_eq!(
        read(&original, "declaration.go"),
        "package sample\nconst Original = 1\n"
    );
    assert_eq!(
        original.git(&["show", "HEAD:declaration.go"]),
        read(&original, "declaration.go")
    );
    assert_eq!(
        read(&staged, "renamed.go"),
        "package sample\nvar _ = Staged\n"
    );
    assert!(!staged.root.join("caller.go").exists());
    assert_eq!(
        read(&staged, "declaration.go"),
        "package sample\n\nconst Staged = 2\n"
    );
    assert_eq!(repo.git(&["status", "--porcelain"]), status);
}

#[test]
#[ignore = "requires gopls and the Go toolchain"]
fn gopls_resolves_the_definition_at_the_displayed_revision() {
    let repo = TempRepo::new("navigation-go");
    repo.write("go.mod", b"module example.test/diff\n\ngo 1.22\n");
    let caller = "package sample\nvar Used = Target()\nfunc call() int {\n\tvalue := Used\n\treturn value\n}\n";
    repo.write("caller.go", caller.as_bytes());
    repo.write(
        "before.go",
        b"package sample\nfunc Target() int { return 1 }\n",
    );
    repo.commit_all("before");
    let head = repo.git(&["rev-parse", "HEAD"]);
    repo.git(&["mv", "before.go", "after.go"]);
    repo.write(
        "caller.go",
        caller.replace("func call", "\nfunc call").as_bytes(),
    );
    repo.write(
        "after.go",
        b"package sample\n\nfunc Target() int { return 2 }\n",
    );
    repo.git(&["add", "-A"]);
    let index = repo.git(&["write-tree"]);
    repo.remove("after.go");

    for (tree, external, local_use, local_def) in [
        (head, "before.go:2:6", "caller.go:5:9", "caller.go:4:2"),
        (index, "after.go:3:6", "caller.go:6:9", "caller.go:5:2"),
    ] {
        let snapshot = TempRepo::new("navigation-gopls");
        navigation::checkout(&repo.root, tree.trim(), &snapshot.root).unwrap();
        for (reference, expected) in [("caller.go:2:12", external), (local_use, local_def)] {
            let answer = Command::new("gopls")
                .args(["definition", reference])
                .env("GOPROXY", "off")
                .env("GOTOOLCHAIN", "local")
                .env("GOTELEMETRY", "off")
                .current_dir(&snapshot.root)
                .output()
                .unwrap();
            assert!(
                answer.status.success(),
                "{}",
                String::from_utf8_lossy(&answer.stderr)
            );
            let result = String::from_utf8(answer.stdout).unwrap();
            assert!(result.contains(expected), "{result}");
        }
    }
}
