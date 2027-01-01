/**
 * Spawned by tests/master-cv.test.ts: runs one master CV loader and prints its result,
 * so a loader that blocks on open can be killed by the parent's timeout.
 */
import { loadMasterCv, preloadMasterCv } from "../../app/api/lib/master-cv";

async function main(): Promise<void> {
  const result = process.argv[2] === "preloadMasterCv" ? await preloadMasterCv() : loadMasterCv();
  process.stdout.write(JSON.stringify(result));
}

void main();
