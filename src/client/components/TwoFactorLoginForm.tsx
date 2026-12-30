import { useEffect, useRef, useState, type FormEvent } from "react";
import { twoFactorCodeSchema } from "../../shared/contracts";
import { InlineLoader } from "./Feedback";
import { t } from "../i18n";

/** Second sign-in step, shown after a correct password when the account has two-factor sign-in on. */
export function TwoFactorLoginForm({ email, submitting, error, onSubmit, onSwitch, onBack }: {
  email: string; submitting: boolean; error: string | null; onSubmit: (code: string) => void; onSwitch: () => void; onBack: () => void;
}) {
  const [code, setCode] = useState("");
  const [recovery, setRecovery] = useState(false);
  const [invalid, setInvalid] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => { input.current?.focus(); }, [recovery]);
  // A refused code cannot be used again, so clear it and let the user type the next one straight away.
  useEffect(() => { if (error) { setCode(""); input.current?.focus(); } }, [error]);

  const submit = (event: FormEvent) => {
    event.preventDefault();
    const parsed = twoFactorCodeSchema.safeParse(code);
    if (!parsed.success || (parsed.data.length === 6) === recovery) {
      setInvalid(true);
      input.current?.focus();
      return;
    }
    onSubmit(parsed.data);
  };
  const help = recovery
    ? t("Each recovery code works once and has 16 characters.")
    : t("The code changes every 30 seconds.");
  const formatError = recovery ? t("Enter all 16 characters of a recovery code.") : t("Enter the 6-digit code.");
  const fieldError = invalid ? formatError : error;

  return <>
    <div className="login-panel__heading">
      <h1 id="login-title" className="two-factor-login-title">{t("Two-Factor Sign-In")}</h1>
      <p>{recovery ? t("Enter one of the recovery codes you saved for {0}.", email) : t("Open your authenticator app and enter the code for {0}.", email)}</p>
    </div>
    <form onSubmit={submit} noValidate aria-busy={submitting}>
      <div className="field">
        <label htmlFor="two-factor-code">{recovery ? t("Recovery Code") : t("Authentication Code")}</label>
        <input ref={input} id="two-factor-code" className={`two-factor-code-input${recovery ? "" : " two-factor-code-input--digits"}`} type="text" inputMode={recovery ? "text" : "numeric"}
          autoComplete={recovery ? "off" : "one-time-code"} autoCapitalize="characters" spellCheck={false} maxLength={32}
          value={code} disabled={submitting} aria-invalid={fieldError ? "true" : undefined} aria-describedby="two-factor-code-help"
          onChange={(event) => { setCode(event.target.value); setInvalid(false); }} />
        <span className={`field__help${fieldError ? " field__help--error" : ""}`} id="two-factor-code-help" role={fieldError ? "alert" : undefined}>{fieldError ?? help}</span>
      </div>
      <button className="button button--primary button--full" type="submit" disabled={submitting}>
        {submitting ? <InlineLoader label={t("Signing In")} /> : t("Verify")}
      </button>
      <div className="two-factor-login-options">
        <button className="button button--secondary" type="button" disabled={submitting} onClick={() => { setRecovery(!recovery); setCode(""); setInvalid(false); onSwitch(); }}>
          {recovery ? t("Use Authenticator App") : t("Use A Recovery Code")}</button>
        <button className="button button--secondary" type="button" disabled={submitting} onClick={onBack}>{t("Back To Sign In")}</button>
      </div>
    </form>
  </>;
}
