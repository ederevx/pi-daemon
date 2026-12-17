"""Validated configuration snapshots; one immutable record per owner."""

import json
import os
import sys
from dataclasses import dataclass

from pi_settings import SettingValue

from .declarations import SettingDeclarations

ENV_PREFIX = "PI_DAEMON_"

# The nine rows the agent's settings surface also shows are declared once,
# in the extension, and read here through the same declaration.
DECLARATIONS = SettingDeclarations.load()

def _declared_float(field):
    return float(DECLARATIONS.field_default(field))


def _declared_int(field):
    return int(DECLARATIONS.field_default(field))


def _declared_bool(field):
    return bool(DECLARATIONS.field_default(field))


# Comms fields whose zero would stop mail rather than disable a feature;
# every other value keeps its own semantics, including zero.
RANGES = {
    "reload_poll": 0.0,
    "comms_message_ttl": 0.0,
    "comms_result_ttl": 0.0,
    "comms_max_ttl": 0.0,
    "comms_payload_bytes": 0,
    "comms_store_bytes": 0,
    "comms_recipient_cap": 0,
    "comms_messages_per_recipient": 0,
    "comms_page_messages": 0,
    "comms_outbound_queue": 0,
    "comms_request_id_limit": 0,
    "comms_kind_limit": 0,
    "comms_agent_id_limit": 0,
    "comms_frame_margin": 255,
    "comms_wait_max": 0.0,
    "comms_wait_cap": 0,
    "comms_waits_per_connection": 0,
    "comms_spawn_records": 0,
    "comms_peer_retention": 0.0,
    "comms_peer_ready_timeout": 0.0,
    "comms_peer_request_timeout": 0.0,
    "comms_peer_probe_interval": 0.0,
    "comms_peer_reconnect_initial": 0.0,
    "comms_peer_reconnect_max": 0.0,
    "comms_peer_keepalive_interval": 0,
    "comms_peer_keepalive_failures": 0,
    "comms_peer_clock_skew": 0.0,
    "comms_peer_cap": 0,
    "comms_peer_outbox_records": 0,
    "comms_peer_inbound_records": 0,
    "comms_peer_stderr_bytes": 0,
    "comms_session_page": 0,
    "session_maintenance_interval": 0.0,
    "transcript_gc_batch": 0,
}

# Fields that legitimately take zero, with the lowest value each accepts;
# zero disables a window, and leaves a claim no grace.
FLOORS = {
    "reap_claim_grace": 0.0,
}

# Fields that take one word of a fixed set; any other word falls through.
CHOICES = {
    "relay_size_policy": ("smallest", "latest"),
}


@dataclass(frozen=True)
class ServiceConfig:
    """Every operational default the service reads, resolved once."""

    state_dir: str = ""
    runtime_dir: str = ""
    settings_path: str = ""
    frame_bytes: int = 65536
    read_chunk_bytes: int = 8192
    backlog: int = 16
    accept_poll: float = 0.25
    connect_timeout: float = 2.0
    probe_timeout: float = 1.0
    drain_grace: float = 2.0
    cancel_grace: float = 2.0
    stop_grace: float = 5.0
    max_running: int = 32
    max_wait: float = 600.0
    record_cap: int = 200
    output_cap: int = 1048576
    file_mode: int = 0o600
    write_retries: int = 5
    write_retry_delay: float = 0.05
    shell: str = ""
    default_cols: int = 120
    default_rows: int = 40
    master_chunk_bytes: int = 65536
    relay_buffer_bytes: int = 262144
    relay_tick: float = 0.05
    # One PTY has one size: "smallest" gives every attached terminal a
    # frame it can show whole, "latest" follows the last terminal resized.
    relay_size_policy: str = "smallest"
    # A repaint nudge holds the off-size this long: pi's redraw follows the
    # change event, and two changes in one instant coalesce into none.
    repaint_tick: float = 0.05
    settle_grace: float = 1.0
    # A reload round waits this long for a hosted extension to take its
    # request, then types the command into the PTY instead.
    reload_grace: float = 2.0
    reload_poll: float = 0.05
    history_limit: int = 4
    session_store_root: str = ""
    # A detached, model-idle session is asked to reap itself after this
    # long; a zero window disables the request, never the session.
    session_reap_idle_hours: float = _declared_float("session_reap_idle_hours")
    # A claimed run that is still idle this long after its last state
    # change went on living: the ending the claim named never came.
    reap_claim_grace: float = 60.0
    session_maintenance_interval: float = 60.0
    # A conversation nobody has touched for this long is deleted; a zero
    # window disables deletion rather than expiring everything at once.
    gc_idle_hours: float = _declared_float("gc_idle_hours")
    transcript_gc_automatic: bool = _declared_bool("transcript_gc_automatic")
    # The operator's acceptance that the timer, not a review, deletes the
    # aged conversations this daemon hosted. It never widens which ones;
    # transcript_gc_unbacked does.
    transcript_gc_exclusive: bool = _declared_bool("transcript_gc_exclusive")
    # The operator's declaration that pi's /resume store is the daemon's to
    # clean: a conversation no stopped record backs becomes a candidate too.
    # It never schedules a sweep; the two flags above still own the timer.
    transcript_gc_unbacked: bool = _declared_bool("transcript_gc_unbacked")
    transcript_gc_interval: float = 3600.0
    transcript_gc_batch: int = 32
    comms_message_ttl: float = 120.0
    comms_result_ttl: float = 3600.0
    comms_max_ttl: float = 86400.0
    comms_dedupe_ttl: float = 86400.0
    comms_payload_bytes: int = 32768
    comms_store_bytes: int = 16777216
    comms_recipient_cap: int = 256
    comms_mailbox_idle_seconds: int = _declared_int(
        "comms_mailbox_idle_seconds")
    comms_messages_per_recipient: int = 256
    comms_page_messages: int = 64
    comms_outbound_queue: int = 256
    comms_request_id_limit: int = 200
    comms_kind_limit: int = 64
    comms_agent_id_limit: int = 128
    comms_frame_margin: int = 1024
    comms_wait_max: float = 60.0
    comms_wait_cap: int = 256
    comms_waits_per_connection: int = 1
    comms_spawn_records: int = 1024
    comms_session_page: int = 50
    comms_session_control: bool = True
    comms_port: int = 0
    comms_peer_retention: float = 86400.0
    comms_peer_ssh_command: str = "ssh"
    comms_peer_ready_timeout: float = 5.0
    comms_peer_request_timeout: float = 5.0
    comms_peer_probe_interval: float = 15.0
    comms_peer_reconnect_initial: float = 1.0
    comms_peer_reconnect_max: float = 60.0
    comms_peer_keepalive_interval: int = 5
    comms_peer_keepalive_failures: int = 2
    comms_peer_clock_skew: float = 5.0
    comms_peer_cap: int = 32
    comms_peer_outbox_records: int = 1024
    comms_peer_inbound_records: int = 1024
    comms_peer_stderr_bytes: int = 8192
    revision: int = 0

    @classmethod
    def load(cls, settings_path=None, environ=None, overrides=None):
        environment = dict(os.environ if environ is None else environ)
        settings = _read_settings(settings_path)
        values = {}
        for name, default in cls().items():
            if name in DECLARATIONS.fields():
                continue
            for supplied in (environment.get(ENV_PREFIX + name.upper()),
                             settings.get(name)):
                if supplied is None:
                    continue
                try:
                    values[name] = _coerce(name, supplied, default)
                except ValueError:
                    continue
                break
        if settings_path is not None:
            values["settings_path"] = str(settings_path)
        for field in DECLARATIONS.fields():
            if field in settings:
                print(
                    f"pi-daemon: settings.json daemon.{field} is ignored; "
                    f"set {DECLARATIONS.namespace_key()}.{DECLARATIONS.id_for(field)} "
                    "in the agent settings", file=sys.stderr)
        values.update(
            DECLARATIONS.values(environment, _agent_section(environment)))
        for name, value in (overrides or {}).items():
            values[name] = _coerce(name, value, getattr(cls(), name))
        config = cls(**values)
        _relationships(config)
        return config

    def items(self):
        for name in self.__dataclass_fields__:
            yield name, getattr(self, name)

    def with_revision(self, revision):
        return ServiceConfig(revision=revision, **{
            name: value for name, value in self.items() if name != "revision"
        })


def _agent_section(environment):
    """The agent's namespace, read under the declared key."""
    import pi_settings
    from pi_platform import RuntimeLayout

    home = RuntimeLayout(environment).agent_home()
    settings = pi_settings.PackageSettings.from_file(
        os.path.join(home, "settings.json"), DECLARATIONS.namespace_key(),
        environment)
    return settings.section()


def _read_settings(path):
    if not path:
        return {}
    try:
        with open(path, "r", encoding="utf-8") as handle:
            loaded = json.load(handle)
    except (OSError, ValueError):
        return {}
    section = loaded.get("daemon") if isinstance(loaded, dict) else None
    if isinstance(section, dict):
        return section
    return loaded if isinstance(loaded, dict) else {}


def _coerce(name, value, default):
    if isinstance(default, bool):
        # A flag has two values: the JSON booleans, or their spellings in
        # an environment variable. Anything else falls to the next source.
        try:
            return SettingValue.flag(value)
        except ValueError:
            raise ValueError(f"{name}: a boolean is required") from None
    if isinstance(default, int):
        try:
            return _ranged(name, SettingValue.integer(value))
        except ValueError:
            raise ValueError(f"{name}: an integer is required") from None
    if isinstance(default, float):
        try:
            return _ranged(name, SettingValue.number(value))
        except ValueError:
            raise ValueError(f"{name}: a number is required") from None
    value = str(value)
    if value not in CHOICES.get(name, (value,)):
        raise ValueError(f"{name}: one of {', '.join(CHOICES[name])} "
                         "is required")
    return value


def _ranged(name, value):
    """A field's own bound, so no owner has to defend itself."""
    bound = RANGES.get(name)
    if bound is not None and value <= bound:
        raise ValueError(f"{name}: must be greater than {bound}")
    floor = FLOORS.get(name)
    if floor is not None and value < floor:
        raise ValueError(f"{name}: must not be below {floor}")
    # A declared row owns its own bound: an override is held to it here as
    # well, so a test or one-off run cannot set what the surface refuses.
    if name in DECLARATIONS.fields():
        lowest = DECLARATIONS.field_minimum(name)
        if isinstance(lowest, (int, float)) and value < lowest:
            raise ValueError(f"{name}: must not be below {lowest}")
    return value


def _relationships(config):
    """Bounds that only hold between fields, checked once per snapshot."""
    if config.comms_message_ttl > config.comms_max_ttl:
        raise ValueError("comms_message_ttl: exceeds comms_max_ttl")
    if config.comms_result_ttl > config.comms_max_ttl:
        raise ValueError("comms_result_ttl: exceeds comms_max_ttl")
    if config.comms_payload_bytes >= config.frame_bytes:
        raise ValueError("comms_payload_bytes: must fit in a frame")
    if config.comms_frame_margin >= config.frame_bytes:
        raise ValueError("comms_frame_margin: must fit in a frame")
    if (config.comms_payload_bytes + config.comms_frame_margin
            > config.frame_bytes):
        raise ValueError("comms_payload_bytes: leaves no frame for the reply")
    if config.comms_frame_margin < config.comms_agent_id_limit + 256:
        raise ValueError("comms_frame_margin: leaves no room for a reply")
    if config.comms_waits_per_connection > config.comms_wait_cap:
        raise ValueError("comms_waits_per_connection: exceeds the cap")
    if config.comms_waits_per_connection >= config.comms_outbound_queue:
        raise ValueError("comms_waits_per_connection: fills the outbound queue")
    if config.comms_peer_reconnect_initial > config.comms_peer_reconnect_max:
        raise ValueError("comms_peer_reconnect_initial: exceeds the maximum")
    if config.comms_peer_retention > config.comms_max_ttl:
        raise ValueError("comms_peer_retention: exceeds comms_max_ttl")
    if not 0 <= config.comms_port <= 65535:
        raise ValueError("comms_port: must be a tcp port")


