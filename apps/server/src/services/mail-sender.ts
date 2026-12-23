import { APP_BILLING_PARAMETER, type BillingRefund } from '@merkur/shared/api-schema';
import { Effect, Redacted } from 'effect';

import type { EmailDeliveryConfig } from '../config';
import { type InfrastructureError, infrastructureError } from './errors';
import { MAIL_LOCKUP, type MailContent, renderMail } from './mail-message';

/**
 * Resend answers in well under a second; a sign-up waiting on it is a person
 * looking at a spinner, so a stalled send fails and the resend button retries.
 */
const SEND_TIMEOUT = '10 seconds';

/**
 * Email-identity sign-up, password reset and account inactivity notices.
 *
 * Authentication messages go to an address somebody typed, so each call is
 * one send and nothing else: no account lookup, no retries that would make the
 * response time say which message of a pair was sent.
 */
export interface MailSender {
  /** Starts the 30-day notice period for an account inactive for 12 months. */
  sendInactivityNotice(input: {
    readonly to: string;
    readonly idempotencyKey: string;
  }): Effect.Effect<void, InfrastructureError>;
  sendSignUpCode(input: {
    readonly to: string;
    readonly code: string;
    readonly idempotencyKey: string;
  }): Effect.Effect<void, InfrastructureError>;
  sendAlreadyRegistered(input: {
    readonly to: string;
    readonly idempotencyKey: string;
  }): Effect.Effect<void, InfrastructureError>;
  sendPasswordResetCode(input: {
    readonly to: string;
    readonly code: string;
    readonly idempotencyKey: string;
  }): Effect.Effect<void, InfrastructureError>;
  /** The reset form's answer to an address that has no account. */
  sendPasswordResetNoAccount(input: {
    readonly to: string;
    readonly idempotencyKey: string;
  }): Effect.Effect<void, InfrastructureError>;
  /** Tells the account's address that its password was just reset. */
  sendPasswordWasReset(input: {
    readonly to: string;
    readonly idempotencyKey: string;
  }): Effect.Effect<void, InfrastructureError>;
  /**
   * Tells an account with boxes or snapshots that its plan is set to end on
   * `endsAt`, and that they are all deleted then.
   */
  sendPlanEndingNotice(input: {
    readonly to: string;
    readonly endsAt: string;
    readonly idempotencyKey: string;
  }): Effect.Effect<void, InfrastructureError>;
  /**
   * Tells an account with boxes or snapshots that its renewal was not paid:
   * its boxes are stopped, and if Paddle cannot collect, the plan ends and
   * they are all deleted.
   */
  sendPaymentFailedNotice(input: {
    readonly to: string;
    readonly idempotencyKey: string;
  }): Effect.Effect<void, InfrastructureError>;
  /**
   * Tells an account where its refund of `amount` stands: asked for, or
   * approved or refused by Paddle.
   */
  sendRefundNotice(input: {
    readonly to: string;
    readonly status: BillingRefund['status'];
    readonly amount: string;
    readonly idempotencyKey: string;
  }): Effect.Effect<void, InfrastructureError>;
  /**
   * Tells an account taking its data elsewhere that the transfer cannot be
   * completed within 30 days, why, and the date it will be (Data Act Art. 25(4)).
   */
  sendTransitionExtended(input: {
    readonly to: string;
    readonly reason: string;
    readonly until: string;
    readonly idempotencyKey: string;
  }): Effect.Effect<void, InfrastructureError>;
  /**
   * The code that confirms an address typed into the website's waitlist for
   * Ultra (`quarters` 4) or a Mini box (1), `site` being the website's host.
   */
  sendWaitlistCode(input: {
    readonly to: string;
    readonly code: string;
    readonly quarters: number;
    readonly site: string;
    readonly idempotencyKey: string;
  }): Effect.Effect<void, InfrastructureError>;
  /**
   * The waitlist's one message: the hosts have room again for what the
   * address waited for, Ultra's pool (`quarters` 4) or a quarter pool (1),
   * held for it until `heldUntil`.
   */
  sendRoomBack(input: {
    readonly to: string;
    readonly quarters: number;
    readonly heldUntil: number;
    readonly idempotencyKey: string;
  }): Effect.Effect<void, InfrastructureError>;
}

export function createResendMailSender(
  config: EmailDeliveryConfig,
  publicOrigin: string,
): MailSender {
  const host = new URL(publicOrigin).host;
  const send = (operation: string, idempotencyKey: string, to: string, content: MailContent) => {
    const mail = renderMail(content, publicOrigin);
    return Effect.tryPromise({
      try: async (signal) => {
        const response = await fetch(`${config.resendApiUrl}/emails`, {
          method: 'POST',
          headers: {
            authorization: `Bearer ${Redacted.value(config.resendApiKey)}`,
            'content-type': 'application/json',
            'idempotency-key': idempotencyKey,
          },
          body: JSON.stringify({
            from: config.from,
            to: [to],
            subject: mail.subject,
            html: mail.html,
            text: mail.text,
            attachments: [
              {
                content: MAIL_LOCKUP.content,
                filename: MAIL_LOCKUP.filename,
                content_type: 'image/png',
                content_id: MAIL_LOCKUP.contentId,
              },
            ],
          }),
          signal,
        });
        // The body names the provider's reason, never anything the caller
        // needs; it is drained so the connection returns to the pool.
        const detail = await response.text();
        if (!response.ok) throw new Error(`Resend answered ${response.status}: ${detail}`);
      },
      catch: infrastructureError('mail', operation),
    }).pipe(
      Effect.timeout(SEND_TIMEOUT),
      Effect.mapError((error) =>
        error._tag === 'InfrastructureError'
          ? error
          : infrastructureError('mail', operation)(error),
      ),
    );
  };
  // Every mail sent to an address somebody typed into the form says so; the
  // two sent to an account's own address say that instead.
  const typedHere = `You got this because this address was entered on ${host}.`;
  const accountAddress = `You got this because this is the address of a Merkur account on ${host}.`;

  return {
    sendInactivityNotice: ({ to, idempotencyKey }) =>
      send('send-inactivity-notice', idempotencyKey, to, {
        subject: 'Your inactive Merkur account will be deleted',
        preview: 'Sign in within 30 days to keep it.',
        title: 'Your account will be deleted in 30 days.',
        deck: 'Nobody has signed in to it for 12 months.',
        paragraphs: [
          `You have not signed in to your Merkur account on ${host} for 12 months. Your account, linked machines and hosted boxes with everything on them will be deleted in 30 days. Files on your own machines are unaffected.`,
          'To keep your account, sign in within 30 days.',
        ],
        action: { label: 'Sign in to keep it', href: publicOrigin },
        reason: accountAddress,
      }),
    sendSignUpCode: ({ to, code, idempotencyKey }) =>
      send('send-sign-up-code', idempotencyKey, to, {
        subject: `${code} is your Merkur code`,
        preview: `Enter it on ${host} to finish creating your account.`,
        title: 'Finish creating your account.',
        deck: `Enter this code on ${host}.`,
        code: { label: 'Sign-up code', value: code, expiry: 'It expires in 10 minutes.' },
        paragraphs: [],
        footnote:
          'If you did not try to sign up, ignore this email; no account is created without the code.',
        reason: typedHere,
      }),
    sendAlreadyRegistered: ({ to, idempotencyKey }) =>
      send('send-already-registered', idempotencyKey, to, {
        subject: 'Your Merkur sign-in did not match',
        preview: 'This address already has an account, so no code was sent.',
        title: 'This address already has an account.',
        deck: 'So no code was sent.',
        paragraphs: [
          `Someone just tried to sign in or sign up on ${host} with this address.`,
          'If it was you, the password you entered was wrong: go back and sign in with the password you chose when you created the account.',
        ],
        action: { label: 'Sign in', href: publicOrigin },
        footnote: 'If it was not you, nothing has changed and no one has access.',
        reason: typedHere,
      }),
    sendPasswordResetCode: ({ to, code, idempotencyKey }) =>
      send('send-password-reset-code', idempotencyKey, to, {
        subject: `${code} is your Merkur password reset code`,
        preview: `Enter it on ${host} to reset your password.`,
        title: 'Reset your password.',
        deck: `Enter this code on ${host}.`,
        code: { label: 'Reset code', value: code, expiry: 'It expires in 10 minutes.' },
        paragraphs: [],
        notice: {
          tone: 'warn',
          text: 'Resetting the password signs out every browser, unlinks every machine and deletes every hosted box with everything on it.',
        },
        footnote:
          'Nobody from Merkur will ask you for this code. If you did not ask for a reset, ignore this email: nothing changes without the code.',
        reason: typedHere,
      }),
    sendPasswordResetNoAccount: ({ to, idempotencyKey }) =>
      send('send-password-reset-no-account', idempotencyKey, to, {
        subject: 'Your Merkur password reset',
        preview: 'No account uses this address, so there is nothing to reset.',
        title: 'No account uses this address.',
        deck: 'There is nothing to reset.',
        paragraphs: [
          `Someone just asked to reset a Merkur password on ${host} with this address.`,
          'If it was you, your account is under a different address, or you have not created one yet.',
        ],
        footnote: 'If it was not you, ignore this email.',
        reason: typedHere,
      }),
    sendPasswordWasReset: ({ to, idempotencyKey }) =>
      send('send-password-was-reset', idempotencyKey, to, {
        subject: 'Your Merkur password was reset',
        preview: 'Every browser was signed out and every machine was unlinked.',
        title: 'Your password was reset.',
        deck: 'With a code mailed to this address.',
        paragraphs: [
          `The password of your Merkur account on ${host} was just reset. Every browser was signed out, every machine was unlinked and every hosted box was deleted.`,
          'If it was you, link your machines again from the machine list.',
        ],
        action: { label: 'Open Merkur', href: publicOrigin },
        notice: {
          tone: 'bad',
          text: `If it was not you, someone can read this mailbox. Secure it first, then reset the password again on ${host}. Your machines were not reached: a reset cannot open a terminal.`,
        },
        reason: accountAddress,
      }),
    sendPlanEndingNotice: ({ to, endsAt, idempotencyKey }) =>
      send('send-plan-ending-notice', idempotencyKey, to, {
        subject: `Your Merkur boxes are deleted on ${endsAt}`,
        preview: 'Your plan ends then, and nothing of your boxes is kept.',
        title: 'Your plan ends, and your boxes with it.',
        deck: `On ${endsAt}.`,
        paragraphs: [
          `Your plan with boxes on ${host} is set to end on ${endsAt}. When it ends, every box and every snapshot of your account is deleted, and nothing of them is kept.`,
          'To take your data elsewhere, ask under Settings, Account, before then: every box and snapshot is prepared as a disk image to download.',
        ],
        action: { label: 'Open Merkur', href: publicOrigin },
        notice: { tone: 'bad', text: 'A deleted box cannot be brought back.' },
        reason: accountAddress,
      }),
    sendPaymentFailedNotice: ({ to, idempotencyKey }) =>
      send('send-payment-failed-notice', idempotencyKey, to, {
        subject: 'Your Merkur plan was not paid',
        preview: 'Your boxes are stopped until it is.',
        title: 'Your plan was not paid.',
        deck: 'Your boxes are stopped until it is.',
        paragraphs: [
          `The renewal of your plan on ${host} could not be charged, so your boxes are stopped. Paddle, our merchant of record, tries again and emails you how to update your payment method.`,
          'If the payment does not go through and the plan ends, every box and every snapshot of your account is deleted, and nothing of them is kept. To take your data elsewhere, ask under Settings, Account, while the plan lasts.',
        ],
        action: { label: 'Open Merkur', href: publicOrigin },
        notice: { tone: 'bad', text: 'A deleted box cannot be brought back.' },
        reason: accountAddress,
      }),
    sendRefundNotice: ({ to, status, amount, idempotencyKey }) => {
      const billing = { label: 'Open Billing', href: `${publicOrigin}/?${APP_BILLING_PARAMETER}` };
      switch (status) {
        case 'pending':
          return send('send-refund-requested', idempotencyKey, to, {
            subject: 'Your Merkur refund is requested',
            preview: `${amount}, waiting for Paddle to approve it.`,
            title: 'Your refund is requested.',
            deck: `${amount}, waiting for Paddle to approve it.`,
            paragraphs: [
              `We asked Paddle, our merchant of record, to return ${amount} to the payment method you used for your plan on ${host}. The plan has ended, which is what Paddle's own "Subscription canceled" email is about.`,
              'We email you again when Paddle has decided. Once it is approved, your bank can take a few days to show it.',
            ],
            action: billing,
            reason: accountAddress,
          });
        case 'approved':
          return send('send-refund-approved', idempotencyKey, to, {
            subject: 'Your Merkur refund is approved',
            preview: `${amount} is on its way back to you.`,
            title: 'Your refund is approved.',
            deck: `${amount} is on its way back to you.`,
            paragraphs: [
              `Paddle, our merchant of record, approved your refund for ${host} and is returning ${amount} to the payment method you used. Your bank can take a few days to show it.`,
            ],
            action: billing,
            reason: accountAddress,
          });
        case 'refused':
          return send('send-refund-refused', idempotencyKey, to, {
            subject: 'Your Merkur refund was not approved',
            preview: 'Contact us and we will sort it out.',
            title: 'Your refund was not approved.',
            deck: 'Contact us and we will sort it out.',
            paragraphs: [
              `Paddle, our merchant of record, did not approve your refund of ${amount} for ${host}. Nothing has been returned yet.`,
            ],
            action: { label: 'Contact us', href: 'https://merkur.sh/contact' },
            reason: accountAddress,
          });
      }
    },
    sendTransitionExtended: ({ to, reason, until, idempotencyKey }) =>
      send('send-transition-extended', idempotencyKey, to, {
        subject: 'Your Merkur data transfer needs more time',
        preview: `It will be ready by ${until}.`,
        title: 'Your data transfer needs more time.',
        deck: `It will be complete by ${until}.`,
        paragraphs: [
          `We cannot complete the transfer of your data from ${host} within 30 days of your request. ${reason}`,
          `It will be complete by ${until}. Your data is kept, and you can keep using the service as before until then.`,
        ],
        action: { label: 'Open Merkur', href: publicOrigin },
        reason: accountAddress,
      }),
    sendWaitlistCode: ({ to, code, quarters, site, idempotencyKey }) => {
      const what = quarters >= 4 ? 'Ultra' : 'a Mini box';
      return send('send-waitlist-code', idempotencyKey, to, {
        subject: `${code} is your Merkur waitlist code`,
        preview: `Enter it on ${site} to join the waitlist for ${what}.`,
        title: 'Confirm your place on the waitlist.',
        deck: `Enter this code on ${site}.`,
        code: { label: 'Waitlist code', value: code, expiry: 'It expires in 10 minutes.' },
        paragraphs: [
          `Once you confirm, we write to this address once, when the hosts have room for ${what} again, and hold that room for you for a day.`,
        ],
        footnote:
          'If you did not ask to join, ignore this email; without the code, the address is not kept.',
        reason: `You got this because this address was entered on ${site}.`,
      });
    },
    sendRoomBack: ({ to, quarters, heldUntil, idempotencyKey }) => {
      const ultra = quarters >= 4;
      const back = ultra ? 'Ultra is back' : 'Mini boxes are back';
      const until = new Date(heldUntil).toLocaleString('en-GB', {
        day: 'numeric',
        month: 'long',
        hour: '2-digit',
        minute: '2-digit',
        timeZone: 'UTC',
        timeZoneName: 'short',
      });
      return send('send-room-back', idempotencyKey, to, {
        subject: `${back} on Merkur, held for you until ${until}`,
        preview: `We are holding ${ultra ? 'its pool' : 'one'} for you until ${until}.`,
        title: `${back}.`,
        deck: `We are holding ${ultra ? "Ultra's pool" : 'a Mini box'} for you until ${until}.`,
        paragraphs: [
          `Until then the room is on sale to this address alone: sign in to Merkur with it and buy ${ultra ? 'Ultra' : 'a Mini box'} in Settings, Billing. If you sign up with it instead, your account can buy it too.`,
          'After that the room goes to the next person on the waitlist, and your address leaves it. This is the only email the waitlist sends.',
        ],
        action: {
          label: ultra ? 'Buy Ultra' : 'Add a Mini box',
          href: new URL(`/?${APP_BILLING_PARAMETER}`, publicOrigin).href,
        },
        reason: 'You got this because this address joined the waitlist for box room on Merkur.',
      });
    },
  };
}
