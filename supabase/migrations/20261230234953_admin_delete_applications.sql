-- Keep the original snapshot and delivery references. A deletion is not a
-- decline or an enrolment change, and must not send a decision email.
alter table public.applications add column deleted_at timestamptz;

-- Hide deleted rows from *all* ordinary API queries, including counts and
-- the existing invoker-based decision functions. Prevent direct soft deletes.
create policy applications_live_only on public.applications
as restrictive for all to authenticated
using (deleted_at is null) with check (deleted_at is null);

create unique index applications_live_student_class_idx
  on public.applications (student_id, class_id) where deleted_at is null;
alter table public.applications drop constraint applications_student_id_class_id_key;

create function private.admin_delete_applications_v1(p_application_ids uuid[])
returns integer
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_actor uuid := auth.uid();
  v_count integer;
begin
  if v_actor is null or coalesce(auth.jwt()->'app_metadata'->>'role', '')
      not in ('admin', 'super_admin') then
    raise exception 'Administrator access required' using errcode = '42501';
  end if;

  if p_application_ids is null or cardinality(p_application_ids) not between 1 and 100
     or cardinality(p_application_ids) <> (
       select count(distinct id) from unnest(p_application_ids) as requested(id)
     ) then
    raise exception 'Select between 1 and 100 distinct applications';
  end if;

  -- Match the class / application lock order used by bulk acceptance.
  perform c.id from public.classes c
  where c.id in (
    select a.class_id from public.applications a where a.id = any(p_application_ids)
  )
  order by c.id for update;

  perform a.id from public.applications a
  where a.id = any(p_application_ids) and a.deleted_at is null
    and a.status in ('pending', 'declined', 'waitlisted', 'withdrawn')
    and not exists (
      select 1 from public.enrolments e
      where e.student_id = a.student_id and e.class_id = a.class_id
        and e.status in ('enrolled', 'suspended')
    )
  order by a.class_id, a.submitted_at, a.id for update;
  get diagnostics v_count = row_count;
  if v_count <> cardinality(p_application_ids) then
    raise exception 'An application is missing, already accepted or linked to a current enrolment';
  end if;

  -- Do not race the mail worker or alter delivery history for sent messages.
  perform d.id from private.email_deliveries d
  where d.application_id = any(p_application_ids)
    and d.dispatch_status in ('queued', 'retry_scheduled', 'processing')
  order by d.id for update;
  if exists (
    select 1 from private.email_deliveries d
    where d.application_id = any(p_application_ids) and d.dispatch_status = 'processing'
  ) then
    raise exception 'An application email is being sent. Please try again shortly.'
      using errcode = '55P03';
  end if;

  update private.email_deliveries
  set dispatch_status = 'blocked', last_error_code = 'superseded',
      last_error_message = 'The application was deleted.', updated_at = now()
  where application_id = any(p_application_ids)
    and dispatch_status in ('queued', 'retry_scheduled');

  insert into public.audit_log (actor_id, entity_type, entity_id, action, old_values, new_values)
  select v_actor, 'application', a.id::text, 'application_deleted',
         jsonb_build_object('status', a.status, 'waitlist_position', a.waitlist_position),
         jsonb_build_object('deleted_at', now(), 'status', 'withdrawn')
  from public.applications a where a.id = any(p_application_ids);

  -- A withdrawn state also prevents the worker from claiming a stale email
  -- if an operator retries an older failed delivery after deletion.
  update public.applications
  set deleted_at = now(), status = 'withdrawn', waitlist_position = null
  where id = any(p_application_ids);

  return v_count;
end;
$$;

revoke all on function private.admin_delete_applications_v1(uuid[])
  from public, anon, service_role;
grant execute on function private.admin_delete_applications_v1(uuid[]) to authenticated;

create function public.admin_delete_applications(p_application_ids uuid[])
returns integer
language sql
security invoker
set search_path = ''
as $$
  select private.admin_delete_applications_v1(p_application_ids);
$$;

revoke all on function public.admin_delete_applications(uuid[]) from public, anon, service_role;
grant execute on function public.admin_delete_applications(uuid[]) to authenticated;

-- Reapply using a fresh ID. Both intake paths bypass ordinary SELECT policies,
-- so their duplicate lookups and conflict targets must use the live index.
-- Same validation and permissions as 20260815051811 and 20260813153923.
create or replace function private.student_submit_class_application_v1(
  p_class_id uuid,
  p_first_name text,
  p_last_name text,
  p_date_of_birth date,
  p_phone_number text,
  p_guardian_full_name text default null,
  p_guardian_phone_number text default null,
  p_medical_learning_allergy_notes text default null,
  p_previous_studies text default null,
  p_whatsapp_opt_in boolean default false,
  p_privacy_notice_version text default null
)
returns table (
  result text,
  application_id uuid,
  application_status text
)
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_actor uuid := auth.uid();
  v_auth_email text;
  v_first_name text := btrim(coalesce(p_first_name, ''));
  v_last_name text := btrim(coalesce(p_last_name, ''));
  v_phone_number text := btrim(coalesce(p_phone_number, ''));
  v_guardian_name text := nullif(btrim(coalesce(p_guardian_full_name, '')), '');
  v_guardian_phone text := nullif(btrim(coalesce(p_guardian_phone_number, '')), '');
  v_wellbeing text := nullif(btrim(coalesce(p_medical_learning_allergy_notes, '')), '');
  v_previous_studies text := nullif(btrim(coalesce(p_previous_studies, '')), '');
  v_class_active boolean;
  v_registration_enabled boolean;
  v_registration_opens_at timestamptz;
  v_registration_closes_at timestamptz;
  v_application_id uuid;
  v_application_status public.application_status;
begin
  if v_actor is null then
    raise exception 'Authentication required' using errcode = '42501';
  end if;

  if coalesce(auth.jwt()->'app_metadata'->>'role', 'student') <> 'student' then
    raise exception 'Student access required' using errcode = '42501';
  end if;

  select u.email
  into v_auth_email
  from public.profiles p
  join auth.users u on u.id = p.id
  where p.id = v_actor
    and p.role = 'student'::public.user_role
    and nullif(btrim(u.email), '') is not null
    and u.email_confirmed_at is not null;

  if not found then
    raise exception 'Confirmed student access required'
      using errcode = '42501';
  end if;

  if p_class_id is null then
    raise exception 'Class is required';
  end if;

  if char_length(v_first_name) not between 1 and 100
     or v_first_name ~ '[[:cntrl:]]' then
    raise exception 'Invalid first name';
  end if;

  if char_length(v_last_name) not between 1 and 100
     or v_last_name ~ '[[:cntrl:]]' then
    raise exception 'Invalid last name';
  end if;

  if p_date_of_birth is null
     or p_date_of_birth < date '1900-01-01'
     or p_date_of_birth >= current_date then
    raise exception 'Invalid date of birth';
  end if;

  if char_length(v_phone_number) not between 1 and 50
     or v_phone_number !~ '^[-0-9+(). ]+$'
     or char_length(regexp_replace(v_phone_number, '[^0-9]', '', 'g')) not between 8 and 15
     or char_length(v_phone_number) - char_length(replace(v_phone_number, '+', '')) > 1
     or position('+' in v_phone_number) > 1 then
    raise exception 'Invalid phone number';
  end if;

  if (v_guardian_name is null) <> (v_guardian_phone is null) then
    raise exception 'Guardian name and phone must be supplied together';
  end if;

  if v_guardian_name is not null
     and (char_length(v_guardian_name) > 100 or v_guardian_name ~ '[[:cntrl:]]') then
    raise exception 'Invalid guardian name';
  end if;

  if v_guardian_phone is not null
     and (
       char_length(v_guardian_phone) > 50
       or v_guardian_phone !~ '^[-0-9+(). ]+$'
       or char_length(regexp_replace(v_guardian_phone, '[^0-9]', '', 'g')) not between 8 and 15
       or char_length(v_guardian_phone) - char_length(replace(v_guardian_phone, '+', '')) > 1
       or position('+' in v_guardian_phone) > 1
     ) then
    raise exception 'Invalid guardian phone number';
  end if;

  if v_wellbeing is not null and char_length(v_wellbeing) > 2000 then
    raise exception 'Wellbeing notes are too long';
  end if;

  if v_previous_studies is not null and char_length(v_previous_studies) > 2000 then
    raise exception 'Previous studies are too long';
  end if;

  if p_privacy_notice_version is distinct from '2026-08-14' then
    raise exception 'Privacy consent is required';
  end if;

  -- The class row is the authoritative choice. Lock it before checking the
  -- application so class setting changes and submissions have one clear order.
  select
    c.active,
    c.registration_enabled,
    c.registration_opens_at,
    c.registration_closes_at
  into
    v_class_active,
    v_registration_enabled,
    v_registration_opens_at,
    v_registration_closes_at
  from public.classes c
  where c.id = p_class_id
  for update;

  if not found or not v_class_active then
    raise exception 'Class is not active';
  end if;

  if not v_registration_enabled then
    raise exception 'Class registration is not enabled';
  end if;

  if v_registration_opens_at is not null and now() < v_registration_opens_at then
    raise exception 'Class registration has not opened';
  end if;

  if v_registration_closes_at is not null and now() > v_registration_closes_at then
    raise exception 'Class registration has closed';
  end if;

  select a.id, a.status
  into v_application_id, v_application_status
  from public.applications a
  where a.deleted_at is null
    and a.student_id = v_actor
    and a.class_id = p_class_id
  for update;

  if found then
    return query
    select 'already_exists'::text, v_application_id, v_application_status::text;
    return;
  end if;

  insert into public.applications (
    student_id,
    class_id,
    status,
    source,
    submitted_at
  ) values (
    v_actor,
    p_class_id,
    'pending'::public.application_status,
    'student_portal',
    now()
  )
  on conflict (student_id, class_id) where deleted_at is null do nothing
  returning id, status
  into v_application_id, v_application_status;

  if v_application_id is null then
    select a.id, a.status
    into v_application_id, v_application_status
    from public.applications a
    where a.deleted_at is null
      and a.student_id = v_actor
      and a.class_id = p_class_id;

    return query
    select 'already_exists'::text, v_application_id, v_application_status::text;
    return;
  end if;

  update public.profiles
  set first_name = v_first_name,
      last_name = v_last_name,
      mobile = v_phone_number,
      date_of_birth = p_date_of_birth,
      updated_at = now()
  where id = v_actor;

  insert into public.application_registration_details (
    application_id,
    student_first_name,
    student_last_name,
    date_of_birth,
    email_address,
    phone_number,
    guardian_full_name,
    guardian_phone_number,
    medical_learning_allergy_notes,
    previous_studies,
    whatsapp_opt_in,
    privacy_notice_version,
    consented_at
  ) values (
    v_application_id,
    v_first_name,
    v_last_name,
    p_date_of_birth,
    lower(btrim(v_auth_email)),
    v_phone_number,
    v_guardian_name,
    v_guardian_phone,
    v_wellbeing,
    v_previous_studies,
    coalesce(p_whatsapp_opt_in, false),
    p_privacy_notice_version,
    now()
  );

  insert into public.audit_log (
    actor_id,
    entity_type,
    entity_id,
    action,
    new_values
  ) values (
    v_actor,
    'application',
    v_application_id::text,
    'student_application_submitted',
    jsonb_build_object(
      'student_id', v_actor,
      'class_id', p_class_id,
      'application_id', v_application_id,
      'status', v_application_status,
      'source', 'student_portal'
    )
  );

  return query
  select 'created'::text, v_application_id, v_application_status::text;
end;
$$;

create or replace function public.process_external_form_submission(
  p_submission_id uuid,
  p_actor_id uuid default null
)
returns table (
  submission_id uuid,
  result_status text,
  result_code text,
  result_application_id uuid
)
language plpgsql
security invoker
set search_path = ''
as $$
declare
  v_submission public.external_form_submissions%rowtype;
  v_student_ids uuid[];
  v_student_id uuid;
  v_class_id uuid;
  v_class_active boolean;
  v_registration_enabled boolean;
  v_registration_opens_at timestamptz;
  v_registration_closes_at timestamptz;
  v_application_id uuid;
  v_status text := 'needs_review';
  v_code text;
  v_note text;
  v_mapping_found boolean := false;
  v_attempt integer;
begin
  select s.*
  into v_submission
  from public.external_form_submissions s
  where s.id = p_submission_id
  for update;

  if not found then
    raise exception 'External form submission not found' using errcode = 'P0002';
  end if;

  if v_submission.processing_status = 'processed'
     and v_submission.application_id is not null then
    return query
    select
      v_submission.id,
      v_submission.processing_status,
      v_submission.processing_code,
      v_submission.application_id;
    return;
  end if;

  v_attempt := v_submission.attempt_count + 1;

  if jsonb_array_length(v_submission.validation_errors) > 0 then
    v_code := 'invalid_fields';
    v_note := 'One or more submitted fields could not be validated.';
  elsif nullif(btrim(v_submission.normalized_email), '') is null then
    v_code := 'missing_email';
    v_note := 'No student email address was supplied.';
  else
    select array_agg(p.id order by p.id)
    into v_student_ids
    from public.profiles p
    where p.role = 'student'::public.user_role
      and lower(btrim(p.email)) = lower(btrim(v_submission.normalized_email));

    if coalesce(cardinality(v_student_ids), 0) = 0 then
      v_code := 'student_not_found';
      v_note := 'No existing Student Portal profile matches this email address.';
    elsif cardinality(v_student_ids) > 1 then
      v_code := 'student_email_ambiguous';
      v_note := 'More than one Student Portal profile matches this email address.';
    else
      v_student_id := v_student_ids[1];

      if nullif(btrim(v_submission.selected_course), '') is null then
        v_code := 'missing_course';
        v_note := 'No course was selected.';
      else
        select m.class_id
        into v_class_id
        from public.external_form_course_mappings m
        where m.provider = v_submission.provider
          and m.external_course_name = v_submission.selected_course
          and m.active = true
        for update;

        v_mapping_found := found;

        if not v_mapping_found then
          v_code := 'course_unmatched';
          v_note := 'The submitted course does not have an exact Forms mapping.';
        elsif v_class_id is null then
          v_code := 'course_unconfigured';
          v_note := 'The course mapping has not been linked to a real class.';
        else
          select
            c.active,
            c.registration_enabled,
            c.registration_opens_at,
            c.registration_closes_at
          into
            v_class_active,
            v_registration_enabled,
            v_registration_opens_at,
            v_registration_closes_at
          from public.classes c
          where c.id = v_class_id;

          if not found then
            v_code := 'class_not_found';
            v_note := 'The mapped class no longer exists.';
          elsif not v_class_active then
            v_code := 'class_inactive';
            v_note := 'The mapped class is archived.';
          elsif not v_registration_enabled then
            v_code := 'registration_disabled';
            v_note := 'The mapped class is not accepting applications.';
          elsif v_registration_opens_at is not null
                and now() < v_registration_opens_at then
            v_code := 'registration_not_open';
            v_note := 'Registration for the mapped class has not opened.';
          elsif v_registration_closes_at is not null
                and now() > v_registration_closes_at then
            v_code := 'registration_closed';
            v_note := 'Registration for the mapped class has closed.';
          else
            select a.id
            into v_application_id
            from public.applications a
            where a.deleted_at is null
              and a.student_id = v_student_id
              and a.class_id = v_class_id;

            if found then
              v_code := 'duplicate_application';
              v_note := 'This student already has an application for the mapped class.';
            else
              insert into public.applications (
                student_id,
                class_id,
                status,
                source,
                external_response_id,
                submitted_at
              ) values (
                v_student_id,
                v_class_id,
                'pending'::public.application_status,
                'microsoft_forms',
                v_submission.external_response_id,
                coalesce(v_submission.completed_at, v_submission.received_at)
              )
              on conflict (student_id, class_id) where deleted_at is null do nothing
              returning id into v_application_id;

              if v_application_id is null then
                select a.id
                into v_application_id
                from public.applications a
                where a.deleted_at is null
                  and a.student_id = v_student_id
                  and a.class_id = v_class_id;

                v_code := 'duplicate_application';
                v_note := 'This student already has an application for the mapped class.';
              else
                v_status := 'processed';
                v_code := 'application_created';
                v_note := 'A pending application was created for administrator review.';
              end if;
            end if;
          end if;
        end if;
      end if;
    end if;
  end if;

  update public.external_form_submissions
  set processing_status = v_status,
      processing_code = v_code,
      processing_note = v_note,
      processed_at = case when v_status = 'processed' then now() else null end,
      matched_student_id = v_student_id,
      matched_class_id = v_class_id,
      application_id = v_application_id,
      attempt_count = v_attempt,
      last_attempted_at = now()
  where id = v_submission.id;

  insert into public.audit_log (
    actor_id,
    entity_type,
    entity_id,
    action,
    old_values,
    new_values
  ) values (
    p_actor_id,
    'external_form_submission',
    v_submission.id::text,
    case
      when v_attempt > 1 then 'external_form_reprocessed'
      when v_status = 'processed' then 'external_form_processed'
      else 'external_form_needs_review'
    end,
    jsonb_build_object(
      'processing_status', v_submission.processing_status,
      'processing_code', v_submission.processing_code,
      'attempt_count', v_submission.attempt_count
    ),
    jsonb_build_object(
      'processing_status', v_status,
      'processing_code', v_code,
      'attempt_count', v_attempt,
      'student_id', v_student_id,
      'class_id', v_class_id,
      'application_id', v_application_id
    )
  );

  return query
  select v_submission.id, v_status, v_code, v_application_id;
end;
$$;
