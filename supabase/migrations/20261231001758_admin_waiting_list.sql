-- Keep the existing application, enrolment, notification and email workflows.
-- The portal never auto-enrols someone when a place opens.
create function public.admin_waiting_list_summary()
returns table (
  class_id uuid, class_name text, term text, active boolean,
  capacity integer, occupied integer, waiting integer, pending integer
)
language sql stable security invoker set search_path = ''
as $$
  with places as (
    select e.class_id, count(*)::integer as occupied
    from public.enrolments e
    where e.status in ('enrolled', 'suspended')
    group by e.class_id
  ), queues as (
    select a.class_id,
           count(*) filter (where a.status = 'waitlisted')::integer as waiting,
           count(*) filter (where a.status = 'pending')::integer as pending
    from public.applications a
    where a.status in ('waitlisted', 'pending')
    group by a.class_id
  )
  select c.id, c.name, c.term, c.active, c.capacity,
         coalesce(p.occupied, 0), coalesce(q.waiting, 0), coalesce(q.pending, 0)
  from public.classes c
  left join places p on p.class_id = c.id
  left join queues q on q.class_id = c.id
  where (select auth.uid()) is not null
    and (select auth.jwt()->'app_metadata'->>'role') in ('admin','super_admin')
  order by c.active desc, c.name, c.term, c.id;
$$;

revoke all on function public.admin_waiting_list_summary() from public, anon, service_role;
grant execute on function public.admin_waiting_list_summary() to authenticated;

-- An old browser must not send a rejection or accidentally withdraw an
-- accepted student when reviewing an application that has since changed.
create function private.guard_waiting_list_transition()
returns trigger language plpgsql security invoker set search_path = ''
as $$
begin
  if new.status = 'declined' then
    raise exception 'Decline has been retired. Refresh the applications page.';
  end if;
  if new.status = 'waitlisted' and old.status not in ('pending', 'waitlisted') then
    raise exception 'Only pending applications can join the waiting list.';
  end if;
  return new;
end;
$$;
revoke all on function private.guard_waiting_list_transition() from public, anon, authenticated;
create trigger guard_waiting_list_transition before update of status on public.applications
for each row when (old.status is distinct from new.status)
execute function private.guard_waiting_list_transition();

-- The decision and deletion routines lock each class before changing its queue.
-- Only clear changing positions, then fill the holes in submission order. This
-- respects the existing unique position index even when moving several places.
-- Position-only updates do not re-trigger this function or email the students.
create function private.resequence_waiting_list()
returns trigger language plpgsql security invoker set search_path = ''
as $$
declare
  v_class_id uuid := coalesce(new.class_id, old.class_id);
begin
  with ranked as (
    select id, row_number() over (order by submitted_at, id)::integer as pos
    from public.applications where class_id = v_class_id and status = 'waitlisted'
  )
  update public.applications a set waitlist_position = null
  from ranked r where a.id = r.id and a.waitlist_position <> r.pos;

  with ranked as (
    select id, row_number() over (order by submitted_at, id)::integer as pos
    from public.applications where class_id = v_class_id and status = 'waitlisted'
  )
  update public.applications a set waitlist_position = r.pos
  from ranked r where a.id = r.id and a.waitlist_position is null;
  return null;
end;
$$;
revoke all on function private.resequence_waiting_list() from public, anon, authenticated;
create trigger applications_resequence_waiting_list after update of status on public.applications
for each row when (old.status is distinct from new.status
  and (old.status = 'waitlisted' or new.status = 'waitlisted'))
execute function private.resequence_waiting_list();

-- One atomic action: pending -> waiting, or waiting -> accepted. Never
-- silently skip changed rows or partially fill a class on capacity failure.
create function public.admin_process_waiting_list(
  p_application_ids uuid[],
  p_decision text,
  p_note text default null
)
returns integer language plpgsql security invoker set search_path = ''
as $$
declare
  v_expected public.application_status;
  v_count integer;
  v_row record;
begin
  if auth.uid() is null or coalesce(auth.jwt()->'app_metadata'->>'role','')
     not in ('admin','super_admin') then
    raise exception 'Administrator access required' using errcode = '42501';
  end if;
  if p_application_ids is null or cardinality(p_application_ids) not between 1 and 100
    or (p_note is not null and cardinality(p_application_ids) <> 1) then
    raise exception 'Invalid application selection';
  end if;

  case p_decision
    when 'waitlisted' then v_expected := 'pending';
    when 'accepted' then v_expected := 'waitlisted';
    else raise exception 'Unsupported waiting list action';
  end case;

  perform c.id from public.classes c
  where c.id in (select a.class_id from public.applications a where a.id = any(p_application_ids))
  order by c.id for update;

  perform a.id from public.applications a
  join public.classes c on c.id = a.class_id
  where a.id = any(p_application_ids) and a.status = v_expected and c.active
    and not exists (
      select 1 from public.enrolments e
      where e.student_id = a.student_id and e.class_id = a.class_id
        and e.status in ('enrolled', 'suspended')
    )
  order by a.class_id, a.submitted_at, a.id for update of a;
  get diagnostics v_count = row_count;
  if v_count <> cardinality(p_application_ids) then
    raise exception 'Application selection has changed' using errcode = 'P1001';
  end if;

  for v_row in
    select a.id, n.admin_notes
    from public.applications a
    left join public.get_application_admin_notes(p_application_ids) n on n.application_id = a.id
    where a.id = any(p_application_ids)
    order by a.class_id, a.submitted_at, a.id
  loop
    -- This checks capacity while the class is locked. The notification
    -- trigger reads the updated position from the application after ranking.
    perform public.admin_decide_application(
      v_row.id, p_decision, coalesce(p_note, v_row.admin_notes)
    );
  end loop;
  return v_count;
end;
$$;
revoke all on function public.admin_process_waiting_list(uuid[],text,text)
  from public, anon, service_role;
grant execute on function public.admin_process_waiting_list(uuid[],text,text) to authenticated;
