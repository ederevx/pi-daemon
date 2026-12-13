"""The one test scheduler every pi extension repository runs.

A suite is a list of test files and these modules run them: one process
per file, at most one per usable processor, in the order the manifest
declares. Nothing here knows what a test is, so the same code schedules
Python modules, TypeScript files and whole commands.

This directory is vendored whole into each consumer repository and
compared byte for byte against the owner's tag, so a change belongs here
first and never in a copy.
"""
