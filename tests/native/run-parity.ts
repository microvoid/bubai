import { existsSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, copyFileSync, rmSync, writeFileSync, openSync, closeSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { createServer } from 'node:net';

const [platform, serial, ...selection] = process.argv.slice(2);
const visual = selection[0] === '--visual';
if ((platform !== 'ios' && platform !== 'android') || !serial) {
  throw new Error('Usage: bun tests/native/run-parity.ts ios|android DEVICE_ID [01 02 ... | --visual [FLOW ...]]');
}
const metroPort = process.env.NATIVE_METRO_PORT || '8081';
if (platform === 'android' && metroPort !== '8081') {
  throw new Error('Android development builds reconnect to host port 8081 after clearing app data. Start Metro on 8081 before running native E2E.');
}
const root = resolve(import.meta.dir, '../..');
const flows = join(root, visual ? 'tests/native/visual' : 'apps/mobile/e2e/parity');
const files = readdirSync(flows).filter(file => file.endsWith('.yaml')).sort();
const cases = visual
  ? (selection.length > 1 ? selection.slice(1).map(name => name + '.yaml') : ['conversation.yaml', ...files.filter(file => file !== 'conversation.yaml')])
  : (selection.length ? selection : Array.from({ length: 22 }, (_, i) => String(i + 1).padStart(2, '0'))).map(n => {
      const matches = files.filter(file => file.startsWith(n + '-'));
      if (!/^\d{2}$/.test(n) || matches.length !== 1) throw new Error('Expected exactly one numbered scenario for ' + n);
      return matches[0];
    });
for (const file of cases) if (!files.includes(file)) throw new Error('Unknown native flow ' + file);
const temp = mkdtempSync(join(tmpdir(), 'bubai-native-parity-'));
const output = process.env.NATIVE_OUTPUT_DIR || join(temp, 'results');
mkdirSync(output, { recursive: true });
console.log('Native test reports: ' + output);
const manifest = process.env.NATIVE_PARITY_EXISTING_ENV || join(temp, 'fixture.json');
const maestro = process.env.MAESTRO_BIN || 'maestro';
const adb = process.env.ADB || 'adb';
const reverses: string[] = [];
const mediaName = (platform === 'ios' || visual) ? 'Bubai-QA-icon.png' : 'Bubai-Solo-Note.txt';
let deviceMediaAdded = false;
let fixture: ReturnType<typeof Bun.spawn> | undefined;
let test: ReturnType<typeof Bun.spawn> | undefined;
let previousMetro: string | undefined;
const simulator = ['simctl', 'spawn', serial, 'defaults'];
function run(command: string, args: string[]) {
  const result = spawnSync(command, args, { encoding: 'utf8' });
  if (result.error || result.status !== 0) throw new Error(command + ' ' + args.join(' ') + ': ' + (result.error || result.stderr));
  return result.stdout.trim();
}
async function availablePort() {
  const server = createServer();
  await new Promise<void>((done, fail) => server.once('error', fail).listen(0, '127.0.0.1', done));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Missing TCP fixture address');
  await new Promise<void>((done, fail) => server.close(error => error ? fail(error) : done()));
  return String(address.port);
}
process.once('SIGINT', () => { test?.kill(); fixture?.kill(); process.exitCode = 130; });
process.once('SIGTERM', () => { test?.kill(); fixture?.kill(); process.exitCode = 143; });
try {
  if (!process.env.NATIVE_PARITY_EXISTING_ENV) {
    const fd = openSync(join(output, 'fixture.log'), 'w');
    fixture = Bun.spawn([process.execPath, join(import.meta.dir, 'fixtures.ts')], {
      cwd: root, stdout: fd, stderr: fd, env: {
        ...process.env, NATIVE_PARITY_PLATFORM: platform, NATIVE_PARITY_ENV: manifest,
        NATIVE_OPEN_PORT: process.env.NATIVE_OPEN_PORT || await availablePort(),
        NATIVE_AUTH_PORT: process.env.NATIVE_AUTH_PORT || await availablePort(),
      },
    });
    closeSync(fd);
    for (let i = 0; !existsSync(manifest); i++) {
      if (fixture.exitCode !== null || i > 1500) throw new Error('Fixture did not start; see ' + join(output, 'fixture.log'));
      await Bun.sleep(200);
    }
  }
  const values: Record<string, string> = JSON.parse(readFileSync(manifest, 'utf8'));
  const photo = join(temp, mediaName);
  if (mediaName.endsWith('.png')) copyFileSync(join(root, 'apps/mobile/assets/icon.png'), photo);
  else writeFileSync(photo, 'Please review this first-message attachment.\n');
  if (platform === 'ios') {
    previousMetro = spawnSync('xcrun', [...simulator, 'read', 'com.bubai.app.dev', 'RCT_jsLocation'], { encoding: 'utf8' }).stdout.trim();
    run('xcrun', [...simulator, 'write', 'com.bubai.app.dev', 'RCT_jsLocation', '127.0.0.1:' + metroPort]);
    run('xcrun', ['simctl', 'addmedia', serial, photo]);
  } else {
    const previous = run(adb, ['-s', serial, 'reverse', '--list']);
    const ports = new Set([metroPort, ...['AUTH_SERVER','OPEN_SERVER','FAULT_SERVER','AUTH_FAULT_SERVER','CONTROL_URL']
      .map(key => new URL(values[key]!).port)]);
    for (const port of ports) {
      const tcp = 'tcp:' + port;
      if (previous.split('\n').some(row => row.endsWith(' ' + tcp + ' ' + tcp))) continue;
      if (previous.split('\n').some(row => row.split(' ')[1] === tcp)) throw new Error('Device port already forwarded: ' + tcp);
      run(adb, ['-s', serial, 'reverse', tcp, tcp]);
      reverses.push(tcp);
    }
    const destination = '/sdcard/Download/' + basename(photo);
    const present = spawnSync(adb, ['-s', serial, 'shell', 'test', '-f', destination]).status === 0;
    if (!present) {
      run(adb, ['-s', serial, 'push', photo, destination]);
      deviceMediaAdded = true;
    }
  }
  const driverPort = process.env.NATIVE_DRIVER_HOST_PORT || (platform === 'android' ? await availablePort() : undefined);
  const driverArgs = driverPort ? ['--driver-host-port', driverPort] : [];
  const envArgs = Object.entries(values).flatMap(([k, v]) => ['-e', k + '=' + v]);
  const failures: string[] = [];
  for (const file of cases) {
    if (visual) {
      const result = await fetch(values.FAULT_SERVER + '/test/session-mode', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ mode: 'normal' }),
      });
      if (!result.ok) throw new Error('Could not restore the fixture before ' + file);
    }
    const name = visual ? basename(file, '.yaml') : file.slice(0, 2);
    const dir = join(output, name);
    mkdirSync(dir, { recursive: true });
    test = Bun.spawn([maestro, '--device', serial, ...driverArgs, 'test', '--format', 'JUNIT', '--output', join(dir, 'junit.xml'),
      '--test-output-dir', dir, ...envArgs, join(flows, file)], { cwd: root, stdout: 'inherit', stderr: 'inherit' });
    if ((await test.exited) !== 0) {
      if (!visual) throw new Error('Native ' + platform + ' failed at ' + file + '; see ' + dir);
      failures.push(file);
    }
  }
  if (failures.length) throw new Error(platform + ' failed ' + failures.join(', ') + '. See ' + output);
} finally {
  if (deviceMediaAdded) spawnSync(adb, ['-s', serial, 'shell', 'rm', '-f', '/sdcard/Download/' + mediaName]);
  for (const tcp of reverses) spawnSync(adb, ['-s', serial, 'reverse', '--remove', tcp]);
  if (previousMetro !== undefined) {
    spawnSync('xcrun', [...simulator, ...(previousMetro ? ['write', 'com.bubai.app.dev', 'RCT_jsLocation', previousMetro] :
      ['delete', 'com.bubai.app.dev', 'RCT_jsLocation'])]);
  }
  if (fixture) { fixture.kill(); await fixture.exited; }
  if (!process.env.NATIVE_PARITY_EXISTING_ENV) rmSync(manifest, { force: true });
}
