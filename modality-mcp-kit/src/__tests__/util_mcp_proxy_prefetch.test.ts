import { describe, it, expect, mock, beforeEach, afterEach } from "bun:test";
import { mcpProxyHandler } from "../util_mcp_proxy";

const TOOLS = [{ name: "remote_tool", inputSchema: { type: "object" } }];

function makeCtx(mcpName: string) {
  const path = `/proxy/${mcpName}/_tools`;
  return {
    req: {
      path,
      method: "GET",
      param: (key: string) => (key === "mcpName" ? mcpName : undefined),
      query: (_key: string) => undefined,
      header: (_key: string) => "",
      raw: { headers: { get: () => null } },
      text: async () => "",
    },
    json: (data: any, status = 200) => ({ data, status }),
  };
}

const jsonRes = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });

describe("mcpProxyHandler — /_tools era detection", () => {
  const originalFetch = globalThis.fetch;
  let fetchMock: ReturnType<typeof mock>;
  let calls: { headers: Record<string, string>; body: any }[];

  beforeEach(() => {
    calls = [];
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    fetchMock?.mockClear();
  });

  function installFetch(respond: (body: any, headers: Record<string, string>) => Response) {
    fetchMock = mock(async (_url: string, init: any) => {
      const body = JSON.parse(init.body);
      calls.push({ headers: init.headers, body });
      return respond(body, init.headers);
    });
    globalThis.fetch = fetchMock as any;
  }

  // Each test uses its own server name so the per-server tools cache starts empty
  const handlerFor = (name: string) =>
    mcpProxyHandler({ [name]: { url: `http://localhost/${name}`, description: "t" } });

  it("modern server: one stateless tools/list, no initialize", async () => {
    installFetch(() => jsonRes({ jsonrpc: "2.0", id: 1, result: { tools: TOOLS, resultType: "complete" } }));

    const res: any = await handlerFor("modernSrv")(makeCtx("modernSrv"));

    expect(res.data.tools).toEqual(TOOLS);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [{ headers, body }] = calls as any;
    expect(headers["MCP-Protocol-Version"]).toBe("2026-07-28");
    expect(headers["Mcp-Method"]).toBe("tools/list");
    expect(body.params._meta["io.modelcontextprotocol/protocolVersion"]).toBe("2026-07-28");
    expect(body.params._meta["io.modelcontextprotocol/clientCapabilities"]).toEqual({});
  });

  it("legacy server: falls back to initialize + session tools/list", async () => {
    installFetch((body, headers) => {
      if (body.method === "initialize") {
        return jsonRes({ jsonrpc: "2.0", id: 1, result: {} }, 200, { "mcp-session-id": "s-1" });
      }
      if (headers["mcp-session-id"] === "s-1") {
        return jsonRes({ jsonrpc: "2.0", id: 2, result: { tools: TOOLS } });
      }
      return new Response("Bad Request: no session", { status: 400 });
    });

    const res: any = await handlerFor("legacySrv")(makeCtx("legacySrv"));

    expect(res.data.tools).toEqual(TOOLS);
    expect(calls.map((c) => c.body.method)).toEqual(["tools/list", "initialize", "tools/list"]);
    expect(calls[1]!.body.params.protocolVersion).toBe("2025-11-25");
  });

  it("modern error (-32022) does not fall back to initialize", async () => {
    installFetch(() =>
      jsonRes(
        {
          jsonrpc: "2.0",
          id: 1,
          error: { code: -32022, message: "Unsupported", data: { supported: ["2099-01-01"], requested: "2026-07-28" } },
        },
        400
      )
    );

    const res: any = await handlerFor("futureSrv")(makeCtx("futureSrv"));

    expect(res.data.tools).toEqual([]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
