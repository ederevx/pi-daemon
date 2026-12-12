"""One declared row: its variables, bounds, unit and service field."""

from pi_settings import SettingValue


def _lookup(section, key):
    """Read a dotted key, the shape the dock's store uses."""
    cursor = section
    for part in key.split("."):
        if not isinstance(cursor, dict):
            return None
        cursor = cursor.get(part)
    return cursor


class DeclaredRow:
    """One service row: its variables, bounds, unit and field mapping."""

    def __init__(self, raw):
        self.id = raw["id"]
        self.kind = raw["kind"]
        self.integer = bool(raw.get("integer"))
        self.default = raw["default"]
        self.minimum = raw.get("min")
        self.maximum = raw.get("max")
        self.env = tuple(raw.get("env") or ())
        service = raw["service"]
        self.field = service["field"]
        self.scale = service.get("scale", 1)

    def resolve(self, environ, section):
        """The first valid value, in the dock's precedence order."""
        for entry in self.env:
            raw = environ.get(entry["name"])
            if raw is None or raw == "":
                continue
            value = self._decode(raw, entry.get("divisor"))
            if value is not None:
                return value
        raw = _lookup(section, self.id)
        if raw is None or raw == "":
            return None
        return self._decode(raw, None)

    def field_value(self, value):
        """The row's value in the service field's own unit."""
        if self.scale == 1:
            return value
        scaled = value * self.scale
        return int(scaled) if isinstance(self.default, int) else scaled

    def _decode(self, raw, divisor):
        try:
            if divisor is not None:
                value = SettingValue.number(raw) / divisor
            elif isinstance(self.default, bool):
                return SettingValue.flag(raw)
            elif self.integer:
                value = SettingValue.integer(raw)
            else:
                value = SettingValue.number(raw)
        except ValueError:
            return None
        if self.minimum is not None and value < self.minimum:
            return None
        if self.maximum is not None and value > self.maximum:
            return None
        return value
