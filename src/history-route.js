// Host HTTP route consumed by the client half (history panel and chat hint).
// Auth is left at the host default: a same-origin browser fetch is admitted,
// an anonymous remote request is refused by the web carrier.

export const HISTORY_ROUTE = '/dsh-self-improving-skills/history';

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  });
  res.end(body);
}

export function createHistoryRoute({ history, root, hint = false }) {
  return {
    kind: 'exact',
    path: HISTORY_ROUTE,
    async handler(req, res) {
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        res.writeHead(405, { allow: 'GET, HEAD' });
        res.end();
        return;
      }
      try {
        const url = new URL(req.url ?? '/', 'http://localhost');
        const sessionId = url.searchParams.get('sessionId') || undefined;
        const limit = url.searchParams.get('limit') ?? undefined;
        const entries = await history.list({ sessionId, limit });
      const payload = {
        entries,
        root,
        historyPath: history.filePath,
        // UI preferences the client half reads from this payload: the chatbox
        // hint button is off unless the user enables it in the config file.
        ui: { hint: hint === true },
        generatedAt: new Date().toISOString(),
      };
        if (req.method === 'HEAD') {
          res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
          res.end();
          return;
        }
        sendJson(res, 200, payload);
      } catch (error) {
        try {
          sendJson(res, 500, { error: String(error?.message ?? error) });
        } catch {
          res.end();
        }
      }
    },
  };
}
