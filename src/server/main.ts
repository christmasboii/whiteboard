import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { WhiteboardServer } from "./server.ts";

const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const port = Number(process.env.PORT ?? 8080);
const server = new WhiteboardServer({
  port,
  dataDir: process.env.DATA_DIR ?? join(root, "data"),
  publicDir: join(root, "public"),
});
const actual = await server.listen();
console.log(`whiteboard on http://localhost:${actual}`);

for (const sig of ["SIGINT", "SIGTERM"] as const) {
  process.on(sig, async () => {
    await server.close(); // flush pending room writes before exiting
    process.exit(0);
  });
}
