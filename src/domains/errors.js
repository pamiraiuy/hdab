/**
 * Ошибки с кодом. Main-процесс и домены возвращают их через IPC, а интерфейс
 * переводит по коду: у каждой ошибки есть ключ в обеих языковых таблицах.
 */

function discordConnectError(code, message, args = {}) {
  const error = new Error(message);
  error.code = code;
  error.args = args;
  return error;
}

module.exports = {
  discordConnectError
};