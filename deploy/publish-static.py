#!/usr/bin/env python3
import ctypes
import hashlib
import os
from pathlib import Path
import shutil
import stat
import sys
import tempfile

OPT_ROOT = Path("/opt")
RELEASE_ROOT = OPT_ROOT / "kych-releases"
RENAME_EXCHANGE = 2
AT_FDCWD = -100
DIRECTORY_FLAGS = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW


def tree_manifest(root: Path) -> dict[str, str]:
    manifest = {}
    for directory, dirs, files in os.walk(root, followlinks=False):
        for name in dirs + files:
            path = Path(directory) / name
            mode = path.lstat().st_mode
            if stat.S_ISLNK(mode) or not (stat.S_ISDIR(mode) or stat.S_ISREG(mode)):
                raise RuntimeError(f"发布目录包含特殊文件: {path}")
        for name in files:
            path = Path(directory) / name
            digest = hashlib.sha256()
            with path.open("rb") as source:
                for chunk in iter(lambda: source.read(1024 * 1024), b""):
                    digest.update(chunk)
            manifest[path.relative_to(root).as_posix()] = digest.hexdigest()
    return manifest


def fsync_directory(path: Path) -> None:
    descriptor = os.open(path, DIRECTORY_FLAGS)
    try:
        os.fsync(descriptor)
    finally:
        os.close(descriptor)


def copy_snapshot(source: Path, destination: Path, owner: int | None = None) -> None:
    source_fd = os.open(source, DIRECTORY_FLAGS)
    destination_fd = os.open(destination, DIRECTORY_FLAGS)
    try:
        copy_directory(source_fd, destination_fd, owner)
        os.fsync(destination_fd)
    finally:
        os.close(destination_fd)
        os.close(source_fd)


def copy_directory(source_fd: int, destination_fd: int, owner: int | None) -> None:
    with os.scandir(source_fd) as entries:
        for entry in entries:
            metadata = entry.stat(follow_symlinks=False)
            if stat.S_ISDIR(metadata.st_mode):
                os.mkdir(entry.name, 0o755, dir_fd=destination_fd)
                child_source = os.open(entry.name, DIRECTORY_FLAGS, dir_fd=source_fd)
                try:
                    child_destination = os.open(entry.name, DIRECTORY_FLAGS, dir_fd=destination_fd)
                    try:
                        if owner is not None:
                            os.fchown(child_destination, owner, owner)
                        os.fchmod(child_destination, 0o755)
                        copy_directory(child_source, child_destination, owner)
                        os.fsync(child_destination)
                    finally:
                        os.close(child_destination)
                finally:
                    os.close(child_source)
            elif stat.S_ISREG(metadata.st_mode):
                child_source = os.open(entry.name, os.O_RDONLY | os.O_NOFOLLOW, dir_fd=source_fd)
                try:
                    if not stat.S_ISREG(os.fstat(child_source).st_mode):
                        raise RuntimeError(f"发布目录包含特殊文件: {entry.name}")
                    child_destination = os.open(
                        entry.name,
                        os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW,
                        0o644,
                        dir_fd=destination_fd,
                    )
                    try:
                        if owner is not None:
                            os.fchown(child_destination, owner, owner)
                        os.fchmod(child_destination, 0o644)
                        with os.fdopen(child_source, "rb", closefd=False) as input_file:
                            with os.fdopen(child_destination, "wb", closefd=False) as output_file:
                                shutil.copyfileobj(input_file, output_file, 1024 * 1024)
                        os.fsync(child_destination)
                    finally:
                        os.close(child_destination)
                finally:
                    os.close(child_source)
            else:
                raise RuntimeError(f"发布目录包含特殊文件: {entry.name}")


def exchange(first: Path, second: Path) -> None:
    libc = ctypes.CDLL(None, use_errno=True)
    renameat2 = libc.renameat2
    renameat2.argtypes = [ctypes.c_int, ctypes.c_char_p, ctypes.c_int, ctypes.c_char_p, ctypes.c_uint]
    renameat2.restype = ctypes.c_int
    if renameat2(AT_FDCWD, os.fsencode(first), AT_FDCWD, os.fsencode(second), RENAME_EXCHANGE) != 0:
        error = ctypes.get_errno()
        raise OSError(error, os.strerror(error), str(first))


def publish(target: Path, release: Path) -> None:
    if os.geteuid() != 0:
        raise RuntimeError("原子发布必须由 root 执行")
    target_metadata = target.lstat()
    release_metadata = release.lstat()
    if stat.S_ISLNK(target_metadata.st_mode) or stat.S_ISLNK(release_metadata.st_mode):
        raise RuntimeError("发布目标与暂存目录不能是符号链接")
    if not stat.S_ISDIR(target_metadata.st_mode) or not stat.S_ISDIR(release_metadata.st_mode):
        raise RuntimeError("发布目标与暂存目录必须已存在")
    if target.parent.resolve() != OPT_ROOT or release.parent.resolve() != RELEASE_ROOT:
        raise RuntimeError("发布目标必须位于 /opt，暂存目录必须位于 /opt/kych-releases")
    opt_metadata = OPT_ROOT.stat()
    if opt_metadata.st_uid != 0 or opt_metadata.st_mode & 0o022:
        raise RuntimeError("/opt 必须由 root 所有且禁止非 root 写入")
    release_parent = RELEASE_ROOT.stat()
    if release_parent.st_uid != 0 or (
        release_parent.st_mode & 0o022 and not release_parent.st_mode & stat.S_ISVTX
    ):
        raise RuntimeError("暂存区必须由 root 所有，且可写时必须设置 sticky 位")
    if target_metadata.st_dev != release_metadata.st_dev:
        raise RuntimeError("发布目标与暂存目录不在同一文件系统")

    staging = Path(tempfile.mkdtemp(prefix=".publish-", dir=RELEASE_ROOT))
    stage_is_live = False
    try:
        copy_snapshot(release, staging, owner=0)
        staging_fd = os.open(staging, DIRECTORY_FLAGS)
        try:
            os.fchmod(staging_fd, 0o755)
            os.fsync(staging_fd)
        finally:
            os.close(staging_fd)
        if not (staging / "index.html").is_file() or not (staging / "assets").is_dir():
            raise RuntimeError("暂存产物缺少 index.html 或 assets/")

        expected = tree_manifest(staging)
        fsync_directory(staging.parent)
        fsync_directory(target.parent)
        exchange(target, staging)
        stage_is_live = True
        try:
            if tree_manifest(target) != expected:
                raise RuntimeError("原子交换后的产物校验失败")
            fsync_directory(target.parent)
            fsync_directory(staging.parent)
            stage_is_live = False
        except BaseException:
            try:
                exchange(target, staging)
                stage_is_live = False
            except BaseException as rollback_error:
                raise RuntimeError(f"发布校验失败且自动回滚失败: {rollback_error}")
            raise
    finally:
        if not stage_is_live:
            try:
                shutil.rmtree(staging)
            except FileNotFoundError:
                pass
            except OSError as error:
                print(f"警告：发布临时目录清理失败: {error}", file=sys.stderr)

    try:
        shutil.rmtree(release)
    except OSError as error:
        print(f"警告：新版本已发布，但旧版本暂存目录清理失败: {error}", file=sys.stderr)


if __name__ == "__main__":
    if len(sys.argv) != 3:
        raise SystemExit("用法: publish-static.py <目标目录> <暂存目录>")
    publish(Path(sys.argv[1]).absolute(), Path(sys.argv[2]).absolute())
