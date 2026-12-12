#!/usr/bin/env python3
"""The service resolves the nine daemon rows from the shared declaration."""

import contextlib
import io
import json
import os
import sys
import tempfile
import unittest

REPO = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, os.path.join(REPO, "pi", "lib"))

import isolation

ISOLATION = isolation.ScratchEnvironment()
ISOLATION.apply()

from pi_daemon.config import DECLARATIONS, FLOORS, RANGES, ServiceConfig
from pi_settings import SettingValue

FIXTURE = os.path.join(REPO, "tests", "fixtures", "settings-parity.json")


class ParityTests(unittest.TestCase):
    """The fixture the dock resolves also drives every service field."""

    def setUp(self):
        self.agent = tempfile.mkdtemp(dir=ISOLATION.path("temp"))

    def load(self, case):
        with open(os.path.join(self.agent, "settings.json"), "w",
                  encoding="utf-8") as handle:
            json.dump({"piDaemon": case["stored"]}, handle)
        environment = dict(ISOLATION.environment())
        environment["PI_CODING_AGENT_DIR"] = self.agent
        for row in DECLARATIONS.rows():
            for entry in row.env:
                environment.pop(entry["name"], None)
        environment.update(case["env"])
        return ServiceConfig.load(environ=environment)

    def test_the_shared_fixture_reaches_every_service_field(self):
        with open(FIXTURE, "r", encoding="utf-8") as handle:
            cases = json.load(handle)
        for case in cases:
            with self.subTest(case=case["name"]):
                loaded = self.load(case)
                for row in DECLARATIONS.rows():
                    want = case["expect"].get(row.id)
                    if want is None:
                        continue
                    expected = row.field_value(want["value"])
                    self.assertEqual(getattr(loaded, row.field), expected,
                                     f"{case['name']}: {row.field}")


class DeclarationTests(unittest.TestCase):
    """The declaration owns the service rows' identity and bounds."""

    def test_the_defaults_come_from_the_declaration(self):
        defaults = ServiceConfig()
        for row in DECLARATIONS.rows():
            self.assertEqual(
                getattr(defaults, row.field),
                DECLARATIONS.field_default(row.field), row.field)

    def test_no_declared_field_keeps_a_second_bound(self):
        for field in DECLARATIONS.fields():
            self.assertNotIn(field, RANGES, field)
            self.assertNotIn(field, FLOORS, field)

    def test_the_namespace_comes_from_the_declaration(self):
        with open(os.path.join(
                REPO, "pi", "extensions", "settings", "declarations.json"),
                "r", encoding="utf-8") as handle:
            raw = json.load(handle)
        self.assertEqual(DECLARATIONS.namespace_key(),
                         raw["namespace"]["key"])

    def test_one_value_grammar(self):
        self.assertIs(SettingValue.flag("yes"), True)
        self.assertIs(SettingValue.flag(" OFF "), False)
        for raw in (1, None, [], "banana"):
            with self.assertRaises(ValueError):
                SettingValue.flag(raw)
        self.assertEqual(SettingValue.number(" 12 "), 12.0)
        self.assertEqual(SettingValue.number("1e1"), 10.0)
        for raw in ("0x10", "1_000", "", " ", -1, True, None, [12]):
            with self.assertRaises(ValueError):
                SettingValue.number(raw)
        self.assertEqual(SettingValue.integer("12"), 12)
        for raw in ("1.5", "9007199254740992"):
            with self.assertRaises(ValueError):
                SettingValue.integer(raw)


class ServiceFileTests(unittest.TestCase):
    """The service file keeps its undeclared fields and only those."""

    def test_a_declared_field_in_the_service_file_is_ignored(self):
        directory = tempfile.mkdtemp(dir=ISOLATION.path("temp"))
        settings = os.path.join(directory, "settings.json")
        with open(settings, "w", encoding="utf-8") as handle:
            json.dump({"daemon": {"transcript_gc_automatic": True,
                                  "record_cap": 9}}, handle)
        errors = io.StringIO()
        with contextlib.redirect_stderr(errors):
            loaded = ServiceConfig.load(settings, environ={
                "PI_CODING_AGENT_DIR": directory})
        self.assertIs(loaded.transcript_gc_automatic,
                      ServiceConfig().transcript_gc_automatic)
        self.assertEqual(loaded.record_cap, 9)
        self.assertIn(
            "pi-daemon: settings.json daemon.transcript_gc_automatic is "
            "ignored; set piDaemon.transcriptGcAutomatic in the agent "
            "settings",
            errors.getvalue())


if __name__ == "__main__":
    unittest.main()
