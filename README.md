# Paani Alert: backend

The API behind [Paani Alert](https://pani-alert-frontend.vercel.app/), a service for ordering water tankers in Karachi and sharing the trip with neighbours. The website is in [pani-alert-frontend](https://github.com/M-HassanJavaid/pani-alert-frontend).

Built with Node.js, Express, MongoDB (Mongoose), Zod and Nodemailer.

## What it does

- Sign-in with a six-digit code by email, and three roles: customer, tanker owner and admin.
- Solo and shared orders. Neighbours within 500 m are emailed and can join, and the delivery charge is split exactly.
- Trips with a delivery code for every home. Five wrong codes lock the stop.
- A forecast of who is likely to order next, reminders, disputes and earnings.

| Folder               | What it is                                             |
| -------------------- | ------------------------------------------------------ |
| `src/rules`          | Pricing, pooling and forecast rules as plain functions |
| `src/modules`        | One folder per feature: routes and services            |
| `src/jobs`           | Scheduled work and the email outbox                    |
| `src/shared`         | Schemas and constants the website uses too             |
| `api`, `vercel.json` | The entry point for Vercel                             |

## Run it

You need Node.js 22 or newer and a MongoDB replica set, such as a MongoDB Atlas cluster.

1. Run `npm install`, copy `.env.example` to `.env` and fill it in. Every setting is explained there.
2. Run `npm run db:check` to test the connection.
3. Run `npm run seed` for demo data. It **empties the database named in `MONGODB_DB`** first, and refuses if that holds real accounts.
4. Run `npm run dev`. The API is on http://localhost:4000.

On your own computer the code `123456` signs in to the demo accounts, such as `ahmed@example.com`, `owner@example.com` and `admin@example.com`. In production that code is refused.

`npm test` runs the tests on an in-memory database. `npm run create-admin` and `npm run invite-owner` add the first admin or a new owner.

## Deploy on Vercel

Import this repository and add these environment variables, then deploy again:

| Variable                                                 | Value                                                                                                     |
| -------------------------------------------------------- | --------------------------------------------------------------------------------------------------------- |
| `MONGODB_URI`                                            | The cluster address. In Atlas, Network Access must allow `0.0.0.0/0`, because Vercel has no fixed address |
| `MONGODB_DB`                                             | The database name                                                                                         |
| `JWT_ACCESS_SECRET`, `JWT_REFRESH_SECRET`, `CODE_SECRET` | Three different random values of at least 32 characters                                                   |
| `APP_URL`                                                | The website's public address                                                                              |
| `EMAIL_PROVIDER`                                         | `smtp`                                                                                                    |
| `EMAIL_NAME`, `EMAIL_PASSWORD`                           | The mail account. Gmail needs an app password                                                             |

If something is missing, `/health` names it.

Vercel does not keep a worker running, so queued email and due jobs are handled right after each request, and three daily visits cover quiet days. On a host that runs processes, use `npm start` and `npm run start:worker` instead.
