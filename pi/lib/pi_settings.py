"""Package settings: reading a package's namespace out of the pi settings
file, and the value grammar every settings reader shares.

pi keeps user configuration in `<agent-dir>/settings.json`; a pi package
adds its own top-level namespace object there (for pi-daemon: "piDaemon").
This module reads that section through the guarded JSON reader. Precedence
belongs to the declaration that names each variable and stored key, so this
module only reads the namespace and decodes a value the same way the dock
does.
"""

import math
import os
import re


_NUMBER = re.compile(
    r"^(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$")


class SettingValue:
    """The value grammar the dock and the service share."""

    @staticmethod
    def flag(raw):
        if isinstance(raw, bool):
            return raw
        if not isinstance(raw, str):
            raise ValueError("a flag is a boolean or its spelling")
        text = raw.strip().lower()
        if text in ("1", "true", "yes", "on"):
            return True
        if text in ("0", "false", "no", "off"):
            return False
        raise ValueError("a flag is a boolean or its spelling")

    @staticmethod
    def number(raw):
        """A finite, non-negative decimal, never a boolean."""
        if isinstance(raw, bool) or raw is None:
            raise ValueError("a number is required")
        if isinstance(raw, str):
            if not _NUMBER.match(raw.strip()):
                raise ValueError("a number is required")
            raw = raw.strip()
        elif not isinstance(raw, (int, float)):
            raise ValueError("a number is required")
        value = float(raw)
        if not math.isfinite(value) or value < 0:
            raise ValueError("a finite number >= 0 is required")
        return value

    @classmethod
    def integer(cls, raw):
        value = cls.number(raw)
        if value != int(value) or value > 2 ** 53 - 1:
            raise ValueError("a whole number is required")
        return int(value)


class PackageSettings:
    """A read-only view of one top-level settings namespace."""

    def __init__(self, section, environ=None):
        self._section = section if isinstance(section, dict) else {}
        self._environ = os.environ if environ is None else environ

    @classmethod
    def from_file(cls, path, namespace, environ=None):
        # Imported lazily: pi_platform is loaded from the same lib dir
        # the daemon puts on sys.path, and keeping this module importable
        # on its own avoids a circular import at daemon load time.
        from pi_platform import AtomicStateFile
        top = AtomicStateFile(path).read_dict()
        return cls(top.get(namespace), environ)

    def section(self):
        """The namespace's own object, as the dock's store sees it."""
        return dict(self._section)
