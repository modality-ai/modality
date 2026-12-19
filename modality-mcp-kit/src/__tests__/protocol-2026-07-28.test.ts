import { describe, it, expect, beforeEach } from "bun:test";
import { Hono } from "hono";
import { z } from "zod";
import { FastHonoMcp } from "../FastHonoMcp";
import {
  LATEST_PROTOCOL_VERSION,
  decodeHeaderValue,
  negotiateLegacyVersion,
} from "../mcp-protocol";

const V = LATEST_PROTOCOL_VERSION;

function modernBody(method: string, params: Record<string, unknown> = {}, id: number | null = 1) {
  return {
    jsonrpc: "2.0",
    ...(id !== null && { id }),
    method,
    params: {
      ...params,
      _meta: {
        "io.modelcontextprotocol/protocolVersion": V,
        "io.modelcontextprotocol/clientCapabilities": {},
      },
    },
  };
}

function modernHeaders(method: string, extra: Record<string, string> = {}) {
  return {
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
    "mcp-protocol-version": V,
    "mcp-method": method,
    ...extra,
  };
}

async function readSSE(res: Response): Promise<any> {
  const text = await res.text();
  const data = text.match(/^data: (.+)$/m)?.[1];
  return data ? JSON.parse(data) : JSON.parse(text);
}

describe("MCP 2026-07-28 (dual-era)", () => {
  let app: Hono;

  beforeEach(() => {
    const mcp = new FastHonoMcp({ name: "test-mcp", version: "1.2.3" });
    mcp.addTool({
      name: "echo",
      description: "Echo input",
      parameters: z.object({ text: z.string() }),
      execute: async (args: any) => `echo:${args.text}`,
    } as any);
    app = new Hono();
    mcp.initHono(app);
  });

  const post = (body: unknown, headers: Record<string, string>) =>
    app.request("/mcp", { method: "POST", body: JSON.stringify(body), headers });

  describe("modern requests", () => {
    it("server/discover advertises modern versions with cache fields", async () => {
      const res = await post(modernBody("server/discover"), modernHeaders("server/discover"));
      expect(res.status).toBe(200);
      expect(res.headers.get("mcp-session-id")).toBeNull();
      const { result } = await readSSE(res);
      expect(result.supportedVersions).toEqual([V]);
      expect(result.capabilities.tools).toEqual({});
      expect(result.resultType).toBe("complete");
      expect(result.ttlMs).toBe(0);
      expect(result.cacheScope).toBe("private");
      expect(result._meta["io.modelcontextprotocol/serverInfo"]).toEqual({
        name: "test-mcp",
        version: "1.2.3",
      });
    });

    it("tools/list returns cacheable result without a session", async () => {
      const res = await post(modernBody("tools/list"), modernHeaders("tools/list"));
      expect(res.headers.get("mcp-session-id")).toBeNull();
      const { result } = await readSSE(res);
      expect(result.tools.map((t: any) => t.name)).toEqual(["echo"]);
      expect(result.resultType).toBe("complete");
      expect(result).toHaveProperty("ttlMs");
      expect(result).toHaveProperty("cacheScope");
    });

    it("tools/call works with matching Mcp-Name header", async () => {
      const res = await post(
        modernBody("tools/call", { name: "echo", arguments: { text: "hi" } }),
        modernHeaders("tools/call", { "mcp-name": "echo" })
      );
      const { result } = await readSSE(res);
      expect(result.content[0].text).toBe("echo:hi");
      expect(result.resultType).toBe("complete");
      expect(result).not.toHaveProperty("ttlMs");
    });

    it("accepts base64-encoded Mcp-Name", async () => {
      const encoded = `=?base64?${Buffer.from("echo").toString("base64")}?=`;
      const res = await post(
        modernBody("tools/call", { name: "echo", arguments: { text: "x" } }),
        modernHeaders("tools/call", { "mcp-name": encoded })
      );
      expect(res.status).toBe(200);
    });

    it("rejects missing Mcp-Name with HeaderMismatch (-32020)", async () => {
      const res = await post(
        modernBody("tools/call", { name: "echo", arguments: { text: "x" } }),
        modernHeaders("tools/call")
      );
      expect(res.status).toBe(400);
      expect((await res.json()).error.code).toBe(-32020);
    });

    it("rejects Mcp-Method mismatch with HeaderMismatch", async () => {
      const res = await post(modernBody("tools/list"), modernHeaders("prompts/list"));
      expect(res.status).toBe(400);
      expect((await res.json()).error.code).toBe(-32020);
    });

    it("rejects header/_meta version mismatch", async () => {
      const res = await post(
        modernBody("tools/list"),
        modernHeaders("tools/list", { "mcp-protocol-version": "2099-01-01" })
      );
      expect(res.status).toBe(400);
      expect((await res.json()).error.code).toBe(-32020);
    });

    it("returns UnsupportedProtocolVersionError (-32022) for unknown version", async () => {
      const body = modernBody("tools/list");
      body.params._meta["io.modelcontextprotocol/protocolVersion"] = "2099-01-01";
      const res = await post(body, modernHeaders("tools/list", { "mcp-protocol-version": "2099-01-01" }));
      expect(res.status).toBe(400);
      const { error } = await res.json();
      expect(error.code).toBe(-32022);
      expect(error.data).toEqual({ supported: [V], requested: "2099-01-01" });
    });

    it("returns 404 + -32601 for methods removed in 2026-07-28", async () => {
      for (const method of ["initialize", "ping", "logging/setLevel"]) {
        const res = await post(modernBody(method), modernHeaders(method));
        expect(res.status).toBe(404);
        expect((await res.json()).error.code).toBe(-32601);
      }
    });

    it("requires clientCapabilities in _meta", async () => {
      const body = modernBody("tools/list");
      delete (body.params._meta as any)["io.modelcontextprotocol/clientCapabilities"];
      const res = await post(body, modernHeaders("tools/list"));
      expect(res.status).toBe(400);
      expect((await res.json()).error.code).toBe(-32602);
    });

    it("accepts notifications with 202 and no body", async () => {
      const res = await post(
        modernBody("notifications/cancelled", { requestId: 9 }, null),
        modernHeaders("notifications/cancelled")
      );
      expect(res.status).toBe(202);
      expect(await res.text()).toBe("");
    });
  });

  describe("legacy requests (initialize handshake)", () => {
    const legacyHeaders = {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
    };

    it("initialize still works and mints a session", async () => {
      const res = await post(
        {
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: {
            protocolVersion: "2025-11-25",
            capabilities: {},
            clientInfo: { name: "c", version: "1" },
          },
        },
        legacyHeaders
      );
      expect(res.headers.get("mcp-session-id")).toBeTruthy();
      const { result } = await readSSE(res);
      expect(result.protocolVersion).toBe("2025-11-25");
      expect(result.serverInfo.name).toBe("test-mcp");
    });

    it("initialize with an unknown version negotiates to newest legacy", async () => {
      const res = await post(
        {
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: { protocolVersion: "1999-01-01", capabilities: {}, clientInfo: { name: "c", version: "1" } },
        },
        legacyHeaders
      );
      const { result } = await readSSE(res);
      expect(result.protocolVersion).toBe("2025-11-25");
    });

    it("legacy tools/list has no modern-only fields", async () => {
      const res = await post({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }, legacyHeaders);
      const { result } = await readSSE(res);
      expect(result.tools).toHaveLength(1);
      expect(result).not.toHaveProperty("resultType");
    });
  });
});

describe("mcp-protocol helpers", () => {
  it("decodeHeaderValue decodes base64 sentinel and passes plain values", () => {
    expect(decodeHeaderValue("plain")).toBe("plain");
    expect(decodeHeaderValue(`=?base64?${Buffer.from("日本").toString("base64")}?=`)).toBe("日本");
  });

  it("negotiateLegacyVersion echoes supported legacy versions", () => {
    expect(negotiateLegacyVersion("2025-06-18")).toBe("2025-06-18");
    expect(negotiateLegacyVersion("2026-07-28")).toBe("2025-11-25");
    expect(negotiateLegacyVersion(undefined)).toBe("2025-11-25");
  });
});
