"""Exercise Proton dispatch with an inert PE, no game, Wine or service."""
import ast
import contextlib
import fcntl
import hashlib
import io
import os
from pathlib import Path
import platform
import stat
import subprocess
import sys
import tempfile
from types import SimpleNamespace
from unittest.mock import patch
import uuid
from ctypes import CDLL, c_int64, get_errno, sizeof

source = Path(__file__).resolve().parents[2] / 'proton'
tree = ast.parse(source.read_text())
functions = [node for node in tree.body if isinstance(node, ast.FunctionDef)
             and node.name in ('save_package', 'save_mounts', 'run_save_package')]
exec(compile(ast.Module(body=functions, type_ignores=[]), str(source), 'exec'))

with tempfile.TemporaryDirectory() as temporary:
    base = Path(temporary).resolve()
    view = base/'.xodus-chain-sample'
    view.mkdir(mode=0o700)
    exe = view/'Binaries/WinGDK/XGame.exe'
    exe.parent.mkdir(parents=True)
    header = bytearray(158)
    header[:2], header[60], header[64:70] = b'MZ', 64, b'PE\0\0\x64\x86'
    header[88:90], header[156] = b'\x0b\x02', 2
    exe.write_bytes(header)
    config = base/'Game Folder/MicrosoftGame.config'
    config.parent.mkdir()
    config.write_bytes(b'local test configuration')
    link = view/config.name
    link.symlink_to(config)
    prefix = base/'prefix'
    env = dict(XODUS_SAVE_SYNC='auto', XODUS_SOCKET='unused', WINEPREFIX=str(prefix))
    command = 'Z:' + str(exe).replace('/', '\\')
    assert save_package([command], env) is None  # wrong digest
    with patch.object(hashlib, 'sha256') as digest:
        digest.return_value.hexdigest.return_value = '7c57a88543bc67d53cb828dfba31fdd9222595c3c88e1543c6f1569b8e09713a'
        assert save_package([command], env) == command
        digest.assert_called_once_with(config.read_bytes())
        assert save_package([str(exe)], dict(env, XODUS_SAVE_SYNC='none')) is None
        assert save_package([command], dict(env, XODUS_FORCE_OFFLINE='1')) is None
        assert save_package([command], dict(env, XODUS_SOCKET='')) is None
        assert save_package(['other.exe'], env) is None
        view.chmod(0o755)
        assert save_package([command], env) is None
        view.chmod(0o700)
        header[156] = 3
        exe.write_bytes(header)
        try:
            save_package([command], env)
            raise AssertionError('Console executable selected')
        except ValueError:
            pass
    assert not prefix.exists()
    print('PASS manifest dispatch, sibling link, GUI and cloud policy')

    if platform.machine() == 'x86_64':
        target = prefix/'drive_c/users/steamuser/Saved Games/2K/BioShock Infinite'
        target.mkdir(parents=True)
        local = target/'local'
        local.write_bytes(b'original')
        storage = prefix/'nexus-29b50d6c'
        server = base/'server'
        server.mkdir()
        (server/'lock').touch(mode=0o600)
        # Substitute only Wine's socket directory; keep the real openat2,
        # descriptor checks, locking, private storage and journal selection.
        info = prefix.stat()
        socket = '/tmp/.wine-%u/server-%x-%x' % (os.getuid(), info.st_dev, info.st_ino)
        original_open = os.open
        def fake_open(path, flags, **kwargs):
            return original_open(base if path == os.path.dirname(socket) else path, flags, **kwargs)
        server.rename(base/os.path.basename(socket))
        g_proton = SimpleNamespace(wineserver_bin='server', wine_bin='wine')
        session = SimpleNamespace(env=env, log_file=None)
        warning = io.StringIO()
        with patch.object(os, 'open', fake_open), patch.object(subprocess, 'call', return_value=0) as call:
            with contextlib.redirect_stderr(warning):
                assert run_save_package(session, command, []) is None
            assert 'xodus-savesync: cloud 0 downloaded 0 uploaded 0' in warning.getvalue()
            assert call.call_count == 1 and not storage.exists() and local.read_bytes() == b'original'
            # A failed account step only leaves a new empty view. A later
            # local save must not turn it into a permanent launch blocker.
            local.rename(base/'original')
            with contextlib.ExitStack() as stack:
                _, _, token, _ = save_mounts(stack, str(prefix))
            (base/'original').rename(local)
            retried = io.StringIO()
            with contextlib.redirect_stderr(retried):
                assert run_save_package(session, command, []) is None
            assert warning.getvalue() == retried.getvalue() and call.call_count == 2
            def refuse_mixed():
                try:
                    run_save_package(session, command, [])
                    raise AssertionError('Local and private histories mixed')
                except FileExistsError:
                    pass
            progress = storage/token/'view'/'progress'
            progress.write_bytes(b'unknown')
            refuse_mixed()
            assert progress.read_bytes() == b'unknown'
            progress.rename(base/'unknown')
            marker = storage/token/'pending'
            for record in (b'idle', b'x'*128, b'incomplete'):
                marker.write_bytes(record)
                refuse_mixed()
                assert marker.read_bytes() == record
            assert local.read_bytes() == b'original'
            local.rename(base/'original')
            marker.write_bytes(b'x'*128)
            with contextlib.ExitStack() as stack:
                assert save_mounts(stack, str(prefix))[2] == token
            marker.write_bytes(b'idle')
            with contextlib.ExitStack() as stack:
                assert save_mounts(stack, str(prefix))[2] != token
            assert not list(target.iterdir())
        print('PASS local-only warning, failed preparation, conflicting histories, pending and idle isolation')
