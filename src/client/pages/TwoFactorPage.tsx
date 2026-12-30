import { ArrowLeft, ShieldCheck, ShieldOff, X } from "lucide-react";
import { useCallback, useEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import { Link } from "react-router-dom";
import {
  disableTwoFactorBodySchema,
  enableTwoFactorBodySchema,
  type TwoFactorRecoveryCodes,
  type TwoFactorSetup,
  type TwoFactorStatus
} from "../../shared/contracts";
import { hasPermission } from "../../shared/permissions";
import { ApiError, apiFetch } from "../api";
import { useAuth } from "../auth/AuthProvider";
import { CopyButton } from "../components/CopyButton";
import { DateTimeStamp } from "../components/DateTimeStamp";
import { ErrorState, InlineLoader, PageSkeleton } from "../components/Feedback";
import { ModalDialog } from "../components/ModalDialog";
import { QrCode } from "../components/QrCode";
import { useToast } from "../components/ToastProvider";
import { WizardSteps } from "../components/WizardSteps";
import { useApiResource } from "../hooks/useApiResource";
import { t } from "../i18n";

const ENDPOINT = "/api/v1/auth/two-factor";

/** Lets a signed-in user turn two-factor sign-in on or off for their own account. */
export function TwoFactorPage() {
  const { user } = useAuth();
  const load = useCallback(() => apiFetch<TwoFactorStatus>(ENDPOINT), []);
  const resource = useApiResource("two-factor-status", load);
  const [setup, setSetup] = useState<TwoFactorSetup | null>(null);
  const [recoveryCodes, setRecoveryCodes] = useState<string[] | null>(null);

  // Setup and recovery codes come first: they exist only in this page's memory, so a background reload must not replace them.
  const content = recoveryCodes ? <RecoveryCodes codes={recoveryCodes} onDone={() => { setRecoveryCodes(null); resource.reload(); }} />
    : setup ? <ConfirmSetup setup={setup} onCancel={() => setSetup(null)} onEnabled={(codes) => { setSetup(null); setRecoveryCodes(codes); }} />
    : resource.data ? resource.data.enabled_at === null
      ? <StartSetup onStarted={setSetup} />
      : <TurnedOn enabledAt={resource.data.enabled_at} recoveryCodesLeft={resource.data.recovery_codes_left} onDisabled={resource.reload} />
    : resource.status === "error"
      ? <ErrorState title={t("Couldn't Load Two-Factor Sign-In")} message={resource.error?.message ?? t("Try again.")} onRetry={resource.reload} />
      : <PageSkeleton rows={2} />;

  return (
    <div className="page-stack">
      <div className="settings-page-intro">
      {hasPermission(user, "view_projects") && <Link className="back-link" to="/projects"><ArrowLeft aria-hidden="true" />{" "}{t("Back To Projects")}</Link>}
      <header className="page-header"><div><h1>{t("Two-Factor Sign-In")}</h1><p>{user?.email}</p></div></header>
      </div>
      {content}
    </div>
  );
}

/** Runs one request with the shared busy and error state of these forms. `code` is the server's error code, when it sent one. */
function useSubmit() {
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<{ message: string; code: string | null } | null>(null);
  const run = async (work: () => Promise<void>) => {
    setPending(true); setError(null);
    try { await work(); } catch (cause) {
      setError({ message: cause instanceof Error ? cause.message : t("Try again."), code: cause instanceof ApiError ? cause.code : null });
    } finally { setPending(false); }
  };
  return { pending, error, setError, run };
}

/** The card for one setup step: progress on top, then that step's title and content. */
function SetupCard({ step, title, intro, focusTitle = false, children }: { step: 0 | 1 | 2; title: string; intro: string; focusTitle?: boolean; children: ReactNode }) {
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => { if (focusTitle) heading.current?.focus(); }, [focusTitle]);
  return <section className="form-surface account-password two-factor-card" aria-labelledby="two-factor-title">
    <div className="section-heading"><div><h2 ref={heading} tabIndex={focusTitle ? -1 : undefined} id="two-factor-title">{title}</h2><p>{intro}</p></div></div>
    <WizardSteps steps={[{ title: t("Password") }, { title: t("Scan") }, { title: t("Save Codes") }]} current={step} label={t("Two-Factor Setup Progress")} variant="bar" />
    {children}
  </section>;
}

function StartSetup({ onStarted }: { onStarted: (setup: TwoFactorSetup) => void }) {
  const [currentPassword, setCurrentPassword] = useState("");
  const input = useRef<HTMLInputElement>(null);
  const { pending, error, run } = useSubmit();
  useEffect(() => { if (error) input.current?.select(); }, [error]);
  const submit = (event: FormEvent) => {
    event.preventDefault();
    void run(async () => onStarted(await apiFetch<TwoFactorSetup>(`${ENDPOINT}/setup`, { method: "POST", body: JSON.stringify({ current_password: currentPassword }) })));
  };
  return <SetupCard step={0} title={t("Set Up Two-Factor Sign-In")} intro={t("Two-factor sign-in is off. Your password alone signs you in.")}>
    <form className="two-factor-form" onSubmit={submit}>
      <p>{t("Turn it on to also ask for a code from your phone, so a stolen password is not enough. Any authenticator app works, such as Google Authenticator, Microsoft Authenticator, or 1Password.")}</p>
      <div className="field"><label htmlFor="two-factor-password">{t("Current Password")}</label>
        <input ref={input} id="two-factor-password" type="password" autoComplete="current-password" required maxLength={1024} disabled={pending}
          aria-invalid={error ? "true" : undefined} aria-describedby="two-factor-password-help" value={currentPassword} onChange={(event) => setCurrentPassword(event.target.value)} />
        <FieldHelp id="two-factor-password-help" error={error?.message} help={t("Confirms it is you before anything changes.")} /></div>
      <div className="teams-actions two-factor-actions"><button className="button button--primary" type="submit" disabled={pending}>
        {pending ? <InlineLoader label={t("Starting Setup")} /> : t("Continue")}</button></div>
    </form>
  </SetupCard>;
}

function ConfirmSetup({ setup, onCancel, onEnabled }: { setup: TwoFactorSetup; onCancel: () => void; onEnabled: (codes: string[]) => void }) {
  const [code, setCode] = useState("");
  const input = useRef<HTMLInputElement>(null);
  const { pending, error, setError, run } = useSubmit();
  // A refused code cannot be used again, so select it: typing the next one replaces it.
  useEffect(() => { if (error) input.current?.select(); }, [error]);
  const submit = (event: FormEvent) => {
    event.preventDefault();
    const parsed = enableTwoFactorBodySchema.safeParse({ two_factor_code: code.replace(/\s/g, "") });
    if (!parsed.success) { setError({ message: t("Enter the 6-digit code."), code: null }); return; }
    void run(async () => onEnabled((await apiFetch<TwoFactorRecoveryCodes>(`${ENDPOINT}/enable`, { method: "POST", body: JSON.stringify(parsed.data) })).recovery_codes));
  };
  return <SetupCard step={1} title={t("Scan The QR Code")} intro={t("Scan it with your authenticator app, then enter the code the app shows.")}>
    <form className="two-factor-form" onSubmit={submit} noValidate>
      <div className="two-factor-setup">
        <QrCode value={setup.otpauth_url} label={t("QR Code For Your Authenticator App")} />
        <div className="two-factor-setup__side">
          <div className="two-factor-key">
            <strong>{t("Can't Scan It?")}</strong>
            <p>{t("Add an account by hand in the app and enter this setup key.")}</p>
            <div className="two-factor-key__value"><code>{setup.secret.match(/.{1,4}/g)!.join(" ")}</code>
              <CopyButton value={setup.secret} label={t("Copy Setup Key")} iconOnly /></div>
          </div>
          <div className="field"><label htmlFor="two-factor-code">{t("Authentication Code")}</label>
            <input ref={input} id="two-factor-code" className="two-factor-code-input two-factor-code-input--digits" type="text" inputMode="numeric" autoComplete="one-time-code" autoFocus required maxLength={7} disabled={pending}
              aria-invalid={error ? "true" : undefined} aria-describedby="two-factor-code-help" value={code} onChange={(event) => setCode(event.target.value)} />
            <FieldHelp id="two-factor-code-help" error={error?.message} help={t("The code changes every 30 seconds.")} /></div>
        </div>
      </div>
      <div className="teams-actions two-factor-actions"><span className="two-factor-actions__note">{t("Turning this on signs you out on your other devices.")}</span>
        <button className="button button--secondary" type="button" disabled={pending} onClick={onCancel}>{t("Cancel")}</button>
        <button className="button button--primary" type="submit" disabled={pending}>{pending ? <InlineLoader label={t("Turning On")} /> : t("Turn On")}</button></div>
    </form>
  </SetupCard>;
}

function RecoveryCodes({ codes, onDone }: { codes: string[]; onDone: () => void }) {
  return <SetupCard step={2} title={t("Save Your Recovery Codes")} intro={t("Two-factor sign-in is on.")} focusTitle>
    <div className="two-factor-form">
      <div className="form-banner form-banner--warning" role="note">
        <strong>{t("These Codes Are Shown Only Once")}</strong>
        <p>{t("If you lose your phone, a recovery code is how you sign in. Each one works once. Keep them somewhere safe, such as a password manager.")}</p>
      </div>
      <ul className="recovery-codes" aria-label={t("Recovery Codes")}>{codes.map((code) => <li key={code}><code>{code}</code></li>)}</ul>
      <div className="teams-actions two-factor-actions"><CopyButton value={codes.join("\n")} label={t("Copy Recovery Codes")} />
        <button className="button button--primary" type="button" onClick={onDone}>{t("I Saved These Codes")}</button></div>
    </div>
  </SetupCard>;
}

function TurnedOn({ enabledAt, recoveryCodesLeft, onDisabled }: { enabledAt: number; recoveryCodesLeft: number; onDisabled: () => void }) {
  return <section className="form-surface account-password two-factor-card" aria-labelledby="two-factor-title">
    <div className="section-heading"><div><h2 id="two-factor-title">{t("Authenticator App")}</h2>
      <p>{t("Signing in needs your password and a code from your app.")}</p></div>
      <span className="status status--healthy"><ShieldCheck aria-hidden="true" />{t("On")}</span></div>
    <div className="two-factor-form">
      {recoveryCodesLeft <= 2 && <div className="form-banner form-banner--warning" role="note">
        <strong>{t("Few Recovery Codes Left")}</strong>
        <p>{t("Turn two-factor sign-in off and on again to get ten new codes.")}</p>
      </div>}
      <div className="two-factor-rows">
        <dl>
          <div><dt>{t("Turned On")}</dt><dd className="two-factor-rows__value"><DateTimeStamp value={enabledAt} /></dd></div>
          <div><dt>{t("Recovery Codes")}</dt><dd>{t("Each one signs you in once if you lose your phone.")}</dd>
            <dd className="two-factor-rows__value numeric">{t("{0} Of 10 Left", String(recoveryCodesLeft))}</dd></div>
        </dl>
        <div className="two-factor-rows__action"><strong>{t("Turn Off Two-Factor Sign-In")}</strong><p>{t("Your password alone will sign you in.")}</p>
          <TurnOffButton onDisabled={onDisabled} /></div>
      </div>
    </div>
  </section>;
}

/** Asks for the password and a code in a dialog. The button that opens it is soft red and the one that confirms it solid red, like Rotate Secret and Delete Project. */
function TurnOffButton({ onDisabled }: { onDisabled: () => void }) {
  const { showToast } = useToast();
  const [open, setOpen] = useState(false);
  const [currentPassword, setCurrentPassword] = useState("");
  const [code, setCode] = useState("");
  const trigger = useRef<HTMLButtonElement>(null);
  const passwordInput = useRef<HTMLInputElement>(null);
  const codeInput = useRef<HTMLInputElement>(null);
  const { pending, error, setError, run } = useSubmit();
  const passwordError = error?.code === "incorrect_password" ? error.message : undefined;
  const codeError = error && !passwordError ? error.message : undefined;
  useEffect(() => { if (error) (error.code === "incorrect_password" ? passwordInput : codeInput).current?.select(); }, [error]);
  const close = () => { if (pending) return; setOpen(false); setCurrentPassword(""); setCode(""); setError(null); };
  const submit = (event: FormEvent) => {
    event.preventDefault();
    const parsed = disableTwoFactorBodySchema.safeParse({ current_password: currentPassword, two_factor_code: code });
    if (!parsed.success) { setError({ message: t("Enter a 6-digit code or a 16-character recovery code."), code: null }); return; }
    void run(async () => {
      await apiFetch<void>(`${ENDPOINT}/disable`, { method: "POST", body: JSON.stringify(parsed.data) });
      showToast({ tone: "success", message: t("Two-factor sign-in is off.") });
      onDisabled();
    });
  };
  return <>
    <button ref={trigger} className="button button--secondary icon-button--danger" type="button" aria-haspopup="dialog" onClick={() => setOpen(true)}><ShieldOff aria-hidden="true" />{t("Turn Off")}</button>
    <ModalDialog id="two-factor-off" open={open} labelledBy="two-factor-off-title" describedBy="two-factor-off-description" restoreFocusTo={trigger.current} onDismiss={close}
      dialogClassName="agent-dialog--project-rename" surfaceClassName="agent-dialog__surface form-surface account-password">
      <div className="section-heading"><div><h2 id="two-factor-off-title">{t("Turn Off Two-Factor Sign-In")}</h2></div>
        <button className="icon-button" type="button" aria-label={t("Close Turn Off Two-Factor")} disabled={pending} onClick={close}><X aria-hidden="true" /></button></div>
      <form className="two-factor-form" onSubmit={submit}>
        <p id="two-factor-off-description">{t("Your password alone will sign you in, and your recovery codes stop working.")}</p>
        <div className="field"><label htmlFor="two-factor-off-password">{t("Current Password")}</label>
          <input ref={passwordInput} data-dialog-initial-focus id="two-factor-off-password" type="password" autoComplete="current-password" required maxLength={1024} disabled={pending}
            aria-invalid={passwordError ? "true" : undefined} aria-describedby={passwordError ? "two-factor-off-password-help" : undefined} value={currentPassword} onChange={(event) => setCurrentPassword(event.target.value)} />
          {passwordError ? <FieldHelp id="two-factor-off-password-help" error={passwordError} /> : null}</div>
        <div className="field"><label htmlFor="two-factor-off-code">{t("Authentication Code")}</label>
          <input ref={codeInput} id="two-factor-off-code" className="two-factor-code-input" type="text" autoComplete="one-time-code" autoCapitalize="characters" spellCheck={false} required maxLength={32} disabled={pending}
            aria-invalid={codeError ? "true" : undefined} aria-describedby="two-factor-off-code-help" value={code} onChange={(event) => setCode(event.target.value)} />
          <FieldHelp id="two-factor-off-code-help" error={codeError} help={t("A recovery code works here too.")} /></div>
        <div className="teams-actions"><button className="button button--secondary" type="button" disabled={pending} onClick={close}>{t("Cancel")}</button>
          <button className="button button--danger" type="submit" disabled={pending}>{pending ? <InlineLoader label={t("Turning Off")} /> : t("Turn Off")}</button></div>
      </form>
    </ModalDialog>
  </>;
}

/** The line under a field: its hint, or what is wrong with it. */
function FieldHelp({ id, error, help }: { id: string; error?: string; help?: string }) {
  return <span className={`field__help${error ? " field__help--error" : ""}`} id={id} role={error ? "alert" : undefined}>{error ?? help}</span>;
}
