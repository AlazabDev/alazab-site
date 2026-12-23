-- Isolated projects/ranges on the existing AUF review links; legacy links retain 1..120.
ALTER TABLE public.share_links ADD COLUMN IF NOT EXISTS first_receipt_number smallint NOT NULL DEFAULT 1,
 ADD COLUMN IF NOT EXISTS last_receipt_number smallint NOT NULL DEFAULT 120;
ALTER TABLE public.share_links ADD CONSTRAINT share_links_auf_receipt_range_check CHECK (first_receipt_number > 0 AND last_receipt_number >= first_receipt_number AND last_receipt_number-first_receipt_number < 120);
ALTER TABLE public.auf_review_sessions DROP CONSTRAINT auf_review_sessions_current_receipt_number_check;
ALTER TABLE public.auf_review_sessions ADD CONSTRAINT auf_review_sessions_current_receipt_number_check CHECK (current_receipt_number >= 1);
CREATE FUNCTION public._auf_review_bounds(p_session_token uuid)
RETURNS TABLE(first_receipt_number smallint,last_receipt_number smallint)
LANGUAGE plpgsql SECURITY INVOKER SET search_path = public, pg_temp AS $$
BEGIN
  RETURN QUERY SELECT l.first_receipt_number,l.last_receipt_number FROM public.share_links l
  WHERE l.id=public._assert_auf_share_session(p_session_token);
  IF NOT FOUND THEN RAISE EXCEPTION 'review_project_not_found'; END IF;
END $$;
REVOKE ALL ON FUNCTION public._auf_review_bounds(uuid) FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION public._auf_review_bootstrap_core(p_session_token uuid, p_reviewer_name text DEFAULT NULL::text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
declare
  v_first integer;
  v_last integer;
  v_total integer;
  v_session public.auf_review_sessions%rowtype;
  v_completed int;
  v_correct int;
  v_incorrect int;
  v_next int;
  v_current_done boolean;
begin
  select b.first_receipt_number, b.last_receipt_number into v_first, v_last
  from public._auf_review_bounds(p_session_token) b;
  select count(*) into v_total from public.auf_maintenance_receipts where receipt_number between v_first and v_last;
  if v_total=0 then raise exception 'review_project_empty'; end if;
  insert into public.auf_review_sessions(session_token, reviewer_name, current_receipt_number)
  values (p_session_token, nullif(btrim(p_reviewer_name),''), v_first)
  on conflict (session_token) do update
    set reviewer_name = coalesce(nullif(btrim(excluded.reviewer_name),''), public.auf_review_sessions.reviewer_name),
        last_activity_at = now(),
        updated_at = now()
  returning * into v_session;

  select
    count(*) filter (where r.status='completed'),
    count(*) filter (where r.status='completed' and r.review_result='correct'),
    count(*) filter (where r.status='completed' and r.review_result='incorrect')
  into v_completed, v_correct, v_incorrect
  from public.auf_receipt_reviews r
  where r.session_id = v_session.id;

  select exists(
    select 1
    from public.auf_receipt_reviews r
    join public.auf_maintenance_receipts m on m.id=r.receipt_id
    where r.session_id=v_session.id
      and m.receipt_number=v_session.current_receipt_number
      and r.status='completed'
  ) into v_current_done;

  if v_completed < v_total and not v_current_done and v_session.current_receipt_number between v_first and v_last then
    v_next := v_session.current_receipt_number;
  else
    select m.receipt_number
    into v_next
    from public.auf_maintenance_receipts m
    where m.receipt_number between v_first and v_last
      and not exists (
      select 1
      from public.auf_receipt_reviews r
      where r.session_id = v_session.id
        and r.receipt_id = m.id
        and r.status = 'completed'
    )
    order by m.receipt_number
    limit 1;
  end if;

  if v_next is null then v_next := v_last; end if;

  update public.auf_review_sessions
  set current_receipt_number = v_next,
      completed_count = v_completed,
      correct_count = v_correct,
      incorrect_count = v_incorrect,
      status = case when v_completed = v_total then 'completed' else 'in_progress' end,
      completed_at = case when v_completed = v_total then coalesce(completed_at, now()) else null end,
      last_activity_at = now(),
      updated_at = now()
  where id = v_session.id
  returning * into v_session;

  return jsonb_build_object(
    'session_id', v_session.id,
    'reviewer_name', v_session.reviewer_name,
    'status', v_session.status,
    'current_receipt_number', v_session.current_receipt_number,
    'completed_count', v_session.completed_count,
    'correct_count', v_session.correct_count,
    'incorrect_count', v_session.incorrect_count,
    'total_count', v_total,
    'started_at', v_session.started_at,
    'last_activity_at', v_session.last_activity_at,
    'completed_at', v_session.completed_at,
    'is_complete', v_session.status = 'completed'
  );
end;
$function$;

CREATE OR REPLACE FUNCTION public._auf_review_save_core(p_session_token uuid, p_receipt_number integer, p_result text, p_error_comment text DEFAULT NULL::text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
declare
  v_first integer;
  v_last integer;
  v_total integer;
  v_session public.auf_review_sessions%rowtype;
  v_receipt public.auf_maintenance_receipts%rowtype;
  v_completed int;
  v_correct int;
  v_incorrect int;
  v_next int;
  v_done boolean;
  v_item_notes_count int;
begin
  select b.first_receipt_number, b.last_receipt_number into v_first, v_last
  from public._auf_review_bounds(p_session_token) b;
  if p_receipt_number < v_first or p_receipt_number > v_last then
    raise exception 'receipt_number_out_of_scope';
  end if;
  select count(*) into v_total from public.auf_maintenance_receipts where receipt_number between v_first and v_last;
  if p_result not in ('correct','incorrect') then
    raise exception 'invalid_review_result';
  end if;

  if p_result = 'incorrect' and nullif(btrim(p_error_comment),'') is null then
    raise exception 'error_comment_required';
  end if;

  select *
  into v_session
  from public.auf_review_sessions
  where session_token = p_session_token;

  if not found then
    raise exception 'review_session_not_found';
  end if;

  select *
  into v_receipt
  from public.auf_maintenance_receipts
  where receipt_number = p_receipt_number;

  if not found then
    raise exception 'receipt_not_found';
  end if;

  select count(*)
  into v_item_notes_count
  from public.auf_receipt_item_reviews n
  where n.session_id = v_session.id
    and n.receipt_id = v_receipt.id;

  if p_result = 'correct' and v_item_notes_count > 0 then
    raise exception 'item_notes_require_incorrect';
  end if;

  insert into public.auf_receipt_reviews(
    session_id,
    receipt_id,
    receipt_code,
    status,
    review_result,
    error_comment,
    completed_at,
    updated_at
  )
  values (
    v_session.id,
    v_receipt.id,
    v_receipt.receipt_code,
    'completed',
    p_result,
    case when p_result='incorrect' then btrim(p_error_comment) else null end,
    now(),
    now()
  )
  on conflict (session_id, receipt_id) do update
    set status='completed',
        review_result=excluded.review_result,
        error_comment=excluded.error_comment,
        completed_at=now(),
        updated_at=now();

  select count(*) filter (where status='completed'),
         count(*) filter (where status='completed' and review_result='correct'),
         count(*) filter (where status='completed' and review_result='incorrect')
  into v_completed, v_correct, v_incorrect
  from public.auf_receipt_reviews
  where session_id=v_session.id;

  v_done := v_completed = v_total;

  if not v_done then
    select m.receipt_number
    into v_next
    from public.auf_maintenance_receipts m
    where m.receipt_number between v_first and v_last
      and m.receipt_number > p_receipt_number
      and not exists (
        select 1
        from public.auf_receipt_reviews r
        where r.session_id=v_session.id
          and r.receipt_id=m.id
          and r.status='completed'
      )
    order by m.receipt_number
    limit 1;

    if v_next is null then
      select m.receipt_number
      into v_next
      from public.auf_maintenance_receipts m
      where m.receipt_number between v_first and v_last
      and not exists (
        select 1
        from public.auf_receipt_reviews r
        where r.session_id=v_session.id
          and r.receipt_id=m.id
          and r.status='completed'
      )
      order by m.receipt_number
      limit 1;
    end if;
  else
    v_next := p_receipt_number;
  end if;

  update public.auf_review_sessions
  set current_receipt_number=v_next,
      completed_count=v_completed,
      correct_count=v_correct,
      incorrect_count=v_incorrect,
      status=case when v_done then 'completed' else 'in_progress' end,
      completed_at=case when v_done then coalesce(completed_at,now()) else null end,
      last_activity_at=now(),
      updated_at=now()
  where id=v_session.id;

  return jsonb_build_object(
    'ok',true,
    'completed_count',v_completed,
    'correct_count',v_correct,
    'incorrect_count',v_incorrect,
    'total_count',v_total,
    'next_receipt_number',v_next,
    'is_complete',v_done
  );
end;
$function$;

CREATE OR REPLACE FUNCTION public._auf_review_touch_core(p_session_token uuid, p_receipt_number integer)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
declare
  v_first integer;
  v_last integer;
  v_session public.auf_review_sessions%rowtype;
  v_receipt public.auf_maintenance_receipts%rowtype;
begin
  select b.first_receipt_number, b.last_receipt_number into v_first, v_last
  from public._auf_review_bounds(p_session_token) b;
  if p_receipt_number < v_first or p_receipt_number > v_last then
    raise exception 'receipt_number_out_of_scope';
  end if;

  select * into v_session
  from public.auf_review_sessions
  where session_token = p_session_token;

  if not found then
    raise exception 'review_session_not_found';
  end if;

  select * into v_receipt
  from public.auf_maintenance_receipts
  where receipt_number = p_receipt_number;

  if not found then
    raise exception 'receipt_not_found';
  end if;

  insert into public.auf_receipt_reviews(session_id, receipt_id, receipt_code, status)
  values (v_session.id, v_receipt.id, v_receipt.receipt_code, 'in_progress')
  on conflict (session_id, receipt_id) do update
    set updated_at = now();

  update public.auf_review_sessions
  set current_receipt_number = p_receipt_number,
      last_activity_at = now(),
      updated_at = now()
  where id = v_session.id;

  return jsonb_build_object('ok', true, 'current_receipt_number', p_receipt_number);
end;
$function$;

CREATE OR REPLACE FUNCTION public._auf_review_draft_core(p_session_token uuid, p_receipt_number integer, p_result text DEFAULT NULL::text, p_error_comment text DEFAULT NULL::text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
declare
  v_first integer;
  v_last integer;
  v_session public.auf_review_sessions%rowtype;
  v_receipt public.auf_maintenance_receipts%rowtype;
begin
  select b.first_receipt_number, b.last_receipt_number into v_first, v_last
  from public._auf_review_bounds(p_session_token) b;
  if p_receipt_number < v_first or p_receipt_number > v_last then
    raise exception 'receipt_number_out_of_scope';
  end if;
  if p_result is not null and p_result not in ('correct','incorrect') then
    raise exception 'invalid_review_result';
  end if;

  select * into v_session
  from public.auf_review_sessions
  where session_token = p_session_token;
  if not found then raise exception 'review_session_not_found'; end if;

  select * into v_receipt
  from public.auf_maintenance_receipts
  where receipt_number = p_receipt_number;
  if not found then raise exception 'receipt_not_found'; end if;

  insert into public.auf_receipt_reviews(
    session_id, receipt_id, receipt_code, status, review_result, error_comment, updated_at
  ) values (
    v_session.id, v_receipt.id, v_receipt.receipt_code, 'in_progress', p_result,
    nullif(btrim(p_error_comment),''), now()
  )
  on conflict (session_id, receipt_id) do update
    set review_result = excluded.review_result,
        error_comment = excluded.error_comment,
        updated_at = now()
    where public.auf_receipt_reviews.status <> 'completed';

  update public.auf_review_sessions
  set current_receipt_number = p_receipt_number,
      last_activity_at = now(),
      updated_at = now()
  where id = v_session.id;

  return jsonb_build_object('ok',true,'current_receipt_number',p_receipt_number,'saved_at',now());
end;
$function$;

CREATE OR REPLACE FUNCTION public.auf_review_set_item_note(p_session_token uuid, p_receipt_number integer, p_line_no integer, p_comment text DEFAULT NULL::text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
declare
  v_first integer;
  v_last integer;
  v_session public.auf_review_sessions%rowtype;
  v_receipt public.auf_maintenance_receipts%rowtype;
  v_comment text;
begin
  select b.first_receipt_number, b.last_receipt_number into v_first, v_last
  from public._auf_review_bounds(p_session_token) b;
  if p_receipt_number < v_first or p_receipt_number > v_last then
    raise exception 'receipt_number_out_of_scope';
  end if;
  perform public._assert_auf_share_permission(p_session_token, 'review');

  select * into v_session
  from public.auf_review_sessions
  where session_token = p_session_token;
  if not found then raise exception 'review_session_not_found'; end if;

  select * into v_receipt
  from public.auf_maintenance_receipts
  where receipt_number = p_receipt_number;
  if not found then raise exception 'receipt_not_found'; end if;

  if p_line_no < 1 or p_line_no > greatest(v_receipt.items_count, 1) then
    raise exception 'item_line_out_of_range';
  end if;

  v_comment := nullif(btrim(p_comment), '');

  if v_comment is null then
    delete from public.auf_receipt_item_reviews
    where session_id = v_session.id
      and receipt_id = v_receipt.id
      and line_no = p_line_no;
  else
    insert into public.auf_receipt_item_reviews(session_id, receipt_id, line_no, comment)
    values (v_session.id, v_receipt.id, p_line_no, v_comment)
    on conflict (session_id, receipt_id, line_no) do update
      set comment = excluded.comment,
          updated_at = now();
  end if;

  update public.auf_review_sessions
  set current_receipt_number = p_receipt_number,
      last_activity_at = now(),
      updated_at = now()
  where id = v_session.id;

  return jsonb_build_object(
    'ok', true,
    'receipt_number', p_receipt_number,
    'line_no', p_line_no,
    'comment', v_comment,
    'saved_at', now()
  );
end;
$function$;

CREATE OR REPLACE FUNCTION public._auf_review_report_core(p_session_token uuid)
 RETURNS jsonb
 LANGUAGE sql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
  select jsonb_build_object(
    'session', jsonb_build_object(
      'reviewer_name', s.reviewer_name,
      'status', s.status,
      'completed_count', s.completed_count,
      'correct_count', s.correct_count,
      'incorrect_count', s.incorrect_count,
      'started_at', s.started_at,
      'completed_at', s.completed_at
    ),
    'rows', (
      select jsonb_agg(
        jsonb_build_object(
          'receipt_number', m.receipt_number,
          'receipt_code', m.receipt_code,
          'receipt_date', m.receipt_date,
          'branch', m.branch,
          'items_count', m.items_count,
          'items', m.items,
          'subtotal', m.subtotal,
          'vat_14', m.vat_14,
          'withholding_1', m.withholding_1,
          'net_total', m.net_total,
          'image_url', null,
          'review_status', coalesce(r.status,'pending'),
          'review_result', r.review_result,
          'error_comment', r.error_comment,
          'item_notes', coalesce((
            select jsonb_agg(
              jsonb_build_object(
                'line_no', n.line_no,
                'comment', n.comment,
                'updated_at', n.updated_at
              )
              order by n.line_no
            )
            from public.auf_receipt_item_reviews n
            where n.session_id = s.id
              and n.receipt_id = m.id
          ), '[]'::jsonb),
          'reviewed_at', r.completed_at
        )
        order by m.receipt_number
      )
      from public.auf_maintenance_receipts m
      left join public.auf_receipt_reviews r
        on r.receipt_id = m.id
       and r.session_id = s.id
      where m.receipt_number between (select first_receipt_number from public._auf_review_bounds(p_session_token)) and (select last_receipt_number from public._auf_review_bounds(p_session_token))
    )
  )
  from public.auf_review_sessions s
  where s.session_token = p_session_token;
$function$;

CREATE OR REPLACE FUNCTION public.auf_review_get_item_notes(p_session_token uuid, p_receipt_number integer)
 RETURNS jsonb
 LANGUAGE sql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
  select coalesce(
    jsonb_agg(
      jsonb_build_object(
        'line_no', n.line_no,
        'comment', n.comment,
        'updated_at', n.updated_at
      )
      order by n.line_no
    ) filter (where n.line_no is not null),
    '[]'::jsonb
  )
  from public.auf_review_sessions s
  join public.auf_maintenance_receipts m
    on m.receipt_number = p_receipt_number
  left join public.auf_receipt_item_reviews n
    on n.session_id = s.id
   and n.receipt_id = m.id
  where s.session_token = p_session_token
    and public._assert_auf_share_permission(p_session_token, 'view') is not null
    and m.receipt_number between (select first_receipt_number from public._auf_review_bounds(p_session_token)) and (select last_receipt_number from public._auf_review_bounds(p_session_token));
$function$;

CREATE OR REPLACE FUNCTION public.auf_share_get_receipts(p_session_token uuid, p_device_id text)
 RETURNS TABLE(id bigint, receipt_number smallint, receipt_code text, receipt_date date, branch text, items_count smallint, total_quantity numeric, subtotal numeric, vat_14 numeric, total_with_vat numeric, withholding_1 numeric, net_total numeric, items jsonb)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
begin
  perform public._assert_auf_share_permission(p_session_token, 'view');

  if p_device_id is null or btrim(p_device_id) = '' then
    raise exception 'share_device_required';
  end if;

  perform public.validate_auf_share_session(p_session_token, p_device_id);

  return query
  select
    r.id,
    r.receipt_number,
    r.receipt_code,
    r.receipt_date,
    r.branch,
    r.items_count,
    r.total_quantity,
    r.subtotal,
    r.vat_14,
    round((r.subtotal + r.vat_14)::numeric, 2) as total_with_vat,
    r.withholding_1,
    r.net_total,
    r.items
  from public.auf_maintenance_receipts r
  where r.receipt_number between (select first_receipt_number from public._auf_review_bounds(p_session_token)) and (select last_receipt_number from public._auf_review_bounds(p_session_token))
  order by r.receipt_number;
end;
$function$;

CREATE OR REPLACE FUNCTION public.validate_auf_share_session(p_session_token uuid, p_device_id text DEFAULT NULL::text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
declare
  v_link_id uuid;
  v_session public.share_access_sessions%rowtype;
  v_link public.share_links%rowtype;
begin
  v_link_id := public._assert_auf_share_session(p_session_token);

  select * into v_session from public.share_access_sessions where id = p_session_token;
  if p_device_id is not null and btrim(p_device_id) <> v_session.device_id then
    raise exception 'share_device_mismatch';
  end if;

  select * into v_link from public.share_links where id = v_link_id;

  return jsonb_build_object(
    'ok', true,
    'session_token', v_session.id,
    'resource', v_link.resource,
    'permissions', v_link.permissions,
    'expires_at', v_session.expires_at,
    'first_receipt_number', v_link.first_receipt_number,
    'last_receipt_number', v_link.last_receipt_number,
    'target_path', '/receipts'
  );
end;
$function$;

