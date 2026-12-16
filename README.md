# pi-session-katamari

pi extension that keeps each conversation on one inference backend. On every request of a configured provider it writes a per-session routing header — the everyday job of pi-session-affinity, which this package replaces (run pi without that package when loading this one) — and when a request fails it rotates the header value so a stuck endpoint releases the session.

Every gateway-specific value — provider ids, header names, value templates — comes from configuration, and with no config file the built-in defaults work with Olla out of the box.

## Installation

Requires pi and node 23.6+. If you have `pi-session-affinity` installed, remove it first — this package replaces it, and loading both double-writes the header:

```
pi install npm:pi-session-katamari
```

Local checkout instead:

```
pi install ./path/to/pi-session-katamari
```

Verify with `pi list`. One-off test without installing: `pi -e src/index.ts`.

## Configuration

`session-katamari.json` in pi's agent dir (`~/.pi/agent/` by default; `--agent-dir` or `PI_CODING_AGENT_DIR` moves it):

```json
{
  "providers": {
    "olla": { "header": "X-Olla-Session-ID", "template": "{sessionId}" }
  }
}
```

- `header` (required): the session routing header name for that provider's requests.
- `template` (optional, default `{sessionId}`): the header value; `{sessionId}` is replaced by the pi session id.

The file is re-read on every request and validated whole: any problem means no headers are written until it is fixed, with one notice naming the problem. Defaults merge per provider: provider `olla` writes `X-Olla-Session-ID` with template `{sessionId}` unless the file lists `olla` itself, whose entry then replaces the default. A corrupt file writes nothing — it never falls back to the defaults. A header the request already carries wins (pi-session-affinity's rule, so load order never matters), but a rotation always overwrites.

## Rotation on failure

When an assistant request ends with an error (HTTP failure, or a mid-stream abort by the backend), the session's sticky pin is suspect: gateways move a pin only on transport-level failover and never retry once any response byte reached the client. The next request therefore carries a rotated value — the rendered template plus a documented `-r<N>` marker, N counting this session's rotations. The rotated key is one the gateway has never seen: a guaranteed miss and a fresh least-connections roll, while the old pin ages out. Rotations persist per session in `session-katamari-rotations.json` in the same dir, so `/resume` does not fall back to a trapped base id. `/reroute` rotates by hand.

Errors the backend clearly rejected the request over — a leading HTTP 4xx other than 429 (which is endpoint load, where rotation is the escape), or an `invalid_request_error` body, such as oMLX's prefill memory guard refusing an oversized prompt — do not rotate: the endpoint answered, so the pin is not stuck, and rerouting an oversized prompt only repeats the rejection. The session keeps its pin and gets one notice per distinct rejection pointing at the real fix (shorten the context, free server memory). Errors without a legible status — connection failures, 5xx, mid-stream aborts, no message at all — rotate as before.

Tests: `node src/test.ts` (needs node 23+ for type stripping). Load smoke: `pi -e src/index.ts --list-models`.