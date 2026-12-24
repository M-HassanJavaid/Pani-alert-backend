import { Router } from 'express';
import { z } from 'zod';
import { registry } from '../../lib/route.js';

const jsonSchema = (schema) => {
  const { $schema: _, ...rest } = z.toJSONSchema(schema, {
    io: 'input',
    unrepresentable: 'any',
    // Dates arrive as ISO 8601 strings.
    override: ({ zodSchema, jsonSchema: out }) => {
      if (zodSchema._zod.def.type === 'date')
        Object.assign(out, { type: 'string', format: 'date-time' });
    },
  });
  return rest;
};

const parameters = (schema, where) => {
  if (!schema) return [];
  const { properties = {}, required = [] } = jsonSchema(schema);
  return Object.entries(properties).map(([name, s]) => ({
    name,
    in: where,
    required: where === 'path' || required.includes(name),
    schema: s,
  }));
};

/** OpenAPI 3.1 document built from the same Zod schemas that check each request. */
export function buildOpenApi() {
  const paths = {};
  for (const r of registry) {
    const path = r.path.replace(/:(\w+)/g, '{$1}');
    paths[path] ??= {};
    paths[path][r.method] = {
      tags: [r.tag],
      summary: r.summary,
      ...(Array.isArray(r.roles) && { description: `Role: ${r.roles.join(', ')}` }),
      security: r.roles === 'public' ? [] : [{ bearer: [] }],
      parameters: [...parameters(r.params, 'path'), ...parameters(r.query, 'query')],
      ...(r.body && {
        requestBody: {
          required: true,
          content: { 'application/json': { schema: jsonSchema(r.body) } },
        },
      }),
      responses: {
        [r.status]: { description: 'Success: `{ data, meta? }`' },
        default: {
          description: 'Error',
          content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } },
        },
      },
    };
  }
  return {
    openapi: '3.1.0',
    info: { title: 'Paani Alert API', version: '1.0.0' },
    servers: [{ url: '/api/v1' }],
    paths,
    components: {
      securitySchemes: { bearer: { type: 'http', scheme: 'bearer', bearerFormat: 'JWT' } },
      schemas: {
        Error: {
          type: 'object',
          properties: {
            error: {
              type: 'object',
              properties: {
                code: { type: 'string', example: 'ORDER_POOL_FULL' },
                message: { type: 'string' },
                details: { type: 'object' },
              },
            },
          },
        },
      },
    },
  };
}

export const openApiRoute = Router().get('/openapi.json', (_req, res) => {
  res.json(buildOpenApi());
});
