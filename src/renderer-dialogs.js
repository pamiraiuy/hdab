// Диалоги приложения: подтверждение, алерт и ввод имени. Вынесены из
// renderer.js как самостоятельная секция: они работают только с DOM и t(),
// не знают о плейлистах, плеере или Discord.
//
// t() объявлена в renderer.js и вызывается только из обработчиков и
// renderAppDialog(), то есть после загрузки всех скриптов. Поэтому порядок
// <script> не мешает: этот файл должен идти до renderer.js, чтобы
// refreshDynamicText() видел renderAppDialog().
const appDialog = document.getElementById('app-dialog');
const dialogCancel = document.getElementById('app-dialog-cancel');
const dialogConfirm = document.getElementById('app-dialog-confirm');
// Поле ввода диалога: у алертов и подтверждений его не видно, диалог
// названия плейлиста открывает и ведёт подтверждение через него.
const dialogField = document.getElementById('app-dialog-field');
const dialogInput = document.getElementById('app-dialog-input');
const dialogQueue = [];
let activeDialog = null;

function renderAppDialog() {
  if (!activeDialog) return;
  const { options } = activeDialog;
  document.getElementById('app-dialog-title').textContent = t(options.titleKey || (options.confirm ? 'confirmDeleteTitle' : 'dialogErrorTitle'));
  document.getElementById('app-dialog-message').textContent = options.message();
  dialogCancel.textContent = t('dialogCancel');
  // Confirm and input dialogs need a visible way out: Escape and a backdrop
  // click are shortcuts, not the only cancellation path. An alert keeps a
  // single OK button.
  dialogCancel.hidden = !options.confirm && !options.input;
  dialogConfirm.textContent = t(options.confirm ? 'delete' : 'dialogOk');
  const withInput = Boolean(options.input);
  dialogField.hidden = !withInput;
  if (withInput) {
    dialogInput.value = options.input?.value || '';
    // Без подсказки: пример в пустом поле читался как уже введённое название.
    dialogInput.placeholder = '';
  }
}

function openNextDialog() {
  if (activeDialog || !dialogQueue.length) return;
  activeDialog = dialogQueue.shift();
  activeDialog.previousFocus = document.activeElement;
  renderAppDialog();
  appDialog.showModal();
  // Фокус в поле, когда оно есть: подтверждение именуемого действия должно
  // начинаться с ввода имени, а не с кнопки.
  if (activeDialog.options.input) dialogInput.focus();
  else (activeDialog.options.confirm ? dialogCancel : dialogConfirm).focus();
}

function showAppDialog(options) {
  return new Promise(resolve => {
    dialogQueue.push({ options, resolve });
    openNextDialog();
  });
}

// Текст диалога — функция, чтобы он пересчитывался при смене языка. Строку
// тоже принимаем: иначе message() упал бы с TypeError на первом же вызове.
function showAppAlert(message) {
  const text = typeof message === 'function' ? message : () => String(message ?? '');
  return showAppDialog({ message: text });
}

function closeAppDialog(confirmed) {
  if (!activeDialog) return;
  // Диалог с полем не подтверждается пустым именем: иначе «ОК» создал бы
  // безымянный плейлист, а переименование — стёрло бы название.
  if (confirmed && activeDialog.options.input && !dialogInput.value.trim()) {
    dialogInput.focus();
    return;
  }
  const finished = activeDialog;
  const value = confirmed && finished.options.input
    ? dialogInput.value.trim()
    : confirmed;
  activeDialog = null;
  appDialog.close();
  if (finished.previousFocus?.isConnected) finished.previousFocus.focus();
  finished.resolve(value);
  openNextDialog();
}

// Диалог ввода имени: возвращает строку или false при отмене.
function showAppPrompt({ titleKey, value = '' }) {
  return showAppDialog({
    titleKey,
    message: () => t('playlistDialogHint'),
    input: { value }
  });
}

dialogCancel.addEventListener('click', () => closeAppDialog(false));
dialogConfirm.addEventListener('click', () => closeAppDialog(true));
// Enter в поле ввода подтверждает диалог, как click по главной кнопке.
dialogInput.addEventListener('keydown', event => {
  if (event.key !== 'Enter') return;
  event.preventDefault();
  dialogConfirm.click();
});
appDialog.addEventListener('cancel', event => {
  event.preventDefault();
  closeAppDialog(false);
});
let dialogBackdropPressed = false;
function isDialogBackdrop(event) {
  const bounds = appDialog.getBoundingClientRect();
  return event.target === appDialog && (event.clientX < bounds.left || event.clientX > bounds.right ||
    event.clientY < bounds.top || event.clientY > bounds.bottom);
}
appDialog.addEventListener('pointerdown', event => {
  dialogBackdropPressed = isDialogBackdrop(event);
});
appDialog.addEventListener('click', event => {
  if (dialogBackdropPressed && isDialogBackdrop(event)) closeAppDialog(false);
  dialogBackdropPressed = false;
});

// Нативный модальный <dialog> не удерживает фокус: Tab с последней кнопки
// уводил фокус на страницу под модальным окном, где он читается скринридером
// и активируется. Зацикливаем фокус между видимыми кнопками диалога.
appDialog.addEventListener('keydown', event => {
  if (event.key !== 'Tab') return;
  // Поле скрыто вместе с обёрткой (свойства hidden у самого input нет),
  // поэтому видимость в цикле уточняется отдельно.
  const focusable = [dialogInput, dialogCancel, dialogConfirm].filter(button => {
    if (!button || button.hidden) return false;
    if (button === dialogInput) return !dialogField.hidden;
    return true;
  });
  if (!focusable.length) return;
  const first = focusable[0];
  const last = focusable[focusable.length - 1];
  const active = document.activeElement;
  if (event.shiftKey && active === first) {
    event.preventDefault();
    last.focus();
  } else if (!event.shiftKey && active === last) {
    event.preventDefault();
    first.focus();
  }
});
