/**
 * Spawned by tests/tailor-auth.test.ts to assert process.exit in a child
 * whose NODE_ENV is not "test" (the in-process suite skips that branch).
 * Goes through registerNode, as the server does, so dropping the guard from
 * instrumentation.node.ts fails the test. Prints a marker if startup carries on.
 */
import { registerNode } from "../../instrumentation.node";

void registerNode().then(() => console.log("STARTUP_CONTINUED"));
