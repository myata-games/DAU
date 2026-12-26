import { createClient } from 'npm:@supabase/supabase-js@2';

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};

const DOMAIN_ERRORS: Record<string, string> = {
  room_not_found: 'Комната не найдена. Проверьте код.',
  game_already_started: 'Игра уже началась. Новые участники больше не могут подключиться.',
  player_not_found: 'Такого участника нет в списке комнаты.',
  seat_already_claimed: 'Этот участник уже подключен с другого устройства.',
  one_seat_per_device: 'С одного устройства нельзя подключить двух участников.',
  screen_device_cannot_join: 'Публичный экран не может подключиться как игрок. Откройте QR-код на смартфоне.',
  player_not_joined: 'Сначала подключитесь к игре под своим именем.',
  player_count_out_of_range: 'Количество участников должно быть от 3 до 12.',
  empty_player_name: 'Заполните все имена участников.',
  duplicate_player_name: 'Имена участников должны быть уникальными.',
  invalid_names: 'Не удалось прочитать список участников.',
  only_first_player_can_start: 'Начать игру может первый участник из списка.',
  not_all_players_joined: 'Дождитесь подключения всех участников.',
  wrong_game_phase: 'Это действие сейчас недоступно. Обновляем состояние игры.',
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

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, 'Content-Type': 'application/json; charset=utf-8' },
  });
}

function domainErrorCode(message: string): string | null {
  for (const code of Object.keys(DOMAIN_ERRORS)) {
    if (message.includes(code)) return code;
  }
  return null;
}

Deno.serve(async (req: Request) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: corsHeaders });
  if (req.method !== 'POST') return jsonResponse({ ok: false, error: 'method_not_allowed' }, 405);

  const supabaseUrl = Deno.env.get('SUPABASE_URL');
  const anonKey = Deno.env.get('SUPABASE_ANON_KEY');
  const serviceRoleKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY');
  if (!supabaseUrl || !anonKey || !serviceRoleKey) {
    return jsonResponse({ ok: false, error: 'server_configuration_error', message: 'Не настроены серверные ключи Supabase.' }, 500);
  }

  const authorization = req.headers.get('Authorization') ?? '';
  if (!authorization.startsWith('Bearer ')) {
    return jsonResponse({ ok: false, error: 'authentication_required', message: 'Не удалось подтвердить сессию. Перезагрузите страницу.' }, 401);
  }

  try {
    const userClient = createClient(supabaseUrl, anonKey, {
      auth: { autoRefreshToken: false, persistSession: false },
      global: { headers: { Authorization: authorization } },
    });
    const accessToken = authorization.slice('Bearer '.length).trim();
    const { data: userData, error: userError } = await userClient.auth.getUser(accessToken);
    if (userError || !userData.user) {
      return jsonResponse({ ok: false, error: 'authentication_required', message: 'Сессия не найдена. Обновите страницу.' }, 401);
    }

    let body: { action?: string; payload?: Record<string, unknown> };
    try {
      body = await req.json();
    } catch {
      return jsonResponse({ ok: false, error: 'invalid_request', message: 'Некорректный запрос.' }, 400);
    }

    const action = String(body.action ?? '');
    const payload = (body.payload && typeof body.payload === 'object' && !Array.isArray(body.payload))
      ? body.payload
      : {};

    const admin = createClient(supabaseUrl, serviceRoleKey, {
      auth: { autoRefreshToken: false, persistSession: false },
    });

    let result;
    if (action === 'get_state') {
      const code = String(payload.code ?? '').trim().toUpperCase();
      if (!code) return jsonResponse({ ok: false, error: 'room_not_found', message: DOMAIN_ERRORS.room_not_found }, 200);
      result = await admin.rpc('api_get_game_state', {
        p_user_id: userData.user.id,
        p_code: code,
      });
    } else {
      result = await admin.rpc('api_action', {
        p_user_id: userData.user.id,
        p_action: action,
        p_payload: payload,
      });
    }

    if (result.error) {
      const code = domainErrorCode(result.error.message ?? '') ?? 'game_action_failed';
      const message = DOMAIN_ERRORS[code] ?? 'Не удалось выполнить действие. Обновите страницу и попробуйте еще раз.';
      return jsonResponse({ ok: false, error: code, message }, 200);
    }

    return jsonResponse(result.data ?? { ok: true });
  } catch (error) {
    console.error('DAU game function error:', error);
    return jsonResponse({
      ok: false,
      error: 'server_error',
      message: 'Временная ошибка сервера. Попробуйте еще раз.',
    }, 500);
  }
});
