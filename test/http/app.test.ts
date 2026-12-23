import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { loadConfig } from '../../src/config.js';
import { createApp } from '../../src/http/app.js';
import { createLogger } from '../../src/util/logger.js';
import { ENV } from '../env.js';

function start() {
  const lines: string[] = [];
  const logger = createLogger({ level: 'debug', sink: (line) => lines.push(line) });
  return { app: createApp(loadConfig(ENV), { logger }), lines };
}

describe('app', () => {
  it('answers /healthz', async () => {
    const res = await request(start().app).get('/healthz');
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ status: 'ok', version: '0.1.0' });
  });

  it('does not serve /mcp or sign-in without a JLR client', async () => {
    const res = await request(start().app).post('/mcp').send({});
    expect(res.status).toBe(404);
    expect((await request(start().app).get('/authorize')).status).toBe(404);
  });

  it('logs requests without their query strings', async () => {
    const { app, lines } = start();
    await request(app).get('/healthz?token=hush');
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('"path":"/healthz"');
    expect(lines.join()).not.toContain('hush');
  });
});
