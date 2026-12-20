// Vraag een wachtwoord zonder het te tonen. Zonder terminal (tests, pipe): één
// regel per vraag van stdin.
import readline from "node:readline";

let lines = null;

export async function askPassword(question) {
  if (!process.stdin.isTTY) {
    lines ??= readline.createInterface({ input: process.stdin })[Symbol.asyncIterator]();
    return (await lines.next()).value ?? "";
  }
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: true });
  process.stdout.write(question);
  rl._writeToOutput = () => {}; // niets van de invoer tonen
  const answer = await new Promise((resolve) => rl.question("", resolve));
  rl.close();
  process.stdout.write("\n");
  return answer;
}
