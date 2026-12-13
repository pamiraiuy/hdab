'use strict';
// Вкладки встроенного браузера: создание, переключение, закрытие, порядок,
// индикатор звука и захват аудио вкладки в микшер. Модуль работает и как
// classic script в браузере (window.hdabRendererBrowser), и как CommonJS для
// тестов. DOM, мост и локализация приходят зависимостями — глобальные
// document/window.hdab модуль не читает.
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.hdabRendererBrowser = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  const DEFAULT_BROWSER_URL = 'https://www.youtube.com';

  // Повтор захвата из renderer: задержка растёт 1.5s → 3s → 6s → потолок 10s.
  // Разовый сбой восстанавливается быстро, а персистентный не спамит IPC.
  const BROWSER_CAPTURE_RETRY_BASE_MS = 1_500;
  const BROWSER_CAPTURE_RETRY_MAX_MS = 10_000;
  // Захваченная вкладка молчит дольше этого — показываем статус о возможной
  // тишине или защищённом контенте (DRM). Проверяем раз в секунду.
  const BROWSER_SILENCE_TIMEOUT_MS = 10_000;
  const BROWSER_SILENCE_CHECK_INTERVAL_MS = 1_000;

  // YouTube показывает «Video paused. Continue watching?» и ставит ролик на
  // паузу — вместе с воспроизведением обрывается и захват звука вкладки.
  // Расширения в наш webview не встают (sandbox, preload вычищен в
  // app-window.js), поэтому подтверждение закрываем сами: после dom-ready
  // инъектируем в страницу скрипт, который следит за диалогом и кликает
  // кнопку «Yes». Скрипт сам ограничивается доменами YouTube — на остальных
  // сайтах никакие диалоги не нажимаются.
  const YOUTUBE_AUTO_CONFIRM_SCRIPT = `(function () {
  if (window.__hdabAutoConfirm) return;
  window.__hdabAutoConfirm = true;
  var host = location.hostname;
  if (host !== 'youtube.com' && host !== 'youtu.be' && !host.endsWith('.youtube.com')) return;
  function clickConfirm() {
    // yt-confirm-dialog-renderer — не только пауза: тот же диалог у «Уйти со
    // страницы?». Поэтому кликаем, только когда плеер реально на паузе —
    // у интерстишала «Video paused» video.paused всегда true.
    var video = document.querySelector('video');
    if (!video || !video.paused) return;
    var dialog = document.querySelector('yt-confirm-dialog-renderer');
    if (!dialog) return;
    var button = dialog.querySelector('#confirm-button') ||
      dialog.querySelector('yt-button-renderer button') ||
      dialog.querySelector('button');
    if (button) button.click();
  }
  clickConfirm();
  // YouTube — SPA: observer, повешенный один раз, переживает переходы по
  // сайту, а при полной перезагрузке dom-ready инъектирует скрипт заново.
  new MutationObserver(function (mutations) {
    for (var i = 0; i < mutations.length; i++) {
      if (mutations[i].addedNodes.length) { clickConfirm(); return; }
    }
  }).observe(document.documentElement, { childList: true, subtree: true });
})();`;

  function createBrowser(options) {
    const {
      documentRef,
      bridge,
      t,
      i18n,
      browserUrlInput,
      browserBackButton,
      browserViewFrame,
      browserEmptyState,
      browserTabsList,
      newBrowserTabButton,
      browserAudioStatus,
      browserForm,
      browserGoButton,
      navigateToTab,
      updateNavHighlight,
      getBrowserVolume
    } = options;

    // Вкладки встроенного браузера. Изначально вкладок нет: все, включая
    // первую, создаются кнопкой «Новая вкладка». Звук всех вкладок
    // смешивается в Discord.
    const browserTabs = [];
    let activeBrowserTabId = null;
    let nextBrowserTabId = 1;
    // Состояние перетаскивания: id захваченной вкладки и признак того, что
    // после drop не нужно открывать вкладку по клику.
    let draggedTabId = null;
    let lastTabDropAt = 0;

    function browserVolume() {
      const value = typeof getBrowserVolume === 'function' ? getBrowserVolume() : 1;
      return Number.isFinite(Number(value)) ? Number(value) : 1;
    }

    function getActiveBrowserTab() {
      return browserTabs.find(tab => tab.id === activeBrowserTabId) || null;
    }

    function renderBrowserStatus() {
      const tab = getActiveBrowserTab();
      if (!tab) return;
      const state = tab.statusState;
      browserAudioStatus.textContent = state.kind === 'key'
        ? t(state.key, state.args)
        : i18n.runtimeMessage(state.raw);
    }

    // Статус хранится отдельно для каждой вкладки, а в строку состояния
    // попадает только статус активной вкладки.
    function setBrowserAudioStatusKey(key, args = {}, tab = getActiveBrowserTab()) {
      if (!tab) return;
      tab.statusState = { kind: 'key', key, args };
      if (tab === getActiveBrowserTab()) renderBrowserStatus();
    }

    function setBrowserAudioStatusRaw(raw, tab = getActiveBrowserTab()) {
      if (!tab) return;
      tab.statusState = { kind: 'raw', raw: String(raw || '') };
      if (tab === getActiveBrowserTab()) renderBrowserStatus();
    }

    async function ensureBrowserAudioCapture(tab) {
      if (!tab || tab.closed || !tab.domReady || tab.captureBusy || tab.captureRequested) return;

      tab.captureBusy = true;
      setBrowserAudioStatusKey('browserConnecting', {}, tab);

      try {
        const sourceId = tab.view.getWebContentsId();
        tab.captureId = sourceId;
        const result = await bridge.startBrowserAudioCapture(
          sourceId,
          browserVolume()
        );
        // Вкладку могли закрыть во время запроса. closeBrowserTab уже вызвал
        // остановку, но startBrowserAudioCapture мог стартовать позже неё:
        // повторный stopSource гарантированно снимает поздний источник.
        if (tab.closed) {
          bridge.stopBrowserAudioCapture(sourceId).catch(() => {});
          return;
        }
        if (result?.ok || result?.retrying) {
          // Источник подключён либо домен сам запланировал повтор: второй
          // цикл из renderer только соперничал бы с ним.
          tab.captureRequested = true;
          tab.captureRetryAttempts = 0;
          await bridge.setBrowserAudioVolume(browserVolume());
          setBrowserAudioStatusRaw(
            i18n.runtimeMessage(result.message) || t(result.retrying ? 'browserReconnecting' : 'browserCaptureActive'),
            tab
          );
          startSilenceCheck(tab);
        } else {
          // Честный отказ без обещанного повтора: никто больше не попробует,
          // поэтому повтор назначает сам renderer. При закрытии приложения
          // повтор бессмысленен.
          tab.captureRequested = false;
          const message = i18n.runtimeMessage(result?.message) || String(result?.message || '');
          if (result?.code === 'applicationClosing') {
            setBrowserAudioStatusRaw(message, tab);
          } else {
            armBrowserCaptureRetry(tab, message);
          }
        }
      } catch (error) {
        if (tab.closed) return;
        console.error('Browser audio capture setup failed:', error);
        tab.captureRequested = false;
        armBrowserCaptureRetry(tab, i18n.runtimeMessage(error.message || String(error)));
      } finally {
        tab.captureBusy = false;
      }
    }

    function armBrowserCaptureRetry(tab, errorText) {
      tab.captureRetryAttempts = (tab.captureRetryAttempts || 0) + 1;
      setBrowserAudioStatusKey('browserRetrying', { error: errorText }, tab);
      if (tab.captureRetryTimer) clearTimeout(tab.captureRetryTimer);
      const exponent = Math.min(tab.captureRetryAttempts - 1, 3);
      const delay = Math.min(BROWSER_CAPTURE_RETRY_MAX_MS, BROWSER_CAPTURE_RETRY_BASE_MS * (2 ** exponent));
      tab.captureRetryTimer = setTimeout(() => {
        tab.captureRetryTimer = null;
        ensureBrowserAudioCapture(tab);
      }, delay);
    }

    function stopSilenceCheck(tab) {
      if (tab.silenceTimer) {
        clearInterval(tab.silenceTimer);
        tab.silenceTimer = null;
      }
      tab.silentSince = null;
      tab.silenceReported = false;
    }

    function checkBrowserSilence(tab) {
      if (!tab || tab.closed || !tab.captureRequested || !tab.playing) {
        stopSilenceCheck(tab);
        return;
      }

      let audible = false;
      try {
        audible = Boolean(tab.view.isCurrentlyAudible && tab.view.isCurrentlyAudible());
      } catch {}

      if (audible) {
        if (tab.silentSince !== null) {
          tab.silentSince = null;
          tab.silenceReported = false;
          if (tab.id === activeBrowserTabId) {
            setBrowserAudioStatusKey('browserCaptureActive', {}, tab);
          }
        }
        return;
      }

      if (tab.silentSince === null) {
        tab.silentSince = Date.now();
        return;
      }

      if (Date.now() - tab.silentSince >= BROWSER_SILENCE_TIMEOUT_MS && !tab.silenceReported) {
        tab.silenceReported = true;
        setBrowserAudioStatusKey('browserSilent', {}, tab);
      }
    }

    function startSilenceCheck(tab) {
      stopSilenceCheck(tab);
      tab.silenceTimer = setInterval(() => checkBrowserSilence(tab), BROWSER_SILENCE_CHECK_INTERVAL_MS);
      tab.silenceTimer.unref?.();
      checkBrowserSilence(tab);
    }

    function injectYouTubeAutoConfirm(tab) {
      if (!tab || !tab.domReady || !tab.view || typeof tab.view.executeJavaScript !== 'function') return;
      try {
        tab.view.executeJavaScript(YOUTUBE_AUTO_CONFIRM_SCRIPT).catch(error => {
          console.error('Unable to inject the YouTube auto-confirm script:', error);
        });
      } catch (error) {
        console.error('Unable to inject the YouTube auto-confirm script:', error);
      }
    }

    // Capture is always on. The main process re-acquires the tab audio track
    // when Chromium ends a media track, including at the end of a YouTube video.
    function wireBrowserTab(tab) {
      const view = tab.view;

      view.addEventListener('dom-ready', () => {
        tab.domReady = true;
        tab.captureRetryAttempts = 0;
        if (tab.captureRetryTimer) {
          clearTimeout(tab.captureRetryTimer);
          tab.captureRetryTimer = null;
        }
        ensureBrowserAudioCapture(tab);
        injectYouTubeAutoConfirm(tab);
      });

      view.addEventListener('did-start-navigation', event => {
        if (event.isMainFrame) {
          setBrowserAudioStatusKey('browserPageChanging', {}, tab);
          stopSilenceCheck(tab);
        }
      });

      // ERR_ABORTED (-3) — штатное прерывание загрузки: вкладку закрыли,
      // начали новый переход или сайт ответил редиректом (у YouTube это
      // consent и главная страница). Electron пишет такое в консоль как
      // ошибку GUEST_VIEW_MANAGER_CALL, но страница при этом не сломана.
      // Настоящий сбой (DNS, сеть, сертификат) показываем в статусе вкладки.
      view.addEventListener('did-fail-load', event => {
        if (!event.isMainFrame || event.errorCode === -3) return;
        setBrowserAudioStatusKey('browserNavigationFailed', {
          error: event.errorDescription || `ERR ${event.errorCode}`
        }, tab);
      });

      view.addEventListener('render-process-gone', () => {
        tab.domReady = false;
        tab.captureRequested = false;
        tab.captureRetryAttempts = 0;
        stopSilenceCheck(tab);
        setBrowserTabPlaying(tab, false);
        setBrowserAudioStatusKey('browserRestarting', {}, tab);
      });

      // Адресная строка следует за страницей активной вкладки.
      view.addEventListener('did-navigate', event => updateBrowserTabAddress(tab, event.url));
      view.addEventListener('did-navigate-in-page', event => {
        if (event.isMainFrame) updateBrowserTabAddress(tab, event.url);
      });

      view.addEventListener('page-title-updated', event => {
        tab.title = String(event.title || '').trim();
        renderBrowserTabLabel(tab);
      });

      // Звук вкладок смешивается, поэтому показываем, на какой вкладке он играет.
      view.addEventListener('media-started-playing', () => {
        setBrowserTabPlaying(tab, true);
        startSilenceCheck(tab);
      });
      view.addEventListener('media-paused', () => {
        setBrowserTabPlaying(tab, false);
        stopSilenceCheck(tab);
      });
    }

    function findBrowserTabByCaptureId(sourceId) {
      const id = Number(sourceId);
      return browserTabs.find(tab => tab.captureId === id) || null;
    }

    function updateBrowserTabAddress(tab, url) {
      if (!url) return;
      tab.address = String(url);
      if (tab.id === activeBrowserTabId && documentRef.activeElement !== browserUrlInput) {
        browserUrlInput.value = tab.address;
      }
      if (tab.id === activeBrowserTabId) updateBrowserBackButton();
    }

    function setBrowserTabPlaying(tab, playing) {
      tab.playing = Boolean(playing);
      tab.navItem.classList.toggle('is-playing', tab.playing);
    }

    function getBrowserTabLabel(tab) {
      // Позиция в списке, а не постоянный номер: после закрытия и
      // перестановки подписи «Вкладка N» должны совпадать с порядком.
      return tab.title || t('browserTabDefault', { n: browserTabs.indexOf(tab) + 1 });
    }

    function renderBrowserTabLabel(tab) {
      const label = getBrowserTabLabel(tab);
      tab.labelElement.textContent = label;
      tab.selectButton.title = label;
    }

    function renderBrowserTabLabels() {
      browserTabs.forEach(renderBrowserTabLabel);
    }

    function updateNewTabButton() {
      // Лимита вкладок нет: список растягивается по доступной высоте сайдбара
      // и скроллится, если вкладок много. Здесь только локализованный tooltip.
      newBrowserTabButton.title = t('newTab');
    }

    function createBrowserTabState({ id, view, wrapper, navItem, selectButton = null, labelElement = null, address }) {
      return {
        id,
        view,
        wrapper,
        navItem,
        selectButton,
        labelElement,
        title: '',
        address,
        domReady: false,
        captureRequested: false,
        captureRetryAttempts: 0,
        captureId: null,
        captureBusy: false,
        captureRetryTimer: null,
        silenceTimer: null,
        silentSince: null,
        silenceReported: false,
        playing: false,
        closed: false,
        closing: false,
        statusState: { kind: 'key', key: 'browserConnecting', args: {} }
      };
    }

    function createBrowserTab(url = DEFAULT_BROWSER_URL) {
      const id = nextBrowserTabId;
      nextBrowserTabId += 1;

      // Каждая вкладка — отдельный webview в своей обёртке. Неактивные обёртки
      // скрываются целиком, как и панель браузера на других разделах, поэтому
      // страницы остаются загруженными и звук в фоне не прерывается.
      const wrapper = documentRef.createElement('div');
      wrapper.className = 'browser-tab-view';
      const view = documentRef.createElement('webview');
      view.setAttribute('src', url);
      wrapper.appendChild(view);
      browserViewFrame.appendChild(wrapper);

      const navItem = documentRef.createElement('div');
      navItem.className = 'browser-tab';
      navItem.dataset.browserTab = String(id);

      const selectButton = documentRef.createElement('button');
      selectButton.type = 'button';
      selectButton.className = 'browser-tab-select';
      selectButton.insertAdjacentHTML(
        'beforeend',
        '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="8.5"/><path d="M3.5 12h17M12 3.5a13 13 0 0 1 0 17M12 3.5a13 13 0 0 0 0 17"/></svg>'
      );
      const labelElement = documentRef.createElement('span');
      labelElement.className = 'browser-tab-title';
      selectButton.appendChild(labelElement);
      selectButton.insertAdjacentHTML(
        'beforeend',
        '<svg class="tab-audio-indicator" viewBox="0 0 24 24" aria-hidden="true"><path d="M4 10v4h4l5 4V6l-5 4z"/><path d="M16.5 9a4.2 4.2 0 0 1 0 6"/></svg>'
      );

      const closeButton = documentRef.createElement('button');
      closeButton.type = 'button';
      closeButton.className = 'browser-tab-close';
      closeButton.dataset.i18nTitle = 'closeTab';
      closeButton.dataset.i18nAriaLabel = 'closeTab';
      closeButton.title = t('closeTab');
      closeButton.setAttribute('aria-label', t('closeTab'));
      // Крестик закрытия вкладки: тот же создатель и тот же цвет, что у чипа.
      closeButton.insertAdjacentHTML('beforeend', '<svg viewBox="0 0 24 24" aria-hidden="true"><path stroke="currentColor" stroke-width="2.2" d="m7 7 10 10M17 7 7 17"/></svg>');

      navItem.append(selectButton, closeButton);
      // Кнопка «Новая вкладка» едет вместе со списком: новые вкладки встают
      // над ней.
      browserTabsList.insertBefore(navItem, newBrowserTabButton);

      const tab = createBrowserTabState({ id, view, wrapper, navItem, selectButton, labelElement, address: url });
      browserTabs.push(tab);
      wireBrowserTab(tab);
      renderBrowserTabLabel(tab);

      selectButton.addEventListener('click', () => {
        // Клик, синтезированный сразу после перетаскивания, не должен заново
        // открывать вкладку. Фильтр — только временное окно: у клика с
        // клавиатуры (Enter) detail тоже 0, и проверка detail блокировала бы
        // активацию вкладки без мыши.
        if (Date.now() - lastTabDropAt < 400) return;
        selectBrowserTab(tab.id);
      });
      closeButton.addEventListener('click', () => closeBrowserTab(tab.id));

      // Порядок вкладок меняется перетаскиванием в списке.
      navItem.draggable = true;
      navItem.addEventListener('dragstart', event => {
        draggedTabId = tab.id;
        navItem.classList.add('dragging');
        event.dataTransfer.effectAllowed = 'move';
        event.dataTransfer.setData('text/plain', String(tab.id));
      });
      navItem.addEventListener('dragover', event => {
        if (draggedTabId === null || draggedTabId === tab.id) return;
        event.preventDefault();
        event.dataTransfer.dropEffect = 'move';
        const rect = navItem.getBoundingClientRect();
        const after = event.clientY > rect.top + rect.height / 2;
        navItem.classList.toggle('drop-before', !after);
        navItem.classList.toggle('drop-after', after);
      });
      navItem.addEventListener('dragleave', event => {
        // Уход курсора на дочернюю кнопку — не уход с вкладки: маркер не гасим.
        if (event.relatedTarget && navItem.contains(event.relatedTarget)) return;
        clearDropMarks(navItem);
      });
      navItem.addEventListener('drop', event => {
        event.preventDefault();
        clearDropMarks(navItem);
        const draggedId = Number(event.dataTransfer.getData('text/plain')) || draggedTabId;
        if (!draggedId || draggedId === tab.id) return;
        const rect = navItem.getBoundingClientRect();
        const placeAfter = event.clientY > rect.top + rect.height / 2;
        reorderBrowserTabs(draggedId, tab.id, placeAfter);
        lastTabDropAt = Date.now();
      });
      navItem.addEventListener('dragend', () => {
        navItem.classList.remove('dragging');
        clearDropMarks(navItem);
        draggedTabId = null;
      });
      updateNewTabButton();
      return tab;
    }

    // Перетаскивание: меняет порядок вкладки в списке и в модели, затем
    // переразмещает узлы и перенумеровывает подписи.
    function reorderBrowserTabs(draggedId, targetId, placeAfter) {
      if (draggedId === targetId) return;
      const from = browserTabs.findIndex(tab => tab.id === draggedId);
      if (from < 0) return;
      const [moved] = browserTabs.splice(from, 1);
      const targetIndex = browserTabs.findIndex(tab => tab.id === targetId);
      if (targetIndex < 0) {
        browserTabs.splice(from, 0, moved);
        return;
      }
      browserTabs.splice(placeAfter ? targetIndex + 1 : targetIndex, 0, moved);
      browserTabs.forEach(tab => {
        browserTabsList.insertBefore(tab.navItem, newBrowserTabButton);
        renderBrowserTabLabel(tab);
      });
      updateNavHighlight();
    }

    function clearDropMarks(navItem) {
      navItem.classList.remove('drop-before', 'drop-after');
    }

    // Видимость страницы и её выделение в списке обновляются вместе.
    // Смена раздела скрывает панель целиком, не меняя выбранную вкладку.
    function syncBrowserTabVisibility() {
      const active = getActiveBrowserTab();
      for (const tab of browserTabs) {
        const selected = tab === active;
        tab.wrapper.classList.toggle('hidden', !selected);
        tab.navItem.classList.toggle('active', selected);
        tab.selectButton?.setAttribute('aria-current', selected ? 'page' : 'false');
      }
    }

    function closeBrowserTab(id) {
      const index = browserTabs.findIndex(tab => tab.id === id);
      if (index < 0) return;

      const tab = browserTabs[index];
      if (tab.closing) return;
      tab.closing = true;
      tab.closed = true;
      stopSilenceCheck(tab);
      if (tab.captureRetryTimer) {
        clearTimeout(tab.captureRetryTimer);
        tab.captureRetryTimer = null;
      }
      browserTabs.splice(index, 1);

      // Захват останавливаем до удаления webview: main должен снять
      // tab-capture, пока гостевой WebContents ещё жив. Ошибка остановки не
      // должна мешать закрытию вкладки.
      const captureId = tab.captureId;
      tab.captureId = null;
      if (captureId !== null) {
        try {
          bridge.stopBrowserAudioCapture(captureId).catch(error => {
            console.error('Unable to stop browser tab audio capture:', error);
          });
        } catch (error) {
          console.error('Unable to stop browser tab audio capture:', error);
        }
      }

      try {
        // Останавливаем загрузку до удаления: webview, который ещё грузится
        // или захватывается, иначе может оставить гостевой процесс и его
        // поверхность.
        tab.view.stop();
      } catch {}

      // Удаление DOM — в finally: даже если обновление подписей или активация
      // соседней вкладки упадут, вкладка не останется висеть в интерфейсе.
      try {
        // Подписи «Вкладка N» — позиция в списке: после закрытия оставшиеся
        // перенумеровываются, иначе в нумерации остаётся дырка.
        renderBrowserTabLabels();
        // Если закрыта открытая вкладка, переходим к соседней слева.
        if (activeBrowserTabId === id) {
          const neighbour = browserTabs[Math.max(0, index - 1)];
          if (neighbour) activateBrowserTab(neighbour.id);
          else {
            activeBrowserTabId = null;
            updateNavHighlight();
          }
        }
      } finally {
        tab.navItem.remove();
        tab.wrapper.remove();
        // После удаления гарантированно оставляем видимой только активную
        // вкладку: так интерфейс не может показать несколько webview сразу,
        // даже если активация соседней вкладки завершилась ошибкой.
        syncBrowserTabVisibility();
        updateBrowserEmptyState();
        updateNewTabButton();
      }
    }

    // Делает вкладку активной (показывает её страницу и адрес), не меняя раздел.
    function activateBrowserTab(id) {
      const tab = browserTabs.find(item => item.id === id);
      if (!tab) return;
      activeBrowserTabId = tab.id;
      syncBrowserTabVisibility();
      browserUrlInput.value = tab.address;
      renderBrowserStatus();
      updateNavHighlight();
      updateBrowserEmptyState();
      updateBrowserBackButton();
    }

    // Пустое состояние панели: без вкладок нечего показывать кроме подсказки.
    // Активная вкладка сохраняется между переходами по разделам, поэтому пункт
    // «Браузер» открывает именно ту, с которой пользователь работал последней.
    // Кнопка «Назад» активна, только когда у активной вкладки есть история.
    function updateBrowserBackButton() {
      if (!browserBackButton) return;
      const tab = getActiveBrowserTab();
      let canGoBack = false;
      try {
        canGoBack = Boolean(tab && tab.domReady && tab.view.canGoBack());
      } catch {}
      browserBackButton.disabled = !canGoBack;
    }

    function updateBrowserEmptyState() {
      const empty = browserTabs.length === 0;
      if (browserEmptyState) browserEmptyState.classList.toggle('hidden', !empty);
      browserUrlInput.disabled = empty;
      if (browserGoButton) browserGoButton.disabled = empty;
      if (empty) browserAudioStatus.textContent = '';
      updateBrowserBackButton();
    }

    function selectBrowserTab(id) {
      activateBrowserTab(id);
      navigateToTab('browser');
    }

    function render() {
      renderBrowserStatus();
      renderBrowserTabLabels();
      updateNewTabButton();
    }

    async function submitBrowserForm(event) {
      event.preventDefault();
      const tab = getActiveBrowserTab();
      if (!tab) return;
      let url = browserUrlInput.value.trim();
      if (!/^https?:\/\//i.test(url)) url = `https://${url}`;
      try {
        const parsed = new URL(url);
        if (!['http:', 'https:'].includes(parsed.protocol)) throw new Error(t('onlyHttp'));
        // До первого dom-ready методы webview недоступны, поэтому у только что
        // созданной вкладки адрес задаётся атрибутом src.
        if (tab.domReady) await tab.view.loadURL(parsed.toString());
        else tab.view.setAttribute('src', parsed.toString());
      } catch (error) {
        // -3 = ERR_ABORTED: навигацию отменила следующая загрузка или редирект.
        // Это не ошибка адреса, поэтому не показываем её пользователю.
        if (error?.errno === -3 || error?.code === 'ERR_ABORTED') return;
        console.error('Browser navigation failed:', error);
        setBrowserAudioStatusKey('browserNavigationFailed', { error: i18n.runtimeMessage(error.message || String(error)) }, tab);
      }
    }

    function bindEvents() {
      if (browserBackButton) {
        browserBackButton.addEventListener('click', () => {
          const tab = getActiveBrowserTab();
          if (!tab?.domReady) return;
          try { tab.view.goBack(); } catch {}
          updateBrowserBackButton();
        });
      }

      if (newBrowserTabButton) {
        newBrowserTabButton.addEventListener('click', () => {
          const tab = createBrowserTab();
          if (!tab) return;
          selectBrowserTab(tab.id);
          browserUrlInput.focus();
          browserUrlInput.select();
        });
      }

      if (browserForm) browserForm.addEventListener('submit', submitBrowserForm);

      // Main сообщает, когда Chromium снял или восстановил медиа-трек:
      // вкладка показывает состояние восстановления, не повторяя запрос.
      bridge.onCaptureSourceEnded?.(sourceId => {
        const tab = findBrowserTabByCaptureId(sourceId);
        if (!tab) return;
        setBrowserAudioStatusKey('browserCaptureRestoring', {}, tab);
      });
      bridge.onCaptureSourceRestored?.(sourceId => {
        const tab = findBrowserTabByCaptureId(sourceId);
        if (!tab) return;
        tab.captureRequested = true;
        setBrowserAudioStatusKey('browserCaptureRestored', {}, tab);
      });
    }

    return {
      bindEvents,
      render,
      createTab: createBrowserTab,
      selectTab: selectBrowserTab,
      activateTab: activateBrowserTab,
      closeTab: closeBrowserTab,
      reorderTabs: reorderBrowserTabs,
      updateEmptyState: updateBrowserEmptyState,
      get tabs() { return browserTabs; },
      get activeTabId() { return activeBrowserTabId; },
      get nextTabId() { return nextBrowserTabId; },
      get draggedTabId() { return draggedTabId; },
      get lastTabDropAt() { return lastTabDropAt; },
      setLastTabDropAt(value) { lastTabDropAt = value; }
    };
  }

  return { createBrowser };
});
