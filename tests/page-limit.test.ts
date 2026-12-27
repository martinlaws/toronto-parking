import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, describe, it } from "node:test";

import { readBoardForPage } from "../src/lib/boards";

/**
 * The board page's own request window, against a stub store on localhost. The
 * stub answers the limiter from `allow` and counts the board reads, so nothing
 * here can reach the real database whatever the shell has set.
 */

const ENV = ["UPSTASH_REDIS_REST_URL", "UPSTASH_REDIS_REST_TOKEN", "VERCEL_ENV"] as const;
const saved = ENV.map((name) => [name, process.env[name]] as const);

let server: Server;
let allow = true;
let reads = 0;
let limiterKeys: string[] = [];

function run(command: string[]): unknown {
  const name = command[0].toUpperCase();
  if (name === "HGETALL") {
    reads += 1;
    return command[1] === "tp:dev:board:h7k2np" ? ["n", "1", "name", "Test"] : [];
  }
  if (name === "EVALSHA" || name === "EVAL") {
    limiterKeys.push(command[3]);
    return [allow ? 59 : -1, 60];
  }
  return null;
}

/** The client asks for base64 strings and decodes whatever comes back. */
function encode(value: unknown): unknown {
  if (typeof value === "string") return Buffer.from(value).toString("base64");
  return Array.isArray(value) ? value.map(encode) : value;
}

before(async () => {
  server = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => {
      const parsed = JSON.parse(body);
      const many = Array.isArray(parsed[0]);
      res.setHeader("content-type", "application/json");
      res.end(
        JSON.stringify(
          many
            ? parsed.map((command: string[]) => ({ result: encode(run(command)) }))
            : { result: encode(run(parsed)) },
        ),
      );
    });
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  process.env.UPSTASH_REDIS_REST_URL = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  process.env.UPSTASH_REDIS_REST_TOKEN = "stub";
  delete process.env.VERCEL_ENV;
});

after(() => {
  server.closeAllConnections();
  server.close();
  for (const [name, value] of saved) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
});

const from = (ip: string) => new Headers({ "x-forwarded-for": ip });

describe("readBoardForPage()", () => {
  it("reads the board inside the window, counted apart from the sync's", async () => {
    allow = true;
    limiterKeys = [];
    const result = await readBoardForPage("h7k2np", from("203.0.113.1"));
    assert.equal(result.busy, false);
    assert.equal(result.busy === false && result.board?.name, "Test");
    assert.equal(limiterKeys.length, 1);
    assert.match(limiterKeys[0], /^rl:boards:page:203\.0\.113\.1:/);
  });

  it("answers an unknown code with no board", async () => {
    allow = true;
    assert.deepEqual(await readBoardForPage("zzzzzz", from("203.0.113.2")), {
      busy: false,
      board: null,
    });
  });

  it("does not read the board once the window is spent", async () => {
    allow = false;
    reads = 0;
    for (const code of ["h7k2np", "zzzzzz"]) {
      assert.deepEqual(await readBoardForPage(code, from("203.0.113.3")), { busy: true });
    }
    assert.equal(reads, 0);
  });

  it("spends nothing on a code that cannot exist", async () => {
    limiterKeys = [];
    reads = 0;
    assert.deepEqual(await readBoardForPage("nope", from("203.0.113.4")), {
      busy: false,
      board: null,
    });
    assert.equal(limiterKeys.length + reads, 0);
  });
});
