import { SEND_DISPATCH_LISTENER_KEY } from '../consts';
import {
  notifyHiddenRequestListener,
  readHiddenRequestListener,
  setHiddenMember,
} from './hidden-member';
import type { AdapterRequest } from '../types';

/**
 * Told `true` as the adapter hands the request to its transport - or, for `MockAdapter`,
 * to its route - and `false` when the transport then refused it with none of it sent.
 */
export type SendDispatchListener = (isDispatched: boolean) => void;

/**
 * Hands the adapter `request` is sent through a listener for the moment it hands the
 * request on, under {@link SEND_DISPATCH_LISTENER_KEY}.
 *
 * Not a field of `AdapterRequest`: it is how `HTTPClient` tells a redirect hop a built-in
 * adapter refused, or a cancel ended, before any of it went out from one that was sent,
 * and so reports that hop's redirect as detected rather than followed. Under a
 * `Symbol.for` key, so an adapter from another bundle finds it, and not enumerable, so an
 * adapter that spreads the request into a new object does not carry it on. Handed to the
 * built-in adapters only: what another adapter sends is not known, so its hops count as
 * sent. An adapter that calls it only touches its own requests.
 */
export function listenForSendDispatch(
  request: AdapterRequest,
  listener: SendDispatchListener,
): void {
  setHiddenMember(request, SEND_DISPATCH_LISTENER_KEY, listener);
}

/**
 * The dispatch listener on `request`, if it carries one. Read through a guarded accessor:
 * a request an adapter is driven with directly is the caller's, and a getter that throws
 * there means no listener rather than a failed send.
 */
export function readSendDispatchListener(
  request: AdapterRequest,
): SendDispatchListener | undefined {
  return readHiddenRequestListener<SendDispatchListener>(
    request,
    SEND_DISPATCH_LISTENER_KEY,
  );
}

/**
 * Tells `listener` whether the request has been handed on. One that throws - one a
 * caller driving the adapter directly put on its request - is ignored: the send goes on
 * whatever it does.
 */
export function notifySendDispatch(
  listener: SendDispatchListener | undefined,
  isDispatched: boolean,
): void {
  notifyHiddenRequestListener(listener, isDispatched);
}
