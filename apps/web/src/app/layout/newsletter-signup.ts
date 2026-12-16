import { HttpClient, HttpErrorResponse } from '@angular/common/http';
import { ChangeDetectionStrategy, Component, inject, input, signal } from '@angular/core';
import { firstValueFrom } from 'rxjs';
import { CMS_URL } from '../cms/cms';

type State = 'idle' | 'sending' | 'done' | 'error';

/**
 * Newsletter sign-up (double opt-in). Posts to the CMS through this site's /cms proxy; the CMS emails a
 * confirmation link from infolettre@…, and only confirmed addresses receive campaigns.
 */
@Component({
  selector: 'app-newsletter-signup',
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'block' },
  template: `
    <!-- method/action make it work before hydration or without JavaScript: the CMS then answers with a page. -->
    <form method="post" [action]="action" class="grid gap-4 md:grid-cols-[1fr_1.3fr] md:items-center" (submit)="submit($event)" novalidate>
      <div>
        <h2 class="heading">Infolettre</h2>
        <p class="font-serif text-2xl font-semibold text-primary-foreground">Nouveautés, conseils et promotions</p>
        <p class="mt-1 text-[15px]">Recevez nos nouvelles de {{ siteName() }} directement dans votre boîte courriel.</p>
      </div>

      @if (state() === 'done') {
        <p class="rounded-2xl bg-primary-foreground/10 px-5 py-4 text-[15px] text-primary-foreground" role="status">{{ message() }}</p>
      } @else {
        <div class="grid gap-3">
          <div class="flex flex-col gap-2 sm:flex-row">
            <label class="sr-only" for="nl-name">Prénom</label>
            <input id="nl-name" name="name" autocomplete="given-name" maxlength="200" placeholder="Prénom" class="field sm:w-40" />
            <label class="sr-only" for="nl-email">Courriel</label>
            <input id="nl-email" name="email" type="email" autocomplete="email" required maxlength="254" placeholder="Votre courriel" class="field flex-1" />
            <button type="submit" class="submit" [disabled]="state() === 'sending'">
              {{ state() === 'sending' ? 'Envoi…' : 'M’abonner' }}
            </button>
          </div>
          <!-- Left empty by people; bots that fill it are ignored by the CMS. -->
          <input name="website" tabindex="-1" autocomplete="off" aria-hidden="true" class="absolute -left-[9999px] size-px opacity-0" />
          <label class="flex items-start gap-2 text-[13px] leading-snug">
            <input name="consent" type="checkbox" required class="mt-0.5 size-4 shrink-0 accent-rose" />
            <span>J’accepte de recevoir l’infolettre de {{ siteName() }}. Je peux me désabonner en tout temps.</span>
          </label>
          @if (state() === 'error') {
            <p class="text-[14px] font-medium text-rose" role="alert">{{ message() }}</p>
          }
        </div>
      }
    </form>
  `,
  styles: `
    .heading {
      margin: 0 0 10px;
      font-size: 12px;
      font-weight: 600;
      letter-spacing: 0.14em;
      text-transform: uppercase;
      color: var(--rose);
    }
    .field {
      min-height: 46px;
      border-radius: 999px;
      border: 1px solid oklch(1 0 0 / 22%);
      background: oklch(1 0 0 / 8%);
      padding: 0 18px;
      color: var(--primary-foreground);
      font-size: 15px;
      outline: none;
      transition: border-color 0.15s ease, background-color 0.15s ease;
    }
    .field::placeholder {
      color: oklch(1 0 0 / 55%);
    }
    .field:focus {
      border-color: var(--rose);
      background: oklch(1 0 0 / 12%);
    }
    .submit {
      min-height: 46px;
      border-radius: 999px;
      background: var(--rose);
      color: var(--primary);
      padding: 0 24px;
      font-weight: 600;
      font-size: 15px;
      cursor: pointer;
      transition: filter 0.15s ease, transform 0.15s ease;
    }
    .submit:hover:not(:disabled) {
      filter: brightness(1.06);
      transform: translateY(-1px);
    }
    .submit:disabled {
      opacity: 0.6;
      cursor: progress;
    }
  `,
})
export class NewsletterSignup {
  readonly siteName = input.required<string>();
  private readonly http = inject(HttpClient);
  private readonly cmsUrl = inject(CMS_URL);
  protected readonly action = '/cms/api/newsletter/subscribe';
  protected readonly state = signal<State>('idle');
  protected readonly message = signal('');

  protected async submit(event: Event): Promise<void> {
    event.preventDefault();
    const form = event.target as HTMLFormElement;
    const data = new FormData(form);
    const email = String(data.get('email') ?? '').trim();
    if (!email || !(form.elements.namedItem('email') as HTMLInputElement).checkValidity()) {
      return this.fail('Entrez une adresse courriel valide.');
    }
    if (!data.get('consent')) return this.fail('Cochez la case pour accepter de recevoir l’infolettre.');

    this.state.set('sending');
    try {
      const res = await firstValueFrom(
        this.http.post<{ message: string }>(`${this.cmsUrl}/api/newsletter/subscribe`, {
          email,
          name: String(data.get('name') ?? '').trim(),
          consent: true,
          website: String(data.get('website') ?? ''),
        }),
      );
      this.message.set(res.message);
      this.state.set('done');
    } catch (err) {
      const apiMessage = err instanceof HttpErrorResponse ? err.error?.error?.message : undefined;
      this.fail(apiMessage ? apiMessage.replace(/^consent : /, '').replace(/^email : /, '') : 'Impossible de vous inscrire pour le moment. Réessayez plus tard.');
    }
  }

  private fail(message: string): void {
    this.message.set(message);
    this.state.set('error');
  }
}
