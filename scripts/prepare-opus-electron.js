'use strict';

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const https = require('node:https');
const crypto = require('node:crypto');
const { Transform } = require('node:stream');
const { pipeline } = require('node:stream/promises');

const projectRoot = path.resolve(__dirname, '..');
const opusRoot = path.join(projectRoot, 'node_modules', '@discordjs', 'opus');
const opusPackagePath = path.join(opusRoot, 'package.json');
const electronPackagePath = path.join(projectRoot, 'node_modules', 'electron', 'package.json');

// Official immutable GitHub release asset for @discordjs/opus 0.11.0.
// This is the Windows x64 Node-API v3 prebuild. N-API v3 is ABI-stable and
// supported by both Node 26 (the build host) and Electron's embedded Node 24.
const OPUS_VERSION = '0.11.0';
const NAPI_VERSION = 3;
const SOURCE_NODE_ABI = '147'; // Node.js 26.13.1 (NODE_MODULE_VERSION 147).
const ASSET_FILE = 'opus-v0.11.0-node-v147-napi-v3-win32-x64-unknown-unknown.tar.gz';
const ASSET_URL = `https://github.com/discordjs/opus/releases/download/v${OPUS_VERSION}/${ASSET_FILE}`;
const ASSET_SHA256 = '1e54e6a4c2de34dcfc9183a8cada9584e1c5174e61b6e816b2534b54eb63c0e1';
const MIN_BINARY_SIZE = 100_000;

function logError(message) {
  console.error(`HDAB Opus preparation failed: ${message}`);
  process.exitCode = 1;
}

function readJson(filePath, label) {
  if (!fs.existsSync(filePath)) throw new Error(`${label} not found: ${filePath}`);
  return JSON.parse(fs.readFileSync(filePath, 'utf8'));
}

function downloadHttps(url, destination, redirectCount = 0) {
  if (redirectCount > 6) return Promise.reject(new Error('Too many redirects while downloading the official Opus prebuild.'));

  return new Promise((resolve, reject) => {
    const request = https.get(url, {
      headers: {
        'User-Agent': 'HDAB-Opus-Installer/1.0',
        Accept: 'application/octet-stream'
      }
    }, (response) => {
      const status = response.statusCode || 0;
      if ([301, 302, 303, 307, 308].includes(status) && response.headers.location) {
        const nextUrl = new URL(response.headers.location, url);
        response.resume();
        if (nextUrl.protocol !== 'https:') {
          reject(new Error(`Refusing non-HTTPS redirect: ${nextUrl.protocol}`));
          return;
        }
        downloadHttps(nextUrl.toString(), destination, redirectCount + 1).then(resolve, reject);
        return;
      }

      if (status !== 200) {
        response.resume();
        reject(new Error(`GitHub returned HTTP ${status} while downloading ${ASSET_FILE}.`));
        return;
      }

      const hash = crypto.createHash('sha256');
      const hashStream = new Transform({
        transform(chunk, encoding, callback) {
          hash.update(chunk);
          callback(null, chunk);
        }
      });

      pipeline(response, hashStream, fs.createWriteStream(destination))
        .then(() => {
          const actualHash = hash.digest('hex');
          if (actualHash !== ASSET_SHA256) {
            fs.rmSync(destination, { force: true });
            reject(new Error(`SHA-256 mismatch for ${ASSET_FILE}. Expected ${ASSET_SHA256}, received ${actualHash}.`));
            return;
          }
          resolve();
        })
        .catch((error) => {
          fs.rmSync(destination, { force: true });
          reject(error);
        });
    });

    request.setTimeout(180_000, () => request.destroy(new Error('Timed out downloading the official Opus prebuild.')));
    request.on('error', reject);
  });
}

function sha256File(filePath) {
  return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

function findFileRecursive(root, fileName) {
  const entries = fs.readdirSync(root, { withFileTypes: true });
  for (const entry of entries) {
    const fullPath = path.join(root, entry.name);
    if (entry.isFile() && entry.name.toLowerCase() === fileName.toLowerCase()) return fullPath;
    if (entry.isDirectory() && !entry.isSymbolicLink()) {
      const nested = findFileRecursive(fullPath, fileName);
      if (nested) return nested;
    }
  }
  return null;
}

function resolveElectronPrebuildPath(electronVersion) {
  const match = /^(\d+)\.(\d+)\./.exec(electronVersion);
  if (!match) throw new Error(`Unexpected Electron version: ${electronVersion}`);
  const electronRuntimeLabel = `electron-v${match[1]}.${match[2]}`;
  const directoryName = `${electronRuntimeLabel}-napi-v${NAPI_VERSION}-win32-x64-unknown-unknown`;
  return path.join(opusRoot, 'prebuild', directoryName, 'opus.node');
}

async function main() {
  if (process.platform !== 'win32' || process.arch !== 'x64') {
    throw new Error(`This prebuild installer is configured for Windows x64; detected ${process.platform}-${process.arch}.`);
  }

  const opusPackage = readJson(opusPackagePath, '@discordjs/opus package');
  const electronPackage = readJson(electronPackagePath, 'Electron package');
  if (opusPackage.version !== OPUS_VERSION) {
    throw new Error(`Expected @discordjs/opus ${OPUS_VERSION}, found ${opusPackage.version}.`);
  }
  if (!Array.isArray(opusPackage.binary?.napi_versions) || !opusPackage.binary.napi_versions.includes(NAPI_VERSION)) {
    throw new Error(`@discordjs/opus does not declare N-API v${NAPI_VERSION}.`);
  }

  const electronBinaryPath = resolveElectronPrebuildPath(electronPackage.version);
  const markerPath = path.join(path.dirname(electronBinaryPath), '.hdab-opus-prebuild.json');
  if (fs.existsSync(electronBinaryPath) && fs.existsSync(markerPath)) {
    try {
      const marker = JSON.parse(fs.readFileSync(markerPath, 'utf8'));
      const stat = fs.statSync(electronBinaryPath);
      if (marker.assetSha256 === ASSET_SHA256 && marker.electronVersion === electronPackage.version && stat.isFile() && stat.size >= MIN_BINARY_SIZE && marker.binarySha256 === sha256File(electronBinaryPath)) {
        console.info(`HDAB: verified native @discordjs/opus N-API v${NAPI_VERSION} is already staged for Electron ${electronPackage.version}.`);
        return;
      }
    } catch {
      // A stale marker is ignored; the official binary will be downloaded and staged again.
    }
  }

  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'hdab-opus-'));
  const archivePath = path.join(tempRoot, ASSET_FILE);
  const extractRoot = path.join(tempRoot, 'extracted');
  fs.mkdirSync(extractRoot, { recursive: true });

  try {
    console.info(`HDAB: downloading official @discordjs/opus ${OPUS_VERSION} Windows x64 N-API v${NAPI_VERSION} prebuild...`);
    await downloadHttps(ASSET_URL, archivePath);

    // Reuse the tar implementation already installed as a dependency of
    // @discordjs/node-pre-gyp; no additional package or native build tools needed.
    const nodePreGypEntry = require.resolve('@discordjs/node-pre-gyp', { paths: [opusRoot] });
    const tarEntry = require.resolve('tar', { paths: [path.dirname(nodePreGypEntry)] });
    const tar = require(tarEntry);
    await tar.x({ file: archivePath, cwd: extractRoot, strict: true });

    const extractedBinary = findFileRecursive(extractRoot, 'opus.node');
    if (!extractedBinary) throw new Error('The verified GitHub archive did not contain opus.node.');
    const sourceStat = fs.statSync(extractedBinary);
    if (!sourceStat.isFile() || sourceStat.size < MIN_BINARY_SIZE) {
      throw new Error(`The extracted Opus binary looks incomplete (${sourceStat.size} bytes).`);
    }

    fs.mkdirSync(path.dirname(electronBinaryPath), { recursive: true });
    const stagedTempPath = `${electronBinaryPath}.hdab-tmp`;
    fs.copyFileSync(extractedBinary, stagedTempPath);
    fs.rmSync(electronBinaryPath, { force: true });
    fs.renameSync(stagedTempPath, electronBinaryPath);

    const stagedStat = fs.statSync(electronBinaryPath);
    if (!stagedStat.isFile() || stagedStat.size !== sourceStat.size) {
      throw new Error('The staged Electron Opus binary failed its size verification.');
    }

    const binarySha256 = sha256File(electronBinaryPath);
    fs.writeFileSync(markerPath, JSON.stringify({
      package: `@discordjs/opus@${OPUS_VERSION}`,
      sourceNodeAbi: SOURCE_NODE_ABI,
      napiVersion: NAPI_VERSION,
      electronVersion: electronPackage.version,
      asset: ASSET_FILE,
      assetSha256: ASSET_SHA256,
      binarySize: stagedStat.size,
      binarySha256,
      preparedAt: new Date().toISOString()
    }, null, 2));

    console.info(`HDAB: staged verified @discordjs/opus N-API v${NAPI_VERSION} for Electron ${electronPackage.version}.`);
    console.info(`HDAB: ${path.relative(projectRoot, electronBinaryPath)} (${stagedStat.size} bytes).`);
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
}

main().catch((error) => {
  logError(`${error.stack || error.message}\nThe installer downloads the official GitHub release asset and verifies its SHA-256 before staging it. Check access to github.com and try npm run rebuild:opus again.`);
});
