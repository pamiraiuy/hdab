// Плеер локальной библиотеки: воспроизведение, очередь, режимы и перемотка.
// Модуль не знает, откуда берётся список треков и как рисуется таблица:
// зависимости приходят из renderer.js, а индекс играющего трека (current)
// остаётся в renderer.js — его читают библиотека и перетаскивание.
// Кроме того: глобальные горячие клавиши (Space, ←/→) и Media Session
// для медиаклавиш ОС.
// Громкость намеренно настраивается колесом мыши — ↑/↓ не задействованы.
(function () {
  'use strict';

  function createPlayer({
    audio, playBtn, controls, t,
    fmt, nextTrackIndex, prevTrackIndex,
    visibleTracks, renderTracks,
    setPlayButtonState, setPlayerSubtitle,
    getCurrent, setCurrent,
    documentRef
  }) {
    // Генерация play-запроса: быстрый двойной клик (или spam prev/next)
    // порождает два playIndex подряд, и установка нового audio.src обрывает
    // play() первого с AbortError. Без токена catch устаревшего запроса
    // исполнялся бы уже после свежего и затирал корректную кнопку/подзаголовок
    // ложной ошибкой.
    let playRequestToken = 0;
    // Режимы очереди: shuffle выбирает случайный трек, отличный от текущего;
    // repeat: 'off' — остановиться в конце, 'all' — сначала списка, 'one' —
    // повтор текущего трека (для кнопки «дальше» ведёт себя как 'off').
    let shuffleEnabled = false;
    let repeatMode = 'off';

    function coreApi() {
      return (typeof window !== 'undefined' && window.hdabRendererCore) || null;
    }

    // Media Session: медиаклавиши ОС и «сейчас играет» в системном микшере.
    // В песочнице тестов navigator может отсутствовать — все обращения
    // защищены проверками typeof/наличия полей.
    function mediaSessionApi() {
      return (typeof navigator !== 'undefined' && navigator.mediaSession) || null;
    }
    function updateMediaMetadata(name) {
      const session = mediaSessionApi();
      if (!session) return;
      try {
        if (typeof MediaMetadata === 'function') {
          session.metadata = new MediaMetadata({ title: String(name || '') });
        }
      } catch (error) {
        console.error('Unable to update media session metadata:', error);
      }
    }
    function reportPlaybackState(playing) {
      const session = mediaSessionApi();
      if (!session) return;
      session.playbackState = playing ? 'playing' : 'paused';
    }
    function reportPositionState() {
      const session = mediaSessionApi();
      if (!session || typeof session.setPositionState !== 'function') return;
      if (!Number.isFinite(audio.duration) || audio.duration <= 0) return;
      if (!Number.isFinite(audio.currentTime)) return;
      try {
        session.setPositionState({
          duration: audio.duration,
          position: audio.currentTime,
          playbackRate: 1
        });
      } catch {
        // Позиция — косметика системного оверлея; падать из-за неё нельзя.
      }
    }
    function bindMediaSessionActions() {
      const session = mediaSessionApi();
      if (!session || typeof session.setActionHandler !== 'function') return;
      const seekOffset = details => {
        const value = Number(details?.seekOffset);
        return Number.isFinite(value) && value > 0 ? value : 10;
      };
      const handlers = {
        play: () => { if (audio.paused) togglePlayback(); },
        pause: () => {
          if (!audio.paused) {
            audio.pause();
            setPlayButtonState(false);
            reportPlaybackState(false);
          }
        },
        stop: () => {
          audio.pause();
          if (Number.isFinite(audio.duration)) audio.currentTime = 0;
          setPlayButtonState(false);
          reportPlaybackState(false);
        },
        nexttrack: () => goToNext(),
        previoustrack: () => goToPrevious(),
        seekbackward: details => seekBy(-seekOffset(details)),
        seekforward: details => seekBy(seekOffset(details)),
        seekto: details => {
          const value = Number(details?.seekTime);
          if (Number.isFinite(value) && Number.isFinite(audio.duration) && audio.duration > 0) {
            audio.currentTime = Math.min(Math.max(0, value), audio.duration);
          }
        }
      };
      for (const [action, handler] of Object.entries(handlers)) {
        try {
          session.setActionHandler(action, handler);
        } catch (error) {
          console.error(`Unable to register the media session action "${action}":`, error);
        }
      }
    }

    async function playIndex(index) {
      const view = visibleTracks();
      if (index < 0 || index >= view.length) return;
      if (view[index].available === false) {
        setPlayerSubtitle('fileMoved');
        return;
      }
      const token = ++playRequestToken;
      setCurrent(index);
      audio.src = view[index].url;
      controls.trackName.textContent = view[index].name;
      updateMediaMetadata(view[index].name);
      setPlayerSubtitle(view[index].extractedFromVideo ? 'audioExtractedSubtitle' : 'libraryAudioSubtitle');
      renderTracks();
      try {
        await audio.play();
        // К этому моменту мог стартовать более свежий запрос: он владеет UI.
        if (token !== playRequestToken) return;
        setPlayButtonState(true);
        reportPlaybackState(true);
      } catch (error) {
        // AbortError от обрыва новым src — не ошибка пользователя: свежий
        // запрос уже рисует своё состояние, трогать UI не надо.
        if (token !== playRequestToken) return;
        setPlayButtonState(false);
        reportPlaybackState(false);
        setPlayerSubtitle(error?.name === 'NotSupportedError' ? 'noSupportedAudio' : 'playbackFailed');
        console.error(`Unable to play ${view[index].name}:`, error);
      }
    }

    // единая точка входа для кнопки, пробела и медиаклавиши
    async function togglePlayback() {
      if (getCurrent() < 0 && visibleTracks().length) return playIndex(0);
      if (audio.paused) {
        try {
          await audio.play();
          setPlayButtonState(true);
          reportPlaybackState(true);
        } catch (error) {
          // AbortError — play() оборван параллельным playIndex (новый src):
          // UI уже владеет свежий запрос, ложный resumeFailed не нужен.
          if (error?.name === 'AbortError') return;
          setPlayButtonState(false);
          reportPlaybackState(false);
          setPlayerSubtitle('resumeFailed');
          console.error('Unable to resume local playback:', error);
        }
      } else {
        audio.pause();
        setPlayButtonState(false);
        reportPlaybackState(false);
      }
    }

    function goToPrevious() {
      const view = visibleTracks();
      const next = prevTrackIndex(getCurrent(), view.length, repeatMode);
      if (next >= 0) playIndex(next);
    }

    function goToNext() {
      const view = visibleTracks();
      const next = nextPlayableIndex(view);
      if (next >= 0) playIndex(next);
    }

    // Перемотка горячими клавишами и медиаклавишами: позиция прижимается
    // к диапазону трека; подпись времени обновит timeupdate.
    function seekBy(seconds) {
      if (!Number.isFinite(audio.duration) || audio.duration <= 0) return;
      if (!Number.isFinite(seconds)) return;
      audio.currentTime = Math.min(Math.max(0, audio.currentTime + seconds), audio.duration);
    }

    function nextPlayableIndex(view) {
      const current = getCurrent();
      const indices = [];
      for (let index = 0; index < view.length; index++) {
        if (view[index].available !== false || index === current) indices.push(index);
      }
      const position = indices.indexOf(current);
      if (position >= 0 && view[current].available === false) {
        indices.splice(position, 1);
        if (shuffleEnabled) return indices[Math.floor(Math.random() * indices.length)] ?? -1;
        return indices[position] ?? (repeatMode === 'all' ? indices[0] : -1) ?? -1;
      }
      const next = nextTrackIndex(position, indices.length, { shuffle: shuffleEnabled, repeat: repeatMode });
      return indices[next] ?? -1;
    }

    // Кнопки режима очереди: shuffle — «следовать случайно», repeat
    // переключается по кругу: выкл → весь плейлист → текущий трек → выкл.
    function updateModeButtons() {
      controls.shuffle.classList.toggle('active', shuffleEnabled);
      controls.shuffle.setAttribute('aria-pressed', String(shuffleEnabled));
      controls.repeat.classList.toggle('active', repeatMode !== 'off');
      controls.repeat.setAttribute('aria-pressed', String(repeatMode !== 'off'));
      controls.repeatBadge.hidden = repeatMode !== 'one';
      const repeatKey = repeatMode === 'off' ? 'repeat' : repeatMode === 'all' ? 'repeatAll' : 'repeatOne';
      const label = t(repeatKey);
      controls.repeat.title = label;
      controls.repeat.setAttribute('aria-label', label);
    }

    // Глобальные горячие клавиши: Space — play/pause, ←/→ — ±5 секунд,
    // Shift+←/→ — ±30 секунд, Ctrl+←/→ — предыдущий/следующий трек.
    // ↑/↓ намеренно не задействованы: громкость крутится колесом мыши.
    function onDocumentKeydown(event) {
      if (event.defaultPrevented) return;
      // В диалогах своя клавиатурная фокусировка (Enter, Tab): ключи не краём.
      const target = event.target;
      if (target && typeof target.closest === 'function' && target.closest('dialog[open]')) return;
      const core = coreApi();
      const resolved = core && typeof core.resolvePlaybackShortcut === 'function'
        ? core.resolvePlaybackShortcut(event)
        : null;
      if (!resolved) return;
      event.preventDefault();
      if (resolved.action === 'toggle') togglePlayback();
      else if (resolved.action === 'seek') seekBy(resolved.seconds);
      else if (resolved.action === 'prev') goToPrevious();
      else if (resolved.action === 'next') goToNext();
    }

    function bindEvents() {
      playBtn.addEventListener('click', togglePlayback);

      controls.prev.addEventListener('click', goToPrevious);
      controls.next.addEventListener('click', goToNext);

      controls.shuffle.addEventListener('click', () => {
        shuffleEnabled = !shuffleEnabled;
        updateModeButtons();
      });

      controls.repeat.addEventListener('click', () => {
        repeatMode = repeatMode === 'off' ? 'all' : repeatMode === 'all' ? 'one' : 'off';
        updateModeButtons();
      });

      if (documentRef && typeof documentRef.addEventListener === 'function') {
        documentRef.addEventListener('keydown', onDocumentKeydown);
      }

      bindMediaSessionActions();

      audio.addEventListener('ended', () => {
        const view = visibleTracks();
        const current = getCurrent();
        // Повтор одного трека: перемотка в начало без смены источника.
        if (repeatMode === 'one' && current >= 0 && current < view.length) {
          const token = ++playRequestToken;
          audio.currentTime = 0;
          audio.play().catch(error => {
            if (token !== playRequestToken || error?.name === 'AbortError') return;
            setPlayButtonState(false);
            console.error('Unable to repeat the current track:', error);
          });
          return;
        }
        const next = nextPlayableIndex(view);
        if (next >= 0) playIndex(next);
        else {
          setPlayButtonState(false);
          reportPlaybackState(false);
        }
      });

      audio.addEventListener('timeupdate', () => {
        controls.currentTime.textContent = fmt(audio.currentTime);
        controls.duration.textContent = fmt(audio.duration);
        controls.seek.value = audio.duration ? audio.currentTime / audio.duration * 1000 : 0;
        reportPositionState();
      });

      controls.seek.addEventListener('input', event => {
        if (audio.duration) audio.currentTime = audio.duration * event.target.value / 1000;
      });
    }

    return {
      playIndex,
      nextPlayableIndex,
      updateModeButtons,
      bindEvents,
      get shuffleEnabled() { return shuffleEnabled; },
      get repeatMode() { return repeatMode; }
    };
  }

  window.hdabRendererPlayer = { createPlayer };
})();