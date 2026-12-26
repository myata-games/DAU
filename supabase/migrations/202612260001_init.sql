-- DAU multiplayer game: secure server-side game state.
-- Private gameplay tables are kept in the non-exposed `private` schema.

create schema if not exists private;
revoke all on schema private from public, anon, authenticated;
grant usage on schema private to service_role;

create table if not exists private.question_cards (
  card_id text primary key,
  questions jsonb not null,
  constraint question_cards_three_questions check (
    jsonb_typeof(questions) = 'array' and jsonb_array_length(questions) = 3
  )
);

create table if not exists private.rooms (
  id uuid primary key default gen_random_uuid(),
  code text not null unique,
  player_count integer not null check (player_count between 3 and 12),
  status text not null default 'lobby' check (status in ('lobby', 'active', 'finished')),
  phase text not null default 'lobby' check (phase in (
    'lobby', 'choose_question', 'collecting', 'judge_pick', 'no_answers', 'voting', 'results', 'finished'
  )),
  round_no integer not null default 0 check (round_no between 0 and 12),
  created_at timestamptz not null default now()
);

create table if not exists private.room_access (
  room_id uuid not null references private.rooms(id) on delete cascade,
  user_id uuid not null,
  access_role text not null default 'player' check (access_role in ('screen', 'player')),
  created_at timestamptz not null default now(),
  primary key (room_id, user_id)
);

create table if not exists private.players (
  id uuid primary key default gen_random_uuid(),
  room_id uuid not null references private.rooms(id) on delete cascade,
  seat integer not null,
  name text not null,
  normalized_name text not null,
  auth_user_id uuid,
  score integer not null default 0,
  joined_at timestamptz,
  unique (room_id, seat),
  unique (room_id, normalized_name),
  unique (room_id, auth_user_id)
);

create table if not exists private.room_deck (
  room_id uuid not null references private.rooms(id) on delete cascade,
  card_id text not null references private.question_cards(card_id),
  draw_order integer not null,
  used boolean not null default false,
  primary key (room_id, card_id),
  unique (room_id, draw_order)
);

create table if not exists private.rounds (
  id uuid primary key default gen_random_uuid(),
  room_id uuid not null references private.rooms(id) on delete cascade,
  round_no integer not null,
  judge_player_id uuid not null references private.players(id),
  card_id text not null references private.question_cards(card_id),
  questions jsonb not null,
  selected_question_index integer,
  question_text text,
  answers_order uuid[] not null default array[]::uuid[],
  judge_selected_answer_id uuid,
  revealed_payload jsonb,
  revealed_at timestamptz,
  unique (room_id, round_no)
);

create table if not exists private.answers (
  id uuid primary key default gen_random_uuid(),
  round_id uuid not null references private.rounds(id) on delete cascade,
  player_id uuid not null references private.players(id),
  answer_text text not null default '',
  is_submitted boolean not null default false,
  is_typing boolean not null default false,
  updated_at timestamptz not null default now(),
  unique (round_id, player_id)
);

create table if not exists private.votes (
  id uuid primary key default gen_random_uuid(),
  round_id uuid not null references private.rounds(id) on delete cascade,
  player_id uuid not null references private.players(id),
  allocations jsonb not null default '{}'::jsonb,
  confirmed boolean not null default false,
  updated_at timestamptz not null default now(),
  unique (round_id, player_id)
);

-- The only table readable by browsers without a private role check.
-- It deliberately contains only information that is public at the current stage.
create table if not exists public.room_public (
  id uuid primary key,
  code text not null unique,
  payload jsonb not null,
  updated_at timestamptz not null default now()
);

alter table public.room_public enable row level security;
revoke all on public.room_public from public;
grant select on public.room_public to anon, authenticated;
create or replace function public.can_read_room(p_room_id uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1 from private.room_access ra
    where ra.room_id = p_room_id and ra.user_id = auth.uid()
  );
$$;
revoke all on function public.can_read_room(uuid) from public;
grant execute on function public.can_read_room(uuid) to anon, authenticated;

create policy "Only room participants and invited displays can read snapshots"
  on public.room_public for select using (public.can_read_room(id));
grant all on public.room_public to service_role;

do $$
begin
  if not exists (
    select 1 from pg_publication_tables
    where pubname = 'supabase_realtime'
      and schemaname = 'public'
      and tablename = 'room_public'
  ) then
    alter publication supabase_realtime add table public.room_public;
  end if;
end;
$$;

-- No direct Data API access to private game tables.
revoke all on all tables in schema private from public, anon, authenticated;
grant all on all tables in schema private to service_role;

create or replace function private.publish_room(p_room_id uuid)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_room private.rooms%rowtype;
  v_round private.rounds%rowtype;
  v_players jsonb;
  v_answers jsonb := '[]'::jsonb;
  v_vote_count integer := 0;
  v_scoreboard jsonb;
  v_question text;
  v_results jsonb;
  v_payload jsonb;
begin
  select * into v_room from private.rooms where id = p_room_id;
  if not found then return; end if;

  select * into v_round
  from private.rounds
  where room_id = p_room_id and round_no = v_room.round_no;

  select coalesce(jsonb_agg(
    jsonb_build_object(
      'seat', p.seat,
      'name', p.name,
      'joined', p.auth_user_id is not null,
      'score', p.score,
      'answerStatus', case
        when v_room.phase <> 'collecting' or p.id = v_round.judge_player_id then null
        when a.is_typing then 'typing'
        when a.is_submitted then 'submitted'
        else 'not_answered'
      end
    ) order by p.seat
  ), '[]'::jsonb)
  into v_players
  from private.players p
  left join private.answers a
    on a.player_id = p.id and a.round_id = v_round.id
  where p.room_id = p_room_id;

  if v_round.id is not null and cardinality(v_round.answers_order) > 0 then
    select coalesce(jsonb_agg(
      jsonb_build_object('id', a.id, 'text', a.answer_text)
      order by ordered_answers.ordinality
    ), '[]'::jsonb)
    into v_answers
    from unnest(v_round.answers_order) with ordinality as ordered_answers(answer_id, ordinality)
    join private.answers a on a.id = ordered_answers.answer_id;
  end if;

  if v_round.id is not null then
    select count(*)::integer into v_vote_count
    from private.votes where round_id = v_round.id and confirmed = true;
  end if;

  select coalesce(jsonb_agg(
    jsonb_build_object('rank', ranked.rank_no, 'seat', ranked.seat,
                       'name', ranked.name, 'score', ranked.score)
    order by ranked.score desc, ranked.seat
  ), '[]'::jsonb)
  into v_scoreboard
  from (
    select p.seat, p.name, p.score,
           dense_rank() over (order by p.score desc) as rank_no
    from private.players p
    where p.room_id = p_room_id
  ) ranked;

  v_question := case
    when v_room.phase in ('collecting', 'judge_pick', 'no_answers', 'voting', 'results', 'finished')
      then v_round.question_text
    else null
  end;
  v_results := case
    when v_room.phase in ('results', 'finished') then v_round.revealed_payload
    else null
  end;

  v_payload := jsonb_build_object(
    'code', v_room.code,
    'status', v_room.status,
    'phase', v_room.phase,
    'roundNumber', v_room.round_no,
    'roundsTotal', 12,
    'playerCount', v_room.player_count,
    'judgeName', (select p.name from private.players p where p.id = v_round.judge_player_id),
    'players', v_players,
    'question', v_question,
    'answers', case
      when v_room.phase in ('judge_pick', 'no_answers', 'voting', 'results', 'finished') then v_answers
      else '[]'::jsonb
    end,
    'voteProgress', jsonb_build_object(
      'confirmed', v_vote_count,
      'needed', greatest(v_room.player_count - 1, 0)
    ),
    'results', v_results,
    'scoreboard', v_scoreboard
  );

  insert into public.room_public(id, code, payload, updated_at)
  values (v_room.id, v_room.code, v_payload, now())
  on conflict (id) do update
    set code = excluded.code, payload = excluded.payload, updated_at = now();
end;
$$;

create or replace function public.api_get_game_state(p_user_id uuid, p_code text)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_room private.rooms%rowtype;
  v_round private.rounds%rowtype;
  v_player private.players%rowtype;
  v_answer private.answers%rowtype;
  v_vote private.votes%rowtype;
  v_public jsonb;
  v_personal jsonb := jsonb_build_object('role', 'unjoined');
  v_is_judge boolean := false;
  v_all_joined boolean := false;
  v_access_role text;
  v_judge_answers jsonb := '[]'::jsonb;
begin
  select * into v_room
  from private.rooms
  where code = upper(btrim(p_code));
  if not found then
    raise exception 'room_not_found';
  end if;

  select payload into v_public from public.room_public where id = v_room.id;

  if p_user_id is not null then
    select access_role into v_access_role
    from private.room_access
    where room_id = v_room.id and user_id = p_user_id;

    if v_room.status <> 'lobby' and v_access_role is null then
      raise exception 'game_already_started';
    end if;

    if v_access_role = 'player' then
      select * into v_player
      from private.players
      where room_id = v_room.id and auth_user_id = p_user_id;
    end if;

    if v_player.id is not null then
      select * into v_round
      from private.rounds
      where room_id = v_room.id and round_no = v_room.round_no;

      v_is_judge := v_round.id is not null and v_round.judge_player_id = v_player.id;
      select count(*) = v_room.player_count into v_all_joined
      from private.players where room_id = v_room.id and auth_user_id is not null;

      v_personal := jsonb_build_object(
        'role', case when v_is_judge then 'judge' else 'player' end,
        'seat', v_player.seat,
        'name', v_player.name,
        'isJudge', v_is_judge,
        'canStart', (v_room.status = 'lobby' and v_player.seat = 0 and v_all_joined),
        'allPlayersJoined', v_all_joined
      );

      if v_is_judge and v_room.phase = 'choose_question' then
        v_personal := v_personal || jsonb_build_object('questions', v_round.questions);
      end if;

      if not v_is_judge and v_room.phase = 'collecting' then
        select * into v_answer from private.answers
        where round_id = v_round.id and player_id = v_player.id;
        v_personal := v_personal || jsonb_build_object(
          'myAnswer', coalesce(v_answer.answer_text, ''),
          'myAnswerSubmitted', coalesce(v_answer.is_submitted, false),
          'myAnswerTyping', coalesce(v_answer.is_typing, false)
        );
      end if;

      if v_is_judge and v_room.phase = 'judge_pick' then
        select coalesce(jsonb_agg(
          jsonb_build_object('id', a.id, 'text', a.answer_text)
          order by ordered_answers.ordinality
        ), '[]'::jsonb)
        into v_judge_answers
        from unnest(v_round.answers_order) with ordinality as ordered_answers(answer_id, ordinality)
        join private.answers a on a.id = ordered_answers.answer_id;
        v_personal := v_personal || jsonb_build_object('judgeAnswers', v_judge_answers);
      end if;

      if v_is_judge and v_room.phase = 'voting' then
        v_personal := v_personal || jsonb_build_object(
          'judgeSelectedAnswerId', v_round.judge_selected_answer_id
        );
      end if;

      if not v_is_judge and v_room.phase = 'voting' then
        select * into v_vote from private.votes
        where round_id = v_round.id and player_id = v_player.id;
        v_personal := v_personal || jsonb_build_object(
          'voteAllocation', coalesce(v_vote.allocations, '{}'::jsonb),
          'voteConfirmed', coalesce(v_vote.confirmed, false)
        );
      end if;
    end if;
  end if;

  return jsonb_build_object(
    'ok', true,
    'roomId', v_room.id,
    'public', v_public,
    'personal', v_personal
  );
end;
$$;

create or replace function private.api_action(p_user_id uuid, p_action text, p_payload jsonb)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_room private.rooms%rowtype;
  v_round private.rounds%rowtype;
  v_player private.players%rowtype;
  v_target private.players%rowtype;
  v_card_id text;
  v_questions jsonb;
  v_name text;
  v_norm_name text;
  v_names jsonb;
  v_i integer;
  v_n integer;
  v_q_index integer;
  v_text text;
  v_answer_id uuid;
  v_allocations jsonb;
  v_vote_total integer;
  v_vote_row private.votes%rowtype;
  v_confirmed integer;
  v_answers_order uuid[];
  v_total_chips integer := 0;
  v_player_chips integer := 0;
  v_author_bonus integer := 0;
  v_points integer := 0;
  v_new_score integer := 0;
  v_points_json jsonb := '[]'::jsonb;
  v_answers_json jsonb := '[]'::jsonb;
  v_votes_json jsonb := '[]'::jsonb;
  v_scoreboard jsonb := '[]'::jsonb;
  v_result jsonb;
  v_next_round integer;
  v_judge_seat integer;
  v_round_player private.players%rowtype;
  v_code text;
  v_existing uuid;
begin
  if p_user_id is null then
    raise exception 'authentication_required';
  end if;

  if p_action = 'create_room' then
    v_names := p_payload -> 'names';
    if jsonb_typeof(v_names) <> 'array' then
      raise exception 'invalid_names';
    end if;
    v_n := jsonb_array_length(v_names);
    if v_n < 3 or v_n > 12 then
      raise exception 'player_count_out_of_range';
    end if;

    for v_i in 0..(v_n - 1) loop
      v_name := btrim(v_names ->> v_i);
      if v_name = '' then raise exception 'empty_player_name'; end if;
      v_norm_name := lower(v_name);
      if exists (
        select 1 from jsonb_array_elements_text(v_names) with ordinality n(value, ordinality)
        where n.ordinality < v_i + 1 and lower(btrim(n.value)) = v_norm_name
      ) then
        raise exception 'duplicate_player_name';
      end if;
    end loop;

    loop
      v_code := substr(upper(replace(gen_random_uuid()::text, '-', '')), 1, 8);
      exit when not exists (select 1 from private.rooms where code = v_code);
    end loop;

    insert into private.rooms(code, player_count)
    values (v_code, v_n)
    returning * into v_room;

    for v_i in 0..(v_n - 1) loop
      v_name := btrim(v_names ->> v_i);
      insert into private.players(room_id, seat, name, normalized_name)
      values (v_room.id, v_i, v_name, lower(v_name));
    end loop;

    insert into private.room_deck(room_id, card_id, draw_order)
    select v_room.id, q.card_id,
           row_number() over (order by random())::integer
    from private.question_cards q;

    insert into private.room_access(room_id, user_id, access_role)
    values (v_room.id, p_user_id, 'screen') on conflict do nothing;

    insert into public.room_public(id, code, payload)
    values (v_room.id, v_room.code, '{}'::jsonb);
    perform private.publish_room(v_room.id);

    return jsonb_build_object('ok', true, 'code', v_room.code, 'roomId', v_room.id);
  end if;

  v_code := upper(btrim(coalesce(p_payload ->> 'code', '')));
  select * into v_room from private.rooms where code = v_code for update;
  if not found then raise exception 'room_not_found'; end if;

  select * into v_player
  from private.players
  where room_id = v_room.id and auth_user_id = p_user_id;

  if p_action = 'join_room' then
    v_name := btrim(coalesce(p_payload ->> 'name', ''));
    if v_name = '' then raise exception 'player_not_found'; end if;
    select * into v_target
    from private.players
    where room_id = v_room.id and normalized_name = lower(v_name);
    if not found then raise exception 'player_not_found'; end if;

    if exists (
      select 1 from private.room_access
      where room_id = v_room.id and user_id = p_user_id and access_role = 'screen'
    ) then
      raise exception 'screen_device_cannot_join';
    end if;
    if v_target.auth_user_id is not null and v_target.auth_user_id <> p_user_id then
      raise exception 'seat_already_claimed';
    end if;
    if v_player.id is not null and v_player.id <> v_target.id then
      raise exception 'one_seat_per_device';
    end if;
    if v_room.status <> 'lobby' and v_target.auth_user_id is null then
      raise exception 'game_already_started';
    end if;

    update private.players
    set auth_user_id = p_user_id, joined_at = coalesce(joined_at, now())
    where id = v_target.id;
    insert into private.room_access(room_id, user_id, access_role)
    values (v_room.id, p_user_id, 'player') on conflict do nothing;
    perform private.publish_room(v_room.id);
    return jsonb_build_object('ok', true, 'seat', v_target.seat, 'name', v_target.name);
  end if;

  if p_action = 'watch_room' then
    insert into private.room_access(room_id, user_id, access_role)
    values (v_room.id, p_user_id, 'screen') on conflict do nothing;
    return jsonb_build_object('ok', true);
  end if;

  if v_player.id is null then
    raise exception 'player_not_joined';
  end if;

  if p_action = 'start_game' then
    if v_room.status <> 'lobby' then raise exception 'wrong_game_phase'; end if;
    if v_player.seat <> 0 then raise exception 'only_first_player_can_start'; end if;
    if (select count(*) from private.players where room_id = v_room.id and auth_user_id is not null) <> v_room.player_count then
      raise exception 'not_all_players_joined';
    end if;
    select card_id into v_card_id
    from private.room_deck
    where room_id = v_room.id and used = false
    order by draw_order limit 1 for update;
    if v_card_id is null then raise exception 'cards_exhausted'; end if;
    update private.room_deck set used = true where room_id = v_room.id and card_id = v_card_id;
    select questions into v_questions from private.question_cards where card_id = v_card_id;
    select * into v_target from private.players where room_id = v_room.id and seat = 0;
    insert into private.rounds(room_id, round_no, judge_player_id, card_id, questions)
    values (v_room.id, 1, v_target.id, v_card_id, v_questions);
    update private.rooms set status = 'active', phase = 'choose_question', round_no = 1 where id = v_room.id;
    perform private.publish_room(v_room.id);
    return jsonb_build_object('ok', true);
  end if;

  select * into v_round
  from private.rounds
  where room_id = v_room.id and round_no = v_room.round_no;

  if p_action in ('choose_question', 'finish_answers', 'choose_best', 'finish_without_voting', 'reveal_results', 'next_round') then
    if v_round.id is null or v_round.judge_player_id <> v_player.id then
      raise exception 'judge_only_action';
    end if;
  end if;

  if p_action in ('save_answer', 'answer_idle', 'submit_answer', 'save_vote', 'confirm_vote') then
    if v_round.id is null or v_round.judge_player_id = v_player.id then
      raise exception 'player_only_action';
    end if;
  end if;

  if p_action = 'choose_question' then
    if v_room.phase <> 'choose_question' then raise exception 'wrong_game_phase'; end if;
    v_q_index := (p_payload ->> 'index')::integer;
    if v_q_index < 0 or v_q_index > 2 then raise exception 'invalid_question_choice'; end if;
    v_text := v_round.questions ->> v_q_index;
    if v_text is null or v_text = '' then raise exception 'invalid_question_choice'; end if;
    update private.rounds
    set selected_question_index = v_q_index, question_text = v_text
    where id = v_round.id;
    insert into private.answers(round_id, player_id)
    select v_round.id, p.id from private.players p
    where p.room_id = v_room.id and p.id <> v_round.judge_player_id
    on conflict (round_id, player_id) do nothing;
    update private.rooms set phase = 'collecting' where id = v_room.id;
    perform private.publish_room(v_room.id);
    return jsonb_build_object('ok', true);
  end if;

  if p_action = 'save_answer' then
    if v_room.phase <> 'collecting' then raise exception 'wrong_game_phase'; end if;
    v_text := coalesce(p_payload ->> 'text', '');
    insert into private.answers(round_id, player_id, answer_text, is_typing, updated_at)
    values (v_round.id, v_player.id, v_text, true, now())
    on conflict (round_id, player_id) do update
      set answer_text = excluded.answer_text, is_typing = true, updated_at = now();
    perform private.publish_room(v_room.id);
    return jsonb_build_object('ok', true);
  end if;

  if p_action = 'answer_idle' then
    if v_room.phase <> 'collecting' then raise exception 'wrong_game_phase'; end if;
    update private.answers set is_typing = false, updated_at = now()
    where round_id = v_round.id and player_id = v_player.id;
    perform private.publish_room(v_room.id);
    return jsonb_build_object('ok', true);
  end if;

  if p_action = 'submit_answer' then
    if v_room.phase <> 'collecting' then raise exception 'wrong_game_phase'; end if;
    v_text := coalesce(p_payload ->> 'text', '');
    if btrim(v_text) <> '' and exists (
      select 1 from private.answers a
      where a.round_id = v_round.id
        and a.player_id <> v_player.id
        and a.is_submitted = true
        and lower(btrim(a.answer_text)) = lower(btrim(v_text))
    ) then
      raise exception 'duplicate_answer';
    end if;
    insert into private.answers(round_id, player_id, answer_text, is_submitted, is_typing, updated_at)
    values (v_round.id, v_player.id, v_text, true, false, now())
    on conflict (round_id, player_id) do update
      set answer_text = excluded.answer_text,
          is_submitted = true,
          is_typing = false,
          updated_at = now();
    perform private.publish_room(v_room.id);
    return jsonb_build_object('ok', true);
  end if;

  if p_action = 'finish_answers' then
    if v_room.phase <> 'collecting' then raise exception 'wrong_game_phase'; end if;
    select coalesce(array_agg(a.id order by random()), array[]::uuid[])
    into v_answers_order
    from private.answers a
    where a.round_id = v_round.id
      and a.is_submitted = true
      and btrim(a.answer_text) <> '';
    update private.rounds set answers_order = v_answers_order where id = v_round.id;
    update private.rooms
    set phase = case when cardinality(v_answers_order) > 0 then 'judge_pick' else 'no_answers' end
    where id = v_room.id;
    perform private.publish_room(v_room.id);
    return jsonb_build_object('ok', true, 'answerCount', cardinality(v_answers_order));
  end if;

  if p_action = 'choose_best' then
    if v_room.phase <> 'judge_pick' then raise exception 'wrong_game_phase'; end if;
    v_answer_id := (p_payload ->> 'answerId')::uuid;
    if not (v_answer_id = any(v_round.answers_order)) then raise exception 'invalid_answer_choice'; end if;
    update private.rounds set judge_selected_answer_id = v_answer_id where id = v_round.id;
    insert into private.votes(round_id, player_id)
    select v_round.id, p.id from private.players p
    where p.room_id = v_room.id and p.id <> v_round.judge_player_id
    on conflict (round_id, player_id) do nothing;
    update private.rooms set phase = 'voting' where id = v_room.id;
    perform private.publish_room(v_room.id);
    return jsonb_build_object('ok', true);
  end if;

  if p_action = 'finish_without_voting' then
    if v_room.phase <> 'no_answers' then raise exception 'wrong_game_phase'; end if;
    v_points_json := '[]'::jsonb;
    for v_round_player in
      select * from private.players where room_id = v_room.id order by seat
    loop
      v_points_json := v_points_json || jsonb_build_array(jsonb_build_object(
        'seat', v_round_player.seat,
        'name', v_round_player.name,
        'points', 0,
        'totalScore', v_round_player.score
      ));
    end loop;
    select coalesce(jsonb_agg(jsonb_build_object(
      'rank', ranked.rank_no, 'seat', ranked.seat, 'name', ranked.name, 'score', ranked.score
    ) order by ranked.score desc, ranked.seat), '[]'::jsonb)
    into v_scoreboard
    from (
      select p.seat, p.name, p.score,
             dense_rank() over (order by p.score desc) as rank_no
      from private.players p where p.room_id = v_room.id
    ) ranked;
    v_result := jsonb_build_object(
      'chosenAnswerId', null,
      'answers', '[]'::jsonb,
      'votes', '[]'::jsonb,
      'points', v_points_json,
      'scoreboard', v_scoreboard,
      'noAnswers', true
    );
    update private.rounds set revealed_payload = v_result, revealed_at = now() where id = v_round.id;
    update private.rooms set phase = 'results' where id = v_room.id;
    perform private.publish_room(v_room.id);
    return jsonb_build_object('ok', true);
  end if;

  if p_action = 'save_vote' then
    if v_room.phase <> 'voting' then raise exception 'wrong_game_phase'; end if;
    select * into v_vote_row from private.votes
    where round_id = v_round.id and player_id = v_player.id;
    if found and v_vote_row.confirmed then raise exception 'vote_already_confirmed'; end if;
    v_allocations := coalesce(p_payload -> 'allocations', '{}'::jsonb);
    if jsonb_typeof(v_allocations) <> 'object' then raise exception 'invalid_vote'; end if;
    select coalesce(sum(e.value::integer), 0)::integer into v_vote_total
    from jsonb_each_text(v_allocations) as e(key, value);
    if v_vote_total > 2 then raise exception 'invalid_vote'; end if;
    if exists (
      select 1 from jsonb_each_text(v_allocations) as e(key, value)
      where value !~ '^[12]$'
         or not ((key::uuid) = any(v_round.answers_order))
    ) then raise exception 'invalid_vote'; end if;
    insert into private.votes(round_id, player_id, allocations, confirmed, updated_at)
    values (v_round.id, v_player.id, v_allocations, false, now())
    on conflict (round_id, player_id) do update
      set allocations = excluded.allocations, updated_at = now()
      where private.votes.confirmed = false;
    return jsonb_build_object('ok', true);
  end if;

  if p_action = 'confirm_vote' then
    if v_room.phase <> 'voting' then raise exception 'wrong_game_phase'; end if;
    select * into v_vote_row from private.votes
    where round_id = v_round.id and player_id = v_player.id for update;
    if not found then raise exception 'two_chips_required'; end if;
    if v_vote_row.confirmed then return jsonb_build_object('ok', true, 'alreadyConfirmed', true); end if;
    select coalesce(sum(e.value::integer), 0)::integer into v_vote_total
    from jsonb_each_text(v_vote_row.allocations) as e(key, value);
    if v_vote_total <> 2 then raise exception 'two_chips_required'; end if;
    update private.votes set confirmed = true, updated_at = now() where id = v_vote_row.id;
    perform private.publish_room(v_room.id);
    return jsonb_build_object('ok', true);
  end if;

  if p_action = 'reveal_results' then
    if v_room.phase = 'results' then
      return jsonb_build_object('ok', true, 'alreadyRevealed', true);
    end if;
    if v_room.phase <> 'voting' then raise exception 'wrong_game_phase'; end if;
    select count(*)::integer into v_confirmed
    from private.votes where round_id = v_round.id and confirmed = true;
    if v_confirmed <> v_room.player_count - 1 then raise exception 'votes_not_complete'; end if;

    v_answer_id := v_round.judge_selected_answer_id;
    select coalesce(sum((v.allocations ->> v_answer_id::text)::integer), 0)::integer
    into v_total_chips
    from private.votes v where v.round_id = v_round.id;

    for v_round_player in
      select * from private.players where room_id = v_room.id order by seat
    loop
      if v_round_player.id = v_round.judge_player_id then
        v_points := least(3, v_total_chips);
      else
        select count(*)::integer into v_author_bonus
        from private.answers a
        where a.round_id = v_round.id
          and a.player_id = v_round_player.id
          and a.id = v_answer_id;
        select coalesce((v.allocations ->> v_answer_id::text)::integer, 0)
        into v_player_chips
        from private.votes v
        where v.round_id = v_round.id and v.player_id = v_round_player.id;
        v_player_chips := coalesce(v_player_chips, 0);
        v_points := v_author_bonus + v_player_chips;
      end if;
      update private.players set score = score + v_points
      where id = v_round_player.id returning score into v_new_score;
      v_points_json := v_points_json || jsonb_build_array(jsonb_build_object(
        'seat', v_round_player.seat,
        'name', v_round_player.name,
        'points', v_points,
        'totalScore', v_new_score
      ));
    end loop;

    select coalesce(jsonb_agg(jsonb_build_object(
      'id', a.id, 'text', a.answer_text, 'authorName', p.name, 'authorSeat', p.seat
    ) order by ordered_answers.ordinality), '[]'::jsonb)
    into v_answers_json
    from unnest(v_round.answers_order) with ordinality as ordered_answers(answer_id, ordinality)
    join private.answers a on a.id = ordered_answers.answer_id
    join private.players p on p.id = a.player_id;

    select coalesce(jsonb_agg(jsonb_build_object(
      'seat', p.seat,
      'name', p.name,
      'allocations', coalesce((
        select jsonb_agg(jsonb_build_object('answerId', e.key, 'count', e.value::integer))
        from jsonb_each_text(v.allocations) as e(key, value)
      ), '[]'::jsonb)
    ) order by p.seat), '[]'::jsonb)
    into v_votes_json
    from private.votes v
    join private.players p on p.id = v.player_id
    where v.round_id = v_round.id;

    select coalesce(jsonb_agg(jsonb_build_object(
      'rank', ranked.rank_no, 'seat', ranked.seat, 'name', ranked.name, 'score', ranked.score
    ) order by ranked.score desc, ranked.seat), '[]'::jsonb)
    into v_scoreboard
    from (
      select p.seat, p.name, p.score,
             dense_rank() over (order by p.score desc) as rank_no
      from private.players p where p.room_id = v_room.id
    ) ranked;

    v_result := jsonb_build_object(
      'chosenAnswerId', v_answer_id,
      'answers', v_answers_json,
      'votes', v_votes_json,
      'points', v_points_json,
      'scoreboard', v_scoreboard,
      'noAnswers', false
    );
    update private.rounds
    set revealed_payload = v_result, revealed_at = now()
    where id = v_round.id and revealed_at is null;
    update private.rooms set phase = 'results' where id = v_room.id;
    perform private.publish_room(v_room.id);
    return jsonb_build_object('ok', true);
  end if;

  if p_action = 'next_round' then
    if v_room.phase <> 'results' then raise exception 'wrong_game_phase'; end if;
    if v_room.round_no >= 12 then
      update private.rooms set status = 'finished', phase = 'finished' where id = v_room.id;
      perform private.publish_room(v_room.id);
      return jsonb_build_object('ok', true, 'finished', true);
    end if;

    v_next_round := v_room.round_no + 1;
    v_judge_seat := mod(v_next_round - 1, v_room.player_count);
    select * into v_target from private.players
    where room_id = v_room.id and seat = v_judge_seat;

    select card_id into v_card_id
    from private.room_deck
    where room_id = v_room.id and used = false
    order by draw_order limit 1 for update;
    if v_card_id is null then raise exception 'cards_exhausted'; end if;
    update private.room_deck set used = true where room_id = v_room.id and card_id = v_card_id;
    select questions into v_questions from private.question_cards where card_id = v_card_id;
    insert into private.rounds(room_id, round_no, judge_player_id, card_id, questions)
    values (v_room.id, v_next_round, v_target.id, v_card_id, v_questions);
    update private.rooms set round_no = v_next_round, phase = 'choose_question' where id = v_room.id;
    perform private.publish_room(v_room.id);
    return jsonb_build_object('ok', true, 'roundNumber', v_next_round);
  end if;

  raise exception 'unknown_action';
end;
$$;

create or replace function public.api_action(p_user_id uuid, p_action text, p_payload jsonb)
returns jsonb
language sql
security definer
set search_path = ''
as $$
  select private.api_action(p_user_id, p_action, p_payload);
$$;

revoke all on function private.publish_room(uuid) from public, anon, authenticated;
revoke all on function private.api_action(uuid, text, jsonb) from public, anon, authenticated;
revoke all on function public.api_get_game_state(uuid, text) from public, anon, authenticated;
revoke all on function public.api_action(uuid, text, jsonb) from public, anon, authenticated;
grant execute on function public.api_get_game_state(uuid, text) to service_role;
grant execute on function public.api_action(uuid, text, jsonb) to service_role;
