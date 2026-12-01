#!/usr/bin/env node
import { run } from "../lib/cli.js";

run().catch(err => {
    if (err?.name === "ExitPromptError") {
        console.log("\n👋 Bye!");
        process.exit(130);
    }
    console.error(`\n✖ ${err?.message || err}`);
    process.exit(1);
});
