#!/usr/bin/env python3
"""The runner's own numbers, declared once and read where they are used.

A probe budget, a stop grace, a per-file deadline and the interval a
stopped job is polled at are operational tuning, not protocol: every
suite gets the same defaults, and an operator may change them for one
invocation without editing a repository. A value arriving from the
environment is whole seconds and must be positive and finite, because a
zero deadline would report a timeout that never happened.

`FIELDS` is the only declaration: the constructor's defaults, and the
variables an operator may set, are read from it.

Nothing here decides concurrency: that is the host's own answer, read by
`capacity`.
"""

import math
import os

# Field: (variable an operator may set, default). A field with no variable
# is this owner's own policy, not something a caller tunes per run.
FIELDS = {
    "probe_timeout": ("PI_TEST_PROBE_TIMEOUT_SECONDS", 5.0),
    "stop_grace": ("PI_TEST_STOP_GRACE_SECONDS", 5.0),
    "timeout": ("PI_TEST_TIMEOUT_SECONDS", 120.0),
    "poll_interval": (None, 0.02),
    "jobs": ("PI_TEST_JOBS", None),
}

# Durations an operator may set. External configuration is whole seconds: a
# sub-second deadline is a test fixture's business, not an invocation's.
WHOLE_SECONDS = ("probe_timeout", "stop_grace", "timeout")


def defaults():
    """Every field's declared default, keyed by field."""
    return {field: declared[1] for field, declared in FIELDS.items()}


class Configuration:
    """Every operational number one invocation reads, resolved once."""

    def __init__(self, **values):
        declared = defaults()
        unknown = sorted(set(values) - set(declared))
        if unknown:
            raise ValueError("unknown configuration: %s" % (", ".join(unknown),))
        resolved = dict(declared, **values)
        for field, value in resolved.items():
            if field == "jobs":
                if value is not None and (type(value) is not int or value < 1):
                    raise ValueError(
                        "the job request must be a positive whole number")
                setattr(self, field, value)
            elif field == "poll_interval":
                setattr(self, field, _positive("poll interval", value))
            else:
                setattr(self, field, _positive(field.replace("_", " "), value))

    @classmethod
    def from_environment(cls, inherited=None):
        """The declared defaults, overridden by what the operator set."""
        environment = os.environ if inherited is None else inherited
        values = {}
        for field, (variable, _) in FIELDS.items():
            if variable is None:
                continue
            text = environment.get(variable)
            if text is None or not text.strip():
                continue
            values[field] = _read(field, variable, text.strip())
        return cls(**values)

    def document(self):
        """What this invocation resolved, for the report."""
        return {field: getattr(self, field) for field in FIELDS}


def _read(field, variable, text):
    """One whole-second (or whole-count) value from the environment."""
    try:
        number = int(text)
    except ValueError:
        raise ValueError("%s must be a whole number" % (variable,))
    if field == "jobs":
        if number < 1:
            raise ValueError("%s must be positive" % (variable,))
        return number
    if field not in WHOLE_SECONDS:
        raise ValueError("%s is not an operator setting" % (variable,))
    return _positive(variable, number)


def _positive(name, value):
    """A finite, strictly positive number of seconds."""
    if type(value) not in (int, float) or not math.isfinite(value) or value <= 0:
        raise ValueError("a %s must be a finite positive number" % (name,))
    return float(value)
