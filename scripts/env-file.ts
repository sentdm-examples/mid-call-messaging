import { chmodSync, existsSync, readFileSync, writeFileSync } from 'node:fs';

export function setEnvValue(file: string, key: string, value: string) {
  const current = existsSync(file) ? readFileSync(file, 'utf8') : '';
  const line = `${key}=${value}`;
  const pattern = new RegExp(`^${key}=.*$`, 'm');
  const separator = current.endsWith('\n') || !current ? '' : '\n';
  writeFileSync(file, pattern.test(current) ? current.replace(pattern, () => line) : `${current}${separator}${line}\n`, { mode: 0o600 });
  chmodSync(file, 0o600);
}
