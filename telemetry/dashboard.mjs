import { readFileSync } from "node:fs";
import { render } from "./dashboard-html.mjs";

process.stdout.write(render(JSON.parse(readFileSync(0, "utf8"))));
