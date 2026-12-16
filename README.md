# pi-session-katamari

pi extension that writes a per-session routing header so sticky LLM gateways (Olla and friends) keep a conversation on one backend, and rotates the header value when a request fails so a stuck endpoint releases the session. Intended to replace pi-session-affinity.

Seeded from the pi-olla-unstick prototype, which hardcodes Olla specifics (provider name, header name). The next step is moving every gateway-specific value into configuration, starting with the session header name.

Config sketch: `{ "providers": { "olla": { "header": "X-Olla-Session-ID", "template": "{sessionId}" } } }`

Tests: `node src/test.ts` (needs node 23+ for type stripping).
