import { moneyText } from '@merkur/shared';
import type { BillingRefund } from '@merkur/shared/api-schema';
import { type Component, onSettled, Show } from 'solid-js';

import { LOCALE } from '../lib/locale';

/** Merkur's own contact page, where a refund Paddle refused is settled. */
const CONTACT_URL = 'https://merkur.sh/contact';

const TITLE: Readonly<Record<BillingRefund['status'], string>> = {
  pending: 'Refund requested',
  approved: 'Refund approved',
  refused: 'Refund not approved',
};

/** What happens next, in the words the row and the dialog share. */
const NEXT: Readonly<Record<BillingRefund['status'], string>> = {
  pending: 'Paddle approves it first. Then your bank can take a few days to show it.',
  approved:
    'Paddle is returning it to your payment method. Your bank can take a few days to show it.',
  refused: 'Nothing has been returned yet.',
};

export const refundTitle = (refund: BillingRefund): string => TITLE[refund.status];
export const refundNext = (refund: BillingRefund): string => NEXT[refund.status];
export const refundAmount = (refund: BillingRefund): string =>
  moneyText(refund.amount, refund.currency, LOCALE);

const day = (at: number): string =>
  new Date(at).toLocaleDateString(LOCALE, { day: 'numeric', month: 'long' });

/**
 * Where the account's refund stands, under its plan: the amount, the day it was
 * asked for or decided, and what happens next. It changes in place as Paddle
 * decides, and says so to a screen reader.
 */
const RefundStatus: Component<{
  readonly refund: BillingRefund;
  /** This screen has just asked for it: takes focus from the control that did, which is gone. */
  readonly asked: boolean;
  onAsked(refund: BillingRefund): void;
}> = (props) => {
  let rowEl!: HTMLDivElement;
  onSettled(() => {
    if (!props.asked) return;
    const { refund, onAsked } = props;
    // The row is in the document only once the view that brought it is: a
    // microtask later, when it can take focus and the dialog can return it here.
    queueMicrotask(() => {
      rowEl.focus({ preventScroll: true });
      onAsked(refund);
    });
  });
  return (
    <div class="pref-group">
      <div
        ref={rowEl}
        role="status"
        tabindex="-1"
        class="pref-row !items-start outline-none"
        data-refund={props.refund.status}
      >
        <div class="min-w-0 flex-1">
          <p class="pref-name">{refundTitle(props.refund)}</p>
          <p class="pref-terms mt-1">
            {refundNext(props.refund)}
            <Show when={props.refund.status === 'refused'}>
              {' '}
              <a
                class="text-ink underline underline-offset-2"
                href={CONTACT_URL}
                target="_blank"
                rel="noopener"
              >
                Contact us
              </a>{' '}
              and we will sort it out.
            </Show>
          </p>
        </div>
        <div class="flex shrink-0 flex-col items-end gap-[3px] text-right">
          <span class="font-mono text-[13px] tabular-nums text-ink">
            {refundAmount(props.refund)}
          </span>
          <span class="text-[12px] text-meta frame:text-[13px]">{day(props.refund.at)}</span>
        </div>
      </div>
    </div>
  );
};

export default RefundStatus;
