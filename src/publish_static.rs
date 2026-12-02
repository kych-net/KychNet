#![cfg(target_os = "linux")]

use anyhow::{bail, Context, Result};
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;
use std::ffi::{CStr, CString, OsStr};
use std::fs::{File, OpenOptions};
use std::io::{self, BufRead, Read};
use std::os::fd::{AsRawFd, FromRawFd};
use std::os::unix::ffi::OsStrExt;
use std::os::unix::fs::{MetadataExt, OpenOptionsExt, PermissionsExt};
use std::path::{Path, PathBuf};
use uuid::Uuid;

const DIRECTORY_FLAGS: libc::c_int =
    libc::O_RDONLY | libc::O_DIRECTORY | libc::O_NOFOLLOW | libc::O_CLOEXEC;
const MAX_STDIN_BYTES: u64 = 4096;
const MAX_BACKUP_FILENAME_BYTES: usize = 160;

pub(crate) fn publish() -> Result<()> {
    if unsafe { libc::geteuid() } != 0 {
        bail!("原子发布必须由 root 执行");
    }
    let stdin = io::stdin();
    let (target, release) = read_publish_request(&mut stdin.lock())?;
    publish_at(
        PathBuf::from(target),
        PathBuf::from(release),
        Path::new("/opt"),
        Path::new("/opt/kych-releases"),
        Some(0),
    )
}

fn read_publish_request(reader: &mut impl BufRead) -> Result<(String, String)> {
    let target = read_request_line(reader, "发布目标")?;
    let release = read_request_line(reader, "暂存目录")?;
    let mut extra = String::new();
    if reader.take(MAX_STDIN_BYTES).read_line(&mut extra)? != 0 {
        bail!("发布请求只接受目标和暂存目录两行");
    }
    Ok((target, release))
}

fn read_request_line(reader: &mut impl BufRead, label: &str) -> Result<String> {
    let mut line = String::new();
    let read = reader.take(MAX_STDIN_BYTES).read_line(&mut line)?;
    if read == 0 {
        bail!("{label}不能为空");
    }
    let value = line.strip_suffix('\n').unwrap_or(&line);
    let value = value.strip_suffix('\r').unwrap_or(value);
    if value.is_empty() || value.chars().any(char::is_control) {
        bail!("{label}不合法");
    }
    Ok(value.to_string())
}

fn publish_at(
    target: PathBuf,
    release: PathBuf,
    opt_root: &Path,
    release_root: &Path,
    owner: Option<u32>,
) -> Result<()> {
    validate_target_and_release(&target, &release, opt_root, release_root)?;
    let target_metadata = std::fs::symlink_metadata(&target)?;
    let release_metadata = std::fs::symlink_metadata(&release)?;
    if target_metadata.is_symlink()
        || release_metadata.is_symlink()
        || !target_metadata.is_dir()
        || !release_metadata.is_dir()
    {
        bail!("发布目标与暂存目录必须是不含符号链接的普通目录");
    }
    if target_metadata.dev() != release_metadata.dev() {
        bail!("发布目标与暂存目录不在同一文件系统");
    }
    validate_root_directory(opt_root, false)?;
    validate_root_directory(release_root, true)?;
    publish_snapshot(&target, &release, release_root, owner)
}

fn validate_target_and_release(
    target: &Path,
    release: &Path,
    opt_root: &Path,
    release_root: &Path,
) -> Result<()> {
    if target.parent() != Some(opt_root) || release.parent() != Some(release_root) {
        bail!("发布目标必须位于 /opt，暂存目录必须位于 /opt/kych-releases");
    }
    if target != opt_root.join("kych-admin") {
        bail!("发布目标不在授权范围");
    }
    let prefix = "admin-";
    let name = release
        .file_name()
        .and_then(OsStr::to_str)
        .context("暂存目录名不是 UTF-8")?;
    if !name.starts_with(prefix)
        || !name
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.'))
    {
        bail!("暂存目录不在授权范围");
    }
    Ok(())
}

fn validate_root_directory(path: &Path, allow_sticky_write: bool) -> Result<()> {
    let metadata = std::fs::symlink_metadata(path)?;
    if metadata.is_symlink() || !metadata.is_dir() || metadata.uid() != 0 {
        bail!("{} 必须由 root 所有且不能是符号链接", path.display());
    }
    let writable = metadata.mode() & 0o022 != 0;
    if writable && !(allow_sticky_write && metadata.mode() & libc::S_ISVTX != 0) {
        bail!("{} 禁止非 root 写入", path.display());
    }
    Ok(())
}

fn publish_snapshot(
    target: &Path,
    release: &Path,
    release_root: &Path,
    owner: Option<u32>,
) -> Result<()> {
    let staging = release_root.join(format!(".publish-{}", Uuid::new_v4()));
    std::fs::create_dir(&staging)?;
    set_permissions(&staging, 0o700)?;

    let mut exchanged = false;
    let result = (|| {
        copy_snapshot(release, &staging, owner)?;
        set_permissions(&staging, 0o755)?;
        require_frontend_files(&staging)?;
        let expected = tree_manifest(&staging)?;
        fsync_directory(release_root)?;
        let target_parent = target.parent().context("发布目标没有父目录")?;
        fsync_directory(target_parent)?;
        exchange_directories(target, &staging)?;
        exchanged = true;
        if tree_manifest(target)? != expected {
            bail!("原子交换后的产物校验失败");
        }
        fsync_directory(target_parent)?;
        fsync_directory(release_root)?;
        Ok(())
    })();

    if result.is_err() && exchanged {
        if let Err(error) = exchange_directories(target, &staging) {
            return Err(error).context("发布校验失败且自动回滚失败");
        }
    }
    if let Err(error) = std::fs::remove_dir_all(&staging) {
        if error.kind() != io::ErrorKind::NotFound {
            eprintln!("警告：发布临时目录清理失败：{error}");
        }
    }
    result?;
    if let Err(error) = std::fs::remove_dir_all(release) {
        eprintln!("警告：新版本已发布，但暂存目录清理失败：{error}");
    }
    Ok(())
}

fn require_frontend_files(root: &Path) -> Result<()> {
    let index = std::fs::symlink_metadata(root.join("index.html"))?;
    let assets = std::fs::symlink_metadata(root.join("assets"))?;
    if index.is_symlink() || !index.is_file() || assets.is_symlink() || !assets.is_dir() {
        bail!("暂存产物缺少 index.html 或 assets/");
    }
    Ok(())
}

fn copy_snapshot(source: &Path, destination: &Path, owner: Option<u32>) -> Result<()> {
    let source = open_directory(source)?;
    let destination = open_directory(destination)?;
    copy_directory(&source, &destination, owner)?;
    destination.sync_all()?;
    Ok(())
}

fn copy_directory(source: &File, destination: &File, owner: Option<u32>) -> Result<()> {
    for entry in DirectoryEntries::new(source)? {
        let name = entry?;
        let c_name = c_string(&name)?;
        let mut stat = unsafe { std::mem::zeroed::<libc::stat>() };
        let code = unsafe {
            libc::fstatat(
                source.as_raw_fd(),
                c_name.as_ptr(),
                &mut stat,
                libc::AT_SYMLINK_NOFOLLOW,
            )
        };
        if code != 0 {
            return Err(io::Error::last_os_error())
                .with_context(|| format!("读取发布目录条目失败：{}", Path::new(&name).display()));
        }
        match stat.st_mode & libc::S_IFMT {
            libc::S_IFDIR => {
                let code =
                    unsafe { libc::mkdirat(destination.as_raw_fd(), c_name.as_ptr(), 0o755) };
                if code != 0 {
                    return Err(io::Error::last_os_error()).with_context(|| {
                        format!("创建发布目录失败：{}", Path::new(&name).display())
                    });
                }
                let child_source = open_at(source.as_raw_fd(), &name, DIRECTORY_FLAGS, 0)?;
                let child_destination =
                    open_at(destination.as_raw_fd(), &name, DIRECTORY_FLAGS, 0)?;
                set_owner_and_mode(&child_destination, owner, 0o755)?;
                copy_directory(&child_source, &child_destination, owner)?;
                child_destination.sync_all()?;
            }
            libc::S_IFREG => {
                let mut input = open_at(
                    source.as_raw_fd(),
                    &name,
                    libc::O_RDONLY | libc::O_NONBLOCK | libc::O_NOFOLLOW | libc::O_CLOEXEC,
                    0,
                )?;
                let mut input_stat = unsafe { std::mem::zeroed::<libc::stat>() };
                if unsafe { libc::fstat(input.as_raw_fd(), &mut input_stat) } != 0
                    || input_stat.st_mode & libc::S_IFMT != libc::S_IFREG
                {
                    bail!("发布目录包含特殊文件：{}", Path::new(&name).display());
                }
                let mut output = open_at(
                    destination.as_raw_fd(),
                    &name,
                    libc::O_WRONLY
                        | libc::O_CREAT
                        | libc::O_EXCL
                        | libc::O_NOFOLLOW
                        | libc::O_CLOEXEC,
                    0o644,
                )?;
                set_owner_and_mode(&output, owner, 0o644)?;
                io::copy(&mut input, &mut output)?;
                output.sync_all()?;
            }
            _ => bail!("发布目录包含特殊文件：{}", Path::new(&name).display()),
        }
    }
    Ok(())
}

fn set_owner_and_mode(file: &File, owner: Option<u32>, mode: u32) -> Result<()> {
    if let Some(owner) = owner {
        let code = unsafe { libc::fchown(file.as_raw_fd(), owner, owner) };
        if code != 0 {
            return Err(io::Error::last_os_error()).context("设置发布文件属主失败");
        }
    }
    let code = unsafe { libc::fchmod(file.as_raw_fd(), mode) };
    if code != 0 {
        return Err(io::Error::last_os_error()).context("设置发布文件权限失败");
    }
    Ok(())
}

fn tree_manifest(root: &Path) -> Result<BTreeMap<String, String>> {
    let mut manifest = BTreeMap::new();
    visit_manifest(root, root, &mut manifest)?;
    Ok(manifest)
}

fn visit_manifest(
    root: &Path,
    directory: &Path,
    manifest: &mut BTreeMap<String, String>,
) -> Result<()> {
    for entry in std::fs::read_dir(directory)? {
        let entry = entry?;
        let path = entry.path();
        let metadata = std::fs::symlink_metadata(&path)?;
        if metadata.is_symlink() {
            bail!("发布目录包含符号链接：{}", path.display());
        }
        if metadata.is_dir() {
            visit_manifest(root, &path, manifest)?;
        } else if metadata.is_file() {
            let relative = path
                .strip_prefix(root)?
                .to_str()
                .context("发布路径不是 UTF-8")?
                .to_string();
            let mut input = OpenOptions::new()
                .read(true)
                .custom_flags(libc::O_NOFOLLOW | libc::O_CLOEXEC)
                .open(&path)?;
            let mut hash = Sha256::new();
            let mut buffer = [0u8; 64 * 1024];
            loop {
                let read = input.read(&mut buffer)?;
                if read == 0 {
                    break;
                }
                hash.update(&buffer[..read]);
            }
            manifest.insert(relative, hex::encode(hash.finalize()));
        } else {
            bail!("发布目录包含特殊文件：{}", path.display());
        }
    }
    Ok(())
}

fn exchange_directories(first: &Path, second: &Path) -> Result<()> {
    let first = CString::new(first.as_os_str().as_bytes())?;
    let second = CString::new(second.as_os_str().as_bytes())?;
    let code = unsafe {
        libc::renameat2(
            libc::AT_FDCWD,
            first.as_ptr(),
            libc::AT_FDCWD,
            second.as_ptr(),
            libc::RENAME_EXCHANGE,
        )
    };
    if code != 0 {
        return Err(io::Error::last_os_error()).context("原子交换发布目录失败");
    }
    Ok(())
}

fn open_directory(path: &Path) -> Result<File> {
    OpenOptions::new()
        .read(true)
        .custom_flags(DIRECTORY_FLAGS)
        .open(path)
        .with_context(|| format!("打开目录失败：{}", path.display()))
}

fn open_at(parent: libc::c_int, name: &OsStr, flags: libc::c_int, mode: u32) -> Result<File> {
    let name = c_string(name)?;
    let fd = unsafe { libc::openat(parent, name.as_ptr(), flags, mode) };
    if fd < 0 {
        return Err(io::Error::last_os_error()).with_context(|| {
            format!(
                "打开发布条目失败：{}",
                Path::new(name.to_str().unwrap_or("")).display()
            )
        });
    }
    Ok(unsafe { File::from_raw_fd(fd) })
}

fn c_string(value: &OsStr) -> Result<CString> {
    CString::new(value.as_bytes()).context("路径包含 NUL 字节")
}

fn set_permissions(path: &Path, mode: u32) -> Result<()> {
    std::fs::set_permissions(path, std::fs::Permissions::from_mode(mode))?;
    Ok(())
}

fn fsync_directory(path: &Path) -> Result<()> {
    open_directory(path)?.sync_all()?;
    Ok(())
}

struct DirectoryEntries {
    directory: *mut libc::DIR,
}

impl DirectoryEntries {
    fn new(directory: &File) -> Result<Self> {
        let fd = unsafe { libc::fcntl(directory.as_raw_fd(), libc::F_DUPFD_CLOEXEC, 3) };
        if fd < 0 {
            return Err(io::Error::last_os_error()).context("复制发布目录句柄失败");
        }
        let pointer = unsafe { libc::fdopendir(fd) };
        if pointer.is_null() {
            unsafe { libc::close(fd) };
            return Err(io::Error::last_os_error()).context("读取发布目录失败");
        }
        Ok(Self { directory: pointer })
    }
}

impl Iterator for DirectoryEntries {
    type Item = Result<std::ffi::OsString>;

    fn next(&mut self) -> Option<Self::Item> {
        unsafe {
            *libc::__errno_location() = 0;
            let entry = libc::readdir(self.directory);
            if entry.is_null() {
                let error = std::io::Error::last_os_error();
                return if error.raw_os_error() == Some(0) {
                    None
                } else {
                    Some(Err(error).context("读取发布目录失败"))
                };
            }
            let name = CStr::from_ptr((*entry).d_name.as_ptr()).to_bytes();
            if name == b"." || name == b".." {
                return self.next();
            }
            Some(Ok(std::ffi::OsStr::from_bytes(name).to_os_string()))
        }
    }
}

impl Drop for DirectoryEntries {
    fn drop(&mut self) {
        unsafe { libc::closedir(self.directory) };
    }
}

pub(crate) fn write_backup(directory: PathBuf, filename: String) -> Result<()> {
    if unsafe { libc::geteuid() } != 0 {
        bail!("备份写入必须由 root 执行");
    }
    validate_backup_filename(&filename)?;
    validate_backup_directory(&directory)?;
    let stdin = io::stdin();
    write_backup_from_reader(directory, filename, stdin.lock())
}

fn validate_backup_filename(filename: &str) -> Result<()> {
    if filename.len() > MAX_BACKUP_FILENAME_BYTES
        || !filename.starts_with("kychnet-")
        || !filename.ends_with(".tar.gz.gpg")
        || !filename
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.'))
    {
        bail!("备份文件名不在授权范围");
    }
    Ok(())
}

fn validate_backup_directory(directory: &Path) -> Result<()> {
    let metadata = std::fs::symlink_metadata(directory)?;
    if metadata.is_symlink()
        || !metadata.is_dir()
        || metadata.uid() != 0
        || metadata.mode() & 0o077 != 0
    {
        bail!("备份目录必须由 root 独占且不能是符号链接");
    }
    let mut current = std::fs::canonicalize(directory)?;
    loop {
        let metadata = std::fs::symlink_metadata(&current)?;
        if metadata.is_symlink()
            || !metadata.is_dir()
            || metadata.uid() != 0
            || metadata.mode() & 0o022 != 0
        {
            bail!("备份目录及其父目录必须由 root 所有且禁止非 root 写入");
        }
        if !current.pop() {
            break;
        }
    }
    Ok(())
}

fn write_backup_from_reader(
    directory: PathBuf,
    filename: String,
    mut reader: impl Read,
) -> Result<()> {
    validate_backup_filename(&filename)?;
    let directory_fd = open_directory(&directory)?;
    let temporary = format!(".{filename}.{}.part", Uuid::new_v4());
    let mut output = open_at(
        directory_fd.as_raw_fd(),
        OsStr::new(&temporary),
        libc::O_WRONLY | libc::O_CREAT | libc::O_EXCL | libc::O_NOFOLLOW | libc::O_CLOEXEC,
        0o600,
    )?;
    let result = (|| {
        io::copy(&mut reader, &mut output)?;
        output.sync_all()?;
        let code = unsafe {
            libc::linkat(
                directory_fd.as_raw_fd(),
                c_string(OsStr::new(&temporary))?.as_ptr(),
                directory_fd.as_raw_fd(),
                c_string(OsStr::new(&filename))?.as_ptr(),
                0,
            )
        };
        if code != 0 {
            return Err(io::Error::last_os_error()).context("发布备份文件失败");
        }
        let code = unsafe {
            libc::unlinkat(
                directory_fd.as_raw_fd(),
                c_string(OsStr::new(&temporary))?.as_ptr(),
                0,
            )
        };
        if code != 0 {
            return Err(io::Error::last_os_error()).context("清理备份临时文件失败");
        }
        directory_fd.sync_all()?;
        Ok(())
    })();
    if result.is_err() {
        unsafe {
            libc::unlinkat(
                directory_fd.as_raw_fd(),
                c_string(OsStr::new(&temporary))
                    .expect("临时文件名不含 NUL")
                    .as_ptr(),
                0,
            );
        }
    }
    result
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Cursor;

    struct TestTree(PathBuf);

    impl TestTree {
        fn new() -> Self {
            let path = std::env::temp_dir().join(format!("kychnet-publish-{}", Uuid::new_v4()));
            std::fs::create_dir(&path).unwrap();
            Self(path)
        }
    }

    impl Drop for TestTree {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn snapshot_rejects_symlinks() {
        let tree = TestTree::new();
        let source = tree.0.join("source");
        let destination = tree.0.join("destination");
        std::fs::create_dir(&source).unwrap();
        std::fs::create_dir(&destination).unwrap();
        std::fs::write(source.join("index.html"), "new").unwrap();
        std::os::unix::fs::symlink("/etc/passwd", source.join("leak")).unwrap();

        assert!(copy_snapshot(&source, &destination, None).is_err());
        assert!(!destination.join("leak").exists());
    }

    #[test]
    fn snapshot_rejects_fifo() {
        let tree = TestTree::new();
        let source = tree.0.join("source");
        let destination = tree.0.join("destination");
        std::fs::create_dir(&source).unwrap();
        std::fs::create_dir(&destination).unwrap();
        let fifo = CString::new(source.join("pipe").as_os_str().as_bytes()).unwrap();
        assert_eq!(unsafe { libc::mkfifo(fifo.as_ptr(), 0o600) }, 0);

        assert!(copy_snapshot(&source, &destination, None).is_err());
        assert!(!destination.join("pipe").exists());
    }

    #[test]
    fn publish_target_only_allows_admin() {
        let tree = TestTree::new();
        let opt_root = tree.0.join("opt");
        let releases = tree.0.join("kych-releases");
        std::fs::create_dir(&opt_root).unwrap();
        std::fs::create_dir(&releases).unwrap();

        assert!(validate_target_and_release(
            &opt_root.join("kych-admin"),
            &releases.join("admin-test"),
            &opt_root,
            &releases,
        )
        .is_ok());
        assert!(validate_target_and_release(
            &opt_root.join("kych-editor"),
            &releases.join("editor-test"),
            &opt_root,
            &releases,
        )
        .is_err());
    }

    #[test]
    fn publish_request_rejects_extra_lines() {
        let mut input = Cursor::new(b"/opt/kych-admin\n/opt/kych-releases/admin-test\nextra\n");
        assert!(read_publish_request(&mut input).is_err());

        let mut input = Cursor::new(format!(
            "/opt/kych-admin\n/opt/kych-releases/admin-test\n{}",
            "x".repeat(1024 * 1024)
        ));
        assert!(read_publish_request(&mut input).is_err());
    }

    #[test]
    fn snapshot_normalizes_permissions() {
        let tree = TestTree::new();
        let source = tree.0.join("source");
        let destination = tree.0.join("destination");
        std::fs::create_dir(&source).unwrap();
        std::fs::create_dir(source.join("assets")).unwrap();
        std::fs::create_dir(&destination).unwrap();
        std::fs::write(source.join("index.html"), "new").unwrap();
        std::fs::write(source.join("assets/app.js"), "asset").unwrap();
        std::fs::set_permissions(
            source.join("assets"),
            std::fs::Permissions::from_mode(0o700),
        )
        .unwrap();
        std::fs::set_permissions(
            source.join("index.html"),
            std::fs::Permissions::from_mode(0o600),
        )
        .unwrap();

        copy_snapshot(&source, &destination, None).unwrap();

        assert_eq!(
            std::fs::metadata(destination.join("assets"))
                .unwrap()
                .mode()
                & 0o777,
            0o755
        );
        assert_eq!(
            std::fs::metadata(destination.join("index.html"))
                .unwrap()
                .mode()
                & 0o777,
            0o644
        );
    }

    #[test]
    fn snapshot_is_owned_by_root() {
        if unsafe { libc::geteuid() } != 0 {
            return;
        }
        let tree = TestTree::new();
        let source = tree.0.join("source");
        let destination = tree.0.join("destination");
        std::fs::create_dir(&source).unwrap();
        std::fs::create_dir(&destination).unwrap();
        std::fs::write(source.join("index.html"), "new").unwrap();
        unsafe {
            libc::chown(
                CString::new(source.join("index.html").as_os_str().as_bytes())
                    .unwrap()
                    .as_ptr(),
                65534,
                65534,
            );
        }

        copy_snapshot(&source, &destination, Some(0)).unwrap();

        assert_eq!(
            std::fs::metadata(destination.join("index.html"))
                .unwrap()
                .uid(),
            0
        );
    }

    #[test]
    fn publish_exchanges_a_private_snapshot() {
        let tree = TestTree::new();
        let target = tree.0.join("kych-admin");
        let releases = tree.0.join("kych-releases");
        let release = releases.join("admin-test");
        std::fs::create_dir(&target).unwrap();
        std::fs::create_dir(&releases).unwrap();
        std::fs::create_dir(&release).unwrap();
        std::fs::write(target.join("index.html"), "old").unwrap();
        std::fs::write(release.join("index.html"), "new").unwrap();
        std::fs::create_dir(release.join("assets")).unwrap();
        std::fs::write(release.join("assets/app.js"), "asset").unwrap();

        publish_snapshot(&target, &release, &releases, None).unwrap();

        assert_eq!(
            std::fs::read_to_string(target.join("index.html")).unwrap(),
            "new"
        );
        assert!(!release.exists());
        assert_eq!(std::fs::metadata(&target).unwrap().mode() & 0o777, 0o755);
        assert!(std::fs::read_dir(&releases).unwrap().all(|entry| !entry
            .unwrap()
            .file_name()
            .to_string_lossy()
            .starts_with(".publish-")));
    }

    #[test]
    fn backup_writer_installs_a_private_file() {
        if unsafe { libc::geteuid() } != 0 {
            return;
        }
        let tree = TestTree::new();
        std::fs::set_permissions(&tree.0, std::fs::Permissions::from_mode(0o700)).unwrap();
        let filename = "kychnet-20261129T000000Z.tar.gz.gpg".to_string();

        write_backup_from_reader(
            tree.0.clone(),
            filename.clone(),
            Cursor::new(b"encrypted backup"),
        )
        .unwrap();

        let output = tree.0.join(filename);
        assert_eq!(std::fs::read(&output).unwrap(), b"encrypted backup");
        let metadata = std::fs::metadata(output).unwrap();
        assert_eq!(metadata.uid(), 0);
        assert_eq!(metadata.mode() & 0o777, 0o600);
    }
}
