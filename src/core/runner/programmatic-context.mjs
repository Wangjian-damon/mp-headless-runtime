import { AsyncLocalStorage } from 'node:async_hooks';

export const PAGE_SYMBOL = Symbol('mp-headless-runtime.programmaticPage');
export const LOCATOR_SYMBOL = Symbol('mp-headless-runtime.programmaticLocator');

export const activeContextStorage = new AsyncLocalStorage();

export class ExpectAssertionError extends Error {
  constructor(message, { unsupported = false } = {}) {
    super(message);
    this.name = unsupported ? 'UnsupportedCapabilityError' : 'ExpectAssertionError';
    this.isExpectFailure = !unsupported;
    this.isUnsupportedCapability = unsupported;
  }
}
