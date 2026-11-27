import { randomBytes, scryptSync } from "node:crypto";
import readline from "node:readline";

function askHidden(prompt) {
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: true });
    rl.muted = false;
    rl._writeToOutput = (s) => rl.output.write(rl.muted && s !== "\r\n" && s !== "\n" ? "*" : s);
    rl.question(prompt, (answer) => {
      rl.close();
      process.stdout.write("\n");
      resolve(answer);
    });
    rl.muted = true;
  });
}

const ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
function base32(buf) {
  let bits = 0, value = 0, out = "";
  for (const byte of buf) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  return out;
}

const pw = await askHidden("Panel password (14-200 characters): ");
if (pw.length < 14 || pw.length > 200) { console.error("password must be 14-200 characters"); process.exit(1); }
if (pw !== (await askHidden("Repeat password: "))) { console.error("passwords differ"); process.exit(1); }

const salt = randomBytes(16);
const hash = scryptSync(pw, salt, 64);

console.log("\nPANEL_PASSWORD_HASH=" + salt.toString("hex") + ":" + hash.toString("hex"));
console.log("PANEL_TOTP_SECRET=" + base32(randomBytes(20)));
console.log("SESSION_SECRET=" + randomBytes(48).toString("base64url"));
console.log(`
Authenticator app: add an account manually ("enter a setup key"), name "mc-panel",
key = PANEL_TOTP_SECRET above, time-based, 6 digits, 30 s, SHA-1.
Then clear this terminal (the secrets are in its scrollback).`);