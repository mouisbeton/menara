"""Parameter metadata: what a value MEANS, as opposed to what it currently is.

The live values come off the flight controller (ros_iface.param_list); nothing
here talks to the vehicle. Three sources are merged, in this order of trust for
any single field:

  1. Lua scripts  — the KAM_/KBN_ style tables a script adds with param:add_table.
     Their description and default exist nowhere else: the FC reports the value
     and nothing more, and ArduPilot's own metadata never sees a script's params.
  2. apm.pdef.xml — ArduPilot's generated documentation. Description, units,
     range, enum/bitmask options, increment, reboot-required, read-only.
  3. defaults .parm — factory defaults dumped from a wiped firmware, because
     apm.pdef.xml carries NO defaults at all (checked: 0 of 5977 entries).

A param present in none of them still shows up in the editor; it just has an
empty description. That is the normal case for a script param whose author has
not documented it yet.
"""
from __future__ import annotations

import gzip
import logging
import re
import xml.etree.ElementTree as ET
from pathlib import Path
from typing import Any, Iterable, Optional

log = logging.getLogger("menara.params")


def _parse_kv_list(text: str) -> dict[str, str]:
    """"0:Roll,1:Pitch" / "0: Roll, 1: Pitch" -> {"0": "Roll", "1": "Pitch"}."""
    out: dict[str, str] = {}
    for chunk in text.split(","):
        code, sep, label = chunk.partition(":")
        if sep:
            out[code.strip()] = label.strip()
    return out


# --- ArduPilot apm.pdef.xml ---------------------------------------------------

def load_pdef(path: str | Path) -> dict[str, dict]:
    """Parse apm.pdef.xml(.gz) into {PARAM_NAME: metadata}.

    Names in the file are qualified — "ArduPlane:AUTOTUNE_LEVEL" under <vehicles>,
    "ArduPlane:BATT_MONITOR"/"AP_Camera:CAM1_TYPE" under <libraries>. The FC
    reports the bare name, so the qualifier is stripped. Vehicle entries are
    loaded last so they win over a library entry of the same name.
    """
    path = Path(path)
    if not path.is_file():
        log.warning("param metadata not found: %s", path)
        return {}

    opener = gzip.open if path.suffix == ".gz" else open
    with opener(path, "rb") as fh:
        root = ET.parse(fh).getroot()

    out: dict[str, dict] = {}
    # <libraries> first, <vehicles> second: same-named vehicle entry overwrites.
    for section in ("libraries", "vehicles"):
        for parent in root.findall(section):
            for group in parent:
                for param in group.findall("param"):
                    name = (param.get("name") or "").split(":")[-1]
                    if name:
                        out[name] = _pdef_param(param)
    return out


def _pdef_param(param: ET.Element) -> dict:
    meta: dict[str, Any] = {
        "display_name": param.get("humanName") or "",
        "description": (param.get("documentation") or "").strip(),
        "user": param.get("user") or "",
    }
    for field in param.findall("field"):
        fname, text = field.get("name"), (field.text or "").strip()
        if fname == "Units":
            meta["units"] = text
        elif fname == "UnitText":
            meta["unit_text"] = text
        elif fname == "Range":
            parts = text.split()
            if len(parts) == 2:
                try:
                    meta["range"] = [float(parts[0]), float(parts[1])]
                except ValueError:
                    pass
        elif fname == "Increment":
            try:
                meta["increment"] = float(text)
            except ValueError:
                pass
        elif fname == "RebootRequired":
            meta["reboot_required"] = text.lower() == "true"
        elif fname == "ReadOnly":
            meta["read_only"] = text.lower() == "true"
        elif fname == "Bitmask":
            meta.setdefault("bitmask", _parse_kv_list(text))
    values = {v.get("code"): (v.text or "").strip() for v in param.findall("values/value")}
    if values:
        meta["values"] = values
    bits = {b.get("code"): (b.text or "").strip() for b in param.findall("bitmask/bit")}
    if bits:
        meta["bitmask"] = bits
    return meta


# --- factory defaults ---------------------------------------------------------

def load_defaults(path: str | Path) -> dict[str, float]:
    """Parse a .parm dump (NAME<sep>VALUE, comma or whitespace separated)."""
    path = Path(path)
    if not path.is_file():
        log.warning("param defaults not found: %s", path)
        return {}
    out: dict[str, float] = {}
    for line in path.read_text(encoding="utf-8", errors="replace").splitlines():
        line = line.strip()
        if not line or line.startswith("#"):
            continue
        parts = re.split(r"[,\s]+", line, maxsplit=1)
        if len(parts) != 2:
            continue
        try:
            out[parts[0].strip()] = float(parts[1].strip())
        except ValueError:
            continue
    return out


# --- Lua script parameter tables ----------------------------------------------

# param:add_table(KEY, "PREFIX_", count) — the prefix every param in the table
# carries on the FC. Matched on the literal string, so a prefix held in a
# variable (as bacok's scripts do) is picked up from that variable's assignment.
_RE_PREFIX_VAR = re.compile(r'^\s*local\s+(\w+)\s*=\s*[\'"]([A-Z0-9_]+)[\'"]', re.M)
_RE_ADD_TABLE = re.compile(r'add_table\s*\(\s*[^,]+,\s*(?:[\'"]([A-Z0-9_]+)[\'"]|(\w+))\s*,')
# Both the raw API and the one-line helper bacok wraps it in:
#   param:add_param(KEY, 1, "PGAIN", 2.5)      -> name, default at 3rd/4th arg
#   bind_add_param("PGAIN", 1, 2.5)            -> name, default at 1st/3rd arg
_RE_ADD_PARAM = re.compile(
    r'add_param\s*\(\s*[^,]+,\s*[^,]+,\s*[\'"](\w+)[\'"]\s*,\s*([-\d.eE+]+)\s*\)')
_RE_BIND_PARAM = re.compile(
    r'\w*add_param\s*\(\s*[\'"](\w+)[\'"]\s*,\s*[-\d]+\s*,\s*([-\d.eE+]+)\s*\)')
# ArduPilot's documented annotation style, as used in the applets:
#   -- @Description: ...   /   // @Range: 0 10
_RE_ANNOTATION = re.compile(r'^\s*(?:--|//)?\s*@(\w+)\s*:\s*(.*)$')


def load_lua(paths: Iterable[str | Path]) -> dict[str, dict]:
    """Scan Lua scripts for the parameter tables they add to the FC.

    Returns {PREFIX_NAME: metadata} with the script's default and whatever the
    author documented above the line. A param with no comment above it yields an
    empty description — it still appears in the editor, just undocumented, which
    is what happens until someone writes the comment.
    """
    out: dict[str, dict] = {}
    for path in _expand_lua_paths(paths):
        try:
            text = path.read_text(encoding="utf-8", errors="replace")
        except OSError as exc:
            log.warning("cannot read lua script %s: %s", path, exc)
            continue
        out.update(_parse_lua(text, path.name))
    return out


def _expand_lua_paths(paths: Iterable[str | Path]) -> list[Path]:
    files: list[Path] = []
    for entry in paths:
        p = Path(entry).expanduser()
        if p.is_dir():
            files.extend(sorted(p.glob("*.lua")))
        elif p.is_file():
            files.append(p)
    return files


def _parse_lua(text: str, script: str) -> dict[str, dict]:
    prefix = _lua_prefix(text)
    if prefix is None:
        return {}
    lines = text.splitlines()
    out: dict[str, dict] = {}
    for i, line in enumerate(lines):
        match = _RE_ADD_PARAM.search(line) or _RE_BIND_PARAM.search(line)
        if not match:
            continue
        name, default = match.group(1), match.group(2)
        meta: dict[str, Any] = {"source": "lua", "script": script}
        try:
            meta["default"] = float(default)
        except ValueError:
            pass
        meta.update(_lua_comment_block(lines, i))
        out[prefix + name] = meta
    return out


def _lua_prefix(text: str) -> Optional[str]:
    """The add_table prefix, resolving a variable reference to its assignment."""
    match = _RE_ADD_TABLE.search(text)
    if not match:
        return None
    if match.group(1):
        return match.group(1)
    variables = {name: value for name, value in _RE_PREFIX_VAR.findall(text)}
    return variables.get(match.group(2))


def _lua_comment_block(lines: list[str], index: int) -> dict:
    """Read the contiguous comment block immediately above line `index`.

    Two styles are accepted, so documenting a script param either way works:
    plain `--` prose becomes the description, and ArduPilot's `@Description:` /
    `@Range:` / `@Units:` / `@Values:` / `@Bitmask:` annotations fill the same
    fields the XML metadata would. Prose and annotations may be mixed; blank
    lines and the `--[[` / `--]]` block delimiters do not end the block, so an
    annotation block reads the same as a comment run.
    """
    block: list[str] = []
    i = index - 1
    while i >= 0:
        stripped = lines[i].strip()
        if stripped in ("--[[", "--]]", "]]--", "]]"):
            i -= 1
            continue
        if not stripped.startswith("--"):
            break
        body = stripped[2:].strip()
        # A rule of dashes ("-- ---- aim law ----") is a section header for the
        # block below it, not prose about the param that follows.
        if body.startswith("---"):
            break
        block.append(body)
        i -= 1
    block.reverse()

    meta: dict[str, Any] = {}
    prose: list[str] = []
    for entry in block:
        annotation = _RE_ANNOTATION.match(entry)
        if not annotation:
            prose.append(entry)
            continue
        key, value = annotation.group(1).lower(), annotation.group(2).strip()
        if key == "description":
            meta["description"] = value
        elif key == "displayname":
            meta["display_name"] = value
        elif key == "units":
            meta["units"] = value
        elif key == "range":
            parts = value.split()
            if len(parts) == 2:
                try:
                    meta["range"] = [float(parts[0]), float(parts[1])]
                except ValueError:
                    pass
        elif key == "values":
            meta["values"] = _parse_kv_list(value)
        elif key == "bitmask":
            meta["bitmask"] = _parse_kv_list(value)
        elif key == "increment":
            try:
                meta["increment"] = float(value)
            except ValueError:
                pass

    if "description" not in meta:
        text = _join_prose(prose)
        if text:
            meta["description"] = text
    return meta


def _join_prose(lines: list[str]) -> str:
    """Reflow comment prose into paragraphs.

    A Lua comment is hard-wrapped to the source's column limit; those line
    breaks are an artifact of the file, not of the sentence. Preserving them
    renders as ragged text that wraps twice — once where the author's editor
    wrapped, again at the panel width. Single newlines are therefore joined
    into spaces and blank lines kept as paragraph breaks, which is what the
    author actually meant.
    """
    paragraphs: list[str] = []
    current: list[str] = []
    for line in lines:
        if line:
            current.append(line)
        elif current:
            paragraphs.append(" ".join(current))
            current = []
    if current:
        paragraphs.append(" ".join(current))
    return "\n\n".join(paragraphs).strip()


# --- merged store -------------------------------------------------------------

class MetaStore:
    """Lazily-loaded, merged metadata for every parameter the FC might report."""

    def __init__(self, pdef_path: str | Path, defaults_path: str | Path,
                 lua_paths: Iterable[str | Path]):
        self._pdef_path = pdef_path
        self._defaults_path = defaults_path
        self._lua_paths = list(lua_paths)
        self._merged: Optional[dict[str, dict]] = None
        self._stats: dict[str, int] = {}

    def load(self, force: bool = False) -> dict[str, dict]:
        if self._merged is not None and not force:
            return self._merged
        pdef = load_pdef(self._pdef_path)
        defaults = load_defaults(self._defaults_path)
        lua = load_lua(self._lua_paths)

        merged: dict[str, dict] = {}
        for name, meta in pdef.items():
            merged[name] = {**meta, "source": "ardupilot"}
        for name, value in defaults.items():
            merged.setdefault(name, {"source": "ardupilot"})["default"] = value
        # Lua last: a script's own documentation and default beat anything an
        # identically-named ArduPilot param would have contributed.
        for name, meta in lua.items():
            merged.setdefault(name, {}).update(meta)

        self._merged = merged
        self._stats = {"ardupilot": len(pdef), "defaults": len(defaults), "lua": len(lua)}
        log.info("param metadata: %d documented, %d defaults, %d from lua",
                 len(pdef), len(defaults), len(lua))
        return merged

    def get(self, name: str) -> dict:
        return self.load().get(name, {})

    def stats(self) -> dict:
        self.load()
        return dict(self._stats)
