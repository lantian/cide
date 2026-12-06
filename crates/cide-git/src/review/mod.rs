//! Local Git review snapshots and per-worktree review threads.
mod notes;
mod snapshot;

pub use notes::{NoteEdit, Notes, SourceLine, key, user};
pub use snapshot::Snapshot;
pub type Result<T> = std::result::Result<T, Box<dyn std::error::Error + Send + Sync>>;

pub fn remote(root: &std::path::Path) -> Result<Option<String>> {
    let repo = crate::repo::open(root)?;
    let names = repo.remotes()?;
    let upstream = repo
        .head()
        .ok()
        .and_then(|h| h.shorthand().ok().map(str::to_owned))
        .and_then(|branch| {
            repo.config()
                .ok()?
                .get_string(&format!("branch.{branch}.remote"))
                .ok()
        });
    let name = upstream
        .as_deref()
        .filter(|n| names.iter().flatten().flatten().any(|r| r == *n))
        .or_else(|| names.iter().flatten().flatten().find(|r| *r == "origin"))
        .or_else(|| names.iter().flatten().flatten().next());
    // Return only host and path. A remote URL can carry an HTTP password.
    let Some(remote) = name.map(|n| repo.find_remote(n)).transpose()? else {
        return Ok(None);
    };
    Ok(remote.url().ok().and_then(|url| {
        let (host, path) = if let Some((_, rest)) = url.split_once("://") {
            rest.split_once('/')?
        } else {
            url.split_once(':')?
        };
        let host = host.rsplit('@').next()?;
        let path = path
            .trim_start_matches('/')
            .trim_end_matches('/')
            .trim_end_matches(".git");
        (!host.is_empty() && !host.contains('/') && !path.is_empty())
            .then(|| format!("{host}/{path}"))
    }))
}
