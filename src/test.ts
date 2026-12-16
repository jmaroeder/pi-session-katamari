import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

import sessionKatamari from "./index.ts";
import { MAX_CONFIG_BYTES, parseConfig, readConfigFile } from "./config.ts";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "session-katamari-test-"));
const configPath = () => path.join(dir, "session-katamari.json");
const statePath = () => path.join(dir, "session-katamari-rotations.json");
const notices: Array<[string, string | undefined]> = [];
const stderrLines: string[] = [];

interface FakePi {
  api: ExtensionAPI;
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
    } as ExtensionAPI,
    emit: (name, event, ctx) => {
      for (const fn of handlers.get(name) ?? []) fn(event, ctx);
    },
    commands,
  };
}

function fakeCtx(sessionId: string | undefined, provider = "olla", hasUI = true) {
  return {
    hasUI,
    model: { provider },
    sessionManager: { getSessionId: () => sessionId },
    ui: { notify: (message: string, level?: string) => notices.push([message, level]) },
  };
}

function state(): Record<string, number> {
  return JSON.parse(fs.readFileSync(statePath(), "utf8"));
}

function writeConfig(value: unknown): void {
  fs.writeFileSync(configPath(), `${JSON.stringify(value, null, 1)}\n`);
}

const CONFIG = {
  providers: {
    olla: { header: "X-Olla-Session-ID" },
    gateway: { header: "X-Custom-Route", template: "route-{sessionId}" },
  },
};

const pi = fakePi();
sessionKatamari(pi.api, { configPath, statePath, writeStderr: (m) => stderrLines.push(m) });

{
  const headers: Record<string, string | null> = {};
  pi.emit("before_provider_headers", { headers }, fakeCtx("sess-abc"));
  assert.equal(headers["X-Olla-Session-ID"], "sess-abc", "no config file: the Olla defaults write the routing header");
  assert.equal(stderrLines.length, 0, "a missing file selects the defaults, not a problem");
}

{
  const headers: Record<string, string | null> = {};
  pi.emit("before_provider_headers", { headers }, fakeCtx("sess-abc", "other-provider"));
  assert.equal(headers["X-Olla-Session-ID"], undefined, "the defaults cover Olla only");
}

fs.writeFileSync(configPath(), "{}");
{
  const headers: Record<string, string | null> = {};
  pi.emit("before_provider_headers", { headers }, fakeCtx("sess-abc"));
  assert.equal(headers["X-Olla-Session-ID"], "sess-abc", "an empty config keeps the Olla defaults");
}

writeConfig(CONFIG);

{
  const headers: Record<string, string | null> = {};
  pi.emit("before_provider_headers", { headers }, fakeCtx("sess-abc"));
  assert.equal(headers["X-Olla-Session-ID"], "sess-abc", "everyday write: the configured provider's header carries the session id");
}

{
  const headers: Record<string, string | null> = { "X-Olla-Session-ID": "sess-abc" };
  pi.emit("before_provider_headers", { headers }, fakeCtx("sess-abc"));
  assert.equal(headers["X-Olla-Session-ID"], "sess-abc", "a header the request already carries wins");
}

{
  const headers: Record<string, string | null> = { "X-Olla-Session-ID": null };
  pi.emit("before_provider_headers", { headers }, fakeCtx("sess-abc"));
  assert.equal(headers["X-Olla-Session-ID"], null, "a carried null (pi's delete) also wins");
}

{
  const headers: Record<string, string | null> = { "x-olla-session-id": "kept" };
  pi.emit("before_provider_headers", { headers }, fakeCtx("sess-abc"));
  assert.equal(headers["x-olla-session-id"], "kept", "presence is case-insensitive");
  assert.equal(headers["X-Olla-Session-ID"], undefined, "and no second copy is added");
}

{
  const headers: Record<string, string | null> = {};
  pi.emit("before_provider_headers", { headers }, fakeCtx("sess-gw", "gateway"));
  assert.equal(headers["X-Custom-Route"], "route-sess-gw", "the template renders {sessionId} into a configured header name");
}

{
  const headers: Record<string, string | null> = {};
  pi.emit("before_provider_headers", { headers }, fakeCtx("sess-abc", "other-provider"));
  assert.equal(headers["X-Olla-Session-ID"], undefined, "unconfigured providers get nothing");
}

pi.emit("message_end", { message: { role: "assistant", stopReason: "error" } }, fakeCtx("sess-abc"));
assert.deepEqual(state(), { "sess-abc": 1 }, "error finalizes -> one rotation, persisted");
assert.equal(notices.length, 1, "user notified");
assert.match(notices[0][0], /reroutes as sess-abc-r1/);

{
  const headers: Record<string, string | null> = { "X-Olla-Session-ID": "sess-abc" };
  pi.emit("before_provider_headers", { headers }, fakeCtx("sess-abc"));
  assert.equal(headers["X-Olla-Session-ID"], "sess-abc-r1", "rotation overwrites the carried base value");
}

{
  const headers: Record<string, string | null> = {};
  pi.emit("before_provider_headers", { headers }, fakeCtx("sess-abc"));
  assert.equal(headers["X-Olla-Session-ID"], "sess-abc-r1", "order independence: set first, still rotated");
}

{
  const headers: Record<string, string | null> = {};
  pi.emit("before_provider_headers", { headers }, fakeCtx("sess-other"));
  assert.equal(headers["X-Olla-Session-ID"], "sess-other", "other sessions carry their own base value, never another session's rotation");
}

pi.emit("message_end", { message: { role: "assistant", stopReason: "stop" } }, fakeCtx("sess-abc"));
pi.emit("message_end", { message: { role: "assistant", stopReason: "aborted" } }, fakeCtx("sess-abc"));
pi.emit("message_end", { message: { role: "user", content: [] } }, fakeCtx("sess-abc"));
assert.equal(state()["sess-abc"], 1, "success, user abort, and non-assistant messages do not rotate");

pi.emit("message_end", { message: { role: "assistant", stopReason: "error" } }, fakeCtx("sess-abc", "other-provider"));
assert.equal(state()["sess-abc"], 1, "errors on unconfigured providers do not rotate");

{
  const headers: Record<string, string | null> = {};
  pi.emit("before_provider_headers", { headers }, fakeCtx(undefined!, "gateway"));
  assert.equal(headers["X-Custom-Route"], undefined, "no session id: nothing is written");
}

pi.emit("message_end", { message: { role: "assistant", stopReason: "error" } }, fakeCtx(undefined!));
assert.equal(Object.keys(state()).length, 1, "no session id: no rotation, no crash");

pi.emit("message_end", { message: { role: "assistant", stopReason: "error" } }, fakeCtx("sess-gw", "gateway"));
assert.equal(state()["sess-gw"], 1, "a configured provider's error rotates its own session");
assert.match(notices.at(-1)![0], /route-sess-gw-r1/, "the rotation notice shows the rendered template plus marker");
{
  const headers: Record<string, string | null> = {};
  pi.emit("before_provider_headers", { headers }, fakeCtx("sess-gw", "gateway"));
  assert.equal(headers["X-Custom-Route"], "route-sess-gw-r1", "rotation appends the -r marker to the rendered template");
}

await pi.commands.get("reroute")!.handler("", fakeCtx("sess-abc"));
assert.equal(state()["sess-abc"], 2, "/reroute rotates");
{
  const headers: Record<string, string | null> = {};
  pi.emit("before_provider_headers", { headers }, fakeCtx("sess-abc"));
  assert.equal(headers["X-Olla-Session-ID"], "sess-abc-r2", "manual rotation visible on the next request");
}

await pi.commands.get("reroute")!.handler("", fakeCtx("sess-abc", "other-provider"));
assert.equal(state()["sess-abc"], 2, "/reroute on an unconfigured provider changes nothing");
assert.equal(notices.at(-1)![0], "pi-session-katamari: nothing to reroute; no routing header is configured for this session's provider.");

const pi2 = fakePi();
sessionKatamari(pi2.api, { configPath, statePath, writeStderr: () => {} });
{
  const headers: Record<string, string | null> = {};
  pi2.emit("before_provider_headers", { headers }, fakeCtx("sess-abc"));
  assert.equal(headers["X-Olla-Session-ID"], "sess-abc-r2", "persisted rotations survive a restart");
}

fs.writeFileSync(configPath(), "{corrupt");
const pi3 = fakePi();
sessionKatamari(pi3.api, { configPath, statePath, writeStderr: (m) => stderrLines.push(m) });
{
  const headers: Record<string, string | null> = {};
  pi3.emit("before_provider_headers", { headers }, fakeCtx("sess-abc", "olla", false));
  assert.equal(headers["X-Olla-Session-ID"], undefined, "corrupt config: nothing is written, no crash");
  assert.equal(stderrLines.length, 1, "the problem is reported once, on stderr when there is no UI");
  assert.match(stderrLines[0], /session-katamari\.json/);
  assert.match(stderrLines[0], /not valid JSON/);
}
{
  const headers: Record<string, string | null> = {};
  pi3.emit("before_provider_headers", { headers }, fakeCtx("sess-abc", "olla", false));
  assert.equal(stderrLines.length, 1, "the same problem is not reported again");
}
writeConfig(CONFIG);
{
  const headers: Record<string, string | null> = {};
  pi3.emit("before_provider_headers", { headers }, fakeCtx("sess-abc", "olla", false));
  assert.equal(headers["X-Olla-Session-ID"], "sess-abc-r2", "a fixed config applies without restarting");
}

fs.writeFileSync(configPath(), " ".repeat(MAX_CONFIG_BYTES + 1));
{
  const result = readConfigFile(configPath());
  assert.ok("problem" in result);
  assert.match((result as { problem: string }).problem, /larger than/);
}

{
  const result = readConfigFile(path.join(dir, "missing.json"));
  assert.ok("config" in result);
  if ("config" in result) assert.equal(result.config.providers.get("olla")?.header, "X-Olla-Session-ID", "a missing file selects the Olla defaults");
}

fs.writeFileSync(configPath(), "   ");
{
  const result = readConfigFile(configPath());
  assert.ok("config" in result);
  if ("config" in result) assert.equal(result.config.providers.get("olla")?.header, "X-Olla-Session-ID", "a whitespace-only file selects the defaults too");
}

const problemOf = (text: string): string => {
  const result = parseConfig(text);
  assert.ok("problem" in result, `expected a problem for ${text}`);
  return (result as { problem: string }).problem;
};
assert.match(problemOf(`{"providers": {"olla": {}}}`), /must set "header"/, "a provider without a header is refused");
assert.match(problemOf(`{"providers": {"olla": {"header": "Authorization"}}}`), /cannot be configured/, "a reserved header cannot be configured");
assert.match(problemOf(`{"providers": {"olla": {"header": "X-A", "template": "{nope}"}}}`), /only placeholder is \{sessionId\}/, "an unknown placeholder is refused");
assert.match(problemOf(`{"providers": {"olla": {"header": "X-A", "template": 7}}}`), /must be a string/, "a non-string template is refused");
assert.match(problemOf(`{"headers": {}}`), /unknown key/, "an unknown top-level key is refused");
assert.match(problemOf(`{"providers": {"olla": {"header": "X-A", "routing": true}}}`), /unknown key/, "an unknown option in a provider block is refused");
{
  const result = parseConfig("{}");
  assert.ok("config" in result);
  if ("config" in result) assert.equal(result.config.providers.get("olla")?.header, "X-Olla-Session-ID", "an empty object keeps the defaults");
}

writeConfig({ providers: { gateway: { header: "X-Custom-Route" } } });
const pi4 = fakePi();
sessionKatamari(pi4.api, { configPath, statePath, writeStderr: () => {} });
{
  const headers: Record<string, string | null> = {};
  pi4.emit("before_provider_headers", { headers }, fakeCtx("sess-mrg"));
  assert.equal(headers["X-Olla-Session-ID"], "sess-mrg", "a parsed file keeps the Olla defaults for providers it does not list");
}
{
  const headers: Record<string, string | null> = {};
  pi4.emit("before_provider_headers", { headers }, fakeCtx("sess-mrg", "gateway"));
  assert.equal(headers["X-Custom-Route"], "sess-mrg", "the file's own provider entries work alongside the defaults");
}

writeConfig({ providers: { olla: { header: "X-Custom-Olla" } } });
const pi5 = fakePi();
sessionKatamari(pi5.api, { configPath, statePath, writeStderr: () => {} });
{
  const headers: Record<string, string | null> = {};
  pi5.emit("before_provider_headers", { headers }, fakeCtx("sess-ovr"));
  assert.equal(headers["X-Custom-Olla"], "sess-ovr", "a file's entry for a provider replaces the default's");
  assert.equal(headers["X-Olla-Session-ID"], undefined, "the default header is not written alongside it");
}

writeConfig(CONFIG);
const pi6 = fakePi();
sessionKatamari(pi6.api, { configPath, statePath, writeStderr: () => {} });

const PREFILL_REJECTION = '[System Error] 400: {"message":"oMLX prefill memory guard rejected this prompt: Prefill would require ~56.94 GB peak","type":"invalid_request_error","code":"prefill_memory_exceeded"}';

pi6.emit("message_end", { message: { role: "assistant", stopReason: "error", errorMessage: PREFILL_REJECTION } }, fakeCtx("sess-rej"));
assert.equal(state()["sess-rej"], undefined, "a request the backend rejected is not a stuck pin: no rotation");
assert.match(notices.at(-1)![0], /rejected the request itself \(HTTP 400\)/, "the notice names the rejection status");
assert.match(notices.at(-1)![0], /not a routing failure/, "the notice explains why the session was not rerouted");
{
  const seen = notices.length;
  pi6.emit("message_end", { message: { role: "assistant", stopReason: "error", errorMessage: PREFILL_REJECTION } }, fakeCtx("sess-rej"));
  assert.equal(notices.length, seen, "the identical rejection is not noticed again");
  pi6.emit("message_end", { message: { role: "assistant", stopReason: "error", errorMessage: PREFILL_REJECTION.replace("56.94", "57.01") } }, fakeCtx("sess-rej"));
  assert.equal(notices.length, seen + 1, "a changed rejection is noticed again");
  assert.equal(state()["sess-rej"], undefined, "repeated rejections still never rotate");
}

pi6.emit("message_end", { message: { role: "assistant", stopReason: "error", errorMessage: "500: upstream connect error" } }, fakeCtx("sess-rej"));
assert.equal(state()["sess-rej"], 1, "a server error still rotates");

pi6.emit("message_end", { message: { role: "assistant", stopReason: "error", errorMessage: "429: rate limit exceeded" } }, fakeCtx("sess-r429"));
assert.equal(state()["sess-r429"], 1, "429 is endpoint load, where rotation is the escape, so it still rotates");

pi6.emit("message_end", { message: { role: "assistant", stopReason: "error", errorMessage: "OpenAI API error (413): request entity too large" } }, fakeCtx("sess-413"));
assert.equal(state()["sess-413"], undefined, "an HTTP 413 request-size rejection does not rotate");

pi6.emit("message_end", { message: { role: "assistant", stopReason: "error", errorMessage: "400 status code (no body)" } }, fakeCtx("sess-nobody"));
assert.equal(state()["sess-nobody"], undefined, "a bodyless 400 rejection does not rotate");

pi6.emit("message_end", { message: { role: "assistant", stopReason: "error" } }, fakeCtx("sess-noerr"));
assert.equal(state()["sess-noerr"], 1, "an error with no message at all still rotates: the pin might be stuck");

fs.rmSync(dir, { recursive: true, force: true });
console.log("all assertions passed");