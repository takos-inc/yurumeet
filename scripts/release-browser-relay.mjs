import { createRequire } from "node:module";
import { Agent } from "node:http";
import { dirname, join } from "node:path";

// Playwright relays route.fetch() and page.request through one process-wide
// keep-alive agent. workerd closes an idle connection after five seconds and
// sends no Keep-Alive hint, so a relayed request can be written to a connection
// the server is already closing. A POST cannot be replayed safely, and the
// relay reports "socket hang up" although the Worker never received it.
// Opening a connection per relayed request removes that race; nothing is
// retried. Browser traffic does not use this agent.
//
// playwright-core does not export the agent, so this reads the file of the
// exactly pinned version and refuses to continue if its shape changes.
const require = createRequire(import.meta.url);
const packageRoot = dirname(require.resolve("playwright-core/package.json"));

export function useFreshRelayConnections() {
  const { httpHappyEyeballsAgent: agent } = require(
    join(packageRoot, "lib/server/utils/happyEyeballs.js"),
  );
  if (!(agent instanceof Agent) || typeof agent.keepAlive !== "boolean") {
    throw new Error("playwright-core relay agent has an unexpected shape");
  }
  agent.keepAlive = false;
}
