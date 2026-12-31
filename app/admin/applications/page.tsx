import { requireAdmin } from '../../../lib/supabase/server';
import ApplicationsClient from './ApplicationsClient';
import { getApplicationRows, getClassQueues } from './data';

export default async function ApplicationsPage() {
  const { supabase } = await requireAdmin();
  const classes = await getClassQueues(supabase);
  const rows = await getApplicationRows(supabase, classes);
  return (
    <>
      <div className="topbar">
        <div>
          <h1>Applications</h1>
          <p className="subtitle">Accept students or move pending applications to their class waiting list.</p>
        </div>
        <a className="btn btn-outline" href="/admin/waiting-list">Waiting List</a>
      </div>
      <ApplicationsClient rows={rows} classes={classes} />
    </>
  );
}
