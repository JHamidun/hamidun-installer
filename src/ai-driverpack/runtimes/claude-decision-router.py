#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Local decision router for Claude Code: picks skills and memory notes for a prompt.

Installed as ~/.claude/scripts/skill_decision_router.py (component "local-decision").

    python skill_decision_router.py build                 # refresh caches, print JSON status
    python skill_decision_router.py route --query "..."   # or JSON {"prompt": "..."} on stdin
    python skill_decision_router.py decide                # JSON {query, options[]} | {text} on stdin
    python skill_decision_router.py selftest              # exit 0 when the router is healthy
    python skill_decision_router.py serve | stats | stop  # warm server, cache info, stop server

Stages:
  0  conversational gate: acknowledgements and bare slash commands return no_skill at once;
  1  lexical BM25/IDF over SKILL.md front matter, six-language synonyms, "NOT X -> Y" redirects;
  2  384-d ONNX encoder (mean pooling + L2, same recipe as memory_vec.py) with calibrated gates.

Stage 2 is optional. Without onnxruntime / tokenizers / numpy or without the model the router
answers from stage 1 ("bm25-fallback"); it never prints a traceback.

Loading the encoder costs seconds, a prompt hook has well under one. So `route --warm` asks a
warm local server (127.0.0.1, random port, token in a user-only state file); when none is up
it answers lexically and starts one for the next prompt. The server exits when idle.

One warm server per store: the store is the pair (CLAUDE_HOME, AI_MEMORY_HOME), its id is
store_id() and its state file is memory-graph/ipc/server_<store_id>.json inside a private
directory (0700 on POSIX, a protected owner-only DACL on Windows). A client of another store never
reads that file, and the server refuses requests carrying a different store id. The caches (note
text, paths, vectors) live in the private memory-graph/cache directory, every name carrying the
store id, and every file the router writes is owner-only (0600, or its own protected DACL).

Environment: CLAUDE_HOME (default ~/.claude), AI_MEMORY_HOME (default ~/.ai-memory),
AI_DRIVERPACK_HOME (default ~/.ai-driverpack: permit of the component),
SKILL_ROUTER_NO_DAEMON=1 (never start or use the warm server).
"""
from __future__ import annotations

import hashlib
import hmac
import json
import math
import os
import re
import secrets
import stat
import sys
import time
import unicodedata

VERSION = "1.0.0"
INDEX_SCHEMA = 3                                     # bump when tokenisation changes: caches rebuild
T_START = time.monotonic()
MODEL_ID = "Xenova/paraphrase-multilingual-MiniLM-L12-v2@2c4055b1"
DIM = 384
MAX_TOKENS = 256
MAX_NOTES = 4000
SERVER_IDLE_SEC = 1500
ENGINE_ONNX = "local-onnx-384d"
ENGINE_LEX = "local-lexical-bm25"
MAX_FRAME = 65536                                    # bytes of one request line the warm server accepts
REQUEST_DEADLINE_SEC = 0.45                          # whole request, however slowly a client sends it (a real
                                                     # client writes < 64 KiB to 127.0.0.1 in well under 1 ms)
MAX_PROMPT_CHARS = 8000                              # what a client forwards to the warm server
MAX_JSON_BYTES = 16 * 1024 * 1024                    # caches; anything larger is not ours
STATE_MAX_BYTES = 65536                              # server state file
STORE_KEY = "local-decision-store/v1"                # bump together with the hook and the memory runtime


# ---------------------------------------------------------------------------------------------
# Paths
# ---------------------------------------------------------------------------------------------

def _home() -> str:
    return os.path.expanduser("~")


def claude_home() -> str:
    return (os.environ.get("CLAUDE_HOME") or "").strip() or os.path.join(_home(), ".claude")


def ai_memory_home() -> str:
    return (os.environ.get("AI_MEMORY_HOME") or "").strip() or os.path.join(_home(), ".ai-memory")


def graph_dir() -> str:
    return os.path.join(claude_home(), "memory-graph")


def onnx_dir() -> str:
    return os.path.join(graph_dir(), "onnx")


def cache_dir() -> str:
    """Private directory of the router caches (owner-only, like ipc_dir()): note text, paths and vectors."""
    return os.path.join(graph_dir(), "cache")


# Every cache name carries the store id: two stores of one CLAUDE_HOME never share (or interleave) a cache file.
def p_skill_vecs() -> str:
    return os.path.join(cache_dir(), "skills_router_vectors_%s.npz" % store_id())


def p_meta() -> str:
    return os.path.join(cache_dir(), "skills_router_meta_%s.json" % store_id())


def p_note_vecs() -> str:
    return os.path.join(cache_dir(), "notes_vectors_%s.npz" % store_id())


def p_note_meta() -> str:
    return os.path.join(cache_dir(), "notes_vectors_%s.json" % store_id())


def driverpack_home() -> str:
    """AI_DRIVERPACK_HOME or ~/.ai-driverpack: the installer's permit lives there."""
    return (os.environ.get("AI_DRIVERPACK_HOME") or "").strip() or os.path.join(_home(), ".ai-driverpack")


def norm_path(path: str) -> str:
    """Absolute normalised path, case-folded on Windows (the hook and the memory runtime use the same rule:
    path.resolve() plus toLowerCase() on win32). Lexical on purpose: both languages must agree byte for byte."""
    full = os.path.abspath(path)
    return full.lower() if os.name == "nt" else full


def store_id() -> str:
    """Identity of a router store: canonical CLAUDE_HOME plus AI_MEMORY_HOME, 16 hex digits of SHA-256."""
    key = "%s\0%s\0%s" % (STORE_KEY, norm_path(claude_home()), norm_path(ai_memory_home()))
    return hashlib.sha256(key.encode("utf-8", "replace")).hexdigest()[:16]


def ipc_dir() -> str:
    """Private runtime directory: server state with its token and the start marker."""
    return os.path.join(graph_dir(), "ipc")


def p_server_state() -> str:
    return os.path.join(ipc_dir(), "server_%s.json" % store_id())


def p_permit() -> str:
    """Written by the installer, removed by "Uninstall": the warm server stops without it."""
    return os.path.join(driverpack_home(), "local-decision.json")


# ---------------------------------------------------------------------------------------------
# Private files: no write through a link, no read of a special file, owner-only IPC directory
# ---------------------------------------------------------------------------------------------

_NAME_SURROGATE = 0x20000000                         # reparse tag bit of symlinks and junctions (Windows)


class Cancelled(Exception):
    """The component was uninstalled while the server was starting or refreshing its caches."""


def _st_is_link(st) -> bool:
    if stat.S_ISLNK(st.st_mode):
        return True
    tag = getattr(st, "st_reparse_tag", 0) or 0     # Windows: junctions are not S_IFLNK, but name surrogates
    return bool(tag & _NAME_SURROGATE)


def _is_link(path: str) -> bool:
    """Symlink or junction at the path itself; a missing path is not a link."""
    try:
        return _st_is_link(os.lstat(path))
    except OSError:
        return False


def _win_current_user_sid(advapi, kernel) -> str:
    import ctypes
    from ctypes import wintypes
    kernel.GetCurrentProcess.restype = wintypes.HANDLE
    kernel.GetCurrentProcess.argtypes = []
    kernel.CloseHandle.argtypes = [wintypes.HANDLE]
    kernel.LocalFree.argtypes = [ctypes.c_void_p]
    kernel.LocalFree.restype = ctypes.c_void_p
    advapi.OpenProcessToken.argtypes = [wintypes.HANDLE, wintypes.DWORD, ctypes.POINTER(wintypes.HANDLE)]
    advapi.OpenProcessToken.restype = wintypes.BOOL
    advapi.GetTokenInformation.argtypes = [wintypes.HANDLE, ctypes.c_int, ctypes.c_void_p, wintypes.DWORD,
                                           ctypes.POINTER(wintypes.DWORD)]
    advapi.GetTokenInformation.restype = wintypes.BOOL
    advapi.ConvertSidToStringSidW.argtypes = [ctypes.c_void_p, ctypes.POINTER(ctypes.c_void_p)]
    advapi.ConvertSidToStringSidW.restype = wintypes.BOOL
    token = wintypes.HANDLE()
    if not advapi.OpenProcessToken(kernel.GetCurrentProcess(), 0x0008, ctypes.byref(token)):      # TOKEN_QUERY
        raise ctypes.WinError(ctypes.get_last_error())
    try:
        size = wintypes.DWORD(0)
        advapi.GetTokenInformation(token, 1, None, 0, ctypes.byref(size))                         # TokenUser
        if not size.value:
            raise ctypes.WinError(ctypes.get_last_error())
        buf = ctypes.create_string_buffer(size.value)
        if not advapi.GetTokenInformation(token, 1, buf, size, ctypes.byref(size)):
            raise ctypes.WinError(ctypes.get_last_error())
        psid = ctypes.cast(buf, ctypes.POINTER(ctypes.c_void_p))[0]   # TOKEN_USER.User.Sid
        text = ctypes.c_void_p()
        if not advapi.ConvertSidToStringSidW(psid, ctypes.byref(text)) or not text.value:
            raise ctypes.WinError(ctypes.get_last_error())
        try:
            sid = ctypes.wstring_at(text.value)
        finally:
            kernel.LocalFree(text)
    finally:
        kernel.CloseHandle(token)
    if not re.match(r"^S-1-\d+(?:-\d+)+$", sid):
        raise OSError("unexpected user SID: %r" % sid[:80])
    return sid


def _win_restrict_path(path: str, is_dir: bool = True) -> None:
    """Protected DACL: full control for SYSTEM, Administrators and the current user only. Inherited ACEs of the profile
    (other users, Everyone) are dropped. A directory hands the three ACEs on to everything created inside (OICI); a file
    gets them without inheritance flags.

    Set with SetFileSecurityW, on the object ITSELF. SetNamedSecurityInfoW would also walk every existing child of a
    directory and re-stamp its inherited ACEs — and a child that is a second hard link of a file elsewhere shares that
    file's one security descriptor, so the walk would rewrite the ACL of a file outside our trees through our name. Here no
    existing child is touched: the router's own files inside are made private one by one (atomic_write: a fresh one-link
    file with its own protected DACL; restrict_cache_files() and retire_legacy_caches() for what lay there before)."""
    import ctypes
    from ctypes import wintypes
    advapi = ctypes.WinDLL("advapi32", use_last_error=True)
    kernel = ctypes.WinDLL("kernel32", use_last_error=True)
    sid = _win_current_user_sid(advapi, kernel)
    advapi.ConvertStringSecurityDescriptorToSecurityDescriptorW.argtypes = [
        wintypes.LPCWSTR, wintypes.DWORD, ctypes.POINTER(ctypes.c_void_p), ctypes.c_void_p]
    advapi.ConvertStringSecurityDescriptorToSecurityDescriptorW.restype = wintypes.BOOL
    advapi.SetFileSecurityW.argtypes = [wintypes.LPCWSTR, wintypes.DWORD, ctypes.c_void_p]
    advapi.SetFileSecurityW.restype = wintypes.BOOL
    if is_dir:
        sddl = "D:P(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;OICI;FA;;;%s)" % sid
    else:
        sddl = "D:P(A;;FA;;;SY)(A;;FA;;;BA)(A;;FA;;;%s)" % sid
    psd = ctypes.c_void_p()
    if not advapi.ConvertStringSecurityDescriptorToSecurityDescriptorW(sddl, 1, ctypes.byref(psd), None):
        raise ctypes.WinError(ctypes.get_last_error())
    try:
        # DACL_SECURITY_INFORMATION | PROTECTED_DACL_SECURITY_INFORMATION: the DACL of this one object, inheritance cut off.
        if not advapi.SetFileSecurityW(path, 0x00000004 | 0x80000000, psd):
            raise ctypes.WinError(ctypes.get_last_error())
    finally:
        kernel.LocalFree(psd)


# macOS keeps extended ACLs apart from the mode bits: a 0600 file (or a 0700 directory) with the entry «user:bob allow
# read» is bob's to read all the same, and a directory entry with file_inherit hands it down to every new file. The ACL is
# read and removed on the very DESCRIPTOR that was opened and checked — acl_get_fd_np / acl_set_fd_np of libSystem, a file
# or a directory alike — never through a pathname that may resolve to another object by the time it is used, and without
# a subprocess (/bin/ls, /bin/chmod). _darwin_acl_get_fd / _darwin_acl_clear_fd are the only two native calls: tests swap
# them for doubles keyed by the descriptor.
_ACL_TYPE_EXTENDED = 0x00000100
_ACL_FLAGS = frozenset(("inherited", "file_inherit", "directory_inherit", "limit_inherit", "only_inherit"))
_ACL_WRITE_RIGHTS = frozenset(("write", "append", "add_file", "add_subdirectory", "delete_child", "delete", "writeattr",
                               "writeextattr", "writesecurity", "chown"))
_ACL_PERM = re.compile(r"^[a-z_]+$")
_ACL_ID = re.compile(r"^-?\d*$")                     # uid/gid printed with %d (nobody: -2); empty: an unresolved uuid
_LIBSYSTEM = []


def _darwin_libsystem():
    if not _LIBSYSTEM:
        import ctypes
        lib = ctypes.CDLL("/usr/lib/libSystem.B.dylib", use_errno=True)
        lib.acl_get_fd_np.argtypes = [ctypes.c_int, ctypes.c_int]
        lib.acl_get_fd_np.restype = ctypes.c_void_p
        lib.acl_set_fd_np.argtypes = [ctypes.c_int, ctypes.c_void_p, ctypes.c_int]
        lib.acl_set_fd_np.restype = ctypes.c_int
        lib.acl_init.argtypes = [ctypes.c_int]
        lib.acl_init.restype = ctypes.c_void_p
        lib.acl_to_text.argtypes = [ctypes.c_void_p, ctypes.POINTER(ctypes.c_ssize_t)]
        lib.acl_to_text.restype = ctypes.c_void_p
        lib.acl_free.argtypes = [ctypes.c_void_p]
        lib.acl_free.restype = ctypes.c_int
        lib.fremovexattr.argtypes = [ctypes.c_int, ctypes.c_char_p, ctypes.c_int]
        lib.fremovexattr.restype = ctypes.c_int
        _LIBSYSTEM.append(lib)
    return _LIBSYSTEM[0]


def _darwin_acl_get_fd(fd: int):
    """acl_to_text() of the extended ACL of the object open as `fd`; "" when it has none (acl_get_fd_np: NULL with
    ENOENT), None when it cannot be read — any other errno, no text (fail closed)."""
    import ctypes
    import errno
    try:
        lib = _darwin_libsystem()
    except (OSError, AttributeError):
        return None
    ctypes.set_errno(0)
    acl = lib.acl_get_fd_np(fd, _ACL_TYPE_EXTENDED)
    if not acl:
        return "" if ctypes.get_errno() == errno.ENOENT else None
    try:
        size = ctypes.c_ssize_t(0)
        text = lib.acl_to_text(acl, ctypes.byref(size))
        if not text:
            return None
        try:
            return ctypes.string_at(text, size.value).decode("utf-8", "replace")
        finally:
            lib.acl_free(text)
    finally:
        lib.acl_free(acl)


def _darwin_acl_clear_fd(fd: int) -> bool:
    """Every extended ACL entry of the object open as `fd` removed: an empty ACL set on the descriptor (acl_set_fd_np), the
    com.apple.system.Security attribute dropped as a fallback (fremovexattr). Whatever it returns, the caller reads the ACL
    again (_darwin_acl_private_fd) before it trusts the object."""
    import ctypes
    import errno
    try:
        lib = _darwin_libsystem()
    except (OSError, AttributeError):
        return False
    empty = lib.acl_init(0)
    if not empty:
        return False
    try:
        ctypes.set_errno(0)
        if lib.acl_set_fd_np(fd, empty, _ACL_TYPE_EXTENDED) == 0 or ctypes.get_errno() == errno.ENOENT:
            return True
    finally:
        lib.acl_free(empty)
    return lib.fremovexattr(fd, b"com.apple.system.Security", 0) == 0


def _darwin_acl_text_ok(text: str, writes_only: bool = False) -> bool:
    """acl_to_text(): «!#acl 1» and one entry per line, «user|group:<uuid>:<name>:<id>:allow|deny[,<flag>…][:<right>,…]»
    (inherited, file_inherit and the other entry flags follow the action). writes_only False (a private object): no «allow»
    entry for anyone but the current user — kind user, its name AND its uid; writes_only True (an ancestor): no «allow»
    entry of anyone else carries a write right. A deny entry only takes rights away. An entry that does not parse => False."""
    me = None
    for raw in text.splitlines():
        line = raw.strip()
        if not line or line.startswith("!#acl"):
            continue
        fields = line.split(":")
        if len(fields) < 5 or fields[0] not in ("user", "group") or not fields[1] or not _ACL_ID.match(fields[3]):
            return False
        rest = fields[4:]
        tokens, rights = [], []
        for i, part in enumerate(rest):
            words = [w for w in part.split(",") if w]
            if i and i == len(rest) - 1 and not all(w.lower() in _ACL_FLAGS for w in words):
                rights = words                          # the last field: the rights, unless it is only entry flags
            else:
                tokens += [w.lower() for w in words]
        actions = [t for t in tokens if t in ("allow", "deny")]
        if len(actions) != 1 or any(t not in _ACL_FLAGS for t in tokens if t not in ("allow", "deny")) \
                or not all(_ACL_PERM.match(r) for r in rights):
            return False
        if actions[0] == "deny":
            continue
        if me is None:
            import pwd
            me = (pwd.getpwuid(os.geteuid()).pw_name, str(os.geteuid()))
        if fields[0] == "user" and (fields[2], fields[3]) == me:
            continue
        if not writes_only or any(r in _ACL_WRITE_RIGHTS for r in rights):
            return False
    return True


def _darwin_acl_private_fd(fd: int, writes_only: bool = False) -> bool:
    """macOS: the object open as `fd` has no «allow» entry for anyone else (writes_only: none granting a write right).
    The ACL cannot be read => False. Not macOS => True: on Linux a POSIX ACL entry shows up in the group bits of the
    mode, checked already."""
    if sys.platform != "darwin":
        return True
    text = _darwin_acl_get_fd(fd)
    return text is not None and _darwin_acl_text_ok(text, writes_only)


def _darwin_make_private_fd(fd: int, what: str) -> None:
    """macOS: the object of ours open as `fd` (a private directory, a still EMPTY temp file) keeps no ACL entry for anyone
    else: one inherited from the parent (or set by hand) is removed on the descriptor itself, then the ACL is read again —
    still open to someone => OSError, the caller writes, trusts and publishes nothing."""
    if sys.platform != "darwin" or _darwin_acl_private_fd(fd):
        return
    _darwin_acl_clear_fd(fd)
    if not _darwin_acl_private_fd(fd):
        raise OSError("an ACL entry for another account survives on the descriptor: %s" % what)


def _ensure_graph_root() -> str:
    """memory-graph itself private before the router creates, migrates or rewrites anything inside it: cache and ipc never
    hang below a graph root other accounts can list or traverse (0700 + no foreign ACL entry / a protected DACL)."""
    return _ensure_private_dir(graph_dir())


def _ensure_private_dir(path: str) -> str:
    """Create or check a directory only its owner may open: 0700 and owned by us on POSIX (on macOS also without an
    extended ACL entry for anyone else — it would be inherited by every file created inside — removed on the open
    descriptor), a protected owner-only DACL on Windows. A directory directly inside memory-graph (cache, ipc) gets the
    graph root made private FIRST (_ensure_graph_root), never a bare os.makedirs() that leaves it 0755. A link in its
    place — or, below the graph root, in place of its parent — is refused (OSError)."""
    parent = os.path.dirname(path)
    root = norm_path(path) == norm_path(graph_dir())
    if _is_link(path) or (parent and not root and _is_link(parent)):
        raise OSError("refusing a link in place of the private directory: %s" % path)
    if parent and norm_path(parent) == norm_path(graph_dir()):
        _ensure_graph_root()
    elif parent:
        os.makedirs(parent, exist_ok=True)
    try:
        os.mkdir(path, 0o700)
    except FileExistsError:
        pass
    if os.name == "nt":
        st = os.lstat(path)
        if not stat.S_ISDIR(st.st_mode) or _st_is_link(st):
            raise OSError("not a private directory: %s" % path)
        _win_restrict_path(path, is_dir=True)
        return path
    fd = os.open(path, os.O_RDONLY | getattr(os, "O_DIRECTORY", 0) | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_CLOEXEC", 0))
    try:
        st = os.fstat(fd)
        if not stat.S_ISDIR(st.st_mode) or st.st_uid != os.getuid():
            raise OSError("private directory is not ours: %s" % path)
        if stat.S_IMODE(st.st_mode) != 0o700:
            os.fchmod(fd, 0o700)
        _darwin_make_private_fd(fd, path)
    finally:
        os.close(fd)
    return path


def _win_private_dacl(path: str) -> bool:
    """True only when `path` carries a PROTECTED DACL (no inherited ACEs) whose every allow ACE names SYSTEM,
    Administrators or the current user — what _win_restrict_path() sets. Deny ACEs only take rights away and pass; any
    other ACE type, a NULL or empty DACL and every API failure mean «not private» (fail closed)."""
    import ctypes
    from ctypes import wintypes

    class _ACL_SIZE_INFO(ctypes.Structure):
        _fields_ = [("AceCount", wintypes.DWORD), ("AclBytesInUse", wintypes.DWORD), ("AclBytesFree", wintypes.DWORD)]

    try:
        advapi = ctypes.WinDLL("advapi32", use_last_error=True)
        kernel = ctypes.WinDLL("kernel32", use_last_error=True)
        allowed = {"S-1-5-18", "S-1-5-32-544", _win_current_user_sid(advapi, kernel)}
        advapi.GetNamedSecurityInfoW.argtypes = [wintypes.LPCWSTR, ctypes.c_int, wintypes.DWORD,
                                                 ctypes.POINTER(ctypes.c_void_p), ctypes.POINTER(ctypes.c_void_p),
                                                 ctypes.POINTER(ctypes.c_void_p), ctypes.POINTER(ctypes.c_void_p),
                                                 ctypes.POINTER(ctypes.c_void_p)]
        advapi.GetNamedSecurityInfoW.restype = wintypes.DWORD
        advapi.GetSecurityDescriptorControl.argtypes = [ctypes.c_void_p, ctypes.POINTER(wintypes.WORD),
                                                        ctypes.POINTER(wintypes.DWORD)]
        advapi.GetSecurityDescriptorControl.restype = wintypes.BOOL
        advapi.GetAclInformation.argtypes = [ctypes.c_void_p, ctypes.c_void_p, wintypes.DWORD, ctypes.c_int]
        advapi.GetAclInformation.restype = wintypes.BOOL
        advapi.GetAce.argtypes = [ctypes.c_void_p, wintypes.DWORD, ctypes.POINTER(ctypes.c_void_p)]
        advapi.GetAce.restype = wintypes.BOOL
        advapi.ConvertSidToStringSidW.argtypes = [ctypes.c_void_p, ctypes.POINTER(ctypes.c_void_p)]
        advapi.ConvertSidToStringSidW.restype = wintypes.BOOL
        kernel.LocalFree.argtypes = [ctypes.c_void_p]
        kernel.LocalFree.restype = ctypes.c_void_p
        dacl, psd = ctypes.c_void_p(), ctypes.c_void_p()
        # SE_FILE_OBJECT, DACL_SECURITY_INFORMATION
        if advapi.GetNamedSecurityInfoW(path, 1, 0x00000004, None, None, ctypes.byref(dacl), None, ctypes.byref(psd)):
            return False
        try:
            ctrl, rev = wintypes.WORD(), wintypes.DWORD()
            if not advapi.GetSecurityDescriptorControl(psd, ctypes.byref(ctrl), ctypes.byref(rev)):
                return False
            # SE_DACL_PROTECTED: no ACE inherited from the profile; a NULL DACL would grant everyone everything.
            if not (ctrl.value & 0x1000) or not dacl.value:
                return False
            info = _ACL_SIZE_INFO()
            if not advapi.GetAclInformation(dacl, ctypes.byref(info), ctypes.sizeof(info), 2):     # AclSizeInformation
                return False
            if info.AceCount <= 0:
                return False
            for i in range(info.AceCount):
                pace = ctypes.c_void_p()
                if not advapi.GetAce(dacl, i, ctypes.byref(pace)) or not pace.value:
                    return False
                ace_type = ctypes.cast(pace, ctypes.POINTER(ctypes.c_ubyte))[0]
                if ace_type == 1:                       # ACCESS_DENIED_ACE_TYPE
                    continue
                if ace_type != 0:                       # anything but ACCESS_ALLOWED_ACE_TYPE is not what we set
                    return False
                text = ctypes.c_void_p()
                # The SID follows ACE_HEADER (4 bytes) and ACCESS_MASK (4 bytes).
                if not advapi.ConvertSidToStringSidW(ctypes.c_void_p(pace.value + 8), ctypes.byref(text)) or not text.value:
                    return False
                try:
                    sid = ctypes.wstring_at(text.value)
                finally:
                    kernel.LocalFree(text)
                if sid not in allowed:
                    return False
            return True
        finally:
            kernel.LocalFree(psd)
    except (OSError, ValueError, AttributeError, ctypes.ArgumentError):
        return False


def _darwin_private_at(path: str, st, is_dir: bool) -> bool:
    """macOS: the object at `path` checked on ITS descriptor — opened without following a link (a FIFO never blocks), the
    very inode lstat() saw, still ours and owner-only (a file: still one link), and no ACL entry for anyone else on that
    descriptor (acl_get_fd_np): an object swapped in under the name after lstat() is never the one inspected."""
    flags = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0) | getattr(os, "O_CLOEXEC", 0)
    if is_dir:
        flags |= getattr(os, "O_DIRECTORY", 0)
    try:
        fd = os.open(path, flags)
    except OSError:
        return False
    try:
        fst = os.fstat(fd)
        if (fst.st_dev, fst.st_ino) != (st.st_dev, st.st_ino) or fst.st_uid != os.getuid() or fst.st_mode & 0o077:
            return False
        if not (stat.S_ISDIR(fst.st_mode) if is_dir else stat.S_ISREG(fst.st_mode) and fst.st_nlink == 1):
            return False
        return _darwin_acl_private_fd(fd)
    finally:
        os.close(fd)


def private_dir_ok(path: str) -> bool:
    """A client trusts a state file (or a cache) only from a directory nobody else can write (or read) into: on POSIX
    ours and 0700 (on macOS also no extended ACL entry for anyone else, read on the directory's own descriptor:
    _darwin_private_at), on Windows a protected DACL of SYSTEM, Administrators and the current user — inspected, not
    assumed."""
    try:
        st = os.lstat(path)
    except OSError:
        return False
    if not stat.S_ISDIR(st.st_mode) or _st_is_link(st):
        return False
    if os.name == "nt":
        return _win_private_dacl(path)
    if st.st_uid != os.getuid() or st.st_mode & 0o077:
        return False
    return sys.platform != "darwin" or _darwin_private_at(path, st, is_dir=True)


def private_file_ok(path: str) -> bool:
    """A cache or state file is trusted (and reused as is) only when it is private ITSELF, not merely its directory: a
    regular file (no link, no FIFO) with exactly ONE hard link — a second name elsewhere shares the same bytes and the
    same security descriptor, so whoever holds that name reads (or re-permissions) our cache — and, on POSIX, ours and
    0600 or stricter, on macOS also without an extended ACL entry for anyone else (a 0600 file with «user:bob allow read»
    is bob's to read; read on the file's own descriptor: _darwin_private_at); on Windows its own protected owner-only DACL
    (_win_private_dacl: inspected, not assumed). An explicit permissive ACE on a file inside the private directory, a 0644
    file or st_nlink > 1 all mean «not private»: the reader discards the file and the writer replaces it with a fresh one
    (atomic_write)."""
    try:
        st = os.lstat(path)
    except OSError:
        return False
    if not stat.S_ISREG(st.st_mode) or _st_is_link(st) or st.st_nlink != 1:
        return False
    if os.name == "nt":
        return _win_private_dacl(path)
    if st.st_uid != os.getuid() or st.st_mode & 0o077:
        return False
    return sys.platform != "darwin" or _darwin_private_at(path, st, is_dir=False)


def atomic_write(path: str, data, binary: bool = False, mode: int = 0o600) -> None:
    """Write through an unpredictable, exclusively created temp file next to the target and os.replace().
    Never writes through a link: a link at the target or at its directory is refused. The file gets `mode`
    (owner-only by default): caches carry note text and paths, the server state carries its token. The access of the
    temp file is settled while it is still EMPTY — before the first byte of the payload is written: on POSIX fchmod on its
    descriptor and, on macOS, any ACL entry it inherited from its directory removed on that very descriptor
    (_darwin_make_private_fd, verified); on Windows, where POSIX modes mean nothing, an owner-only mode becomes the temp
    file's own protected DACL — wherever the file is written, not only inside the private ipc and cache directories (and
    those, with memory-graph itself, are private before anything is created in them: _ensure_private_dir).

    os.replace() is the whole replacement — the old target is NEVER removed first. On Windows it is MoveFileExW with
    MOVEFILE_REPLACE_EXISTING: the name passes atomically to the temp file, with the temp's own inode (one link) and its
    protected DACL; the old file is not re-permissioned or re-attributed (a hard-link peer elsewhere keeps its bytes, ACL
    and attributes; a ReadOnly target is refused: _win_prepare_target), and when the move fails the old target stays
    whole under its name — there is no moment without the file."""
    parent = os.path.dirname(path) or "."
    if _is_link(path) or _is_link(parent):
        raise OSError("refusing to write through a link: %s" % path)
    os.makedirs(parent, exist_ok=True)
    payload = data if binary else str(data).encode("utf-8")
    tmp = "%s.tmp-%d-%s" % (path, os.getpid(), secrets.token_hex(8))
    flags = os.O_WRONLY | os.O_CREAT | os.O_EXCL | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_BINARY", 0) \
        | getattr(os, "O_CLOEXEC", 0)
    owner_only = (mode & 0o077) == 0
    fd = os.open(tmp, flags, mode)
    try:
        try:
            if os.name == "nt":
                if owner_only:
                    _win_restrict_path(tmp, is_dir=False)
            else:
                os.fchmod(fd, mode)
                if owner_only:
                    _darwin_make_private_fd(fd, tmp)
            view = memoryview(payload)
            while view:
                view = view[os.write(fd, view):]
        finally:
            os.close(fd)
        if os.name == "nt":
            _win_prepare_target(path, parent)
        for attempt in range(40):
            try:
                os.replace(tmp, path)
                break
            except PermissionError:
                if attempt == 39:
                    raise
                time.sleep(0.025)
        # The name now carries the fresh temp file: one link, its own owner-only mode / protected DACL. Verified, not assumed.
        if owner_only and not private_file_ok(path):
            raise OSError("written file is not private (mode, DACL or hard links): %s" % path)
    finally:
        try:
            os.unlink(tmp)
        except OSError:
            pass


def _win_prepare_target(path: str, parent: str) -> None:
    """Windows, before os.replace(): nothing of the old target is removed, re-permissioned or re-attributed — MoveFileExW
    replaces the name atomically (atomic_write). Checked first: a link or a directory at the target (or a link in place of
    the parent) is refused. A ReadOnly target is refused as well (PermissionError), whatever its link count: ReadOnly
    belongs to the FILE, not to our directory entry — cleared through our name it would be cleared for every hard-link
    peer, and a link count read before the change says nothing about the object the name resolves to when the change
    lands (the entry can be swapped in between). So the attribute is never touched here: its owner clears it, and the
    next run replaces the file."""
    if _is_link(parent):
        raise OSError("refusing to write through a link: %s" % path)
    try:
        st = os.lstat(path)
    except FileNotFoundError:
        return
    if _st_is_link(st) or stat.S_ISDIR(st.st_mode):
        raise OSError("refusing to replace a link or a directory: %s" % path)
    if getattr(st, "st_file_attributes", 0) & stat.FILE_ATTRIBUTE_READONLY:
        raise PermissionError("refusing to overwrite read-only file: %s" % path)


def _win_delete_ignoring_readonly(path: str) -> bool:
    """Windows: the directory entry `path` ITSELF (a file, a symlink, a junction — FILE_FLAG_OPEN_REPARSE_POINT) removed
    through a handle by a POSIX-semantics delete that ignores ReadOnly (FileDispositionInfoEx: DELETE | POSIX_SEMANTICS |
    IGNORE_READONLY_ATTRIBUTE; Windows 10 1809+, NTFS). The attribute is never changed: a hard-link peer keeps it, and
    so do its bytes. False: the call is not supported here or the entry is held open without FILE_SHARE_DELETE."""
    import ctypes
    from ctypes import wintypes
    kernel = ctypes.WinDLL("kernel32", use_last_error=True)
    kernel.CreateFileW.argtypes = [wintypes.LPCWSTR, wintypes.DWORD, wintypes.DWORD, ctypes.c_void_p, wintypes.DWORD,
                                   wintypes.DWORD, wintypes.HANDLE]
    kernel.CreateFileW.restype = wintypes.HANDLE
    kernel.SetFileInformationByHandle.argtypes = [wintypes.HANDLE, ctypes.c_int, ctypes.c_void_p, wintypes.DWORD]
    kernel.SetFileInformationByHandle.restype = wintypes.BOOL
    kernel.CloseHandle.argtypes = [wintypes.HANDLE]
    kernel.CloseHandle.restype = wintypes.BOOL
    # DELETE | FILE_READ_ATTRIBUTES; share read, write and delete; OPEN_EXISTING; OPEN_REPARSE_POINT | BACKUP_SEMANTICS.
    handle = kernel.CreateFileW(path, 0x00010080, 7, None, 3, 0x02200000, None)
    if not handle or handle == ctypes.c_void_p(-1).value:
        return False
    try:
        flags = wintypes.DWORD(0x13)
        return bool(kernel.SetFileInformationByHandle(handle, 21, ctypes.byref(flags), ctypes.sizeof(flags)))
    finally:
        kernel.CloseHandle(handle)


def _unlink_entry(path: str) -> None:
    """Remove the directory entry `path` itself (a file, a symlink, a junction), never a target. Windows refuses to delete
    a ReadOnly file; then the entry goes by _win_delete_ignoring_readonly() — never by clearing the attribute, which
    belongs to the file and so to every hard-link peer of it. That failing too => PermissionError."""
    try:
        os.unlink(path)
        return
    except PermissionError:
        if os.name != "nt":
            raise
    if not _win_delete_ignoring_readonly(path):
        raise PermissionError("cannot remove a read-only entry without changing its attribute: %s" % path)


def read_json(path: str, max_bytes: int = MAX_JSON_BYTES):
    """Parsed JSON of a regular file, or None. Links, FIFOs, sockets, devices and oversized files are refused
    before anything is opened (and again on the open descriptor), so a planted special file never blocks."""
    try:
        st = os.lstat(path)
        if not stat.S_ISREG(st.st_mode) or _st_is_link(st) or st.st_size > max_bytes:
            return None
        flags = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0) | getattr(os, "O_BINARY", 0)
        fd = os.open(path, flags)
        try:
            st = os.fstat(fd)
            if not stat.S_ISREG(st.st_mode) or st.st_size > max_bytes:
                return None
            chunks, left = [], max_bytes + 1
            while left > 0:
                chunk = os.read(fd, min(left, 1 << 20))
                if not chunk:
                    break
                chunks.append(chunk)
                left -= len(chunk)
        finally:
            os.close(fd)
        raw = b"".join(chunks)
        if len(raw) > max_bytes:
            return None
        return json.loads(raw.decode("utf-8"))
    except (OSError, ValueError, RecursionError):      # RecursionError: JSON nested deeper than the parser goes
        return None


# ---------------------------------------------------------------------------------------------
# Legacy caches of the first release (directly in memory-graph) and leftovers in the private cache directory
# ---------------------------------------------------------------------------------------------

LEGACY_RETIRED = ("skills_router_vectors.npz", "skills_router_meta.json", "skills_router_server.json")
LEGACY_SHARED = ("notes_vectors.npz", "notes_vectors.json")    # memory_vec.py reads them: bytes kept, access narrowed
LEGACY_MAX_BYTES = 64 * 1024 * 1024
STALE_TMP_SEC = 300                                  # an atomic_write() temp file older than this is a crash leftover
_TMP_NAME = re.compile(r"\.tmp-\d+-[0-9a-f]{16}$")   # atomic_write(): "<name>.tmp-<pid>-<16 hex>"


def personal_router_present() -> bool:
    """The owner's own router (hooks/skill-router-hook.py) shares memory-graph: the installer and the hook stand aside for
    it, and so does every cleanup here."""
    return os.path.lexists(os.path.join(claude_home(), "hooks", "skill-router-hook.py"))


def _rematerialize_private(path: str, max_bytes: int = LEGACY_MAX_BYTES) -> str:
    """Same bytes, private file. 'ok' — already private (one link, owner-only); 'rewritten' — the bytes now live in a fresh
    exclusive file (one link, 0600 / its own protected DACL) under the same name, the old directory entry is gone and a
    hard-link peer elsewhere keeps its bytes and its ACL untouched; 'busy' — the file changed while it was read (someone
    is writing it): left for the next run. OSError: a link, a special file, a file of another user or an oversized one."""
    before = os.lstat(path)
    if _st_is_link(before) or not stat.S_ISREG(before.st_mode):
        raise OSError("not a regular file: %s" % path)
    if private_file_ok(path):
        return "ok"
    flags = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0) | getattr(os, "O_BINARY", 0) \
        | getattr(os, "O_CLOEXEC", 0)
    fd = os.open(path, flags)
    try:
        st = os.fstat(fd)
        same = (st.st_size, st.st_mtime_ns) == (before.st_size, before.st_mtime_ns)
        if os.name != "nt":
            same = same and (st.st_ino, st.st_dev) == (before.st_ino, before.st_dev)
        if not stat.S_ISREG(st.st_mode) or not same:
            raise OSError("file changed while it was opened: %s" % path)
        if st.st_size > max_bytes:
            raise OSError("file too large to re-materialize (%d bytes): %s" % (st.st_size, path))
        if os.name != "nt" and st.st_uid != os.getuid():
            raise OSError("file belongs to another user: %s" % path)
        chunks, left = [], max_bytes + 1
        while left > 0:
            chunk = os.read(fd, min(left, 1 << 20))
            if not chunk:
                break
            chunks.append(chunk)
            left -= len(chunk)
    finally:
        os.close(fd)
    raw = b"".join(chunks)
    if len(raw) > max_bytes:
        raise OSError("file grew past %d bytes while it was read: %s" % (max_bytes, path))
    now = os.lstat(path)
    if (now.st_ino, now.st_dev, now.st_size, now.st_mtime_ns) != \
            (before.st_ino, before.st_dev, before.st_size, before.st_mtime_ns) or _st_is_link(now):
        return "busy"
    atomic_write(path, raw, binary=True, mode=0o600)
    return "rewritten"


def retire_legacy_caches(strict: bool = False) -> dict:
    """The first release kept its caches directly in memory-graph — shared, with whatever access the profile gave them.
    Router-only files (skills_router_*) are removed: the entry itself (a file, a symlink, a junction), never a target.
    The two files memory_vec.py reads (notes_vectors.*) keep their exact bytes but become fresh private files (one link,
    owner-only), so no other account keeps reading note text through a permissive ACE or a hard link. Before the first of
    these changes memory-graph itself is made private (_ensure_graph_root): no fresh file is ever created in a graph root
    other accounts can traverse. A ReadOnly entry is removed without its attribute being changed (_unlink_entry). strict
    (build): an unsafe entry (a link or a special file in place of notes_vectors.*, a directory in place of a cache) raises
    OSError; otherwise best effort and silent. Nothing is touched while the owner's personal router is present, and
    nothing at all when there is nothing to retire or narrow (the hot path of every prompt)."""
    report = {"retired": [], "restricted": [], "busy": []}
    if personal_router_present():
        return report
    mg = graph_dir()
    if not os.path.isdir(mg) or _is_link(mg):
        return report
    retired = [n for n in LEGACY_RETIRED if os.path.lexists(os.path.join(mg, n))]
    shared = [n for n in LEGACY_SHARED if os.path.lexists(os.path.join(mg, n)) and not private_file_ok(os.path.join(mg, n))]
    if not retired and not shared:
        return report
    try:
        _ensure_graph_root()
    except OSError:
        if strict:
            raise
        return report
    for name in retired:
        p = os.path.join(mg, name)
        try:
            st = os.lstat(p)
            if stat.S_ISDIR(st.st_mode) and not _st_is_link(st):
                raise OSError("unexpected directory in place of a legacy cache: %s" % p)
            _unlink_entry(p)                            # no-follow: removes the link or the file itself
            report["retired"].append(name)
        except FileNotFoundError:
            continue
        except OSError:
            if strict:
                raise
    for name in shared:
        p = os.path.join(mg, name)
        try:
            st = os.lstat(p)
            if _st_is_link(st) or not stat.S_ISREG(st.st_mode):
                raise OSError("unsafe legacy note vector entry: %s" % p)
            status = _rematerialize_private(p)
            if status != "ok":
                report["restricted" if status == "rewritten" else "busy"].append(name)
        except FileNotFoundError:
            continue
        except OSError:
            if strict:
                raise
    return report


def restrict_cache_files(strict: bool = False) -> dict:
    """No file already lying in the private cache directory outlives a build as anything but private ITSELF: a file with
    an explicit permissive ACE, a 0644 file or a hard-linked one is re-made with the same bytes (one link, owner-only);
    a link, a special file or an oversized file is removed (the entry, never a target); a crash leftover of
    atomic_write() older than STALE_TMP_SEC goes, a fresh one belongs to a writer at work and stays. strict: a directory
    inside the cache or a failure raises OSError."""
    report = {"restricted": [], "removed": [], "busy": []}
    d = cache_dir()
    if not os.path.isdir(d) or _is_link(d):
        return report
    try:
        _ensure_private_dir(d)                          # graph root and cache private before a file is rewritten in them
        names = sorted(os.listdir(d))
    except OSError:
        if strict:
            raise
        return report
    for name in names:
        p = os.path.join(d, name)
        try:
            st = os.lstat(p)
            if stat.S_ISDIR(st.st_mode) and not _st_is_link(st):
                raise OSError("unexpected directory in the private cache: %s" % p)
            stale_tmp = bool(_TMP_NAME.search(name)) and time.time() - st.st_mtime > STALE_TMP_SEC
            if _st_is_link(st) or not stat.S_ISREG(st.st_mode) or st.st_size > LEGACY_MAX_BYTES or stale_tmp:
                _unlink_entry(p)
                report["removed"].append(name)
                continue
            if _TMP_NAME.search(name):
                continue                                # a concurrent atomic_write() at work
            status = _rematerialize_private(p)
            if status != "ok":
                report["restricted" if status == "rewritten" else "busy"].append(name)
        except FileNotFoundError:
            continue
        except OSError:
            if strict:
                raise
    return report


# ---------------------------------------------------------------------------------------------
# Text: normalisation, stemming, stop words, six-language concept synonyms
# ---------------------------------------------------------------------------------------------

_AR_MARKS = re.compile("[ؐ-ًؚ-ٰٟۖ-ۭـ]")
_WORD = re.compile(r"[^\W_]+(?:[-'’][^\W_]+)*", re.U)

STOP = frozenset("""
и в во не что он на я с со как а то все она так его но да ты к у же вы за бы по только ее мне было вот от
меня еще нет о из ему теперь когда даже ну вдруг ли если уже или ни быть был до вас нибудь опять уж вам ведь
там потом себя ничего ей может они тут где есть надо ней для мы тебя их чем была сам чтоб без будто чего раз
тоже себе под будет ж тогда кто этот того потому этого какой совсем ним здесь этом один почти мой тем чтобы
нее сейчас были куда зачем всех никогда можно при наконец два об другой хоть после над больше тот через эти
нас про всего них какая много разве три эту моя впрочем хорошо свою этой перед иногда лучше чуть том нельзя
такой им более всегда конечно всю между это мне нужно пожалуйста давай сделай помоги хочу очень просто
the a an and or of to in on for with is are be this that it as at by from i me my we you your please can could
would should want need help do does did make just have has had not no yes but if then so than into about how
what which who when where why will there their them they he she his her its our us am was were been being
le la les un une des du de et ou a au aux en dans pour avec est sont ce cette ces je tu il elle nous vous ils
elles mon ma mes ton ta tes son sa ses que qui quoi dont où sur par pas ne plus se si mais donc car veux peux
o os as um uma uns umas do da dos das e ou em no na nos nas para com é são este esta isso isto eu tu ele ela
nós vocês eles elas meu minha seu sua que quem por não mais se mas como quero preciso por favor
el los las unos unas del y en con es son esto esta ese esa yo tú él ella nosotros ustedes ellos ellas mi su
qué quién porque pero como quiero necesito favor al lo le
في من على إلى عن مع هذا هذه ذلك التي الذي ما لا أن إن كان هو هي أنا نحن أنت هل أو ثم قد لم لن كل بعد قبل
عند حتى لو يا أريد أرجو فضلك
""".split())

_RU_END = re.compile(
    "(?:иями|ями|ами|ией|иям|иях|ого|его|ому|ему|ыми|ими|ешь|ете|ите|ишь|ать|ять|еть|ить|ться|тся|ние|ния|"
    "нии|ием|ной|ную|ные|ный|ная|ное|ных|ным|ует|уют|ают|яют|ала|али|ило|или|ов|ев|ей|ой|ый|ий|ая|яя|ое|ее|"
    "ые|ие|ам|ям|ах|ях|их|ых|ом|ем|ую|юю|ть|ет|ют|ут|ит|ят|ал|ил|ла|ли|а|я|о|е|ы|и|у|ю|ь|й)$")
_LAT_END = re.compile(
    "(?:izations|ization|ational|aciones|amentos|amientos|ements|ement|mente|ments|ment|ações|ação|ción|"
    "ciones|tions|tion|sions|sion|ings|ing|ités|ité|idade|idades|idad|ador|adora|eurs|euse|eur|ando|endo|"
    "ar|er|ir|ez|ons|ent|ais|ait|ées|és|ée|ed|es|as|os|s|e|a|o|é)$")
_AR_PRE = re.compile("^(?:وال|بال|كال|فال|لل|ال|و|ب|ل|ف|ك)(?=.{3})")
_AR_END = re.compile("(?:ات|ون|ين|ان|ها|هم|نا|ية|ة|ه|ي)$")


def normalize(text) -> str:
    s = unicodedata.normalize("NFKC", str(text if text is not None else "")).lower()
    return _AR_MARKS.sub("", s).replace("ё", "е")


def stem(tok: str) -> str:
    """Crude stemmer: strip an ending, then cap the stem (кириллических / кириллице -> кирилл)."""
    if len(tok) <= 3 or tok.isdigit():
        return tok
    first = tok[0]
    if "Ѐ" <= first <= "ӿ":
        cut = _RU_END.sub("", tok)
        return (cut if len(cut) >= 3 else tok[:4])[:6]
    if "؀" <= first <= "ۿ":
        cut = _AR_END.sub("", _AR_PRE.sub("", tok))
        return cut if len(cut) >= 2 else tok
    cut = _LAT_END.sub("", tok)
    return (cut if len(cut) >= 3 else tok[:4])[:7]


# concept -> surface forms in ru / en / ar / fr / pt / es (matched by stem)
_CONCEPTS = {
    "video": "видео ролик клип video clip footage фильм فيديو مقطع vidéo vídeo película",
    "audio": "аудио звук музыка трек песня audio sound music track song صوت موسيقى أغنية audio son musique música canción",
    "voice": "озвучка озвучь голос tts voice voiceover speech narration صوت تعليق voix narration voz narração narración",
    "subtitle": "субтитры титры subtitles captions ترجمة sous-titres legendas subtítulos",
    "transcribe": "транскрибируй транскрипт расшифруй расшифровка transcribe transcript transcription نسخ تفريغ transcrire transcription transcrever transcrição transcribir transcripción",
    "translate": "переведи перевод перевести translate translation ترجم ترجمة traduire traduction traduzir tradução traducir traducción",
    "image": "картинка изображение фото рисунок обложка image picture photo cover illustration صورة رسم غلاف image illustration imagem foto capa imagen portada",
    "pdf": "pdf пдф",
    "sheet": "таблица эксель excel xlsx csv spreadsheet sheet جدول tableur planilha hoja",
    "doc": "документ docx word document وثيقة مستند document documento",
    "slides": "презентация слайды дек слайд presentation slides deck pptx عرض شرائح présentation diapositives apresentação presentación diapositivas",
    "site": "сайт лендинг страница website site landing page webpage موقع صفحة page site página sitio",
    "design": "дизайн макет прототип design mockup prototype wireframe تصميم نموذج maquette protótipo diseño prototipo",
    "bug": "баг ошибка падает сломалось bug error crash broken exception failure خطأ عطل erreur bogue erro falha fallo",
    "test": "тест тесты тестирование test tests testing اختبار tester teste prueba pruebas",
    "review": "ревью проверь проверка review audit check مراجعة تدقيق revue vérifier revisão revisar revisión",
    "security": "безопасность уязвимость защита security vulnerability أمان ثغرة sécurité vulnérabilité segurança vulnerabilidade seguridad vulnerabilidad",
    "deploy": "деплой задеплой выкати разверни deploy release rollout نشر déployer déploiement implantar desplegar despliegue",
    "server": "сервер хостинг server hosting vps خادم serveur servidor",
    "database": "база данных бд sql postgres database db قاعدة بيانات base données banco dados",
    "search": "найди поиск ищи search find lookup ابحث بحث cherche recherche buscar pesquisa busca",
    "research": "исследование исследуй ресерч анализ research analysis investigate دراسة تحليل recherche analyse pesquisa análise investigación análisis",
    "email": "письмо почта имейл рассылка email mail newsletter بريد رسالة courriel email correio correo",
    "calendar": "календарь расписание встреча calendar schedule meeting تقويم موعد اجتماع calendrier réunion calendário reunião calendario reunión",
    "memory": "память запомни вспомни заметка memory remember recall note ذاكرة تذكر ملاحظة mémoire souviens memória lembra memoria recuerda",
    "post": "пост статья текст публикация post article blog copy منشور مقال article publication artigo publicação artículo publicación",
    "ads": "реклама таргет креатив кампания ads advertising campaign creative إعلان حملة publicité campagne anúncio campanha anuncio campaña",
    "sales": "продажи лиды сделка воронка sales leads deal funnel pipeline مبيعات ventes prospects vendas ventas",
    "money": "налоги бухгалтерия счет чек инвойс taxes accounting invoice receipt ضرائب فاتورة impôts facture impostos fatura impuestos factura",
    "law": "закон договор юрист право law contract legal lawyer قانون عقد loi contrat lei contrato ley",
    "bot": "бот агент telegram телеграм bot agent chatbot بوت وكيل bot agent agente",
    "scrape": "спарси парсинг скрапинг выгрузи scrape scraping crawl parse استخراج extraire raspagem extraer",
    "chart": "график диаграмма схема chart graph diagram plot رسم بياني مخطط graphique diagramme gráfico diagrama",
    "install": "установи установка инсталлятор install installer setup تثبيت installer installation instalar instalación",
    "code": "код программа скрипт функция code script function program كود برنامج code script código",
    "refactor": "рефакторинг упрости почисти refactor cleanup simplify إعادة هيكلة refactoriser refatorar refactorizar",
    "docs": "документация инструкция readme documentation docs guide manual توثيق دليل documentation guide documentação guia documentación guía",
    "git": "git гит коммит ветка мерж commit branch merge pull request فرع commit branche",
    "fix": "почини почини исправь исправить чинить чинит фикс пофикси fix repair patch أصلح إصلاح réparer corriger consertar corrigir arreglar reparar",
    "browser": "браузер browser chrome متصفح navigateur navegador",
    "automation": "автоматизация автоматизируй workflow сценарий automation automate أتمتة automatisation automação automatización",
}
_SYN = {}
for _cid, _forms in _CONCEPTS.items():
    for _form in _forms.split():
        _SYN.setdefault(stem(normalize(_form)), "§" + _cid)


def raw_tokens(text) -> list:
    return _WORD.findall(normalize(text))


def tokens(text, keep_stop: bool = False) -> list:
    out = []
    for tok in raw_tokens(text):
        if not keep_stop and (tok in STOP or (len(tok) < 2 and not tok.isdigit())):
            continue
        st = stem(tok)
        out.append(st)
        concept = _SYN.get(st)
        if concept:
            out.append(concept)
    return out


def sha1(text: str) -> str:
    return hashlib.sha1(text.encode("utf-8", "replace")).hexdigest()[:16]


# ---------------------------------------------------------------------------------------------
# Stage 0: conversational gate
# ---------------------------------------------------------------------------------------------

_ACK = frozenset(stem(w) for w in normalize("""
ок окей ок. да нет ага угу неа конечно ладно хорошо отлично супер класс круто понял поняла понятно ясно
принято спасибо спс благодарю пожалуйста продолжай продолжи продолжаем дальше далее давай поехали вперед
го готово сделано верно точно именно согласен согласна подходит годится норм нормально стоп хватит подожди
привет здравствуй здравствуйте пока
ok okay okey k kk yes yep yeah yup no nope nah sure fine good great nice cool thanks thank thx ty please
continue proceed go next more again done right correct exactly agreed perfect awesome stop wait hold hi hello
hey bye got it understood alright lgtm
نعم لا اجل تمام حسنا طيب شكرا عفوا تابع استمر اكمل التالي جيد ممتاز موافق صحيح توقف انتظر مرحبا اهلا
oui non ouais merci continue continuer continuez vas-y suivant encore parfait bien bon super compris
entendu exact stop attends salut bonjour daccord d'accord ça ca marche
sim não nao obrigado obrigada continua continuar continue prossiga próximo proximo certo perfeito ótimo otimo
bom beleza entendi entendido pare espera olá ola oi tá ta
sí si gracias continúa continua continuar sigue adelante siguiente vale perfecto genial bien bueno entendido
correcto exacto para espera hola dale claro
""").split())
_SLASH_ONLY = re.compile(r"^/[\w:.-]+$", re.U)


def conversational_gate(prompt) -> str:
    """Reason why the prompt needs no routing, or '' when it deserves stage 1."""
    text = str(prompt if prompt is not None else "").strip()
    if not text:
        return "empty"
    if _SLASH_ONLY.match(text):
        return "slash-command"
    toks = raw_tokens(text)
    if not toks:
        return "no-words"
    if len(toks) <= 5 and len(text) <= 48 and all(stem(t) in _ACK or t.isdigit() for t in toks):
        return "acknowledgement"
    return ""


# ---------------------------------------------------------------------------------------------
# Skills: scan ~/.claude/skills/*/SKILL.md, parse front matter, cache the lexical index
# ---------------------------------------------------------------------------------------------

_FRONT = re.compile(r"^﻿?---[ \t]*\r?\n(.*?)\r?\n---[ \t]*(?:\r?\n|$)", re.S)
_NOT_HEAD = re.compile(r"(?:^|[\s.;!?(«\"'])(?:НЕ|NOT|Not)\b[:\s]", re.U)
_ARROW = re.compile(r"\s*(?:→|->|=>|⇒)\s*")
_QUOTED = re.compile(r"«([^«»]{2,90})»|“([^“”]{2,90})”")
_ALT_SPLIT = re.compile(r"\s*(?:/|,|\bи\b|\bили\b|\band\b|\bor\b)\s*", re.U)


def front_matter(text: str) -> dict:
    m = _FRONT.match(text)
    meta = {}
    if not m:
        return meta
    lines = m.group(1).splitlines()
    i = 0
    while i < len(lines):
        km = re.match(r"^([A-Za-z_][\w-]*):[ \t]*(.*)$", lines[i])
        i += 1
        if not km:
            continue
        key, val = km.group(1), km.group(2).strip()
        if val in ("|", ">", "|-", ">-", "|+", ">+", ""):
            block = []
            while i < len(lines) and (not lines[i].strip() or lines[i][:1] in (" ", "\t")):
                block.append(lines[i].strip())
                i += 1
            val = " ".join(b for b in block if b)
        elif len(val) >= 2 and val[0] == val[-1] and val[0] in "\"'":
            quote = val[0]
            val = val[1:-1]
            val = val.replace('\\"', '"').replace("\\\\", "\\") if quote == '"' else val.replace("''", "'")
        meta[key] = val
    return meta


def parse_anti(desc: str) -> list:
    """[[phrase, target-or-empty], ...] from 'НЕ X→Y; Z→W.' / 'NOT X -> Y' tails."""
    out = []
    m = _NOT_HEAD.search(desc)
    if not m:
        return out
    tail = desc[m.start():]
    for part in re.split(r"\s*;\s*", tail):
        part = re.sub(r"^[\s.;!?(«\"']*(?:НЕ|NOT|Not)\b[:\s]*", "", part.strip(), flags=re.U).strip()
        if not part:
            continue
        pieces = _ARROW.split(part, 1)
        phrase = pieces[0].strip(" .\"'»«")
        target = ""
        if len(pieces) == 2:
            target = re.split(r"[\s.,;)\"'»]", pieces[1].strip().lstrip("/"), maxsplit=1)[0].strip().lower()
        else:
            phrase = re.split(r"\.(?:\s|$)", phrase, maxsplit=1)[0].strip()
        if phrase and len(phrase) <= 80:
            out.append([phrase, target])
    return out


def scan_skill_dirs() -> list:
    root = os.path.join(claude_home(), "skills")
    found = []
    try:
        entries = sorted(os.scandir(root), key=lambda e: e.name)
    except OSError:
        return found
    for entry in entries:
        try:
            if not entry.is_dir():
                continue
            path = os.path.join(entry.path, "SKILL.md")
            st = os.stat(path)
            if not stat.S_ISREG(st.st_mode):
                continue                                # a FIFO or a device would block the reader
            found.append((entry.name, path, "%d:%d" % (st.st_mtime_ns, st.st_size)))
        except OSError:
            continue
    return found


def build_skill_entry(dir_name: str, path: str, sig: str):
    try:
        with open(path, "r", encoding="utf-8", errors="replace") as fh:
            text = fh.read(24000)
    except OSError:
        return None
    meta = front_matter(text)
    name = (meta.get("name") or dir_name).strip() or dir_name
    desc = re.sub(r"\s+", " ", meta.get("description") or "").strip()
    if not desc:
        body = _FRONT.sub("", text, 1)
        desc = re.sub(r"\s+", " ", next((ln.strip("# ").strip() for ln in body.splitlines() if ln.strip()), ""))
    anti = parse_anti(desc)
    cut = _NOT_HEAD.search(desc)
    positive = desc[:cut.start()] if cut else desc
    triggers = [(a or b).strip() for a, b in _QUOTED.findall(positive)]
    tf = {}
    for field, weight in ((name.replace("-", " ").replace("_", " "), 3.0), (" ".join(triggers), 2.0), (positive, 1.0)):
        for tok in tokens(field):
            tf[tok] = tf.get(tok, 0.0) + weight
    return {
        "name": name, "dir": dir_name, "path": path, "sig": sig, "desc": desc[:400],
        "tf": {k: round(v, 2) for k, v in tf.items()}, "len": round(sum(tf.values()), 2),
        "trig": [[t, tokens(t, keep_stop=True)] for t in triggers][:24],
        "anti": [[ph, tg, [tokens(alt) for alt in _ALT_SPLIT.split(ph) if tokens(alt)]] for ph, tg in anti][:16],
        "name_tok": tokens(name.replace("-", " ").replace("_", " ")),
        "vtext": ("%s. %s" % (name.replace("-", " "), desc))[:1500],
    }


class Index:
    """Lexical caches for skills and notes (skills_router_meta.json)."""

    def __init__(self) -> None:
        self.skills = {}
        self.notes = {}
        self.dirty = False
        self.rebuilt_skills = 0
        self.rebuilt_notes = 0

    def load(self) -> "Index":
        # A cache of another store (same CLAUDE_HOME, other AI_MEMORY_HOME) is never reused: its name carries the store
        # id and its content is checked too. A cache in a directory others could write into is never trusted, and
        # neither is a cache file that is not private itself (a permissive ACE, 0644, a second hard link): it is read
        # as «no cache» and replaced by the next save() with a fresh private file.
        try:
            retire_legacy_caches()                      # best effort; cmd_build() runs it strict
        except Exception:
            pass
        if not private_dir_ok(graph_dir()) or not private_dir_ok(cache_dir()) or not private_file_ok(p_meta()):
            if os.path.lexists(p_meta()):
                self.dirty = True
            return self
        data = read_json(p_meta())
        if isinstance(data, dict) and data.get("version") == VERSION and data.get("schema") == INDEX_SCHEMA \
                and data.get("home") == norm_path(claude_home()) \
                and data.get("ai_memory_home") == norm_path(ai_memory_home()):
            self.skills = data.get("skills") or {}
            self.notes = data.get("notes") or {}
        return self

    def save(self) -> None:
        if not self.dirty:
            return
        payload = {"version": VERSION, "schema": INDEX_SCHEMA, "home": norm_path(claude_home()),
                   "ai_memory_home": norm_path(ai_memory_home()), "store_id": store_id(), "model": MODEL_ID,
                   "updated": int(time.time()),
                   "skills": self.skills, "notes": self.notes}
        try:
            _ensure_private_dir(cache_dir())
            atomic_write(p_meta(), json.dumps(payload, ensure_ascii=False, separators=(",", ":")))
            self.dirty = False
        except OSError:
            pass

    def refresh_skills(self) -> None:
        fresh = {}
        for dir_name, path, sig in scan_skill_dirs():
            old = self.skills.get(dir_name)
            if old and old.get("sig") == sig and old.get("path") == path:
                fresh[dir_name] = old
                continue
            entry = build_skill_entry(dir_name, path, sig)
            if entry:
                fresh[dir_name] = entry
                self.rebuilt_skills += 1
                self.dirty = True
        if set(fresh) != set(self.skills):
            self.dirty = True
        self.skills = fresh

    # ---- notes: ~/.claude/projects/*/memory, ~/.claude/memory, ~/.ai-memory/notes ----------------

    def refresh_notes(self) -> None:
        found = scan_note_files()
        fresh = {}
        for path, sig, src in found:
            old = self.notes.get(path)
            if old and old.get("sig") == sig:
                fresh[path] = old
                continue
            entry = build_note_entry(path, sig, src)
            if entry:
                fresh[path] = entry
                self.rebuilt_notes += 1
                self.dirty = True
        if set(fresh) != set(self.notes):
            self.dirty = True
        # A note is stale when it says so itself or when a newer note supersedes it.
        dead = set()
        for entry in fresh.values():
            for target in entry.get("supersedes") or []:
                dead.add(target)
        for entry in fresh.values():
            flag = bool(entry.get("stale")) or any(k in dead for k in entry.get("ids") or [])
            if entry.get("superseded") != flag:
                entry["superseded"] = flag
                self.dirty = True
        self.notes = fresh


_NOTE_DESC = re.compile(r"^description:\s*[\"']?(.+?)[\"']?\s*$", re.M)
_NOTE_FRONT = re.compile(r"^---.*?^---", re.S | re.M)
_WIKI = re.compile(r"\[\[([^\]]+)\]\]")


def note_dirs() -> list:
    """[(directory, source-tag)] of every memory folder the router reads."""
    out = []
    projects = os.path.join(claude_home(), "projects")
    try:
        for entry in sorted(os.scandir(projects), key=lambda e: e.name):
            if entry.is_dir():
                out.append((os.path.join(entry.path, "memory"), "claude-project"))
    except OSError:
        pass
    out.append((os.path.join(claude_home(), "memory"), "claude-memory"))
    out.append((os.path.join(ai_memory_home(), "notes"), "ai-memory"))
    return out


def scan_note_files() -> list:
    found = []
    for directory, src in note_dirs():
        try:
            entries = list(os.scandir(directory))
        except OSError:
            continue
        for entry in entries:
            name = entry.name
            if not name.endswith(".md") or name == "MEMORY.md" or name.startswith("_"):
                continue
            try:
                if not entry.is_file():
                    continue
                st = entry.stat()
                found.append((entry.path, "%d:%d" % (st.st_mtime_ns, st.st_size), src, st.st_mtime_ns))
            except OSError:
                continue
    if len(found) > MAX_NOTES:
        found.sort(key=lambda item: -item[3])
        found = found[:MAX_NOTES]
    found.sort(key=lambda item: item[0])
    return [(p, sig, src) for p, sig, src, _ in found]


def note_text(stem_name: str, text: str):
    """Same recipe as memory_vec.py note_text(): the two tools must embed a note identically."""
    m = _NOTE_DESC.search(text)
    desc = m.group(1) if m else ""
    body = _NOTE_FRONT.sub("", text).strip()
    body = _WIKI.sub(r"\1", body)
    head = "\n".join(body.splitlines()[:24])
    return ("%s. %s\n%s" % (stem_name.replace("-", " "), desc, head))[:2000], desc


def _clean_ref(value: str) -> str:
    return _WIKI.sub(r"\1", str(value)).strip().strip("\"'").strip().lower()


def build_note_entry(path: str, sig: str, src: str):
    try:
        with open(path, "r", encoding="utf-8", errors="replace") as fh:
            text = fh.read(20000)
    except OSError:
        return None
    file_name = os.path.basename(path)
    stem_name = file_name[:-3]
    vtext, desc = note_text(stem_name, text)
    meta = front_matter(text)
    title = meta.get("title") or meta.get("name") or ""
    if not desc:
        body = _NOTE_FRONT.sub("", text).strip()
        desc = title or next((ln.strip("# ").strip() for ln in body.splitlines() if ln.strip()), "")
    desc = re.sub(r"\s+", " ", desc).strip()
    status = (meta.get("status") or "").strip().lower()
    stale = bool((meta.get("superseded_by") or "").strip()) or status in ("superseded", "invalid", "obsolete") \
        or bool((meta.get("invalid_at") or "").strip())
    supersedes = [r for r in (_clean_ref(x) for x in re.split(r"[,;]", meta.get("supersedes") or "")) if r]
    ids = {stem_name.lower()}
    for key in ("id", "slug", "name"):
        if meta.get(key):
            ids.add(_clean_ref(meta[key]))
    tf = {}
    for field, weight in ((stem_name.replace("-", " ").replace("_", " "), 2.0), (title, 2.0), (desc, 1.5)):
        for tok in tokens(field):
            tf[tok] = tf.get(tok, 0.0) + weight
    return {"file": file_name, "path": path, "sig": sig, "src": src, "desc": desc[:180],
            "tf": {k: round(v, 2) for k, v in tf.items()}, "len": round(sum(tf.values()), 2),
            "stale": stale, "superseded": stale, "supersedes": supersedes, "ids": sorted(ids),
            "vtext": vtext}


# ---------------------------------------------------------------------------------------------
# Stage 1: lexical scoring
# ---------------------------------------------------------------------------------------------

K1, B = 1.2, 0.75


def bm25(entries: dict, q_terms: list) -> dict:
    """{key: (score, matched-idf-share)} for every entry that shares a term with the query."""
    n = len(entries)
    if not n or not q_terms:
        return {}
    uniq = list(dict.fromkeys(q_terms))
    avg = (sum(e.get("len") or 0.0 for e in entries.values()) / n) or 1.0
    df = dict.fromkeys(uniq, 0)
    for entry in entries.values():
        tf = entry.get("tf") or {}
        for term in uniq:
            if term in tf:
                df[term] += 1
    idf = {t: math.log(1.0 + (n - df[t] + 0.5) / (df[t] + 0.5)) for t in uniq}
    total = sum(idf.values()) or 1.0
    out = {}
    for key, entry in entries.items():
        tf = entry.get("tf") or {}
        score, share = 0.0, 0.0
        norm = K1 * (1.0 - B + B * (entry.get("len") or 0.0) / avg)
        for term in uniq:
            f = tf.get(term)
            if f:
                score += idf[term] * f * (K1 + 1.0) / (f + norm)
                share += idf[term]
        if score > 0.0:
            out[key] = (score, share / total)
    return out


def _plain(toks) -> list:
    return [t for t in toks if not t.startswith("§")]


def _contains_seq(haystack: list, needle: list) -> bool:
    n = len(needle)
    return any(haystack[i:i + n] == needle for i in range(len(haystack) - n + 1))


_NEGATORS = frozenset(normalize(w) for w in
                      "не нет без ни not no without non sans pas não nao sem sin لا ليس غير بدون".split())


def negated_tokens(prompt: str) -> set:
    """Stems the user explicitly rules out: the one or two words right after a negator."""
    raw = raw_tokens(prompt)
    out = set()
    for i, tok in enumerate(raw):
        if tok in _NEGATORS:
            for nxt in raw[i + 1:i + 3]:
                if nxt in _NEGATORS:
                    break
                out.add(stem(nxt))
    return out


def lexical_skills(skills: dict, prompt: str) -> dict:
    """{dir: {"bm", "share", "trig", "name", "anti": [target-or-'']}} — stage 1 evidence."""
    q_terms = tokens(prompt)
    q_seq = _plain(tokens(prompt, keep_stop=True))
    q_set = set(q_seq)
    q_neg = negated_tokens(prompt)
    scored = bm25(skills, q_terms)
    out = {}
    for key, entry in skills.items():
        bm, share = scored.get(key, (0.0, 0.0))
        trig = 0.0
        for _phrase, toks in entry.get("trig") or []:
            seq = _plain(toks)
            if not seq or (len(seq) == 1 and len(seq[0]) < 3):
                continue
            if _contains_seq(q_seq, seq):
                trig = max(trig, 1.0)
            elif len(seq) > 1 and all(t in q_set for t in seq):
                trig = max(trig, 0.6)
        name_tok = _plain(entry.get("name_tok") or [])
        name = 1.0 if name_tok and any(len(t) >= 3 for t in name_tok) and all(t in q_set for t in name_tok) else 0.0
        anti = []
        for _phrase, target, alts in entry.get("anti") or []:
            for alt in alts:
                seq = _plain(alt)
                # "а не монтаж" rules editing out: a negated mention is not a request for that skill.
                if seq and (len(seq) > 1 or len(seq[0]) >= 3) and all(t in q_set for t in seq) \
                        and not all(t in q_neg for t in seq):
                    # specific: a phrase or a long word — the curated "NOT X -> Y" alone is enough evidence
                    anti.append([target or "", len(seq) > 1 or len(seq[0]) >= 5])
                    break
        if bm or trig or name or anti:
            out[key] = {"bm": bm, "share": share, "trig": trig, "name": name, "anti": anti}
    return out


_RECALL = re.compile(
    r"в прошл|как мы |что мы |мы уже|помнишь|вспомни|напомни|раньше|ранее|почему выбрал|что решил|опять|снова|"
    r"как в тот раз|last time|previously|remember|recall|remind|what did we|as before|again|we decided|earlier|"
    r"سابقا|المرة السابقة|تذكر|ذكرني|la dernière fois|précédemment|souviens|rappelle|comme avant|"
    r"da última vez|anteriormente|lembra|lembre|como antes|la última vez|recuerda|recuérdame", re.I | re.U)


def recall_intent(prompt: str) -> bool:
    return bool(_RECALL.search(normalize(prompt)))


# ---------------------------------------------------------------------------------------------
# Stage 2: ONNX encoder (384-d, mean pooling + L2) and vector caches
# ---------------------------------------------------------------------------------------------

def onnx_available(model_dir: str = "") -> str:
    """'' when stage 2 can run, otherwise a short machine-readable reason."""
    model_dir = model_dir or onnx_dir()
    if not os.path.isfile(os.path.join(model_dir, "model_quantized.onnx")):
        return "model-missing"
    if not os.path.isfile(os.path.join(model_dir, "tokenizer.json")):
        return "tokenizer-missing"
    import importlib.util
    for mod in ("numpy", "onnxruntime", "tokenizers"):
        try:
            if importlib.util.find_spec(mod) is None:
                return mod + "-missing"
        except (ImportError, ValueError):
            return mod + "-missing"
    return ""


class Encoder:
    def __init__(self, model_dir: str = "") -> None:
        import numpy as np
        import onnxruntime as ort
        from tokenizers import Tokenizer

        model_dir = model_dir or onnx_dir()
        self.np = np
        self.tok = Tokenizer.from_file(os.path.join(model_dir, "tokenizer.json"))
        self.tok.enable_truncation(max_length=MAX_TOKENS)
        self.tok.enable_padding()
        so = ort.SessionOptions()
        so.log_severity_level = 3
        so.intra_op_num_threads = 2
        self.sess = ort.InferenceSession(os.path.join(model_dir, "model_quantized.onnx"), so,
                                         providers=["CPUExecutionProvider"])
        self.inputs = {i.name for i in self.sess.get_inputs()}

    def encode(self, texts: list, batch: int = 16, cancel=None):
        """cancel: optional callable checked before every batch; True stops the work with Cancelled."""
        np = self.np
        out = []
        for i in range(0, len(texts), batch):
            if cancel is not None and cancel():
                raise Cancelled("stopped while encoding")
            enc = self.tok.encode_batch([t or " " for t in texts[i:i + batch]])
            ids = np.array([e.ids for e in enc], dtype="int64")
            mask = np.array([e.attention_mask for e in enc], dtype="int64")
            feed = {"input_ids": ids, "attention_mask": mask}
            if "token_type_ids" in self.inputs:
                feed["token_type_ids"] = np.zeros_like(ids)
            hidden = self.sess.run(None, feed)[0]
            m = mask[..., None].astype("float32")
            vec = (hidden * m).sum(1) / np.clip(m.sum(1), 1e-9, None)
            vec /= np.clip(np.linalg.norm(vec, axis=1, keepdims=True), 1e-9, None)
            out.append(vec.astype("float32"))
        return np.vstack(out) if out else np.zeros((0, DIM), dtype="float32")


def load_rows(np, path: str) -> dict:
    """{key: (sig, vector)} from an .npz written by this router into its private cache directory; {} for anything
    else (a link, a FIFO, a file in a directory others can write into, a file that is not private itself: a permissive
    ACE, 0644, st_nlink > 1). {} makes _sync_one() write a fresh private file."""
    if not private_dir_ok(graph_dir()) or not private_dir_ok(os.path.dirname(path) or ".") or not private_file_ok(path):
        return {}
    try:
        with np.load(path, allow_pickle=False) as data:
            vecs, keys, sigs = data["vecs"], data["keys"], data["sigs"]
            if vecs.ndim == 2 and vecs.shape[1] == DIM and len(keys) == len(vecs) == len(sigs):
                return {str(k): (str(s), vecs[i]) for i, (k, s) in enumerate(zip(keys, sigs))}
    except Exception:
        pass
    return {}


def save_rows(np, path: str, keys: list, sigs: list, mat) -> None:
    import io
    buf = io.BytesIO()
    np.savez_compressed(buf, vecs=mat.astype("float32"), keys=np.array(keys, dtype=str), sigs=np.array(sigs, dtype=str))
    _ensure_private_dir(os.path.dirname(path))
    atomic_write(path, buf.getvalue(), binary=True)


class Semantic:
    """Encoder plus the two vector matrices, kept in step with the lexical index."""

    def __init__(self, model_dir: str = "") -> None:
        self.enc = Encoder(model_dir)
        self.np = self.enc.np
        self.skill_keys, self.skill_mat = [], None
        self.note_keys, self.note_mat = [], None
        self.encoded = {"skills": 0, "notes": 0}

    def _sync_one(self, path: str, wanted: list, cancel=None):
        """wanted: [(key, text)] -> (keys, matrix, encoded-now, changed)."""
        np = self.np
        rows = load_rows(np, path)
        keys, sigs, vecs, todo = [], [], [], []
        for key, text in wanted:
            sig = sha1(text)
            keys.append(key)
            sigs.append(sig)
            hit = rows.get(key)
            if hit and hit[0] == sig:
                vecs.append(hit[1])
            else:
                vecs.append(None)
                todo.append(len(keys) - 1)
        if todo:
            fresh = self.enc.encode([wanted[i][1] for i in todo], cancel=cancel)
            for row, idx in enumerate(todo):
                vecs[idx] = fresh[row]
        mat = np.vstack(vecs).astype("float32") if vecs else np.zeros((0, DIM), dtype="float32")
        # Same keys but a file that is not private itself (permissive ACE, 0644, hard-linked): rewritten all the same.
        changed = bool(todo) or set(rows) != set(keys) or not private_file_ok(path)
        if changed:
            save_rows(np, path, keys, sigs, mat)
        return keys, mat, len(todo), changed

    def sync(self, index: "Index", cancel=None) -> None:
        # One vector per skill description plus one per trigger phrase: a short request ("cut the
        # silences") lands much closer to «вырежи паузы» than to a whole paragraph of description.
        # cancel: see Encoder.encode — the warm server passes "uninstalled?" so it never outlives its permit.
        wanted = []
        for k, e in index.skills.items():
            wanted.append((k, e.get("vtext") or e.get("name") or k))
            for i, (phrase, _toks) in enumerate((e.get("trig") or [])[:8]):
                if len(phrase) >= 3:
                    wanted.append(("%s#t%d" % (k, i), phrase))
        self.skill_keys, self.skill_mat, n, _ = self._sync_one(p_skill_vecs(), wanted, cancel)
        self.encoded["skills"] += n
        # Superseded notes get no vector: neither this router nor memory_vec.py should surface them.
        wanted = [(k, e.get("vtext") or e.get("file") or k) for k, e in index.notes.items() if not e.get("superseded")]
        self.note_keys, self.note_mat, n, changed = self._sync_one(p_note_vecs(), wanted, cancel)
        self.encoded["notes"] += n
        # The note list (text, paths) is trusted as current only when it is private itself; otherwise it is rewritten.
        meta_ok = private_dir_ok(graph_dir()) and private_dir_ok(cache_dir()) and private_file_ok(p_note_meta())
        if changed or not meta_ok:
            # Layout memory_vec.py reads: "meta" rows aligned with "vecs"; extra keys are ignored there.
            meta = [{"file": index.notes[k]["file"], "desc": index.notes[k].get("desc", ""), "path": k,
                     "src": index.notes[k].get("src", ""), "superseded": bool(index.notes[k].get("superseded"))}
                    for k in self.note_keys]
            _ensure_private_dir(cache_dir())
            atomic_write(p_note_meta(), json.dumps({"meta": meta, "dim": DIM, "model": "onnx/model_quantized.onnx",
                                                    "router": VERSION}, ensure_ascii=False))

    def sims(self, vec, keys: list, mat) -> dict:
        if mat is None or not len(keys):
            return {}
        scores = mat @ vec
        return {keys[i]: float(scores[i]) for i in range(len(keys))}


# ---------------------------------------------------------------------------------------------
# Calibrated gates: skill choice (softmax with a "no skill" option) and need_memory (sigmoid)
# ---------------------------------------------------------------------------------------------

CAL = {
    # hybrid logit = wv * z(cosine) + wl * z(bm25) + wt * trigger + wn * name-mention
    "wv": 1.0, "wl": 0.45, "wt": 2.2, "wn": 1.6, "z_cap": 9.0,
    "tau": 4.6, "temp": 1.15, "cos_floor": 0.30,          # onnx+bm25
    "wl_f": 0.62, "tau_f": 4.1, "temp_f": 1.2,            # bm25-fallback
    "p_min": 0.25, "redirect_penalty": 2.6, "redirect_bonus": 1.5, "negative_penalty": 1.4,
    "vec_only_floor": 0.60,                               # cosine needed when no word of the request matches
    "mem_theta": 0.50, "mem_temp": 0.07, "mem_share": 0.35, "mem_recall": 0.08,
    "mem_theta_f": 0.42, "mem_temp_f": 0.10, "mem_recall_f": 0.14,
    "decide_temp": 0.06, "decide_floor": 0.16, "decide_margin": 0.05,
}


def _zscores(values: list) -> list:
    n = len(values)
    if not n:
        return []
    mu = sum(values) / n
    sd = math.sqrt(sum((v - mu) ** 2 for v in values) / n)
    if sd < 1e-9:
        return [0.0] * n
    return [(v - mu) / sd for v in values]


def fuse_skills(index: "Index", prompt: str, sims, explain=None) -> list:
    """[(dir, prob, logit)] best first; empty when nothing clears the calibrated gate.

    explain: optional dict, filled with the evidence behind the eight strongest logits."""
    skills = index.skills
    keys = list(skills)
    if not keys:
        return []
    lex = lexical_skills(skills, prompt)
    lz = dict(zip(keys, _zscores([lex.get(k, {}).get("bm", 0.0) for k in keys])))
    use_vec = bool(sims)
    vz = dict(zip(keys, _zscores([sims.get(k, 0.0) for k in keys]))) if use_vec else {}
    wl = CAL["wl"] if use_vec else CAL["wl_f"]
    logit = {}
    for k in keys:
        ev = lex.get(k) or {}
        score = wl * min(max(lz[k], 0.0), CAL["z_cap"]) if ev.get("bm") else 0.0
        score += CAL["wt"] * ev.get("trig", 0.0) + CAL["wn"] * ev.get("name", 0.0)
        lexical = bool(ev.get("bm") or ev.get("trig") or ev.get("name"))
        cos = sims.get(k, 0.0) if use_vec else 0.0
        if use_vec and cos >= (CAL["cos_floor"] if lexical else CAL["vec_only_floor"]):
            score += CAL["wv"] * min(max(vz[k], 0.0), CAL["z_cap"])
        logit[k] = score
    tau = CAL["tau"] if use_vec else CAL["tau_f"]
    by_name = {e.get("name", k).lower(): k for k, e in skills.items()}
    by_name.update({k.lower(): k for k in keys})
    # "NOT X -> Y": the skill that disclaims the request hands its evidence to the named one.
    # Every redirect reads the logits as they were before any redirect, so the order of skills
    # in the folder cannot decide the winner.
    base = dict(logit)
    for k, ev in lex.items():
        before = base.get(k, 0.0)
        strong = before >= tau - 1.5
        for target, specific in ev.get("anti") or []:
            if not strong and not specific:
                continue
            dest = by_name.get(target)
            if dest and dest != k:
                floor = before if strong else tau - 0.5
                logit[dest] = max(logit.get(dest, 0.0), floor) + CAL["redirect_bonus"]
                logit[k] = min(logit[k], before - CAL["redirect_penalty"])
            elif not target and strong:
                logit[k] = min(logit[k], before - CAL["negative_penalty"])
    # A skill named only inside the user's own negation ("не про монтаж") is ruled out, not wanted.
    q_neg = negated_tokens(prompt)
    if q_neg:
        for k, entry in skills.items():
            name_tok = _plain(entry.get("name_tok") or [])
            if name_tok and all(t in q_neg for t in name_tok):
                logit[k] = min(logit[k], 0.0)
    ranked = sorted(keys, key=lambda k: -logit[k])[:12]
    if explain is not None:
        for k in ranked[:8]:
            ev = lex.get(k) or {}
            explain[k] = {"logit": round(logit[k], 3), "before_redirect": round(base[k], 3),
                          "bm25": round(ev.get("bm", 0.0), 3), "trigger": ev.get("trig", 0.0),
                          "name": ev.get("name", 0.0), "anti": ev.get("anti") or [],
                          "cos": round(sims.get(k, 0.0), 3) if use_vec else None}
    temp = CAL["temp"] if use_vec else CAL["temp_f"]
    top = logit[ranked[0]]
    ref = max(top, tau)
    weights = [math.exp((logit[k] - ref) / temp) for k in ranked]
    total = sum(weights) + math.exp((tau - ref) / temp)
    out = []
    for k, w in zip(ranked, weights):
        prob = w / total
        if prob >= CAL["p_min"] and logit[k] > 0.0:
            out.append((k, prob, logit[k]))
    return out[:3]


def fuse_notes(index: "Index", prompt: str, sims):
    """(need_memory, probability, [(path, score)])."""
    live = {p: e for p, e in index.notes.items() if not e.get("superseded")}
    if not live:
        return False, 0.0, []
    scored = bm25(live, tokens(prompt))
    use_vec = bool(sims)
    rows = []
    for path in live:
        share = scored.get(path, (0.0, 0.0))[1]
        cos = max(sims.get(path, 0.0), 0.0) if use_vec else 0.0
        value = cos + CAL["mem_share"] * share if use_vec else share
        if value > 0.0:
            rows.append((path, value))
    if not rows:
        return False, 0.0, []
    rows.sort(key=lambda r: (-r[1], r[0]))
    best = rows[0][1]
    recall = recall_intent(prompt)
    if use_vec:
        x = best + (CAL["mem_recall"] if recall else 0.0)
        prob = 1.0 / (1.0 + math.exp(-(x - CAL["mem_theta"]) / CAL["mem_temp"]))
    else:
        x = best + (CAL["mem_recall_f"] if recall else 0.0)
        prob = 1.0 / (1.0 + math.exp(-(x - CAL["mem_theta_f"]) / CAL["mem_temp_f"]))
    hits = [(p, v) for p, v in rows[:3] if v >= 0.72 * best]
    return prob >= 0.5, prob, hits


def compute_route(prompt: str, index: "Index", sem=None, top: int = 3, explain: bool = False) -> dict:
    # Stage 0 lives here, in the one entry point of the CLI and of the warm server alike: «ок» must give
    # the same no_skill answer whether or not a server happens to be warm.
    reason = conversational_gate(prompt)
    if reason:
        return gate_reply(reason)
    mode = "bm25-fallback"
    skill_sims = note_sims = None
    if sem is not None:
        vec = sem.enc.encode([prompt[:4000]])[0]
        skill_sims = {}
        for key, value in sem.sims(vec, sem.skill_keys, sem.skill_mat).items():
            owner = key.split("#t", 1)[0]
            if value > skill_sims.get(owner, -2.0):
                skill_sims[owner] = value
        note_sims = sem.sims(vec, sem.note_keys, sem.note_mat)
        mode = "onnx+bm25"
    why = {} if explain else None
    picked = fuse_skills(index, prompt, skill_sims, why)[:max(1, top)]
    top_skills = []
    for key, prob, _logit in picked:
        entry = index.skills[key]
        top_skills.append({"name": entry.get("name") or key, "prob": round(prob, 3),
                           "description": entry.get("desc", "")[:240], "path": entry.get("path", "")})
    need, prob, hits = fuse_notes(index, prompt, note_sims)
    memory_hits = []
    if need:
        for path, value in hits:
            entry = index.notes[path]
            memory_hits.append({"file": entry["file"], "path": path, "score": round(value, 3),
                                "desc": entry.get("desc", "")})
    out = {"ok": True, "mode": mode, "no_skill": not top_skills, "top_skills": top_skills,
           "need_memory": bool(need), "need_memory_prob": round(prob, 3), "memory_hits": memory_hits,
           "skills": [s["name"] for s in top_skills], "memory": [h["file"] for h in memory_hits],
           "engine": ENGINE_ONNX if sem is not None else ENGINE_LEX}
    if why is not None:
        out["explain"] = why
    return out


# ---------------------------------------------------------------------------------------------
# decide: calibrated choice between options (ai-decide categories by default)
# ---------------------------------------------------------------------------------------------

LABEL_HINTS = {
    "bug": "bug, error, crash, exception, broken, fails, does not work; ошибка, баг, падает, не работает; erreur; erro; fallo; خطأ",
    "feature": "new feature, add, implement, create, build; новая функция, добавить, сделать, реализовать; nouvelle fonctionnalité; nova funcionalidade; nueva función; ميزة جديدة",
    "refactor": "refactor, cleanup, simplify, rename, restructure code without changing behaviour; рефакторинг, упростить, почистить код; refactorisation; refatoração; refactorización; إعادة هيكلة",
    "security": "security, vulnerability, leaked secret or token, auth, permissions, injection; безопасность, уязвимость, утечка ключа; sécurité; segurança; seguridad; أمان",
    "docs": "documentation, readme, guide, manual, comments; документация, инструкция, описание; documentation; documentação; documentación; توثيق",
    "yes": "yes, safe, allowed, proceed, approve; да, можно, безопасно, продолжай",
    "no": "no, unsafe, forbidden, stop, deny; нет, нельзя, опасно, запрещено",
}
DEFAULT_LABELS = ["bug", "feature", "refactor", "security", "docs"]


def _options(payload: dict) -> list:
    raw = payload.get("options")
    if not raw:
        raw = payload.get("labels") or DEFAULT_LABELS
    if isinstance(raw, str):
        raw = [x.strip() for x in raw.split(",") if x.strip()]
    out, seen = [], set()
    for item in raw if isinstance(raw, list) else []:
        if isinstance(item, dict):
            oid = str(item.get("id") or item.get("label") or "").strip()
            label = str(item.get("label") or oid).strip()
            desc = str(item.get("description") or "").strip()
        else:
            oid = label = str(item).strip()
            desc = ""
        if not oid or oid in seen:
            continue
        seen.add(oid)
        hint = LABEL_HINTS.get(normalize(oid), "")
        out.append({"id": oid, "text": ". ".join(x for x in (label, desc, hint) if x)[:1200]})
    return out[:64]


def decide(payload: dict, sem=None) -> dict:
    query = str(payload.get("query") or payload.get("text") or payload.get("prompt") or "").strip()
    options = _options(payload)
    if not query:
        return {"ok": False, "error": "empty query: pass {\"query\": ...} or {\"text\": ...}"}
    if not options:
        return {"ok": False, "error": "no options: pass options[{id,label,description}] or labels[]"}
    ids = [o["id"] for o in options]
    if sem is not None:
        vecs = sem.enc.encode([query[:4000]] + [o["text"] for o in options])
        scores = [float(v) for v in (vecs[1:] @ vecs[0])]
        temp, mode, engine = CAL["decide_temp"], "onnx", ENGINE_ONNX
        ordered = sorted(scores, reverse=True)
        abstained = ordered[0] < CAL["decide_floor"] or \
            (len(ordered) > 1 and ordered[0] - ordered[1] < CAL["decide_margin"] and ordered[0] < 0.45)
    else:
        q = set(tokens(query))
        scores = []
        for o in options:
            doc = set(tokens(o["text"]))
            scores.append(len(q & doc) / math.sqrt(len(doc) or 1.0))
        temp, mode, engine = 0.18, "bm25-fallback", ENGINE_LEX
        ordered = sorted(scores, reverse=True)
        abstained = ordered[0] <= 0.0 or (len(ordered) > 1 and ordered[0] == ordered[1])
    peak = max(scores)
    weights = [math.exp((s - peak) / temp) for s in scores]
    total = sum(weights)
    probs = {i: round(w / total, 4) for i, w in zip(ids, weights)}
    best = ids[scores.index(peak)]
    return {"ok": True, "mode": mode, "engine": engine, "choice": "unknown" if abstained else best,
            "confidence": 0.0 if abstained else probs[best], "abstained": bool(abstained), "best_guess": best,
            "probabilities": probs, "scores": {i: round(s, 4) for i, s in zip(ids, scores)}}


# ---------------------------------------------------------------------------------------------
# Warm local server: keeps the encoder in memory so a prompt hook gets stage 2 in milliseconds
# ---------------------------------------------------------------------------------------------

def daemon_disabled() -> bool:
    return (os.environ.get("SKILL_ROUTER_NO_DAEMON") or "").strip() not in ("", "0")


def server_state():
    """State of this store's warm server, or None. Trusted only from the private ipc directory and only when it
    names exactly this store: a client of another AI_MEMORY_HOME never talks to this server. The state file itself must
    be private too (one link, owner-only): a hard-linked or permissively shared token is no secret."""
    if not private_dir_ok(graph_dir()) or not private_dir_ok(ipc_dir()) or not private_file_ok(p_server_state()):
        return None
    state = read_json(p_server_state(), STATE_MAX_BYTES)
    if not isinstance(state, dict) or not state.get("port") or not state.get("token"):
        return None
    if state.get("store_id") != store_id() or state.get("home") != norm_path(claude_home()) \
            or state.get("ai_memory_home") != norm_path(ai_memory_home()):
        return None
    return state


def server_request(payload: dict, timeout: float = 0.6):
    """Reply of the warm server of this store (CLAUDE_HOME + AI_MEMORY_HOME), or None when there is none."""
    state = server_state()
    if state is None:
        return None
    sid = store_id()
    frame = json.dumps(dict(payload, token=state["token"], store_id=sid), ensure_ascii=False).encode("utf-8") + b"\n"
    if len(frame) > MAX_FRAME:
        return None                                     # the server would drop it: answer locally instead
    import socket
    try:
        port = int(state["port"])
        if not 0 < port < 65536:
            return None
        deadline = time.monotonic() + max(timeout, 0.05)
        with socket.create_connection(("127.0.0.1", port), timeout=min(timeout, 0.3)) as sock:
            sock.settimeout(max(timeout, 0.05))
            sock.sendall(frame)
            buf = b""
            while b"\n" not in buf and len(buf) < 4_000_000:
                left = deadline - time.monotonic()
                if left <= 0:
                    return None
                sock.settimeout(left)
                chunk = sock.recv(65536)
                if not chunk:
                    break
                buf += chunk
        reply = json.loads(buf.split(b"\n", 1)[0].decode("utf-8"))
        if not isinstance(reply, dict) or reply.get("store_id") != sid:
            return None                                 # an answer for another store is no answer
        return reply
    except (OSError, ValueError, RecursionError):
        return None


def spawn_server() -> bool:
    """Start the warm server in the background, at most once every two minutes."""
    if daemon_disabled() or not os.path.isfile(p_permit()) or onnx_available():
        return False
    mark = p_server_state() + ".starting"
    try:
        if time.time() - os.stat(mark).st_mtime < 120:
            return False
    except OSError:
        pass
    try:
        _ensure_private_dir(ipc_dir())
        atomic_write(mark, str(os.getpid()))
    except OSError:
        return False
    import subprocess
    # -I: no script directory, user site or PYTHON* variables on sys.path — nothing lying next to the
    # router in ~/.claude/scripts can shadow a standard module.
    args = [sys.executable, "-I", os.path.abspath(__file__), "serve"]
    kwargs = {"stdin": subprocess.DEVNULL, "stdout": subprocess.DEVNULL, "stderr": subprocess.DEVNULL,
              "close_fds": True}
    try:
        if os.name == "nt":
            base = 0x00000008 | 0x00000200          # DETACHED_PROCESS | CREATE_NEW_PROCESS_GROUP
            try:
                subprocess.Popen(args, creationflags=base | 0x01000000, **kwargs)   # + CREATE_BREAKAWAY_FROM_JOB
            except OSError:
                subprocess.Popen(args, creationflags=base, **kwargs)
        else:
            subprocess.Popen(args, start_new_session=True, **kwargs)
        return True
    except OSError:
        return False


class _Stop(Exception):
    """Raised inside a request read when the component disappears: the server leaves at once."""


def _valid_token(candidate, expected: str) -> bool:
    """Constant-time token check that never raises. hmac.compare_digest() raises TypeError on a str with non-ASCII
    characters — and an unauthenticated client chooses that str; ints, dicts and nulls are no tokens either."""
    if not isinstance(candidate, str) or len(candidate) != len(expected) or not candidate.isascii():
        return False
    return hmac.compare_digest(candidate.encode("ascii"), expected.encode("ascii"))


def read_request(conn, should_stop=None, deadline_sec: float = REQUEST_DEADLINE_SEC) -> dict:
    """One newline-terminated JSON request under an ABSOLUTE deadline. Socket timeouts bound every single
    recv(); the deadline bounds the whole request, so a client that trickles one byte at a time cannot hold
    the single-threaded server (and an uninstall waiting for it) longer than deadline_sec. Nothing larger
    than MAX_FRAME is ever read. Raises TimeoutError / ValueError / _Stop — and only those: undecodable bytes and
    JSON nested past the parser's recursion limit are a ValueError like any other malformed request."""
    import socket
    deadline = time.monotonic() + deadline_sec
    buf = b""
    while b"\n" not in buf:
        left = deadline - time.monotonic()
        if left <= 0:
            raise TimeoutError("request deadline exceeded")
        if should_stop is not None and should_stop():
            raise _Stop()
        conn.settimeout(min(0.25, left))
        try:
            chunk = conn.recv(min(65536, MAX_FRAME + 1 - len(buf)))
        except socket.timeout:
            continue
        if not chunk:
            break
        buf += chunk
        if len(buf) > MAX_FRAME:
            raise ValueError("request frame too large")
    try:
        req = json.loads(buf.split(b"\n", 1)[0].decode("utf-8"))
    except (UnicodeDecodeError, ValueError, RecursionError):
        raise ValueError("malformed request json") from None
    if not isinstance(req, dict):
        raise ValueError("request is not an object")
    return req


def serve(idle_sec: int, need_permit: bool) -> int:
    reason = onnx_available()
    if reason:
        emit({"ok": False, "error": "stage 2 unavailable: " + reason})
        return 1
    ping = server_request({"op": "ping"}, 0.4)
    if ping and ping.get("ok"):
        emit({"ok": True, "already_running": True, "pid": ping.get("pid"), "store_id": ping.get("store_id")})
        return 0
    import socket
    sid = store_id()
    me = os.path.abspath(__file__)

    def uninstalled() -> bool:
        return not os.path.isfile(me) or (need_permit and not os.path.isfile(p_permit()))

    if uninstalled():
        emit({"ok": False, "error": "router or permit is gone"})
        return 1
    try:
        _ensure_private_dir(ipc_dir())
    except OSError as exc:
        emit({"ok": False, "error": "private ipc directory: %s" % exc})
        return 1
    # Loading the model and encoding a large store take seconds: an uninstall in the middle stops it.
    try:
        sem = Semantic()
        if uninstalled():
            raise Cancelled("uninstalled while loading the model")
        index = Index().load()
        index.refresh_skills()
        index.refresh_notes()
        if uninstalled():
            raise Cancelled("uninstalled while scanning")
        sem.sync(index, cancel=uninstalled)
    except Cancelled as exc:
        emit({"ok": False, "error": str(exc)})
        return 1
    index.save()
    srv = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    srv.bind(("127.0.0.1", 0))
    srv.listen(8)
    srv.settimeout(0.25)                                # how fast an uninstall (permit gone) releases the venv
    token = secrets.token_hex(16)
    state_path = p_server_state()
    atomic_write(state_path, json.dumps({"pid": os.getpid(), "port": srv.getsockname()[1], "token": token,
                                         "store_id": sid, "home": norm_path(claude_home()),
                                         "ai_memory_home": norm_path(ai_memory_home()),
                                         "version": VERSION, "started": int(time.time())}))
    try:
        os.unlink(state_path + ".starting")
    except OSError:
        pass
    emit({"ok": True, "serving": True, "pid": os.getpid(), "port": srv.getsockname()[1], "store_id": sid})
    last_request = last_scan = time.monotonic()
    try:
        while True:
            now = time.monotonic()
            if now - last_request > idle_sec:
                break
            if uninstalled():
                break                                   # uninstalled: stop holding the venv open
            current = read_json(state_path, STATE_MAX_BYTES)
            if not isinstance(current, dict) or current.get("token") != token:
                break                                   # another server took over, or the state was removed
            try:
                conn, _addr = srv.accept()
            except socket.timeout:
                continue
            except OSError:
                break
            with conn:
                # Nothing an unauthenticated client sends may end the loop: every parse or check error drops only
                # this connection (the server answers nothing and serves the next one).
                try:
                    req = read_request(conn, uninstalled)
                except _Stop:
                    break
                except (OSError, ValueError, TypeError, RecursionError):
                    continue                            # slow, oversized or malformed: dropped, nothing answered
                if not _valid_token(req.get("token"), token) or req.get("store_id") != sid:
                    continue                            # wrong token or a client of another store
                try:
                    op = req.get("op")
                    if op == "shutdown":
                        conn.sendall(json.dumps({"ok": True, "stopping": True, "store_id": sid}).encode("utf-8") + b"\n")
                        break
                    last_request = time.monotonic()
                    if op == "ping":
                        reply = {"ok": True, "pid": os.getpid(), "version": VERSION}
                    elif op in ("route", "decide"):
                        if time.monotonic() - last_scan > 20:
                            index.refresh_skills()
                            index.refresh_notes()
                            if uninstalled():
                                break
                            sem.sync(index, cancel=uninstalled)
                            index.save()
                            last_scan = time.monotonic()
                        if op == "route":
                            reply = compute_route(str(req.get("prompt") or "")[:MAX_PROMPT_CHARS], index, sem,
                                                  max(1, min(8, int(req.get("top") or 3))))
                        else:
                            reply = decide(req, sem)
                        reply["warm"] = True
                    else:
                        reply = {"ok": False, "error": "unknown op"}
                    reply["store_id"] = sid
                    conn.settimeout(0.5)
                    conn.sendall(json.dumps(reply, ensure_ascii=False).encode("utf-8") + b"\n")
                except Cancelled:
                    break
                except Exception:
                    continue
    finally:
        try:
            srv.close()
        except OSError:
            pass
        current = read_json(state_path, STATE_MAX_BYTES)
        if isinstance(current, dict) and current.get("token") == token:
            try:
                os.unlink(state_path)
            except OSError:
                pass
    return 0


# ---------------------------------------------------------------------------------------------
# CLI
# ---------------------------------------------------------------------------------------------

def emit(obj: dict) -> None:
    try:
        sys.stdout.write(json.dumps(obj, ensure_ascii=False) + "\n")
        sys.stdout.flush()
    except (OSError, ValueError, AttributeError):
        pass                                            # the reader is gone (hook timed out): nothing to tell


def _flag(argv: list, name: str, default: str = "") -> str:
    if name in argv:
        i = argv.index(name)
        if i + 1 < len(argv):
            return argv[i + 1]
    return default


def _stdin_json() -> dict:
    try:
        if sys.stdin is None or sys.stdin.isatty():
            return {}
        raw = sys.stdin.buffer.read(1_000_000).decode("utf-8", "replace").strip()
        data = json.loads(raw) if raw else {}
        return data if isinstance(data, dict) else {}
    except (OSError, ValueError, RecursionError):
        return {}


def _semantic_or_reason():
    reason = onnx_available()
    if reason:
        return None, reason
    try:
        return Semantic(), ""
    except Exception as exc:                            # broken model, incompatible wheels, ...
        return None, "%s: %s" % (type(exc).__name__, str(exc)[:160])


def gate_reply(reason: str) -> dict:
    return {"ok": True, "no_skill": True, "skills": [], "memory": [], "mode": "gate", "reason": reason,
            "top_skills": [], "need_memory": False, "need_memory_prob": 0.0, "memory_hits": []}


def cmd_route(argv: list) -> int:
    payload = {} if "--query" in argv else _stdin_json()
    prompt = _flag(argv, "--query") or str(payload.get("prompt") or payload.get("query") or payload.get("text") or "")
    top = max(1, min(8, int(_flag(argv, "--top", "3") or 3)))
    reason = conversational_gate(prompt)
    if reason:
        emit(gate_reply(reason))
        return 0
    warm = "--warm" in argv and not daemon_disabled()
    if not daemon_disabled():
        budget = max(0.1, float(_flag(argv, "--budget-ms", "450" if warm else "1500") or 450) / 1000.0)
        reply = server_request({"op": "route", "prompt": prompt[:MAX_PROMPT_CHARS], "top": top}, budget)
        if reply and reply.get("ok") and "top_skills" in reply:
            reply["ms"] = int((time.monotonic() - T_START) * 1000)
            emit(reply)
            return 0
    if warm:
        # Before the lexical answer: the hook may stop listening at any moment, the server must start anyway.
        spawn_server()
    index = Index().load()
    index.refresh_skills()
    index.refresh_notes()
    sem, why = (None, "warm-server-starting") if warm else (
        (None, "lexical-only") if "--lexical" in argv else _semantic_or_reason())
    if sem is not None:
        try:
            sem.sync(index)
        except Exception as exc:
            sem, why = None, "%s: %s" % (type(exc).__name__, str(exc)[:160])
    index.save()
    result = compute_route(prompt, index, sem, top, explain="--explain" in argv)
    if sem is None:
        result["degraded"] = why
    result["ms"] = int((time.monotonic() - T_START) * 1000)
    emit(result)
    return 0


def cmd_decide(argv: list) -> int:
    payload = _stdin_json()
    if _flag(argv, "--query"):
        payload["query"] = _flag(argv, "--query")
    if _flag(argv, "--labels"):
        payload["labels"] = _flag(argv, "--labels")
    if not daemon_disabled():
        reply = server_request(dict(payload, op="decide"), 1.5)
        if reply and "choice" in reply:
            emit(reply)
            return 0
    sem, why = (None, "lexical-only") if "--lexical" in argv else _semantic_or_reason()
    result = decide(payload, sem)
    if sem is None and result.get("ok"):
        result["degraded"] = why
    emit(result)
    return 0


def cmd_build(argv: list) -> int:
    # Strict: memory-graph itself is made private first (0700 + no foreign ACL entry / a protected DACL), then the
    # first-release caches next to the memory graph are retired or made private, and no permissive (or hard-linked) file
    # of any store survives in the private cache directory; an unsafe entry fails the build.
    _ensure_graph_root()
    legacy = retire_legacy_caches(strict=True)
    cached = restrict_cache_files(strict=True)
    index = Index().load()
    if "--force" in argv:
        index.skills, index.notes, index.dirty = {}, {}, True
    index.refresh_skills()
    index.refresh_notes()
    sem, why = (None, "lexical-only") if "--lexical" in argv else _semantic_or_reason()
    if sem is not None:
        # One real inference before anything is cached from the encoder: a broken wheel or ONNX graph imports fine and
        # would sail through sync() on a store with no skills and no notes yet (nothing to encode).
        try:
            probe = sem.enc.encode(["selftest"])
            norm = float((probe[0] ** 2).sum()) ** 0.5
            if tuple(probe.shape) != (1, DIM) or not abs(norm - 1.0) < 1e-2:
                raise ValueError("shape %s, norm %.4f" % (tuple(probe.shape), norm))
        except Exception as exc:
            sem, why = None, "smoke-encode-failed: %s: %s" % (type(exc).__name__, str(exc)[:160])
    if sem is not None:
        try:
            sem.sync(index)
        except Exception as exc:
            sem, why = None, "%s: %s" % (type(exc).__name__, str(exc)[:160])
    index.dirty = True
    index.save()
    status = {"ok": True, "mode": "onnx+bm25" if sem is not None else "bm25-fallback",
              "skills": len(index.skills), "notes": len(index.notes),
              "notes_superseded": sum(1 for e in index.notes.values() if e.get("superseded")),
              "skills_reparsed": index.rebuilt_skills, "notes_reparsed": index.rebuilt_notes,
              "skills_encoded": sem.encoded["skills"] if sem is not None else 0,
              "notes_encoded": sem.encoded["notes"] if sem is not None else 0,
              "claude_home": claude_home(), "ai_memory_home": ai_memory_home(), "meta": p_meta(),
              "skills_vectors": p_skill_vecs() if sem is not None else "",
              "notes_vectors": p_note_vecs() if sem is not None else "",
              "legacy_retired": legacy["retired"], "legacy_restricted": legacy["restricted"],
              "cache_restricted": cached["restricted"], "cache_removed": cached["removed"],
              "model": MODEL_ID, "version": VERSION, "ms": int((time.monotonic() - T_START) * 1000)}
    if sem is None:
        status["degraded"] = why
        if "--require-onnx" in argv:
            # The installer asks for the semantic engine: a lexical-only index is not a successful ONNX install.
            status["ok"] = False
            status["error"] = "onnx engine unavailable: %s" % why
            emit(status)
            return 2
    emit(status)
    return 0


def cmd_stats(_argv: list) -> int:
    index = Index().load()
    ping = None if daemon_disabled() else server_request({"op": "ping"}, 0.4)
    emit({"ok": True, "version": VERSION, "model": MODEL_ID, "claude_home": claude_home(),
          "ai_memory_home": ai_memory_home(), "store_id": store_id(), "server_state": p_server_state(),
          "stage2": onnx_available() or "ready",
          "skills_cached": len(index.skills), "notes_cached": len(index.notes),
          "skills_vectors": os.path.isfile(p_skill_vecs()), "notes_vectors": os.path.isfile(p_note_vecs()),
          "warm_server": bool(ping and ping.get("ok")), "permit": os.path.isfile(p_permit()),
          "permit_path": p_permit()})
    return 0


def _pid_alive(pid: int) -> bool:
    if pid <= 0:
        return False
    if os.name == "nt":
        # os.kill(pid, 0) TERMINATES a process on Windows: ask the kernel through a SYNCHRONIZE handle instead.
        import ctypes
        from ctypes import wintypes
        kernel = ctypes.WinDLL("kernel32", use_last_error=True)
        kernel.OpenProcess.argtypes = [wintypes.DWORD, wintypes.BOOL, wintypes.DWORD]
        kernel.OpenProcess.restype = wintypes.HANDLE
        kernel.WaitForSingleObject.argtypes = [wintypes.HANDLE, wintypes.DWORD]
        kernel.WaitForSingleObject.restype = wintypes.DWORD
        kernel.CloseHandle.argtypes = [wintypes.HANDLE]
        handle = kernel.OpenProcess(0x00100000, False, pid)        # SYNCHRONIZE
        if not handle:
            return False
        try:
            return kernel.WaitForSingleObject(handle, 0) == 0x00000102    # WAIT_TIMEOUT: still running
        finally:
            kernel.CloseHandle(handle)
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return False
    except OSError:
        return True
    return True


def cmd_stop(_argv: list) -> int:
    """Ask this store's warm server to leave and wait (at most 1.5 s) until its state file is gone and its
    process has exited: whoever removes the venv next must not race a live interpreter."""
    state = server_state()
    pid = int(state.get("pid") or 0) if isinstance(state, dict) and str(state.get("pid") or "").isdigit() else 0
    reply = server_request({"op": "shutdown"}, 1.0)
    asked = bool(reply and reply.get("ok"))
    deadline = time.monotonic() + 1.5
    while asked and time.monotonic() < deadline:
        if not os.path.lexists(p_server_state()) and not _pid_alive(pid):
            break
        time.sleep(0.05)
    gone = not os.path.lexists(p_server_state()) and not _pid_alive(pid)
    emit({"ok": True, "stopped": asked and gone, "asked": asked, "exited": gone, "store_id": store_id()})
    return 0


def cmd_selftest(_argv: list) -> int:
    """Checks the gate, routing with a NOT-redirect, memory search and the encoder (or its fallback)."""
    import shutil
    import tempfile
    real_onnx = onnx_dir()
    keep = {k: os.environ.get(k) for k in ("CLAUDE_HOME", "AI_MEMORY_HOME", "SKILL_ROUTER_NO_DAEMON")}
    root = tempfile.mkdtemp(prefix="skill-router-selftest-")
    checks = {}
    try:
        home = os.path.join(root, "claude")
        os.environ.update({"CLAUDE_HOME": home, "AI_MEMORY_HOME": os.path.join(root, "ai-memory"),
                           "SKILL_ROUTER_NO_DAEMON": "1"})
        fixtures = {
            "video-editor": "Видеомонтаж готового футажа: паузы, субтитры, склейка. Триггеры: «вырежи паузы», «склей видео». НЕ AI-генерация→video-generation.",
            "video-generation": "AI video generation from a text prompt. Triggers: «сгенерируй видео», «generate a video». NOT editing footage -> video-editor.",
            "pdf-tools": "PDF: text extraction, merge and split. Triggers: «вытащи текст из pdf», «merge pdf».",
        }
        for name, desc in fixtures.items():
            os.makedirs(os.path.join(home, "skills", name))
            with open(os.path.join(home, "skills", name, "SKILL.md"), "w", encoding="utf-8") as fh:
                fh.write("---\nname: %s\ndescription: \"%s\"\n---\n\n# %s\n" % (name, desc, name))
        notes = os.path.join(home, "projects", "demo", "memory")
        os.makedirs(notes)
        with open(os.path.join(notes, "MEMORY.md"), "w", encoding="utf-8") as fh:
            fh.write("# index\n")
        with open(os.path.join(notes, "deploy-old.md"), "w", encoding="utf-8") as fh:
            fh.write("---\nname: deploy-old\ndescription: deploy checklist for the staging server\nstatus: superseded\nsuperseded_by: deploy-new\n---\nold\n")
        with open(os.path.join(notes, "deploy-new.md"), "w", encoding="utf-8") as fh:
            fh.write("---\nname: deploy-new\ndescription: deploy checklist for the staging server, current\nsupersedes: [[deploy-old]]\n---\nnew\n")
        index = Index().load()
        index.refresh_skills()
        index.refresh_notes()
        checks["gate"] = conversational_gate("ок, продолжай") == "acknowledgement" and \
            conversational_gate("/compact") == "slash-command" and conversational_gate("вырежи паузы из видео") == ""
        plain = compute_route("вырежи паузы из видео", index)
        checks["route"] = plain["skills"][:1] == ["video-editor"]
        redirected = compute_route("нужна AI-генерация видео, вырежи паузы потом", index)
        checks["redirect"] = redirected["skills"][:1] == ["video-generation"]
        memory = compute_route("remind me the deploy checklist for the staging server", index)
        checks["memory"] = memory["need_memory"] and memory["memory"][:1] == ["deploy-new.md"] and \
            "deploy-old.md" not in memory["memory"]
        choice = decide({"text": "the app crashes with an exception on start", "labels": DEFAULT_LABELS})
        checks["decide"] = choice.get("ok") is True and choice.get("best_guess") == "bug"
        reason = onnx_available(real_onnx)
        if reason:
            checks["encoder"] = "fallback (%s)" % reason
        else:
            try:
                vec = Encoder(real_onnx).encode(["самопроверка", "selftest"])
                norm = float((vec[0] ** 2).sum()) ** 0.5
                checks["encoder"] = bool(vec.shape == (2, DIM) and abs(norm - 1.0) < 1e-3)
            except Exception as exc:
                checks["encoder"] = "fallback (%s: %s)" % (type(exc).__name__, str(exc)[:120])
    finally:
        for key, value in keep.items():
            if value is None:
                os.environ.pop(key, None)
            else:
                os.environ[key] = value
        shutil.rmtree(root, ignore_errors=True)
    ok = all(v is True or (isinstance(v, str) and v.startswith("fallback")) for v in checks.values())
    emit({"ok": ok, "checks": checks, "mode": "onnx+bm25" if checks.get("encoder") is True else "bm25-fallback",
          "version": VERSION})
    return 0 if ok else 1


COMMANDS = {"route": cmd_route, "decide": cmd_decide, "build": cmd_build, "selftest": cmd_selftest,
            "stats": cmd_stats, "stop": cmd_stop}


def main(argv: list) -> int:
    for stream in (sys.stdout, sys.stderr):
        try:
            stream.reconfigure(encoding="utf-8", errors="replace")
        except Exception:
            pass
    cmd = argv[0] if argv else ""
    try:
        if cmd == "serve":
            return serve(int(_flag(argv, "--idle-sec", str(SERVER_IDLE_SEC)) or SERVER_IDLE_SEC),
                         "--no-permit" not in argv)
        if cmd in COMMANDS:
            return COMMANDS[cmd](argv[1:])
        emit({"ok": False, "error": "usage: skill_decision_router.py build|route|decide|selftest|stats|serve|stop",
              "version": VERSION})
        return 2
    except Exception as exc:                            # the router never dumps a traceback on a prompt
        emit({"ok": False, "error": "%s: %s" % (type(exc).__name__, str(exc)[:300]), "command": cmd})
        return 0 if cmd in ("route", "decide") else 1


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
