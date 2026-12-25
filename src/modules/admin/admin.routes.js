import { z } from 'zod';
import { AppError, notFound } from '../../lib/errors.js';
import { Page, createRoutes } from '../../lib/route.js';
import { Area } from '../../models/people.js';
import {
  adminOrdersQuerySchema,
  adminEmailsQuerySchema,
  areaPatchSchema,
  areaSchema,
  disputePatchSchema,
  disputesQuerySchema,
  idParams,
  pagination,
  ownerInviteSchema,
  ownerStatusSchema,
  templatePatchSchema,
  userStatusSchema,
} from '../../shared/index.js';
import { inviteOwner } from '../owners/owners.service.js';
import { editTemplate, listTemplates, placeholders } from '../email/templates.js';
import { audit } from '../system/audit.js';
import {
  listDisputes,
  listOwners,
  listEmails,
  listWaitlist,
  resendEmail,
  searchOrders,
  setOwnerStatus,
  setUserStatus,
  settleDispute,
} from './admin.service.js';

const routes = createRoutes('/admin', { tag: 'Admin', roles: ['admin'] });
const page = ({ rows, total }, query) =>
  new Page(rows, { page: query.page, limit: query.limit, total });

routes.get(
  '/orders',
  { query: adminOrdersQuerySchema, summary: 'Find orders by email, phone, number or home' },
  async ({ query }) => page(await searchOrders(query), query),
);
routes.get(
  '/disputes',
  { query: disputesQuerySchema, summary: 'Short-delivery flags and locked stops' },
  async ({ query }) => page(await listDisputes(query), query),
);
routes.patch(
  '/disputes/:id',
  { params: idParams, body: disputePatchSchema, summary: 'Close a dispute' },
  async ({ user, params, body, req }) => {
    const before = await settleDispute(user, params.id, body);
    await audit(req, 'dispute.settle', 'dispute', params.id, { status: before.status }, body);
    return { id: params.id, status: body.status };
  },
);
routes.get('/emails', { query: adminEmailsQuerySchema, summary: 'Email log' }, async ({ query }) =>
  page(await listEmails(query), query),
);
routes.post(
  '/emails/:id/resend',
  { params: idParams, summary: 'Send a message again' },
  async ({ params, req }) => {
    await resendEmail(params.id);
    await audit(req, 'email.resend', 'email', params.id);
    return { queued: true };
  },
);
routes.get('/owners', { summary: 'Owners with status and reliability' }, () => listOwners());
routes.post(
  '/owners/invite',
  { body: ownerInviteSchema, status: 201, summary: 'Create an owner account' },
  async ({ body, req }) => {
    const owner = await inviteOwner(body);
    await audit(req, 'owner.invite', 'owner', owner.id, undefined, {
      businessName: body.businessName,
    });
    return owner;
  },
);
routes.patch(
  '/owners/:id/status',
  { params: idParams, body: ownerStatusSchema, summary: 'Activate or suspend' },
  async ({ params, body, req }) => {
    const before = await setOwnerStatus(params.id, body.status);
    await audit(req, 'owner.status', 'owner', params.id, { status: before.status }, body);
    return body;
  },
);
routes.patch(
  '/users/:id/status',
  { params: idParams, body: userStatusSchema, summary: 'Block or unblock a customer' },
  async ({ params, body, req }) => {
    const before = await setUserStatus(params.id, body.status);
    await audit(req, 'user.status', 'user', params.id, { status: before.status }, body);
    return body;
  },
);

const areaView = (a) => ({
  id: a._id,
  name: a.name,
  city: a.city,
  active: a.active,
  polygon: a.polygon,
});
routes.get(
  '/waitlist',
  { query: pagination, summary: 'People waiting for an area to be served' },
  async ({ query }) => page(await listWaitlist(query), query),
);
routes.get('/areas', { summary: 'All areas' }, async () =>
  (await Area.find().sort({ name: 1 }).lean()).map(areaView),
);
routes.post(
  '/areas',
  { body: areaSchema, status: 201, summary: 'Add a service area' },
  async ({ body, req }) => {
    let area;
    try {
      area = await Area.create(body);
    } catch (err) {
      if (err.code === 11000)
        throw new AppError('AREA_EXISTS', 'An area with that name already exists.');
      // MongoDB refuses shapes that cross themselves.
      if (err.code === 16755)
        throw new AppError('VALIDATION', 'That boundary is not a valid shape.', {
          fields: { polygon: 'Check the corners.' },
        });
      throw err;
    }
    await audit(req, 'area.create', 'area', area._id, undefined, { name: body.name });
    return areaView(area);
  },
);
routes.patch(
  '/areas/:id',
  { params: idParams, body: areaPatchSchema, summary: 'Rename an area or turn it off' },
  async ({ params, body, req }) => {
    const area = await Area.findByIdAndUpdate(params.id, body, { returnDocument: 'after' }).lean();
    if (!area) throw notFound('That area');
    await audit(req, 'area.update', 'area', params.id, undefined, body);
    return areaView(area);
  },
);

const templateView = (t) => ({
  key: t.key,
  version: t.version,
  subject: t.subject,
  text: t.text,
  placeholders: placeholders(t),
});
routes.get('/templates', { summary: 'Email templates' }, async () =>
  (await listTemplates()).map(templateView),
);
routes.patch(
  '/templates/:key',
  {
    params: z.object({ key: z.string().max(60) }),
    body: templatePatchSchema,
    summary: 'Save a new template version',
  },
  async ({ user, params, body, req }) => {
    const saved = await editTemplate(params.key, body, user._id);
    await audit(req, 'template.edit', 'template', params.key, undefined, {
      version: saved.version,
    });
    return templateView(saved);
  },
);

export default routes;
