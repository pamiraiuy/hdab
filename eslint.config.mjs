// Плоская конфигурация ESLint. Контексты разные: main/preload/domains и
// скрипты — CommonJS под Node/Electron, renderer — classic scripts в браузере,
// делящие глобальные имена между файлами (t, showAppAlert и т.п.), audio —
// preload скрытой страницы захвата плюс AudioWorklet. Правила намеренно
// мягкие: ловим реальные ошибки, а не диктуем стиль.
import js from '@eslint/js';
import globals from 'globals';

// Имена, которые renderer-модули делят как globals classic scripts:
// объявлены в одном файле, используются в другом. Локальные объявления
// таких имён не считаются мёртвым кодом — это публичная поверхность модуля.
// `_`-префикс — конвенция кодовой базы для заведомо неиспользуемых имён
// (сигнатуры колбэков, где аргументы нужны по позиции).
const SHARED_RENDERER_GLOBALS = ['t', 'showAppAlert', 'showAppPrompt', 'showAppDialog', 'renderAppDialog'];
const sharedGlobals = Object.fromEntries(SHARED_RENDERER_GLOBALS.map(name => [name, 'readonly']));
const sharedIgnorePattern = new RegExp(`^(_.*|${SHARED_RENDERER_GLOBALS.join('|')})$`, 'u');
const unusedVarsRule = ['error', {
  argsIgnorePattern: '^_',
  varsIgnorePattern: sharedIgnorePattern.source
}];

export default [
  { ignores: ['node_modules/**', 'dist/**', 'out-test/**', 'release/**'] },
  js.configs.recommended,
  {
    files: ['src/main.js', 'src/preload.js', 'src/domains/**/*.js', 'scripts/**/*.js', 'scripts/**/*.cjs'],
    languageOptions: {
      ecmaVersion: 2024,
      sourceType: 'commonjs',
      globals: { ...globals.node }
    },
    rules: {
      'no-unused-vars': unusedVarsRule,
      // Пустой catch — осознанный защитный паттерн (очистка ресурсов).
      'no-empty': ['error', { allowEmptyCatch: true }]
    }
  },
  {
    files: ['src/renderer*.js', 'src/i18n.js', 'src/constants.js'],
    languageOptions: {
      ecmaVersion: 2024,
      sourceType: 'script',
      globals: { ...globals.browser, module: 'writable', ...sharedGlobals }
    },
    rules: {
      'no-unused-vars': unusedVarsRule,
      'no-empty': ['error', { allowEmptyCatch: true }],
      // Файлы делят глобальные имена как classic scripts: объявление `function t`
      // в renderer.js намеренно «переобъявляет» global из конфига — это не ошибка.
      'no-redeclare': 'off'
    }
  },
  {
    files: ['src/audio/**/*.js'],
    languageOptions: {
      ecmaVersion: 2024,
      sourceType: 'script',
      globals: {
        ...globals.browser,
        // Preload скрытой страницы захвата имеет доступ к Node.
        require: 'readonly',
        module: 'writable',
        process: 'readonly',
        // AudioWorklet-глобалы, которых нет в пакете globals.
        AudioWorkletProcessor: 'readonly',
        AudioWorkletGlobalScope: 'readonly',
        sampleRate: 'readonly',
        currentTime: 'readonly',
        registerProcessor: 'readonly'
      }
    },
    rules: {
      'no-unused-vars': unusedVarsRule,
      'no-empty': ['error', { allowEmptyCatch: true }]
    }
  }
];