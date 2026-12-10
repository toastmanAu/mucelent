// Fails the build if any test-only node code reached dist/ (ruling: e2e must not leak into
// production). The markers are strings that exist only in FakeNode.ts and e2e/E2eNode.ts.
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

const MARKERS = ["mucelent-e2e-fake-node-do-not-ship", "method not supported by FakeNode", "fakeinvoice:"];
const dir = process.argv[2] ?? new URL("../dist/", import.meta.url).pathname;

function* files(d) {
  for (const name of readdirSync(d)) {
    const p = join(d, name);
    if (statSync(p).isDirectory()) yield* files(p);
    else yield p;
  }
}

const hits = [];
let scanned = 0;
for (const f of files(dir)) {
  if (!/\.(js|mjs|html|map)$/.test(f)) continue;
  scanned++;
  const text = readFileSync(f, "utf8");
  for (const m of MARKERS) if (text.includes(m)) hits.push(`${f}: ${m}`);
}
if (scanned === 0) {
  console.error("check-no-fakes: no built files found in dist/");
  process.exit(1);
}
if (hits.length > 0) {
  console.error("check-no-fakes: test-only node code is in the production build:\n" + hits.join("\n"));
  process.exit(1);
}
console.log(`check-no-fakes: ${scanned} built files, no fake node code`);
