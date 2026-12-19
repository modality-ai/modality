/**
 * MCP protocol-version helpers (dual-era support)
 *
 * - Modern (2026-07-28+): stateless. Every request carries its protocol
 *   version and client capabilities in `params._meta`, mirrored into HTTP
 *   headers (`MCP-Protocol-Version`, `Mcp-Method`, `Mcp-Name`). No
 *   `initialize`, no sessions; `server/discover` advertises the server.
 * - Legacy (2024-11-05 .. 2025-11-25): `initialize` handshake + `Mcp-Session-Id`.
 *
 * https://modelcontextprotocol.io/specification/2026-07-28/basic/versioning
 * https://modelcontextprotocol.io/specification/2026-07-28/basic/transports/streamable-http
 */

export const LATEST_PROTOCOL_VERSION = "2026-07-28";

/** Versions served statelessly via per-request `_meta` */
export const MODERN_PROTOCOL_VERSIONS: readonly string[] = [
  LATEST_PROTOCOL_VERSION,
];

/** Versions served via the `initialize` handshake (newest first) */
export const LEGACY_PROTOCOL_VERSIONS: readonly string[] = [
  "2025-11-25",
  "2025-06-18",
  "2025-03-26",
  "2024-11-05",
];

export const DEFAULT_LEGACY_PROTOCOL_VERSION = LEGACY_PROTOCOL_VERSIONS[0]!;

export const META_PROTOCOL_VERSION = "io.modelcontextprotocol/protocolVersion";
export const META_CLIENT_CAPABILITIES =
  "io.modelcontextprotocol/clientCapabilities";
export const META_CLIENT_INFO = "io.modelcontextprotocol/clientInfo";
export const META_SERVER_INFO = "io.modelcontextprotocol/serverInfo";

/** JSON-RPC error codes (2026-07-28 reserves -32020..-32099 for MCP) */
export const ERROR_CODES = {
  METHOD_NOT_FOUND: -32601,
  INVALID_PARAMS: -32602,
  HEADER_MISMATCH: -32020,
  MISSING_REQUIRED_CLIENT_CAPABILITY: -32021,
  UNSUPPORTED_PROTOCOL_VERSION: -32022,
} as const;

/** Methods a modern (stateless) client may call on this server */
export const MODERN_METHODS: ReadonlySet<string> = new Set([
  "server/discover",
  "tools/list",
  "tools/call",
  "prompts/list",
  "prompts/get",
  "completion/complete",
  "notifications/cancelled",
]);

/** Methods whose results are `CacheableResult` (need ttlMs + cacheScope) */
const CACHEABLE_METHODS: ReadonlySet<string> = new Set([
  "server/discover",
  "tools/list",
  "prompts/list",
]);

/** Methods that require the `Mcp-Name` header, and the body field it mirrors */
const NAME_HEADER_SOURCE: Record<string, "name" | "uri"> = {
  "tools/call": "name",
  "prompts/get": "name",
  "resources/read": "uri",
};

export type HeaderGetter = (name: string) => string | undefined;

export interface ProtocolError {
  status: 400 | 404;
  code: number;
  message: string;
  data?: unknown;
}

/**
 * Legacy `initialize` negotiation: echo a supported legacy version,
 * otherwise answer with the newest legacy version.
 */
export function negotiateLegacyVersion(requested?: unknown): string {
  return typeof requested === "string" &&
    LEGACY_PROTOCOL_VERSIONS.includes(requested)
    ? requested
    : DEFAULT_LEGACY_PROTOCOL_VERSION;
}

function getMetaVersion(requestData: any): string | undefined {
  const v = requestData?.params?._meta?.[META_PROTOCOL_VERSION];
  return typeof v === "string" ? v : undefined;
}

/**
 * A request is modern when its body carries the per-request protocol
 * version, or its `MCP-Protocol-Version` header names a modern version.
 */
export function isModernRequest(
  requestData: any,
  getHeader: HeaderGetter
): boolean {
  if (getMetaVersion(requestData) !== undefined) return true;
  const header = getHeader("mcp-protocol-version");
  return header !== undefined && MODERN_PROTOCOL_VERSIONS.includes(header);
}

/** Decode the `=?base64?...?=` sentinel used by `Mcp-Name` / `Mcp-Param-*` */
export function decodeHeaderValue(value: string): string {
  const match = /^=\?base64\?(.*)\?=$/.exec(value);
  if (!match) return value;
  return Buffer.from(match[1]!, "base64").toString("utf8");
}

function headerMismatch(message: string): ProtocolError {
  return {
    status: 400,
    code: ERROR_CODES.HEADER_MISMATCH,
    message: `Header mismatch: ${message}`,
  };
}

/**
 * Validate a modern request's headers, version, and method.
 * Returns null when the request may be dispatched.
 */
export function validateModernRequest(
  requestData: any,
  getHeader: HeaderGetter
): ProtocolError | null {
  const method = requestData?.method;
  const metaVersion = getMetaVersion(requestData);
  const headerVersion = getHeader("mcp-protocol-version");

  if (headerVersion === undefined) {
    return headerMismatch("missing required MCP-Protocol-Version header");
  }
  if (metaVersion === undefined) {
    return headerMismatch(
      `MCP-Protocol-Version header '${headerVersion}' has no matching _meta["${META_PROTOCOL_VERSION}"] in the body`
    );
  }
  if (headerVersion !== metaVersion) {
    return headerMismatch(
      `MCP-Protocol-Version header value '${headerVersion}' does not match body value '${metaVersion}'`
    );
  }

  const methodHeader = getHeader("mcp-method");
  if (methodHeader === undefined) {
    return headerMismatch("missing required Mcp-Method header");
  }
  if (methodHeader !== method) {
    return headerMismatch(
      `Mcp-Method header value '${methodHeader}' does not match body value '${method}'`
    );
  }

  const nameField = NAME_HEADER_SOURCE[method];
  if (nameField) {
    const nameHeader = getHeader("mcp-name");
    const bodyName = requestData?.params?.[nameField];
    if (nameHeader === undefined) {
      return headerMismatch("missing required Mcp-Name header");
    }
    if (decodeHeaderValue(nameHeader) !== bodyName) {
      return headerMismatch(
        `Mcp-Name header value '${nameHeader}' does not match body value '${bodyName}'`
      );
    }
  }

  if (!MODERN_PROTOCOL_VERSIONS.includes(metaVersion)) {
    return {
      status: 400,
      code: ERROR_CODES.UNSUPPORTED_PROTOCOL_VERSION,
      message: `Unsupported protocol version: ${metaVersion}`,
      data: { supported: [...MODERN_PROTOCOL_VERSIONS], requested: metaVersion },
    };
  }

  if (!MODERN_METHODS.has(method)) {
    return {
      status: 404,
      code: ERROR_CODES.METHOD_NOT_FOUND,
      message: `Method not found: ${method}`,
    };
  }

  const capabilities = requestData?.params?._meta?.[META_CLIENT_CAPABILITIES];
  if (
    method !== "notifications/cancelled" &&
    (typeof capabilities !== "object" || capabilities === null)
  ) {
    return {
      status: 400,
      code: ERROR_CODES.INVALID_PARAMS,
      message: `Missing required _meta["${META_CLIENT_CAPABILITIES}"]`,
    };
  }

  return null;
}

export interface ModernResultOptions {
  serverInfo: { name: string; version: string };
  ttlMs: number;
  cacheScope: "public" | "private";
}

/**
 * Add the fields 2026-07-28 requires on every result (`resultType`),
 * on cacheable results (`ttlMs`, `cacheScope`), and the recommended
 * `_meta` serverInfo.
 */
export function decorateModernResult(
  method: string,
  result: any,
  options: ModernResultOptions
): any {
  if (typeof result !== "object" || result === null) return result;
  return {
    ...(CACHEABLE_METHODS.has(method) && {
      ttlMs: options.ttlMs,
      cacheScope: options.cacheScope,
    }),
    ...result,
    resultType: result.resultType ?? "complete",
    _meta: { ...result._meta, [META_SERVER_INFO]: options.serverInfo },
  };
}
