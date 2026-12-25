import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { SMTPServer } from 'smtp-server';
import { describe, expect, inject, it, vi } from 'vitest';
import { createBackground } from '../src/jobs/background.js';
import { EmailMessage } from '../src/models/system.js';
import { enqueueEmail } from '../src/modules/email/outbox.js';
import { useDatabase } from './setup.js';

useDatabase();

const secret = (name) => `serverless-${name}`.padEnd(40, 'x');
const entry = new URL('../api/index.js', import.meta.url).href;

/** Runs the Vercel function in its own process, with only the given settings. */
async function serve(settings) {
  const script = `
    const { default: handler } = await import(${JSON.stringify(entry)});
    const { createServer } = await import('node:http');
    const server = createServer(handler).listen(0, () => process.stdout.write('port ' + server.address().port + '\\n'));`;
  const child = spawn(process.execPath, ['--input-type=module', '-e', script], {
    // Outside the project, so that nothing depends on the working folder.
    cwd: fileURLToPath(new URL('..', import.meta.url)),
    env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, VERCEL: '1', ...settings },
  });
  const port = await new Promise((resolve) => {
    child.stdout.on('data', (d) => {
      const found = /^port (\d+)/m.exec(d);
      if (found) resolve(found[1]);
    });
  });
  return { url: `http://127.0.0.1:${port}`, stop: () => child.kill() };
}

describe('on Vercel', () => {
  it('names the settings to fix, without their values', async () => {
    // Every setting is given here, so a developer's own .env cannot fill the gaps.
    const app = await serve({
      MONGODB_URI: 'mysecret-not-a-database',
      JWT_ACCESS_SECRET: 'short',
      EMAIL_PROVIDER: 'console',
      APP_URL: 'http://localhost:5173',
    });
    const res = await fetch(`${app.url}/health`);
    const { error } = await res.json();
    app.stop();
    expect(res.status).toBe(503);
    for (const name of ['MONGODB_URI', 'JWT_ACCESS_SECRET']) expect(error.message).toContain(name);
    expect(error.message).not.toMatch(/mysecret|short\b/);
  });

  it('answers requests, sends the code after the response and refuses the demo code', async () => {
    const received = [];
    const smtp = new SMTPServer({
      disabledCommands: ['STARTTLS'],
      authOptional: true,
      onData(stream, _session, done) {
        let text = '';
        stream.on('data', (d) => (text += d));
        stream.on('end', () => (received.push(text), done()));
      },
    });
    await new Promise((resolve) => smtp.listen(0, '127.0.0.1', resolve));
    const app = await serve({
      // The function must turn this into production by itself.
      NODE_ENV: 'development',
      MONGODB_URI: inject('mongoUri'),
      MONGODB_DB: 'serverless_test',
      JWT_ACCESS_SECRET: secret('a'),
      JWT_REFRESH_SECRET: secret('b'),
      CODE_SECRET: secret('c'),
      APP_URL: 'https://paani.example.org',
      EMAIL_PROVIDER: 'smtp',
      EMAIL_NAME: 'sender@paani-alert.pk',
      EMAIL_PASSWORD: 'x',
      SMTP_HOST: '127.0.0.1',
      SMTP_PORT: String(smtp.server.address().port),
    });
    try {
      const health = await fetch(`${app.url}/health`);
      expect(await health.json()).toEqual({ data: { status: 'ok', database: true } });

      const post = (path, body) =>
        fetch(`${app.url}/api/v1${path}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body),
        });
      const email = 'someone@paani-alert.pk';
      expect((await post('/auth/otp/request', { email })).status).toBe(200);
      expect((await post('/auth/otp/verify', { email, code: '123456' })).ok).toBe(false);
      // The test mail server has no encryption, which production insists on, so the attempt is
      // visible in the outbox rather than in the inbox.
      const log = EmailMessage.db.useDb('serverless_test').collection('email_messages');
      await vi.waitFor(
        async () => expect(await log.findOne({ to: email })).toMatchObject({ attempts: 1 }),
        { timeout: 10_000 },
      );
      expect(received).toEqual([]);
    } finally {
      app.stop();
      smtp.close();
      await EmailMessage.db.useDb('serverless_test').dropDatabase();
    }
  });
});

describe('work after a request', () => {
  const message = (n) => ({
    to: 'ali@paani-alert.pk',
    purpose: 'order_update',
    template: 'order_declined',
    vars: {},
    dedupeKey: `bg:${n}`,
  });

  it('sends mail queued while an earlier round is still busy, and runs jobs once', async () => {
    let release;
    const gate = new Promise((resolve) => (release = resolve));
    const send = vi.fn(async () => {
      await gate;
      return { providerId: 'x' };
    });
    const run = vi.fn();
    const background = createBackground(
      { send },
      { jobList: [{ name: 'tick', everyMinutes: 1, run }] },
    );
    await enqueueEmail(message(1));
    const first = background();
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(1));
    await enqueueEmail(message(2));
    const second = background();
    release();
    await Promise.all([first, second]);
    expect(await EmailMessage.countDocuments({ status: 'sent' })).toBe(2);
    expect(run).toHaveBeenCalledTimes(1);
  });
});
