"""The argv that launches pi itself, resolved the same way everywhere."""

import pi_platform


class PiCommand:
    """A bare `pi` is a shell shim, so every launch goes through one seam."""

    def __init__(self, environment=None):
        self._process = pi_platform.ProcessControl(environ=dict(environment or {}))

    def fresh(self, argv=None, name=None):
        """A new conversation: an explicit argv, or a plain `pi`. A pi
        launch given a name opens under it, so /resume and the title show
        it; any other command is the caller's and runs as given."""
        title = ["--name", name] if name else []
        if not argv:
            return self._process.pi_argv(title)
        if argv[0] == "pi":
            return self._process.pi_argv(title + list(argv[1:]))
        return list(argv)

    def task(self, text, name):
        """A fresh conversation that opens on one task, as literal text.

        pi reads its positional words as the first prompt, but it still
        parses options and `@file` arguments there, so `--` makes a
        `--help` or `-p` task text instead of an option, and a leading
        `@` is spaced so a task naming a file stays a sentence. The
        conversation opens under `name`, so it is never nameless.
        """
        if text.startswith("@"):
            text = " " + text
        return self._process.pi_argv(["--name", name, "--", text])

    def resume(self, file, message=None):
        """The argv pair for hosting a conversation file, and its durable
        form: the message is a legacy compatibility hook and is never
        recorded, so a revive starts idle at the prompt."""
        arguments = ["--session", file]
        if message:
            arguments = arguments + [message]
        return self._process.pi_argv(arguments), \
            self._process.pi_argv(["--session", file])
