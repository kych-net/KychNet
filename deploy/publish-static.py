#!/usr/bin/env python3
import ctypes
import hashlib
import os
from pathlib import Path
import shutil
import stat
import sys

RELEASE_ROOT = Path("/opt/kych-releases")
RENAME_EXCHANGE = 2
AT_FDCWD = -100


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
    descriptor = os.open(path, os.O_RDONLY | os.O_DIRECTORY)
    try:
        os.fsync(descriptor)
    finally:
        os.close(descriptor)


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
    if target.is_symlink() or release.is_symlink():
        raise RuntimeError("发布目标与暂存目录不能是符号链接")
    if not target.is_dir() or not release.is_dir():
        raise RuntimeError("发布目标与暂存目录必须已存在")
    if target.parent.resolve() != Path("/opt") or release.parent.resolve() != RELEASE_ROOT:
        raise RuntimeError("发布目标必须位于 /opt，暂存目录必须位于 /opt/kych-releases")
    release_parent = RELEASE_ROOT.stat()
    if release_parent.st_uid != 0 or (
        release_parent.st_mode & 0o022 and not release_parent.st_mode & stat.S_ISVTX
    ):
        raise RuntimeError("暂存区必须由 root 所有，且可写时必须设置 sticky 位")
    if target.stat().st_dev != release.stat().st_dev:
        raise RuntimeError("发布目标与暂存目录不在同一文件系统")
    if not (release / "index.html").is_file() or not (release / "assets").is_dir():
        raise RuntimeError("暂存产物缺少 index.html 或 assets/")

    expected = tree_manifest(release)
    fsync_directory(release.parent)
    fsync_directory(target.parent)
    exchange(target, release)
    try:
        if tree_manifest(target) != expected:
            raise RuntimeError("原子交换后的产物校验失败")
        fsync_directory(target.parent)
        fsync_directory(release.parent)
    except BaseException:
        try:
            exchange(target, release)
        except BaseException as rollback_error:
            raise RuntimeError(f"发布校验失败且自动回滚失败: {rollback_error}")
        raise

    try:
        shutil.rmtree(release)
    except OSError as error:
        print(f"警告：新版本已发布，但旧版本暂存目录清理失败: {error}", file=sys.stderr)


if __name__ == "__main__":
    if len(sys.argv) != 3:
        raise SystemExit("用法: publish-static.py <目标目录> <暂存目录>")
    publish(Path(sys.argv[1]).absolute(), Path(sys.argv[2]).absolute())
