import { afterEach, describe, expect, mock, test } from "bun:test";
import { createApp } from "../app";
import { NotFoundError } from "../errors";
import type { Middleware } from "../middleware";
import type { Plugin } from "../plugin";
import { createRouter } from "../router";

let appToClose: ReturnType<typeof createApp> | null = null;

afterEach(async () => {
  if (appToClose) {
    await appToClose.close();
    appToClose = null;
  }
});

describe("createApp", () => {
  test("creates app with router and lifecycle", () => {
    const app = createApp();
    expect(app.router).toBeDefined();
    expect(app.lifecycle).toBeDefined();
    expect(typeof app.use).toBe("function");
    expect(typeof app.listen).toBe("function");
    expect(typeof app.close).toBe("function");
  });

  test("use() accepts middleware (function)", () => {
    const app = createApp();
    const mw: Middleware = async (_ctx, next) => await next();
    const result = app.use(mw);
    expect(result).toBe(app); // chaining
  });

  test("use() accepts plugin (object with name and install)", () => {
    const installed: string[] = [];
    const plugin: Plugin = {
      name: "test-plugin",
      install(_app) {
        installed.push("installed");
      },
    };
    const app = createApp();
    const result = app.use(plugin);
    expect(result).toBe(app);
  });

  test("use() accepts router and merges routes", () => {
    const app = createApp();
    const router = createRouter();
    router.get("/external", (ctx) => ctx.text("from-router"));

    const result = app.use(router);
    expect(result).toBe(app);
    expect(app.router.routes()).toHaveLength(1);
    expect(app.router.routes()[0]!.path).toBe("/external");
  });
});

describe("App HTTP integration", () => {
  test("listens on system-assigned port and serves routes", async () => {
    const app = createApp();
    app.router.get("/health", (ctx) => ctx.json({ status: "ok" }));

    const port = await app.listen(0);
    appToClose = app;

    // port 为 0 时由系统分配空闲端口，listen 返回实际绑定端口
    expect(port).toBeGreaterThan(0);

    const res = await fetch(`http://localhost:${port}/health`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: "ok" });
  });

  test("returns 404 for unmatched routes", async () => {
    const app = createApp();
    app.router.get("/exists", (ctx) => ctx.text("ok"));

    // port 为 0 由系统分配空闲端口，避免并行测试端口冲突
    const port = await app.listen(0);
    appToClose = app;

    const res = await fetch(`http://localhost:${port}/not-found`);
    expect(res.status).toBe(404);
    const body = await res.json();
    expect(body.error).toBe("NOT_FOUND");
  });

  test("every unmatched request gets a full 404 body (Response not reused)", async () => {
    // 回归：404 响应曾以单例 Response 复用，body 只能被消费一次，
    // 第二个未匹配请求会拿到空 body
    const app = createApp();
    app.router.get("/exists", (ctx) => ctx.text("ok"));

    const port = await app.listen(0);
    appToClose = app;

    for (let i = 0; i < 3; i++) {
      const res = await fetch(`http://localhost:${port}/not-found-${i}`);
      expect(res.status).toBe(404);
      const body = (await res.json()) as { error: string; message: string };
      expect(body.error).toBe("NOT_FOUND");
      expect(body.message).toBe("资源不存在");
    }
  });

  test("handles route requests", async () => {
    const app = createApp();
    app.router.get("/hello", (ctx) => ctx.json({ message: "hello" }));

    const port = await app.listen(0);
    appToClose = app;

    const res = await fetch(`http://localhost:${port}/hello`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ message: "hello" });
  });

  test("client-forged x-real-ip is overwritten with the server-resolved peer address", async () => {
    // 回归：wrapHandler 必须保证 handler 看到的 x-real-ip 是服务端 requestIP 的权威值，
    // 客户端伪造值不得流入下游（限流 key / 登录锁定 / 审计依赖该头为可信来源）
    const app = createApp();
    app.router.get("/whoami", (ctx) =>
      ctx.json({ realIP: ctx.request.headers.get("x-real-ip") }),
    );

    const port = await app.listen(0);
    appToClose = app;

    const res = await fetch(`http://localhost:${port}/whoami`, {
      headers: { "x-real-ip": "9.9.9.9" },
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { realIP: string | null };
    expect(body.realIP).not.toBe("9.9.9.9");
    // 本地回环可能表现为 IPv4 或 IPv4 映射 IPv6
    expect(["127.0.0.1", "::1", "::ffff:127.0.0.1"]).toContain(body.realIP);
  });

  test("ctx.json supports custom headers", async () => {
    const app = createApp();
    app.router.get("/custom-headers", (ctx) =>
      ctx.json({ ok: true }, 200, { "X-Custom": "value", "X-Request-Id": "123" }),
    );

    const port = await app.listen(0);
    appToClose = app;

    const res = await fetch(`http://localhost:${port}/custom-headers`);
    expect(res.status).toBe(200);
    expect(res.headers.get("X-Custom")).toBe("value");
    expect(res.headers.get("X-Request-Id")).toBe("123");
    expect(res.headers.get("Content-Type")).toBe("application/json");
    expect(await res.json()).toEqual({ ok: true });
  });

  test("serves async stream chunks over HTTP without truncation", async () => {
    const app = createApp();
    const encoder = new TextEncoder();

    app.router.get("/stream", () => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const stream = new ReadableStream({
        start(controller) {
          controller.enqueue(encoder.encode("data: hello\n\n"));
          timer = setTimeout(() => {
            controller.enqueue(encoder.encode("data: world\n\n"));
            controller.close();
          }, 10);
        },
        cancel() {
          if (timer) {
            clearTimeout(timer);
          }
        },
      });

      return new Response(stream, {
        headers: {
          "Content-Type": "text/event-stream",
          "Cache-Control": "no-cache",
          Connection: "keep-alive",
        },
      });
    });

    const port = await app.listen(0);
    appToClose = app;

    const res = await fetch(`http://localhost:${port}/stream`);
    expect(res.headers.get("Content-Type")).toContain("text/event-stream");
    expect(await res.text()).toBe("data: hello\n\ndata: world\n\n");
  });

  test("global middleware runs on requests", async () => {
    const app = createApp();
    const headerMw: Middleware = async (_ctx, next) => {
      const res = await next();
      return new Response(res.body, {
        status: res.status,
        headers: {
          ...Object.fromEntries(res.headers.entries()),
          "X-Framework": "VentoStack",
        },
      });
    };
    app.use(headerMw);
    app.router.get("/test", (ctx) => ctx.text("ok"));

    const port = await app.listen(0);
    appToClose = app;

    const res = await fetch(`http://localhost:${port}/test`);
    expect(res.headers.get("X-Framework")).toBe("VentoStack");
  });

  test("handles VentoStackError in handler", async () => {
    const app = createApp();
    app.router.get("/fail", () => {
      throw new NotFoundError("resource missing");
    });

    const port = await app.listen(0);
    appToClose = app;

    const res = await fetch(`http://localhost:${port}/fail`);
    expect(res.status).toBe(404);
    const body = await res.json();
    expect(body.error).toBe("NOT_FOUND");
    expect(body.message).toBe("resource missing");
  });

  test("handles unknown error in handler", async () => {
    const app = createApp();
    app.router.get("/crash", () => {
      throw new Error("unexpected");
    });

    const port = await app.listen(0);
    appToClose = app;

    const res = await fetch(`http://localhost:${port}/crash`);
    expect(res.status).toBe(500);
    const body = await res.json();
    expect(body.error).toBe("INTERNAL_ERROR");
    // Should NOT expose internal error message
    expect(body.message).toBe("服务器内部错误");
  });

  test("plugin install is called before start", async () => {
    const calls: string[] = [];
    const plugin: Plugin = {
      name: "test-plugin",
      install() {
        calls.push("plugin-installed");
      },
    };

    const app = createApp();
    app.use(plugin);
    app.router.get("/test", (ctx) => ctx.text("ok"));

    await app.listen(0);
    appToClose = app;

    expect(calls).toContain("plugin-installed");
  });

  test("lifecycle hooks run during listen", async () => {
    const calls: string[] = [];
    const app = createApp();
    app.lifecycle.onBeforeStart(() => calls.push("beforeStart"));
    app.lifecycle.onAfterStart(() => calls.push("afterStart"));
    app.router.get("/test", (ctx) => ctx.text("ok"));

    await app.listen(0);
    appToClose = app;

    expect(calls).toEqual(["beforeStart", "afterStart"]);
  });

  test("lifecycle beforeStop runs during close", async () => {
    const calls: string[] = [];
    const app = createApp();
    app.lifecycle.onBeforeStop(() => calls.push("beforeStop"));
    app.router.get("/test", (ctx) => ctx.text("ok"));

    await app.listen(0);

    await app.close();
    expect(calls).toContain("beforeStop");
  });

  test("lifecycle beforeStop runs on SIGINT", async () => {
    const calls: string[] = [];
    const app = createApp();
    app.lifecycle.onBeforeStop(() => calls.push("beforeStop"));
    app.router.get("/test", (ctx) => ctx.text("ok"));

    await app.listen(0);

    const originalExit = process.exit;
    const exitMock = mock((_code?: number) => undefined as never);
    process.exit = exitMock as typeof process.exit;

    try {
      process.emit("SIGINT");
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(calls).toContain("beforeStop");
    } finally {
      process.exit = originalExit;
    }
  });

  test("SIGINT exits the process after graceful shutdown", async () => {
    const app = createApp();
    app.lifecycle.onBeforeStop(() => {});
    app.router.get("/test", (ctx) => ctx.text("ok"));

    await app.listen(0);

    const originalExit = process.exit;
    const exitMock = mock((_code?: number) => undefined as never);
    process.exit = exitMock as typeof process.exit;

    try {
      process.emit("SIGINT");
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(exitMock).toHaveBeenCalledWith(0);
    } finally {
      process.exit = originalExit;
    }
  });

  test("close() is idempotent", async () => {
    const app = createApp();
    app.router.get("/test", (ctx) => ctx.text("ok"));

    await app.listen(0);

    await app.close();
    await app.close(); // should not throw
  });

  test("close() waits for active requests", async () => {
    const app = createApp();
    let resolveRequest: (() => void) | null = null;
    const requestStarted = new Promise<void>((resolve) => {
      app.router.get("/slow", async (ctx) => {
        resolve();
        await new Promise<void>((r) => {
          resolveRequest = r;
        });
        return ctx.text("done");
      });
    });

    const port = await app.listen(0);

    // Start a slow request
    const fetchPromise = fetch(`http://localhost:${port}/slow`);
    await requestStarted;

    // Start closing - should wait for the request
    const closePromise = app.close();

    // Send a new request while closing - should get 503
    const closingRes = await fetch(`http://localhost:${port}/slow`);
    expect(closingRes.status).toBe(503);

    // Resolve the pending request
    resolveRequest!();

    // Both should complete
    const res = await fetchPromise;
    expect(await res.text()).toBe("done");
    await closePromise;
  });
});
