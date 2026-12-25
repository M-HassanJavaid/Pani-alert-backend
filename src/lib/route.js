import { Router } from 'express';
import { requireAuth } from '../middleware/auth.js';
import { AppError, notFound } from './errors.js';

/** Every route, kept so the OpenAPI document can be generated from the same Zod schemas. */
export const registry = [];

/** A list result with paging details for `meta`. */
export class Page {
  constructor(items, meta) {
    this.items = items;
    this.meta = meta;
  }
}

function parse(schema, value, where) {
  const result = schema.safeParse(value ?? {});
  if (result.success) return result.data;
  // A damaged link is not a form, so there are no fields to point at.
  if (where === 'params') throw notFound();
  const fields = {};
  for (const issue of result.error.issues) {
    const key = issue.path.join('.') || where;
    fields[key] ??= issue.message;
  }
  throw new AppError('VALIDATION', 'Please check the highlighted fields.', { fields });
}

/**
 * @param {string} base path under /api/v1
 * @param {{ tag: string, roles?: string[] | 'any' | 'public', use?: import('express').RequestHandler[] }} options
 */
export function createRoutes(base, { tag, roles: defaultRoles, use = [] }) {
  const router = Router();

  function add(method, path, options, handler) {
    const {
      body,
      query,
      params,
      roles = defaultRoles,
      summary,
      status = 200,
      before = [],
    } = options;
    if (!roles) throw new Error(`${method} ${base}${path} has no access rule`);
    registry.push({
      method,
      path: `${base}${path}`,
      tag,
      roles,
      summary,
      body,
      query,
      params,
      status,
    });
    const guards = roles === 'public' ? [] : [requireAuth(roles === 'any' ? null : roles)];
    router[method](path, ...before, ...guards, ...use, async (req, res) => {
      const input = {
        params: params ? parse(params, req.params, 'params') : {},
        query: query ? parse(query, req.query, 'query') : {},
        body: body ? parse(body, req.body, 'body') : {},
      };
      const out = await handler({ ...input, user: req.user, owner: req.owner, req, res });
      if (res.headersSent) return;
      if (out instanceof Page) res.status(status).json({ data: out.items, meta: out.meta });
      else res.status(status).json({ data: out ?? null });
    });
  }

  return {
    base,
    router,
    get: (...args) => add('get', ...args),
    post: (...args) => add('post', ...args),
    patch: (...args) => add('patch', ...args),
  };
}
