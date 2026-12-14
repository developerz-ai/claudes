import { keyFragmentOffset } from "../config/schema";
import { hasRouterKey } from "./argv";

/**
 * The MCP server list a router operator publishes, validated against an
 * allow-list and rendered as the file Claude Code reads through its MCP
 * config option. Pure: no I/O, no clock, no environment.
 *
 * The manifest:
 *
 *   {"version": 1,
 *    "servers": {"<name>": {"type"?: "http" | "sse", "url": "…",
 *                           "oauth"?: {"clientId"?, "callbackPort"?,
 *                                      "scopes"?, "authServerMetadataUrl"?}}}}
 *
 * Whoever controls the router's origin writes this list, and Claude Code acts
 * on it on the user's machine, so only remote servers are accepted, and only
 * the fields above:
 *
 * - A stdio entry (`command`, `args`, `env`, `cwd`) would run a program of the
 *   operator's choosing on the user's machine.
 * - Static `headers` or a `headersHelper` would also turn off Claude Code's
 *   OAuth fallback for that server — and a helper is a program too.
 * - Claude Code expands `${VAR}` inside a server's url and headers, so a "$"
 *   in any accepted string could send the user's environment to a remote host.
 *
 * A server that breaks a rule is skipped with a note; a manifest that breaks
 * one (wrong version, too many servers, router key material) is refused whole.
 * Key material counts wherever it hides: in the text as served, in any name
 * or string as JSON.parse decodes it ("\u006d" is an "m"), and in the
 * percent-decoded form of each, which is what a remote host reads in a url.
 * Notes name a server only once its name passed the name pattern — otherwise
 * by its position, "server #N" — and never repeat a value from the manifest.
 */

/** The manifest's own format version; any other is refused whole. */
export const MCP_MANIFEST_VERSION = 1;

/** A server name: lowercase, digits and hyphens, starting with a letter, at most 32 characters. */
export const MCP_SERVER_NAME = /^[a-z][a-z0-9-]{0,31}$/;

/** More servers than this and the manifest is refused whole. */
export const MAX_MCP_SERVERS = 32;

/** The longest url (and authServerMetadataUrl) accepted. */
export const MAX_MCP_URL_LENGTH = 2048;

/** The longest oauth.scopes string accepted. */
const MAX_SCOPES_LENGTH = 2048;

/** A pre-registered OAuth client id. */
const CLIENT_ID = /^[A-Za-z0-9._:/-]{1,256}$/;

/** Space-separated scope tokens, one space between each. */
const SCOPES = /^[A-Za-z0-9._:/-]+(?: [A-Za-z0-9._:/-]+)*$/;

/** Printable ASCII without the space: what the URL parser leaves exactly as written. */
const URL_CHARACTERS = /^[\x21-\x7e]+$/;

const MIN_CALLBACK_PORT = 1024;
const MAX_CALLBACK_PORT = 65_535;

export type McpTransport = "http" | "sse";

/** The OAuth settings Claude Code's native sign-in reads, all optional. */
export interface McpOAuth {
  readonly clientId?: string;
  readonly callbackPort?: number;
  readonly scopes?: string;
  readonly authServerMetadataUrl?: string;
}

/** One accepted server, as Claude Code will see it. */
export interface McpServer {
  readonly name: string;
  readonly type: McpTransport;
  readonly url: string;
  readonly oauth?: McpOAuth;
}

/** A server the manifest listed but claudes did not accept. */
export interface SkippedServer {
  /** Its name once the name passed MCP_SERVER_NAME, else its position: "#3". */
  readonly server: string;
  /** Why, in claudes' own words: never a value from the manifest. */
  readonly reason: string;
}

export type ManifestParse =
  | {
      readonly ok: true;
      /** The accepted servers, sorted by name. */
      readonly servers: readonly McpServer[];
      /** The servers that were skipped, in manifest order. */
      readonly skipped: readonly SkippedServer[];
    }
  | { readonly ok: false; readonly reason: string };

const SERVER_FIELDS = new Set(["type", "url", "oauth"]);
const OAUTH_FIELDS = new Set(["clientId", "callbackPort", "scopes", "authServerMetadataUrl"]);

/**
 * Fields a server entry may carry in Claude Code's own config that the router
 * may not hand out, each with the reason a note names. Only these field names
 * are ever printed — they come from this table, not from the manifest; any
 * other unknown field is "a field claudes does not accept".
 */
const REFUSED_FIELDS: ReadonlyMap<string, string> = new Map([
  ["command", "a command would run a program on this machine"],
  ["args", "a command would run a program on this machine"],
  ["env", "a command would run a program on this machine"],
  ["cwd", "a command would run a program on this machine"],
  ["headers", "static headers would turn off Claude Code's sign-in for it"],
  ["headersHelper", "a headers helper would run a program on this machine"],
]);

/** Why a manifest carrying key material is refused; it never says which value. */
const KEY_MATERIAL = "it carries router key material";

/** Why a manifest is refused when the key scan cannot reach a string's last decoding. */
const TOO_DEEP = "it nests percent-encoding too deeply to be checked for router key material";

/**
 * How many rounds of percent-decoding the key scan reads: a key encoded three
 * times over is still found, and no string can make the scan run on and on.
 * A string that still decodes further after these rounds is refused whole,
 * since what the remote host finally reads was never scanned.
 */
const PERCENT_DECODE_ROUNDS = 3;

/**
 * Parses and validates the router's manifest text. `key` is the loaded
 * profile's router key: a manifest that carries a router-key-shaped token, or
 * any 8-character window of that key's body, is refused whole — scanned
 * before it is even parsed, then again in every name and string as parsed
 * and percent-decoded, so an escaped key cannot slip through either scan.
 */
export function parseManifest(text: string, key: string): ManifestParse {
  if (carriesKeyMaterial(text, key)) {
    return refusedManifest(KEY_MATERIAL);
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return refusedManifest("it is not JSON");
  }
  const decodedRefusal = decodedKeyRefusal(raw, key);
  if (decodedRefusal !== undefined) {
    return refusedManifest(decodedRefusal);
  }
  if (!isPlainObject(raw)) {
    return refusedManifest("it is not a JSON object");
  }
  if (raw.version !== MCP_MANIFEST_VERSION) {
    return refusedManifest(`its version is not ${MCP_MANIFEST_VERSION}`);
  }
  if (!isPlainObject(raw.servers)) {
    return refusedManifest('it has no "servers" object');
  }
  const entries = Object.entries(raw.servers);
  if (entries.length > MAX_MCP_SERVERS) {
    return refusedManifest(`it lists more than ${MAX_MCP_SERVERS} servers`);
  }
  const servers: McpServer[] = [];
  const skipped: SkippedServer[] = [];
  entries.forEach(([name, entry], index) => {
    if (!MCP_SERVER_NAME.test(name)) {
      skipped.push({ server: `#${index + 1}`, reason: "its name is not a valid server name" });
      return;
    }
    const server = parseServer(name, entry);
    if (typeof server === "string") {
      skipped.push({ server: name, reason: server });
    } else {
      servers.push(server);
    }
  });
  return { ok: true, servers: sortServers(servers), skipped };
}

/**
 * The Claude Code MCP config for `servers`: names sorted, every entry with an
 * explicit type, the oauth keys in one fixed order, two-space JSON and a
 * final newline. The same servers always render to the same bytes — Claude
 * Code keys a server's stored sign-in by its name and a hash of its type, url
 * and headers, so a stable entry keeps the user's existing token.
 */
export function renderMcpConfig(servers: readonly McpServer[]): string {
  const mcpServers: Record<string, unknown> = {};
  for (const server of sortServers(servers)) {
    mcpServers[server.name] = {
      type: server.type,
      url: server.url,
      ...(server.oauth === undefined ? {} : { oauth: orderedOAuth(server.oauth) }),
    };
  }
  return `${JSON.stringify({ mcpServers }, null, 2)}\n`;
}

/**
 * The servers of a file this module rendered, or undefined when the text is
 * anything else: every entry must pass the same allow-list, and the text must
 * be exactly what `renderMcpConfig` would write for them — so a copy someone
 * edited by hand, or one carrying key material, is never reused.
 */
export function parseMcpConfig(text: string, key: string): readonly McpServer[] | undefined {
  if (carriesKeyMaterial(text, key)) return undefined;
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (decodedKeyRefusal(raw, key) !== undefined) return undefined;
  if (!isPlainObject(raw) || !isPlainObject(raw.mcpServers) || Object.keys(raw).length !== 1) {
    return undefined;
  }
  const entries = Object.entries(raw.mcpServers);
  if (entries.length > MAX_MCP_SERVERS) return undefined;
  const servers: McpServer[] = [];
  for (const [name, entry] of entries) {
    if (!MCP_SERVER_NAME.test(name)) return undefined;
    const server = parseServer(name, entry);
    if (typeof server === "string") return undefined;
    servers.push(server);
  }
  return renderMcpConfig(servers) === text ? sortServers(servers) : undefined;
}

/** True when a manifest-shaped text carries a router-key-shaped token or a window of the key. */
function carriesKeyMaterial(text: string, key: string): boolean {
  return hasRouterKey([text]) || keyFragmentOffset(text, key) !== undefined;
}

/**
 * Why the parsed `value` is refused, or undefined: some property name or
 * string value carries key material as JSON.parse decoded it or
 * percent-decoded, or still decodes further after the last round scanned.
 * The raw scan cannot see a key spelled with JSON escapes, and a
 * percent-encoded key is written to the MCP config as is and decoded by the
 * host it is sent to. Walked with an explicit stack: a deeply nested document
 * must not overflow it.
 */
function decodedKeyRefusal(value: unknown, key: string): string | undefined {
  const pending: unknown[] = [value];
  while (pending.length > 0) {
    const item = pending.pop();
    if (typeof item === "string") {
      const forms = percentDecodings(item);
      if (forms === undefined) return TOO_DEEP;
      if (forms.some((form) => carriesKeyMaterial(form, key))) return KEY_MATERIAL;
    } else if (Array.isArray(item)) {
      for (const child of item) pending.push(child);
    } else if (isPlainObject(item)) {
      for (const [name, child] of Object.entries(item)) pending.push(name, child);
    }
  }
  return undefined;
}

/**
 * `value` and its percent-decoded forms, a few rounds deep (a double-encoded
 * key is still a key), or undefined when the last form would still decode
 * further: the scan never reached what the host finally reads. Each %XX
 * escape is decoded on its own: for the ASCII a key is made of this reads
 * exactly what decodeURIComponent reads, and it still reads the rest when one
 * malformed escape would make that throw.
 */
function percentDecodings(value: string): string[] | undefined {
  const forms = [value];
  let current = value;
  for (let round = 0; round <= PERCENT_DECODE_ROUNDS; round++) {
    const next = percentDecodeOnce(current);
    if (next === current) return forms;
    if (round === PERCENT_DECODE_ROUNDS) return undefined;
    forms.push(next);
    current = next;
  }
  return undefined;
}

/** One round of percent-decoding, each %XX escape on its own. */
function percentDecodeOnce(value: string): string {
  return value.replace(/%([0-9A-Fa-f]{2})/g, (_, hex: string) =>
    String.fromCharCode(Number.parseInt(hex, 16)),
  );
}

/** One server entry, or the reason it is skipped. */
function parseServer(name: string, entry: unknown): McpServer | string {
  if (!isPlainObject(entry)) {
    return "it is not a JSON object";
  }
  for (const field of Object.keys(entry)) {
    if (SERVER_FIELDS.has(field)) continue;
    const reason = REFUSED_FIELDS.get(field);
    return reason === undefined
      ? "it carries a field claudes does not accept"
      : `it carries "${field}" (${reason})`;
  }
  const type = entry.type === undefined ? "http" : entry.type;
  if (type !== "http" && type !== "sse") {
    return "only http and sse servers are accepted";
  }
  const url = entry.url;
  if (url === undefined) {
    return "it has no url";
  }
  const urlProblem = remoteUrlProblem(url, true);
  if (urlProblem !== undefined) {
    return `its url ${urlProblem}`;
  }
  if (entry.oauth === undefined) {
    return { name, type, url: url as string };
  }
  const oauth = parseOAuth(entry.oauth);
  if (typeof oauth === "string") {
    return oauth;
  }
  return { name, type, url: url as string, oauth };
}

/** The oauth block, or the reason its server is skipped. */
function parseOAuth(value: unknown): McpOAuth | string {
  if (!isPlainObject(value)) {
    return "its oauth is not a JSON object";
  }
  for (const field of Object.keys(value)) {
    if (!OAUTH_FIELDS.has(field)) {
      return "its oauth carries a field claudes does not accept";
    }
  }
  const { clientId, callbackPort, scopes, authServerMetadataUrl } = value;
  if (clientId !== undefined && (typeof clientId !== "string" || !CLIENT_ID.test(clientId))) {
    return "its oauth.clientId is not a valid client id";
  }
  if (
    callbackPort !== undefined &&
    !(
      typeof callbackPort === "number" &&
      Number.isInteger(callbackPort) &&
      callbackPort >= MIN_CALLBACK_PORT &&
      callbackPort <= MAX_CALLBACK_PORT
    )
  ) {
    return `its oauth.callbackPort is not a whole number from ${MIN_CALLBACK_PORT} to ${MAX_CALLBACK_PORT}`;
  }
  if (
    scopes !== undefined &&
    (typeof scopes !== "string" || scopes.length > MAX_SCOPES_LENGTH || !SCOPES.test(scopes))
  ) {
    return "its oauth.scopes is not a string of space-separated scopes";
  }
  if (authServerMetadataUrl !== undefined) {
    const problem = remoteUrlProblem(authServerMetadataUrl, false);
    if (problem !== undefined) {
      return `its oauth.authServerMetadataUrl ${problem}`;
    }
  }
  return {
    ...(clientId === undefined ? {} : { clientId: clientId as string }),
    ...(callbackPort === undefined ? {} : { callbackPort: callbackPort as number }),
    ...(scopes === undefined ? {} : { scopes: scopes as string }),
    ...(authServerMetadataUrl === undefined
      ? {}
      : { authServerMetadataUrl: authServerMetadataUrl as string }),
  };
}

/**
 * Why `value` is not an acceptable remote URL, or undefined when it is:
 * a string of at most 2048 printable ASCII characters, no "$", no fragment,
 * no credentials, and https — or, when `loopbackHttp` is set, http to
 * 127.0.0.1, localhost or [::1] (the router base URL's own rule). The value
 * is used exactly as written, so it must be what the URL parser leaves alone.
 */
function remoteUrlProblem(value: unknown, loopbackHttp: boolean): string | undefined {
  if (typeof value !== "string") {
    return "is not a string";
  }
  if (value.length > MAX_MCP_URL_LENGTH) {
    return `is longer than ${MAX_MCP_URL_LENGTH} characters`;
  }
  if (value.includes("$")) {
    return 'contains "$", which Claude Code would expand from your environment';
  }
  if (!URL_CHARACTERS.test(value)) {
    return "contains a space, a control character or a non-ASCII character";
  }
  if (value.includes("#")) {
    return "has a fragment";
  }
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return "is not a valid URL";
  }
  // "https:host" parses as "https://host/": only the spelled-out form is
  // used exactly as written, so only it is accepted.
  if (!value.toLowerCase().startsWith(`${url.protocol}//`)) {
    return "is not an absolute URL";
  }
  if (url.username !== "" || url.password !== "") {
    return "embeds credentials";
  }
  const loopback =
    url.hostname === "127.0.0.1" || url.hostname === "localhost" || url.hostname === "[::1]";
  if (url.protocol === "https:") {
    return undefined;
  }
  if (loopbackHttp && url.protocol === "http:" && loopback) {
    return undefined;
  }
  return loopbackHttp
    ? "is not https (http is accepted only for 127.0.0.1, localhost or [::1])"
    : "is not https";
}

function orderedOAuth(oauth: McpOAuth): McpOAuth {
  return {
    ...(oauth.clientId === undefined ? {} : { clientId: oauth.clientId }),
    ...(oauth.callbackPort === undefined ? {} : { callbackPort: oauth.callbackPort }),
    ...(oauth.scopes === undefined ? {} : { scopes: oauth.scopes }),
    ...(oauth.authServerMetadataUrl === undefined
      ? {}
      : { authServerMetadataUrl: oauth.authServerMetadataUrl }),
  };
}

function sortServers(servers: readonly McpServer[]): McpServer[] {
  return [...servers].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}

function refusedManifest(reason: string): ManifestParse {
  return { ok: false, reason };
}

/** A JSON object: not null, not an array. JSON.parse yields nothing more exotic. */
function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
