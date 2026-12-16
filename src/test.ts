import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import ollaUnstick from "./index.ts";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "olla-unstick-test-"));
const statePath = () => path.join(dir, "olla-unstick.json");
const notices: Array<[string, string | undefined]> = [];
const stderrLines: string[] = [];

interface FakePi {
  api: Record<string, any>;
  emit: (name: string, event: unknown, ctx: unknown) => void;
  commands: Map<string, { handler: (args: string, ctx: unknown) => Promise<void> | void }>;
}

function fakePi(): FakePi {
  const handlers = new Map<string, Array<(event: any, ctx: any) => unknown>>();
  const commands = new Map<string, { handler: (args: string, ctx: unknown) => Promise<void> | void }>();
  return {
    api: {
      on: (name: string, fn: (event: any, ctx: any) => unknown) => {
        const list = handlers.get(name) ?? [];
        list.push(fn);
        handlers.set(name, list);
      },
      registerCommand: (name: string, def: { handler: (args: string, ctx: unknown) => Promise<void> | void }) => {
        commands.set(name, def);
      },
    },
    emit: (name, event, ctx) => {
      for (const fn of handlers.get(name) ?? []) fn(event, ctx);
    },
    commands,
  };
}

function fakeCtx(sessionId: string | undefined, provider = "olla") {
  return {
    model: { provider },
    sessionManager: { getSessionId: () => sessionId },
    ui: { notify: (message: string, level?: string) => notices.push([message, level]) },
  };
}

function state(): Rotations {
  return JSON.parse(fs.readFileSync(statePath(), "utf8"));
}
type Rotations = Record<string, number>;

const pi = fakePi();
ollaUnstick(pi.api, { statePath, writeStderr: (m) => stderrLines.push(m) });

{
  const headers: Record<string, string | null> = { "X-Olla-Session-ID": "sess-abc" };
  pi.emit("before_provider_headers", { headers }, fakeCtx("sess-abc"));
  assert.equal(headers["X-Olla-Session-ID"], "sess-abc", "untouched before any failure");
}

pi.emit("message_end", { message: { role: "assistant", stopReason: "error" } }, fakeCtx("sess-abc"));
assert.deepEqual(state(), { "sess-abc": 1 }, "error finalizes -> one rotation, persisted");
assert.equal(notices.length, 1, "user notified");
assert.match(notices[0][0], /reroutes as sess-abc-r1/);

{
  const headers: Record<string, string | null> = { "X-Olla-Session-ID": "sess-abc" };
  pi.emit("before_provider_headers", { headers }, fakeCtx("sess-abc"));
  assert.equal(headers["X-Olla-Session-ID"], "sess-abc-r1", "affinity-set value overwritten");
}

{
  const headers: Record<string, string | null> = {};
  pi.emit("before_provider_headers", { headers }, fakeCtx("sess-abc"));
  assert.equal(headers["X-Olla-Session-ID"], "sess-abc-r1", "works when we set the value first (order independence)");
}

pi.emit("message_end", { message: { role: "assistant", stopReason: "stop" } }, fakeCtx("sess-abc"));
pi.emit("message_end", { message: { role: "assistant", stopReason: "aborted" } }, fakeCtx("sess-abc"));
pi.emit("message_end", { message: { role: "user", content: [] } }, fakeCtx("sess-abc"));
assert.equal(state()["sess-abc"], 1, "success, user abort, and non-assistant messages do not rotate");

{
  const headers: Record<string, string | null> = {};
  pi.emit("before_provider_headers", { headers }, fakeCtx("sess-xyz"));
  assert.equal(headers["X-Olla-Session-ID"], undefined, "other sessions untouched");
}

pi.emit("message_end", { message: { role: "assistant", stopReason: "error" } }, fakeCtx("sess-abc", "other-provider"));
pi.emit("before_provider_headers", { headers: {} }, fakeCtx("sess-abc", "other-provider"));
assert.equal(state()["sess-abc"], 1, "errors on other providers do not rotate");

await pi.commands.get("unstick")!.handler("", fakeCtx("sess-abc"));
assert.equal(state()["sess-abc"], 2, "/unstick rotates");
{
  const headers: Record<string, string | null> = {};
  pi.emit("before_provider_headers", { headers }, fakeCtx("sess-abc"));
  assert.equal(headers["X-Olla-Session-ID"], "sess-abc-r2", "manual rotation visible on next request");
}

pi.emit("message_end", { message: { role: "assistant", stopReason: "error" } }, fakeCtx(undefined!));
pi.emit("before_provider_headers", { headers: {} }, fakeCtx(undefined!));
assert.equal(stderrLines.length, 0, "no session id, no crash, no notice");

const pi2 = fakePi();
ollaUnstick(pi2.api, { statePath, writeStderr: () => {} });
pi2.emit("session_start", {}, fakeCtx("sess-abc"));
{
  const headers: Record<string, string | null> = {};
  pi2.emit("before_provider_headers", { headers }, fakeCtx("sess-abc"));
  assert.equal(headers["X-Olla-Session-ID"], "sess-abc-r2", "persisted rotations survive a restart");
}

fs.writeFileSync(statePath(), "{corrupt");
const pi3 = fakePi();
ollaUnstick(pi3.api, { statePath, writeStderr: () => {} });
pi3.emit("session_start", {}, fakeCtx("sess-abc"));
{
  const headers: Record<string, string | null> = {};
  pi3.emit("before_provider_headers", { headers }, fakeCtx("sess-abc"));
  assert.equal(headers["X-Olla-Session-ID"], undefined, "corrupt state file degrades to no rotation, no crash");
}

fs.rmSync(dir, { recursive: true, force: true });
console.log("all assertions passed");
