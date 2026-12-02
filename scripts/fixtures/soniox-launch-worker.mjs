// A private staging provider for latency and callback fault tests. Uses synthetic text and never downloads audio.
const fixture = {
  async fetch(request, env, context) {
    const url = new URL(request.url);
    if (!env.FIXTURE_API_KEY || request.headers.get('authorization') !== `Bearer ${env.FIXTURE_API_KEY}`) return new Response(null, { status: 401 });
    if (request.method === 'POST' && url.pathname === '/v1/transcriptions') {
      if (env.FIXTURE_SCENARIO === 'throttle') return Response.json({ error: 'fixture throttle' }, { status: 429, headers: { 'Retry-After': '15' } });
      const body = await request.json();
      const callback = URL.parse(body.webhook_url);
      const app = URL.parse(env.FIXTURE_APP_ORIGIN);
      if (!app || app.protocol !== 'https:' || ['app.getcallery.com', 'www.getcallery.com', 'getcallery.com'].includes(app.hostname)
          || !callback || callback.origin !== app.origin || callback.pathname !== '/api/webhooks/soniox'
          || body.webhook_auth_header_name !== 'X-Soniox-Secret' || !body.webhook_auth_header_value
          || body.enable_language_identification !== true) {
        return Response.json({ error: 'invalid fixture destination' }, { status: 400 });
      }
      const id = crypto.randomUUID();
      if (env.FIXTURE_SCENARIO !== 'omit') context.waitUntil((async () => {
        await new Promise(resolve => setTimeout(resolve, 10_000));
        const init = { method: 'POST', redirect: 'error', signal: AbortSignal.timeout(4000),
          headers: { 'Content-Type': 'application/json', 'X-Soniox-Secret': body.webhook_auth_header_value },
          body: JSON.stringify({ id, status: 'completed' }),
        };
        const first = await fetch(callback, init);
        if (!first.ok) throw new Error('The staging callback rejected synthetic completion.');
        await first.body?.cancel();
        if (env.FIXTURE_SCENARIO === 'duplicate') {
          const repeated = await fetch(callback, init);
          await repeated.body?.cancel();
        }
      })());
      return Response.json({ id, status: 'queued' }, { status: 201 });
    }
    const job = url.pathname.match(/^\/v1\/transcriptions\/([a-f0-9-]{36})(\/transcript)?$/);
    if (job && request.method === 'GET') return Response.json(job[2] ? {
      id: job[1], text: 'Synthetic recording for staging.',
      tokens: [{ text: 'Synthetic recording for staging.', start_ms: 0, end_ms: 750, speaker: '1', language: 'en', confidence: 1 }],
    } : { id: job[1], status: 'completed', audio_duration_ms: 1000 });
    if (job && !job[2] && request.method === 'DELETE') return new Response(null, { status: 204 });
    return new Response(null, { status: 404 });
  },
};

export default fixture;
