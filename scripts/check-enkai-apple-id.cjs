const appleId = process.argv[2];

if (!appleId || /[^0-9]/.test(appleId)) {
  console.error("Set ENKAI_APP_STORE_APPLE_ID to the numeric Apple ID from Enkai's App Store Connect record.");
  process.exitCode = 1;
} else if (appleId.replace(/^0+/, '') === '6837398055') {
  console.error("ENKAI_APP_STORE_APPLE_ID belongs to Mira. Use the Apple ID from Enkai's own record.");
  process.exitCode = 1;
}
