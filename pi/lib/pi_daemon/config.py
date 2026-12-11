"""Validated configuration snapshots; one immutable record per owner."""

import json
import math
import os
from dataclasses import dataclass

ENV_PREFIX = "PI_DAEMON_"

# The store's own ceiling: no artifact this daemon owns may outlive a week,
# whatever a settings source asks for.
STORE_RETENTION_MAX_HOURS = 7 * 24

# Comms fields whose zero would stop mail rather than disable a feature;
# every other value keeps its own semantics, including zero.
RANGES = {
    "reload_grace": 0.0,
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
    "comms_feed_page_bytes": 0,
    "comms_feed_text_chars": 0,
    "comms_session_page": 0,
    "transcript_gc_interval": 0.0,
    "session_maintenance_interval": 0.0,
    "transcript_gc_batch": 0,
    "transcript_index_interval": 0.0,
    "transcript_index_max_bytes": 0,
    "transcript_index_max_line": 0,
}

# Fields that legitimately take zero, with the lowest value each accepts;
# zero is the documented "disabled" spelling, never a bound to refuse.
FLOORS = {
    "gc_idle_hours": 0.0,
    "session_reap_idle_hours": 0.0,
    "reap_claim_grace": 0.0,
}

# Fields with a hard upper bound: a longer window is a mistake, not a
# preference, because it would keep an artifact past the store's ceiling.
CEILINGS = {
    "gc_idle_hours": STORE_RETENTION_MAX_HOURS,
}

MEGABYTE = 1048576

# Every operational knob the agent settings row owns, with the environment
# alias the daemon documents for it. Each resolves through the agent's own
# `piDaemon` namespace, so a value written there is honoured.
AGENT_ALIASES = (
    ("sessionReapIdleHours", "PI_DAEMON_SESSION_REAP_IDLE_HOURS",
     "session_reap_idle_hours", None),
    ("gcIdleHours", "PI_DAEMON_GC_IDLE_HOURS", "gc_idle_hours", None),
    ("transcriptGcAutomatic", "PI_DAEMON_TRANSCRIPT_GC_AUTOMATIC",
     "transcript_gc_automatic", None),
    ("transcriptGcExclusive", "PI_DAEMON_TRANSCRIPT_GC_EXCLUSIVE",
     "transcript_gc_exclusive", None),
    ("reloadSignalGraceSeconds", "PI_PTYD_RELOAD_SIGNAL_GRACE", "reload_grace", None),
    ("transcriptIndex", "PI_PTYD_TRANSCRIPT_INDEX", "transcript_index", None),
    ("transcriptIndexIntervalSeconds", "PI_PTYD_TRANSCRIPT_INDEX_INTERVAL",
     "transcript_index_interval", None),
    ("transcriptIndexMaxMb", "PI_PTYD_TRANSCRIPT_INDEX_MAX_MB",
     "transcript_index_max_bytes", MEGABYTE),
    ("transcriptIndexMaxLineMb", "PI_PTYD_TRANSCRIPT_INDEX_MAX_LINE_MB",
     "transcript_index_max_line", MEGABYTE),
)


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
    transcript_index: bool = True
    transcript_index_interval: float = 3.0
    transcript_index_max_bytes: int = 4194304
    transcript_index_max_line: int = 16777216
    # A detached, model-idle session is asked to reap itself after this
    # long; a zero window disables the request, never the session.
    session_reap_idle_hours: float = 1.0
    # A claimed run that is still idle this long after its last state
    # change went on living: the ending the claim named never came.
    reap_claim_grace: float = 60.0
    session_maintenance_interval: float = 60.0
    # A conversation nobody has touched for this long is deleted; a zero
    # window disables deletion rather than expiring everything at once.
    gc_idle_hours: float = 168.0
    transcript_gc_automatic: bool = False
    # The operator's acceptance that the timer, not a review, deletes the
    # aged conversations this daemon hosted. It never widens which ones:
    # a conversation no stopped record backs stays untouched.
    transcript_gc_exclusive: bool = False
    transcript_gc_interval: float = 3600.0
    transcript_gc_batch: int = 32
    comms_message_ttl: float = 120.0
    comms_result_ttl: float = 3600.0
    comms_max_ttl: float = 86400.0
    comms_dedupe_ttl: float = 86400.0
    comms_payload_bytes: int = 32768
    comms_store_bytes: int = 16777216
    comms_recipient_cap: int = 256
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
    comms_feed_page_bytes: int = 16384
    comms_feed_poll: float = 1.0
    comms_feed_text_chars: int = 2000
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
        values.update(_agent_values(environment, values))
        for name, value in (overrides or {}).items():
            values[name] = _coerce(name, value, getattr(cls(), name))
        config = cls(**values)
        _relationships(config)
        return config

    @property
    def feed_page_bytes(self):
        """A feed page never outgrows the reply frame it must fit inside."""
        return min(self.comms_feed_page_bytes,
                   max(0, self.frame_bytes - self.comms_frame_margin))

    def items(self):
        for name in self.__dataclass_fields__:
            yield name, getattr(self, name)

    def with_revision(self, revision):
        return ServiceConfig(revision=revision, **{
            name: value for name, value in self.items() if name != "revision"
        })


def _agent_values(environment, resolved):
    """The knobs the agent's own settings row writes.

    A deployment that names one in its environment or service settings
    decides it; otherwise the agent's `piDaemon` namespace does, through
    the alias the daemon documents for the same knob.
    """
    import pi_settings
    from pi_platform import RuntimeLayout

    home = RuntimeLayout(environment).agent_home()
    settings = pi_settings.PackageSettings.from_file(
        os.path.join(home, "settings.json"), "piDaemon", environment)
    values = {}
    for key, alias, field, scale in AGENT_ALIASES:
        if field in resolved:
            continue
        default = getattr(ServiceConfig(), field)
        for raw in settings.candidates(alias, key):
            try:
                values[field] = _agent_candidate(field, raw, default, scale)
            except ValueError:
                # This source's value is not one this field accepts, so the
                # next one is tried rather than the whole setting skipped.
                continue
            break
    return values


def _agent_candidate(name, raw, default, scale):
    """One settings candidate, scaled and bounded as its field requires."""
    if isinstance(default, bool):
        return _coerce(name, raw, default)
    if isinstance(raw, bool):
        # `true` is a flag, never a number and never a megabyte count.
        raise ValueError(f"{name}: a boolean is not a value")
    number = _finite(raw, name)
    return _coerce(name, number * scale if scale else number, default)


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
        # an environment variable. Anything else is not a second truthy
        # string, it is a mistake, so it falls through to the next source.
        if isinstance(value, bool):
            return value
        if isinstance(value, str):
            spelling = value.strip().lower()
            if spelling in ("true", "1"):
                return True
            if spelling in ("false", "0"):
                return False
        raise ValueError(f"{name}: a boolean is required")
    if isinstance(value, bool):
        raise ValueError(f"{name}: a boolean is not a value")
    if isinstance(default, int):
        number = _finite(value, name)
        if number != int(number):
            raise ValueError(f"{name}: an integer is required")
        return _ranged(name, int(number))
    if isinstance(default, float):
        return _ranged(name, float(_finite(value, name)))
    return str(value)


def _ranged(name, value):
    """A field's own bound, so no owner has to defend itself."""
    bound = RANGES.get(name)
    if bound is not None and value <= bound:
        raise ValueError(f"{name}: must be greater than {bound}")
    floor = FLOORS.get(name)
    if floor is not None and value < floor:
        raise ValueError(f"{name}: must not be below {floor}")
    ceiling = CEILINGS.get(name)
    if ceiling is not None and value > ceiling:
        raise ValueError(f"{name}: must not exceed {ceiling}")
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


def _finite(value, name):
    try:
        number = float(value)
    except (TypeError, ValueError):
        raise ValueError(f"{name}: a number is required") from None
    if not math.isfinite(number):
        raise ValueError(f"{name}: a finite number is required")
    return number
