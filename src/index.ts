/**
 * pi-olla-unstick: escape a stuck Olla endpoint by rotating the sticky-routing header on failure.
 *
 * When an assistant request finalizes with stopReason "error" (HTTP failure, or a mid-stream abort
 * such as oMLX's memory guard), the session's Olla sticky pin is suspect: Olla moves a pin only on
 * transport-level failover and never retries a request once any response byte has reached the
 * client. The next request for this session therefore carries a fresh X-Olla-Session-ID value
 * (<sessionId>-r<N>): a key Olla's sticky wrapper has never seen, which is a guaranteed miss and a
 * fresh least-connections roll, while the old pin ages out via TTL or the health-based purge.
 *
 * Load-order independent with respect to pi-session-affinity, whose "a header the request already
 * carries wins" rule means an overwritten value survives and a value set first is not re-added.
 * /unstick rotates by hand. Rotations persist per session id in <agentDir>/olla-unstick.json, so
 * /resume does not fall back to a trapped base id. Needs nothing from Olla beyond sticky sessions
 * being enabled.
 */
import * as fs from "node:fs";
import * as path from "node:path";

import { getAgentDir, type ExtensionAPI } from "@earendil-works/pi-coding-agent";

export const ROUTING_HEADER = "X-Olla-Session-ID";
export const PROVIDER = "olla";
export const STATE_FILE_NAME = "olla-unstick.json";

const SESSION_ID_SHAPE = /^[A-Za-z0-9](?:[A-Za-z0-9._-]{0,126}[A-Za-z0-9])?$/;

export interface UnstickOptions {
  /** Where the rotation map lives; default `<agentDir>/olla-unstick.json`, asked of pi at every read. */
  statePath?: () => string;
  /** Where a notice goes when the session has no UI; default process.stderr. */
  writeStderr?: (message: string) => void;
}

interface NoticeContext {
  sessionManager: { getSessionId: () => string | undefined };
  model?: { provider?: string };
  ui?: { notify?: (message: string, level?: string) => void };
}

type Rotations = Record<string, number>;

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

function sessionIdOf(ctx: NoticeContext): string | undefined {
  const id = ctx.sessionManager.getSessionId();
  return typeof id === "string" && SESSION_ID_SHAPE.test(id) ? id : undefined;
}

export default function ollaUnstick(pi: ExtensionAPI, options: UnstickOptions = {}): void {
  const writeStderr = options.writeStderr ?? ((message: string) => process.stderr.write(`${message}\n`));
  const statePath = options.statePath ?? (() => path.join(getAgentDir(), STATE_FILE_NAME));
  let rotations: Rotations = {};
  let loadedFrom: string | undefined;

  const reload = (): string => {
    const file = statePath();
    if (file !== loadedFrom) {
      rotations = readRotations(file);
      loadedFrom = file;
    }
    return file;
  };

  const rotate = (ctx: NoticeContext, source: string): boolean => {
    const sessionId = sessionIdOf(ctx);
    if (sessionId === undefined) return false;
    const file = reload();
    const held = rotations[sessionId];
    const next = (typeof held === "number" && held > 0 ? held : 0) + 1;
    rotations[sessionId] = next;
    writeRotations(file, rotations);
    const target = `${sessionId}-r${next}`;
    const notice = `pi-olla-unstick: ${source}; next Olla request reroutes as ${target}.`;
    if (typeof ctx.ui?.notify === "function") ctx.ui.notify(notice, "warning");
    else writeStderr(notice);
    return true;
  };

  pi.on("session_start", (_event, ctx) => {
    reload();
  });

  pi.on("message_end", (event, ctx) => {
    if (event.message.role !== "assistant") return;
    if ((event.message as { stopReason?: string }).stopReason !== "error") return;
    if (ctx.model?.provider !== PROVIDER) return;
    rotate(ctx as NoticeContext, "request failed");
  });

  pi.on("before_provider_headers", (event, ctx) => {
    if (ctx.model?.provider !== PROVIDER) return;
    const sessionId = sessionIdOf(ctx as NoticeContext);
    if (sessionId === undefined) return;
    const held = rotations[sessionId];
    if (typeof held !== "number" || held < 1) return;
    event.headers[ROUTING_HEADER] = `${sessionId}-r${held}`;
  });

  pi.registerCommand("unstick", {
    description: "Rotate this session's Olla routing key now (manual escape from a stuck endpoint)",
    handler: async (_args: string, ctx: NoticeContext) => {
      rotate(ctx, "manual unstick requested");
    },
  });
}
