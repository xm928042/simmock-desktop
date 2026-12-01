"""Bilingual (Chinese + English) error primitives."""

from __future__ import annotations

import re
from dataclasses import dataclass

_CJK_ANY = re.compile(r"[㐀-䶿一-鿿豈-﫿]")


@dataclass(frozen=True)
class BilingualText:
    """Pair of Simplified Chinese and pure English messages."""

    zh: str
    en: str


class BilingualValueError(ValueError):
    """`ValueError` whose `str(err)` is Chinese and `.en` is English."""

    def __init__(self, message: str, en: str = "") -> None:
        super().__init__(message)
        self.en = en


class BilingualError(BilingualValueError):
    """Keyed bilingual error used across simmock_engine modules."""

    def __init__(self, key: str, zh: str, en: str = "") -> None:
        super().__init__(zh, en)
        self.key = key
        self.zh = zh


def en_of(exc: BaseException, fallback: str) -> str:
    """Return the English message of an exception without leaking CJK characters."""
    en = getattr(exc, "en", "")
    if isinstance(en, str) and en.strip() and not _CJK_ANY.search(en):
        return en
    text = str(exc) or ""
    if text.strip() and not _CJK_ANY.search(text):
        return text
    return fallback
