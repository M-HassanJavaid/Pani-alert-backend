import { SMTPServer } from 'smtp-server';
import { describe, expect, it, vi } from 'vitest';
import { dueSlot, runDueJobs } from '../src/jobs/schedule.js';
import { now, setClock } from '../src/lib/clock.js';
import { transact } from '../src/lib/db.js';
import { composeEmail } from '../src/modules/email/layout.js';
import { enqueueEmail, sendNext } from '../src/modules/email/outbox.js';
import { SmtpEmailProvider } from '../src/modules/email/providers.js';
import { EmailMessage } from '../src/models/system.js';
import { parseEnv } from '../src/config/env.js';
import { deliverEmail } from './helpers.js';
import { useDatabase } from './setup.js';

useDatabase();
const later = (ms) => setClock(new Date(now().getTime() + ms));
const message = (n = 1) => ({
  to: 'ali@example.com',
  purpose: 'order_update',
  template: 'order_declined',
  vars: {},
  dedupeKey: `t:${n}`,
});

describe('scheduled jobs', () => {
  it('works out daily slots in Karachi time and skips long-missed ones', () => {
    const job = { name: 'nightly', dailyAt: '18:30' };
    expect(dueSlot(job, new Date('2027-01-06T13:29:00Z'))).toBeNull();
    expect(dueSlot(job, new Date('2027-01-06T13:30:00Z'))).toBe('nightly:2027-01-06');
    expect(dueSlot(job, new Date('2027-01-06T18:00:00Z'))).toBeNull();
  });
  it('runs each slot once even with two workers', async () => {
    const run = vi.fn();
    const jobs = [{ name: 'tick', everyMinutes: 1, run }];
    await Promise.all([runDueJobs(jobs), runDueJobs(jobs)]);
    expect(run).toHaveBeenCalledTimes(1);
    later(60_000);
    await runDueJobs(jobs);
    expect(run).toHaveBeenCalledTimes(2);
  });
  it('retries a failed run at most three times', async () => {
    const run = vi.fn().mockRejectedValue(new Error('boom'));
    for (let i = 0; i < 5; i += 1) await runDueJobs([{ name: 'bad', dailyAt: '11:00', run }]);
    expect(run).toHaveBeenCalledTimes(3);
  });
});

describe('email outbox', () => {
  it('sends a message once per dedupe key', async () => {
    expect((await enqueueEmail(message())).queued).toBe(true);
    expect((await enqueueEmail(message())).reason).toBe('duplicate');
    expect(await deliverEmail()).toHaveLength(1);
    expect(await deliverEmail()).toHaveLength(0);
  });
  it('is not sent twice by two workers', async () => {
    await enqueueEmail(message());
    const send = vi.fn().mockResolvedValue({ providerId: 'p1' });
    await Promise.all([sendNext({ send }), sendNext({ send }), sendNext({ send })]);
    expect(send).toHaveBeenCalledTimes(1);
  });
  it('backs off and gives up after five attempts', async () => {
    await enqueueEmail(message());
    const send = vi.fn().mockRejectedValue(new Error('gateway down'));
    for (let i = 0; i < 8; i += 1) {
      await sendNext({ send });
      expect(await sendNext({ send })).toBe(false);
      later(15 * 60_000);
    }
    expect(send).toHaveBeenCalledTimes(5);
    expect(await EmailMessage.findOne().lean()).toMatchObject({
      status: 'failed',
      error: 'gateway down',
    });
  });
  it('disappears with a rolled-back transaction', async () => {
    const work = transact(async ({ session }) => {
      await enqueueEmail(message(), session);
      throw new Error('undo');
    });
    await expect(work).rejects.toThrow('undo');
    expect(await EmailMessage.countDocuments()).toBe(0);
  });
  it('sends sign-in codes at night but holds the owner forecast until 08:00', async () => {
    setClock(new Date('2027-01-06T18:00:00Z'));
    const { sendAfter } = await enqueueEmail({
      ...message(),
      purpose: 'owner_forecast',
      template: 'owner_forecast',
      vars: { homes: 'House 1 (80%)' },
    });
    expect(sendAfter).toEqual(new Date('2027-01-07T03:00:00Z'));
    await enqueueEmail({
      ...message(2),
      purpose: 'otp',
      template: 'otp',
      vars: { code: '111111' },
    });
    expect((await deliverEmail()).map((m) => m.purpose)).toEqual(['otp']);
  });
});

describe('providers and settings', () => {
  it('sends through SMTP with a button, plain text and an unsubscribe header', async () => {
    const received = [];
    const server = new SMTPServer({
      authOptional: true,
      disabledCommands: ['STARTTLS'],
      onRcptTo: ({ address }, _session, done) =>
        done(
          address.startsWith('gone')
            ? Object.assign(new Error('No such user'), { responseCode: 550 })
            : null,
        ),
      onData(stream, _session, done) {
        let raw = '';
        stream.on('data', (chunk) => (raw += chunk));
        stream.on('end', () => {
          received.push(raw);
          done();
        });
      },
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const provider = new SmtpEmailProvider({
      host: '127.0.0.1',
      port: server.server.address().port,
      from: 'Paani Alert <alerts@paani.test>',
      requireTLS: false,
    });
    try {
      await enqueueEmail({
        ...message(),
        purpose: 'neighbour_alert',
        template: 'neighbour_alert_solo',
        vars: { lane: '<Lane> 4', window: 'today' },
      });
      const mail = await EmailMessage.findOne().lean();
      await provider.send('ali@local.pk', composeEmail(mail, { optional: true }), { id: 'a1' });
      // Demo addresses are printed, never sent.
      await provider.send('ali@example.com', composeEmail(mail, { optional: true }), { id: 'a2' });
      expect(received).toHaveLength(1);
      expect(received[0]).toMatch('From: Paani Alert <alerts@paani.test>');
      expect(received[0]).toMatch('Message-ID: <a1@paani.test>');
      expect(received[0]).toMatch('List-Unsubscribe-Post: List-Unsubscribe=One-Click');
      expect(received[0]).toMatch('text/plain');
      expect(received[0]).toMatch('&lt;Lane&gt; 4');
      await enqueueEmail({ ...message(2), to: 'gone@local.pk' });
      await EmailMessage.deleteOne({ _id: mail._id });
      await sendNext(provider);
      expect(await EmailMessage.findOne().lean()).toMatchObject({ status: 'failed', attempts: 1 });
    } finally {
      provider.close();
      await new Promise((resolve) => server.close(resolve));
    }
  });
  it('names a bad setting without printing its value', () => {
    const attempt = () => parseEnv({ ...process.env, MONGODB_URI: 'hunter2' });
    expect(attempt).toThrow('MONGODB_URI');
    expect(attempt).not.toThrow('hunter2');
  });
  it('needs an account to send with SMTP', () => {
    const smtp = { ...process.env, EMAIL_PROVIDER: 'smtp', EMAIL_NAME: 'a@gmail.com' };
    expect(() => parseEnv(smtp)).toThrow('EMAIL_PASSWORD');
    expect(parseEnv({ ...smtp, EMAIL_PASSWORD: 'x' }).SMTP_HOST).toBe('smtp.gmail.com');
  });
  it('refuses the console email provider in production', () => {
    expect(() => parseEnv({ ...process.env, NODE_ENV: 'production' })).toThrow('EMAIL_PROVIDER');
  });
});
