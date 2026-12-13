import { fixture, html, expect, aTimeout } from '@open-wc/testing';
import sinon from 'sinon';
import './mcp-panel';
import type { McpPanel } from './mcp-panel';
import type { JsaSocket } from './global';

type Handler = (...args: unknown[]) => unknown;

function fakeSocket(): JsaSocket & { handlers: Record<string, Handler> } {
  const handlers: Record<string, Handler> = {};
  return {
    connected: true,
    on: (event: string, cb: Handler) => {
      handlers[event] = cb;
    },
    emit: sinon.stub(),
    handlers,
  };
}

const STATUS = {
  enabled: true,
  running: true,
  port: 3002,
  path: '/mcp',
  externalUrl: '',
  allowlist: [],
  created: '2026-01-01T00:00:00Z',
  rotated: null,
};
describe('mcp-panel', () => {
  let socket: ReturnType<typeof fakeSocket>;
  let api: sinon.SinonStub;
  let clipboard: sinon.SinonStub;

  const mount = async (status: Partial<typeof STATUS> = {}, proposals: unknown[] = []) => {
    api = sinon.stub().callsFake(async (url: string) => {
      const body: Record<string, unknown> = {
        'api/mcp': { ...STATUS, ...status },
        'api/mcp/proposals': proposals,
        'api/mcp/token': { token: 'jsamcp_secret123' },
        'api/mcp/rotate': { token: 'jsamcp_rotated456' },
      };
      return { ok: true, json: async () => body[url] };
    });
    window.apiFetch = api as never;
    const el = await fixture<McpPanel>(html`<mcp-panel></mcp-panel>`);
    await aTimeout(0);
    await el.updateComplete;
    return el;
  };
  const text = (el: McpPanel) => el.shadowRoot!.textContent!.replace(/\s+/g, ' ');
  const click = async (el: McpPanel, selector: string, index = 0) => {
    (el.shadowRoot!.querySelectorAll(selector)[index] as HTMLElement).click();
    await aTimeout(0);
    await el.updateComplete;
  };

  beforeEach(() => {
    socket = fakeSocket();
    window.socket = socket;
    clipboard = sinon.stub(navigator.clipboard, 'writeText').resolves();
  });

  afterEach(() => {
    clipboard.restore();
    delete window.socket;
    delete window.apiFetch;
    delete window.confirmDialog;
  });

  it('names the port actually in use in the endpoint hint, not the default', async () => {
    const el = await mount({ port: 3102 });
    expect(text(el)).to.contain('http://<IP>:3102');
    expect(text(el)).to.contain('Do not expose port 3102');
    expect(text(el)).to.not.contain('3002');
  });

  it('shows the running state, the derived endpoint and a masked token', async () => {
    const el = await mount();
    expect(text(el)).to.contain('running on port 3002');
    expect(text(el)).to.contain(`http://${window.location.hostname}:3002/mcp`);
    expect(text(el)).to.contain('••••');
    expect(text(el)).to.not.contain('jsamcp_secret123');
  });

  it('explains when the server is enabled but not listening', async () => {
    const el = await mount({ running: false });
    expect(text(el)).to.contain('not running yet');
  });

  it('prefers the configured external URL and trims trailing slashes', async () => {
    const el = await mount({ externalUrl: 'https://mcp.example.com/' });
    expect(text(el)).to.contain('https://mcp.example.com/mcp');
  });

  it('offers a one-click .mcpb download for the endpoint that is shown', async () => {
    const el = await mount();
    const link = el.shadowRoot!.querySelector<HTMLAnchorElement>('a.install-btn')!;
    expect(link.hasAttribute('download')).to.equal(true);
    const url = new URL(link.getAttribute('href')!, window.location.href);
    expect(url.pathname.endsWith('/api/mcp/mcpb')).to.equal(true);
    expect(url.searchParams.get('url')).to.equal(`http://${window.location.hostname}:3002/mcp`);

    const external = await mount({ externalUrl: 'https://mcp.example.com' });
    const extUrl = new URL(
      external.shadowRoot!.querySelector('a.install-btn')!.getAttribute('href')!,
      window.location.href
    );
    expect(extUrl.searchParams.get('url')).to.equal('https://mcp.example.com/mcp');
  });

  it('points to the dev-tools tab for the tool-call log', async () => {
    const el = await mount();
    expect(text(el)).to.contain('dev-tools tab "MCP"');
  });

  it('reveals the token on demand and hides it again', async () => {
    const el = await mount();
    await click(el, '.icon-btn[title="Show / hide"]');
    expect(text(el)).to.contain('jsamcp_secret123');
    await click(el, '.icon-btn[title="Show / hide"]');
    expect(text(el)).to.not.contain('jsamcp_secret123');
  });

  it('copies a Claude Desktop config with the token passed via env, --allow-http only for http', async () => {
    const el = await mount();
    await click(el, '.snippet-btn');
    const config = JSON.parse(clipboard.firstCall.args[0]);
    const server = config.mcpServers['js-automations'];
    expect(server.command).to.equal('npx');
    expect(server.args).to.deep.equal([
      '-y',
      'mcp-remote',
      `http://${window.location.hostname}:3002/mcp`,
      '--header',
      'Authorization:${AUTH_HEADER}',
      '--allow-http',
    ]);
    expect(server.env).to.deep.equal({ AUTH_HEADER: 'Bearer jsamcp_secret123' });
    expect(clipboard.firstCall.args[0]).to.not.contain('--allow-http"\n    ,');

    const secure = await mount({ externalUrl: 'https://mcp.example.com' });
    await click(secure, '.snippet-btn');
    const secureArgs = JSON.parse(clipboard.lastCall.args[0]).mcpServers['js-automations'].args;
    expect(secureArgs).to.not.include('--allow-http');
    expect(secureArgs).to.include('https://mcp.example.com/mcp');
  });

  describe('rotating the token', () => {
    const rotateCalls = () => api.getCalls().filter((c) => c.args[0] === 'api/mcp/rotate');

    it('does nothing when the user declines', async () => {
      window.confirmDialog = { confirm: sinon.stub().resolves(false) } as never;
      const el = await mount();
      await click(el, '.icon-btn[title="Create new token"]');
      expect(rotateCalls().length).to.equal(0);
    });

    it('creates a new token after confirmation and shows it', async () => {
      window.confirmDialog = { confirm: sinon.stub().resolves(true) } as never;
      const el = await mount();
      await click(el, '.icon-btn[title="Create new token"]');
      expect(rotateCalls().length).to.equal(1);
      expect(rotateCalls()[0].args[1]).to.deep.equal({ method: 'POST' });
      expect(text(el)).to.contain('jsamcp_rotated456');
    });
  });

  describe('live status', () => {
    it('follows status changes pushed by the server', async () => {
      const el = await mount({ running: false });
      socket.handlers['mcp_status_changed']({ ...STATUS, running: true });
      await el.updateComplete;
      expect(text(el)).to.contain('running on port 3002');
    });
  });
  describe('proposals (access level "propose")', () => {
    const ROW = { kind: 'script', card: null, isNew: false, updatedAt: 1 };

    it('shows nothing while there are no proposals', async () => {
      const el = await mount();
      expect(el.shadowRoot!.querySelector('.proposals')).to.equal(null);
    });

    it('lists open proposals with a Review button, closed ones with their status', async () => {
      const el = await mount({}, [
        { ...ROW, id: 1, filename: 'a.ts', status: 'open' },
        { ...ROW, id: 2, filename: 'b.ts', status: 'rejected' },
        { ...ROW, id: 3, kind: 'card', filename: 'a.ts', card: 'a-day-card', status: 'open' },
      ]);
      const rows = [...el.shadowRoot!.querySelectorAll('.proposal-row')];
      expect(rows.length).to.equal(3);
      expect(rows[0].textContent).to.contain('a.ts');
      expect(rows.filter((r) => r.querySelector('button')).length).to.equal(2);
      expect(rows.find((r) => r.textContent!.includes('b.ts'))!.textContent).to.contain('rejected');
      expect(text(el)).to.contain('a-day-card');
    });

    it('opens the diff tab of a proposal when Review is clicked', async () => {
      const open = sinon.stub().resolves();
      window.openProposalTab = open as never;
      const el = await mount({}, [{ ...ROW, id: 7, filename: 'a.ts', status: 'open' }]);
      (el.shadowRoot!.querySelector('.proposal-row button') as HTMLButtonElement).click();
      expect(open.calledOnceWithExactly(7)).to.equal(true);
      delete window.openProposalTab;
    });

    it('follows proposals pushed by the server', async () => {
      const el = await mount();
      socket.handlers['mcp_proposals_changed']([{ ...ROW, id: 9, filename: 'live.ts', status: 'open' }]);
      await el.updateComplete;
      expect(text(el)).to.contain('live.ts');
    });

    it('ignores an unexpected answer instead of breaking the panel', async () => {
      const el = await mount({}, {} as never);
      expect(el.shadowRoot!.querySelector('.proposals')).to.equal(null);
      expect(text(el)).to.contain('running on port 3002');
    });
  });
});
