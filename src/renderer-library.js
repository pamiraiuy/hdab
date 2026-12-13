// Библиотека и плейлисты: чипы, список треков, импорт, удаление и порядок.
// Модуль владеет составом библиотеки, но не индексом играющего трека: current
// остаётся в renderer.js, потому что его одновременно читают плеер и список.
(function (root, factory) {
  'use strict';
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.hdabRendererLibrary = api;
})(typeof globalThis === 'object' ? globalThis : this, function () {
  'use strict';

  function createLibrary({
    audio, list, libraryPanel, playlistsBar, libraryTitle,
    createPlaylistButton, renamePlaylistButton, addFilesButton, trackName,
    bridge, t, i18n, escapeHtml, toFileUrl, documentRef,
    showAppPrompt, showAppDialog, showAppAlert,
    renderSection, setPlayButtonState, setPlayerSubtitle,
    getCurrent, setCurrent, playIndex, waitForReady, windowRef,
    initialPlaylists = []
  }) {
    // Каждый плейлист — самостоятельная библиотека: трек принадлежит ровно
    // одному плейлисту, общего пула «Все треки» нет.
    let playlists = initialPlaylists;
    let activePlaylistId = null;
    // Импорт не должен запускаться повторно, пока первый ждёт своей очереди:
    // disabled кнопки для этого не годится, потому что renderPlaylists во время
    // импорта включает её по наличию плейлиста.
    let mediaImportBusy = false;
    const pendingPlaylistOrders = new Map();
    const pendingPlaylistDeletions = new Set();
    const pendingTrackRemovals = new Set();
    let libraryDragDepth = 0;
    // Порядок треков меняется перетаскиванием, как у вкладок браузера. Строки
    // перерисовываются целиком, поэтому обработчики висят на контейнере.
    let draggedTrackIndex = null;

    function activePlaylist() {
      return activePlaylistId ? playlists.find(item => item.id === activePlaylistId) || null : null;
    }

    function visibleTracks() {
      const playlist = activePlaylist();
      return playlist ? playlist.tracks : [];
    }

    // Единственное место, где кнопка импорта получает disabled/title: занятость
    // импорта важнее выбора плейлиста и не сбрасывается промежуточной перерисовкой.
    function updateAddFilesButton(playlist) {
      if (!addFilesButton) return;
      addFilesButton.disabled = mediaImportBusy || !playlist;
      addFilesButton.title = playlist ? t('importFiles') : t('importNeedsPlaylist');
    }

    // Полоса чипов, заголовок панели и кнопка переименования: всё, что зависит
    // от выбранного плейлиста, рисуется одним проходом. Удаление — только
    // крестиком чипа. Счётчик треков в UI не рисуется: ни в чипе, ни в тулбаре.
    function renderPlaylists() {
      const playlist = activePlaylist();
      if (libraryTitle) {
        // Заголовок панели постоянный: какой плейлист открыт, видно по активному
        // чипу. Пустые состояния («Выбери плейлист»/«Плейлистов нет») — в списке треков.
        libraryTitle.textContent = t('playlistsHeading');
      }
      if (renamePlaylistButton) renamePlaylistButton.hidden = !playlist;
      // Импорт возможен только в выбранный плейлист: цель действия должна быть явной.
      updateAddFilesButton(playlist);
      if (!playlistsBar) return;

      // Кнопка создания едет в конце строки, как «Новая вкладка» у вкладок
      // браузера: replaceChildren её снимает, поэтому renderPlaylists обязан
      // вернуть её на место — и в пустом состоянии тоже, где она остаётся одна.
      playlistsBar.replaceChildren();
      for (const item of playlists) {
        const chip = documentRef.createElement('div');
        chip.className = `playlist-chip${item.id === activePlaylistId ? ' active' : ''}`;
        chip.dataset.playlistChip = item.id;
        const selectButton = documentRef.createElement('button');
        selectButton.type = 'button';
        // Класс обязателен: без него кнопка получает системный фон кнопки от
        // Chromium, и имя плейлиста оказывается на системном прямоугольнике.
        selectButton.className = 'playlist-chip-select';
        selectButton.dataset.playlistSelect = item.id;
        selectButton.setAttribute('aria-pressed', String(item.id === activePlaylistId));
        // Только имя: бейдж со счётчиком треков в чипе не рисуется.
        selectButton.append(chipText(item.name, 'playlist-chip-name'));
        const removeButton = documentRef.createElement('button');
        removeButton.type = 'button';
        removeButton.className = 'playlist-chip-remove';
        removeButton.dataset.removePlaylist = item.id;
        removeButton.title = t('playlistDelete');
        removeButton.setAttribute('aria-label', t('playlistDelete'));
        // Крестик удаления чипа: путь несёт цвет текста и живую обводку сам —
        // тонкая линия на тёмном фоне выглядит светлее подписи.
        removeButton.insertAdjacentHTML('beforeend', '<svg viewBox="0 0 24 24" aria-hidden="true"><path stroke="currentColor" stroke-width="2.2" d="m7 7 10 10M17 7 7 17"/></svg>');
        chip.append(selectButton, removeButton);
        playlistsBar.appendChild(chip);
      }
      if (createPlaylistButton) playlistsBar.appendChild(createPlaylistButton);
    }

    function chipText(text, className) {
      const element = documentRef.createElement('span');
      element.className = className;
      element.textContent = text;
      return element;
    }

    function renderTracks() {
      const playlist = activePlaylist();
      const view = visibleTracks();
      const current = getCurrent();
      if (!view.length) {
        // Без плейлиста остаётся только заголовок: кнопка «+ Создать плейлист»
        // уже говорит, что делать, и вторая строка была шумом. Внутри пустого
        // плейлиста подсказка про импорт напротив полезна.
        // Без открытого плейлиста заголовок и список говорят одно и то же:
        // «Выбери плейлист», если они есть, и «Плейлистов нет» — если нет.
        const empty = playlist ? t('playlistEmpty') : (playlists.length ? t('selectPlaylist') : t('noPlaylists'));
        const hint = playlist ? t('emptyPlaylistHint') : '';
        list.innerHTML = `<div class="empty"><div class="empty-icon">♫</div><b>${escapeHtml(empty)}</b>` +
          (hint ? `<span>${escapeHtml(hint)}</span>` : '') + `</div>`;
        return;
      }
      list.innerHTML = view.map((track, index) => {
        const sourceLabel = !track.available
          ? t('fileMissing')
          : (track.extractedFromVideo ? t('extractedAudio') : t('libraryFile'));
        return `<div class="track ${index === current ? 'selected' : ''} ${track.available ? '' : 'missing'}" data-index="${index}" data-track-id="${escapeHtml(track.id)}" draggable="true">
          <span class="track-num">${String(index + 1).padStart(2, '0')}</span>
          <span class="track-title">${escapeHtml(track.name)}</span>
          <small>${escapeHtml(sourceLabel)}</small>
          <button class="track-remove" type="button" data-remove-track="${escapeHtml(track.id)}" title="${escapeHtml(t('removeFromLibrary'))}" aria-label="${escapeHtml(t('removeTrackAria', { name: track.name }))}">${escapeHtml(t('delete'))}</button>
        </div>`;
      }).join('');
    }

    function render() {
      renderPlaylists();
      renderTracks();
    }

    function selectPlaylist(playlistId) {
      const nextId = playlistId && playlists.some(item => item.id === playlistId) ? playlistId : null;
      // Клик по уже открытому виду — пустое действие: перерисовка чипа удалила
      // бы выделенный пользователем текст этого же чипа.
      if (nextId === activePlaylistId) return;
      // Играющий трек остаётся играющим: current пересчитывается по id в новом виде.
      const current = getCurrent();
      const playingId = current >= 0 ? visibleTracks()[current]?.id : null;
      activePlaylistId = nextId;
      setCurrent(playingId ? visibleTracks().findIndex(track => track.id === playingId) : -1);
      renderSection('library');
    }

    async function createPlaylistWithPrompt() {
      const name = await showAppPrompt({ titleKey: 'playlistCreateTitle' });
      if (!name) return null;
      try {
        const playlist = await bridge.createPlaylist(name);
        // Созданный плейлист открывается: он пуст и ждёт импорта.
        playlists.push(playlist);
        activePlaylistId = playlist.id;
        setCurrent(-1);
        renderSection('library');
        return playlist;
      } catch (error) {
        console.error('Unable to create the playlist:', error);
        await showAppAlert(() => t('playlistCreateFailed', { error: i18n.runtimeMessage(error.message || String(error)) }));
        return null;
      }
    }

    async function renameActivePlaylist() {
      const playlist = activePlaylist();
      if (!playlist) return;
      const name = await showAppPrompt({ titleKey: 'playlistRenameTitle', value: playlist.name });
      if (!name) return;
      try {
        const result = await bridge.renamePlaylist(playlist.id, name);
        playlist.name = result?.name || name;
        renderSection('library');
      } catch (error) {
        console.error('Unable to rename the playlist:', error);
        await showAppAlert(() => t('playlistRenameFailed', { error: i18n.runtimeMessage(error.message || String(error)) }));
      }
    }

    async function deletePlaylistById(playlistId) {
      const playlist = playlists.find(item => item.id === playlistId);
      if (!playlist) return;
      // Повторный клик по крестику не должен запускать второе удаление: его
      // отказ «плейлист не найден» выглядел бы как ошибка уже выполненной
      // операции.
      if (pendingPlaylistDeletions.has(playlistId)) return;
      pendingPlaylistDeletions.add(playlistId);
      try {
        const confirmed = await showAppDialog({
          confirm: true,
          titleKey: 'confirmDeletePlaylistTitle',
          message: () => t('confirmDeletePlaylist', { name: playlist.name, count: playlist.trackCount })
        });
        if (!confirmed) return;
        const result = await bridge.deletePlaylist(playlistId);
        if (!result?.removed) throw new Error(result?.message || t('playlistDeleteRejected'));
        playlists = playlists.filter(item => item.id !== playlistId);
        if (activePlaylistId === playlistId) {
          // Удалённая библиотека уносит свои треки: играть больше нечего.
          audio.pause();
          audio.removeAttribute('src');
          audio.load();
          setCurrent(-1);
          setPlayButtonState(false);
          if (trackName) trackName.textContent = t('playerNothing');
          setPlayerSubtitle('playerChoose');
          activePlaylistId = null;
        }
        renderSection('library');
      } catch (error) {
        console.error('Unable to delete the playlist:', error);
        await showAppAlert(() => t('playlistDeleteFailed', { error: i18n.runtimeMessage(error.message || String(error)) }));
      } finally {
        pendingPlaylistDeletions.delete(playlistId);
      }
    }

    async function runMediaImport(importAction, initialButtonKey) {
      if (mediaImportBusy) return;
      mediaImportBusy = true;
      addFilesButton.disabled = true;
      addFilesButton.textContent = t(initialButtonKey);

      const playlistId = activePlaylist()?.id || null;
      try {
        await (typeof waitForReady === 'function' ? waitForReady() : Promise.resolve());
        const result = await importAction(playlistId);
        const targetPlaylist = playlistId ? playlists.find(item => item.id === playlistId) : null;
        // Импорт всегда адресован плейлисту, выбранному в момент старта.
        for (const file of result.files || []) {
          targetPlaylist?.tracks.push({
            id: file.id,
            name: file.name,
            path: file.path,
            url: toFileUrl(file.path),
            extractedFromVideo: Boolean(file.extractedFromVideo),
            available: file.available !== false
          });
        }
        if (targetPlaylist) {
          targetPlaylist.trackCount = targetPlaylist.tracks.length;
        }
        renderSection('library');

        if (result.errors?.length) {
          await showAppAlert(() => `${t('importSomeFailed')}\n\n${result.errors.map(error => i18n.runtimeMessage(error)).join('\n')}`);
        }
      } catch (error) {
        console.error('File import failed:', error);
        await showAppAlert(() => t('importFailed', { error: i18n.runtimeMessage(error.message || String(error)) }));
      } finally {
        mediaImportBusy = false;
        addFilesButton.textContent = t('addFiles');
        // Прежний код безусловно включал кнопку: без плейлиста импорт оставался
        // доступен, а во время ожидания алерта его можно было запустить повторно.
        updateAddFilesButton(activePlaylist());
      }
    }

    async function restoreLibrary({ selectFirst = false } = {}) {
      try {
        // Плейлисты приходят вместе со своими треками: общего пула нет, каждый
        // трек принадлежит ровно одному плейлисту.
        const result = await bridge.loadPlaylists();
        // Порядок из базы может отличаться от показанного (например, после сбоя
        // записи перестановки). Играющий трек запоминается по id: индекс в старом
        // порядке после перезагрузки указывал бы на другой трек.
        const current = getCurrent();
        const playingId = current >= 0 ? visibleTracks()[current]?.id || null : null;
        playlists = (result.playlists || []).map(playlist => ({
          ...playlist,
          tracks: (playlist.tracks || []).map(track => ({ ...track, url: toFileUrl(track.path) })),
          trackCount: (playlist.tracks || []).length
        }));
        if (activePlaylistId && !playlists.some(playlist => playlist.id === activePlaylistId)) {
          activePlaylistId = null;
          setCurrent(-1);
        }
        // При запуске открываем первую библиотеку: иначе при видимых чипах панель
        // писала «Плейлистов нет» и нечего было играть.
        if (selectFirst && !activePlaylistId && playlists.length) {
          activePlaylistId = playlists[0].id;
          setCurrent(-1);
        }
        const reloadedPlaylist = activePlaylist();
        setCurrent(playingId && reloadedPlaylist
          ? reloadedPlaylist.tracks.findIndex(track => track.id === playingId)
          : -1);
        renderSection('library');
      } catch (error) {
        console.error('Unable to restore the playlists:', error);
        await showAppAlert(() => t('settingsLoadFailed', { error: i18n.runtimeMessage(error.message || String(error)) }));
      }
    }

    async function removeTrackById(trackId) {
      const playlist = activePlaylist();
      if (!playlist) return;
      const track = playlist.tracks.find(item => item.id === trackId);
      if (!track) return;
      // Двойной клик по «Удалить» порождал второй запрос, и его ответ «трек уже
      // отсутствует» показывался как ошибка уже успешного удаления.
      const removalKey = `${playlist.id}:${trackId}`;
      if (pendingTrackRemovals.has(removalKey)) return;
      pendingTrackRemovals.add(removalKey);
      try {
        const playingIdAtPrompt = getCurrent() >= 0 ? visibleTracks()[getCurrent()]?.id || null : null;
        const confirmed = await showAppDialog({
          confirm: true,
          message: () => t('confirmDelete', { name: track.name })
        });
        if (!confirmed) return;

        // current — индекс играющего трека. Пока идёт запись в базу, его могли
        // сменить (трек закончился, выбран другой), а параллельное удаление могло
        // сдвинуть массив, поэтому мало вычесть единицу из старого индекса.
        const current = getCurrent();
        const currentTrackId = current >= 0 ? visibleTracks()[current]?.id || null : null;
        const wasCurrent = currentTrackId === trackId;
        const playingIdToPreserve = currentTrackId && currentTrackId !== trackId ? currentTrackId : null;
        if (wasCurrent) {
          audio.pause();
          audio.removeAttribute('src');
          audio.load();
          setCurrent(-1);
          setPlayButtonState(false);
          if (trackName) trackName.textContent = t('playerNothing');
          setPlayerSubtitle('playerChoose');
        }

        try {
          const result = await bridge.removePlaylistTrack(playlist.id, trackId);
          if (!result?.removed) throw new Error(result?.message || t('removeTrackRejected'));
          // id берётся после ответа базы: к этому моменту другое удаление уже
          // пересчитало current, а выбор мог уйти на другой трек.
          const wasActivePlaylist = activePlaylistId === playlist.id;
          const playingIndex = wasActivePlaylist ? getCurrent() : -1;
          const playingId = playingIndex >= 0 ? visibleTracks()[playingIndex]?.id || null : null;
          const preservedPlayingId = playingId || (wasCurrent ? null : playingIdAtPrompt || playingIdToPreserve);
          playlist.tracks = playlist.tracks.filter(item => item.id !== trackId);
          playlist.trackCount = playlist.tracks.length;
          // An asynchronous response for an old playlist must not overwrite the
          // selection or redraw the playlist currently visible to the user.
          if (!wasActivePlaylist) return;
          setCurrent(preservedPlayingId
            ? playlist.tracks.findIndex(item => item.id === preservedPlayingId)
            : -1);
          renderSection('library');
        } catch (error) {
          console.error('Unable to remove the playlist track:', error);
          await showAppAlert(() => t('deleteTrackFailed', { error: i18n.runtimeMessage(error.message || String(error)) }));
          if (wasCurrent && activePlaylistId === playlist.id && typeof playIndex === 'function') {
            const index = playlist.tracks.findIndex(item => item.id === trackId);
            if (index >= 0) await playIndex(index);
          }
        }
      } finally {
        pendingTrackRemovals.delete(removalKey);
      }
    }

    function dragContainsFiles(event) {
      return Array.from(event.dataTransfer?.types || []).includes('Files');
    }

    function clearTrackDropMarks(except) {
      for (const row of list.querySelectorAll('.track.drop-before, .track.drop-after')) {
        if (row === except) continue;
        row.classList.remove('drop-before', 'drop-after');
      }
    }

    // Меняет порядок в модели, таблицах и в базе. Выбранный трек следует за собой:
    // иначе после перестановки играл бы другой трек. В виде плейлиста порядок
    // сохраняется в его составе, а не в библиотеке: сами треки не движутся.
    async function reorderTracks(from, to, placeAfter) {
      const view = visibleTracks();
      if (from === to || from < 0 || to < 0 || from >= view.length || to >= view.length) return;
      // Играющий трек не обязан быть переносимым: current считается по его id,
      // иначе перетаскивание любого другого трека переключало подсветку и
      // next/prev на перетащенную строку, пока звучит прежний трек.
      const current = getCurrent();
      const playingId = current >= 0 ? view[current]?.id || null : null;
      // Индекс цели ищется уже после удаления: если та была ниже перемещаемого,
      // удаление сдвинуло её на одну позицию вверх. Без этого трек, поднятый
      // вверх, вставал на целую строку выше места броска.
      const targetAfterRemoval = to < from ? to : to - 1;
      const insertAt = placeAfter ? targetAfterRemoval + 1 : targetAfterRemoval;
      const playlist = activePlaylist();
      if (!playlist) return;
      // Позиции видимого списка и playlist.tracks совпадают: оба упорядочены
      // одинаково, поэтому переносим массив треков плейлиста.
      const [moved] = playlist.tracks.splice(from, 1);
      playlist.tracks.splice(Math.max(0, insertAt), 0, moved);
      setCurrent(playingId
        ? visibleTracks().findIndex(track => track.id === playingId)
        : -1);
      renderTracks();
      const orderedIds = playlist.tracks.map(track => track.id);
      const previousOrder = pendingPlaylistOrders.get(playlist.id);
      const operation = (previousOrder?.operation || Promise.resolve()).catch(() => {}).then(async () => {
        const result = await bridge.reorderPlaylistTracks(playlist.id, orderedIds);
        if (!result?.ok) throw new Error(t('reorderTracksRejected'));
      });
      const pending = { order: orderedIds, operation };
      pendingPlaylistOrders.set(playlist.id, pending);
      try {
        await operation;
      } catch (error) {
        if (pendingPlaylistOrders.get(playlist.id) !== pending) return;
        pendingPlaylistOrders.delete(playlist.id);
        console.error('Unable to reorder tracks:', error);
        await showAppAlert(() => t('reorderTracksFailed', { error: i18n.runtimeMessage(error.message || String(error)) }));
        await restoreLibrary();
      } finally {
        if (pendingPlaylistOrders.get(playlist.id) === pending) pendingPlaylistOrders.delete(playlist.id);
      }
    }

    function bindEvents() {
      addFilesButton.addEventListener('click', () =>
        runMediaImport(playlistId => playlistId
          ? bridge.importPlaylistFiles(playlistId)
          : Promise.resolve({ files: [], errors: [t('importNeedsPlaylist')] }), 'chooseFiles')
      );

      if (typeof bridge.onImportProgress === 'function') {
        bridge.onImportProgress(progress => {
          if (mediaImportBusy) addFilesButton.textContent = t('processingFiles', progress);
        });
      }

      libraryPanel.addEventListener('dragenter', event => {
        if (!dragContainsFiles(event)) return;
        event.preventDefault();
        libraryDragDepth += 1;
        libraryPanel.classList.add('drag-over');
      });

      libraryPanel.addEventListener('dragover', event => {
        if (!dragContainsFiles(event)) return;
        event.preventDefault();
        event.dataTransfer.dropEffect = 'copy';
        libraryPanel.classList.add('drag-over');
      });

      libraryPanel.addEventListener('dragleave', event => {
        if (!dragContainsFiles(event)) return;
        event.preventDefault();
        // Уход решается по relatedTarget, а не счётчиком глубины: при переносе
        // между дочерними элементами счётчик расходился, а при сбросе файла за
        // пределами окна dragend не доходил до нашего обработчика вовсе —
        // оверлей «Отпустите файлы» оставался висеть до следующего dragenter.
        if (event.relatedTarget && libraryPanel.contains(event.relatedTarget)) return;
        libraryDragDepth = 0;
        libraryPanel.classList.remove('drag-over');
      });

      libraryPanel.addEventListener('drop', event => {
        if (!dragContainsFiles(event)) return;
        event.preventDefault();
        event.stopPropagation();
        libraryDragDepth = 0;
        libraryPanel.classList.remove('drag-over');
        const droppedFiles = Array.from(event.dataTransfer.files || []);
        if (!droppedFiles.length) return;
        // Брошенные файлы попадают в выбранный плейлист: без цели их некуда деть.
        runMediaImport(playlistId => playlistId
          ? bridge.importDroppedPlaylistFiles(playlistId, droppedFiles)
          : Promise.resolve({ files: [], errors: [t('importNeedsPlaylist')] }), 'importingFiles');
      });

      if (windowRef && typeof windowRef.addEventListener === 'function') {
        windowRef.addEventListener('dragend', () => {
          libraryDragDepth = 0;
          libraryPanel.classList.remove('drag-over');
        });
      }

      list.addEventListener('click', event => {
        const removeButton = event.target.closest('[data-remove-track]');
        if (removeButton) {
          event.preventDefault();
          event.stopPropagation();
          removeTrackById(removeButton.dataset.removeTrack);
          return;
        }
        const row = event.target.closest('.track');
        if (row && typeof playIndex === 'function') playIndex(Number(row.dataset.index));
      });

      // Плейлисты: чипы, кнопки панели и меню состава.
      playlistsBar.addEventListener('click', event => {
        const removeButton = event.target.closest('[data-remove-playlist]');
        if (removeButton) {
          event.preventDefault();
          event.stopPropagation();
          deletePlaylistById(removeButton.dataset.removePlaylist);
          return;
        }
        const selectButton = event.target.closest('[data-playlist-select]');
        if (selectButton) {
          selectPlaylist(selectButton.dataset.playlistSelect);
        }
      });

      createPlaylistButton.addEventListener('click', () => createPlaylistWithPrompt());
      renamePlaylistButton.addEventListener('click', renameActivePlaylist);

      list.addEventListener('dragstart', event => {
        const row = event.target.closest('.track');
        if (!row || dragContainsFiles(event)) return;
        draggedTrackIndex = Number(row.dataset.index);
        row.classList.add('dragging');
        event.dataTransfer.effectAllowed = 'move';
        event.dataTransfer.setData('text/plain', String(draggedTrackIndex));
      });

      list.addEventListener('dragover', event => {
        const row = event.target.closest('.track');
        if (!row || draggedTrackIndex === null) return;
        event.preventDefault();
        event.dataTransfer.dropEffect = 'move';
        const target = Number(row.dataset.index);
        if (target === draggedTrackIndex) return;
        const rect = row.getBoundingClientRect();
        const after = event.clientY > rect.top + rect.height / 2;
        clearTrackDropMarks(row);
        row.classList.toggle('drop-before', !after);
        row.classList.toggle('drop-after', after);
      });

      list.addEventListener('dragleave', event => {
        // Уход курсора на кнопку удаления — не уход со строки.
        if (event.relatedTarget && event.target.closest('.track')?.contains(event.relatedTarget)) return;
        clearTrackDropMarks(null);
      });

      list.addEventListener('drop', event => {
        const row = event.target.closest('.track');
        clearTrackDropMarks(null);
        if (!row || draggedTrackIndex === null) return;
        event.preventDefault();
        const target = Number(row.dataset.index);
        if (target === draggedTrackIndex) return;
        const rect = row.getBoundingClientRect();
        const placeAfter = event.clientY > rect.top + rect.height / 2;
        reorderTracks(draggedTrackIndex, target, placeAfter);
      });

      list.addEventListener('dragend', () => {
        for (const row of list.querySelectorAll('.track.dragging')) row.classList.remove('dragging');
        clearTrackDropMarks(null);
        draggedTrackIndex = null;
      });
    }

    return {
      activePlaylist,
      visibleTracks,
      renderPlaylists,
      renderTracks,
      render,
      updateAddFilesButton,
      selectPlaylist,
      createPlaylistWithPrompt,
      renameActivePlaylist,
      deletePlaylistById,
      restoreLibrary,
      removeTrackById,
      reorderTracks,
      runMediaImport,
      bindEvents,
      get playlists() { return playlists; },
      get activePlaylistId() { return activePlaylistId; },
      get draggedTrackIndex() { return draggedTrackIndex; },
      get libraryDragDepth() { return libraryDragDepth; }
    };
  }

  return { createLibrary };
});
