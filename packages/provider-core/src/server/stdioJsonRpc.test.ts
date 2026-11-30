import { assert, describe, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";

import { makeStdioJsonRpc } from "./stdioJsonRpc.ts";

/**
 * The reader is the whole protocol: a server-bound request must reach the
 * handler and its answer must go back on the wire, or the provider stalls.
 */
describe("makeStdioJsonRpc", () => {
  it.effect("answers a server-bound request and reads its frames", () =>
    Effect.gen(function* () {
      const seen: Array<string> = [];
      const connection = yield* makeStdioJsonRpc({
        command: process.execPath,
        args: [
          "-e",
          // A server that sends one request, then echoes what it was answered.
          `const rl=require("readline").createInterface({input:process.stdin});
           let id=0;
           process.stdout.write(JSON.stringify({jsonrpc:"2.0",id:"s1",method:"ask"})+"\\n");
           rl.on("line",(l)=>{const m=JSON.parse(l);
             if(m.id==="s1"){process.stdout.write(JSON.stringify({jsonrpc:"2.0",method:"answered",params:{result:m.result}})+"\\n");}});`,
        ],
        onRequest: (request) =>
          Effect.sync(() => {
            seen.push(request.method);
            return { type: "result" as const, result: { ok: true } };
          }),
      });

      const answered = yield* connection.notifications.pipe(
        Stream.filter((notification) => notification.method === "answered"),
        Stream.take(1),
        Stream.runHead,
        Effect.timeout("10 seconds"),
      );

      assert.deepStrictEqual(seen, ["ask"], "the handler must see the server request");
      assert.isTrue(answered._tag === "Some", "the answer must reach the provider");
      const params = answered._tag === "Some" ? answered.value.params : undefined;
      assert.deepStrictEqual(params, { result: { ok: true } });
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("omits the jsonrpc envelope for a server that rejects it", () =>
    Effect.gen(function* () {
      const connection = yield* makeStdioJsonRpc({
        command: process.execPath,
        args: [
          "-e",
          // A strict server: it rejects any frame carrying the envelope key.
          [
            'const rl=require("readline").createInterface({input:process.stdin});',
            "const NL=String.fromCharCode(10);",
            'rl.on("line",(l)=>{const m=JSON.parse(l);',
            '  if("jsonrpc" in m){process.stdout.write(JSON.stringify({id:m.id,error:{code:-32600,message:"Unrecognized key: jsonrpc"}})+NL);return;}',
            "  process.stdout.write(JSON.stringify({id:m.id,result:{ok:true}})+NL);});",
          ].join(";"),
        ],
        jsonRpcEnvelope: false,
      });

      const result = yield* connection.request("ping").pipe(Effect.timeout("10 seconds"));
      assert.deepStrictEqual(result, { ok: true }, "a bare frame must be accepted");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("keeps stdin open across frames so a session survives", () =>
    Effect.gen(function* () {
      const connection = yield* makeStdioJsonRpc({
        command: process.execPath,
        args: [
          "-e",
          // A server that reads two requests; a closed stdin ends it after the first.
          [
            'const rl=require("readline").createInterface({input:process.stdin});',
            "const NL=String.fromCharCode(10);",
            'rl.on("line",(l)=>{const m=JSON.parse(l);',
            "  process.stdout.write(JSON.stringify({id:m.id,result:{n:m.params.n}})+NL);});",
            'rl.on("close",()=>process.stdout.write(JSON.stringify({method:"stdinClosed"})+NL));',
          ].join(";"),
        ],
      });

      const first = yield* connection.request("ping", { n: 1 });
      const second = yield* connection.request("ping", { n: 2 });
      assert.deepStrictEqual(first, { n: 1 }, "the first frame must be answered");
      assert.deepStrictEqual(second, { n: 2 }, "stdin must stay open for the second frame");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("broadcasts notifications to every consumer", () =>
    Effect.gen(function* () {
      const connection = yield* makeStdioJsonRpc({
        command: process.execPath,
        args: [
          "-e",
          [
            "const NL=String.fromCharCode(10);",
            'process.stdout.write(JSON.stringify({method:"tick"})+NL);',
            "setInterval(()=>{},1000);",
          ].join(";"),
        ],
      });

      // Two independent consumers must each see the frame; a queue would split them.
      const takeOne = connection.notifications.pipe(Stream.take(1), Stream.runHead);
      const [first, second] = yield* Effect.all([takeOne, takeOne], { concurrency: 2 }).pipe(
        Effect.timeout("10 seconds"),
      );
      assert.isTrue(first._tag === "Some", "the first consumer must see the notification");
      assert.isTrue(second._tag === "Some", "the second consumer must see it too");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
