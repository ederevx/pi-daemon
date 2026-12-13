"""The one settings declaration the dock and the service both read.

`declarations.json` is written by the extension and shipped beside it. This
module validates the rows the service owns and resolves each from the same
sources the dock uses: the declared variables in order, then the agent's
settings section, then the declared default.
"""

import json
import os

from .declared_row import DeclaredRow

DECLARATION_PATH = os.path.join(
    os.path.dirname(os.path.realpath(__file__)), os.pardir, os.pardir,
    "extensions", "settings", "declarations.json")


class SettingDeclarations:
    """The validated service rows and the namespace they are stored under."""

    def __init__(self, raw):
        namespace = raw["namespace"]
        self._namespace = namespace["key"]
        self._rows = tuple(
            DeclaredRow(row) for row in raw["settings"] if "service" in row)
        self._by_field = {row.field: row for row in self._rows}
        # Each row's own limits, so an override is held to the same bound the
        # declaration states instead of a second copy of that bound here.
        self._limits = {row["service"]["field"]: row
                        for row in raw["settings"] if "service" in row}

    @classmethod
    def load(cls, path=DECLARATION_PATH):
        with open(path, "r", encoding="utf-8") as handle:
            return cls(json.load(handle))

    def namespace_key(self):
        return self._namespace

    def rows(self):
        return self._rows

    def fields(self):
        return frozenset(self._by_field)

    def id_for(self, field):
        return self._by_field[field].id

    def field_default(self, field):
        row = self._by_field[field]
        return row.field_value(row.default)

    def field_minimum(self, field):
        """The lowest value this row admits, when it declares one."""
        return self._limits[field].get("min")

    def values(self, environ, section):
        """Every service row a source supplies, in field units."""
        values = {}
        for row in self._rows:
            value = row.resolve(environ, section)
            if value is not None:
                values[row.field] = row.field_value(value)
        return values
