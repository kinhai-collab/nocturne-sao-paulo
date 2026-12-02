const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {spawnSync} = require('node:child_process');

const root = path.resolve(__dirname, '..');
const manifest = 'PrivacyInfo.xcprivacy';
const slot = (filename, scale) => ({idiom: 'universal', filename, scale});
const appGroup = 'A00000000000000000000001';
const appTarget = 'A00000000000000000000002';
const phase = 'A00000000000000000000003';
const assetsRef = 'A00000000000000000000004';
const assetsBuild = 'A00000000000000000000005';
const template = [
  '/* Begin PBXFileReference section */',
  '/* End PBXFileReference section */',
  '/* Begin PBXBuildFile section */',
  '/* End PBXBuildFile section */',
  appGroup + ' /* App */ = {',
  '  isa = PBXGroup;',
  '  children = (',
  '    ' + assetsRef + ' /* Assets.xcassets */,',
  '  );',
  '  path = App;',
  '};',
  appTarget + ' /* App */ = {',
  '  isa = PBXNativeTarget;',
  '  buildPhases = (',
  '    ' + phase + ' /* Resources */,',
  '  );',
  '};',
  phase + ' /* Resources */ = {',
  '  isa = PBXResourcesBuildPhase;',
  '  files = (',
  '    ' + assetsBuild + ' /* Assets.xcassets in Resources */,',
  '  );',
  '};',
].join('\n');

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(__dirname, '.ios-resources-'));
  t.after(() => fs.rmSync(dir, {force: true, recursive: true}));
  const app = path.join(dir, 'App');
  const catalog = path.join(app, 'Assets.xcassets');
  const icon = path.join(catalog, 'AppIcon.appiconset');
  const splash = path.join(catalog, 'Splash.imageset');
  const projectDir = path.join(dir, 'App.xcodeproj');
  for (const folder of [icon, splash, projectDir]) fs.mkdirSync(folder, {recursive: true});
  const plist = path.join(app, 'Info.plist');
  fs.writeFileSync(plist, '<plist version="1.0"><dict>\n<key>CFBundleDisplayName</key>\n<string>App</string>\n</dict>\n</plist>\n');
  const project = path.join(projectDir, 'project.pbxproj');
  fs.writeFileSync(project, template);
  fs.writeFileSync(path.join(icon, 'Contents.json'), JSON.stringify({images: [
    {filename: 'AppIcon-512@2x.png', idiom: 'universal', size: '1024x1024', platform: 'ios'},
  ]}));
  fs.writeFileSync(path.join(splash, 'Contents.json'), JSON.stringify({images: [
    slot('splash.png', '1x'), slot('splash-1.png', '2x'), slot('splash-2.png', '3x'),
  ]}));
  function configure() {
    return spawnSync('node', [path.join(root, 'scripts/configure-ios.mjs')], {
      env: {...process.env, ENKAI_IOS_INFO_PLIST: plist}, encoding: 'utf8',
    });
  }
  return {app, icon, splash, plist, project, configure};
}

test('installing the artwork, privacy resource and Info.plist settings is repeatable', t => {
  const f = fixture(t);
  const first = f.configure();
  assert.equal(first.status, 0, first.stderr);
  const plist = fs.readFileSync(f.plist, 'utf8');
  const project = fs.readFileSync(f.project, 'utf8');
  assert.match(plist, /<key>ITSAppUsesNonExemptEncryption<\/key>\s*<false\/>/);
  assert.match(plist, /<key>CFBundleDisplayName<\/key>\s*<string>Enkai Beta<\/string>/);
  assert.match(plist, /<key>CFBundleURLSchemes<\/key>\s*<array><string>enkai<\/string><\/array>/);
  const ref = project.match(/(\w{24}) \/\* PrivacyInfo\.xcprivacy \*\/ = \{isa = PBXFileReference/)[1];
  const build = project.match(/(\w{24}) \/\* PrivacyInfo\.xcprivacy in Resources \*\/ = \{isa = PBXBuildFile/)[1];
  assert.ok(project.includes('fileRef = ' + ref + ' /* PrivacyInfo.xcprivacy */;'));
  assert.ok(project.includes(assetsRef + ' /* Assets.xcassets */,\n    ' + ref + ' /* PrivacyInfo.xcprivacy */,'));
  assert.ok(project.includes(assetsBuild + ' /* Assets.xcassets in Resources */,\n    ' + build + ' /* PrivacyInfo.xcprivacy in Resources */,'));
  const read = (...parts) => fs.readFileSync(path.join(...parts));
  assert.deepEqual(read(f.app, manifest), read(root, 'native/ios-privacy', manifest));
  const pairs = [['AppIcon-1024.png', f.icon, ['AppIcon-512@2x.png'], 1024],
    ['Splash-2732.png', f.splash, ['splash.png', 'splash-1.png', 'splash-2.png'], 2732]];
  for (const [source, folder, names, size] of pairs) {
    const png = read(root, 'native/ios-art', source);
    assert.equal(png.readUInt32BE(16), size);
    assert.equal(png.readUInt32BE(20), size);
    assert.equal(png[25], 2, 'opaque RGB');
    for (const name of names) assert.deepEqual(read(folder, name), png);
  }
  const second = f.configure();
  assert.equal(second.status, 0, second.stderr);
  assert.equal(fs.readFileSync(f.plist, 'utf8'), plist);
  assert.equal(fs.readFileSync(f.project, 'utf8'), project);
});

test('a changed asset layout or missing App resource marker fails before modifying metadata', t => {
  const f = fixture(t);
  const oldPlist = fs.readFileSync(f.plist, 'utf8');
  const catalog = path.join(f.icon, 'Contents.json');
  const original = fs.readFileSync(catalog, 'utf8');
  fs.writeFileSync(catalog, original.replace('1024x1024', '20x20'));
  assert.match(f.configure().stderr, /1024px iOS app icon/);
  assert.equal(fs.readFileSync(f.project, 'utf8'), template);
  fs.writeFileSync(catalog, original);
  fs.writeFileSync(f.project, template.replace('/* Assets.xcassets in Resources */', '/* Custom */'));
  assert.match(f.configure().stderr, /in generated iOS project/);
  assert.equal(fs.readFileSync(f.plist, 'utf8'), oldPlist);
  assert.equal(fs.existsSync(path.join(f.app, manifest)), false);
});
