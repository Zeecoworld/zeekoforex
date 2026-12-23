'use client';

import { useEffect, useMemo, useState, type FormEvent, type ReactNode } from 'react';
import type { Session } from '@supabase/supabase-js';
import { getSupabaseBrowserClient } from '@/lib/supabase/browser';
import { btnGhost, btnPrimary, inputCls } from './ui';

export default function AuthGate({ children }: { children: ReactNode }) {
  const supabase = useMemo(() => getSupabaseBrowserClient(), []);
  const [session, setSession] = useState<Session | null>(null);
  const [ready, setReady] = useState(false);
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [recovering, setRecovering] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    // Supabase recovery links land back here with tokens (or an error) in the
    // URL hash. Catch both before the session check so an expired link gets a
    // clear message instead of silently showing the sign-in form.
    const hash = new URLSearchParams(window.location.hash.replace(/^#/, ''));
    if (hash.get('type') === 'recovery') setRecovering(true);
    const linkError = hash.get('error_description') || hash.get('error');
    if (linkError) {
      setMessage(
        `That recovery link did not work (${linkError.replace(/\+/g, ' ')}). ` +
          'Enter your email below and request a fresh one.',
      );
      window.history.replaceState(null, '', window.location.pathname);
    }

    void supabase.auth.getSession().then(({ data }) => {
      setSession(data.session);
      setReady(true);
    });
    const { data: sub } = supabase.auth.onAuthStateChange((event, next) => {
      if (event === 'PASSWORD_RECOVERY') setRecovering(true);
      setSession(next);
    });
    return () => sub.subscription.unsubscribe();
  }, [supabase]);

  const submit = async (e: FormEvent, mode: 'signin' | 'signup') => {
    e.preventDefault();
    setBusy(true);
    setMessage(null);
    const { error } =
      mode === 'signin'
        ? await supabase.auth.signInWithPassword({ email: email.trim(), password })
        : await supabase.auth.signUp({
            email: email.trim(),
            password,
            options: { emailRedirectTo: `${window.location.origin}/` },
          });
    if (error) setMessage(error.message);
    else if (mode === 'signup') setMessage('Check your email to confirm your account, then sign in.');
    setBusy(false);
  };

  const requestReset = async () => {
    const target = email.trim();
    if (!target.includes('@')) {
      setMessage('Enter your account email above first, then tap "Forgot password?".');
      return;
    }
    setBusy(true);
    setMessage(null);
    const { error } = await supabase.auth.resetPasswordForEmail(target, {
      redirectTo: `${window.location.origin}/`,
    });
    // Deliberately generic: never reveal whether an account exists for an email.
    setMessage(
      error
        ? error.message
        : 'If an account exists for that email, a password recovery link is on its way. ' +
            'Check your inbox and spam folder, then open the link on this device.',
    );
    setBusy(false);
  };

  const saveNewPassword = async (e: FormEvent) => {
    e.preventDefault();
    if (newPassword !== confirmPassword) {
      setMessage('The two passwords do not match.');
      return;
    }
    setBusy(true);
    setMessage(null);
    const { error } = await supabase.auth.updateUser({ password: newPassword });
    if (error) {
      setMessage(error.message);
      setBusy(false);
      return;
    }
    // Sign the recovery session out so the new password is proven at sign-in,
    // and strip the recovery tokens from the URL.
    await supabase.auth.signOut();
    window.history.replaceState(null, '', window.location.pathname);
    setRecovering(false);
    setPassword('');
    setNewPassword('');
    setConfirmPassword('');
    setMessage('Password updated. Sign in with your new password.');
    setBusy(false);
  };

  if (!ready) {
    return <div className="grid min-h-screen place-items-center text-sm text-slate-500">Loading…</div>;
  }

  if (recovering && session) {
    return (
      <main className="grid min-h-screen place-items-center px-4">
        <div className="w-full max-w-sm rounded-2xl border border-slate-800 bg-slate-900/60 p-8 shadow-xl shadow-black/30">
          <div className="mb-6">
            <h1 className="text-lg font-semibold">Set a new password</h1>
            <p className="text-xs text-slate-500">
              Recovery link accepted{session.user.email ? ` for ${session.user.email}` : ''}.
            </p>
          </div>
          <form className="space-y-3" onSubmit={(e) => void saveNewPassword(e)}>
            <input
              type="password"
              required
              minLength={8}
              autoComplete="new-password"
              placeholder="New password (8+ characters)"
              value={newPassword}
              onChange={(e) => setNewPassword(e.target.value)}
              className={inputCls}
            />
            <input
              type="password"
              required
              minLength={8}
              autoComplete="new-password"
              placeholder="Repeat new password"
              value={confirmPassword}
              onChange={(e) => setConfirmPassword(e.target.value)}
              className={inputCls}
            />
            <button disabled={busy} className={`${btnPrimary} w-full`}>
              Save new password
            </button>
          </form>
          {message && <p className="mt-4 text-sm text-slate-400">{message}</p>}
        </div>
      </main>
    );
  }

  if (!session) {
    return (
      <main className="grid min-h-screen place-items-center px-4">
        <div className="w-full max-w-sm rounded-2xl border border-slate-800 bg-slate-900/60 p-8 shadow-xl shadow-black/30">
          <div className="mb-6 flex items-center gap-3">
            <div className="grid h-10 w-10 place-items-center rounded-xl bg-gradient-to-br from-emerald-400 to-teal-600 text-sm font-bold text-slate-950">
              cT
            </div>
            <div>
              <h1 className="text-lg font-semibold">Trading Bot</h1>
              <p className="text-xs text-slate-500">Sign in to your dashboard</p>
            </div>
          </div>
          <form className="space-y-3" onSubmit={(e) => void submit(e, 'signin')}>
            <input
              type="email"
              required
              autoComplete="email"
              placeholder="Email"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              className={inputCls}
            />
            <input
              type="password"
              required
              minLength={8}
              autoComplete="current-password"
              placeholder="Password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              className={inputCls}
            />
            <div className="flex gap-2 pt-1">
              <button disabled={busy} className={`${btnPrimary} flex-1`}>Sign in</button>
              <button type="button" disabled={busy} onClick={(e) => void submit(e, 'signup')} className={`${btnGhost} flex-1`}>
                Sign up
              </button>
            </div>
            <button
              type="button"
              disabled={busy}
              onClick={() => void requestReset()}
              className="w-full pt-1 text-center text-sm text-slate-400 underline-offset-4 hover:text-slate-200 hover:underline"
            >
              Forgot password?
            </button>
          </form>
          {message && <p className="mt-4 text-sm text-slate-400">{message}</p>}
        </div>
      </main>
    );
  }

  return <>{children}</>;
}
