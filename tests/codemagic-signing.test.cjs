const test = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { spawnSync } = require('node:child_process');

const yaml = readFileSync('codemagic.yaml', 'utf8').replace(/\r\n/g, '\n');
const docs = readFileSync('docs/enkai-codemagic-signing.md', 'utf8');
const config = JSON.parse(readFileSync('capacitor.config.json', 'utf8'));

// CI parses the complete YAML. These checks also run locally with Node alone.
function section(source, header) {
  const lines = source.split('\n');
  const start = lines.indexOf(header);
  assert.notEqual(start, -1, `Missing ${header.trim()}`);
  const indent = header.search(/\S/);
  const body = lines.slice(start + 1);
  const end = body.findIndex(line => line.trim() && line.search(/\S/) <= indent);
  return body.slice(0, end < 0 ? body.length : end).join('\n').trimEnd();
}

const preflight = section(yaml, '  enkai-ios-signing-preflight:');
const release = section(yaml, '  enkai-ios-testflight:');

function firstScript(workflow) {
  const scripts = section(workflow, '    scripts:');
  assert.match(scripts, /^      - name: [^\n]+\n        script: \|\n/);
  const [first] = scripts.split('\n      - name: ');
  return section(first, '        script: |').split('\n').map(line => line.trim())
    .filter(line => line && !line.startsWith('echo '));
}

function rejectUnless(variable, value) {
  return [`if [ "\${${variable}:-}" != "${value}" ]; then`, 'exit 1', 'fi'];
}

test('both manual workflows sign for the Enkai bundle on the shared team', () => {
  assert.equal(config.appId, 'com.kinhai.enkai.beta');
  for (const workflow of [preflight, release]) {
    assert.match(section(workflow, '    integrations:'), /^      app_store_connect: mira-lab-apple$/m);
    const environment = section(workflow, '    environment:');
    const signing = section(environment, '      ios_signing:');
    assert.match(signing, /^        bundle_identifier: com\.kinhai\.enkai\.beta$/m);
    assert.match(signing, /^        distribution_type: app_store$/m);
    const vars = section(environment, '      vars:');
    assert.match(vars, /^        ENKAI_APPLE_TEAM_ID: SDJ9ABWBH3$/m);
    if (workflow === release) {
      assert.equal(vars, [
        '        ENKAI_APPLE_TEAM_ID: SDJ9ABWBH3',
        '        ENKAI_APP_STORE_APPLE_ID: "6843089976"',
        '        ENKAI_ENABLE_TESTFLIGHT_UPLOAD: "true"',
      ].join('\n'));
    } else {
      assert.doesNotMatch(vars, /ENKAI_ENABLE_TESTFLIGHT_UPLOAD|ENKAI_APP_STORE_APPLE_ID/);
      assert.doesNotMatch(environment, /groups:|enkai_testflight|ENKAI_ENABLE_TESTFLIGHT_UPLOAD|ENKAI_APP_STORE_APPLE_ID/);
    }
    assert.match(workflow, /^ +xcode-project use-profiles /m);
    assert.match(workflow, /^ +xcode-project build-ipa /m);
  }
  assert.doesNotMatch(yaml, /^\s*triggering\s*:/m);
  assert.doesNotMatch(yaml, /com\.miracopilot\.mira\.lab|6837398055|Kin Lab Internal/);
  assert.doesNotMatch(yaml, /^\s*groups\s*:/m);
  assert.doesNotMatch(yaml, /enkai_testflight/);
  assert.doesNotMatch(preflight, /ENKAI_ENABLE_TESTFLIGHT_UPLOAD|ENKAI_APP_STORE_APPLE_ID/);
  assert.doesNotMatch(yaml, /^\s*ENKAI_ENABLE_SIGNED_PREFLIGHT\s*[:=]/m);
});

test('signing preflight requires its own approval and produces an IPA artifact only', () => {
  const commands = firstScript(preflight);
  assert.deepEqual(commands.slice(0, 4), ['set -eu', ...rejectUnless('ENKAI_ENABLE_SIGNED_PREFLIGHT', 'true')]);
  assert.ok(commands.includes('test "$ENKAI_APPLE_TEAM_ID" = "SDJ9ABWBH3"'));
  assert.match(section(preflight, '    artifacts:'), /build\/ios\/ipa\/\*\.ipa/);
  assert.doesNotMatch(preflight, /testflight|^\s*publishing\s*:|app-store-connect\s+publish/im);
});

test('release first checks upload approval, team and the app-scoped Apple ID', () => {
  assert.deepEqual(firstScript(release), [
    'set -eu',
    ...rejectUnless('ENKAI_ENABLE_TESTFLIGHT_UPLOAD', 'true'),
    ...rejectUnless('ENKAI_APPLE_TEAM_ID', 'SDJ9ABWBH3'),
    'node scripts/check-enkai-apple-id.cjs "${ENKAI_APP_STORE_APPLE_ID:-}"',
  ]);
});

test('offline Apple ID check rejects missing, nonnumeric and Mira IDs', () => {
  for (const [args, expectedStatus] of [
    [[], 1], [[''], 1], [['123x'], 1], [['123\n'], 1],
    [['6837398055'], 1], [['06837398055'], 1], [['1234567890'], 0],
  ]) {
    const result = spawnSync('node', ['scripts/check-enkai-apple-id.cjs', ...args]);
    assert.ifError(result.error);
    assert.equal(result.status, expectedStatus, JSON.stringify(args));
  }
});

test('release exports for internal testing and increments the Enkai build before packaging', () => {
  const scripts = section(release, '    scripts:');
  assert.match(scripts, /^ +xcode-project use-profiles [^\n]+ --custom-export-options='\{"testFlightInternalTestingOnly": true\}'$/m);
  const ordered = [
    'npx cap sync ios',
    'xcode-project use-profiles ',
    'cd "$CM_BUILD_DIR/ios/App"',
    'LATEST=$(app-store-connect get-latest-testflight-build-number --platform IOS "$ENKAI_APP_STORE_APPLE_ID" || true)',
    'case "$LATEST" in',
    "''|*[!0-9]*) LATEST=0 ;;",
    '*) LATEST=$((10#$LATEST)) ;;',
    'esac',
    'agvtool new-version -all $((LATEST + 1))',
    'xcode-project build-ipa ',
  ];
  let previous = -1;
  for (const command of ordered) {
    const index = scripts.indexOf(command);
    assert.ok(index > previous, `Missing or out-of-order command: ${command}`);
    previous = index;
  }
});

test('publishing uses the integration and assigns only the Enkai Kin TestFlight group', () => {
  assert.equal((yaml.match(/^\s*publishing\s*:/gm) || []).length, 1);
  assert.deepEqual(section(release, '    publishing:').split('\n'), [
    '      app_store_connect:',
    '        auth: integration',
    '        submit_to_testflight: true',
    '        beta_groups:',
    '          - Enkai Kin',
  ]);
  assert.doesNotMatch(yaml, /^\s*submit_to_app_store\s*:/m);
});

test('signing configuration excludes embedded signing credentials', () => {
  assert.doesNotMatch(yaml, /-----BEGIN [^-]*PRIVATE KEY-----/i);
  assert.doesNotMatch(yaml, /^\s*[\w-]*(?:private[_-]?key|password|certificate[_-]?content)\s*:/im);
  assert.doesNotMatch(yaml, /\.p8|\.p12|\.mobileprovision/i);
});

test('documentation distinguishes Mira and Enkai app identities', () => {
  assert.match(docs, /Mira bundle ID: com\.miracopilot\.mira\.lab/);
  assert.match(docs, /Mira App Store Connect Apple app ID: 6837398055/);
  assert.match(docs, /Enkai App Store Connect Apple app ID: 6843089976/);
  assert.match(docs, /ENKAI_APP_STORE_APPLE_ID: "6843089976"/);
  assert.match(docs, /ENKAI_ENABLE_TESTFLIGHT_UPLOAD: "true"/);
  assert.doesNotMatch(docs, /enkai_testflight/);
  assert.match(docs, /Mira.*group is not a cross-app group/);
  assert.match(docs, /Enkai Kin/);
  assert.match(docs, /No private keys or signing identities/);
});
