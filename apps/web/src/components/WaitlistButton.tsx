import type { BillingResponse, WaitedQuarters } from '@merkur/shared/api-schema';
import type { Component } from 'solid-js';

import { WAITED } from '../app/billing';
import { ariaBool } from '../lib/aria';
import BusyLabel from './BusyLabel';

/**
 * In place of a control that would buy room the hosts have sold out: a place
 * on the waitlist for it, or, once the account holds one, the way off it.
 * Its reason is the sold-out line `describedBy` names (`soldOutText`).
 */
const WaitlistButton: Component<{
  readonly view: BillingResponse;
  readonly quarters: WaitedQuarters;
  readonly controls: {
    readonly busy: boolean;
    joinWaitlist(quarters: WaitedQuarters): void;
    leaveWaitlist(): void;
  };
  readonly describedBy: string;
  readonly class: string;
  readonly onFill?: boolean;
}> = (props) => {
  const waiting = () => props.view.waitlist === props.quarters;
  return (
    <button
      type="button"
      class={props.class}
      aria-describedby={props.describedBy}
      aria-busy={ariaBool(props.controls.busy)}
      aria-disabled={ariaBool(props.controls.busy)}
      onClick={() => {
        if (props.controls.busy) return;
        if (waiting()) props.controls.leaveWaitlist();
        else props.controls.joinWaitlist(props.quarters);
      }}
    >
      <BusyLabel
        busy={props.controls.busy}
        idle={waiting() ? 'Leave the waitlist' : `Tell me when ${WAITED[props.quarters]} is back`}
        pending={waiting() ? 'Leaving…' : 'Joining…'}
        spinnerClass="h-3 w-3"
        onFill={props.onFill}
      />
    </button>
  );
};

export default WaitlistButton;
