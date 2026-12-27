"""Windows, Python 3.11+. Explicit offline operation only. No default library and no deletion.
python recover_muse.py ABSOLUTE_LIBRARY [scan | isolate TOKEN | restore TOKEN]
"""
import argparse
import ctypes
import hashlib
import json
import os
import re
import shutil
import sqlite3
import stat
import tempfile
import time
from contextlib import ExitStack, closing, contextmanager
from pathlib import Path

GRACE = 900
ID = r"[A-Za-z0-9_-]{16}"
RECEIPT = re.compile(r"\.muse-import-(" + ID + r")\.jsonl")
TOKEN = re.compile(r"(" + ID + ")-[0-9a-f]{64}")
EXT = (".jpg", ".png", ".gif", ".webp", ".mp4", ".mov", ".webm")


def _check(path, *, directory=False, idle=False):
    s = path.lstat()
    if (not s.st_ino or getattr(s, "st_file_attributes", 0) & 0x400 or
            not (stat.S_ISDIR(s.st_mode) if directory else stat.S_ISREG(s.st_mode) and s.st_nlink == 1)):
        raise ValueError("无法确认归属，拒绝链接、重定向和未知文件类型")
    if idle and s.st_mtime > time.time() - GRACE:
        raise ValueError("文件仍可能处于使用中")
    # libuv reports the low DWORD of the NTFS volume serial.
    return f"{s.st_dev & 0xffffffff}:{s.st_ino}"


def _exclusive(path):
    import msvcrt
    _check(path)
    api = ctypes.WinDLL("kernel32", use_last_error=True)
    api.CreateFileW.restype = ctypes.c_void_p
    handle = api.CreateFileW(str(path), 0x80000000, 0, None, 3, 0x00200000, None)
    if handle == ctypes.c_void_p(-1).value:
        raise OSError("无法独占数据库，请完全退出 Muse 和其他占用程序")
    try:
        fd = msvcrt.open_osfhandle(handle, os.O_RDONLY | os.O_BINARY)
    except BaseException:
        api.CloseHandle(ctypes.c_void_p(handle))
        raise
    return os.fdopen(fd, "rb")


@contextmanager
def _catalog(root):
    """Keep exclusive read handles open until all moves finish. SQLite only sees a private copy."""
    if os.name != "nt" or not root.is_absolute() or str(root).startswith("\\\\") or root.resolve(strict=True) != root:
        raise ValueError("仅支持 Windows 本机未重定向的绝对路径")
    for p in [*root.parents, root, root / "cache", root / "originals", root / "thumbnails"]:
        _check(p, directory=True)
    databases = [root / name for name in ("muse.db", "muse.sqlite3") if os.path.lexists(root / name)]
    if len(databases) != 1:
        raise ValueError("必须有且仅有一份 Muse 数据库")
    db = databases[0]
    with ExitStack() as holds, tempfile.TemporaryDirectory(prefix="muse-check-") as temp:
        main = holds.enter_context(_exclusive(db))
        if os.path.lexists(str(db) + "-journal"):
            raise ValueError("数据库事务尚未恢复，请先正常启动并退出 Muse")
        snapshot = Path(temp) / "check.db"
        with snapshot.open("xb") as copy:
            shutil.copyfileobj(main, copy)
        wal = Path(str(db) + "-wal")
        if os.path.lexists(wal):
            with _exclusive(wal) as stream, Path(str(snapshot) + "-wal").open("xb") as copy:
                shutil.copyfileobj(stream, copy)
        with closing(sqlite3.connect(snapshot)) as conn:
            conn.execute("PRAGMA query_only=ON")
            if conn.execute("PRAGMA quick_check").fetchall() != [("ok",)]:
                raise ValueError("数据库完整性检查失败")
            # Include trash, legacy absolute paths and thumbnails with different asset IDs.
            refs = set()
            for key, path in conn.execute("SELECT id,path FROM assets UNION ALL SELECT id,thumbnail_path "
                                          "FROM assets UNION ALL SELECT asset_id,path FROM thumbnails"):
                refs.add(key.casefold())
                if path:
                    refs.add(Path(path).name.casefold())
        yield [_check(root, directory=True), _check(db)], refs


def _dead(pid):
    if type(pid) is not int or not 0 < pid < 2**32:
        return False
    api = ctypes.WinDLL("kernel32", use_last_error=True)
    api.OpenProcess.restype = ctypes.c_void_p
    handle = api.OpenProcess(0x100000, False, ctypes.c_ulong(pid))
    if not handle:
        return ctypes.get_last_error() == 87
    try:
        return api.WaitForSingleObject(ctypes.c_void_p(handle), 0) == 0
    finally:
        api.CloseHandle(ctypes.c_void_p(handle))


def _plan(root, catalog, key, folder=None):
    ownership, refs = catalog
    if folder is not None:
        _check(folder, directory=True)
    receipt = root / "cache" / f".muse-import-{key}.jsonl"
    _check(receipt, idle=True)
    if receipt.stat().st_size > 8192:
        raise ValueError("记录异常")
    raw = receipt.read_bytes()
    rows = raw.splitlines()
    if len(rows) not in (1, 2):
        raise ValueError("缺少记录")
    head = json.loads(rows[0])
    if (not isinstance(head, list) or len(head) != 7 or head[:3] != ["muse-import-v1", *ownership]
            or head[4] != key or head[5] not in EXT or not _dead(head[3]) or key.casefold() in refs):
        raise ValueError("归属不符、进程活跃或素材仍被引用")
    original = root / "originals" / (key + head[5])
    bucket = root / "thumbnails" / key[:2]
    if os.path.lexists(bucket):
        _check(bucket, directory=True)
    thumbs = [bucket / f"{key}-{size}.webp" for size in ("small", "medium", "large")]
    expected = [original, *thumbs]
    identities = dict(json.loads(rows[1])) if len(rows) == 2 else {}
    if identities and set(identities) != {path.name for path in expected}:
        raise ValueError("文件记录不完整")
    digest = hashlib.sha256(raw)
    moves = []
    for path in expected:
        staged = folder / path.name if folder else None
        source = path
        if staged and os.path.lexists(staged):
            if os.path.lexists(path):
                raise ValueError("原位置已占用，禁止覆盖")
            source = staged
        if not os.path.lexists(source):
            continue
        file_id = _check(source, idle=True)
        if path.name.casefold() in refs or (identities.get(path.name) != file_id and (identities or path != original)):
            raise ValueError("文件替换、归属不明或仍被引用")
        with source.open("rb") as stream:
            checksum = hashlib.file_digest(stream, "sha256").hexdigest()
        if path == original and checksum != head[6]:
            raise ValueError("原件不完整或已修改")
        digest.update((path.name + file_id + checksum).encode())
        moves.append((source, path, file_id))
    if not moves or (folder and {p.name for p in folder.iterdir()} - {p.name for p in expected}):
        raise ValueError("缺少可恢复文件或混有未登记文件")
    return key + "-" + digest.hexdigest(), moves


def recover(root, action="scan", token=None):
    with _catalog(root) as catalog:
        if action == "scan":
            rows = {}
            managed = set()
            for receipt in (root / "cache").iterdir():
                match = RECEIPT.fullmatch(receipt.name)
                if match:
                    try:
                        ticket, moves = _plan(root, catalog, match[1])
                        rows[receipt.name] = {"token": ticket, "files": [p.name for _, p, _ in moves]}
                        managed.update(p for _, p, _ in moves)
                    except (ValueError, TypeError, OSError):
                        rows[receipt.name] = "仅报告，归属、引用或空闲检查未通过"
            refs = catalog[1]
            def loose(p):
                return p not in managed and p.name.casefold() not in refs and p.name[:16].casefold() not in refs
            unknown = [p.name for p in (root / "originals").iterdir() if loose(p)]
            for bucket in (root / "thumbnails").iterdir():
                if re.fullmatch("[A-Za-z0-9_-]{2}", bucket.name):
                    _check(bucket, directory=True)
                    unknown.extend(p.name for p in bucket.iterdir() if loose(p))
            return {"receipts": rows, "unverified_report_only": unknown,
                    "quarantine": [p.name for p in root.glob(".muse-isolated-*")]}
        match = TOKEN.fullmatch(token or "")
        if not match or action not in ("isolate", "restore"):
            raise ValueError("请提供完整的扫描标识")
        folder = root / (".muse-isolated-" + token)
        undo = action == "restore"
        verified, moves = _plan(root, catalog, match[1], folder if undo else None)
        if verified != token:
            raise ValueError("内容或归属已变化，未移动")
        if not undo:
            folder.mkdir(exist_ok=False)
        # NTFS rename never overwrites. A partial move can be resumed with restore and the same token.
        for source, original, file_id in moves:
            target = original if undo else folder / original.name
            if source == target:
                continue
            _check(target.parent, directory=True)
            _check(source.parent, directory=True)
            if _check(source, idle=True) != file_id or os.path.lexists(target):
                raise ValueError("文件已变化或目标已占用")
            source.rename(target)
        if undo:
            folder.rmdir()  # only our own, now-empty quarantine folder
        return {"action": action, "count": len(moves), "token": token}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("root", type=Path)
    parser.add_argument("action", nargs="?", default="scan", choices=["scan", "isolate", "restore"])
    parser.add_argument("token", nargs="?")
    args = parser.parse_args()
    print(json.dumps(recover(**vars(args)), ensure_ascii=False, indent=2))
