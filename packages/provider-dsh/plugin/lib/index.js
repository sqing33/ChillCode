// Local HTTP surface for T3 Code. The mobile plugin's API needs a paired device
// credential and confines sessions to registered workspaces; T3 runs on the same
// machine and calls the host's own `sessionController`, so it needs neither.
import * as NodeURL from "node:url";

export const name = "t3-dsh-host";

/** Only the host's web server is required; `sessionController` is resolved lazily. */
export const inject = ["webServer"];

const PREFIX = "/api/t3/v1";
const JSON_HEADERS = { "content-type": "application/json; charset=utf-8" };

function sendJson(res, status, body) {
  res.writeHead(status, JSON_HEADERS);
  res.end(JSON.stringify(body));
}

async function readJson(req, limit = 4 * 1024 * 1024) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) throw new Error("request body too large");
    chunks.push(chunk);
  }
  const text = Buffer.concat(chunks).toString("utf8");
  return text.length === 0 ? {} : JSON.parse(text);
}

/** The host's session service. Reading a missing service throws, so `get` is used. */
const controller = async (ctx) => {
  // The service is provided by a plugin that loads after this one, so a call
  // that arrives first waits for it rather than failing the session.
  for (let attempt = 0; attempt < 120; attempt += 1) {
    const service = ctx.get("sessionController");
    if (service) return service;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error("This DSH runtime does not provide sessionController.");
};

const address = (sessionId) => ({ kind: "session", sessionId });

export function apply(ctx) {
  const get = (path, handler) => ctx.webServer.register({ path, handler });
  const post = (path, handler) =>
    ctx.webServer.register({
      path,
      handler: (req, res) =>
        req.method === "POST"
          ? handler(req, res).catch((error) =>
              sendJson(res, 500, {
                ok: false,
                error: {
                  code: "handler-failed",
                  message: String(error && error.message ? error.message : error),
                },
              }),
            )
          : sendJson(res, 405, { ok: false, error: { code: "method-not-allowed" } }),
    });

  /** Runs one controller call and reports the host's own error verbatim. */
  const call = (run, pick) => async (req, res) => {
    const body = await readJson(req);
    const abort = new AbortController();
    req.on("close", () => abort.abort());
    try {
      // The controller reads `signal.throwIfAborted()` unconditionally.
      const value = await run(await controller(ctx), body, abort.signal);
      return sendJson(res, 200, { ok: true, ...(pick ? pick(value) : {}) });
    } catch (error) {
      const code = error && error.code ? String(error.code) : "host-error";
      const message = error && error.message ? String(error.message) : "DSH returned an error.";
      // A RemoteError explains itself through `details`; without it the message is opaque.
      const reason = error && error.details !== undefined ? error.details : undefined;
      return sendJson(res, 502, {
        ok: false,
        error: { code, message, ...(reason === undefined ? {} : { reason }) },
      });
    }
  };

  get(`${PREFIX}/health`, (_req, res) =>
    sendJson(res, 200, { ok: true, service: "t3-dsh-host", apiVersion: "1" }),
  );

  post(
    `${PREFIX}/session/new`,
    call(
      (svc, body) => svc.create({ cwd: body.cwd }),
      (value) => ({
        sessionId: value && value.sessionId,
      }),
    ),
  );
  post(
    `${PREFIX}/session/send`,
    call(
      // The outer `prompt()` reads `ctx.invocation` to stamp a principal onto the
      // message; a plugin has no invocation, so that field is not serializable and
      // the session rejects the append. The inner call takes the source explicitly.
      (svc, body) =>
        svc.commands.prompt(
          { sessionId: body.sessionId, content: body.content },
          { kind: "user", rpcId: "t3" },
        ),
      (value) => (value && typeof value === "object" ? value : {}),
    ),
  );
  post(
    `${PREFIX}/session/stop`,
    call((svc, body, signal) => svc.cancel({ sessionId: body.sessionId }, signal)),
  );
  post(
    `${PREFIX}/session/fork`,
    call(
      (svc, body, signal) => svc.fork(body, signal),
      (value) => ({
        sessionId: value && value.sessionId,
      }),
    ),
  );
  post(
    `${PREFIX}/session/read`,
    call(
      (svc, body, signal) => svc.projections({ sessionId: body.sessionId }, signal),
      (value) => (value && typeof value === "object" ? value : {}),
    ),
  );

  // The session's event stream, forwarded as SSE. T3 reads assistant text and
  // reasoning deltas from here, so frames are passed through untouched.
  get(`${PREFIX}/session/stream`, async (req, res) => {
    const url = new NodeURL.URL(req.url, "http://127.0.0.1");
    const sessionId = url.searchParams.get("sessionId");
    if (!sessionId) return sendJson(res, 400, { ok: false, error: { code: "missing-session" } });

    const abort = new AbortController();
    req.on("close", () => abort.abort());

    res.writeHead(200, {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache, no-transform",
      connection: "keep-alive",
    });

    const keepAlive = setInterval(() => res.write(": keepalive\n\n"), 15000);
    keepAlive.unref?.();

    try {
      const service = await controller(ctx);
      for await (const frame of service.observeEvent(
        { address: address(sessionId) },
        abort.signal,
      )) {
        if (abort.signal.aborted) break;
        res.write(`data: ${JSON.stringify(frame)}\n\n`);
      }
    } catch (error) {
      if (!abort.signal.aborted) {
        res.write(
          `data: ${JSON.stringify({ type: "stream/error", message: String(error && error.message ? error.message : error) })}\n\n`,
        );
      }
    } finally {
      clearInterval(keepAlive);
      if (!res.writableEnded) res.end();
    }
  });
}
