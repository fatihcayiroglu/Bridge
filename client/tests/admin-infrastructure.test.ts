import { describe, expect, it, vi } from 'vitest';
import { render, fireEvent, waitFor } from '@testing-library/svelte';
import AdminInfrastructure from '../js/admin/AdminInfrastructure.svelte';

function jsonRes(body: unknown, ok = true): Response {
  return {
    ok,
    status: ok ? 200 : 503,
    json: async () => body,
  } as unknown as Response;
}

describe('AdminInfrastructure (D10-35-20 / Roadmap G5)', () => {
  it('loads and displays health, storage, regions, SFU workers, release version, and service components', async () => {
    const request = vi.fn(async (path: string) => {
      if (path === '/health/stats') {
        return jsonRes({
          status: 'ok',
          version: '1.125.0',
          uptime: 3725,
          db: 'postgres',
          memory: { rss: '128 MB', heapUsed: '64 MB', heapTotal: '96 MB' },
          socket: { connectedSockets: 42 },
          storage: { freeMB: 20480, totalMB: 51200, low: false },
        });
      }
      if (path === '/health/regions') {
        return jsonRes({
          mode: 'regions',
          region: 'eu-central',
          primary: 'eu-central',
          standbys: [{ region: 'us-east' }, { region: 'ap-south' }],
        });
      }
      if (path === '/health/mediasoup') {
        return jsonRes({ status: 'ok', workers: { workers: 4, healthy: 4 } });
      }
      if (path === '/api/status') {
        return jsonRes({
          overall: 'operational',
          parts: [
            { id: 'messaging', name: 'Messaging', state: 'operational' },
            { key: 'voice', status: 'degraded' },
          ],
        });
      }
      return jsonRes({}, false);
    });
    const guard = vi.fn(async (run: () => Promise<void>) => { await run(); });

    const { getByTestId, getByText, getByRole } = render(AdminInfrastructure, {
      props: { request, guard },
    });

    await waitFor(() => {
      expect(getByTestId('infra-status').textContent).toBe('ok');
    });
    expect(getByTestId('infra-version').textContent).toBe('1.125.0');
    expect(getByTestId('infra-storage-free').textContent).toBe('20480 MB / 51200 MB');
    expect(getByTestId('infra-region-mode').textContent).toBe('regions');
    expect(getByTestId('infra-sfu').textContent?.trim()).toBe('4 / 4');
    expect(getByText('1h 2m')).toBeTruthy();
    expect(getByText('us-east, ap-south')).toBeTruthy();
    expect(getByText('Messaging')).toBeTruthy();
    expect(getByText('voice')).toBeTruthy();

    // Refresh reloads all four endpoints
    await fireEvent.click(getByRole('button'));
    await waitFor(() => {
      expect(request).toHaveBeenCalledTimes(8);
    });
  });

  it('handles low disk, single-region fallback, unconfigured SFU, and missing optional endpoints cleanly', async () => {
    const request = vi.fn(async (path: string) => {
      if (path === '/health/stats') {
        return jsonRes({
          status: 'ok',
          version: '1.125.0',
          uptime: 95,
          db: 'postgres',
          socket: {},
          storage: { freeMB: 120, totalMB: 1024, low: true },
        });
      }
      if (path === '/health/regions') {
        return jsonRes({ mode: 'single', region: null });
      }
      if (path === '/health/mediasoup') {
        return jsonRes({ status: 'ok', workers: {} });
      }
      if (path === '/api/status') {
        return jsonRes({
          components: [{ id: 'files' }],
        });
      }
      return jsonRes({}, false);
    });
    const guard = vi.fn(async (run: () => Promise<void>) => { await run(); });

    const { getByTestId, getByText } = render(AdminInfrastructure, {
      props: { request, guard },
    });

    await waitFor(() => {
      expect(getByTestId('infra-status').textContent).toBe('ok');
    });
    expect(getByText('1m 35s')).toBeTruthy();
    expect(getByTestId('infra-region-mode').textContent).toBe('single');
    expect(getByTestId('infra-sfu').textContent?.trim()).toBe('0 / 0');
    expect(getByText('files')).toBeTruthy();
  });

  it('shows mediasoup note or status fallback when workers is null', async () => {
    const request = vi.fn(async (path: string) => {
      if (path === '/health/stats') {
        return jsonRes({ status: 'ok', version: '1.125.0', uptime: 10, db: 'postgres', storage: null });
      }
      if (path === '/health/mediasoup') {
        return jsonRes({ status: 'ok', workers: null, note: 'mediasoup not configured' });
      }
      return jsonRes({}, false);
    });
    const guard = vi.fn(async (run: () => Promise<void>) => { await run(); });
    const { getByTestId, unmount } = render(AdminInfrastructure, { props: { request, guard } });
    await waitFor(() => {
      expect(getByTestId('infra-sfu').textContent?.trim()).toBe('mediasoup not configured');
    });
    unmount();

    const requestNoNote = vi.fn(async (path: string) => {
      if (path === '/health/stats') {
        return jsonRes({ status: 'ok', version: '1.125.0', uptime: 10, db: 'postgres', storage: null });
      }
      if (path === '/health/mediasoup') {
        return jsonRes({ status: 'ok', workers: null });
      }
      return jsonRes({}, false);
    });
    const second = render(AdminInfrastructure, { props: { request: requestNoNote, guard } });
    await waitFor(() => {
      expect(second.getByTestId('infra-sfu').textContent?.trim()).toBe('ok');
    });
  });

  it('shows unknown state when storage and regions are null and delegates /health/stats failure to guard', async () => {
    const request = vi.fn(async (path: string) => {
      if (path === '/health/stats') {
        return jsonRes({ status: 'ok', version: '1.125.0', uptime: 12, db: 'postgres', storage: null });
      }
      return jsonRes({}, false);
    });
    const guard = vi.fn(async (run: () => Promise<void>) => { await run(); });

    const { getAllByText } = render(AdminInfrastructure, {
      props: { request, guard },
    });
    await waitFor(() => {
      expect(getAllByText(/Bilinmiyor|Unknown/).length).toBeGreaterThanOrEqual(2);
    });

    const failingRequest = vi.fn(async () => jsonRes({}, false));
    let caught: unknown = null;
    const catchingGuard = vi.fn(async (run: () => Promise<void>) => {
      try { await run(); } catch (err) { caught = err; }
    });
    render(AdminInfrastructure, { props: { request: failingRequest, guard: catchingGuard } });
    await waitFor(() => {
      expect(caught).toBeInstanceOf(Error);
    });
  });
});
