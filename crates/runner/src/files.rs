//! The files of a conversation on this computer. What the person sends is put in the folder of the job, in a folder of
//! its own that git does not see; what the agent hands over is read from there or from its temporary folder. The job
//! writes in both, so each is reached one name at a time and no link is followed.

use serde::{Deserialize, Serialize};
use std::{
    fs::File,
    io::{self, Read, Write},
    path::{Component, Path, PathBuf},
};
use uuid::Uuid;
use vera_omp::{Handed, Picture};
use vera_protocol::{FileRef, LARGEST_FILE, Media};

/// The folder of a job where what the person sent is put.
const FOLDER: &str = "vera-files";

/// A file of the person's that came with their words.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub(crate) struct Attached {
    id: Uuid,
    /// Cleaned here again: what is written to a disk is this computer's to check.
    name: String,
    media: Media,
    bytes: u64,
}

impl Attached {
    pub(crate) fn of(file: &FileRef) -> Self {
        Self {
            id: file.id.0,
            name: vera_domain::files::name(&file.name, file.media),
            media: file.media,
            bytes: file.bytes,
        }
    }

    pub(crate) fn id(&self) -> Uuid {
        self.id
    }

    /// The folder of its own it has in [`FOLDER`], so that two of one name stand beside each other. The end of the id,
    /// where ids made in the same moment differ.
    fn shelf(&self) -> String {
        let all = self.id.simple().to_string();
        all[all.len() - 12..].to_owned()
    }

    /// Where it is put, from the folder of the job.
    fn place(&self) -> [String; 3] {
        [FOLDER.into(), self.shelf(), self.name.clone()]
    }

    fn size(&self) -> String {
        match self.bytes {
            b if b < 1024 => format!("{b} bytes"),
            b if b < 1024 * 1024 => format!("{} KB", b.div_ceil(1024)),
            b => format!("{:.1} MB", b as f64 / (1024.0 * 1024.0)),
        }
    }

    /// What the model is shown, when it is a picture.
    pub(crate) fn picture(&self, folder: &Path) -> Option<Picture> {
        self.media.is_picture().then(|| Picture {
            path: self
                .place()
                .iter()
                .fold(folder.to_owned(), |at, part| at.join(part)),
            mime: self.media.mime(),
        })
    }
}

/// The words of a message as the agent is given them: what the person wrote, and where what came with it was put.
pub(crate) fn noted(text: &str, files: &[Attached]) -> String {
    if files.is_empty() {
        return text.to_owned();
    }
    let list: String = files
        .iter()
        .map(|file| {
            let kind = match file.media {
                Media::Pdf => "PDF, ",
                media if media.is_picture() => "picture, ",
                _ => "",
            };
            format!("{} ({kind}{})\n", file.place().join("/"), file.size())
        })
        .collect();
    let note = format!("<attached-files>\n{list}</attached-files>");
    if text.is_empty() {
        note
    } else {
        format!("{text}\n\n{note}")
    }
}

/// Opens the folder a job works in from the whole of what it works in, one level at a time: a job that was chosen a
/// part of a copy can put a link where a folder above its own was, and opening that by its path would follow it out.
fn within(root: &Path, folder: &Path) -> io::Result<sys::Folder> {
    let outside = || io::Error::other("not a folder of the job");
    let mut at = sys::root(root)?;
    for part in folder
        .strip_prefix(root)
        .map_err(|_| outside())?
        .components()
    {
        let Component::Normal(part) = part else {
            return Err(outside());
        };
        at = sys::open_folder(&at, part.to_str().ok_or_else(outside)?)?;
    }
    Ok(at)
}

/// Puts a file in the folder of a job, unless it is there: what the agent did with it since is left as it is. The path
/// it has now.
pub(crate) fn lay(root: &Path, folder: &Path, file: &Attached, from: &Path) -> io::Result<PathBuf> {
    let [top, shelf, name] = file.place();
    let content = std::fs::read(from)?;
    let top_folder = sys::folder(&within(root, folder)?, &top)?;
    // Nothing of this folder is ever committed with the work of the job.
    sys::create(&top_folder, ".gitignore", b"*\n")?;
    let shelf_folder = sys::folder(&top_folder, &shelf)?;
    sys::create(&shelf_folder, &name, &content)?;
    Ok(folder.join(top).join(shelf).join(name))
}

/// Takes away a file that was laid, and the folders it leaves empty. Only what is still there under those names.
pub(crate) fn lift(root: &Path, laid: &Path) {
    let Some((folder, file)) = split(laid) else {
        return;
    };
    let [top, shelf, name] = file;
    let lift = || -> io::Result<()> {
        let root = within(root, &folder)?;
        let top_folder = sys::open_folder(&root, &top)?;
        let shelf_folder = sys::open_folder(&top_folder, &shelf)?;
        sys::remove(&shelf_folder, &name)?;
        // Left when something else is in it.
        let _ = sys::remove_folder(&top_folder, &shelf);
        if sys::only(&top_folder, ".gitignore") {
            sys::remove(&top_folder, ".gitignore")?;
            sys::remove_folder(&root, &top)?;
        }
        Ok(())
    };
    if let Err(error) = lift()
        && error.kind() != io::ErrorKind::NotFound
    {
        tracing::warn!("a file sent to a job could not be taken away: {error}");
    }
}

/// The folder of the job and the three names under it of a path [`lay`] gave.
fn split(laid: &Path) -> Option<(PathBuf, [String; 3])> {
    let mut at = laid.to_owned();
    let mut names = Vec::new();
    for _ in 0..3 {
        names.push(at.file_name()?.to_str()?.to_owned());
        at.pop();
    }
    names.reverse();
    let names: [String; 3] = names.try_into().ok()?;
    (names[0] == FOLDER).then_some((at, names))
}

/// The name and content of a file the agent says it made, when `path` is one of `roots`: each the path the session
/// knows a folder of the job by, and the folder itself. Nothing reached through a link, nothing with another name
/// elsewhere, which could be a file the job may not read.
pub(crate) fn handed(path: &str, roots: &[(&Path, &Path)]) -> Result<(String, Vec<u8>), Handed> {
    let path = Path::new(path);
    let (within, folder) = roots
        .iter()
        .find_map(|(seen, folder)| Some((path.strip_prefix(seen).ok()?, *folder)))
        .ok_or(Handed::Outside)?;
    let mut parts = Vec::new();
    for part in within.components() {
        match part {
            Component::Normal(part) => parts.push(part.to_str().ok_or(Handed::NotAFile)?),
            _ => return Err(Handed::Outside),
        }
    }
    let name = parts.pop().ok_or(Handed::NotAFile)?;
    let refused = |error: io::Error| match error.kind() {
        io::ErrorKind::NotFound => Handed::NotAFile,
        _ => Handed::Outside,
    };
    let mut at = sys::root(folder).map_err(refused)?;
    for part in parts {
        at = sys::open_folder(&at, part).map_err(refused)?;
    }
    let file = sys::open(&at, name).map_err(refused)?;
    let found = file.metadata().map_err(refused)?;
    if !found.is_file() {
        return Err(Handed::NotAFile);
    }
    if sys::linked(&found) {
        return Err(Handed::Outside);
    }
    if found.len() > LARGEST_FILE {
        return Err(Handed::TooLarge);
    }
    let mut content = Vec::with_capacity(usize::try_from(found.len()).unwrap_or_default());
    // It may grow while it is read.
    file.take(LARGEST_FILE + 1)
        .read_to_end(&mut content)
        .map_err(refused)?;
    if content.len() as u64 > LARGEST_FILE {
        return Err(Handed::TooLarge);
    }
    Ok((name.to_owned(), content))
}

#[cfg(unix)]
mod sys {
    use super::{File, Write, io};
    use rustix::fs::{AtFlags, Mode, OFlags, openat};
    use std::{os::unix::fs::MetadataExt, path::Path};

    const FOLDERS: OFlags = OFlags::DIRECTORY
        .union(OFlags::NOFOLLOW)
        .union(OFlags::CLOEXEC);

    pub(super) type Folder = std::os::fd::OwnedFd;

    pub(super) fn root(path: &Path) -> io::Result<Folder> {
        Ok(rustix::fs::open(path, FOLDERS, Mode::empty())?)
    }

    pub(super) fn open_folder(at: &Folder, name: &str) -> io::Result<Folder> {
        Ok(openat(at, name, FOLDERS, Mode::empty())?)
    }

    /// The folder of that name, made when it is not there.
    pub(super) fn folder(at: &Folder, name: &str) -> io::Result<Folder> {
        match rustix::fs::mkdirat(at, name, Mode::from_raw_mode(0o755)) {
            Ok(()) | Err(rustix::io::Errno::EXIST) => open_folder(at, name),
            Err(error) => Err(error.into()),
        }
    }

    /// A new file with this content: one that is there stays as it is.
    pub(super) fn create(at: &Folder, name: &str, content: &[u8]) -> io::Result<()> {
        let flags = OFlags::WRONLY | OFlags::CREATE | OFlags::EXCL | OFlags::NOFOLLOW;
        match openat(
            at,
            name,
            flags | OFlags::CLOEXEC,
            Mode::from_raw_mode(0o644),
        ) {
            Ok(file) => File::from(file).write_all(content),
            Err(rustix::io::Errno::EXIST) => Ok(()),
            Err(error) => Err(error.into()),
        }
    }

    pub(super) fn open(at: &Folder, name: &str) -> io::Result<File> {
        // Without waiting: a pipe put there would hold the runner for ever.
        let flags = OFlags::RDONLY | OFlags::NOFOLLOW | OFlags::NONBLOCK | OFlags::CLOEXEC;
        Ok(openat(at, name, flags, Mode::empty())?.into())
    }

    /// Whether the file has another name somewhere.
    pub(super) fn linked(found: &std::fs::Metadata) -> bool {
        found.nlink() > 1
    }

    pub(super) fn remove(at: &Folder, name: &str) -> io::Result<()> {
        Ok(rustix::fs::unlinkat(at, name, AtFlags::empty())?)
    }

    pub(super) fn remove_folder(at: &Folder, name: &str) -> io::Result<()> {
        Ok(rustix::fs::unlinkat(at, name, AtFlags::REMOVEDIR)?)
    }

    /// Whether the folder holds this name and nothing else.
    pub(super) fn only(at: &Folder, name: &str) -> bool {
        let Ok(entries) = rustix::fs::Dir::read_from(at) else {
            return false;
        };
        entries.into_iter().all(|entry| {
            entry.is_ok_and(|entry| {
                [&b"."[..], b"..", name.as_bytes()].contains(&entry.file_name().to_bytes())
            })
        })
    }
}

/// A computer with no wall, where each command is the person's yes: links are looked at, not held off.
#[cfg(not(unix))]
mod sys {
    use super::{File, PathBuf, Write, io};
    use std::path::Path;

    pub(super) type Folder = PathBuf;

    fn real(path: PathBuf) -> io::Result<PathBuf> {
        if path.symlink_metadata()?.is_symlink() {
            return Err(io::Error::other("a link"));
        }
        Ok(path)
    }

    pub(super) fn root(path: &Path) -> io::Result<Folder> {
        real(path.to_owned())
    }

    pub(super) fn open_folder(at: &Folder, name: &str) -> io::Result<Folder> {
        real(at.join(name))
    }

    pub(super) fn folder(at: &Folder, name: &str) -> io::Result<Folder> {
        match std::fs::create_dir(at.join(name)) {
            Err(error) if error.kind() != io::ErrorKind::AlreadyExists => Err(error),
            _ => open_folder(at, name),
        }
    }

    pub(super) fn create(at: &Folder, name: &str, content: &[u8]) -> io::Result<()> {
        match File::create_new(at.join(name)) {
            Ok(mut file) => file.write_all(content),
            Err(error) if error.kind() == io::ErrorKind::AlreadyExists => Ok(()),
            Err(error) => Err(error),
        }
    }

    pub(super) fn open(at: &Folder, name: &str) -> io::Result<File> {
        File::open(real(at.join(name))?)
    }

    pub(super) fn linked(_: &std::fs::Metadata) -> bool {
        false
    }

    pub(super) fn remove(at: &Folder, name: &str) -> io::Result<()> {
        std::fs::remove_file(at.join(name))
    }

    pub(super) fn remove_folder(at: &Folder, name: &str) -> io::Result<()> {
        std::fs::remove_dir(at.join(name))
    }

    pub(super) fn only(at: &Folder, name: &str) -> bool {
        std::fs::read_dir(at).is_ok_and(|entries| entries.flatten().all(|e| e.file_name() == name))
    }
}

#[cfg(all(test, unix))]
#[allow(clippy::unwrap_used)]
mod tests {
    use super::*;
    use std::os::unix::fs::symlink;

    fn folder() -> PathBuf {
        let root = std::env::temp_dir().join(format!("vera-files-{}", Uuid::new_v4()));
        std::fs::create_dir_all(&root).unwrap();
        root.canonicalize().unwrap()
    }

    fn attached(name: &str) -> Attached {
        Attached {
            id: Uuid::now_v7(),
            name: name.into(),
            media: Media::Other,
            bytes: 5,
        }
    }

    #[test]
    fn a_file_is_laid_in_the_job_once_and_taken_away_with_nothing_else() {
        let (root, job) = (folder(), folder());
        let from = root.join("sent");
        std::fs::write(&from, "ciao!").unwrap();
        let file = attached("note.txt");
        let laid = lay(&job, &job, &file, &from).unwrap();
        assert_eq!(std::fs::read_to_string(&laid).unwrap(), "ciao!");
        assert_eq!(
            std::fs::read_to_string(job.join(FOLDER).join(".gitignore")).unwrap(),
            "*\n"
        );
        // The agent's changes stay.
        std::fs::write(&laid, "changed").unwrap();
        lay(&job, &job, &file, &from).unwrap();
        assert_eq!(std::fs::read_to_string(&laid).unwrap(), "changed");
        lift(&job, &laid);
        assert!(!job.join(FOLDER).exists() && job.exists());
        std::fs::remove_dir_all(root).unwrap();
        std::fs::remove_dir_all(job).unwrap();
    }

    #[test]
    fn a_link_put_in_the_way_is_not_followed() {
        let (root, job, outside) = (folder(), folder(), folder());
        let from = root.join("sent");
        std::fs::write(&from, "ciao!").unwrap();
        symlink(&outside, job.join(FOLDER)).unwrap();
        assert!(lay(&job, &job, &attached("note.txt"), &from).is_err());
        assert_eq!(std::fs::read_dir(&outside).unwrap().count(), 0);
        for made in [root, job, outside] {
            std::fs::remove_dir_all(made).unwrap();
        }
    }

    #[test]
    fn a_link_above_the_part_of_a_copy_a_job_was_chosen_leads_nowhere() {
        let (root, copy, outside) = (folder(), folder(), folder());
        let from = root.join("sent");
        std::fs::write(&from, "ciao!").unwrap();
        let part = copy.join("apps").join("app");
        std::fs::create_dir_all(&part).unwrap();
        let file = attached("note.txt");
        let laid = lay(&copy, &part, &file, &from).unwrap();
        // The job puts a link where the folder above its own was, to a place that has the same names.
        std::fs::create_dir_all(outside.join("app")).unwrap();
        std::fs::write(outside.join("app").join("secret"), "key").unwrap();
        let theirs = outside.join("app").join(FOLDER).join(file.shelf());
        std::fs::create_dir_all(&theirs).unwrap();
        std::fs::write(theirs.join("note.txt"), "theirs").unwrap();
        std::fs::remove_dir_all(copy.join("apps")).unwrap();
        symlink(&outside, copy.join("apps")).unwrap();

        let roots = [(copy.as_path(), copy.as_path())];
        let secret = part.join("secret");
        assert_eq!(
            handed(secret.to_str().unwrap(), &roots),
            Err(Handed::Outside)
        );
        assert!(lay(&copy, &part, &attached("other.txt"), &from).is_err());
        lift(&copy, &laid);
        assert_eq!(
            std::fs::read_to_string(theirs.join("note.txt")).unwrap(),
            "theirs"
        );
        assert_eq!(
            std::fs::read_dir(outside.join("app").join(FOLDER))
                .unwrap()
                .count(),
            1
        );
        for made in [root, copy, outside] {
            std::fs::remove_dir_all(made).unwrap();
        }
    }

    #[test]
    fn only_a_file_of_the_job_is_handed_over() {
        let (job, outside) = (folder(), folder());
        std::fs::write(outside.join("secret"), "key").unwrap();
        std::fs::write(job.join("report.pdf"), "%PDF-").unwrap();
        symlink(outside.join("secret"), job.join("link")).unwrap();
        symlink(&outside, job.join("way")).unwrap();
        std::fs::hard_link(outside.join("secret"), job.join("twin")).unwrap();
        let roots = [(job.as_path(), job.as_path())];
        let give = |path: PathBuf| handed(path.to_str().unwrap(), &roots);
        assert_eq!(
            give(job.join("report.pdf")),
            Ok(("report.pdf".into(), b"%PDF-".to_vec()))
        );
        for path in ["link", "way/secret", "twin", "../secret"] {
            assert_eq!(give(job.join(path)), Err(Handed::Outside), "{path}");
        }
        assert_eq!(give(outside.join("secret")), Err(Handed::Outside));
        assert_eq!(give(job.join("missing")), Err(Handed::NotAFile));
        assert_eq!(give(job.clone()), Err(Handed::NotAFile));
        std::fs::remove_dir_all(job).unwrap();
        std::fs::remove_dir_all(outside).unwrap();
    }
}
