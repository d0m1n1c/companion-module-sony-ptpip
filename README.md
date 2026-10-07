# Sony Direct PTP/IP — experimental

SDK-free experimental Companion module using Node TCP sockets, not Sony binaries
or a helper application. ISO and recording controls have been tested on an FX3
with firmware 6.02. Other cameras and controls need testing; a PTP OK reply is
an acknowledgement, not an independent measurement of camera state.

Protocol references: Frank Zhao's MIT-licensed Alpha-Fairy
https://github.com/frank26080115/alpha-fairy, specifically PtpIpCameraSend.cpp,
PtpIpSonyAlphaCamera.cpp, PtpIpSonyAlphaCameraSend.cpp and ptpsonycodes.h.

## Local test

1. Disable the Sony SDK Companion connection and quit `getSetDeviceProperty`
   with `q`. Do not run two controllers against the same camera.
2. Restart Companion's developer-module discovery if the new module is absent.
3. Add **Sony: Direct PTP/IP (Experimental)** and enter your camera's IP address.
4. If necessary enable pairing standby on the camera and approve the
   **Companion Direct** controller. GUID is persistent across module reloads.
5. Initially leave experimental writes OFF. Inspect TX/RX initialization logs
   and `settings_bytes`/`settings_hex`. Send the log if initialization fails.
6. Only after successful initialization, enable writes to test ISO and recording.

ISO and recording start/stop have been tested on FX3 firmware 6.02 and reported
instantaneous by Dominic. Decoded settings now publish readable and raw variables,
camera-provided dropdown choices, recording feedback and setting-equality feedback.
Controls include ISO stepping, aperture, shutter speed, exposure compensation,
white balance, temperature, focus mode and metering (the additional writes still
need camera testing). No guessed peaking/profile/movie-format property mappings.

Control-only mode is the default: one settings read on connection to populate
choices, then no automatic full-settings reads after commands, on events, or timers.
The initial read can be disabled with Read settings once on connection.
All new actions remain available. Use
Read Camera Settings manually to populate current choices, ISO stepping,
variables, and feedback. ISO alone refreshes every two seconds by default using
SonyGetDevicePropValue (0x9204, property 0xd21e), with only one ISO read outstanding.
Set ISO-only refresh interval to 0 to disable. FX3 support for this individual-value
request remains experimental. Unsupported operations/properties or unexpected
payload formats disable ISO polling for that connection, without a full-read
fallback. The `iso_poll_status` variable reports whether polling is running,
waiting for another read, discarding a stale response, or disabled by an error.
Polling configuration and startup are also logged. Successful control replies
update the corresponding variables and feedback; full reads reconcile camera state.
Control action callbacks return upon submission, so Companion's running indicator
does not wait for the camera acknowledgement. It is not proof of success; actual
results and errors arrive in the log and last_result variable. Control writes
send immediately without waiting for prior replies, including an active settings
read. Replies and data are matched to their transaction IDs independently.
This pipelining is experimental: camera busy rejections or camera-side execution
order may differ from send order. No writes are retried. At most 32 controls may
be outstanding; additional requests are rejected rather than queued.
The optional Automatically read settings switch restores connection, command,
event, and fallback refreshes. A 10-second fallback interval is configurable
(0 disables the fallback timer, not event refreshes). Only one
settings read may be active; notifications received during a read coalesce into
one follow-up. Automatic reads wait the configured fallback interval after the
previous read completes (minimum ten seconds, even if configured lower), and defer while
controls are pending. Manual reads are not subject to this cooldown. Pending
controls bypass the read queue. Control packets are sent in submission order, but
camera execution order is not guaranteed. An active transaction is never cancelled
to send another control. All setting variables and recording feedback update to
the requested target after a successful write acknowledgement, never upon submission.
Older write replies and reads already in flight cannot overwrite newer targets.
A settings read started after the acknowledgement reconciles actual camera state.
String formats are model-dependent; decoder failures leave last good values intact
and preserve raw bytes for diagnosis instead of guessing descriptor boundaries.
Automatic reconnect is enabled by default and can be disabled in configuration.
Retries wait 2, 4, 8, 16, then 30 seconds between failed connection attempts;
a successful handshake resets the delay. Reconnection repeats initialization and
the configured initial settings read. Disabling the module cancels retries.
Outstanding or failed control commands are never replayed after reconnect.
There is no command retry or live view.
Initialization and settings reads remain serialized; control writes are pipelined,
with a 15-second deadline for each control and initialization transaction.
Settings reads instead use a 15-second
inactivity window, renewed by a valid transfer start or nonempty data packets,
with a 45-second hard maximum. Both durations scale with the configured response
deadline (maximum = three times that setting). Events and pings do not renew it.
A timeout closes the sockets and marks the outcome unknown, preventing
late responses being applied to another transaction. Start/stop is never replayed.

Run `npm test` for offline protocol tests. Install dependencies with `npm install`.
Do not publish Sony SDK files with this module.
