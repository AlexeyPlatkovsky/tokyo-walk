// Check that tools/shots.cjs photographs the spot each filename names.
//   node tests/shot-positions/positions.cjs preview.html [--metal] [--jobs 3] [--only=mixed,saves] [--tool other.cjs]
// See README.md here.
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const args = process.argv.slice(2);
const opt = (name, fallback) => {
  const i = args.indexOf('--' + name);
  return i >= 0 ? args[i + 1] : fallback;
};
const file = args.find((a) => a.endsWith('.html'));
if (!file) {
  console.error('Usage: node tests/shot-positions/positions.cjs preview.html [--metal] [--jobs 3] [--only=mixed,saves] [--tool other.cjs]');
  process.exit(2);
}
const tool = path.resolve(opt('tool', path.join(__dirname, '../../tools/shots.cjs')));
const only = args.find((a) => a.startsWith('--only='))?.slice(7).split(',');
const WIDTH = 752,
  HEIGHT = 424;
const HALL = '-2295,-178,242', // Bentendō's doors, 87 m from stop 9
  ROAD = '-269,738,0'; // a street in Kuramae
const LIGHTS = ['day', 'golden', 'night'];
const POND = '09-shinobazu-pond';
const at = (spot) => 'at-' + spot.replace(/[^0-9]+/g, '-').replace(/^-/, '');

// Temporary copies of the ward: each exposes the pose, and changes one line.
const html = fs.readFileSync(file, 'utf8');
function swap(text, from, to) {
  if (text.split(from).length !== 2) throw new Error(`Expected once in the ward: ${from}`);
  return text.replace(from, () => to);
}
const traced = swap(
  html,
  'function linkedPlace() {',
  `window.__shotPose = () => ({ x: player.x, z: player.z, deg: (player.yaw * 180 / PI % 360 + 360) % 360, mode,
  camera: camera.position.toArray() });
function linkedPlace() {`,
);
const SAVE = 'setInterval(savePlace, 5000)',
  LINK = "addEventListener('hashchange', () => {";
const builds = {
  // The periodic save clears a followed link, which hid the bug at some timings.
  idle: swap(traced, SAVE, ''),
  busy: swap(traced, SAVE, 'setInterval(savePlace, 1)'),
  // The save lands between a request and the game's own listener for it.
  race: swap(traced, SAVE, "addEventListener('hashchange', savePlace)"),
  // Follows each link only once, as if the second request never arrived.
  deaf: swap(swap(traced, SAVE, ''), LINK, `const followed = new Set();
  ${LINK}
    if (location.hash && followed.has(location.hash)) return;
    followed.add(location.hash);`),
};

const mixed = ['--stops', '9', '--at', HALL, '--light', LIGHTS.join()];
const cases = {
  mixed: { build: 'idle', args: mixed, names: [POND, at(HALL)] },
  saves: { build: 'busy', args: mixed, names: [POND, at(HALL)] },
  race: { build: 'race', args: mixed, names: [POND, at(HALL)] },
  // The spot is the first and only view of a fresh browser.
  night: { build: 'idle', args: ['--stops', '0', '--at', HALL, '--light', 'night'], names: [at(HALL)], lights: ['night'] },
  spots: {
    build: 'idle',
    args: ['--stops', '0', '--at', HALL, '--at', ROAD, '--light', 'day,night', '--plain', '--hud'],
    names: [at(HALL), at(ROAD)],
    lights: ['day', 'night'],
  },
  repeat: { build: 'idle', args: ['--stops', '0', '--at', HALL], names: [at(HALL)] },
  stops: { build: 'idle', args: ['--light', 'day'], lights: ['day'] },
  ignored: { build: 'deaf', args: mixed, fails: /--at -2295,-178,242 was not reached: the walker is at / },
};

// Width and height from a JPEG's start-of-frame segment.
function jpegSize(name) {
  const b = fs.readFileSync(name);
  for (let i = 2; i < b.length; i += 2 + b.readUInt16BE(i + 2))
    if (b[i + 1] >= 0xc0 && b[i + 1] <= 0xc2) return [b.readUInt16BE(i + 7), b.readUInt16BE(i + 5)];
}

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'shot-positions-'));
const reached = {}; // view name -> poses seen, across cases
function run(name) {
  const c = cases[name],
    dir = path.join(temp, name),
    trace = path.join(temp, name + '.jsonl'),
    ward = path.join(temp, c.build + '.html');
  fs.writeFileSync(trace, '');
  if (!fs.existsSync(ward)) fs.writeFileSync(ward, builds[c.build]);
  const started = Date.now();
  return new Promise((done) => {
    const child = spawn(
      process.execPath,
      ['-r', path.join(__dirname, 'trace.cjs'), tool, ward, '--out', dir, '--width', WIDTH, '--height', HEIGHT, ...c.args].map(String),
      { env: { ...process.env, SHOT_TRACE: trace, SHOT_METAL: args.includes('--metal') ? '1' : '' } },
    );
    let output = '';
    child.stdout.on('data', (d) => (output += d));
    child.stderr.on('data', (d) => (output += d));
    child.on('close', (code) => {
      const rows = fs.readFileSync(trace, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
      done({ name, code, output, dir, rows, seconds: (Date.now() - started) / 1000 });
    });
  });
}

function check({ name, code, output, dir, rows, seconds }) {
  const c = cases[name],
    bad = [];
  const shots = rows.filter((r) => r.file);
  for (const r of rows) if (r.network) bad.push(`network: ${r.network}`);
  if (rows.filter((r) => r.page).length !== 1) bad.push('the run did not keep to one page');
  if (c.fails) {
    if (!code) bad.push('a repeated request the game ignored went unnoticed');
    else if (!c.fails.test(output)) bad.push(`failed without naming the spot: ${output.slice(-300)}`);
    if (shots.some((r) => r.file === `${at(HALL)}-golden.jpg`)) bad.push('the wrong view was photographed');
  } else {
    if (code) bad.push(`exit ${code}: ${output.slice(-300)}`);
    const lights = c.lights || LIGHTS;
    const files = fs.existsSync(dir) ? fs.readdirSync(dir).sort() : [];
    if (c.names) {
      const want = lights.flatMap((l) => c.names.map((n) => `${n}-${l}.jpg`)).sort();
      if (want.join() !== files.join()) bad.push(`saved ${files.join(' ') || 'nothing'}`);
    } else if (files.length < 2 || files.some((f, i) => !f.startsWith(String(i + 1).padStart(2, '0') + '-')))
      bad.push(`the default route saved ${files.join(' ')}`);
    for (const f of files) {
      const size = jpegSize(path.join(dir, f));
      if (String(size) !== `${WIDTH},${HEIGHT}`) bad.push(`${f} is ${size}`);
    }
  }
  for (const r of shots) {
    const [, view, light] = /^(.*)-(day|golden|night)\.jpg$/.exec(r.file);
    if (LIGHTS[r.mode] !== light) bad.push(`${r.file} was taken in ${LIGHTS[r.mode]}`);
    const spot = [HALL, ROAD].find((s) => at(s) === view);
    const [x, z, deg] = spot ? spot.split(',').map(Number) : [];
    // A spot must match its request. A stop must match its first visit.
    const want = spot ? { x, z, deg } : (reached[view] ??= r);
    const off = Math.hypot(r.x - want.x, r.z - want.z),
      turn = Math.abs(((((r.deg - want.deg) % 360) + 540) % 360) - 180);
    const wrong = off > 0.2 || turn > 1;
    if (wrong) bad.push(`${r.file} was taken ${off.toFixed(1)} m and ${turn.toFixed(0)}° away`);
    if (name !== 'stops' || wrong)
      console.log(
        `  ${r.file.padEnd(34)} walker ${r.x.toFixed(1)}, ${r.z.toFixed(1)}, ${r.deg.toFixed(0)}°  camera ` +
          `${r.camera.map((v) => v.toFixed(1)).join(', ')}  off by ${off.toFixed(2)} m, ${turn.toFixed(1)}°`,
      );
  }
  console.log(`${bad.length ? 'FAIL' : 'ok  '} ${name}: ${shots.length} pictures in ${seconds.toFixed(1)} s`);
  for (const b of bad) console.log(`     ${b}`);
  return !bad.length;
}

(async () => {
  const names = Object.keys(cases).filter((n) => !only || only.includes(n));
  if (!names.length) throw new Error(`--only takes ${Object.keys(cases).join(', ')}`);
  const queue = [...names];
  let ok = true;
  const worker = async () => {
    for (let n; (n = queue.shift()); ) ok = check(await run(n)) && ok;
  };
  try {
    await Promise.all(Array.from({ length: Math.max(1, +opt('jobs', 1)) }, worker));
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
  console.log(ok ? 'OK every picture shows the view it names' : 'FAIL');
  process.exit(ok ? 0 : 1);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
