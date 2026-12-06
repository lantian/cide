//! Materialize the exact Git tree behind a diff for a language server. Checking out into
//! a private repository keeps both libgit2's index writes and language-server build files
//! away from the user's worktree. Only the object database is shared, for reads.
use std::path::Path;

use git2::{Oid, Repository, build::CheckoutBuilder};

use crate::{Result, Wrap};

pub fn checkout(root: &Path, oid: &str, destination: &Path) -> Result<()> {
    let source = crate::repo::open(root)?;
    let object = source
        .find_object(Oid::from_str(oid).wrap()?, None)
        .wrap()?;
    let tree = object.peel_to_tree().wrap()?;
    let objects = source.commondir().join("objects").canonicalize().wrap()?;
    let objects = objects.to_str().ok_or_else(|| crate::GitError::Git {
        detail: "The repository object directory is not a UTF-8 path".into(),
    })?;
    let copy = Repository::init(destination).wrap()?;
    // Language tooling may run Git in this directory after this handle is dropped.
    // Keep the alternate available to those processes as well.
    let info = copy.path().join("objects/info");
    std::fs::create_dir_all(&info).wrap()?;
    std::fs::write(info.join("alternates"), format!("{objects}\n")).wrap()?;
    copy.odb().wrap()?.add_disk_alternate(objects).wrap()?;
    // Use the tree from the private repository; checkout must only update its own index.
    let tree = copy.find_tree(tree.id()).wrap()?;
    copy.checkout_tree(tree.as_object(), Some(CheckoutBuilder::new().force()))
        .wrap()?;
    if object.as_commit().is_some() {
        copy.set_head_detached(object.id()).wrap()?;
    }
    Ok(())
}
