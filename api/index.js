/**
 * The whole API as one Vercel function. vercel.json sends every request here.
 * Other hosts do not need this file: they run `npm start` and `npm run start:worker`.
 */
import { waitUntil } from '@vercel/functions';

// A public address must never accept the demo sign-in code, whatever the project settings say.
process.env.NODE_ENV = 'production';
process.env.TRUST_PROXY ||= '1';
// A setting copied from a developer's computer points at localhost, which no customer can open.
if (/^(https?:\/\/(localhost|127\.).*)?$/.test(process.env.APP_URL ?? ''))
  process.env.APP_URL = 'https://pani-alert-frontend.vercel.app';

let starting;

export default async function handler(req, res) {
  try {
    // Imported here so that a missing setting gives a clear answer instead of a crash.
    starting ??= import('../src/serverless.js').then((m) => m.start());
    const { app, afterRequest } = await starting;
    waitUntil(afterRequest(res));
    app(req, res);
  } catch (err) {
    starting = undefined;
    process.stderr.write(`${err.stack}\n`);
    res.statusCode = 503;
    res.setHeader('content-type', 'application/json');
    res.end(
      JSON.stringify({
        error: {
          code: 'NOT_CONFIGURED',
          // Settings problems list names and reasons, never values.
          message:
            err.name === 'SettingsError'
              ? err.message
              : 'The server could not start. If this stays, check the database address and that it accepts connections from this host.',
        },
      }),
    );
  }
}
