import { fileURLToPath } from 'node:url';
import { runCli } from './commands';

const root = fileURLToPath(new URL('..', import.meta.url));
const code = await runCli(process.argv.slice(2), {
  env: process.env,
  root,
  out: (line) => console.log(line),
  err: (line) => console.error(line),
});
process.exit(code);
