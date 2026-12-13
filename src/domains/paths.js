/**
 * Общая проверка «путь внутри каталога». Используется там, где приложение
 * удаляет или перезаписывает управляемые файлы (библиотека, компоненты),
 * чтобы путь за пределами разрешённого каталога был отклонён.
 */

const path = require('node:path');

function isPathInside(parentDirectory, candidatePath) {
  const root = path.resolve(parentDirectory);
  const candidate = path.resolve(candidatePath);
  const relative = path.relative(root, candidate);
  return Boolean(relative) && !relative.startsWith('..') && !path.isAbsolute(relative);
}

module.exports = {
  isPathInside
};
