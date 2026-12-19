import { describe, it, expect, mock } from "bun:test";
import { FastHonoMcp } from "../FastHonoMcp";

describe("HonoMcpMiddleware", () => {
  it("should extend ModalityFastMCP", () => {
    const middleware = new FastHonoMcp({
      name: "test-mcp",
      version: "0.0.1",
    });
    expect(middleware).toBeDefined();
    expect(typeof middleware.handler).toBe("function");
  });

  it("handler should return a middleware function", () => {
    const middleware = new FastHonoMcp({
      name: "test-mcp",
      version: "0.0.1",
    });
    const handler = middleware.handler();
    expect(typeof handler).toBe("function");
  });

  it("initHono should attach middleware to hono app", () => {
    const middleware = new FastHonoMcp({
      name: "test-mcp",
      version: "0.0.1",
    });

    const mockApp = {
      use: mock(() => mockApp),
      get: mock(() => mockApp),
    };

    const result = middleware.initHono(mockApp as any);

    expect(mockApp.use).toHaveBeenCalledTimes(2);
    expect(mockApp.get).toHaveBeenCalled();
    expect(result).toBe(middleware);
  });

  it("initHono should use default path 'mcp' when not provided", () => {
    const middleware = new FastHonoMcp({
      name: "test-mcp",
      version: "0.0.1",
    });

    const mockApp = {
      use: mock(() => mockApp),
      get: mock(() => mockApp),
    };

    middleware.initHono(mockApp as any);

    expect(mockApp.use).toHaveBeenCalledWith("/mcp", expect.any(Function));
    expect(mockApp.use).toHaveBeenCalledWith("/mcp/*", expect.any(Function));
  });

  it("initHono should use custom path when provided", () => {
    const middleware = new FastHonoMcp({
      name: "test-mcp",
      version: "0.0.1",
      mcpPath: "/api/mcp",
    });

    const mockApp = {
      use: mock(() => mockApp),
      get: mock(() => mockApp),
    };

    middleware.initHono(mockApp as any);

    expect(mockApp.use).toHaveBeenCalledWith("/api/mcp", expect.any(Function));
    expect(mockApp.use).toHaveBeenCalledWith(
      "/api/mcp/*",
      expect.any(Function)
    );
  });
});

describe("HonoMcpMiddleware handler() without initHono", () => {
  it("honors config.mcpPath when mounted directly", async () => {
    const { Hono } = await import("hono");
    const app = new Hono();
    const mcp = new FastHonoMcp({ name: "t", version: "1", mcpPath: "/api/mcp" });
    app.use("/api/mcp", mcp.handler());

    const res = await app.request("/api/mcp", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "mcp-protocol-version": "2026-07-28",
        "mcp-method": "tools/list",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/list",
        params: {
          _meta: {
            "io.modelcontextprotocol/protocolVersion": "2026-07-28",
            "io.modelcontextprotocol/clientCapabilities": {},
          },
        },
      }),
    });

    expect(res.status).toBe(200);
    expect(await res.text()).toContain('"tools":[]');
  });
});
