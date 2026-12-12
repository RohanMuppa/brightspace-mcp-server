import { parseSetupArgs } from "../../../build/setup/args.js";
import { detectMcpClients } from "../../../build/setup/clients.js";
import { formatPrepare, runPrepare } from "../../../build/setup/prepare.js";
import { runCommandWithoutPrompts } from "../../../build/utils/mcp-client-cli.js";

const parsed = parseSetupArgs([
  "node", "setup.js", "--prepare", "--json", "--url", "https://school.invalid", ...process.argv.slice(2),
]);
if (!parsed.ok) throw new Error(parsed.error);
const commands = [];
function runCommand(command, args, stdio) {
  if (args[0] === "mcp") commands.push([command, ...args]);
  return runCommandWithoutPrompts(command, args, stdio);
}
const result = await runPrepare(parsed.args, {
  probeCredentialStore: () => ({ ok: true, line: "Test store" }),
  chromiumStatus: async () => ({ headless: "present", visible: true }),
  discoverVersions: async () => ({}),
  getSessionToken: async () => null,
  detectClients: () => detectMcpClients({ platform: "darwin", runCommand, warn: console.error }),
});
console.error(formatPrepare(result).join("\n"));
console.log(JSON.stringify({ ...result, commands }));
