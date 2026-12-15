// Check the Git index, not ignored .env files. Print paths and labels, never matches.
import { execFileSync } from 'node:child_process';

const git = (...args) => execFileSync('git', args, { maxBuffer: 32 * 1024 * 1024 });
const rules = [
  ['private key', /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY-----/],
  ['access token', /\b(?:gh[pousr]_[\w-]{30,}|github_pat_\w{40,}|AKIA[A-Z0-9]{16}|eyJ[\w-]{12,}\.[\w-]{12,}\.[\w-]{12,})\b/],
  ['notification key', /\bSCT\d{4,}[\w-]{16,}|api\.day\.app\/[\w-]{16,}/i],
  ['approval URL', /\/approve\/[\w-]{24,}/],
  ['embedded URL credentials', /https?:\/\/[^/\s:@]+:[^/\s@]{8,}@/i]
];
const sensitivePath = /(?:^|\/)(?:\.env(?:\..*)?|accounts\.json.*|master\.key.*|.*\.(?:key|pem|pfx|p12|lnk|zip|log|bak))$/i;
const templateKeys = /^(?:ADMIN_PASSWORD|ADMIN_SESSION_SECRET|ACCOUNT_VAULT_KEY|APP_KEY|WEBHOOK_URL|BARK_DEVICE_KEY|SERVERCHAN_SENDKEY|AUTODL_TOKEN|AUTODL_WEB_AUTHORIZATION|AUTODL_WEB_COOKIE|GPU_PROVIDER_TOKEN)[ \t]*=[ \t]*(?!replace-with-)\S+/m;
const checked = new Set();
function report(file, rule) {
  console.error(file + ': ' + rule);
  process.exitCode = 1;
}
function check(oid, file) {
  const template = file === '.env.example' || file === '.env.server.example';
  if (!template && sensitivePath.test(file)) report(file, 'private file in Git');
  if (checked.has(oid + ':' + file)) return;
  checked.add(oid + ':' + file);
  const content = git('cat-file', 'blob', oid);
  if (content.includes(0)) return; // review screenshots and other binary files separately
  const source = content.toString('utf8');
  if (template && templateKeys.test(source)) report(file, 'non-empty secret in example');
  for (const [rule, pattern] of rules) if (pattern.test(source)) report(file, rule);
}
for (const record of git('ls-files', '-sz').toString().split('\0').filter(Boolean)) {
  const [, oid, file] = record.match(/^\d+ (\w+) \d\t(.+)$/s);
  check(oid, file);
}
if (process.argv.includes('--history')) {
  for (const commit of git('rev-list', 'HEAD').toString().trim().split('\n')) {
    for (const record of git('ls-tree', '-rz', commit).toString().split('\0').filter(Boolean)) {
      const match = record.match(/^\d+ blob (\w+)\t(.+)$/s);
      if (match) check(match[1], match[2]);
    }
  }
}
console.log('Checked ' + checked.size + ' Git file versions; review binary files manually.');
