import { notFound } from 'next/navigation';
import { requireAdmin } from '../../../lib/supabase/server';
import ApplicationsClient from '../applications/ApplicationsClient';
import { getApplicationRows, getClassQueues } from '../applications/data';

export default async function WaitingListPage({
  searchParams,
}: {
  searchParams: Promise<{ classId?: string }>;
}) {
  const { supabase } = await requireAdmin();
  const { classId } = await searchParams;
  const classes = await getClassQueues(supabase);
  const current = classes.find(c => c.id === classId);
  if (classId && !current) notFound();
  const queues = classes.filter(c => c.active || c.waiting > 0);
  const rows = current ? await getApplicationRows(supabase, classes, current.id, true) : [];

  return (
    <>
      <div className="topbar">
        <div>
          <h1>Waiting List</h1>
          <p className="subtitle">Review students by class. Places are filled only when an administrator accepts a student.</p>
        </div>
        <a className="btn btn-outline" href={current ? '/admin/waiting-list' : '/admin/applications'}>
          {current ? 'All waiting lists' : 'Applications'}
        </a>
      </div>
      {current ? (
        <>
          <div className="section-head">
            <div>
              <h2>{current.label}</h2>
              <p className="small">Earliest application first · {current.occupied} of {current.capacity} places taken · {current.waiting} waiting</p>
            </div>
            <span className={current.available ? 'badge green' : 'badge amber'}>
              {!current.active ? 'Archived' : current.available === 0 ? 'Class full' :
                `${current.available} ${current.available === 1 ? 'place' : 'places'} available`}
            </span>
          </div>
          <ApplicationsClient key={current.id} rows={rows} queue={current} />
        </>
      ) : (
        <>
          {!queues.some(c => c.waiting) && <p className="notice success">No students are waiting. Use Applications to move pending students to a waiting list.</p>}
          <div className="table-wrap" role="region" aria-label="Class waiting lists" tabIndex={0}>
            <table>
              <thead><tr><th>Class</th><th>Capacity</th><th>Places taken</th><th>Available</th><th>Waiting</th><th>Action</th></tr></thead>
              <tbody>
                {queues.map(c => (
                  <tr key={c.id}>
                    <td><strong>{c.label}</strong>{!c.active && ' (archived)'}</td>
                    <td>{c.capacity}</td>
                    <td>{c.occupied}</td>
                    <td><span className={c.available ? 'badge green' : 'badge grey'}>{c.available}</span></td>
                    <td>{c.waiting}</td>
                    <td>
                      <a className={c.waiting && c.available ? 'btn btn-primary' : 'btn btn-outline'}
                        href={`/admin/waiting-list?classId=${c.id}`} aria-label={`View waiting list for ${c.label}`}>
                        View list
                      </a>
                    </td>
                  </tr>
                ))}
                {!queues.length && <tr><td colSpan={6}>No classes to show.</td></tr>}
              </tbody>
            </table>
          </div>
          <p className="small">Places taken include suspended enrolments, which still reserve a place.</p>
        </>
      )}
    </>
  );
}
