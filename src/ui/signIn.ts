// The sign-in dialog. One form, two submit actions (sign in / create account),
// and the server's error shown inline. Resolves true once signed in, false if
// dismissed.

export type SignInSubmit = (mode: "login" | "signup", email: string, password: string) => Promise<void>;

export function openSignIn(submit: SignInSubmit): Promise<boolean> {
  return new Promise((resolve) => {
    const dialog = document.createElement("dialog");
    dialog.className = "signin";
    dialog.innerHTML = `
      <form method="dialog" class="signin-form">
        <h2 class="signin-title">Sign in to sync</h2>
        <p class="signin-sub">Your study progress syncs across devices. Documents and annotations stay on this device.</p>
        <label class="signin-field">Email
          <input name="email" type="email" autocomplete="username" required />
        </label>
        <label class="signin-field">Password
          <input name="password" type="password" autocomplete="current-password" minlength="8" required />
        </label>
        <p class="signin-error" role="alert" hidden></p>
        <div class="signin-actions">
          <button type="button" class="signin-btn" data-mode="cancel">Cancel</button>
          <button type="submit" class="signin-btn" value="signup">Create account</button>
          <button type="submit" class="signin-btn primary" value="login">Sign in</button>
        </div>
      </form>`;
    const form = dialog.querySelector("form")!;
    const error = dialog.querySelector<HTMLElement>(".signin-error")!;
    const buttons = [...dialog.querySelectorAll<HTMLButtonElement>("button")];
    let ok = false;

    const close = (): void => {
      dialog.close();
    };
    dialog.addEventListener("close", () => {
      dialog.remove();
      resolve(ok);
    });
    dialog.querySelector('[data-mode="cancel"]')!.addEventListener("click", close);

    form.addEventListener("submit", (e) => {
      e.preventDefault();
      const submitter = (e as SubmitEvent).submitter as HTMLButtonElement | null;
      const mode = submitter?.value === "signup" ? "signup" : "login";
      const data = new FormData(form);
      const email = String(data.get("email") ?? "").trim();
      const password = String(data.get("password") ?? "");
      error.hidden = true;
      for (const b of buttons) b.disabled = true;
      submit(mode, email, password)
        .then(() => {
          ok = true;
          close();
        })
        .catch((err: unknown) => {
          error.textContent = err instanceof Error ? err.message : "sign in failed";
          error.hidden = false;
        })
        .finally(() => {
          for (const b of buttons) b.disabled = false;
        });
    });

    document.body.appendChild(dialog);
    dialog.showModal();
    dialog.querySelector<HTMLInputElement>('input[name="email"]')!.focus();
  });
}
