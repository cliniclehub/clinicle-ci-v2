"""The deliberate bugs test_audit_parity.py puts into a copy of dataprotection/audit.py, one at a time; each must make
some case of the corpus differ from Node's own writer. The first group is the Slice 6 spec's sixteen (section 3, T6;
its "or" items each stand alone); the rest cover key order, hash length, the newline, the rotation threshold, trimEnd,
the restart rule and the other choices the port makes to match Node. Each bug is a list of (text, replacement) pairs,
and each text must occur exactly once in audit.py, so a bug that no longer applies fails loudly instead of passing.
"""

from __future__ import annotations

_BS = chr(92)  # a backslash, kept out of this file's own escapes
_UPPERCASE_ESCAPES = (
    '    return re.sub(r"' + _BS * 2 + 'u(d[89a-f][0-9a-f]{2})", lambda m: "' + _BS * 2 + 'u" + m[1].upper(), '
    "cast(str, js_json_dumps(fields)))"
)

MUTANTS: dict[str, list[tuple[str, str]]] = {
    # The spec's sixteen (those the writer's fixes made moot are replaced by the like bug in what took their place).
    "rstrip-for-trimEnd": [
        (
            "        line = js_trim_end(utf8_decode(raw, strip_bom=False))",
            "        line = utf8_decode(raw, strip_bom=False).rstrip()",
        ),
        (
            "            row = js_trim_end(part[: cuts[0]] if cuts else part)",
            "            row = (part[: cuts[0]] if cuts else part).rstrip()",
        ),
        (r"""last = js_trim_end(text).rsplit("\n", 1)[-1]""", r"""last = text.rstrip().rsplit("\n", 1)[-1]"""),
    ],
    "hash-of-raw-bytes": [
        (
            "            return True, head\n        last = False",
            "            raw = raw.rstrip(bytes([32, 9, 13, 11, 12]))\n"
            "            return True, ChainHead(head.seq, hashlib.sha256(raw).hexdigest()[:32])\n        last = False",
        ),
    ],
    "hash-of-line-and-newline": [
        ("self._chain = ChainHead(seq, hash_of(line))", r"""self._chain = ChainHead(seq, hash_of(line + "\n"))"""),
    ],
    "hash-64-hex": [("hexdigest()[:32]", "hexdigest()")],
    "rotate-at-or-above": [("os.lstat(path).st_size > ROTATE_AT", "os.lstat(path).st_size >= ROTATE_AT")],
    "rotation-keeps-one": [("    while free < ROTATED_KEPT and", "    while free < 1 and")],
    "seq-as-python-int": [
        (
            '    return ChainHead(float(seq[1]), hash_of(last)), ""',
            '    return ChainHead(int(seq[1]) if seq[1].lstrip("-").isdigit() else float(seq[1]), hash_of(last)), ""',
        ),
        ("seq = (chain.seq if chain is not None else 0.0) + 1.0", "seq = (chain.seq if chain is not None else 0) + 1"),
    ],
    "python-json-loads": [
        (
            "    parsed = _scan_json(last, _SEQ_KEY)\n"
            "    if parsed is None:\n"
            '        return None, "its last line is not JSON (a torn or foreign tail)"\n'
            "    kind, found = parsed\n"
            '    seq = found.get("seq") if kind == "object" else None\n'
            '    if seq is None or seq[0] != "number":\n'
            '        return None, "its last line has no numeric seq"\n'
            '    return ChainHead(float(seq[1]), hash_of(last)), ""',
            "    try:\n"
            "        value = json.loads(last)\n"
            "    except ValueError:\n"
            '        return None, "not JSON"\n'
            '    number = value.get("seq") if isinstance(value, dict) else None\n'
            "    if not isinstance(number, int | float) or isinstance(number, bool):\n"
            '        return None, "no numeric seq"\n'
            '    return ChainHead(float(number), hash_of(last)), ""',
        ),
    ],
    "bool-taken-as-number": [
        ('if seq is None or seq[0] != "number":', 'if seq is None or seq[0] not in ("number", "true", "false"):'),
        (
            'return ChainHead(float(seq[1]), hash_of(last)), ""',
            'return ChainHead(float({"true": 1, "false": 0}.get(seq[1], seq[1])), hash_of(last)), ""',
        ),
    ],
    "chain-advanced-before-the-write": [
        (
            "            _write_all(fd, data)\n",
            "            self._chain = ChainHead(seq, hash_of(line))\n            _write_all(fd, data)\n",
        ),
    ],
    "two-writes": [
        (
            "            _write_all(fd, data)\n",
            "            _write_all(fd, data[:-1])\n            _write_all(fd, data[-1:])\n",
        ),
    ],
    "buffered-write": [
        (
            "            _write_all(fd, data)\n",
            '            with os.fdopen(os.dup(fd), "ab") as handle:\n                handle.write(data)\n',
        ),
    ],
    "open-without-O_NOFOLLOW": [
        ("os.O_RDWR | os.O_APPEND | os.O_CREAT | os.O_NOFOLLOW", "os.O_RDWR | os.O_APPEND | os.O_CREAT"),
    ],
    "ensure-ascii": [
        (
            "    return cast(str, js_json_dumps(fields))",
            '    return json.dumps(json.loads(cast(str, js_json_dumps(fields))), separators=(",", ":"))',
        ),
    ],
    "spaces-after-separators": [
        (
            "    return cast(str, js_json_dumps(fields))",
            "    return json.dumps(json.loads(cast(str, js_json_dumps(fields))), ensure_ascii=False)",
        ),
    ],
    "uppercase-surrogate-escape": [("    return cast(str, js_json_dumps(fields))", _UPPERCASE_ESCAPES)],
    "older-log-never-read": [
        ('        return _head_in(_read_regular(_node_path(file + ".1")))[1]', "        return None"),
    ],
    "at-restamped": [
        (
            "    fields.update(record)",
            "    fields.update(record)\n"
            '    if "at" in fields:\n'
            '        fields["at"] = __import__("datetime").datetime.now(__import__("datetime").UTC).isoformat()',
        ),
    ],
    "failed-row-retried": [
        (
            "    def __call__(self, record: Mapping[str, object]) -> None:\n        self._kept = False\n        try:",
            "    def __call__(self, record: Mapping[str, object]) -> None:\n"
            '        retry = self.__dict__.pop("_retry", None)\n'
            "        if retry is not None:\n"
            "            self._once(retry)\n"
            "        self._once(record)\n"
            "\n"
            "    def _once(self, record: Mapping[str, object]) -> None:\n"
            "        self._kept = False\n"
            "        try:",
        ),
        (
            "            self._warned.add(self._kept)",
            "            self._warned.add(self._kept)\n            self._retry = record",
        ),
    ],
    "opened-anchor-at-seq-plus-1": [
        (
            'f"audit chain opened at {self._at()}"',
            'f"audit chain opened at seq={js_number((self._chain.seq if self._chain else 0.0) + 1)} "\n'
            '                    f"head={_head_text(self._chain)} folder={self._folder}"',
        ),
    ],
    # Beyond the spec's list.
    "seq-and-prev-after-the-record": [
        (
            '    fields: dict[str, object] = {"seq": seq, "prev": prev}\n    fields.update(record)',
            '    fields: dict[str, object] = dict(record)\n    fields.update({"seq": seq, "prev": prev})',
        ),
    ],
    "hash-16-hex": [("hexdigest()[:32]", "hexdigest()[:16]")],
    "crlf-newline": [(r"""_utf8(line + "\n")""", r"""_utf8(line + "\r\n")""")],
    "no-newline": [(r"""_utf8(line + "\n")""", "_utf8(line)")],
    "rotate-at-5-000-000": [("ROTATE_AT: Final = 5 * 1024 * 1024", "ROTATE_AT: Final = 5 * 1000 * 1000")],
    "strip-for-trimEnd": [
        (
            "        line = js_trim_end(utf8_decode(raw, strip_bom=False))",
            "        line = utf8_decode(raw, strip_bom=False).strip()",
        ),
    ],
    "trim-for-trimEnd": [
        (
            "        line = js_trim_end(utf8_decode(raw, strip_bom=False))",
            '        line = __import__("clinicle_app.core.jscompat", fromlist=["js_trim"]).js_trim('
            "utf8_decode(raw, strip_bom=False))",
        ),
    ],
    "restart-at-seq-0": [
        (
            "seq = (chain.seq if chain is not None else 0.0) + 1.0",
            "seq = (chain.seq if chain is not None else -1.0) + 1.0",
        ),
    ],
    # The writer as it was before: a torn tail begins the chain again.
    "restart-after-a-torn-tail": [("        last = False\n", "        return True, None\n")],
    "no-look-into-a-torn-row-s-line": [
        (r"""(line, *reversed(re.split(r'(?=\{"seq":)', line)))""", "(line,)"),
    ],
    "first-row-of-a-line-taken": [("*reversed(re.split(", "*list(re.split(")],
    "row-before-short-cuts-not-found": [("js_trim_end(part[: cuts[0]] if cuts else part)", "js_trim_end(part)")],
    "short-cuts-unbounded": [("    while len(found) < _SHORT_CUTS:\n", "    while True:\n")],
    "walk-back-takes-any-json": [("            if _ROW.match(row) and", "            if")],
    "older-log-read-only-when-the-live-one-is-absent": [
        ("        if found:\n            return head\n", "        return head\n"),
    ],
    "unreadable-log-goes-to-the-older-one": [
        ("    except FileNotFoundError:\n        pass", "    except OSError:\n        pass")
    ],
    "tail-read-through-a-symlink": [("os.open(path, os.O_RDONLY | os.O_NOFOLLOW)", "os.open(path, os.O_RDONLY)")],
    "opened-before-the-read": [
        (
            "                self._folder = folder_id(_dirname(self._file))\n",
            "                self._opened = True\n                self._folder = folder_id(_dirname(self._file))\n",
        ),
    ],
    "bom-stripped": [
        (
            "        line = js_trim_end(utf8_decode(raw, strip_bom=False))",
            "        line = js_trim_end(utf8_decode(raw, strip_bom=True))",
        ),
    ],
    "makedirs-for-mkdirSync": [
        (
            "            _mkdirp(_node_path(_dirname(self._file)), 0o700)",
            "            os.makedirs(_node_path(_dirname(self._file)), 0o700, exist_ok=True)",
        ),
    ],
    "statSync-for-lstatSync": [("os.lstat(path).st_size > ROTATE_AT", "os.stat(path).st_size > ROTATE_AT")],
    "rotation-errors-ignored": [
        ('                if _code(error) != "ENOENT":\n                    raise', "                pass"),
    ],
    "warns-on-every-failure": [("            if self._kept not in self._warned:", "            if True:")],
    "one-warning-for-rows-kept-and-lost": [
        ("            self._warned.add(self._kept)", "            self._warned |= {False, True}"),
    ],
    # What a short or failed write, rotation and the anchors' folder now do.
    "short-write-not-continued": [
        ("        view = view[written:]\n", '        raise _ShortWrite(total, OSError(errno.EIO, "short"))\n'),
    ],
    "newline-not-added-after-an-unfinished-row": [('(b"\\n" if unfinished else b"") + ', "")],
    "chain-advanced-past-a-partial-row": [("short.written < len(data) - 1", "short.written == 0")],
    "whole-row-without-its-newline-lost": [("short.written < len(data) - 1", "short.written < len(data)")],
    "rotation-keeps-nineteen": [("ROTATED_KEPT: Final = 20", "ROTATED_KEPT: Final = 19")],
    "rotation-moves-past-a-free-number": [
        ('    while free < ROTATED_KEPT and _taken(f"{file}.{free}"):', "    while free < ROTATED_KEPT:"),
    ],
    "anchors-without-a-folder": [
        ("head={_head_text(self._chain)} folder={self._folder}", "head={_head_text(self._chain)}")
    ],
    "folder-of-the-path-as-given": [("_node_path(_resolve(folder))", "_node_path(folder)")],
    "folder-with-links-followed": [("_node_path(_resolve(folder))", "os.path.realpath(_node_path(folder))")],
    "folder-32-hex": [("hexdigest()[:16]", "hexdigest()[:32]")],
}


def mutate(source: str, name: str) -> str:
    """audit.py's source with one deliberate bug in it."""
    for text, replacement in MUTANTS[name]:
        count = source.count(text)
        if count != 1:
            raise AssertionError(f"{name}: {text[:70]!r} occurs {count} times in audit.py")
        source = source.replace(text, replacement)
    return source
