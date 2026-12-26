import { createClient } from 'https://cdn.jsdelivr.net/npm/@supabase/supabase-js/+esm';
import { SUPABASE_URL, SUPABASE_ANON_KEY } from './config.js';

const root = document.getElementById('app');
const CONFIG_READY = /^https:\/\//.test(SUPABASE_URL) && !SUPABASE_URL.includes('ВСТАВЬТЕ') && SUPABASE_ANON_KEY.length > 30 && !SUPABASE_ANON_KEY.includes('ВСТАВЬТЕ');

let screenClient = null;
let playerClient = null;
let activeChannel = null;
let activeChannelClient = null;
let refreshSequence = 0;
let answerSaveTimer = null;
let answerIdleTimer = null;
let voteSaveTimer = null;

const ctx = {
  mode: 'home',
  client: null,
  code: '',
  roomId: '',
  public: null,
  personal: null,
  busy: false,
  message: '',
  messageType: 'error',
  connected: false,
  selectedQuestionIndex: null,
  selectedBestAnswerId: null,
  voteDraft: null,
  voteDraftDirty: false,
  formNames: ['', '', ''],
  formCount: 3,
};

const ERROR_TEXT = {
  room_not_found: 'Комната не найдена. Проверьте код.',
  game_already_started: 'Игра уже началась. Новые участники больше не могут подключиться.',
  player_not_found: 'Такого участника нет в списке комнаты.',
  seat_already_claimed: 'Этот участник уже подключен с другого устройства.',
  one_seat_per_device: 'С одного устройства нельзя подключить двух участников.',
  screen_device_cannot_join: 'Публичный экран не может играть. Подключайтесь к QR-коду со смартфона.',
  player_not_joined: 'Сначала подключитесь к игре под своим именем.',
  player_count_out_of_range: 'Количество участников должно быть от 3 до 12.',
  empty_player_name: 'Заполните все имена участников.',
  duplicate_player_name: 'Имена участников должны быть уникальными.',
  only_first_player_can_start: 'Начать игру может первый участник из списка.',
  not_all_players_joined: 'Дождитесь подключения всех участников.',
  wrong_game_phase: 'Это действие сейчас недоступно. Состояние игры уже изменилось.',
  judge_only_action: 'Это действие доступно только судье текущего раунда.',
  player_only_action: 'Судья не участвует в этом этапе.',
  invalid_question_choice: 'Выберите один из трех вопросов текущей карточки.',
  duplicate_answer: 'Такой ответ уже отправлен другим игроком. Измените формулировку.',
  invalid_answer_choice: 'Выбранный ответ больше недоступен.',
  vote_already_confirmed: 'Ваш голос уже подтвержден и не может быть изменен.',
  two_chips_required: 'Для подтверждения нужно распределить ровно две фишки.',
  invalid_vote: 'Проверьте распределение фишек.',
  votes_not_complete: 'Еще не все участники проголосовали.',
  cards_exhausted: 'Карточки закончились. Для продолжения нужна дополнительная база вопросов.',
  unknown_action: 'Неизвестное действие игры.',
};

function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, (char) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  })[char]);
}

function makeClient(storageKey) {
  return createClient(SUPABASE_URL, SUPABASE_ANON_KEY, {
    auth: {
      storageKey,
      persistSession: true,
      autoRefreshToken: true,
      detectSessionInUrl: false,
    },
  });
}

async function ensureSession(client) {
  const { data: sessionData, error: sessionError } = await client.auth.getSession();
  if (sessionError) throw new Error('Не удалось проверить сессию. Обновите страницу.');
  if (sessionData.session) return sessionData.session;
  const { data, error } = await client.auth.signInAnonymously();
  if (error || !data.session) throw new Error('Не удалось создать анонимную сессию. Проверьте настройки Anonymous Sign-ins в Supabase.');
  return data.session;
}

async function invoke(client, action, payload = {}) {
  await ensureSession(client);
  const { data, error } = await client.functions.invoke('game', {
    body: { action, payload },
  });
  if (error) {
    let detail = '';
    try {
      const body = await error.context?.json?.();
      detail = body?.message || '';
    } catch { /* Response body may already be consumed. */ }
    throw new Error(detail || 'Не удалось связаться с сервером игры. Проверьте интернет и настройки Supabase.');
  }
  if (!data?.ok) {
    const code = data?.error || '';
    throw new Error(data?.message || ERROR_TEXT[code] || 'Не удалось выполнить действие. Попробуйте еще раз.');
  }
  return data;
}

function setNotice(message, type = 'error') {
  ctx.message = message;
  ctx.messageType = type;
  render();
}

function clearNotice() {
  ctx.message = '';
}

function noticeHtml() {
  if (!ctx.message) return '';
  return `<div class="notice ${ctx.messageType === 'success' ? 'success' : ''}" role="alert">${escapeHtml(ctx.message)}</div>`;
}

function connectionHtml() {
  if (ctx.mode === 'home' || ctx.mode === 'join') return '';
  return `<div class="status-line"><span class="dot ${ctx.connected ? '' : 'offline'}"></span>${ctx.connected ? 'Связь с игрой установлена' : 'Нет связи с сервером. Пытаемся восстановить подключение…'}</div>`;
}

function currentUrlFor(code, key) {
  const url = new URL(window.location.href);
  url.search = '';
  url.hash = '';
  url.searchParams.set(key, code);
  return url.toString();
}

function setAddress(key, code) {
  const url = new URL(window.location.href);
  url.search = '';
  url.hash = '';
  url.searchParams.set(key, code);
  window.history.replaceState({}, '', url.toString());
}

function setActiveCode(mode, code) {
  if (mode === 'screen') {
    localStorage.setItem('dauScreenCode', code);
    localStorage.removeItem('dauPlayerCode');
  } else {
    localStorage.setItem('dauPlayerCode', code);
    localStorage.removeItem('dauScreenCode');
  }
}

function clearActiveCode() {
  localStorage.removeItem('dauScreenCode');
  localStorage.removeItem('dauPlayerCode');
  if (activeChannel) {
    try { (activeChannelClient || ctx.client || screenClient)?.removeChannel(activeChannel); } catch { /* ignore */ }
    activeChannel = null;
    activeChannelClient = null;
  }
  ctx.mode = 'home';
  ctx.client = null;
  ctx.code = '';
  ctx.roomId = '';
  ctx.public = null;
  ctx.personal = null;
  ctx.message = '';
  ctx.voteDraft = null;
  ctx.voteDraftDirty = false;
  ctx.selectedQuestionIndex = null;
  ctx.selectedBestAnswerId = null;
  const url = new URL(window.location.href);
  url.search = '';
  window.history.replaceState({}, '', url.toString());
  render();
}

function renderHome() {
  const names = Array.from({ length: ctx.formCount }, (_, index) => {
    const name = ctx.formNames[index] ?? '';
    return `<div class="field"><label for="player-name-${index}">Участник ${index + 1}</label><input id="player-name-${index}" name="playerName" maxlength="32" autocomplete="off" placeholder="Имя игрока ${index + 1}" value="${escapeHtml(name)}" required></div>`;
  }).join('');
  const countOptions = Array.from({ length: 10 }, (_, index) => {
    const count = index + 3;
    const suffix = count <= 4 ? 'участника' : 'участников';
    return `<option value="${count}" ${count === ctx.formCount ? 'selected' : ''}>${count} ${suffix}</option>`;
  }).join('');

  root.innerHTML = `
    <main class="home-layout">
      <section class="home-copy">
        <div class="wordmark">ДАУ</div>
        <div class="eyebrow">Разговорная игра для компании</div>
        <h1>У каждого есть мнение. Но чей ответ выберут?</h1>
        <p>Спорьте, угадывайте, распределяйте фишки и проверяйте, насколько хорошо вы чувствуете ход мыслей друг друга.</p>
        <div class="feature-pills">
          <span class="feature-pill">3–12 участников</span>
          <span class="feature-pill">12 раундов</span>
          <span class="feature-pill">Один общий экран</span>
          <span class="feature-pill">Смартфон у каждого</span>
        </div>
      </section>
      <section>
        ${noticeHtml()}
        <div class="panel">
          <div class="eyebrow">Новая партия</div>
          <h2>Создать комнату</h2>
          <p class="muted">Создайте комнату на ноутбуке, затем подключите смартфоны по QR-коду.</p>
          <form id="create-form" class="form-grid">
            <div class="field">
              <label for="player-count">Количество участников</label>
              <select id="player-count" name="count">${countOptions}</select>
            </div>
            <div class="names-grid">${names}</div>
            <button class="btn full" type="submit" ${ctx.busy ? 'disabled' : ''}>Создать игру</button>
          </form>
        </div>
        <div class="panel">
          <div class="eyebrow">Уже есть комната?</div>
          <h2>Подключиться к игре</h2>
          <form id="home-join-form" class="form-grid">
            <div class="field"><label for="room-code-home">Код комнаты</label><input id="room-code-home" name="code" maxlength="8" placeholder="Например, A1B2C3D4" autocomplete="off" required></div>
            <button class="btn secondary full" type="submit" ${ctx.busy ? 'disabled' : ''}>Найти комнату</button>
          </form>
          <p class="tiny" style="margin:12px 0 0">Для игроков используйте смартфон. На ноутбуке откройте публичный экран.</p>
        </div>
      </section>
    </main>`;
}

function screenPlayerRows(players, statuses = false) {
  return `<div class="player-list">${(players || []).map((player) => {
    let state = player.joined ? 'Подключен' : 'Ожидаем';
    if (statuses && player.answerStatus) {
      state = ({ typing: 'Пишет', submitted: 'Ответ отправлен', not_answered: 'Не ответил' })[player.answerStatus] || state;
    }
    const joined = player.joined || player.answerStatus === 'submitted';
    return `<div class="player-row"><span class="player-name">${escapeHtml(player.name)}</span><span class="player-state ${joined ? 'joined' : ''}">${escapeHtml(state)}</span></div>`;
  }).join('')}</div>`;
}

function scoreboardHtml(scoreboard, compact = false) {
  if (!scoreboard?.length) return '<p class="muted">Результаты появятся после первого раунда.</p>';
  return `<div class="score-list">${scoreboard.map((row) => `
    <div class="score-row">
      <div class="score-rank">${row.rank}.</div>
      <div><strong>${escapeHtml(row.name)}</strong>${compact ? '' : `<div class="tiny">${row.rank === 1 ? 'Лидер' : 'Место в таблице'}</div>`}</div>
      <div class="score-points">${row.score}</div>
    </div>`).join('')}</div>`;
}

function renderAnswerCards(answers, highlightId = null) {
  if (!answers?.length) return '<div class="empty-state"><div class="big-icon">✦</div><p class="muted">Ответов пока нет.</p></div>';
  return `<div class="answer-grid">${answers.map((answer, index) => `
    <article class="answer-card ${answer.id === highlightId ? 'selected' : ''}">
      <div class="answer-index">ОТВЕТ ${index + 1}</div>
      <div>${escapeHtml(answer.text)}</div>
      ${answer.authorName ? `<div class="tiny" style="margin-top:12px">Автор: ${escapeHtml(answer.authorName)}</div>` : ''}
    </article>`).join('')}</div>`;
}

function renderResultDetails(results, large = false) {
  if (!results) return '';
  if (results.noAnswers) {
    return `<div class="judge-panel"><h3>В этом раунде нет ответов</h3><p class="muted" style="margin:0">Голосование не проводилось. Очки за раунд не начислены.</p></div>`;
  }
  const chosen = (results.answers || []).find((answer) => answer.id === results.chosenAnswerId);
  const totals = {};
  (results.votes || []).forEach((vote) => (vote.allocations || []).forEach((allocation) => {
    totals[allocation.answerId] = (totals[allocation.answerId] || 0) + Number(allocation.count || 0);
  }));
  const votesHtml = (results.votes || []).map((vote) => {
    const allocationText = (vote.allocations || []).map((allocation) => {
      const answer = (results.answers || []).find((item) => item.id === allocation.answerId);
      if (!answer) return '';
      return `<span class="token">${allocation.count} фиш. – ${escapeHtml(answer.text.slice(0, 68))}${answer.text.length > 68 ? '…' : ''}</span>`;
    }).join('');
    return `<div class="vote-person"><strong>${escapeHtml(vote.name)}</strong><div class="token-line">${allocationText || '<span class="tiny">Нет распределения</span>'}</div></div>`;
  }).join('');
  const countsHtml = (results.answers || []).map((answer) => `
    <div class="player-row"><span>${escapeHtml(answer.text)}</span><strong class="token-count">${totals[answer.id] || 0}</strong></div>`).join('');
  const pointsHtml = (results.points || []).map((point) => `
    <div class="player-row"><span>${escapeHtml(point.name)}</span><strong>+${point.points}</strong></div>`).join('');
  return `
    <div class="judge-panel">
      <div class="eyebrow">Выбор судьи</div>
      <h3>${chosen ? escapeHtml(chosen.text) : 'Ответ не выбран'}</h3>
      ${chosen ? `<p style="margin:0;color:var(--green)">Автор: <strong>${escapeHtml(chosen.authorName)}</strong></p>` : ''}
    </div>
    <div class="divider"></div>
    <h3>Фишки на ответах</h3>
    <div class="player-list">${countsHtml}</div>
    <div class="divider"></div>
    <h3>Как голосовали</h3>
    <div class="result-votes">${votesHtml}</div>
    <div class="divider"></div>
    <h3>Очки за раунд</h3>
    <div class="player-list">${pointsHtml}</div>`;
}

function renderScreenStage(pub) {
  const roundMeta = `<div class="round-meta"><span class="round-badge">Раунд ${pub.roundNumber} из 12</span><span class="round-badge">Судья: ${escapeHtml(pub.judgeName || '—')}</span></div>`;
  switch (pub.phase) {
    case 'choose_question':
      return `<div class="stage-card"><div class="round-kicker">Раунд ${pub.roundNumber} / 12</div><h1>Судья выбирает вопрос</h1><p class="stage-lead">${escapeHtml(pub.judgeName)} изучает свою карточку на смартфоне.</p><div class="waiting-orbit"></div></div>`;
    case 'collecting':
      return `<div class="stage-card">${roundMeta}<div class="eyebrow">Вопрос раунда</div><div class="question-display">${escapeHtml(pub.question)}</div><div class="divider"></div><h3>Статус ответов</h3>${screenPlayerRows((pub.players || []).filter((p) => p.name !== pub.judgeName), true)}</div>`;
    case 'judge_pick':
      return `<div class="stage-card">${roundMeta}<div class="eyebrow">Вопрос раунда</div><h2>${escapeHtml(pub.question)}</h2><div class="divider"></div><h3>Анонимные ответы</h3>${renderAnswerCards(pub.answers)}</div>`;
    case 'no_answers':
      return `<div class="stage-card">${roundMeta}<h1>Никто не ответил</h1><p class="stage-lead">Все ответы пустые или не были отправлены. Судья завершит раунд без голосования.</p></div>`;
    case 'voting':
      return `<div class="stage-card">${roundMeta}<div class="eyebrow">Вопрос раунда</div><h2>${escapeHtml(pub.question)}</h2><div class="divider"></div><h3>Выберите два жетона за лучший ответ</h3>${renderAnswerCards(pub.answers)}<div class="judge-panel"><div class="token-count">${pub.voteProgress?.confirmed || 0} / ${pub.voteProgress?.needed || 0}</div><p class="muted" style="margin:4px 0 0">Участников подтвердили голосование</p></div></div>`;
    case 'results':
      return `<div class="stage-card">${roundMeta}<div class="eyebrow">Итоги раунда</div><h1>Время раскрыть карты</h1>${renderResultDetails(pub.results)}<div class="divider"></div><h3>Общий счет</h3>${scoreboardHtml(pub.scoreboard, true)}</div>`;
    case 'finished':
      return `<div class="stage-card"><div class="eyebrow">Партия завершена</div><h1>Игра окончена</h1><p class="stage-lead">12 раундов позади. Вот итоговая таблица.</p>${scoreboardHtml(pub.scoreboard)}<p class="tiny" style="margin-top:22px">Победитель определяется по наибольшему количеству очков. При равенстве места делятся.</p></div>`;
    default:
      return `<div class="stage-card"><h2>Подготавливаем раунд</h2><div class="waiting-orbit"></div></div>`;
  }
}

function renderScreen() {
  const pub = ctx.public || {};
  let body = '';
  if (pub.phase === 'lobby') {
    const joinUrl = currentUrlFor(ctx.code, 'room');
    body = `
      <div class="screen-grid">
        <section class="stage-card">
          <div class="eyebrow">Комната создана</div>
          <h1 class="stage-title">Подключайтесь к игре</h1>
          <p class="stage-lead">Участники сканируют QR-код камерой смартфона или открывают ссылку и вводят свое имя.</p>
          <div class="qr-wrap">
            <div class="qr-frame"><canvas id="join-qr" width="180" height="180"></canvas></div>
            <div class="room-code">${escapeHtml(ctx.code)}</div>
            <div class="join-url">${escapeHtml(joinUrl)}</div>
          </div>
        </section>
        <section class="stage-card">
          <div class="eyebrow">Участники</div>
          <h2>${(pub.players || []).filter((player) => player.joined).length} из ${pub.playerCount} подключились</h2>
          ${screenPlayerRows(pub.players)}
          <div class="divider"></div>
          <div class="status-line"><span class="dot"></span>Игра начнется, когда все подключатся и первый судья запустит ее со смартфона.</div>
        </section>
      </div>`;
  } else {
    body = renderScreenStage(pub);
  }
  root.innerHTML = `
    <main class="screen-shell">
      <header class="screen-header"><div class="wordmark">ДАУ</div><div>${connectionHtml()}</div></header>
      ${noticeHtml()}
      ${body}
      ${pub.phase === 'finished' ? `<div class="screen-footer"><span>Спасибо за игру!</span><button class="btn secondary small" data-action="new-game">Создать новую игру</button></div>` : `<div class="screen-footer"><span>Публичный экран – только для отображения игры</span><span>Все действия выполняются со смартфонов</span></div>`}
    </main>`;
  if (pub.phase === 'lobby') {
    const canvas = document.getElementById('join-qr');
    if (canvas && window.QRCode?.toCanvas) {
      window.QRCode.toCanvas(canvas, currentUrlFor(ctx.code, 'room'), { width: 180, margin: 1, color: { dark: '#172A25', light: '#F1E8D5' } }, () => {});
    } else if (canvas) {
      const context = canvas.getContext('2d');
      context.fillStyle = '#172A25'; context.fillRect(0, 0, 180, 180);
      context.fillStyle = '#F1E8D5'; context.font = '14px Onest'; context.textAlign = 'center';
      context.fillText('Откройте ссылку', 90, 84); context.fillText('на смартфоне', 90, 105);
    }
  }
}

function renderAnswerStatusList(pub) {
  const otherPlayers = (pub.players || []).filter((player) => player.name !== pub.judgeName);
  return `<div class="player-list">${otherPlayers.map((player) => {
    const status = ({ typing: 'Пишет', submitted: 'Ответ отправлен', not_answered: 'Не ответил' })[player.answerStatus] || 'Не ответил';
    const positive = player.answerStatus === 'submitted';
    return `<div class="player-row"><span class="player-name">${escapeHtml(player.name)}</span><span class="player-state ${positive ? 'joined' : ''}">${status}</span></div>`;
  }).join('')}</div>`;
}

function renderPhoneQuestionChoice(pub, personal) {
  if (!personal.isJudge) return `<div class="panel phone-card empty-state"><div class="eyebrow">Раунд ${pub.roundNumber} / 12</div><div class="waiting-orbit"></div><h2>Судья выбирает вопрос</h2><p class="muted" style="margin:0">Скоро вопрос появится на экране и смартфонах.</p></div>`;
  const questions = personal.questions || [];
  return `<div class="panel phone-card">
    <div class="eyebrow">Твоя карточка · раунд ${pub.roundNumber}</div>
    <h2>Выбери один вопрос</h2>
    <p class="muted">Это три вопроса одной карточки. Выбрать можно только один. Заменить карточку нельзя.</p>
    ${questions.map((question, index) => `<button class="question-choice ${ctx.selectedQuestionIndex === index ? 'active' : ''}" data-action="select-question" data-index="${index}"><span class="choice-number">ВОПРОС ${index + 1}</span>${escapeHtml(question)}</button>`).join('')}
    <button class="btn full" data-action="confirm-question" ${ctx.selectedQuestionIndex === null || ctx.busy ? 'disabled' : ''}>Подтвердить вопрос</button>
  </div>`;
}

function renderCollecting(pub, personal) {
  if (personal.isJudge) {
    return `<div class="panel phone-card">
      <div class="eyebrow">Сбор ответов</div><h2>Ожидаем ответы</h2>
      <p class="muted">Ты можешь завершить сбор в любой момент. После завершения ответы станут анонимно видны всем.</p>
      ${renderAnswerStatusList(pub)}
      <div class="divider"></div>
      <button class="btn full" data-action="finish-answers" ${ctx.busy ? 'disabled' : ''}>Завершить сбор ответов</button>
    </div>`;
  }
  const savedText = personal.myAnswer ?? '';
  const submitted = !!personal.myAnswerSubmitted;
  return `<div class="panel phone-card">
    <div class="eyebrow">Раунд ${pub.roundNumber} / 12 · твой ответ</div>
    <div class="phone-question">${escapeHtml(pub.question)}</div>
    <div class="divider"></div>
    <div class="field"><label for="answer-text">Напиши короткий ответ</label><textarea id="answer-text" maxlength="500" placeholder="Твой вариант…">${escapeHtml(savedText)}</textarea></div>
    <p class="tiny">Можно редактировать ответ до того, как судья завершит сбор. Пустой ответ допустим, но не попадет в список для голосования.</p>
    ${submitted ? `<div class="notice success">Ответ отправлен. Его можно изменить до завершения сбора.</div>` : ''}
    <button class="btn full" data-action="submit-answer" ${ctx.busy ? 'disabled' : ''}>${submitted ? 'Сохранить изменения' : 'Отправить ответ'}</button>
  </div>`;
}

function renderJudgePick(pub, personal) {
  const answers = personal.isJudge ? (personal.judgeAnswers || []) : (pub.answers || []);
  if (!personal.isJudge) {
    return `<div class="panel phone-card"><div class="eyebrow">Ответы опубликованы</div><h2>Судья выбирает лучший ответ</h2>${renderAnswerCards(answers)}<div class="waiting-orbit"></div><p class="muted" style="margin:0">После выбора начнется тайное голосование.</p></div>`;
  }
  return `<div class="panel phone-card"><div class="eyebrow">Тайный выбор судьи</div><h2>Выбери лучший ответ</h2><p class="muted">Авторы и будущие голоса не отображаются. Выбор нельзя будет изменить.</p>
    <div class="answers-list">${answers.map((answer, index) => `<label class="answer-option ${ctx.selectedBestAnswerId === answer.id ? 'active' : ''}"><input type="radio" name="best-answer" value="${escapeHtml(answer.id)}" ${ctx.selectedBestAnswerId === answer.id ? 'checked' : ''}><span><span class="choice-number">ОТВЕТ ${index + 1}</span><span class="answer-option-text">${escapeHtml(answer.text)}</span></span></label>`).join('')}</div>
    <button class="btn full" data-action="confirm-best" ${!ctx.selectedBestAnswerId || ctx.busy ? 'disabled' : ''}>Подтвердить выбор</button>
  </div>`;
}

function tokenTotal(allocation) {
  return Object.values(allocation || {}).reduce((sum, value) => sum + Number(value || 0), 0);
}

function renderVoting(pub, personal) {
  if (personal.isJudge) {
    const complete = (pub.voteProgress?.confirmed || 0) >= (pub.voteProgress?.needed || 0);
    return `<div class="panel phone-card"><div class="eyebrow">Тайное голосование</div><h2>Участники распределяют фишки</h2>
      <div class="token-count">${pub.voteProgress?.confirmed || 0} / ${pub.voteProgress?.needed || 0}</div>
      <p class="muted">Голоса и распределение фишек скрыты до раскрытия результатов.</p>
      <div class="waiting-orbit"></div>
      <button class="btn full" data-action="reveal" ${!complete || ctx.busy ? 'disabled' : ''}>Раскрыть результаты</button>
    </div>`;
  }
  const allocation = ctx.voteDraft ?? personal.voteAllocation ?? {};
  const total = tokenTotal(allocation);
  const confirmed = !!personal.voteConfirmed;
  if (confirmed) {
    return `<div class="panel phone-card empty-state"><div class="eyebrow">Голосование завершено</div><div class="big-icon">✦</div><h2>Твой голос учтен</h2><p class="muted">Ждем остальных участников и раскрытия результатов судьей.</p><div class="token-count">${total} / 2</div></div>`;
  }
  return `<div class="panel phone-card">
    <div class="eyebrow">Тайное голосование</div><h2>Распредели две фишки</h2>
    <p class="muted">Можно поставить обе на один ответ или по одной на два разных. За свой ответ голосовать разрешено.</p>
    <div class="round-badge" style="display:inline-block;margin-bottom:16px">Распределено: ${total} из 2</div>
    ${(pub.answers || []).map((answer, index) => {
      const count = Number(allocation[answer.id] || 0);
      return `<div class="vote-card"><div><div class="choice-number">ОТВЕТ ${index + 1}</div><div>${escapeHtml(answer.text)}</div></div>
        <div class="vote-controls"><button class="chip-btn" data-action="vote-minus" data-answer-id="${escapeHtml(answer.id)}" ${count <= 0 || ctx.busy ? 'disabled' : ''} aria-label="Убрать фишку">−</button><span class="chip-count">${count}</span><button class="chip-btn" data-action="vote-plus" data-answer-id="${escapeHtml(answer.id)}" ${total >= 2 || ctx.busy ? 'disabled' : ''} aria-label="Добавить фишку">+</button></div></div>`;
    }).join('')}
    <button class="btn full" data-action="confirm-vote" ${total !== 2 || ctx.busy ? 'disabled' : ''}>Подтвердить голосование</button>
  </div>`;
}

function renderResultsPhone(pub, personal) {
  const isJudge = !!personal.isJudge;
  return `<div class="panel phone-card">
    <div class="eyebrow">Раунд ${pub.roundNumber} · итоги</div><h2>Результаты раскрыты</h2>
    ${renderResultDetails(pub.results)}
    <div class="divider"></div><h3>Общий счет</h3>${scoreboardHtml(pub.scoreboard, true)}
    ${isJudge ? `<div class="divider"></div><button class="btn full" data-action="next-round" ${ctx.busy ? 'disabled' : ''}>${pub.roundNumber >= 12 ? 'Завершить игру' : 'Следующий раунд'}</button>` : `<div class="judge-panel"><p style="margin:0">Ожидаем, когда судья перейдет к следующему раунду.</p></div>`}
  </div>`;
}

function renderPhone() {
  const pub = ctx.public || {};
  const personal = ctx.personal || {};
  const name = personal.name || 'Участник';
  let body = '';
  if (pub.phase === 'lobby') {
    const connected = (pub.players || []).filter((player) => player.joined).length;
    body = `<div class="panel phone-card">
      <div class="eyebrow">Комната ${escapeHtml(ctx.code)}</div><h2>Ты в игре, ${escapeHtml(name)}!</h2>
      <p class="muted">Подключились ${connected} из ${pub.playerCount} участников.</p>
      ${screenPlayerRows(pub.players)}
      ${personal.canStart ? `<div class="divider"></div><p>Все участники подключились. Ты открываешь первый раунд.</p><button class="btn full" data-action="start-game" ${ctx.busy ? 'disabled' : ''}>Начать игру</button>` : `<div class="waiting-orbit"></div><p class="muted" style="text-align:center;margin:0">Ожидаем подключения остальных участников.</p>`}
    </div>`;
  } else if (pub.phase === 'choose_question') {
    body = renderPhoneQuestionChoice(pub, personal);
  } else if (pub.phase === 'collecting') {
    body = `<div class="panel phone-card"><div class="eyebrow">Раунд ${pub.roundNumber} / 12</div><div class="phone-question">${escapeHtml(pub.question)}</div></div>${renderCollecting(pub, personal)}`;
  } else if (pub.phase === 'judge_pick') {
    body = renderJudgePick(pub, personal);
  } else if (pub.phase === 'no_answers') {
    body = `<div class="panel phone-card"><div class="eyebrow">Раунд ${pub.roundNumber}</div><h2>Нет ответов для голосования</h2><p class="muted">Все ответы пустые или не отправлены. Голосование не запускается.</p>${personal.isJudge ? `<button class="btn full" data-action="finish-empty" ${ctx.busy ? 'disabled' : ''}>Завершить раунд без голосования</button>` : `<div class="waiting-orbit"></div><p class="muted">Ожидаем решения судьи.</p>`}</div>`;
  } else if (pub.phase === 'voting') {
    body = renderVoting(pub, personal);
  } else if (pub.phase === 'results') {
    body = renderResultsPhone(pub, personal);
  } else if (pub.phase === 'finished') {
    body = `<div class="panel phone-card"><div class="eyebrow">Партия завершена</div><h2>Игра окончена!</h2><p class="muted">Спасибо за игру. Итоговая таблица:</p>${scoreboardHtml(pub.scoreboard)}<button class="btn secondary full" data-action="new-game">Создать новую игру</button></div>`;
  }
  root.innerHTML = `
    <main class="shell phone">
      <header class="topbar"><div class="wordmark">ДАУ</div><div class="topbar-meta">Комната ${escapeHtml(ctx.code)}</div></header>
      ${connectionHtml()}
      ${noticeHtml()}
      ${pub.phase !== 'lobby' && pub.phase !== 'finished' ? `<div class="round-meta"><span class="round-badge">Раунд ${pub.roundNumber} из 12</span><span class="round-badge">${personal.isJudge ? 'Ты судья' : `Судья: ${escapeHtml(pub.judgeName || '—')}`}</span></div>` : ''}
      ${body}
      <div class="screen-footer"><span>${escapeHtml(name)}</span><span>ДАУ · ${pub.roundNumber || 0}/12</span></div>
    </main>`;
}

function renderJoin() {
  const pub = ctx.public || {};
  const players = pub.players || [];
  const available = players.filter((player) => !player.joined);
  const options = players.map((player) => `<option value="${escapeHtml(player.name)}" ${player.joined ? 'disabled' : ''}>${escapeHtml(player.name)}${player.joined ? ' – уже подключен' : ''}</option>`).join('');
  root.innerHTML = `
    <main class="shell phone">
      <header class="topbar"><div class="wordmark">ДАУ</div><div class="topbar-meta">Подключение</div></header>
      ${noticeHtml()}
      <div class="panel phone-card">
        <div class="eyebrow">Комната ${escapeHtml(ctx.code)}</div><h2>Выбери свое имя</h2>
        <p class="muted">Выбери имя из списка участников. Одно имя можно подключить только с одного устройства.</p>
        ${players.length ? `<form id="join-form" class="form-grid"><div class="field"><label for="join-name">Твое имя</label><select id="join-name" required><option value="">Выбрать участника…</option>${options}</select></div><button class="btn full" type="submit" ${available.length === 0 || ctx.busy ? 'disabled' : ''}>Подключиться</button></form>` : '<p class="muted">В комнате пока нет списка участников.</p>'}
        <div class="divider"></div><div class="tiny">Подключились ${players.filter((player) => player.joined).length} из ${pub.playerCount || players.length} участников.</div>
      </div>
    </main>`;
}

function render() {
  const previous = document.activeElement;
  const preserveId = previous && root.contains(previous) ? previous.id : null;
  const preserveValue = previous && root.contains(previous) && ('value' in previous) ? previous.value : null;
  const selectionStart = previous && root.contains(previous) && typeof previous.selectionStart === 'number' ? previous.selectionStart : null;
  const selectionEnd = previous && root.contains(previous) && typeof previous.selectionEnd === 'number' ? previous.selectionEnd : null;

  if (ctx.mode === 'home') renderHome();
  else if (ctx.mode === 'screen') renderScreen();
  else if (ctx.mode === 'join') renderJoin();
  else if (ctx.mode === 'phone') renderPhone();
  else renderHome();

  if (preserveId) {
    const next = document.getElementById(preserveId);
    if (next) {
      if (preserveValue !== null && next.value !== preserveValue) next.value = preserveValue;
      next.focus({ preventScroll: true });
      if (selectionStart !== null && typeof next.setSelectionRange === 'function') {
        try { next.setSelectionRange(selectionStart, selectionEnd); } catch { /* not supported on select */ }
      }
    }
  }
}

async function loadState() {
  const sequence = ++refreshSequence;
  const data = await invoke(ctx.client, 'get_state', { code: ctx.code });
  if (sequence !== refreshSequence) return;
  ctx.roomId = data.roomId;
  ctx.public = data.public || {};
  ctx.personal = data.personal || { role: 'unjoined' };
  if (ctx.mode === 'phone' && ctx.personal.role === 'unjoined') ctx.mode = 'join';
  if (ctx.mode === 'join' && ctx.personal.role !== 'unjoined') ctx.mode = 'phone';
  if (ctx.personal.voteAllocation && !ctx.voteDraftDirty) {
    ctx.voteDraft = { ...ctx.personal.voteAllocation };
  }
  if (!ctx.personal.voteAllocation && !ctx.voteDraftDirty && ctx.public.phase !== 'voting') ctx.voteDraft = null;
  render();
}

function setupRealtime() {
  if (!ctx.client || !ctx.roomId) return;
  if (activeChannel) {
    try { (activeChannelClient || ctx.client).removeChannel(activeChannel); } catch { /* ignore */ }
    activeChannel = null;
    activeChannelClient = null;
  }
  activeChannel = ctx.client
    .channel(`dau-room-${ctx.roomId}`)
    .on('postgres_changes', {
      event: '*', schema: 'public', table: 'room_public', filter: `id=eq.${ctx.roomId}`,
    }, () => {
      loadState().catch((error) => {
        ctx.connected = false;
        ctx.message = error.message;
        render();
      });
    })
    .subscribe((status) => {
      ctx.connected = status === 'SUBSCRIBED';
      if (status === 'CHANNEL_ERROR' || status === 'TIMED_OUT' || status === 'CLOSED') {
        ctx.connected = false;
      }
      render();
    });
  activeChannelClient = ctx.client;
}

async function openScreen(code, callWatch = true) {
  ctx.mode = 'screen';
  ctx.client = screenClient;
  ctx.code = String(code || '').trim().toUpperCase();
  ctx.message = '';
  setActiveCode('screen', ctx.code);
  setAddress('screen', ctx.code);
  ctx.busy = true;
  render();
  try {
    await ensureSession(screenClient);
    if (callWatch) await invoke(screenClient, 'watch_room', { code: ctx.code });
    await loadState();
    setupRealtime();
  } catch (error) {
    ctx.mode = 'home';
    ctx.message = error.message;
    ctx.messageType = 'error';
    render();
  } finally {
    ctx.busy = false;
    render();
  }
}

async function openPlayer(code) {
  ctx.mode = 'phone';
  ctx.client = playerClient;
  ctx.code = String(code || '').trim().toUpperCase();
  ctx.message = '';
  ctx.voteDraft = null;
  ctx.voteDraftDirty = false;
  setActiveCode('player', ctx.code);
  setAddress('room', ctx.code);
  ctx.busy = true;
  render();
  try {
    await ensureSession(playerClient);
    await loadState();
    setupRealtime();
  } catch (error) {
    ctx.mode = 'home';
    ctx.message = error.message;
    ctx.messageType = 'error';
    render();
  } finally {
    ctx.busy = false;
    render();
  }
}

async function performAction(action, extra = {}, refresh = true) {
  if (!ctx.client || !ctx.code) return;
  clearNotice();
  ctx.busy = true;
  render();
  try {
    await invoke(ctx.client, action, { code: ctx.code, ...extra });
    if (refresh) await loadState();
  } catch (error) {
    ctx.message = error.message;
    ctx.messageType = 'error';
  } finally {
    ctx.busy = false;
    render();
  }
}

async function persistAnswerDraft(text) {
  if (ctx.mode !== 'phone' || ctx.public?.phase !== 'collecting' || ctx.personal?.isJudge) return;
  try {
    await invoke(playerClient, 'save_answer', { code: ctx.code, text });
    clearTimeout(answerIdleTimer);
    answerIdleTimer = setTimeout(() => {
      invoke(playerClient, 'answer_idle', { code: ctx.code }).catch(() => {});
    }, 1800);
  } catch (error) {
    ctx.message = error.message;
    ctx.messageType = 'error';
    render();
  }
}

function scheduleAnswerDraft(text) {
  clearTimeout(answerSaveTimer);
  clearTimeout(answerIdleTimer);
  answerSaveTimer = setTimeout(() => persistAnswerDraft(text), 650);
}

async function persistVoteDraft(allocation) {
  try {
    await invoke(playerClient, 'save_vote', { code: ctx.code, allocations: allocation });
    if (ctx.personal) ctx.personal.voteAllocation = { ...allocation };
    ctx.voteDraftDirty = false;
    return true;
  } catch (error) {
    ctx.message = error.message;
    ctx.messageType = 'error';
    render();
    return false;
  }
}

function modifyVote(answerId, delta) {
  const current = { ...(ctx.voteDraft ?? ctx.personal?.voteAllocation ?? {}) };
  const total = tokenTotal(current);
  const count = Number(current[answerId] || 0);
  if (delta > 0 && total >= 2) return;
  if (delta > 0) current[answerId] = count + 1;
  else if (count <= 1) delete current[answerId];
  else current[answerId] = count - 1;
  ctx.voteDraft = current;
  ctx.voteDraftDirty = true;
  render();
  clearTimeout(voteSaveTimer);
  voteSaveTimer = setTimeout(() => persistVoteDraft(current), 180);
}

async function createRoom(names) {
  ctx.busy = true;
  clearNotice();
  render();
  try {
    await ensureSession(screenClient);
    const data = await invoke(screenClient, 'create_room', { names });
    ctx.code = data.code;
    ctx.roomId = data.roomId;
    await openScreen(data.code, false);
  } catch (error) {
    ctx.message = error.message;
    ctx.messageType = 'error';
    ctx.mode = 'home';
    render();
  } finally {
    ctx.busy = false;
    render();
  }
}

async function previewOrJoin(code) {
  const normalized = String(code || '').trim().toUpperCase();
  if (!/^[A-F0-9]{8}$/.test(normalized)) {
    setNotice('Код комнаты должен состоять из восьми символов.', 'error');
    return;
  }
  await openPlayer(normalized);
}

async function joinSelectedName(name) {
  ctx.busy = true;
  clearNotice();
  render();
  try {
    await invoke(playerClient, 'join_room', { code: ctx.code, name });
    ctx.mode = 'phone';
    await loadState();
    setupRealtime();
  } catch (error) {
    ctx.message = error.message;
    ctx.messageType = 'error';
  } finally {
    ctx.busy = false;
    render();
  }
}

root.addEventListener('submit', async (event) => {
  event.preventDefault();
  const form = event.target;
  if (form.id === 'create-form') {
    const nameInputs = [...form.querySelectorAll('input[name="playerName"]')];
    const names = nameInputs.map((input) => input.value.trim());
    const normalized = names.map((name) => name.toLocaleLowerCase('ru-RU'));
    if (names.some((name) => !name)) return setNotice('Заполните имена всех участников.', 'error');
    if (new Set(normalized).size !== normalized.length) return setNotice('Имена участников не должны повторяться.', 'error');
    if (names.some((name) => name.length > 32)) return setNotice('Имя участника не должно быть длиннее 32 символов.', 'error');
    await createRoom(names);
  } else if (form.id === 'home-join-form') {
    const code = form.querySelector('[name="code"]').value;
    await previewOrJoin(code);
  } else if (form.id === 'join-form') {
    const name = form.querySelector('#join-name').value;
    if (!name) return setNotice('Выберите свое имя.', 'error');
    await joinSelectedName(name);
  }
});

root.addEventListener('change', (event) => {
  if (event.target.id === 'player-count') {
    const form = event.target.closest('form');
    if (form) ctx.formNames = [...form.querySelectorAll('input[name="playerName"]')].map((input) => input.value);
    ctx.formCount = Number(event.target.value);
    ctx.formNames = Array.from({ length: ctx.formCount }, (_, index) => ctx.formNames[index] || '');
    render();
  }
  if (event.target.name === 'best-answer') {
    ctx.selectedBestAnswerId = event.target.value;
    render();
  }
});

root.addEventListener('input', (event) => {
  if (event.target.id === 'answer-text') {
    scheduleAnswerDraft(event.target.value);
  }
  if (event.target.id === 'room-code-home') {
    event.target.value = event.target.value.toUpperCase().replace(/[^A-F0-9]/g, '').slice(0, 8);
  }
});

root.addEventListener('click', async (event) => {
  const target = event.target.closest('[data-action]');
  if (!target || target.disabled) return;
  const action = target.dataset.action;
  if (action === 'new-game') return clearActiveCode();
  if (action === 'select-question') {
    ctx.selectedQuestionIndex = Number(target.dataset.index);
    return render();
  }
  if (action === 'confirm-question') {
    if (ctx.selectedQuestionIndex === null) return;
    await performAction('choose_question', { index: ctx.selectedQuestionIndex });
    ctx.selectedQuestionIndex = null;
    return;
  }
  if (action === 'start-game') return performAction('start_game');
  if (action === 'finish-answers') {
    clearTimeout(answerSaveTimer);
    clearTimeout(answerIdleTimer);
    return performAction('finish_answers');
  }
  if (action === 'submit-answer') {
    const textarea = document.getElementById('answer-text');
    if (!textarea) return;
    clearTimeout(answerSaveTimer);
    clearTimeout(answerIdleTimer);
    return performAction('submit_answer', { text: textarea.value });
  }
  if (action === 'confirm-best') {
    if (!ctx.selectedBestAnswerId) return;
    await performAction('choose_best', { answerId: ctx.selectedBestAnswerId });
    ctx.selectedBestAnswerId = null;
    return;
  }
  if (action === 'finish-empty') return performAction('finish_without_voting');
  if (action === 'vote-plus') return modifyVote(target.dataset.answerId, 1);
  if (action === 'vote-minus') return modifyVote(target.dataset.answerId, -1);
  if (action === 'confirm-vote') {
    const allocation = ctx.voteDraft ?? ctx.personal?.voteAllocation ?? {};
    if (tokenTotal(allocation) !== 2) return setNotice('Распределите ровно две фишки.', 'error');
    clearTimeout(voteSaveTimer);
    const saved = await persistVoteDraft(allocation);
    if (!saved) return;
    return performAction('confirm_vote');
  }
  if (action === 'reveal') return performAction('reveal_results');
  if (action === 'next-round') {
    ctx.selectedQuestionIndex = null;
    ctx.selectedBestAnswerId = null;
    ctx.voteDraft = null;
    ctx.voteDraftDirty = false;
    return performAction('next_round');
  }
});

async function boot() {
  if (!CONFIG_READY) {
    root.innerHTML = `<main class="shell phone"><div class="panel"><div class="wordmark">ДАУ</div><h2>Нужна настройка Supabase</h2><p class="muted">Откройте файл <strong>docs/config.js</strong> и укажите Project URL и anon/publishable key вашего проекта Supabase. Затем обновите страницу.</p></div></main>`;
    return;
  }

  screenClient = makeClient('dau-screen-auth-v1');
  playerClient = makeClient('dau-player-auth-v1');

  const params = new URLSearchParams(window.location.search);
  const screenCode = params.get('screen');
  const roomCode = params.get('room');
  const savedScreen = localStorage.getItem('dauScreenCode');
  const savedPlayer = localStorage.getItem('dauPlayerCode');

  if (screenCode) return openScreen(screenCode, true);
  if (roomCode) return openPlayer(roomCode);
  if (savedScreen) return openScreen(savedScreen, true);
  if (savedPlayer) return openPlayer(savedPlayer);
  render();
}

boot().catch((error) => {
  root.innerHTML = `<main class="shell phone"><div class="panel"><div class="wordmark">ДАУ</div><div class="notice">${escapeHtml(error.message)}</div><button class="btn secondary full" onclick="location.reload()">Обновить</button></div></main>`;
});
