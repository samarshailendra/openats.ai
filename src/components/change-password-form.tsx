'use client';

import { useState, useTransition } from 'react';
import { changePasswordAction } from '@/app/org-actions';
import { btnPrimary, inputClass } from '@/components/form-controls';
import { TextSwap } from '@/components/ui/motion';

export function ChangePasswordForm() {
  const [pending, startTransition] = useTransition();
  const [current, setCurrent] = useState('');
  const [next, setNext] = useState('');
  const [confirm, setConfirm] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState(false);

  return (
    <form
      className="flex max-w-sm flex-col gap-2"
      onSubmit={(e) => {
        e.preventDefault();
        setDone(false);
        if (next !== confirm) {
          setError('The new passwords do not match.');
          return;
        }
        setError(null);
        startTransition(async () => {
          const result = await changePasswordAction(current, next);
          if (result.ok) {
            setCurrent('');
            setNext('');
            setConfirm('');
            setDone(true);
          } else setError(result.error ?? 'Failed');
        });
      }}
    >
      <input
        type="password"
        autoComplete="current-password"
        value={current}
        onChange={(e) => setCurrent(e.target.value)}
        required
        placeholder="Current password"
        aria-label="Current password"
        className={inputClass}
      />
      <input
        type="password"
        autoComplete="new-password"
        minLength={8}
        value={next}
        onChange={(e) => setNext(e.target.value)}
        required
        placeholder="New password (at least 8 characters)"
        aria-label="New password"
        className={inputClass}
      />
      <input
        type="password"
        autoComplete="new-password"
        minLength={8}
        value={confirm}
        onChange={(e) => setConfirm(e.target.value)}
        required
        placeholder="Confirm new password"
        aria-label="Confirm new password"
        className={inputClass}
      />
      <div className="flex items-center gap-3 pt-1">
        <button type="submit" disabled={pending} className={btnPrimary}>
          <TextSwap>{pending ? 'Saving…' : 'Change password'}</TextSwap>
        </button>
        {done ? <span className="text-sm text-ink-2">Password updated.</span> : null}
      </div>
      {error ? <p className="text-sm text-critical">{error}</p> : null}
    </form>
  );
}
