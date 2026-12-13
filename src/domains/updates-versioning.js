/**
 * Чистые helpers домена обновлений: разбор версий, хешей и имён release-ассетов.
 *
 * Здесь нет сети, диска и Electron — только строки и числа, поэтому весь
 * модуль проверяется тестами без моков. Константы компонента и доверенные
 * хосты приходят из updates-state.js.
 */

const path = require('node:path');
const { COMPONENTS, FFMPEG_CHECKSUMS_NAME, GITHUB_RELEASE_HOSTS } = require('./updates-state.js');

function isSafeVersion(version) {
  return typeof version === 'string' && /^\d+(?:\.\d+)*$/.test(version.trim());
}

// Версии вроде 2026.11.23 (yt-dlp) и 9.1 (FFmpeg) сравниваем числовыми
// сегментами: строковое сравнение отбрасывало бы "9.10" как меньшее, чем "9.9".
function compareVersions(left, right) {
  if (!isSafeVersion(left) || !isSafeVersion(right)) {
    return String(left ?? '') === String(right ?? '') ? 0 : NaN;
  }
  const leftParts = String(left).split('.').map(Number);
  const rightParts = String(right).split('.').map(Number);
  const length = Math.max(leftParts.length, rightParts.length);
  for (let index = 0; index < length; index += 1) {
    const a = leftParts[index] ?? 0;
    const b = rightParts[index] ?? 0;
    if (a !== b) return a > b ? 1 : -1;
  }
  return 0;
}

function parseYtDlpReleaseTag(finalUrl) {
  const match = /\/releases\/tag\/([^/?#]+)/.exec(String(finalUrl || ''));
  if (!match) return null;
  const version = decodeURIComponent(match[1]);
  return isSafeVersion(version) ? version : null;
}

function parseSha512Sums(text, fileName) {
  for (const line of String(text || '').split('\n')) {
    const [hash, name] = line.trim().split(/\s+/);
    if (name === fileName && /^[a-f0-9]{128}$/i.test(hash || '')) return hash.toLowerCase();
  }
  return null;
}

function parseChecksumFile(text, fileName = '') {
  const content = String(text || '').trim();
  if (!fileName) {
    const match = /^([a-f0-9]{64})$/i.exec(content);
    return match ? match[1].toLowerCase() : null;
  }
  for (const line of content.split(/\r?\n/)) {
    const match = /^([a-f0-9]{64})\s+\*?(.+?)\s*$/i.exec(line.trim());
    if (match && match[2] === fileName) return match[1].toLowerCase();
  }
  return null;
}

function parseYtDlpVersionOutput(output) {
  const firstLine = String(output || '').trim().split(/\r?\n/)[0] || '';
  const match = /^(\d{4}\.\d{1,2}\.\d{1,2}(?:\.\d+)?)/.exec(firstLine.trim());
  return match && isSafeVersion(match[1]) ? match[1] : null;
}

function parseFfmpegVersionOutput(output) {
  const lines = String(output || '').split(/\r?\n/);
  for (const line of lines) {
    const match = /^\s*ffmpeg version n?(\d+(?:\.\d+)*)\b/i.exec(line);
    if (match && isSafeVersion(match[1])) return match[1];
  }
  return null;
}

function isTrustedFfmpegAssetUrl(value) {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && GITHUB_RELEASE_HOSTS.has(url.hostname.toLowerCase());
  } catch {
    return false;
  }
}

function parseFfmpegReleaseAssets(releases) {
  if (!Array.isArray(releases)) return [];
  return releases
    .filter(release => !release?.draft && !release?.prerelease && Array.isArray(release?.assets))
    .flatMap(release => release.assets.map(asset => ({ release, asset })))
    .map(item => ({ ...item, version: parseFfmpegReleaseVersionFromAssetName(item.asset?.name) }))
    .filter(item => {
      const checksumAsset = item.release.assets.find(asset => asset?.name === FFMPEG_CHECKSUMS_NAME);
      return item.version
        && item.asset?.browser_download_url
        && item.asset.size >= COMPONENTS.ffmpeg.minimumDownloadBytes
        && isTrustedFfmpegAssetUrl(item.asset.browser_download_url)
        && isTrustedFfmpegAssetUrl(checksumAsset?.browser_download_url);
    })
    .sort((left, right) => compareVersions(right.version, left.version));
}

function parseFfmpegReleaseAsset(release, name) {
  return release?.assets?.find(asset => asset?.name === name) || null;
}

function parseFfmpegReleaseVersionFromAssetName(name) {
  const match = /^ffmpeg-n(\d+(?:\.\d+)+)-latest-win64-gpl-\1\.zip$/.exec(String(name || ''));
  return match ? match[1] : null;
}

function parseVersionFromExecutable(name, output) {
  return name === 'ytDlp'
    ? parseYtDlpVersionOutput(output)
    : parseFfmpegVersionOutput(output);
}

function isSafeComponentRelativePath(relativePath) {
  if (typeof relativePath !== 'string' || !relativePath.trim()) return false;
  if (path.isAbsolute(relativePath)) return false;
  if (/(^|[\\/])\.\.([\\/]|$)/.test(relativePath)) return false;
  return true;
}

function buildVersionDirectoryName(version, checksum) {
  const safeChecksum = /^[a-f0-9]+$/i.test(checksum || '') ? String(checksum).slice(0, 12) : 'unknown';
  return `${version}@${safeChecksum}`;
}

module.exports = {
  isSafeVersion,
  compareVersions,
  parseYtDlpReleaseTag,
  parseSha512Sums,
  parseChecksumFile,
  parseYtDlpVersionOutput,
  parseFfmpegVersionOutput,
  isTrustedFfmpegAssetUrl,
  parseFfmpegReleaseAssets,
  parseFfmpegReleaseAsset,
  parseFfmpegReleaseVersionFromAssetName,
  parseVersionFromExecutable,
  isSafeComponentRelativePath,
  buildVersionDirectoryName
};