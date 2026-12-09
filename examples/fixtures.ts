import { DEFAULT_POLICY, matchAt } from '../src/custody/docket.js';
import type { Collect, Counted, Dispatch, Event, Found, Receive, RequestSlip, Sealed } from '../src/wire/event.js';
import { packRegister } from '../src/wire/register.js';

export const found: Found = {
  id: 'found-pouch', item: 'pouch', kind: 'found', minute: 10, counter: 'foyer',
  family: 'bag', color: 'gray', marks: ['铜扣', 'blue stripe', 'round tab'],
};
export const sealed: Sealed = {
  id: 'seal-pouch', item: 'pouch', kind: 'sealed', minute: 12, counter: 'foyer', seal: 'seal-f',
};
export const dispatched: Dispatch = {
  id: 'ship-pouch', item: 'pouch', kind: 'dispatch', minute: 20, from: 'foyer', to: 'gallery',
  seal: 'seal-f', until: 36,
};
export const received: Receive = {
  id: 'arrive-pouch', item: 'pouch', kind: 'receive', minute: 30, counter: 'gallery',
  dispatch: 'ship-pouch', seal: 'seal-f',
};
export const counted: Counted = {
  id: 'count-pouch', item: 'pouch', kind: 'count', minute: 31, counter: 'gallery',
  seal: 'seal-f', sight: 'seen',
};
export const request: RequestSlip = {
  id: 'claim-pouch', item: 'pouch', kind: 'request', minute: 32, counter: 'gallery',
  family: 'bag', color: 'gray', marks: ['铜扣', 'blue stripe'],
};

export const packAt = (counter: string, packet: string, ...events: Event[]): Buffer => packRegister(counter, packet, events);
export const fromFoyer = (): Buffer => packAt('foyer', 'outbound', found, sealed, dispatched);
export const toGallery = (): Buffer => packAt('gallery', 'received', received, counted, request);
export const beforePickup = (): Buffer[] => [fromFoyer(), toGallery()];

export function pickup(inputs = beforePickup(), minute = 33): Collect {
  return {
    id: 'take-pouch',
    item: 'pouch',
    kind: 'collect',
    minute,
    counter: 'gallery',
    request: request.id,
    seal: 'seal-f',
    report: matchAt(inputs, DEFAULT_POLICY, minute, request.id).proof,
  };
}

export function fullCase() {
  const inputs = beforePickup();
  return [...inputs, packAt('gallery', 'release', pickup(inputs))];
}
