import { expect, test } from "bun:test";
import { fileURLToPath } from "node:url";

// The server answers the first request on a connection and drops the second
// without a reply. A client sees exactly this when it reuses a connection that
// workerd is closing for inactivity, but here it happens every time.
const program = (setup: string) => `
import { createServer } from "node:http";
import { request } from "playwright-core";
${setup}
let connections = 0;
const delivered = [];
const server = createServer((req, res) => {
  if (req.socket.used) return void req.socket.destroy();
  req.socket.used = true;
  req.resume().on("end", () => {
    delivered.push(req.url);
    res.writeHead(201, { "content-type": "application/json" }).end("{}");
  });
});
server.on("connection", () => (connections += 1));
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const context = await request.newContext({
  baseURL: "http://127.0.0.1:" + server.address().port,
});
await (await context.post("/first", { data: {} })).body();
await new Promise((resolve) => setTimeout(resolve, 20));
let second;
try {
  second = String((await context.post("/second", { data: {} })).status());
} catch (error) {
  second = error.message.split("\\n")[0];
}
await context.dispose();
server.closeAllConnections();
server.close();
console.log(JSON.stringify({ second, delivered, connections }));
`;

function run(setup: string) {
  const result = Bun.spawnSync(
    ["node", "--input-type=module", "--eval", program(setup)],
    { cwd: fileURLToPath(new URL("../", import.meta.url)) },
  );
  expect(result.exitCode, result.stderr.toString()).toBe(0);
  return JSON.parse(result.stdout.toString());
}

test("a relayed POST never reuses a connection the Worker may be closing", () => {
  // Control: Playwright's default pool loses the POST before it is delivered.
  expect(run("")).toEqual({
    second: "apiRequestContext.post: socket hang up",
    delivered: ["/first"],
    connections: 1,
  });
  expect(
    run(
      'import { useFreshRelayConnections } from "./scripts/release-browser-relay.mjs"; useFreshRelayConnections();',
    ),
  ).toEqual({
    second: "201",
    delivered: ["/first", "/second"],
    connections: 2,
  });
});
