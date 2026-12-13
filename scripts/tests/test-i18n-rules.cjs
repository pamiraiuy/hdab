// Guards the renderer translation rules for messages coming from the main process.
// Those rules match Russian text by exact phrase or prefix, so a reworded message
// silently stopped being translated (the saved-token error did exactly that).
// This test fails when a rule points at text no source file produces any more,
// or when a rule refers to a translation key that is not defined.
const fs = require('fs');
const path = require('path');

const root = path.resolve(__dirname, '..', '..');
const i18nPath = path.join(root, 'src', 'i18n.js');
const sources = { 'src/i18n.js': fs.readFileSync(i18nPath, 'utf8') };
// Исходники собираются рекурсивно: сообщения живут и в доменах (src/domains/…).
function collectJsFiles(directory, prefix = '') {
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    const relative = `${prefix}${entry.name}`;
    if (entry.isDirectory()) collectJsFiles(path.join(directory, entry.name), `${relative}/`);
    else if (entry.name.endsWith('.js') && relative !== 'i18n.js') {
      sources[relative] = fs.readFileSync(path.join(directory, entry.name), 'utf8');
    }
  }
}
collectJsFiles(path.join(root, 'src'));
const emittedText = Object.entries(sources)
  .filter(([name]) => !name.endsWith('i18n.js'))
  .map(([, text]) => text)
  .join('\n');

const i18n = sources['src/i18n.js'];
const runtimeBlock = i18n.slice(i18n.indexOf('function runtimeMessage'));

const results = [];
function check(name, ok, detail = '') {
  results.push({ name, ok: Boolean(ok), detail });
}

// 1. Exact phrases: every Russian phrase in the rule table must exist in the code.
const exactPhrases = [...runtimeBlock.matchAll(/^\s*\['([^']+)', '([A-Za-z0-9_]+)'\],?$/gm)]
  .map(match => ({ phrase: match[1], key: match[2] }));
check('exact rule table found', exactPhrases.length > 0, `${exactPhrases.length} entries`);

for (const { phrase, key } of exactPhrases) {
  check(`exact rule has a source (${key})`, emittedText.includes(phrase), phrase.slice(0, 50));
}

// 2. Prefix rules: the literal Russian head of each regex must exist in the code.
const prefixRules = [...runtimeBlock.matchAll(/raw\.match\(\/\^([^/(]+)\(/g)]
  .map(match => match[1].replace(/\\(.)/g, '$1'));
check('prefix rule table found', prefixRules.length > 0, `${prefixRules.length} entries`);

for (const prefix of prefixRules) {
  check(`prefix rule has a source (${prefix.slice(0, 40)})`, emittedText.includes(prefix));
}

// 3. Every referenced key must be defined in the Russian and English dictionaries.
const referencedKeys = new Set([
  ...[...runtimeBlock.matchAll(/t\('([A-Za-z0-9_]+)'/g)].map(match => match[1]),
  ...exactPhrases.map(entry => entry.key)
]);
for (const key of referencedKeys) {
  const definitions = i18n.match(new RegExp(`^\\s*${key}:`, 'gm')) || [];
  check(`translation defined twice (${key})`, definitions.length >= 2, `${definitions.length} definitions`);
}

// 4. A decrypt failure must not be answered with a stale generic message.
check(
  'saved-token decrypt rule removed',
  !/savedTokenDecryptFailed/.test(i18n),
  'dead rule would never match'
);

// 5. Reverse direction: a Russian message literal produced by a source file
// must be reachable through runtimeMessage (exact entry or the head of a regex
// rule) — otherwise EN mode shows the raw Russian string. Literals that travel
// with an error code (discordConnectError / .code =) are translated by key in
// the renderer and are only counted, not matched against the rule table.
const messageLine = /(throw|new Error|discordConnectError|message:|errors:|reject\()|\.send\(/;
const cyrillic = /[А-Яа-яЁё]/;
const literalRe = /'([^'\n]*[А-Яа-яЁё][^'\n]*)'|`([^`\n]*[А-Яа-яЁё][^`\n]*)`/g;
// Backslashes inside regex literals (\., \/) would hide a head from includes().
const runtimeText = runtimeBlock.replace(/\\(.)/g, '$1');
// Static heads of the regex rules (same extraction as the forward check above):
// a template literal in a source is covered when its head starts with one of
// them (the rule's capture group may begin earlier than the source's `${`).
const ruleHeads = [...runtimeBlock.matchAll(/raw\.match\(\/\^([^/(]+)\(/g)]
  .map(match => match[1].replace(/\\(.)/g, '$1'));
const uncovered = [];
const codeBased = [];
for (const [name, text] of Object.entries(sources)) {
  if (name.endsWith('i18n.js')) continue;
  const lines = text.split('\n');
  lines.forEach((line, index) => {
    const trimmed = line.trim();
    if (trimmed.startsWith('//') || trimmed.startsWith('*')) return;
    if (!messageLine.test(line) || !cyrillic.test(line)) return;
    const context = lines.slice(Math.max(0, index - 3), index + 2).join('\n');
    for (const match of line.matchAll(literalRe)) {
      const raw = match[1] !== undefined ? match[1] : match[2];
      const head = raw.split('${')[0];
      if (context.includes('discordConnectError') || /\.code\s*=/.test(context)) {
        codeBased.push(`${name}:${index + 1}`);
      } else if (!runtimeText.includes(head) && !ruleHeads.some(ruleHead => head.startsWith(ruleHead))) {
        uncovered.push(`${name}:${index + 1}: ${head.slice(0, 60)}`);
      }
    }
  });
}
check('every Russian runtime message has a translation rule', uncovered.length === 0, uncovered.join(' | '));
check('code-based messages exist and are counted', codeBased.length > 0, `${codeBased.length} literals`);

for (const result of results) {
  console.log(`${result.ok ? 'ok  ' : 'FAIL'} ${result.name}${result.detail ? ` (${result.detail})` : ''}`);
}
const failures = results.filter(result => !result.ok);
if (failures.length) {
  console.error(`${failures.length} of ${results.length} checks failed`);
  process.exit(1);
}
console.log(`${results.length} checks passed`);
