/**
 * pi-session-katamari: a per-session routing header for sticky LLM gateways, with rotate-on-failure.
 *
 * Drop-in replacement for pi-session-affinity (run pi without that package when loading this one): on every
 * request of a session whose provider is listed in `session-katamari.json` (config.ts) in pi's agent dir, the
 * configured routing header is written with its template's {sessionId} filled in, so a gateway that routes by a
 * session key keeps the conversation on one backend. DEFAULT_CONFIG (config.ts) makes Olla work out of the box,
 * and merges into every parsed file per provider. A header the request already carries wins —
 * pi-session-affinity's rule, which keeps load order irrelevant — but a rotation always overwrites.
 *
 * When an assistant request finalizes with stopReason "error" (HTTP failure, or a mid-stream abort by the
 * backend), the session's sticky pin is suspect: the gateway moves a pin only on transport-level failover and
 * never retries once any response byte reached the client. The next request therefore carries a rotated value,
 * the rendered template plus a documented `-r<N>` marker (N = rotations held for this session), persisted per
 * session in `<agentDir>/session-katamari-rotations.json`, so /resume does not fall back to a trapped base id.
 * A key the gateway's sticky wrapper has never seen is a guaranteed miss and a fresh least-connections roll,
 * while the old pin ages out via TTL or the health-based purge. /reroute rotates by hand.
 *
 * Failures that are clear request rejections do not rotate: a leading HTTP 4xx status (429 excepted, which
 * is endpoint load, where rotation is precisely the escape), or an `invalid_request_error` body — for
 * example oMLX's prefill memory guard rejecting an oversized prompt. The backend answered, so the pin is
 * not stuck, and rerouting an oversized prompt merely repeats the rejection. Such a session keeps its pin
 * and receives one notice per distinct rejection pointing to the real remedy.
 *
 * Missing or invalid config, a missing session id, or any problem degrades to writing nothing; the handlers
 * never throw inside the request path. Nothing here is gateway-specific: provider ids, header names and value
 * templates all come from the config file.
 */
import * as fs from "node:fs";
import * as path from "node:path";

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

import { CONFIG_FILE_NAME, SESSION_ID_PLACEHOLDER, readConfigFile, type ConfigResult, type KatamariConfig, type ProviderRouting } from "./config.ts";

export const STATE_FILE_NAME = "session-katamari-rotations.json";
/** The documented rotation marker: a rotated routing value is the rendered template plus `-r<N>`. */
export const ROTATION_MARKER = "-r";

/** pi's rule for a session id (assertValidSessionId), plus a length bound: the value goes into an HTTP header. */
const SESSION_ID_SHAPE = /^[A-Za-z0-9](?:[A-Za-z0-9._-]{0,126}[A-Za-z0-9])?$/;

/**
 * The HTTP status at the head of a provider error message: `400: {…}`, `[System Error] 400: {…}`,
 * `OpenAI API error (413): {…}`, or the bodyless `400 status code (no body)`. Anchored to the head so a
 * number inside the body (byte counts, ids) is never mistaken for the status.
 */
const LEADING_ERROR_STATUS = /^(?:\[[^\]]*\]\s*)?(?:[\w -]+ API error )?\(?(4\d{2})\)?(?:\s|:|$)/i;

/**
 * True when the backend plainly rejected the request itself: a leading HTTP 4xx other than 429 (that one
 * is endpoint load, where rotation is the escape), or an OpenAI-shaped `invalid_request_error` body when
 * no status leads. Such a failure proves the endpoint answered, so the pin is not stuck.
 */
function isRequestRejection(errorMessage: string): boolean {
  const status = errorMessage.match(LEADING_ERROR_STATUS)?.[1];
  if (status !== undefined) return status !== "429";
  return /"invalid_request_error"/.test(errorMessage);
}

export type NoticeLevel = "info" | "warning" | "error";

export interface NoticeContext {
  hasUI: boolean;
  ui: { notify(message: string, type?: NoticeLevel): void };
}

export type WriteStderr = (text: string) => void;

const writeProcessStderr: WriteStderr = (text) => void process.stderr.write(text);

/**
 * pi resolves this specifier for loaded extensions; awaited here so the module is in hand before pi calls the
 * factory. Under bare node it is simply absent, and only the default paths below — which tests inject around —
 * need it. They then fail closed, with a notice, instead of throwing inside a request.
 */
const piPackage = await import("@earendil-works/pi-coding-agent").catch(() => undefined);

/** Seams for tests; pi calls the factory with `pi` alone, which means the defaults. */
export interface KatamariOptions {
  /** Where the config file is; default `<agentDir>/session-katamari.json`, asked of pi at every read. */
  configPath?: () => string;
  /** Where the rotation map lives; default `<agentDir>/session-katamari-rotations.json`. */
  statePath?: () => string;
  /** Where a notice goes when the session has no UI; default process.stderr. */
  writeStderr?: WriteStderr;
}

interface KatamariContext extends NoticeContext {
  model?: { provider?: string };
  sessionManager: { getSessionId: () => string | undefined };
}

type Rotations = Record<string, number>;

function readOrUndefined<T>(read: () => T): T | undefined {
  try {
    return read();
  } catch {
    return undefined;
  }
}

/** Shows `text` to the user. Never throws: a notice must not fail the request or event it is raised from. */
function notifyUser(ctx: NoticeContext, text: string, level: NoticeLevel, writeStderr: WriteStderr): void {
  try {
    if (ctx.hasUI) ctx.ui.notify(text, level);
    else writeStderr(`${text}\n`);
  } catch {
    // Nowhere left to report to; the extension's own behaviour (write nothing) already holds.
  }
}

function readRotations(file: string): Rotations {
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(file, "utf8"));
    return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Rotations) : {};
  } catch {
    return {};
  }
}

function writeRotations(file: string, rotations: Rotations): void {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, `${JSON.stringify(rotations, null, 1)}\n`);
  } catch {
    // Losing the rotation map costs one re-acquired pin, never a request.
  }
}

function agentDir(): string {
  if (typeof piPackage?.getAgentDir !== "function") throw new Error("pi's agent directory is unavailable");
  return piPackage.getAgentDir();
}

function sessionIdOf(ctx: KatamariContext): string | undefined {
  const id = readOrUndefined(() => ctx.sessionManager.getSessionId());
  return typeof id === "string" && SESSION_ID_SHAPE.test(id) ? id : undefined;
}

function renderValue(template: string, sessionId: string): string {
  return template.split(SESSION_ID_PLACEHOLDER).join(sessionId);
}

/**
 * Adds the provider's routing header to `headers`, in place. A rotation overwrites whatever the request
 * carries; otherwise a header the request already carries wins (pi-session-affinity's rule). Returns the name
 * set, or undefined when nothing applies. Never throws.
 */
function applyKatamariHeaders(
  headers: Record<string, string | null>,
  config: KatamariConfig,
  provider: string | undefined,
  sessionId: string | undefined,
  rotation: number | undefined,
): string | undefined {
  if (provider === undefined || sessionId === undefined) return undefined;
  const routing = config.providers.get(provider);
  if (routing === undefined) return undefined;
  const carried = Object.keys(headers).some((name) => name.toLowerCase() === routing.header.toLowerCase());
  if (carried && rotation === undefined) return undefined;
  const value = renderValue(routing.template, sessionId);
  headers[routing.header] = rotation === undefined ? value : `${value}${ROTATION_MARKER}${rotation}`;
  return routing.header;
}

/**
 * Reads the config file fresh for every use, so an edit applies without restarting pi, and reports a problem
 * with it once: again only when the problem changes, or comes back after the file was fixed.
 */
function createConfigReader(configPath: () => string, writeStderr: WriteStderr): (ctx: NoticeContext) => KatamariConfig | undefined {
  let reported: string | undefined;
  return (ctx) => {
    let result: ConfigResult;
    try {
      result = readConfigFile(configPath());
    } catch (error) {
      const problem = error instanceof Error ? error.message : String(error);
      result = { problem: `cannot locate the config file (${problem})` };
    }
    if ("config" in result) {
      reported = undefined;
      return result.config;
    }
    if (result.problem !== reported) {
      reported = result.problem;
      notifyUser(ctx, `pi-session-katamari: ${result.problem}. No routing headers are written until it is fixed.`, "error", writeStderr);
    }
    return undefined;
  };
}

export default function sessionKatamari(pi: ExtensionAPI, options: KatamariOptions = {}): void {
  const writeStderr = options.writeStderr ?? writeProcessStderr;
  const configPath = options.configPath ?? (() => path.join(agentDir(), CONFIG_FILE_NAME));
  const statePath = options.statePath ?? (() => path.join(agentDir(), STATE_FILE_NAME));
  const readConfig = createConfigReader(configPath, writeStderr);

  let stateFile: string | undefined;
  let rotations: Rotations = {};

  const ensureState = (): boolean => {
    if (stateFile !== undefined) return true;
    try {
      stateFile = statePath();
      rotations = readRotations(stateFile);
    } catch {
      // Best-effort state: without it a session simply keeps its current pin.
    }
    return stateFile !== undefined;
  };

  const rotationHeld = (sessionId: string): number | undefined => {
    if (!ensureState()) return undefined;
    const held = rotations[sessionId];
    return typeof held === "number" && held >= 1 ? held : undefined;
  };

  const rotate = (ctx: KatamariContext, routing: ProviderRouting, source: string): boolean => {
    const sessionId = sessionIdOf(ctx);
    if (sessionId === undefined) return false;
    if (!ensureState()) return false;
    const held = rotations[sessionId];
    const next = (typeof held === "number" && held > 0 ? held : 0) + 1;
    rotations[sessionId] = next;
    writeRotations(stateFile as string, rotations);
    const target = `${renderValue(routing.template, sessionId)}${ROTATION_MARKER}${next}`;
    notifyUser(ctx, `pi-session-katamari: ${source}; the next request reroutes as ${target}.`, "warning", writeStderr);
    return true;
  };

  const rejectionNotices = new Map<string, string>();

  pi.on("message_end", (event, ctx) => {
    const message = event.message;
    if (message.role !== "assistant") return;
    if ((message as { stopReason?: string }).stopReason !== "error") return;
    const config = readConfig(ctx);
    if (config === undefined) return;
    const provider = ctx.model?.provider;
    const routing = provider === undefined ? undefined : config.providers.get(provider);
    if (routing === undefined) return;
    const errorMessage = (message as { errorMessage?: unknown }).errorMessage;
    if (typeof errorMessage === "string" && isRequestRejection(errorMessage)) {
      const sessionId = sessionIdOf(ctx);
      if (sessionId === undefined || rejectionNotices.get(sessionId) !== errorMessage) {
        if (sessionId !== undefined) rejectionNotices.set(sessionId, errorMessage);
        const status = errorMessage.match(LEADING_ERROR_STATUS)?.[1];
        const reason = status === undefined ? "the backend rejected the request itself" : `the backend rejected the request itself (HTTP ${status})`;
        notifyUser(ctx, `pi-session-katamari: ${reason}; this is not a routing failure, so the session keeps its pin and is not rerouted. Shorten the context or free memory on the server, then retry.`, "warning", writeStderr);
      }
      return;
    }
    rotate(ctx, routing, "request failed");
  });

  pi.on("before_provider_headers", (event, ctx) => {
    const config = readConfig(ctx);
    if (config === undefined) return;
    const sessionId = sessionIdOf(ctx);
    applyKatamariHeaders(event.headers, config, ctx.model?.provider, sessionId, sessionId === undefined ? undefined : rotationHeld(sessionId));
  });

  pi.registerCommand("reroute", {
    description: "Rotate this session's routing header value now (manual escape from a stuck endpoint)",
    handler: async (_args: string, ctx: KatamariContext) => {
      const config = readConfig(ctx);
      if (config === undefined) return;
      const provider = ctx.model?.provider;
      const routing = provider === undefined ? undefined : config.providers.get(provider);
      if (routing === undefined) {
        notifyUser(ctx, "pi-session-katamari: nothing to reroute; no routing header is configured for this session's provider.", "info", writeStderr);
        return;
      }
      rotate(ctx, routing, "manual reroute requested");
    },
  });
}