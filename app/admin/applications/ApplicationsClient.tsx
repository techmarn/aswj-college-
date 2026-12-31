'use client';

import { useEffect, useMemo, useRef, useState, useTransition } from 'react';
import { useRouter } from 'next/navigation';
import {
  ApplicationDecision,
  ApplicationRegistrationDetails,
  acceptApplications,
  acceptApplication,
  processWaitingList,
  deleteApplications,
  getApplicationRegistrationDetails,
} from '../actions/application-actions';
import type { ClassQueue } from './data';
import { useAdminDialog } from '../useAdminDialog';
import { MAX_BULK_ACTION_SIZE } from '../../../lib/bulk-actions';

export type ApplicationAdminRow = {
  id: string;
  studentId: string;
  name: string;
  firstName: string;
  lastName: string;
  email: string;
  mobile: string;
  dateOfBirth: string | null;
  emergencyContactName: string;
  emergencyContactMobile: string;
  classId: string;
  className: string;
  classCapacity: number;
  classEnrolled: number;
  classActive: boolean;
  status: string;
  waitlistPosition: number | null;
  source: string;
  externalResponseId: string;
  submittedAt: string;
  reviewedAt: string | null;
  adminNotes: string;
};

const FILTERS = ['all', 'pending', 'accepted', 'waitlisted'] as const;

function canDelete(row: ApplicationAdminRow) {
  return ['pending', 'waitlisted', 'declined', 'withdrawn'].includes(row.status);
}

function withinCapacity(rows: ApplicationAdminRow[]) {
  const totals = new Map<string, number>();
  return rows.every(row => {
    const count = (totals.get(row.classId) ?? 0) + 1;
    totals.set(row.classId, count);
    return row.classActive && row.classEnrolled + count <= row.classCapacity;
  });
}

function statusLabel(value: string) {
  if (value === 'waitlisted') return 'Waiting list';
  return value ? value.charAt(0).toUpperCase() + value.slice(1).replaceAll('_', ' ') : 'Unknown';
}

function badgeClass(value: string) {
  if (value === 'accepted') return 'green';
  if (value === 'pending') return 'amber';
  if (value === 'declined') return 'red';
  if (value === 'waitlisted') return 'blue';
  return 'grey';
}

function formatDate(value: string | null) {
  if (!value) return '—';
  return new Date(value).toLocaleDateString('en-AU', {
    day: 'numeric',
    month: 'short',
    year: 'numeric',
  });
}

export default function ApplicationsClient({ rows: allRows, classes = [], queue }: {
  rows: ApplicationAdminRow[];
  classes?: ClassQueue[];
  queue?: ClassQueue;
}) {
  const [classId, setClassId] = useState('');
  const currentClass = classes.find(c => c.id === classId);
  const rows = useMemo(() => classId ? allRows.filter(row => row.classId === classId) : allRows, [allRows, classId]);
  const router = useRouter();
  const [filter, setFilter] = useState<(typeof FILTERS)[number]>(queue ? 'waitlisted' : 'pending');
  const [query, setQuery] = useState('');
  const [selected, setSelected] = useState<ApplicationAdminRow | null>(null);
  const [registrationDetails, setRegistrationDetails] = useState<ApplicationRegistrationDetails | null>(null);
  const [detailsLoading, setDetailsLoading] = useState(false);
  const [detailsError, setDetailsError] = useState('');
  const [note, setNote] = useState('');
  const [pending, startTransition] = useTransition();
  const [error, setError] = useState('');
  const [selectedIds, setSelectedIds] = useState<Set<string>>(() => new Set());
  const [bulkMessage, setBulkMessage] = useState('');
  const [bulkError, setBulkError] = useState('');
  const [deleteTargets, setDeleteTargets] = useState<ApplicationAdminRow[]>([]);
  const detailRequest = useRef(0);
  const selectAllRef = useRef<HTMLInputElement>(null);

  const counts = useMemo(() => {
    const result: Record<string, number> = { all: rows.length };
    for (const row of rows) result[row.status] = (result[row.status] ?? 0) + 1;
    return result;
  }, [rows]);

  const visible = useMemo(() => {
    const q = query.trim().toLowerCase();
    return rows.filter((row) => {
      if (filter !== 'all' && row.status !== filter) return false;
      if (!q) return true;
      return [
        row.name,
        row.email,
        row.mobile,
        row.className,
        row.id,
        row.externalResponseId,
      ].some((value) => String(value ?? '').toLowerCase().includes(q));
    });
  }, [rows, filter, query]);

  const bulkEligible = useMemo(
    () => visible.filter(canDelete),
    [visible]
  );
  const selectedRows = useMemo(
    () => bulkEligible.filter((row) => selectedIds.has(row.id)),
    [bulkEligible, selectedIds]
  );
  const allVisibleSelected = bulkEligible.length > 0
    && bulkEligible.every((row) => selectedIds.has(row.id));
  const someVisibleSelected = selectedRows.length > 0 && !allVisibleSelected;
  const canMove = !queue && selectedRows.length > 0
    && selectedRows.every(row => row.status === 'pending' && row.classActive);
  const canMoveRemaining = !queue && !selectedRows.length && filter === 'pending' && !query.trim()
    && currentClass?.active && visible.length > 0 && visible.length <= MAX_BULK_ACTION_SIZE
    && currentClass.pending === visible.length;
  const canPromote = selectedRows.length > 0 && selectedRows.every(row => row.status === 'waitlisted');
  const canAcceptSelection = (canMove || canPromote) && withinCapacity(selectedRows);

  useEffect(() => {
    if (selectAllRef.current) selectAllRef.current.indeterminate = someVisibleSelected;
  }, [someVisibleSelected]);

  useEffect(() => {
    const eligibleIds = new Set(bulkEligible.map((row) => row.id));
    setSelectedIds((current) => {
      const next = new Set(Array.from(current).filter((id) => eligibleIds.has(id)));
      return next.size === current.size ? current : next;
    });
  }, [bulkEligible]);

  const clearBulkSelection = () => {
    setSelectedIds(new Set());
    setBulkMessage('');
    setBulkError('');
  };

  const toggleApplication = (applicationId: string, checked: boolean) => {
    setBulkMessage('');
    setBulkError('');
    if (checked && !selectedIds.has(applicationId) && selectedIds.size >= MAX_BULK_ACTION_SIZE) {
      setBulkError(`You can select up to ${MAX_BULK_ACTION_SIZE} applications at a time.`);
      return;
    }
    setSelectedIds((current) => {
      const next = new Set(current);
      if (!checked) {
        next.delete(applicationId);
        return next;
      }
      if (!next.has(applicationId) && next.size >= MAX_BULK_ACTION_SIZE) return current;
      next.add(applicationId);
      return next;
    });
  };

  const toggleAllVisible = () => {
    setBulkMessage('');
    setBulkError('');
    if (bulkEligible.length > MAX_BULK_ACTION_SIZE) {
      setBulkError(
        `More than ${MAX_BULK_ACTION_SIZE} selectable applications are shown. Narrow the search before using Select all, or choose up to ${MAX_BULK_ACTION_SIZE} individually.`
      );
      return;
    }
    setSelectedIds(
      allVisibleSelected
        ? new Set()
        : new Set(bulkEligible.map((row) => row.id))
    );
  };

  const processSelected = (decision: ApplicationDecision) => {
    const move = decision === 'waitlisted';
    if (pending || (move ? !canMove && !canMoveRemaining : !canAcceptSelection)) return;
    const remaining = move && canMoveRemaining;
    const targets = remaining ? visible : selectedRows;
    const ids = targets.map(row => row.id);
    const noun = ids.length === 1 ? 'application' : 'applications';
    const target = remaining
      ? `all ${ids.length} remaining pending ${noun} for ${currentClass?.label}`
      : `${ids.length} selected ${noun}`;
    if (!window.confirm(move
      ? `Move ${target} to the waiting list? Students will receive a waiting list email. No places will be reserved.`
      : `Accept ${target}? Students will be enrolled and receive an acceptance email.`
    )) return;

    setBulkMessage('');
    setBulkError('');
    startTransition(async () => {
      try {
        const result = move || canPromote
          ? await processWaitingList(ids, decision)
          : await acceptApplications(ids);
        if ('error' in result && result.error) {
          setBulkError(result.error);
        } else {
          setBulkMessage(`${result.processed} ${noun} ${move ? 'moved to the waiting list' : 'accepted'}. Email notifications queued.`);
        }
      } catch {
        setBulkError('The result could not be confirmed. Check the refreshed list before trying again.');
      } finally {
        setSelectedIds(new Set());
        router.refresh();
      }
    });
  };

  const cancelDelete = () => {
    if (!pending) setDeleteTargets([]);
  };
  const deleteDialogRef = useAdminDialog<HTMLDivElement>({
    open: deleteTargets.length > 0,
    onClose: cancelDelete,
  });

  const confirmDelete = () => {
    if (pending || !deleteTargets.length) return;
    const ids = deleteTargets.map((row) => row.id);
    setBulkMessage('');
    setBulkError('');
    startTransition(async () => {
      try {
        const result = await deleteApplications(ids);
        if (result.error) {
          setBulkError(result.error);
        } else {
          setBulkMessage(result.processed === 1
            ? '1 application deleted.'
            : `${result.processed} applications deleted.`);
        }
      } catch {
        setBulkError('Deletion could not be confirmed. Check the refreshed list before trying again.');
      } finally {
        setDeleteTargets([]);
        setSelectedIds(new Set());
        router.refresh();
      }
    });
  };

  const open = (row: ApplicationAdminRow) => {
    const request = detailRequest.current + 1;
    detailRequest.current = request;
    setSelected(row);
    setNote(row.adminNotes);
    setError('');
    setRegistrationDetails(null);
    setDetailsError('');
    setDetailsLoading(true);

    void getApplicationRegistrationDetails(row.id)
      .then((details) => {
        if (detailRequest.current === request) setRegistrationDetails(details);
      })
      .catch(() => {
        if (detailRequest.current === request) {
          setDetailsError('Registration details could not be loaded.');
        }
      })
      .finally(() => {
        if (detailRequest.current === request) setDetailsLoading(false);
      });
  };

  const close = () => {
    if (pending) return;
    detailRequest.current += 1;
    setSelected(null);
    setRegistrationDetails(null);
    setDetailsLoading(false);
    setDetailsError('');
  };
  const dialogRef = useAdminDialog<HTMLDivElement>({
    open: selected !== null,
    onClose: close,
  });

  const decide = (decision: ApplicationDecision) => {
    if (!selected || pending) return;
    if (decision === 'waitlisted' && !window.confirm(
      `Move ${selected.name} to the waiting list for ${selected.className}? They will receive a waiting list email.`
    )) return;
    setError('');
    setBulkError('');
    setBulkMessage('');

    startTransition(async () => {
      try {
        if (decision === 'waitlisted' || selected.status === 'waitlisted') {
          const result = await processWaitingList([selected.id], decision, note);
          if (result.error) {
            setError(result.error);
            router.refresh();
            return;
          }
        } else {
          await acceptApplication(selected.id, note);
        }
        setBulkMessage(decision === 'waitlisted'
          ? 'Application moved to the waiting list. Waiting list email queued.'
          : 'Application accepted. Acceptance email queued.');
        setSelectedIds((current) => {
          const next = new Set(current);
          next.delete(selected.id);
          return next;
        });
        setSelected(null);
        setNote('');
        router.refresh();
      } catch (err) {
        setError(err instanceof Error ? err.message : 'The application could not be updated.');
      }
    });
  };

  return (
    <>
      <div className="card" style={{ marginBottom: 16 }}>
        <div className="form-row" style={{ alignItems: 'end' }}>
          <div className="field" style={{ marginBottom: 0 }}>
            <label htmlFor="admin-application-search">Search applications</label>
            <input
              id="admin-application-search"
              value={query}
              onChange={(event) => {
                setQuery(event.target.value);
                clearBulkSelection();
              }}
              placeholder="Name, email, mobile, class or response ID"
            />
          </div>
          {!queue && (
            <div className="field" style={{ marginBottom: 0 }}>
              <label htmlFor="application-class">Class</label>
              <select id="application-class" value={classId} onChange={event => {
                setClassId(event.target.value);
                clearBulkSelection();
              }}>
                <option value="">All classes</option>
                {classes.map(c => <option key={c.id} value={c.id}>{c.label}{!c.active && ' (archived)'}</option>)}
              </select>
            </div>
          )}
        </div>
        <div className="small" style={{ marginTop: 8 }}>
          Showing {visible.length} of {rows.length} applications
        </div>
      </div>

      {!queue && <div className="filters" role="group" aria-label="Application status filters">
        {FILTERS.map((item) => (
          <button
            key={item}
            className={`filter ${filter === item ? 'active' : ''}`}
            type="button"
            aria-pressed={filter === item}
            onClick={() => {
              setFilter(item);
              clearBulkSelection();
            }}
          >
            {statusLabel(item)} ({counts[item] ?? 0})
          </button>
        ))}
      </div>}

      <div className="bulk-toolbar" aria-busy={pending}>
        <div>
          <strong>
            {selectedRows.length === 0
              ? 'Select applications to manage'
              : `${selectedRows.length} ${selectedRows.length === 1 ? 'application' : 'applications'} selected`}
          </strong>
          <span>
            {queue && !queue.available
              ? 'No places are available in this class.'
              : (canMove || canPromote) && !canAcceptSelection
              ? 'Not enough places to accept this selection. Choose fewer students.'
              : selectedRows.length > 0 && !canAcceptSelection
              ? 'To accept, select only pending applications or only students on a waiting list.'
              : bulkEligible.length > MAX_BULK_ACTION_SIZE
                ? `Narrow the search to ${MAX_BULK_ACTION_SIZE} selectable applications to use Select all.`
                : `Select up to ${MAX_BULK_ACTION_SIZE} at a time. Accepted applications cannot be deleted.`}
          </span>
        </div>
        <div className="actions">
          <button
            className="btn btn-delete"
            type="button"
            disabled={pending || selectedRows.length === 0}
            onClick={() => setDeleteTargets(selectedRows)}
          >
            Delete selected
          </button>
          {!queue && (filter === 'pending' || filter === 'all') && (
            <button
              className="btn btn-secondary"
              type="button"
              disabled={pending || (!canMove && !canMoveRemaining)}
              onClick={() => processSelected('waitlisted')}
            >
              {canMoveRemaining ? `Move all remaining to waiting list (${visible.length})` : 'Move to waiting list'}
            </button>
          )}
          <button
            className="btn btn-primary"
            type="button"
            disabled={pending || !canAcceptSelection}
            onClick={() => processSelected('accepted')}
          >
            {pending && !selected && !deleteTargets.length ? 'Saving…' : 'Accept selected'}
          </button>
        </div>
      </div>

      {bulkError && <div className="notice" role="alert">{bulkError}</div>}
      {bulkMessage && <div className="notice success" role="status">{bulkMessage}</div>}

      <div
        className="table-wrap"
        role="region"
        aria-label="Applications"
        tabIndex={0}
      >
        <table>
          <thead>
            <tr>
              <th className="bulk-select-column">
                <label className="bulk-select-control">
                  <input
                    ref={selectAllRef}
                    type="checkbox"
                    checked={allVisibleSelected}
                    disabled={pending || bulkEligible.length === 0 || bulkEligible.length > MAX_BULK_ACTION_SIZE}
                    onChange={toggleAllVisible}
                  />
                    <span className="sr-only">Select all shown applications except accepted, up to {MAX_BULK_ACTION_SIZE}</span>
                </label>
              </th>
              <th>Applicant</th>
              <th>Class</th>
              <th>Submitted</th>
              <th>Status</th>
              <th>Class places</th>
              <th>Actions</th>
            </tr>
          </thead>
          <tbody>
            {visible.length === 0 ? (
              <tr>
                <td colSpan={7}><span className="small">
                  {queue && !rows.length ? 'No students are waiting for this class.' : 'No applications match this view.'}
                </span></td>
              </tr>
            ) : visible.map((row) => (
              <tr key={row.id} className={selectedIds.has(row.id) ? 'bulk-row-selected' : undefined}>
                <td className="bulk-select-column">
                  <label className="bulk-select-control">
                    <input
                      type="checkbox"
                      checked={selectedIds.has(row.id)}
                      disabled={
                        pending
                        || !canDelete(row)
                        || (!selectedIds.has(row.id) && selectedIds.size >= MAX_BULK_ACTION_SIZE)
                      }
                      onChange={(event) => toggleApplication(row.id, event.target.checked)}
                    />
                    <span className="sr-only">Select application from {row.name}</span>
                  </label>
                </td>
                <td>
                  <strong>{row.name}</strong><br/>
                  <span className="small">{row.email || row.mobile || row.id}</span>
                </td>
                <td>{row.className}</td>
                <td>{formatDate(row.submittedAt)}</td>
                <td>
                  <span className={`badge ${badgeClass(row.status)}`}>
                    {statusLabel(row.status)}
                    {row.status === 'waitlisted' && row.waitlistPosition ? ` #${row.waitlistPosition}` : ''}
                  </span>
                </td>
                <td>{row.classEnrolled} / {row.classCapacity}</td>
                <td>
                  <div className="actions application-actions">
                    <button className="btn btn-outline" disabled={pending} onClick={() => open(row)}>Review</button>
                    {canDelete(row) && (
                      <button
                        type="button"
                        className="btn btn-delete"
                        aria-label={`Delete application from ${row.name} for ${row.className}`}
                        disabled={pending}
                        onClick={() => setDeleteTargets([row])}
                      >
                        Delete
                      </button>
                    )}
                  </div>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      {deleteTargets.length > 0 && (
        <div className="modal-backdrop" onMouseDown={cancelDelete}>
          <div
            ref={deleteDialogRef}
            className="modal"
            role="dialog"
            aria-modal="true"
            aria-labelledby="application-delete-title"
            aria-describedby="application-delete-description"
            tabIndex={-1}
            onMouseDown={(event) => event.stopPropagation()}
          >
            <h3 id="application-delete-title">
              {deleteTargets.length === 1 ? 'Delete application?' : `Delete ${deleteTargets.length} applications?`}
            </h3>
            <p id="application-delete-description" className="subtitle">
              {deleteTargets.length === 1 ? 'This application' : 'These applications'} will disappear from the admin and student portals.
              No email will be sent. Student accounts, enrolments and attendance will stay unchanged.
            </p>
            <ul className="application-delete-list" aria-label="Applications to delete" tabIndex={0}>
              {deleteTargets.map((row) => (
                <li key={row.id}>
                  <strong>{row.name}</strong>
                  <span className="small">{row.className} · {statusLabel(row.status)} · {formatDate(row.submittedAt)}</span>
                </li>
              ))}
            </ul>
            <div className="modal-footer">
              <button type="button" className="btn btn-outline" data-dialog-initial-focus disabled={pending} onClick={cancelDelete}>
                Cancel
              </button>
              <button type="button" className="btn btn-danger" disabled={pending} onClick={confirmDelete}>
                {pending ? 'Deleting…' : deleteTargets.length === 1 ? 'Delete application' : `Delete ${deleteTargets.length} applications`}
              </button>
            </div>
          </div>
        </div>
      )}

      {selected && (
        <div className="modal-backdrop" onMouseDown={close}>
          <div
            ref={dialogRef}
            className="modal"
            role="dialog"
            aria-modal="true"
            aria-labelledby="application-review-title"
            tabIndex={-1}
            onMouseDown={(event) => event.stopPropagation()}
            style={{ width: 'min(680px,100%)', maxHeight: '92vh', overflow: 'auto' }}
          >
            <h3 id="application-review-title">{selected.name}</h3>
            <p className="subtitle">{selected.className}</p>

            {error && <div className="notice" role="alert" style={{ marginTop: 16 }}>{error}</div>}

            <div className="portal-grid" style={{ marginTop: 18 }}>
              <div className="card">
                <div className="small">Applicant details</div>
                <p><strong>Email</strong><br/>{selected.email || '—'}</p>
                <p><strong>Mobile</strong><br/>{selected.mobile || '—'}</p>
                <p><strong>Date of birth</strong><br/>{formatDate(selected.dateOfBirth)}</p>
                <p><strong>Emergency contact</strong><br/>{selected.emergencyContactName || '—'}{selected.emergencyContactMobile ? ` · ${selected.emergencyContactMobile}` : ''}</p>
              </div>
              <div className="card">
                <div className="small">Application</div>
                <p><strong>Status</strong><br/><span className={`badge ${badgeClass(selected.status)}`}>{statusLabel(selected.status)}</span></p>
                <p><strong>Submitted</strong><br/>{formatDate(selected.submittedAt)}</p>
                <p><strong>Source</strong><br/>{selected.source}</p>
                {selected.externalResponseId && <p><strong>External response</strong><br/>{selected.externalResponseId}</p>}
                <p><strong>Class capacity</strong><br/>{selected.classEnrolled} / {selected.classCapacity}</p>
              </div>
            </div>

            <div className="card" style={{ marginTop: 14 }}>
              <div className="small">Submitted registration details</div>
              {detailsLoading ? (
                <p>Loading protected details…</p>
              ) : detailsError ? (
                <p style={{ color: 'var(--danger)' }}>{detailsError}</p>
              ) : registrationDetails ? (
                <div className="portal-grid">
                  <div>
                    <p><strong>Submitted student name</strong><br/>{registrationDetails.studentFirstName} {registrationDetails.studentLastName}</p>
                    <p><strong>Confirmed email</strong><br/>{registrationDetails.emailAddress}</p>
                    <p><strong>Phone</strong><br/>{registrationDetails.phoneNumber}</p>
                    <p><strong>Date of birth</strong><br/>{formatDate(registrationDetails.dateOfBirth)}</p>
                    <p><strong>Guardian</strong><br/>{registrationDetails.guardianFullName || '—'}{registrationDetails.guardianPhoneNumber ? ` · ${registrationDetails.guardianPhoneNumber}` : ''}</p>
                    <p><strong>WhatsApp consent</strong><br/>{registrationDetails.whatsappOptIn ? 'Yes' : 'No'}</p>
                  </div>
                  <div>
                    <p><strong>Medical, learning or allergy notes</strong><br/><span style={{ whiteSpace: 'pre-wrap' }}>{registrationDetails.medicalLearningAllergyNotes || '—'}</span></p>
                    <p><strong>Previous studies</strong><br/><span style={{ whiteSpace: 'pre-wrap' }}>{registrationDetails.previousStudies || '—'}</span></p>
                    <p className="small">Privacy notice {registrationDetails.privacyNoticeVersion} accepted {formatDate(registrationDetails.consentedAt)}</p>
                  </div>
                </div>
              ) : (
                <p className="small">No native registration snapshot is attached to this application.</p>
              )}
            </div>

            <div className="field" style={{ marginTop: 18 }}>
              <label htmlFor="application-admin-notes">Admin notes</label>
              <textarea
                id="application-admin-notes"
                readOnly={!['pending', 'waitlisted'].includes(selected.status)}
                value={note}
                onChange={(event) => setNote(event.target.value)}
                placeholder="Internal review notes"
              />
            </div>

            <div className="modal-footer" style={{ justifyContent: 'space-between' }}>
              <button className="btn btn-outline" disabled={pending} onClick={close}>Close</button>
              <div className="actions">
                {selected.status === 'pending' && (
                  <button className="btn btn-secondary" disabled={pending || !selected.classActive} onClick={() => decide('waitlisted')}>
                    Move to waiting list
                  </button>
                )}
                {['pending', 'waitlisted'].includes(selected.status) && (
                  <button className="btn btn-primary" disabled={pending || !withinCapacity([selected])} onClick={() => decide('accepted')}>
                    {pending ? 'Saving…' : !selected.classActive ? 'Archived class' : withinCapacity([selected]) ? 'Accept' : 'Class full'}
                  </button>
                )}
              </div>
            </div>
          </div>
        </div>
      )}
    </>
  );
}
