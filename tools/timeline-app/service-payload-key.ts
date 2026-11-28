// Generates the service payload signing key and stores its seed as the
// release environment secret, passing it to `gh secret set` on stdin so it is
// never shown, logged or written to a file. Only the public key, for
// Info.plist, is printed.
import { generateKeyPairSync } from "node:crypto";

const command = ["gh", "secret", "set", "SERVICE_PAYLOAD_ED_PRIVATE_KEY", "--env", "release", "--repo", "incognitojam/timeline"];
const keys = generateKeyPairSync("ed25519");
const seed = keys.privateKey.export({ format: "der", type: "pkcs8" }).subarray(-32).toString("base64");
const publicKey = keys.publicKey.export({ format: "der", type: "spki" }).subarray(-32).toString("base64");
console.log(`Running: ${command.join(" ")}`);
const result = Bun.spawnSync(command, { stdin: Buffer.from(seed), stdout: "inherit", stderr: "inherit" });
if (result.exitCode !== 0) {
  console.error("gh secret set failed; nothing was stored, and this key pair is discarded. Run the script again.");
  process.exit(1);
}
console.log(`\nPublic key for TimelineServicePayloadPublicKey in tools/timeline-app/Info.plist:\n\n  ${publicKey}\n`);
