/** Install Enkai's app resources after Capacitor generates the iOS project. */
import {copyFile, readFile, writeFile} from 'node:fs/promises';
import {dirname, join, resolve} from 'node:path';

const root = resolve(import.meta.dirname, '..');
const plist = resolve(process.env.ENKAI_IOS_INFO_PLIST || join(root, 'ios/App/App/Info.plist'));
const app = dirname(plist);
const project = join(app, '../App.xcodeproj/project.pbxproj');
const native = join(root, 'native');
const manifest = 'PrivacyInfo.xcprivacy';

function onlyMatch(text, pattern, description) {
  const matches = [...text.matchAll(pattern)];
  if (matches.length !== 1) throw Error('Expected one ' + description + ' in generated iOS project');
  return matches[0];
}

function configurePlist(xml) {
  const end = /<\/dict>\s*<\/plist>\s*$/;
  if (!/<plist version="1\.0">\s*<dict>/.test(xml) || !end.test(xml))
    throw Error('Unexpected iOS Info.plist layout');
  function add(keyValue) {
    xml = xml.replace(end, (closing) => '\t' + keyValue + '\n' + closing);
  }
  function set(key, oldValuePattern, value) {
    const tag = '<key>' + key + '</key>';
    const entry = tag + '\n\t' + value;
    if (!xml.includes(tag)) return add(entry);
    const match = onlyMatch(xml, new RegExp(tag + '\\s*' + oldValuePattern, 'g'), key);
    xml = xml.replace(match[0], entry);
  }
  set('CFBundleDisplayName', '<string>[^<]*</string>', '<string>Enkai Beta</string>');
  set('ITSAppUsesNonExemptEncryption', '<(?:true|false)\\s*/>', '<false/>');
  const schemes = '<key>CFBundleURLTypes</key>';
  if (xml.includes(schemes)) {
    const schemeEntry = /<key>CFBundleURLTypes<\/key>\s*<array>\s*<dict>\s*(?:<key>CFBundleURLName<\/key>\s*<string>[^<]*<\/string>\s*)?<key>CFBundleURLSchemes<\/key>\s*<array>\s*<string>enkai<\/string>\s*<\/array>\s*<\/dict>\s*<\/array>/;
    if (!schemeEntry.test(xml)) throw Error('Review existing Info.plist URL types before configuring Enkai');
  } else {
    add(schemes + '\n\t<array>\n\t\t<dict>\n' +
      '\t\t\t<key>CFBundleURLName</key>\n\t\t\t<string>com.kinhai.enkai.beta</string>\n' +
      '\t\t\t<key>CFBundleURLSchemes</key>\n\t\t\t<array><string>enkai</string></array>\n' +
      '\t\t</dict>\n\t</array>');
  }
  return xml;
}

function configureProject(pbx) {
  const id = '[0-9A-Fa-f]{24}';
  function object(label, type, objectId = id) {
    const expression = '(' + objectId + ') /\\* ' + label + ' \\*/ = \\{\\s*isa = ' +
      type + ';[\\s\\S]*?\\n[\\t ]*\\};';
    return onlyMatch(pbx, new RegExp(expression, 'g'), label + ' ' + type);
  }
  const target = object('App', 'PBXNativeTarget');
  const phase = onlyMatch(target[0], new RegExp('(' + id + ') /\\* Resources \\*/,', 'g'), 'App resources phase')[1];
  function addObject(type, label, properties, newId) {
    if (pbx.includes(newId)) throw Error('Generated project contains a conflicting resource ID');
    const marker = '/* End ' + type + ' section */';
    if (pbx.split(marker).length !== 2) throw Error('Missing or ambiguous ' + marker);
    pbx = pbx.replace(marker, '\t\t' + newId + ' /* ' + label + ' */ = {isa = ' + type + '; ' +
      properties + '};\n' + marker);
    return newId;
  }
  function includeInGroup(section, label, itemId, anchor) {
    const entry = itemId + ' /* ' + label + ' */,';
    const line = onlyMatch(section, new RegExp('^([\\t ]*)' + id + ' /\\* ' + anchor + ' \\*/,', 'gm'), anchor);
    if (section.includes(entry)) return;
    pbx = pbx.replace(section, section.replace(line[0], line[0] + '\n' + line[1] + entry));
  }
  // Reuse an existing template manifest reference when present. Add only the
  // two PBX objects and two memberships needed for a regular resources file.
  const fileRefPattern = new RegExp('(' + id + ') /\\* PrivacyInfo\\.xcprivacy \\*/ = \\{isa = PBXFileReference;[^\\n]*?\\};', 'g');
  let fileId;
  if (fileRefPattern.test(pbx)) {
    fileRefPattern.lastIndex = 0;
    const ref = onlyMatch(pbx, fileRefPattern, 'privacy file reference');
    if (!/path = "?PrivacyInfo\.xcprivacy"?;/.test(ref[0])) throw Error('Unexpected App privacy manifest path');
    fileId = ref[1];
  } else {
    fileId = addObject('PBXFileReference', manifest,
      'lastKnownFileType = text.xml; path = PrivacyInfo.xcprivacy; sourceTree = "<group>"; ', 'E4CA10000000000000000001');
  }
  const buildPattern = new RegExp('(' + id + ') /\\* PrivacyInfo\\.xcprivacy in Resources \\*/ = \\{isa = PBXBuildFile; fileRef = ' + fileId + '\\b', 'g');
  const buildFiles = [...pbx.matchAll(buildPattern)];
  if (buildFiles.length > 1) throw Error('Ambiguous App privacy manifest resource');
  const buildId = buildFiles[0]?.[1] || addObject('PBXBuildFile', manifest + ' in Resources',
    'fileRef = ' + fileId + ' /* PrivacyInfo.xcprivacy */; ', 'E4CA10000000000000000002');
  const group = object('App', 'PBXGroup')[0];
  if (!/\bpath = "?App"?;/.test(group)) throw Error('Unexpected App resources group path');
  includeInGroup(group, manifest, fileId, 'Assets\\.xcassets');
  includeInGroup(object('Resources', 'PBXResourcesBuildPhase', phase)[0],
    manifest + ' in Resources', buildId, 'Assets\\.xcassets in Resources');
  return pbx;
}

async function artwork(set, sourceName, size) {
  const directory = join(app, 'Assets.xcassets', set);
  const {images} = JSON.parse(await readFile(join(directory, 'Contents.json'), 'utf8'));
  const source = join(native, 'ios-art', sourceName);
  const png = await readFile(source);
  if (png.length < 33 || png.subarray(0, 8).toString('hex') !== '89504e470d0a1a0a' ||
      png.readUInt32BE(16) !== size || png.readUInt32BE(20) !== size || png[25] !== 2)
    throw Error('Expected an opaque RGB ' + size + 'px square PNG at ' + sourceName);
  if (!Array.isArray(images) || !images.length || images.some(entry =>
    entry.idiom !== 'universal' || !/^[\w @.-]+\.png$/i.test(entry.filename ?? '')))
    throw Error('Unexpected image slots or filenames in ' + set);
  if (set === 'AppIcon.appiconset') {
    if (images.length !== 1 || images[0].size !== '1024x1024' ||
        (images[0].platform && images[0].platform !== 'ios'))
      throw Error('Expected the Capacitor 8 universal 1024px iOS app icon');
  } else if (images.map(slot => slot.scale).sort().join(',') !== '1x,2x,3x') {
    throw Error('Expected the Capacitor splash slots at 1x, 2x and 3x');
  }
  return [...new Set(images.map(slot => slot.filename))].map(name => [source, join(directory, name)]);
}

// Validate every template marker and source before modifying the project.
const oldPlist = await readFile(plist, 'utf8');
const oldProject = await readFile(project, 'utf8');
const newPlist = configurePlist(oldPlist.replaceAll('\r\n', '\n'));
const newProject = configureProject(oldProject.replaceAll('\r\n', '\n'));
const manifestSource = join(native, 'ios-privacy', manifest);
await readFile(manifestSource);
const copies = [
  ...await artwork('AppIcon.appiconset', 'AppIcon-1024.png', 1024),
  ...await artwork('Splash.imageset', 'Splash-2732.png', 2732),
  [manifestSource, join(app, manifest)],
];
for (const [source, destination] of copies) await copyFile(source, destination);
for (const [path, previous, updated] of [[plist, oldPlist, newPlist], [project, oldProject, newProject]]) {
  const text = previous.includes('\r\n') ? updated.replaceAll('\n', '\r\n') : updated;
  if (text !== previous) await writeFile(path, text);
}
console.log('Configured Enkai Beta identity, invitation scheme, artwork and App privacy manifest.');
