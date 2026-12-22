# pi-daemon

Keeps Pi sessions running when terminals disconnect, with automatic
reattachment, background command tickets, and a run wait that follows
another session to its own settlement.

## What it provides

- **PTY host daemon** - one PTY per hosted pi TUI session; sessions
  survive client disconnect and daemon restart, detached output is
  drained, and no tmux is involved.
- **Auto-hosting wrapper** - every interactive `pi` opens its own new
  hosted conversation, and `--resume`, `--continue` and `--session`
  attach to a live holder of what they select instead of duplicating it.
- **`daemon` extension** - `/bg` detaches instantly inside a hosted
  session or hands a plain session over, without aborting in-flight
  work.
- **Explicit extension reload** - `pi-rc extensions-reload` reloads
  eligible idle hosted sessions in place; nothing watches extension
  roots on its own.
- **Command offloading** - `bash` becomes a daemon-owned ticket, with
  `daemon_tasks` for result, watch, status, cancel, and remove.
- **Run following** - `comms_session_wait` follows a hosted or peer
  session's own run record until that run settles, streaming the tool that
  run is executing and whether it is busy on it or blocked waiting - a
  sampled activity, so a burst of short calls may be coalesced, and a
  command preview only where its publisher enables one. A worker posts its
  progress as reserved-payload mail, which streams into the waiting call
  without steering it, and its report as ordinary mail, which does steer
  it; nothing polls or watches a conversation file.
- **Agent comms** - `pi-comms` and the `comms_*` tools mail another
  agent identity on this node or over a peer link, wait for mail, and
  launch another agent as a hosted session.
- **Extension service contract** - `docs/pi-services.md` defines
  `pi-rpc/1`, the shared contract for one extension to call another or
  subscribe to its signals.

## Install

The package is the only install: it loads the extensions from its own
clone, and a bare `bash scripts/install.sh` writes nothing.

```bash
pi install git:github.com/ederevx/pi-daemon
```

Unpinned, it follows the default branch on `pi update --extensions`; append
`@<tag>` to pin a release tag, and install another tag to move the pin.

`npm install` runs `scripts/postinstall.mjs` on a fresh install, and the
package's `provision` extension reconciles on every session start: when
the clone's sources differ from the inventory the install manifest
recorded (an edited module, or an added or removed one) it re-runs
`scripts/install.sh --package` in the background. Together they provision
the systemd user unit, the public launchers (`pi-daemon`, `pi-rc`,
`pi-comms`, `pi-daemon-migrate`, `pi`), and one release directory.
pi skips `npm install` when a new ref resolves to the commit already
checked out, so the session-start reconciliation is what applies such an
update. Provisioning removes extension copies a prior install owned
so only one loader source remains; if a leftover copy aborts sessions with
tool-conflict errors before that can happen, run
`bash scripts/install.sh --package`. Adopt a new daemon binary with
`/daemon-reload`.

### How an install is laid out

Each install builds one generation whole under
`~/.local/lib/pi-daemon/releases/<id>/` (`bin/`, `daemon/`, `lib/`,
`extensions/`, `defaults.json`) and publishes it by replacing the manifest
`<agent-dir>/.pi-daemon/manifest.json` (format 3): the active generation,
the retained ones, every source digest and the per-tree digests. The
public files in `~/.local/bin` are small dispatchers that read the
manifest, so an upgrade is a pointer swap: a running daemon keeps the
release it started from, a new command runs the active one, and nothing
is ever rewritten inside a published release (the launchers and the
daemon turn off bytecode writing for exactly that reason).

Re-running the installer with an unchanged clone republishes the same
generation; an edited clone publishes a new one and keeps the previous
release on disk for as long as a process has it open.

### Upgrading from the pre-generation install

The installer translates legacy state once, from inside the new
generation, and only when the new state root has none yet:

```bash
bash scripts/install.sh --package            # refuses (76) while a daemon serves
```

Because a legacy daemon owns the state and the endpoint it is reading,
the installer refuses to translate beside it; nothing is changed when it
refuses. Stop the unit and re-run the same command: that run translates
the legacy root, promotes the release and starts the unit itself.

Where a daemon serves the root without the unit being the one holding
it, the install enables the unit and does not start it, since a start
only restarts onto the lock; moving the root to the unit is the
operator step `docs/rebuild.md` records under Takeover. What a start
means is `pi-rc daemon-start`'s decision alone — the unit when it is
loaded and declares this runtime root, a detached daemon only where it
is not — and the `pi` wrapper calls it rather than choosing.

On a host whose daemon hosts the session running the install, the stop
kills the install too: the unit's default `KillMode=control-group`
reaches every process in its cgroup, and a `setsid` child cannot leave
it. Such an install runs under `systemd-run --user`, which gives it a
transient unit of its own and lets the script outlive the daemon it
stops; it also needs the environment a ticket does not pass on, so
name `PATH` (to the real `pi`, not the wrapper or the shim), `HOME`,
`TMPDIR` and the root variables explicitly. `docs/rebuild.md` records
the full form under Cutover.

A held install lock exits 75. `bash` is required (on Windows, Git Bash):
the installer, the launchers it renders and the shell tickets all run
through it.

## Agent comms

```bash
pi-comms --agent me node               # identity and what the service answers
pi-comms --agent me send reviewer --text "the rebuild branch is green"
pi-comms --agent me wait --timeout-seconds 600   # the next mail for me
pi-comms --agent me spawn --name gate-audit --task "audit the gate" /work/repo
```

`spawn` takes a directory and either a command (`spawn [opts] DIR --
ARGV...`) or one `--task`, which opens a fresh `pi` on that task as
literal text: the task follows `--`, so option-like and file-like words
stay prompt text (a task that itself starts with `@` is sent with one
leading space, so pi reads it as text and not as a file), and the child
reads its own provider, model and thinking level. `--name` is required:
it names the daemon session. A pi launch is not passed `--name`; pi
titles the conversation from its first user message, so a `--task`
launch shows the spawn message as its title and a `pi` command shows its
first prompt.

Each received envelope is also recorded on the session branch as a
custom entry (`pi-agent-comms-log`), whole and once per message id, so a
later reader quotes the envelope itself instead of the bounded
rendering.

The identity is `--agent` or `PI_COMMS_AGENT_ID`; there is no default,
because binding an identity creates its mailbox. `--agent` is an option of
the program, so it precedes the command. Exit codes: 0 ok, 1 usage,
2 the service declined, 3 the wait timed out, 4 no service
(nothing was sent), 5 a JSON-RPC error, 6 the token was refused, 7 the
request may have been acted on (retry with the same `--request-id`). The
extension exposes `comms_send`, `comms_ack`, `comms_spawn` and `peers`,
behind the `pre_daemon` gate, and shells out to
`pi-comms --format json` (`PI_COMMS_BIN` overrides the binary). The
session verbs - `comms_sessions`, `comms_reach`, `comms_input` and
`comms_session_wait` - are registered by the daemon's own surface over the
same CLI.

The client finds the service by capability, not by path: it reads the
`agent-comms` descriptor from the services root (`PI_SERVICES_DIR`,
otherwise the user runtime directory, otherwise the temp directory), and
reports "no service" when nothing published one. The installed daemon
serves the `agent-comms` capability on its own listener, so `pi-comms`
and the comms tools answer as soon as the daemon is up.

A mailbox exists from the moment its identity is presented, and an empty one
is retired once nothing on the host holds it — no bound connection, admitting
launch, peer proxy or live hosted session — and it has been unused for
`mailboxIdleSeconds`. Addressing a retired identity reports
`unknown-recipient` until it presents itself again, a recreated mailbox issues
no sequence it issued before, and a client's saved cursor that no longer fits
is answered `cursor-expired` with the oldest position it can resume from.

## Uninstall

```bash
pi remove git:github.com/ederevx/pi-daemon
bash scripts/uninstall.sh
```

Remove the package first: while `settings.json` still lists it, the next
session start finds the clone without its manifest and provisions again.

## Layout

```
pi/
  extensions/daemon.ts   # entry: mounts the daemon extension surface
  extensions/daemon/     # /bg, /daemon-purge, reload relay, gc reap,
                         # agent-comms surface, session hooks
  extensions/offload.ts  # ticket offloading + daemon_tasks tool
  extensions/offload/    # ticket client, delivery, bash hand-off, tool, dock
  extensions/tickets/    # multi-ticket stream cursor, feed, wait loop, view
  extensions/pre-daemon.ts # pre_daemon onboarding: catalog + first-call gate
  extensions/pre-delegation.ts # pre_delegation: delegation contract + gate
  extensions/delegation/ # assessment tool, receipt ledger, size band, gate, session registry, reuse gate
  extensions/provision.ts # session-start provisioning reconciliation
  extensions/control/    # shared authenticated control client
  extensions/shared/     # text bounds the extensions share
  extensions/sessions.ts # sessions and session_stop registration
  extensions/sessions/   # roster and stop implementations
  extensions/comms/      # comms_* + peers tools over the pi-comms CLI
  extensions/services/   # session-host discovery for the control endpoint
  bin/pi-rc              # client: tickets, bridge, input, reload,
                         # start/attach/detach/announce/ls/which/stop
  bin/pi-comms           # agent-comms client: mail, waits, launches, peers
  daemon/pi-daemon       # stdlib Python thin bootstrap: lib/pi_daemon
  lib/pi_daemon/         # the daemon package: entry, application,
                         # transport/, sessions/, tasks/, transcripts/,
                         # comms/, lifecycle/, migration/
  bin/pi-daemon-migrate  # the one-shot state translation verb
  lib/pi_platform.py     # transport, process, PTY, terminal seams
  lib/pi_services.py     # service descriptors: discovery, publish, sweep
  lib/pi_rpc_client.py   # pi-rpc/1 socket client: discover, greet, call
  lib/pi_conpty.py       # Windows ConPTY backend
  lib/pi_settings.py     # the piDaemon settings reader
  systemd/pi-daemon.service
scripts/
  install.sh             # generation install: build, translate, publish
  uninstall.sh           # removes the launchers and every generation
tests/                   # zero-dependency validation + OOP-enforcement suite
```

## Configuration

Tunables live in the pi settings file (`<agent-dir>/settings.json`, the
agent dir being `PI_CODING_AGENT_DIR` or `~/.pi/agent`) under the
top-level `piDaemon` object. A matching environment variable, when set,
still wins for tests and one-off runs; otherwise the setting applies,
with the built-in default as the fallback.

| Key | Default | Purpose |
|---|---|---|
| `gcIdleHours` | `168` | The conversation store's retention window: a `.jsonl` nobody has touched for this many hours is deleted, when a stopped record still backs it (or, with `transcriptGcUnbacked`, when none does), together with those records; otherwise a file no stopped record backs is left to its owner. Capped at `168`, since no artifact the daemon owns outlives a week; `0` disables it. |
| `sessionReapIdleHours` | `1` | How long a detached, model-idle session may sit before the daemon offers it a reap; the session decides (an empty one answers without a model turn), and `0` disables the offer. |
| `mailboxIdleSeconds` | `86400` | How long an empty mailbox may go unused before it is retired, unless something on the host holds its identity. |
| `transcriptGcAutomatic` | `false` | With `transcriptGcExclusive`, sweep the conversation store on a timer instead of only on `pi-rc transcript-gc`; alone it does nothing. |
| `transcriptGcExclusive` | `false` | With `transcriptGcAutomatic`, the operator accepts timed, unreviewed deletion of the aged conversations this daemon hosted in a store interactive pi also writes. It never widens which conversations are candidates; `transcriptGcUnbacked` does. |
| `transcriptGcUnbacked` | `false` | Also treat pi's /resume entries no stopped record backs (interactive pi, `/fork`) as candidates, under the same window, holds and link checks. It schedules nothing. A conversation another process (interactive pi, another daemon) keeps open without writing within the window is taken. |
| `reloadSignalGraceSeconds` | `2` | Wait for an in-session reload signal before typing `/reload`. |
| `comms.enabled` | `true` | The agent-comms receiver, delivery and acknowledgement gate. |
| `comms.previewChars` | `96` | Length of the collapsed one-line message preview; at least `12`. |
| `comms.waitUpdateSeconds` | `1` | How often a foreground wait refreshes its tool window; the activity sampler uses it too. |
| `comms.waitLiveLines` | `9` | How many lines a session wait shows as it streams; at least `1`. |
| `comms.waitHistoryLines` | `40` | How many lines one session wait keeps; never below the live tail. |
| `comms.activityArguments` | `true` | Report a selected command or path preview in the activity a local or linked peer sees; off names the tool alone. |
| `comms.holdSeconds` | `60` | How long a receive call holds before returning; `0` returns at once. |
| `comms.retryInitialSeconds` | `1` | The receiver's first delay after a failing hold. |
| `comms.retryMaxSeconds` | `30` | The receiver's retry ceiling, never below the initial delay. |
| `offload.enabled` | `true` | Enable bash offloading; every command is still handed to the daemon immediately when on. |
| `delegation.enabled` | `true` | Require a delegation assessment before `edit`, `write`, `bash`, `powershell` and `daemon_tasks submit`, and again once the work grows past `delegation.bandPercent` of the model's window or the conversation is compacted. A session started by `comms_spawn` is exempt until it is reopened. |
| `delegation.bandPercent` | `10` | The share of the model's context window one assessment covers before the gate asks again; `0` turns off that growth-based re-arming, which a compaction still re-arms. |
| `delegation.largePercent` | `25` | The share of the model's context window in use from which a task counts as large. Below it `pre_delegation` refuses a split unless it is one independent audit; at or above it, work that can run in parallel is kept only under an exemption. `0` counts every measured task as large; a size that cannot be read is never large, and neither is a compaction, so an unreadable or just-compacted task cannot split, one independent audit aside. |

Environment overrides, in precedence order per row: the first variable set
to a valid value wins, pins the row read-only in `/daemon-settings`, and is
named in its description; an empty or invalid value is ignored and the next
source applies.

| Key | Variables |
|---|---|
| `sessionReapIdleHours` | `PI_DAEMON_SESSION_REAP_IDLE_HOURS` |
| `gcIdleHours` | `PI_DAEMON_GC_IDLE_HOURS` |
| `reloadSignalGraceSeconds` | `PI_DAEMON_RELOAD_GRACE`, `PI_PTYD_RELOAD_SIGNAL_GRACE` |
| `transcriptGcAutomatic` | `PI_DAEMON_TRANSCRIPT_GC_AUTOMATIC` |
| `transcriptGcExclusive` | `PI_DAEMON_TRANSCRIPT_GC_EXCLUSIVE` |
| `transcriptGcUnbacked` | `PI_DAEMON_TRANSCRIPT_GC_UNBACKED` |
| `offload.enabled` | `PI_OFFLOAD` (any value but `off` enables) |
| `remoteGuard.enabled` | `PI_REMOTE_GUARD` (any value but `off` enables) |
| `delegation.enabled` | `PI_DELEGATION_GATE` (any value but `off` enables) |
| `delegation.bandPercent` | `PI_DELEGATION_BAND_PERCENT` |
| `delegation.largePercent` | `PI_DELEGATION_LARGE_PERCENT` |

Flags take `true`/`false`, `1`/`0`, `yes`/`no` or `on`/`off` in any case, or
a JSON boolean. Numbers are whole, non-negative decimals. The daemon service
reads its seven rows from the same declarations the dock uses; the service's
own `settings.json` `daemon` section no longer sets them.

The remote-work guard keeps `ssh` for file transfer only: a remote
shell or remote command is refused in `bash`, `powershell`, and
`daemon_tasks submit`, while `scp`, `sftp`, `rsync`, and a `cat`/`tar`
pipe over `ssh` stay allowed. It is on by default; `PI_REMOTE_GUARD=off`
or `piDaemon.remoteGuard.enabled=false` disables it (environment
precedence is the usual one); `/daemon-settings` lists it as **Remote
work guard**.

`/daemon-settings` opens the same tunables in pi's two-column settings
dock: one flat, searchable list in the row order above, flags shown as
`true`/`false`, numbers with their unit in the label, and the selected
row's description below. Flag rows toggle in place, other rows open an
editor seeded with the current value, and every accepted change is
written atomically to the `piDaemon` namespace, preserving all other
keys and the file mode. A row whose environment variable is set reads
`Read-only, set by <VARIABLE>.` and does not open an editor, because the
env value still wins. The trailing
`Restore default configuration` action deletes the whole `piDaemon`
namespace after a confirmation, returning every option to its built-in
default while env-pinned options still win. Daemon-owned values
apply on the next daemon restart; `offload.enabled` is read on each
offload decision, so a change applies to the next `bash` call.

Automatic extension-root watching is no longer provided. Legacy
`extWatch*` settings and `PI_PTYD_EXT_WATCH*` variables are ignored.
After changing resources, use `/reload` in a session, or
`pi-rc extensions-reload` for eligible idle hosted sessions: busy
sessions are skipped, so repeat the request when they are idle.

The GC reaper window (`sessionReapIdleHours`, default one hour) is configured
in hours; the daemon
converts it to seconds internally. A non-finite or negative number is
rejected and the next source applies, so a hand-written `Infinity` or
`nan` cannot make a session un-reapable.
`0` disables the corresponding reaper. The session reaper never
force-kills: it writes a per-session reap request the extension
surfaces, and a session with conversation reaps itself by calling
`daemon_gc_reap` with a short `sessionName` when it has no name or user
prompt. A session with no conversation, no queued input and no draft
answers in code without a model turn, so it leaves no transcript. A
reap, a clean quit, and an explicit `pi-rc stop` all keep the
conversation resumable, and the daemon remembers which file a session
name backed so a later `pi-rc attach <name>` resumes that conversation
rather than the directory's latest. A name that recorded no conversation
(a run without the daemon extension) or whose recorded file is gone is
refused with the reason instead of being started fresh under the old
name: an attach never replaces a name's conversation, only `pi-rc start`
does (`--fresh` starts an empty one, a plain `pi-rc start <stopped-name>`
the directory's latest), and `pi-rc ls --all` lists the stopped names
with whether each one can still be resumed. The session store GC is what
eventually reclaims conversations: it sweeps pi's conversation store
and discards `.jsonl` files untouched past `gcIdleHours` that no live
hosted session backs and no unsealed run holds, so pi-daemon remains
the owner of cleanup; a conversation a live session holds is left to the
ask-only reaper. The
sweep is off by default (`PI_DAEMON_TRANSCRIPT_GC_AUTOMATIC` together with
`PI_DAEMON_TRANSCRIPT_GC_EXCLUSIVE`, both of which the timer needs) and takes
bounded, oldest-first batches; where the owner turns both on they stay on,
because the timer is the intended owner of the sweep and what keeps it safe
is that it judges every file again at its removal. The batch bound counts the
deletions a pass makes, so a file that cannot be taken holds no other back;
it only ever considers a conversation a
stopped record still backs unless `transcriptGcUnbacked` extends it to
every /resume entry in the store, and `transcriptGcExclusive` is what lets
the timer rather than a review delete those candidates. A platform without descriptor-relative
removal never deletes at all, and a file the sweep refuses to take keeps its
newest backing record past the window. `pi-rc transcript-gc` prints what the
window would take and `pi-rc transcript-gc --apply <file>` deletes
exactly those, rechecking each file at its removal.
`/daemon-purge` (and `pi-rc daemon-purge`) is the operator's manual
force purge: it stops every detached, model-idle session immediately,
whatever its age, and keeps its conversation; attached and busy
sessions are never purged. Deleting a conversation is the GC's job.

## Usage

- **`pre_daemon`** - call once before `bash` when offloading is on; it
  returns the daemon catalogue and gates the offload tool.
- **`session_name`** - names a hosted session that no user prompt
  started; every other tool waits for the name, and `daemon_gc_reap`
  carries the same title in `sessionName` so `/resume` never shows
  `(no messages)`.
- **`pre_delegation`** - states whether a task is split across spawned
  agents or kept in the session; a split needs a large task and two or
  more units that can run at the same time, or is one independent audit,
  and `edit`, `write`, `bash`, `powershell` and `daemon_tasks submit`
  wait for the assessment, and wait again once the work grows by
  `delegation.bandPercent` of the model's window or the conversation is
  compacted. A session started by `comms_spawn` is
  exempt until it is reopened; `piDaemon.delegation.enabled=false` or
  `PI_DELEGATION_GATE=off` disables it. It also tracks the sessions a
  conversation launches: each unit keeps one agent id, launching that id
  again is refused in favour of reopening its session, and a launch whose
  id the current split did not assign is refused, as is any launch once
  the assessment no longer covers the work. A unit replaces its session
  only with evidence: `fresh: "gone"` after `comms_reach action
  "inspect"` found no run and no conversation left, or `fresh:
  "independent-audit"` with its `independenceReason`.
- **`/bg`** - inside a hosted session it detaches instantly
  (`pi-rc detach`); outside hosting it hands the session over
  (`pi-rc handover`). It never aborts in-flight work and refuses
  ephemeral (`--no-session`) sessions. Ctrl+D cannot be rebound.
- **Tickets** - with offloading on, a `bash` call becomes a daemon-owned
  ticket at once; `daemon_tasks result` blocks or `watch` streams, and
  `status`, `list`, `cancel`, and `remove` manage it. A `sleep` or
  polling loop is refused. `piDaemon.offload.enabled=false` (or
  `PI_OFFLOAD=off`) makes `bash` the plain local shell. Finished
  tickets are capped at 200 finished records by default; they do not
  expire by age.
- **`/daemon-reload`** - adopt a newly installed build: restart the systemd
  user unit where it exists, stop and start the daemon on Windows, and on a
  POSIX host without the unit restart it yourself. The registry is kept
  throughout and a hosted session resumes when it is attached again.
- **`comms_session_wait`** - follow one hosted or peer session until its
  run settles: the tool holds on that session's run record (not on a
  conversation file) and streams, beside the state, the tool that run is
  running - `busy · bash npm test`, `waiting · comms_session_wait pi-b` -
  as a sampled snapshot, so a short call may be coalesced away and a
  finished command drops out of the header. It answers `settled`,
  `aborted`, `ended` or `cursor-expired` with the latest state, the
  elapsed time and a cursor another call continues from.
  `cursor-expired` says the requested run's completion is no longer
  retained, so its outcome is unknown - the peer may still be running.
  `timeoutSeconds` bounds the whole call, in seconds, and answers
  `timed-out` with what it last saw; `0` takes exactly one observation. A
  caller abort or a queued message answers `detached` and takes nothing from
  the run, which keeps going either way. Only the observed run's own activity is ever shown: a
  successor run, a replacement generation or an older daemon that reports
  none supplies nothing. It is the only comms wait; shell `pi-comms wait`
  and `pi-comms session wait` are refused.
- **Progress mail** - a worker reports progress with the reserved payload
  `{"type": "pi-agent-comms-progress", "version": 1, "text": "..."}` under
  `kind: progress`, sent with `comms_send`. It streams into any wait
  watching that peer and never steers, so a followed session needs no file
  watcher; anything else under `kind: progress` is ordinary mail.
- **Reload** - `pi-rc extensions-reload` reloads every eligible idle
  hosted session in place, once; a busy session is skipped and stays
  owed nothing, so run it again when the session is idle, and a session
  that dies during a reload is not respawned.
- **`pi-rc run-state <name>`** - how that session's last run ended:
  `verdict`, `cause`, `state`. The daemon, not the session, keeps the
  record (`run-state/<name>.json`), and it is written from the wire
  endpoint the extension publishes to (`pi-rc state ... --seq N
  [--aborted] --pid N`), so the recorded state - not the exit status -
  decides whether a run that stopped looks finished. The publish is
  best-effort: one that never reached the daemon leaves the record at its
  last state, and the session's conversation is then the only other
  evidence. The pid names the publishing process, and a state from a child
  the record was not opened for is refused: the client a session launches
  can outlive the pi that launched it.
  `settled` (idle published, clean exit), `run-aborted` (the user
  interrupted it), `exited-mid-run` (the process went away
  mid-turn but exited 0 - including a handled `SIGTERM`/`SIGHUP`, which is
  pi's own signal path: it disposes the runtime, then exits 0) and
  `died-mid-run` (a nonzero exit or an uncaught signal), `lost-mid-run`
  (the daemon or its host died and no exit was seen), `lost-at-prompt`
  (the same, with the record idle), `crashed-at-prompt`, `reload-death`,
  `daemon-stopped`, `stopped`, and `unknown` (nothing was ever
  published). A live session prints `running <name> <state>` and then the
  last seal it reopened from; a record left open by a child this daemon
  does not host prints `unsealed <name> <state>` instead of pretending
  the session runs. A record is never policed: nothing stops or flags a
  run for staying in one state. A reopen (a revive, a daemon restart)
  carries the last few seals forward, so a death survives the session
  that inherits its name; the newest line is the last run, and
  every seal carried forward follows it as a `previous <verdict> <cause>
  <state>` line - a death, a revive and then an exit at the prompt still
  shows the death.

A hosted session's conversation survives client disconnect and daemon
restart: the registry is kept and `pi-rc attach` revives it headless from
the same conversation. A restart does not respawn anything by itself: a pi
that dies while detached stays dead until someone attaches. `/daemon-purge` stops
detached model-idle sessions whatever their age and keeps their
conversations; attached and busy sessions are never purged.

Several terminals may attach to one hosted session. Each terminal keeps
its own viewer id and size, and the hosted TUI takes the size every
attached terminal can show (the componentwise smallest;
`PI_DAEMON_RELAY_SIZE_POLICY=latest` follows the last terminal resized
instead), so detaching a smaller terminal lets the rest grow. The
transcript and the agent stay shared.

The wrapper degrades open when the daemon is unreachable; the `PI_HOSTED`
guard keeps hosted or nested starts out of the way; and the session reaper
never force-kills - it asks the session to call `daemon_gc_reap`.

© 2026 Edrick Sinsuan. Licensed under [MIT](LICENSE).
