import { spawnSync } from 'node:child_process';
import { createInterface } from 'node:readline';
import { KEYCHAIN_SERVICE } from '../src/auth.ts';

if (process.platform !== 'darwin') {
  console.error('dev-credentials uses the macOS Keychain; on other systems set RATIO_BUILDER_DEV_EMAIL and RATIO_BUILDER_DEV_PASSWORD in a secret store');
  process.exit(1);
}
const rl = createInterface({ input: process.stdin, output: process.stdout });
const email: string = await new Promise((done) => rl.question('Developer portal email: ', (a) => done(a.trim())));
rl.close();
if (!email.includes('@')) {
  console.error('that does not look like an email');
  process.exit(1);
}
console.log('macOS will now ask for the password twice (hidden). It goes straight into the Keychain.');
const r = spawnSync('security', ['add-generic-password', '-U', '-s', KEYCHAIN_SERVICE, '-a', email, '-l', 'Ratio App Builder developer portal', '-w'], { stdio: 'inherit' });
if (r.status !== 0) {
  console.error(`saving to the Keychain failed (exit ${r.status})`);
  process.exit(1);
}
console.log(`saved in the macOS Keychain as service "${KEYCHAIN_SERVICE}", account ${email}`);
console.log('remove it any time with: security delete-generic-password -s ' + KEYCHAIN_SERVICE);
