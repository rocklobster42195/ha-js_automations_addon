import { fixture, html, expect, aTimeout } from '@open-wc/testing';
import './event-inspector';
import type { EventInspector } from './event-inspector';

describe('event-inspector i18n', () => {
  afterEach(() => {
    delete window.i18next;
  });

  it('shows the fallback texts before i18next is ready and the translations once it is', async () => {
    const handlers: Record<string, () => void> = {};
    const i18n = {
      isInitialized: false,
      language: 'de',
      t: (key: string, opts?: Record<string, unknown>) => (i18n.isInitialized ? `T:${key}` : ''),
      on: (ev: string, cb: () => void) => (handlers[ev] = cb),
      off: () => undefined,
    };
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    window.i18next = i18n as any;

    const el = await fixture<EventInspector>(html`<event-inspector></event-inspector>`);
    const btn = el.shadowRoot!.querySelector('.ei-fire-btn')!;
    const input = el.shadowRoot!.querySelector<HTMLInputElement>('.ei-fire-type')!;
    expect(btn.textContent!.trim()).to.equal('Fire');
    expect(input.placeholder).to.equal('Event type, e.g. my_event');

    i18n.isInitialized = true;
    handlers.initialized();
    await aTimeout(50);
    expect(btn.textContent!.trim()).to.equal('T:devtools.fire_event');
  });
});
