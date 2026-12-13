/**
 * Поиск релизов и установка внешних компонентов (yt-dlp, FFmpeg).
 *
 * Здесь собираются сведения о последней версии из GitHub (тег yt-dlp,
 * GitHub API FFmpeg-Builds, checksum-файлы), скачиваются и распаковываются
 * бинарники в каталог версии профиля, после чего хранилище активирует
 * указатель current.json. Сетевые примитивы и запуск процессов приходят
 * из updates-network.js, файловые операции — из updates-storage.js.
 */

const path = require('node:path');
const fs = require('node:fs');
const { isPathInside } = require('./paths.js');
const {
  COMPONENTS,
  GITHUB_RELEASE_HOSTS,
  FFMPEG_RELEASE_HOSTS,
  FFMPEG_CHECKSUMS_NAME,
  patchState,
  getStateSnapshot
} = require('./updates-state.js');
const {
  parseYtDlpReleaseTag,
  parseSha512Sums,
  parseChecksumFile,
  isSafeVersion,
  isTrustedFfmpegAssetUrl,
  parseFfmpegReleaseAssets,
  parseFfmpegReleaseAsset,
  buildVersionDirectoryName
} = require('./updates-versioning.js');
const {
  runProcess,
  verifyExecutableVersion,
  resolveSevenZipExecutable,
  followRedirects,
  readText,
  downloadFileTo
} = require('./updates-network.js');
const {
  componentDirectory,
  renameWithRetry,
  activateEntry,
  findFileRecursively
} = require('./updates-storage.js');

const GITHUB_YT_DLP_LATEST = 'https://github.com/yt-dlp/yt-dlp/releases/latest';
const FFMPEG_RELEASE_API = 'https://api.github.com/repos/FFmpeg-Builds/FFmpeg-Builds/releases?per_page=100';

// --- Release discovery ---

async function fetchYtDlpReleaseInfo() {
  const latest = await followRedirects(GITHUB_YT_DLP_LATEST, {
    method: 'HEAD',
    timeoutMs: 20_000,
    allowedHosts: GITHUB_RELEASE_HOSTS
  });
  const version = parseYtDlpReleaseTag(latest.finalUrl);
  if (!version) {
    const error = new Error('Could not resolve the latest yt-dlp release tag.');
    error.code = 'updatesReleaseUnknown';
    throw error;
  }
  const sumsText = await readText(
    `https://github.com/yt-dlp/yt-dlp/releases/download/${version}/SHA2-512SUMS`,
    { allowedHosts: GITHUB_RELEASE_HOSTS }
  );
  const checksum = parseSha512Sums(sumsText, 'yt-dlp.exe');
  if (!checksum) {
    const error = new Error('SHA2-512SUMS has no yt-dlp.exe entry.');
    error.code = 'updatesChecksumFailed';
    throw error;
  }
  return {
    version,
    checksum,
    algorithm: 'sha512',
    downloadUrl: `https://github.com/yt-dlp/yt-dlp/releases/download/${version}/yt-dlp.exe`,
    allowedHosts: GITHUB_RELEASE_HOSTS
  };
}

async function fetchFfmpegReleaseInfo() {
  const releaseText = await readText(FFMPEG_RELEASE_API);
  let release;
  try {
    release = JSON.parse(releaseText);
  } catch {
    const error = new Error('FFmpeg release metadata is invalid.');
    error.code = 'updatesReleaseUnknown';
    throw error;
  }
  if (!Array.isArray(release)) {
    const error = new Error('FFmpeg release metadata is incomplete.');
    error.code = 'updatesReleaseUnknown';
    throw error;
  }
  const assets = parseFfmpegReleaseAssets(release);
  const selected = assets[0];
  const version = selected?.version;
  const asset = selected?.asset;
  const archiveName = asset?.name || '';
  const checksumsAsset = parseFfmpegReleaseAsset(selected?.release, FFMPEG_CHECKSUMS_NAME);
  if (!asset || !checksumsAsset?.browser_download_url || !isTrustedFfmpegAssetUrl(checksumsAsset.browser_download_url) || !isSafeVersion(version)) {
    const error = new Error('The FFmpeg Windows release asset or version is missing.');
    error.code = 'updatesReleaseUnknown';
    throw error;
  }
  const checksumText = await readText(checksumsAsset.browser_download_url, { allowedHosts: FFMPEG_RELEASE_HOSTS });
  const checksum = parseChecksumFile(checksumText, archiveName);
  if (!checksum) {
    const error = new Error('FFmpeg archive checksum is missing from the release.');
    error.code = 'updatesChecksumFailed';
    throw error;
  }
  return {
    version,
    checksum,
    algorithm: 'sha256',
    downloadUrl: asset.browser_download_url,
    allowedHosts: FFMPEG_RELEASE_HOSTS
  };
}

async function fetchReleaseInfo(name) {
  return name === 'ytDlp' ? fetchYtDlpReleaseInfo() : fetchFfmpegReleaseInfo();
}

// --- Extraction and install ---

async function downloadAndInstallComponent(name, info) {
  const root = componentDirectory(name);
  await fs.promises.mkdir(root, { recursive: true });
  const temporaryDirectory = path.join(root, `.download-${Date.now()}-${process.pid}`);
  await fs.promises.mkdir(temporaryDirectory, { recursive: true });

  try {
    let executablePath;
    if (name === 'ytDlp') {
      executablePath = path.join(temporaryDirectory, COMPONENTS[name].executableName);
      await downloadFileTo(info.downloadUrl, executablePath, {
        algorithm: info.algorithm,
        expectedChecksum: info.checksum,
        minimumBytes: COMPONENTS[name].minimumDownloadBytes,
        allowedHosts: info.allowedHosts,
        onProgress: progress => patchState(name, { progress: progress.percent || 0 })
      });
    } else {
      const archivePath = path.join(temporaryDirectory, path.basename(info.downloadUrl));
      await downloadFileTo(info.downloadUrl, archivePath, {
        algorithm: info.algorithm,
        expectedChecksum: info.checksum,
        minimumBytes: COMPONENTS[name].minimumDownloadBytes,
        allowedHosts: info.allowedHosts,
        onProgress: progress => patchState(name, { progress: progress.percent || 0 })
      });
      const sevenZip = resolveSevenZipExecutable();
      if (!sevenZip || !fs.existsSync(sevenZip)) {
        const error = new Error('The 7-Zip extraction helper is missing.');
        error.code = 'updatesMissingTool';
        throw error;
      }
      const extractedDirectory = path.join(temporaryDirectory, 'extracted');
      await fs.promises.mkdir(extractedDirectory, { recursive: true });
      await runProcess(sevenZip, [
        'x', archivePath, `-o${extractedDirectory}`, '-y',
        '-bso0', '-bse1', '-ir!*ffmpeg.exe'
      ], { timeoutMs: 90_000, errorCode: 'updatesExtractFailed', timeoutCode: 'updatesExtractFailed' });
      const extractedExecutable = await findFileRecursively(extractedDirectory, COMPONENTS[name].executableName);
      if (!extractedExecutable || !isPathInside(extractedDirectory, extractedExecutable)) {
        const error = new Error('FFmpeg executable was not found in the release archive.');
        error.code = 'updatesExtractFailed';
        throw error;
      }
      executablePath = path.join(temporaryDirectory, COMPONENTS[name].executableName);
      await renameWithRetry(extractedExecutable, executablePath);
      await fs.promises.rm(extractedDirectory, { recursive: true, force: true });
      await fs.promises.rm(archivePath, { force: true });
    }

    await verifyExecutableVersion(name, executablePath, info.version);

    const versionDirectory = path.join(root, buildVersionDirectoryName(info.version, info.checksum));
    if (fs.existsSync(versionDirectory)) {
      await fs.promises.rm(versionDirectory, { recursive: true, force: true });
    }
    const finalExecutable = path.join(versionDirectory, COMPONENTS[name].executableName);
    try {
      await renameWithRetry(temporaryDirectory, versionDirectory);
    } catch {
      // Свежий каталог может быть на короткое время заблокирован антивирусом
      // или только что завершённым процессом проверки версии. Вместо переименования
      // всей папки копируем единственный нужный бинарник и повторно проверяем его.
      await fs.promises.mkdir(versionDirectory, { recursive: true });
      const copyTarget = `${finalExecutable}.copy`;
      await fs.promises.copyFile(executablePath, copyTarget);
      await fs.promises.rm(finalExecutable, { force: true });
      await fs.promises.rename(copyTarget, finalExecutable);
      await verifyExecutableVersion(name, finalExecutable, info.version);
      await fs.promises.rm(temporaryDirectory, { recursive: true, force: true }).catch(() => {});
    }
    await fs.promises.mkdir(root, { recursive: true });

    try {
      activateEntry(name, {
        version: info.version,
        executable: path.relative(root, finalExecutable),
        checksum: info.checksum,
        algorithm: info.algorithm,
        checksumKind: name === 'ffmpeg' ? 'archive' : 'executable',
        activatedAt: new Date().toISOString()
      });
    } catch (activateError) {
      // Установка не завершена: не оставляем несопровождаемый каталог версии.
      await fs.promises.rm(versionDirectory, { recursive: true, force: true }).catch(() => {});
      throw activateError;
    }
    return getStateSnapshot().components[name];
  } catch (error) {
    await fs.promises.rm(temporaryDirectory, { recursive: true, force: true }).catch(() => {});
    throw error;
  }
}

module.exports = {
  fetchReleaseInfo,
  downloadAndInstallComponent
};