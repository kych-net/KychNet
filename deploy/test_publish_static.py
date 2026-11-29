import importlib.util
import os
from pathlib import Path
import stat
import tempfile
import unittest
from unittest import mock
import uuid
from types import SimpleNamespace


SCRIPT = Path(__file__).with_name("publish-static.py")
SPEC = importlib.util.spec_from_file_location("publish_static", SCRIPT)
publish_static = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(publish_static)


class PublishStaticTests(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory()
        self.addCleanup(self.temporary.cleanup)
        self.opt = Path(self.temporary.name).resolve() / "opt"
        self.releases = self.opt / "kych-releases"
        self.releases.mkdir(parents=True)
        self.original_stat = Path.stat
        self.target = self.opt / "kych-admin"
        self.release = self.releases / "admin-test"
        self.target.mkdir()
        self.release.mkdir()
        (self.target / "index.html").write_text("old")
        (self.release / "index.html").write_text("new")
        (self.release / "assets").mkdir()
        (self.release / "assets" / "app.js").write_text("asset")

    def root_stat(self, path, *args, **kwargs):
        if path == self.opt:
            return SimpleNamespace(st_uid=0, st_mode=stat.S_IFDIR | 0o755)
        if path == self.releases:
            return SimpleNamespace(st_uid=0, st_mode=stat.S_IFDIR | stat.S_ISVTX | 0o777)
        return self.original_stat(path, *args, **kwargs)

    def test_snapshot_rejects_symlinks(self):
        secret = Path(self.temporary.name) / "secret"
        secret.write_text("secret")
        (self.release / "leak").symlink_to(secret)
        snapshot = Path(self.temporary.name) / "snapshot"
        snapshot.mkdir()

        with self.assertRaisesRegex(RuntimeError, "特殊文件"):
            publish_static.copy_snapshot(self.release, snapshot)

        self.assertFalse((snapshot / "leak").exists())

    def test_snapshot_normalizes_permissions_under_restrictive_umask(self):
        snapshot = Path(self.temporary.name) / "snapshot"
        snapshot.mkdir(mode=0o700)
        previous_umask = os.umask(0o077)
        try:
            publish_static.copy_snapshot(self.release, snapshot)
        finally:
            os.umask(previous_umask)

        self.assertEqual(stat.S_IMODE(snapshot.stat().st_mode), 0o700)
        self.assertEqual(stat.S_IMODE((snapshot / "assets").stat().st_mode), 0o755)
        self.assertEqual(stat.S_IMODE((snapshot / "index.html").stat().st_mode), 0o644)

    @unittest.skipUnless(os.geteuid() == 0, "root ownership check requires root")
    def test_snapshot_is_owned_by_root(self):
        snapshot = Path(self.temporary.name) / "snapshot"
        snapshot.mkdir()
        for path in [self.release, *self.release.rglob("*")]:
            os.chown(path, 65534, 65534)

        publish_static.copy_snapshot(self.release, snapshot, owner=0)

        for path in [snapshot, *snapshot.rglob("*")]:
            self.assertEqual(path.lstat().st_uid, 0, str(path))

    def test_publish_exchanges_root_snapshot_instead_of_writable_release(self):
        exchanged = []
        ownership = []

        def exchange(first, second):
            exchanged.append((first, second))
            spare = first.with_name(f".exchange-{uuid.uuid4().hex}")
            os.rename(first, spare)
            os.rename(second, first)
            os.rename(spare, second)

        with (
            mock.patch.object(publish_static, "OPT_ROOT", self.opt),
            mock.patch.object(publish_static, "RELEASE_ROOT", self.releases),
            mock.patch.object(Path, "stat", autospec=True, side_effect=self.root_stat),
            mock.patch.object(publish_static.os, "geteuid", return_value=0),
            mock.patch.object(publish_static.os, "fchown", side_effect=lambda fd, uid, gid: ownership.append((uid, gid))),
            mock.patch.object(publish_static, "exchange", side_effect=exchange),
        ):
            publish_static.publish(self.target, self.release)

        self.assertEqual((self.target / "index.html").read_text(), "new")
        self.assertFalse(self.release.exists())
        self.assertEqual(len(exchanged), 1)
        self.assertEqual(exchanged[0][0], self.target)
        self.assertEqual(exchanged[0][1].parent, self.releases)
        self.assertTrue(exchanged[0][1].name.startswith(".publish-"))
        self.assertTrue(ownership)
        self.assertTrue(all(owner == (0, 0) for owner in ownership))
        self.assertEqual(stat.S_IMODE(self.target.stat().st_mode), 0o755)
        self.assertEqual(list(self.releases.glob(".publish-*")), [])

    def test_failed_post_exchange_verification_rolls_back(self):
        def exchange(first, second):
            spare = first.with_name(f".exchange-{uuid.uuid4().hex}")
            os.rename(first, spare)
            os.rename(second, first)
            os.rename(spare, second)

        with (
            mock.patch.object(publish_static, "OPT_ROOT", self.opt),
            mock.patch.object(publish_static, "RELEASE_ROOT", self.releases),
            mock.patch.object(Path, "stat", autospec=True, side_effect=self.root_stat),
            mock.patch.object(publish_static.os, "geteuid", return_value=0),
            mock.patch.object(publish_static.os, "fchown"),
            mock.patch.object(publish_static, "exchange", side_effect=exchange),
            mock.patch.object(
                publish_static,
                "tree_manifest",
                side_effect=[{"index.html": "expected"}, {"index.html": "different"}],
            ),
        ):
            with self.assertRaisesRegex(RuntimeError, "产物校验失败"):
                publish_static.publish(self.target, self.release)

        self.assertEqual((self.target / "index.html").read_text(), "old")
        self.assertTrue(self.release.exists())
        self.assertEqual(list(self.releases.glob(".publish-*")), [])


if __name__ == "__main__":
    unittest.main()
