// GitHub Actions: upload + preview QR (key from env secret, never in repo)
// MP_CI_PATH points at a known-good install; the repo's transitive
// miniprogram-ci (via Taro plugin) is broken (_lruCache is not a constructor).
const ci = require(process.env.MP_CI_PATH || 'miniprogram-ci');
const fs = require('fs');
const path = require('path');
const keyPath = path.join(__dirname, '..', '.mp-private.key');
fs.writeFileSync(keyPath, process.env.MP_UPLOAD_PRIVATE_KEY, { mode: 0o600 });
const project = new ci.Project({
  appid: 'wx3b3d0c415b56997b', type: 'miniProgram',
  projectPath: path.join(__dirname, '..'),
  privateKeyPath: keyPath,
  ignores: ['node_modules/**/*', 'src/**/*', 'backend/**/*', 'functions/**/*',
    'functions-cloud/**/*', 'deploy/**/*', 'docs/**/*', 'scripts/**/*', '.git/**/*'],
});
const setting = { es6: true, es7: true, minify: true, codeProtect: false, autoPrefixWXSS: true };
(async () => {
  const version = process.env.MP_VERSION || '2.0.0';
  await ci.upload({ project, version, desc: process.env.MP_DESC || 'selfhost', setting, robot: 1, onProgressUpdate: () => {} });
  console.log('uploaded', version);
  await ci.preview({ project, version, desc: 'preview', setting, robot: 1,
    qrcodeFormat: 'image', qrcodeOutputDest: path.join(__dirname, '..', 'preview-qr.jpg'),
    onProgressUpdate: () => {} });
  console.log('preview QR done');
})().catch((e) => { console.error(e); process.exit(1); });
