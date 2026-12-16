/**
 * The config file: `session-katamari.json` in pi's agent dir (README *Configuration*).
 *
 *   { "providers": { "<provider>": { "header": "<header name>", "template": "<value template>" } } }
 *
 * "header" is required: the session routing header name for that provider's requests. "template" defaults to
 * {sessionId}. Validated whole, at the boundary: a file with any problem is refused as a whole, with one message
 * naming the file and the problem, and the extension then writes no headers. A partial reading would route some
 * sessions and not others, which is harder to notice than nothing at all. Defaults merge in per provider:
 * every reading — a missing file, an empty one, or a file that parses — carries DEFAULT_CONFIG's entries unless
 * the file specifies that provider itself.
 */
import * as fs from "node:fs";

export const CONFIG_FILE_NAME = "session-katamari.json";
export const SESSION_ID_PLACEHOLDER = "{sessionId}";

/** The file is read on every request; a bound keeps a mistake (a log redirected here) from costing every request. */
export const MAX_CONFIG_BYTES = 64 * 1024;
const MAX_TEMPLATE_CHARS = 1024;
const DEFAULT_TEMPLATE = SESSION_ID_PLACEHOLDER;

export interface ProviderRouting {
  /** The session routing header name for this provider's requests. */
  header: string;
  /** The value template, with {sessionId} replaced by the pi session id. */
  template: string;
}

export interface KatamariConfig {
  /** Provider id -> the routing header its requests carry. */
  providers: ReadonlyMap<string, ProviderRouting>;
}

export type ConfigResult = { config: KatamariConfig } | { problem: string };

/** With no provider specified in the file, Olla's sticky routing works out of the box: provider "olla" carries
 *  its session id in X-Olla-Session-ID. A file's entry for a provider replaces the default's. */
export const DEFAULT_CONFIG: KatamariConfig = {
  providers: new Map([["olla", { header: "X-Olla-Session-ID", template: DEFAULT_TEMPLATE }]]),
};

/** The file's providers ride on top of the defaults: an entry in the file replaces the default for that provider,
 *  an unspecified provider keeps its default. */
function withDefaults(fileProviders: ReadonlyMap<string, ProviderRouting>): KatamariConfig {
  const providers = new Map(DEFAULT_CONFIG.providers);
  for (const [provider, routing] of fileProviders) providers.set(provider, routing);
  return { providers };
}
const TOP_LEVEL_KEYS = new Set(["providers"]);
const PROVIDER_NAME_SHAPE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
/** RFC 9110 token: what an HTTP field name may contain. */
const HEADER_NAME_SHAPE = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;
/** Visible ASCII and spaces only: a template can never carry a line break or a non-ASCII byte into a request. */
const TEMPLATE_SHAPE = /^[\x20-\x7e]+$/;
const PLACEHOLDER_SHAPE = /\{[^{}]*\}/g;
/**
 * Headers the HTTP client, the transport or the provider's credentials own. Setting one could break every
 * request or replace a credential, and no routing key needs one. `__proto__` is a valid token, but assigning it
 * to a header object reaches the prototype setter.
 */
const RESERVED_HEADERS = new Set(["__proto__", "authorization", "connection", "cookie", "host", "keep-alive", "te", "trailer", "transfer-encoding", "upgrade", "x-api-key", "api-key", "x-litellm-api-key", "x-goog-api-key", "anthropic-api-key"]);
const RESERVED_HEADER_PREFIXES = ["content-", "proxy-"];

type Parsed<T> = { value: T } | { problem: string };

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));
const providerProblem = (name: unknown) =>
  `${JSON.stringify(name)} is not a provider name (letters, digits, ".", "_" and "-", starting with a letter or digit, as in models.json)`;

function isReservedHeader(name: string): boolean {
  const lower = name.toLowerCase();
  return RESERVED_HEADERS.has(lower) || RESERVED_HEADER_PREFIXES.some((prefix) => lower.startsWith(prefix));
}

function headerProblem(where: string, name: unknown): string | undefined {
  if (name === undefined) return `${where} must set "header", the session routing header name for its requests`;
  if (typeof name !== "string") return `${where}: "header" must be a string`;
  if (!HEADER_NAME_SHAPE.test(name)) return `${where}: ${JSON.stringify(name)} is not an HTTP header name`;
  if (isReservedHeader(name)) return `${where}: ${JSON.stringify(name)} cannot be configured (the HTTP client, the transport or the provider's credentials own it)`;
  return undefined;
}

function templateProblem(where: string, template: unknown): string | undefined {
  if (typeof template !== "string") return `${where} must be a string`;
  if (template === "") return `${where} must not be empty`;
  if (!TEMPLATE_SHAPE.test(template)) return `${where} may contain only printable ASCII characters and spaces`;
  if (template.length > MAX_TEMPLATE_CHARS) return `${where} is longer than ${MAX_TEMPLATE_CHARS} characters`;
  const unknown = (template.match(PLACEHOLDER_SHAPE) ?? []).find((placeholder) => placeholder !== SESSION_ID_PLACEHOLDER);
  if (unknown !== undefined) return `${where} uses ${JSON.stringify(unknown)}; the only placeholder is {sessionId}`;
  return undefined;
}

function parseProviderBlock(provider: string, block: unknown): Parsed<ProviderRouting> {
  const where = `"providers".${JSON.stringify(provider)}`;
  if (!isObject(block)) return { problem: `${where} must be an object with "header" and optional "template"` };
  const unknownKey = Object.keys(block).find((key) => key !== "header" && key !== "template");
  if (unknownKey !== undefined) return { problem: `${where}: unknown key ${JSON.stringify(unknownKey)} (expected "header" and optional "template")` };
  const header = headerProblem(where, block.header);
  if (header !== undefined) return { problem: header };
  const templateValue = block.template === undefined ? DEFAULT_TEMPLATE : block.template;
  const template = templateProblem(`${where}.template`, templateValue);
  if (template !== undefined) return { problem: template };
  return { value: { header: block.header as string, template: templateValue as string } };
}

function parseProviders(raw: unknown): Parsed<Map<string, ProviderRouting>> {
  if (raw === undefined) return { value: new Map() };
  if (!isObject(raw)) return { problem: `"providers" must be an object of provider name to routing options` };
  const providers = new Map<string, ProviderRouting>();
  for (const [provider, block] of Object.entries(raw)) {
    if (!PROVIDER_NAME_SHAPE.test(provider)) return { problem: providerProblem(provider) };
    const parsed = parseProviderBlock(provider, block);
    if ("problem" in parsed) return parsed;
    providers.set(provider, parsed.value);
  }
  return { value: providers };
}

/** The config a file's text describes, or the first problem with it. */
export function parseConfig(text: string): ConfigResult {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (error) {
    return { problem: `is not valid JSON (${errorText(error)})` };
  }
  if (!isObject(raw)) return { problem: "must be a JSON object" };
  const unknownKey = Object.keys(raw).find((key) => !TOP_LEVEL_KEYS.has(key));
  if (unknownKey !== undefined) return { problem: `unknown key ${JSON.stringify(unknownKey)} (expected "providers")` };
  const providers = parseProviders(raw.providers);
  if ("problem" in providers) return providers;
  return { config: withDefaults(providers.value) };
}

const errorCode = (error: unknown) => (error as NodeJS.ErrnoException | undefined)?.code;

/** Reads and validates `file`. A missing file is the empty config; every problem is prefixed with the file's path. */
export function readConfigFile(file: string): ConfigResult {
  let text: string;
  try {
    const stat = fs.statSync(file);
    if (!stat.isFile()) return { problem: `${file}: is not a regular file` };
    if (stat.size > MAX_CONFIG_BYTES) return { problem: `${file}: is larger than ${MAX_CONFIG_BYTES} bytes` };
    text = fs.readFileSync(file, "utf8");
  } catch (error) {
    if (errorCode(error) === "ENOENT") return { config: DEFAULT_CONFIG };
    return { problem: `${file}: cannot be read (${errorText(error)})` };
  }
  if (text.trim() === "") return { config: DEFAULT_CONFIG };
  const result = parseConfig(text);
  return "problem" in result ? { problem: `${file}: ${result.problem}` } : result;
}