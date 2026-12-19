"""題材と出典の ID の形。

ID は控えの保存先（.cache/snapshots/<題材>/<出典>/）の path にそのまま使う。path の区切り・..・絶対 path を
含む ID を通すと、置き場の外に書けてしまうので、使える文字を絞る。
"""
from __future__ import annotations

import re

MAX_LEN = 64
_SAFE = re.compile(r"[A-Za-z0-9][A-Za-z0-9._-]*")


def is_safe_id(value: object) -> bool:
    """英数字・-・_・. だけ（先頭は英数字・.. を含まない・64 字まで）。"""
    return isinstance(value, str) and len(value) <= MAX_LEN and ".." not in value and _SAFE.fullmatch(value) is not None
