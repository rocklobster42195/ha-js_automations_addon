import { fixture, html, expect, aTimeout } from '@open-wc/testing';
import './webhook-panel';
import type { WebhookPanel } from './webhook-panel';

describe('webhook-panel: port not published', () => {
  const mount = async (data: { published: boolean; externalUrl: string }) => {
    window.apiFetch = (async () => ({
      ok: true,
      json: async () => ({ port: 3001, webhooks: [], ...data }),
    })) as never;
    const el = await fixture<WebhookPanel>(html`<webhook-panel></webhook-panel>`);
    await aTimeout(0);
    await el.updateComplete;
    return el.shadowRoot!.textContent!.replace(/\s+/g, ' ');
  };

  afterEach(() => {
    delete window.apiFetch;
  });

  it('says nothing while the port is published', async () => {
    expect(await mount({ published: true, externalUrl: 'https://hooks.example.com' })).to.not.contain('not published');
  });

  it('warns that webhooks cannot be reached without an external URL', async () => {
    expect(await mount({ published: false, externalUrl: '' })).to.contain('webhooks cannot be reached from outside');
  });

  it('still warns when an external URL is set: a proxy on the host port gets no connection', async () => {
    const text = await mount({ published: false, externalUrl: 'https://hooks.example.com' });
    expect(text).to.contain('Port 3001 is not published');
    expect(text).to.contain('external URL');
  });
});
